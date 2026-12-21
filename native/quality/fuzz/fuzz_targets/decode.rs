#![no_main]
use libfuzzer_sys::fuzz_target;
use poracode_framing::{FrameLimit, decode_frame};

fuzz_target!(|data: &[u8]| {
    if let Ok(Some((_, consumed))) = decode_frame(FrameLimit::new(1024 * 1024), data) {
        assert!(consumed <= data.len());
    }
});
