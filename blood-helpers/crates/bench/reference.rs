//! Test-only Rust arm. The two drivers consume the same bytes from stdin.
//! The private line reader is compiled directly from its original module.
#[path = "../../../native/crates/poracode-supervisor/src/json_lines.rs"]
mod json_lines;

mod routing;
mod streams;

#[cfg(test)]
use poracode_supervisor::AcpClientError;
use poracode_supervisor::{WorkflowDag, WorkflowExecution, WorkflowStageSpec};
use poracode_terminal::{AnsiStripper, OscEvent, Utf8StreamDecoder};
use serde_json::json;
use std::io::{self, Read};
use std::time::Instant;

type Run<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Totals {
    items: u64,
    bytes: u64,
    checksum: u64,
}

impl Totals {
    // Order-sensitive consumption of results, outside the input generator.
    fn mix(&mut self, value: u64) {
        self.checksum = self.checksum.wrapping_mul(65599).wrapping_add(value);
    }

    fn sample(&mut self, value: &[u8]) {
        self.mix(value.len() as u64);
        if !value.is_empty() {
            self.mix(u64::from(value[self.items as usize % value.len()]));
        }
    }
}

fn terminal(input: &[u8], passes: usize, ansi: bool) -> Run<Totals> {
    let mut out = Totals::default();
    let mut decoder = Utf8StreamDecoder::new();
    let mut strip = AnsiStripper::new_preserving_layout();
    let text = std::str::from_utf8(input)?;
    for _ in 0..passes {
        let mut start = 0;
        while start < text.len() {
            let end = (start + 4093).min(text.len());
            if ansi {
                let end = text.floor_char_boundary(end);
                let result = strip.push(&text[start..end]);
                out.sample(result.text.as_bytes());
                out.mix(result.events.len() as u64);
                for event in result.events {
                    if let OscEvent::Title { code, text } = event {
                        out.mix(u64::from(code));
                        out.sample(text.as_bytes());
                    }
                }
                start = end;
            } else {
                let units = decoder.push(&input[start..end]);
                out.mix(units.len() as u64);
                if !units.is_empty() {
                    out.mix(u64::from(units[out.items as usize % units.len()]));
                }
                start = end;
            }
            out.items += 1;
        }
        out.bytes += text.len() as u64;
    }
    if !ansi {
        if !decoder.finish().is_empty() || decoder.cursor().bytes.0 as u64 != out.bytes {
            return Err("UTF-8 cursor mismatch".into());
        }
        out.mix(decoder.cursor().utf16.0 as u64);
    }
    Ok(out)
}

fn schedule(input: &[u8], passes: usize) -> Run<Totals> {
    let stages: Vec<WorkflowStageSpec> = serde_json::from_slice(input)?;
    let mut out = Totals::default();
    let mut batch = Vec::with_capacity(8);
    for _ in 0..passes {
        let mut run = WorkflowExecution::new(WorkflowDag::new(stages.clone())?);
        while !run.is_finished() {
            batch.clear();
            for node in run.ready_stages(8) {
                batch.push(node.id.clone());
            }
            if batch.is_empty() {
                return Err("deadlocked workflow".into());
            }
            out.mix(batch.len() as u64);
            for id in &batch {
                run.mark_running(id)?;
                out.sample(id.as_bytes());
                out.items += 1;
            }
            for id in &batch {
                run.mark_completed(id)?;
            }
        }
    }
    Ok(out)
}

fn main() -> Run<()> {
    let mut args = std::env::args().skip(1);
    let case = args.next().ok_or("missing workload")?;
    if case == "--hello" {
        println!("wave-3b");
        return Ok(());
    }
    let passes = args.next().ok_or("missing pass count")?.parse::<usize>()?;
    let mut input = Vec::new();
    io::stdin().lock().take(4_194_305).read_to_end(&mut input)?;
    if input.is_empty() || input.len() > 4_194_304 || !(1..=8192).contains(&passes) {
        return Err("invalid workload size".into());
    }
    let start = Instant::now();
    let totals = match case.as_str() {
        "encode" => streams::encode(&input, passes)?,
        "decode" | "fragmented" => streams::decode(&input, passes, case == "fragmented")?,
        "ndjson" | "acp" => streams::lines(&input, passes, case == "acp")?,
        "utf8" | "ansi" => terminal(&input, passes, case == "ansi")?,
        "ring" | "dispatch" | "fanout" => routing::route(&input, passes, &case)?,
        "dag" => schedule(&input, passes)?,
        _ => return Err("unknown workload".into()),
    };
    let elapsed = start.elapsed().as_nanos() as u64;
    let result = json!({
        "ns":elapsed, "items":totals.items, "bytes":totals.bytes, "checksum":totals.checksum
    });
    json_lines::write_message(&mut io::stdout().lock(), &result)?;
    Ok(())
}
