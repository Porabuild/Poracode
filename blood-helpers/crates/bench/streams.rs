use crate::{Run, Totals, json_lines};
use poracode_framing::{self as framing, Frame, FrameDecoder, FrameLimit};
use poracode_supervisor::acp_client::classify_transport_message;
use serde_json::Value;
use std::io::{self, BufRead, BufReader};

const LIMIT: FrameLimit = FrameLimit::new(2048);
const EXECUTION: &str = "exec-π";

pub fn encode(input: &[u8], passes: usize) -> Run<Totals> {
    let mut out = Totals::default();
    for _ in 0..passes {
        for (i, body) in input.as_chunks::<1024>().0.iter().enumerate() {
            let frame = if i.is_multiple_of(2) {
                framing::encode_json_frame(LIMIT, body)?
            } else {
                let from = (i * 1024) as u64;
                framing::encode_pty_output_frame(LIMIT, EXECUTION, from, from + 1024, body)?
            };
            out.mix(u64::from(frame[4]));
            out.sample(&frame);
            out.bytes += frame.len() as u64;
            out.items += 1;
        }
    }
    Ok(out)
}

fn consume(out: &mut Totals, frame: Frame<'_>) {
    out.mix(u64::from(frame.kind()));
    match frame {
        Frame::Json(body) => out.sample(body),
        Frame::PtyOutput(pty) => {
            out.sample(pty.exec_id.as_bytes());
            out.mix(pty.from_byte);
            out.mix(pty.to_byte);
            out.sample(pty.data);
        }
    }
    out.items += 1;
}

pub fn decode(input: &[u8], passes: usize, fragmented: bool) -> Run<Totals> {
    let mut out = Totals::default();
    let mut decoder = FrameDecoder::new(LIMIT);
    for _ in 0..passes {
        if fragmented {
            for chunk in input.chunks(521) {
                decoder.push(chunk);
                while let Some(frame) = decoder.next()? {
                    consume(&mut out, frame);
                }
            }
            if decoder.buffered_len() != 0 {
                return Err("partial final frame".into());
            }
        } else {
            let mut remaining = input;
            while !remaining.is_empty() {
                let (frame, taken) =
                    framing::decode_frame(LIMIT, remaining)?.ok_or("incomplete frame")?;
                consume(&mut out, frame);
                remaining = &remaining[taken..];
            }
        }
        out.bytes += input.len() as u64;
    }
    Ok(out)
}

pub fn lines(input: &[u8], passes: usize, acp: bool) -> Run<Totals> {
    let mut out = Totals::default();
    let waiters = json_lines::OobResponseWaiters::default();
    for _ in 0..passes {
        let mut reader = BufReader::with_capacity(4093, input);
        while !reader.fill_buf()?.is_empty() {
            let eof = io::Error::from(io::ErrorKind::UnexpectedEof);
            let malformed = |_: String, error: String| io::Error::other(error);
            let value = if acp {
                json_lines::read_object_message(&mut reader, eof, malformed)?
            } else {
                json_lines::read_message(&mut reader, eof, malformed)?
            };
            if acp {
                let kind = classify_transport_message(&value)?;
                out.sample(kind.as_bytes());
                if kind == "response" {
                    let delivered = json_lines::try_deliver_oob_response(
                        &waiters,
                        &value["id"],
                        Ok(Value::Null),
                    );
                    out.mix(u64::from(delivered));
                }
            }
            out.sample(value["stamp"].as_str().ok_or("missing stamp")?.as_bytes());
            out.items += 1;
        }
        out.bytes += input.len() as u64;
    }
    Ok(out)
}
