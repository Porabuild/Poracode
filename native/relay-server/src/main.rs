//! `poracode-relay` CLI.
//!
//! - `--hello` prints the staging handshake used by
//!   `scripts/lib/native-helper-prepare.mjs`.
//! - `--serve --host <ip> --port <port>` binds the relay and prints one ready
//!   JSON line with the bound address and port.
//!
//! Defaults mirror the Node relay CLI: `PORACODE_RELAY_HOST` (0.0.0.0),
//! `PORACODE_RELAY_PORT` (38990), `PORACODE_RELAY_PUBLIC_BASE_URL`, and
//! `PORACODE_RELAY_FORWARD_BASE_URL`.

use std::process::ExitCode;
use std::thread;

use poracode_relay::{Relay, RelayConfig, hello_json};

const USAGE: &str =
    "usage: poracode-relay --hello | --serve --host <ip> --port <port> [--forward-base-url <url>]";

fn env_value(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn parse_port(value: &str) -> Option<u16> {
    value.trim().parse::<u16>().ok()
}

fn serve(args: &[String]) -> Result<(), String> {
    let mut host = env_value("PORACODE_RELAY_HOST").unwrap_or_else(|| "0.0.0.0".to_owned());
    let mut port = env_value("PORACODE_RELAY_PORT")
        .as_deref()
        .and_then(parse_port)
        .unwrap_or(38990);
    let mut index = 0;
    let mut forward_base_url = env_value("PORACODE_RELAY_FORWARD_BASE_URL");
    while index < args.len() {
        match args[index].as_str() {
            "--host" => {
                let value = args
                    .get(index + 1)
                    .filter(|value| !value.starts_with("--"))
                    .ok_or_else(|| "--host requires a value".to_owned())?;
                host.clone_from(value);
                index += 2;
            }
            "--port" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "--port requires a value".to_owned())?;
                port = parse_port(value).ok_or_else(|| format!("invalid port: {value}"))?;
                index += 2;
            }
            "--forward-base-url" => {
                let value = args
                    .get(index + 1)
                    .filter(|value| !value.starts_with("--"))
                    .ok_or_else(|| "--forward-base-url requires a value".to_owned())?;
                forward_base_url = Some(value.clone());
                index += 2;
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    let config = RelayConfig {
        host: host.clone(),
        port,
        public_base_url: env_value("PORACODE_RELAY_PUBLIC_BASE_URL"),
        forward_base_url,
        ..RelayConfig::default()
    };
    let handle =
        Relay::start(config).map_err(|error| format!("failed to bind {host}:{port}: {error}"))?;
    let address = handle.local_addr();
    let ready = serde_json::json!({
        "event": "ready",
        "address": address.ip().to_string(),
        "port": address.port(),
        "url": handle.url(),
    });
    println!("{ready}");
    // Keep the listener (and its accept thread) alive until the process is
    // interrupted; SIGINT/SIGTERM terminates the process and its threads.
    loop {
        thread::park();
    }
}

fn run() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|argument| argument == "--hello") {
        println!("{}", hello_json());
        return ExitCode::SUCCESS;
    }
    let Some((command, rest)) = args.split_first() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    if command != "--serve" {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    }
    match serve(rest) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("[poracode-relay] {message}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    run()
}
