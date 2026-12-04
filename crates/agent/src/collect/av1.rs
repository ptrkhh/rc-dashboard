//! AV1 through SVT-AV1, which build.rs compiles from source together with the
//! shim in av1.c. Each coded picture is one temporal unit in the low-overhead
//! OBU format, which is what WebCodecs takes.

use openh264::formats::{YUVBuffer, YUVSource};
use std::ffi::c_void;

#[repr(C)]
struct Svt {
    _private: [u8; 0],
}

unsafe extern "C" {
    fn cdash_av1_open(w: u32, h: u32) -> *mut Svt;
    #[allow(clippy::too_many_arguments)]
    fn cdash_av1_encode(
        e: *mut Svt,
        y: *const u8,
        u: *const u8,
        v: *const u8,
        y_stride: u32,
        uv_stride: u32,
        data: *mut *const u8,
        len: *mut u32,
        key: *mut i32,
    ) -> *mut c_void;
    fn cdash_av1_release(packet: *mut c_void);
    fn cdash_av1_close(e: *mut Svt);
}

/// An open encoder for one frame size; a new size opens a new one, whose
/// first packet is a key frame.
pub struct Av1 {
    enc: *mut Svt,
    size: (usize, usize),
}

// SAFETY: only `&mut self` reaches the encoder, so one thread at a time uses it.
unsafe impl Send for Av1 {}
unsafe impl Sync for Av1 {}

impl Av1 {
    /// Opens a small encoder first, so a machine that cannot run SVT-AV1 gets
    /// the phone's next codec instead of an empty view.
    pub fn new() -> Option<Av1> {
        Av1::open((64, 64))
    }

    fn open(size: (usize, usize)) -> Option<Av1> {
        // SAFETY: plain values in; null or an encoder this struct then owns out.
        let enc = unsafe { cdash_av1_open(u32::try_from(size.0).ok()?, u32::try_from(size.1).ok()?) };
        (!enc.is_null()).then_some(Av1 { enc, size })
    }

    /// The picture's temporal unit, and whether it is a key frame.
    pub fn encode(&mut self, yuv: &YUVBuffer) -> Option<(Vec<u8>, bool)> {
        if yuv.dimensions() != self.size {
            *self = Av1::open(yuv.dimensions())?;
        }
        let (y_stride, uv_stride, _) = yuv.strides();
        let (mut data, mut len, mut key) = (std::ptr::null(), 0u32, 0i32);
        // SAFETY: the planes match the encoder's size and outlive the call, which copies them.
        let packet = unsafe {
            cdash_av1_encode(
                self.enc,
                yuv.y().as_ptr(),
                yuv.u().as_ptr(),
                yuv.v().as_ptr(),
                y_stride as u32,
                uv_stride as u32,
                &mut data,
                &mut len,
                &mut key,
            )
        };
        if packet.is_null() {
            return None;
        }
        // SAFETY: the packet's bytes stay valid until it is released, right after the copy.
        let unit = (!data.is_null()).then(|| unsafe { std::slice::from_raw_parts(data, len as usize) }.to_vec());
        unsafe { cdash_av1_release(packet) };
        Some((unit?, key != 0))
    }
}

impl Drop for Av1 {
    fn drop(&mut self) {
        // SAFETY: opened by cdash_av1_open, closed only here.
        unsafe { cdash_av1_close(self.enc) }
    }
}

/// `av01.P.LLT.08` from the unit's sequence header OBU; this encoder makes 8-bit only.
pub fn codec_of(unit: &[u8]) -> Option<String> {
    let mut at = 0;
    while at < unit.len() {
        let header = unit[at];
        if header & 2 == 0 {
            return None; // no size field: not the low-overhead format
        }
        let mut size = 0;
        let mut p = at + 1 + usize::from(header & 4 != 0);
        for i in 0..8 {
            let b = *unit.get(p)?;
            p += 1;
            size |= usize::from(b & 0x7f) << (7 * i);
            if b & 0x80 == 0 {
                break;
            }
        }
        if header >> 3 & 0xf == 1 {
            return sequence_codec(unit.get(p..p + size)?);
        }
        at = p + size;
    }
    None
}

fn sequence_codec(s: &[u8]) -> Option<String> {
    let mut at = 0;
    let mut read = |n: usize| {
        let mut v = 0u32;
        for _ in 0..n {
            v = v << 1 | u32::from(s.get(at / 8)? >> (7 - at % 8) & 1);
            at += 1;
        }
        Some(v)
    };
    let profile = read(3)?;
    read(1)?; // still_picture
    let (level, tier) = if read(1)? == 1 {
        (read(5)?, 0) // reduced_still_picture_header
    } else {
        if read(1)? == 1 {
            return None; // timing info, which this encoder is not asked to write
        }
        read(1)?; // initial_display_delay_present_flag
        read(5)?; // operating_points_cnt_minus_1
        read(12)?; // operating_point_idc[0]
        let level = read(5)?;
        (level, if level > 7 { read(1)? } else { 0 })
    };
    Some(format!("av01.{profile}.{level:02}{}.08", if tier == 1 { 'H' } else { 'M' }))
}

#[cfg(test)]
mod tests {
    use super::super::video::Video;
    use super::*;

    const BIG: &[u8] = include_bytes!("testdata/frame-64x48.jpg");
    const ODD: &[u8] = include_bytes!("testdata/frame-33x25.jpg");

    #[test]
    fn a_view_and_each_new_size_start_with_the_only_key_frames() {
        let mut v = Video::new("av1,h264").expect("encoder");
        for (jpeg, key) in [(BIG, true), (BIG, false), (ODD, true), (ODD, false)] {
            let c = v.encode(jpeg).expect("coded");
            assert_eq!(c.key, key);
            assert_eq!(c.codec, "av01.0.00M.08");
        }
        // 80 frames: past the 5 s a default stream waits between key frames.
        assert!((0..80).all(|_| !v.encode(ODD).expect("coded").key));
    }

    #[test]
    fn the_codec_comes_from_the_sequence_header() {
        // A temporal delimiter, then a sequence header: profile 0, level 5.1 (13), high tier.
        // Bits: 000 0 0 0 0 00000 000000000000, then level 01101 and tier 1.
        let unit = [0x12, 0x00, 0x0a, 0x04, 0x00, 0x00, 0x00, 0b0110_1100];
        assert_eq!(codec_of(&unit).as_deref(), Some("av01.0.13H.08"));
        assert_eq!(codec_of(&[0x12, 0x00, 0x32, 0x01, 0x00]), None, "a frame OBU, no sequence header");
        assert_eq!(codec_of(&[0x0a, 0x05, 0x00]), None, "cut short");
    }
}
