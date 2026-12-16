//! CLI entry point for `poracode-credstore`.
//!
//! `--hello` prints the handshake JSON line. `--op` reads a single JSON
//! line from stdin (the only channel that may carry key material) and
//! writes a single JSON line to stdout. Nothing secret-bearing is taken
//! from argv or written to stderr.

use poracode_credstore::{handle_op_line, hello_json};
use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;

fn run_op() -> ExitCode {
    let stdin = io::stdin();
    const MAX_REQUEST: u64 = 4 * 1024 * 1024;
    let mut lines = stdin.lock().take(MAX_REQUEST + 1).lines();
    let line = match lines.next() {
        Some(Ok(line)) if line.len() < MAX_REQUEST as usize => line,
        _ => String::new(),
    };
    let response = handle_op_line(&line);
    let mut stdout = io::stdout().lock();
    if stdout.write_all(response.as_bytes()).is_err() || stdout.write_all(b"\n").is_err() {
        return ExitCode::FAILURE;
    }
    if stdout.flush().is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--hello") {
        println!("{}", hello_json());
        return ExitCode::SUCCESS;
    }
    if args.iter().any(|arg| arg == "--op") {
        return run_op();
    }
    eprintln!("usage: poracode-credstore --hello | --op");
    ExitCode::from(2)
}
