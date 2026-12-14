//! Private pipe mode for bounded, non-PTY WSL commands. EOF revokes every
//! command in this generation. Never replay a command after losing its reply.
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    process::ExitCode,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, TrySendError},
    },
    thread,
};

const MAX_STANDARD_LINE_BYTES: usize = 2 * 1024 * 1024 + 1024;
// An 8 MiB stdin string may expand up to 12x across nested JSON escaping.
const MAX_LARGE_FORGE_LINE_BYTES: usize = 100 * 1024 * 1024;
const FORGE_INPUT_ESCAPE_MULTIPLIER: usize = 12;
const WORKERS: usize = 4;
const MAX_REPLY: usize = 128 * 1024 * 1024;

// Measure the escaped frame without allocating a second copy or writing a
// partial reply. Even a small control character may serialize as six bytes.
struct WireBudget(usize);
impl Write for WireBudget {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(buf.len())
            .ok_or_else(|| io::Error::other("frame too large"))?;
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Deserialize)]
struct Request {
    id: String,
    op: String,
    body: Value,
}

fn send(value: &Value) -> io::Result<()> {
    let mut output = io::BufWriter::new(io::stdout().lock());
    if serde_json::to_writer(WireBudget(MAX_REPLY), value).is_err() {
        serde_json::to_writer(
            &mut output,
            &json!({"id":value["id"],"ok":false,"code":"EOVERFLOW","message":"WSL command response exceeds wire limit"}),
        )?;
    } else {
        serde_json::to_writer(&mut output, value)?;
    }
    output.write_all(b"\n")?;
    output.flush()
}

fn read_request(mut input: impl BufRead) -> io::Result<Option<Request>> {
    let mut bytes = Vec::new();
    if input
        .by_ref()
        .take((MAX_LARGE_FORGE_LINE_BYTES + 1) as u64)
        .read_until(b'\n', &mut bytes)?
        == 0
    {
        return Ok(None);
    }
    if bytes.last() != Some(&b'\n') {
        return Err(io::Error::other("invalid command frame"));
    }
    let request: Request = serde_json::from_slice(&bytes)?;
    let forge_input_bytes = large_forge_request_input_bytes(&request);
    let max_request_bytes = forge_input_bytes
        .and_then(|input_bytes| {
            input_bytes
                .checked_mul(FORGE_INPUT_ESCAPE_MULTIPLIER)
                .and_then(|escaped| MAX_STANDARD_LINE_BYTES.checked_add(escaped))
        })
        .unwrap_or(MAX_STANDARD_LINE_BYTES)
        .min(MAX_LARGE_FORGE_LINE_BYTES);
    if bytes.len().saturating_sub(1) > max_request_bytes {
        return Err(io::Error::other("command frame exceeds its size limit"));
    }
    if request.id.is_empty() || request.id.len() > 128 || request.op.len() > 128 {
        return Err(io::Error::other("invalid command envelope"));
    }
    Ok(Some(request))
}

fn large_forge_request_input_bytes(request: &Request) -> Option<usize> {
    let body = &request.body;
    let command = body
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let args = body.get("args").and_then(Value::as_array);
    if request.op != "/v1/process/exec"
        || !std::path::Path::new(command).is_absolute()
        || !command.ends_with("/.poracode/forge-http/poracode-forge-http")
        || !args.is_some_and(|args| args.len() == 1 && args[0] == "--forge-http-stdio")
        || body.get("maxInputBytes").and_then(Value::as_u64) != Some(8 * 1024 * 1024)
        || body.get("maxOutputBytes").and_then(Value::as_u64) != Some(68 * 1024 * 1024)
    {
        return None;
    }
    body.get("input")
        .and_then(Value::as_str)
        .map(str::len)
        .filter(|bytes| *bytes <= 8 * 1024 * 1024)
}

pub(crate) mod custody;

fn serve() -> io::Result<()> {
    custody::enable()?;
    let (tx, rx) = mpsc::sync_channel::<Request>(32);
    let inbox = Mutex::new(rx);
    let cancelled = AtomicBool::new(false);
    send(&json!({"helper":"poracode-wslexec","protocolVersion":1,"mode":"commands"}))?;
    thread::scope(|scope| {
        for _ in 0..WORKERS {
            scope.spawn(|| {
                loop {
                    let Ok(req) = inbox.lock().unwrap_or_else(|e| e.into_inner()).recv() else {
                        break;
                    };
                    if cancelled.load(Ordering::Acquire) {
                        break;
                    }
                    let result = if req.op == "/v1/git/checkpoint-snapshot" {
                        crate::checkpoint::snapshot(req.body, &cancelled)
                    } else {
                        crate::commands::execute(&req.op, req.body, &cancelled)
                    };
                    if cancelled.load(Ordering::Acquire) {
                        break;
                    }
                    let reply = match result {
                        Ok(data) => {
                            let mut envelope = json!({"id":req.id,"ok":true});
                            envelope["data"] = data;
                            envelope
                        }
                        Err(message) => {
                            let (code, detail) = message
                                .split_once(": ")
                                .filter(|(code, _)| {
                                    matches!(*code, "EGIT" | "EINVAL" | "ESCAPE" | "EIO")
                                })
                                .unwrap_or(("EINVAL", message.as_str()));
                            json!({"id":req.id,"ok":false,"code":code,"message":detail})
                        }
                    };
                    if send(&reply).is_err() {
                        cancelled.store(true, Ordering::Release);
                        break;
                    }
                }
            });
        }
        let mut input = io::stdin().lock();
        let result = (|| {
            while let Some(req) = read_request(&mut input)? {
                if cancelled.load(Ordering::Acquire) {
                    return Err(io::Error::other("command channel closed"));
                }
                match tx.try_send(req) {
                    Ok(()) => {}
                    Err(TrySendError::Full(req)) => send(
                        &json!({"id":req.id,"ok":false,"code":"EBUSY","message":"WSL command queue is full"}),
                    )?,
                    Err(TrySendError::Disconnected(_)) => {
                        return Err(io::Error::other("command workers unavailable"));
                    }
                }
            }
            Ok(())
        })();
        cancelled.store(true, Ordering::Release);
        drop(tx);
        result
    })
}

pub fn run() -> ExitCode {
    if serve().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn budget_includes_json_escaping() {
        let data = Value::String(String::from("\0"));
        assert!(serde_json::to_writer(WireBudget(8), &data).is_ok());
        assert!(serde_json::to_writer(WireBudget(7), &data).is_err());
    }
    #[test]
    fn command_envelope_requires_complete_bounded_frames() -> io::Result<()> {
        assert!(read_request(&b""[..])?.is_none());
        let mut frame = br#"{"id":"a","op":"/v1/git/exec","body":{}}"#.to_vec();
        assert!(read_request(&frame[..]).is_err());
        frame.push(b'\n');
        assert_eq!(
            read_request(&frame[..])?.map(|req| req.id).as_deref(),
            Some("a")
        );
        assert!(read_request(&vec![b'x'; MAX_STANDARD_LINE_BYTES + 1][..]).is_err());
        Ok(())
    }

    #[test]
    fn large_request_frame_is_limited_to_the_forge_helper_contract() -> io::Result<()> {
        let mut forge = serde_json::to_vec(&json!({
            "id":"a",
            "op":"/v1/process/exec",
            "body":{
                "command":"/home/user/.poracode/forge-http/poracode-forge-http",
                "args":["--forge-http-stdio"],
                "maxInputBytes":8 * 1024 * 1024,
                "maxOutputBytes":68 * 1024 * 1024,
                "input":"x".repeat(3 * 1024 * 1024),
            }
        }))?;
        assert!(forge.len() > MAX_STANDARD_LINE_BYTES);
        forge.push(b'\n');
        assert!(read_request(&forge[..])?.is_some());

        let mut generic = serde_json::to_vec(&json!({
            "id":"b",
            "op":"/v1/process/exec",
            "body":{"command":"cat","args":[],"input":"x".repeat(3 * 1024 * 1024)}
        }))?;
        generic.push(b'\n');
        assert!(read_request(&generic[..]).is_err());
        Ok(())
    }
}
