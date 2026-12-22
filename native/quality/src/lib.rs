use poracode_framing::{FrameLimit, decode_frame, encode_pty_output_frame};

pub fn round_trip(data: &[u8]) {
    let limit = FrameLimit::new(1024 * 1024);
    let frame = encode_pty_output_frame(limit, "execution", 0, data.len() as u64, data).unwrap();
    let decoded = decode_frame(limit, &frame).unwrap().unwrap();
    std::hint::black_box(decoded);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_sizes() {
        for size in [0, 1, 4096, 65536] {
            round_trip(&vec![42; size]);
        }
    }
}
