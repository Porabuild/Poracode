#![cfg_attr(not(windows), allow(dead_code))]
#![cfg_attr(windows, windows_subsystem = "windows")]

mod protocol;
#[cfg(windows)]
mod windows_runtime;

use protocol::{Identity, PROTOCOL_VERSION};
use serde_json::json;
use std::io::{self, Write};
use std::process::ExitCode;

fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}
fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}
fn hello() -> String {
    json!({"helper":"poracode-execd", "helperVersion":env!("CARGO_PKG_VERSION"), "protocolVersion":PROTOCOL_VERSION, "platform":platform(), "arch":arch()}).to_string()
}
fn run() -> bool {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == "--hello" {
        return writeln!(io::stdout().lock(), "{}", hello()).is_ok();
    }
    if args.len() != 4 || args[0] != "--serve" {
        let _ = writeln!(io::stderr(), "executor: invalid arguments");
        return false;
    }
    let Some((nonce, lease, epoch)) = args[1]
        .to_str()
        .zip(args[2].to_str())
        .zip(args[3].to_str())
        .map(|((a, b), c)| (a, b, c))
    else {
        let _ = writeln!(io::stderr(), "executor: invalid identity");
        return false;
    };
    let Ok(identity) = Identity::new(nonce.to_owned(), lease.to_owned(), epoch.to_owned()) else {
        let _ = writeln!(io::stderr(), "executor: invalid identity");
        return false;
    };
    serve(identity)
}
#[cfg(windows)]
fn serve(identity: Identity) -> bool {
    windows_runtime::serve(identity)
}
#[cfg(not(windows))]
fn serve(identity: Identity) -> bool {
    let response = identity.frame(
        "error",
        json!({"code":"unsupported", "detail":"Windows ConPTY is required"}),
    );
    let _ = writeln!(io::stdout().lock(), "{response}");
    false
}
fn main() -> ExitCode {
    if run() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hello_contract_is_exact() {
        assert_eq!(hello(), json!({"helper":"poracode-execd", "helperVersion":"0.1.0", "protocolVersion":1, "platform":platform(), "arch":arch()}).to_string());
    }
}
