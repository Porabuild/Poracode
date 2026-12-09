//! `poracode-wslfs` — distro-local filesystem service over NDJSON stdio.
//!
//! - `--hello` prints the staging handshake and exits 0.
//! - `--serve-v1` runs the request loop until stdin EOF.
//! - Any unknown argument or mismatched `protocolVersion` fails closed.

mod protocol;
mod service;

use std::io::{self, BufRead as _, Write as _};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::thread;

use crate::protocol::{FsRequest, FsResponse, HELLO_HELPER, WSLFS_PROTOCOL_VERSION};
use crate::service::WslfsService;

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

fn hello_line() -> String {
    serde_json::json!({
        "helper": HELLO_HELPER,
        "helperVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": WSLFS_PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
    })
    .to_string()
}

fn write_response(writer: &Mutex<io::BufWriter<io::Stdout>>, response: &FsResponse) {
    let Ok(serialized) = serde_json::to_string(response) else {
        return;
    };
    let mut guard = match writer.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let _ = guard.write_all(serialized.as_bytes());
    let _ = guard.write_all(b"\n");
    let _ = guard.flush();
}

fn handle(req: FsRequest, service: &WslfsService) -> FsResponse {
    if req.protocol_version != WSLFS_PROTOCOL_VERSION {
        return FsResponse::err(
            req.id,
            400,
            "EPROTOCOL",
            format!(
                "incompatible protocolVersion {} (expected {WSLFS_PROTOCOL_VERSION})",
                req.protocol_version
            ),
        );
    }
    match service.handle(&req) {
        Ok(result) => FsResponse::ok(req.id, result),
        Err(err) => FsResponse::err(req.id, err.status, err.code, err.message),
    }
}

fn run_daemon() -> ExitCode {
    let service = Arc::new(WslfsService::new());
    let writer = Arc::new(Mutex::new(io::BufWriter::new(io::stdout())));
    let stdin = io::stdin();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut line_buf = Vec::with_capacity(4096);

    loop {
        line_buf.clear();
        let read = reader.read_until(b'\n', &mut line_buf);
        let Ok(n) = read else {
            break;
        };
        if n == 0 {
            break;
        }
        if line_buf.len() > MAX_LINE_BYTES {
            let _ = writeln!(
                io::stderr(),
                "[poracode-wslfs] request line exceeded {MAX_LINE_BYTES} bytes; closing"
            );
            return ExitCode::from(1);
        }
        let Ok(line_str) = std::str::from_utf8(&line_buf) else {
            continue;
        };
        let trimmed = line_str.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<FsRequest>(trimmed) {
            Ok(req) => {
                // Filesystem operations are individually fast and bounded;
                // dispatch on a worker thread so a stalled filesystem never
                // blocks the read loop.
                let service = Arc::clone(&service);
                let writer = Arc::clone(&writer);
                thread::spawn(move || {
                    let response = handle(req, &service);
                    write_response(&writer, &response);
                });
            }
            Err(err) => {
                let response = FsResponse::internal(0, format!("invalid request JSON: {err}"));
                write_response(&writer, &response);
            }
        }
    }
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [flag] if flag == "--hello" => {
            println!("{}", hello_line());
            ExitCode::SUCCESS
        }
        [flag] if flag == "--serve-v1" => run_daemon(),
        _ => {
            let _ = writeln!(io::stderr(), "usage: poracode-wslfs (--hello | --serve-v1)");
            ExitCode::from(2)
        }
    }
}
