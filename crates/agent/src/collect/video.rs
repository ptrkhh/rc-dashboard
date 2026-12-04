//! The browser view as video, for a phone that asked with `video=av1,h264`
//! (what it decodes, best first): each screencast JPEG about to be sent is
//! decoded and re-encoded with the first of those this build has. Frames are
//! dropped before encoding, never after, because later frames depend on
//! every coded one.

use openh264::encoder::{Encoder, EncoderConfig, FrameRate, FrameType, QpRange, RateControlMode, UsageType};
use openh264::formats::{RgbSliceU8, YUVBuffer};
use openh264::OpenH264API;
use zune_jpeg::zune_core::bytestream::ZCursor;
use zune_jpeg::JpegDecoder;

/// One view's encoder. Its first frame, and the first after a change of frame
/// size, is a key frame; there are no others.
pub struct Video {
    enc: Enc,
    codec: String,
}

enum Enc {
    H264(Box<Encoder>), // boxed: 7 KB against the AV1 handle's 24 bytes
    #[cfg(feature = "av1")]
    Av1(super::av1::Av1),
}

/// One coded picture (an Annex B access unit or an AV1 temporal unit) and
/// what the phone needs to decode it.
pub struct Coded {
    pub data: Vec<u8>,
    pub key: bool,
    pub codec: String,
}

impl Video {
    /// The first of `codecs` (comma-separated) this build can encode.
    pub fn new(codecs: &str) -> Option<Video> {
        let enc = codecs.split(',').find_map(|c| match c {
            #[cfg(feature = "av1")]
            "av1" => super::av1::Av1::new().map(Enc::Av1),
            "h264" => h264().map(|e| Enc::H264(Box::new(e))),
            _ => None,
        })?;
        Some(Video { enc, codec: String::new() })
    }

    /// `None` for a JPEG that does not decode or a frame the encoder refused:
    /// nothing was coded, so the next frame takes its place.
    pub fn encode(&mut self, jpeg: &[u8]) -> Option<Coded> {
        let yuv = yuv_of(jpeg)?;
        let (data, key) = match &mut self.enc {
            Enc::H264(enc) => {
                let bits = enc.encode(&yuv).ok()?;
                let key = matches!(bits.frame_type(), FrameType::IDR | FrameType::I);
                let data = bits.to_vec();
                if key {
                    self.codec = codec_of(&data)?;
                }
                (data, key)
            }
            #[cfg(feature = "av1")]
            Enc::Av1(enc) => {
                let (data, key) = enc.encode(&yuv)?;
                if key {
                    self.codec = super::av1::codec_of(&data)?;
                }
                (data, key)
            }
        };
        (!data.is_empty() && !self.codec.is_empty()).then(|| Coded { data, key, codec: self.codec.clone() })
    }
}

/// The settings the design's spike measured: 41.5 dB, ~5 KB a frame.
fn h264() -> Option<Encoder> {
    let cfg = EncoderConfig::new()
        .usage_type(UsageType::ScreenContentRealTime)
        .rate_control_mode(RateControlMode::Off)
        .qp(QpRange::new(26, 26))
        .max_frame_rate(FrameRate::from_hz(15.0))
        .skip_frames(false)
        .num_threads(1);
    Encoder::with_api_config(OpenH264API::from_source(), cfg).ok()
}

/// The JPEG as 4:2:0, which needs even sides: the odd last column and row go.
fn yuv_of(jpeg: &[u8]) -> Option<YUVBuffer> {
    let mut d = JpegDecoder::new(ZCursor::new(jpeg));
    let rgb = d.decode().ok()?;
    let info = d.info()?;
    let (w, h) = (info.width as usize, info.height as usize);
    if rgb.len() != w * h * 3 || w < 2 || h < 2 {
        return None;
    }
    let (ew, eh) = (w & !1, h & !1);
    let rgb = if ew == w { rgb } else { rgb.chunks(w * 3).take(eh).flat_map(|row| &row[..ew * 3]).copied().collect() };
    Some(YUVBuffer::from_rgb_source(RgbSliceU8::new(&rgb[..ew * eh * 3], (ew, eh))))
}

/// `avc1.PPCCLL` from the stream's own sequence parameter set (NAL type 7).
fn codec_of(au: &[u8]) -> Option<String> {
    let at = au.windows(4).position(|w| w[..3] == [0, 0, 1] && w[3] & 0x1f == 7)?;
    let sps = au.get(at + 4..at + 7)?;
    Some(format!("avc1.{:02x}{:02x}{:02x}", sps[0], sps[1], sps[2]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use openh264::decoder::Decoder;
    use openh264::formats::YUVSource;

    const BIG: &[u8] = include_bytes!("testdata/frame-64x48.jpg");
    const ODD: &[u8] = include_bytes!("testdata/frame-33x25.jpg");

    #[test]
    fn a_view_and_each_new_size_start_with_a_key_frame_that_decodes() {
        let mut v = Video::new("h264").expect("encoder");
        let mut dec = Decoder::new().expect("decoder");
        let mut sizes = vec![];
        for (jpeg, key) in [(BIG, true), (BIG, false), (ODD, true), (ODD, false)] {
            let c = v.encode(jpeg).expect("coded");
            assert_eq!(c.key, key);
            assert!(c.codec.starts_with("avc1.42"), "{}", c.codec);
            sizes.push(dec.decode(&c.data).expect("decodes").expect("a picture per unit").dimensions());
        }
        assert_eq!(sizes, [(64, 48), (64, 48), (32, 24), (32, 24)]);
        assert!(v.encode(b"not a jpeg").is_none());
    }

    #[test]
    fn the_codec_comes_from_the_sps() {
        assert_eq!(codec_of(&[0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0x8c]).as_deref(), Some("avc1.42c01f"));
        assert_eq!(codec_of(&[0, 0, 1, 0x65, 0x88, 0x84, 0x00]), None);
        assert_eq!(codec_of(&[0, 0, 1, 0x67, 0x42]), None);
    }
}
