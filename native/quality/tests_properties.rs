use poracode_framing::{FrameLimit, decode_frame, encode_pty_output_frame};
use proptest::prelude::*;

proptest! {
    #[test]
    fn pty_round_trip(data in proptest::collection::vec(any::<u8>(), 0..65536), from in 0u64..u64::MAX - 65536) {
        let limit = FrameLimit::new(1024 * 1024);
        let frame = encode_pty_output_frame(limit, "execution", from, from + data.len() as u64, &data).unwrap();
        for end in [0, frame.len() - 1] {
            prop_assert!(decode_frame(limit, &frame[..end]).unwrap().is_none());
        }
        let (decoded, consumed) = decode_frame(limit, &frame).unwrap().unwrap();
        let poracode_framing::Frame::PtyOutput(output) = decoded else { panic!("wrong frame kind") };
        prop_assert_eq!(consumed, frame.len());
        prop_assert_eq!(output.data, data.as_slice());
        prop_assert_eq!(output.from_byte, from);
        prop_assert_eq!(output.to_byte, from + data.len() as u64);
    }

    #[test]
    fn arbitrary_frame_never_panics(data in proptest::collection::vec(any::<u8>(), 0..8192)) {
        if let Ok(Some((_, consumed))) = decode_frame(FrameLimit::new(4096), &data) {
            prop_assert!(consumed <= data.len());
            prop_assert!(consumed <= 4101);
        }
    }
}
