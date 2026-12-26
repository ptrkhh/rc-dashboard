pub mod fsio;
pub mod cache;
pub mod git;
pub mod ctx;
pub mod opened;
pub mod lookup;
pub mod places;
pub mod pins;
pub mod settings;
pub mod browse;
pub mod validate;
pub mod term;
pub mod live;
pub mod browser;
pub mod cdp;
pub mod browser_bridge;
#[cfg(feature = "h264")]
pub mod video;
#[cfg(feature = "av1")]
pub mod av1;
/// Built without the `h264` feature: every phone gets JPEG.
#[cfg(not(feature = "h264"))]
pub mod video {
    pub struct Video;
    pub struct Coded {
        pub data: Vec<u8>,
        pub key: bool,
        pub codec: String,
    }
    impl Video {
        pub fn new(_: &str) -> Option<Video> {
            None
        }
        pub fn encode(&mut self, _: &[u8]) -> Option<Coded> {
            None
        }
    }
}
pub mod spawn;
pub mod state;
pub mod external;
pub mod sessions;
pub mod past;
pub mod projects;
pub mod usage;
pub mod codex;
pub mod codex_proxy;
pub mod names;
pub mod summaries;
pub mod search;

pub mod opencode;
pub mod rename;
