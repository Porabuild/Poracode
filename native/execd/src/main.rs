#![cfg_attr(not(windows), allow(dead_code))]
#![cfg_attr(windows, windows_subsystem = "windows")]

mod protocol;
mod store;
#[cfg(windows)]
mod windows_runtime;

use protocol::{HELLO_CAPABILITIES, Identity, PROTOCOL_VERSION};
use serde_json::json;
use std::io::{self, Write};
use std::path::PathBuf;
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
    json!({"helper":"poracode-execd", "helperVersion":env!("CARGO_PKG_VERSION"), "protocolVersion":PROTOCOL_VERSION, "platform":platform(), "arch":arch(), "capabilities":HELLO_CAPABILITIES}).to_string()
}
fn run() -> bool {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == "--hello" {
        return writeln!(io::stdout().lock(), "{}", hello()).is_ok();
    }
    if args.len() != 5 || args[0] != "--serve" {
        let _ = writeln!(io::stderr(), "executor: invalid arguments");
        return false;
    }
    let Some((nonce, root, mode)) = args[1]
        .to_str()
        .zip(args[2].to_str())
        .zip(args[3].to_str())
        .map(|((a, b), c)| (a, b, c))
    else {
        let _ = writeln!(io::stderr(), "executor: invalid identity");
        return false;
    };
    let Ok(identity) = Identity::new(nonce.to_owned(), root.to_owned()) else {
        let _ = writeln!(io::stderr(), "executor: invalid identity");
        return false;
    };
    let create = match mode {
        "create" => true,
        "open" => false,
        _ => return false,
    };
    serve(identity, PathBuf::from(&args[4]), create)
}
#[cfg(windows)]
fn serve(identity: Identity, path: PathBuf, create: bool) -> bool {
    windows_runtime::serve(identity, path, create)
}
#[cfg(not(windows))]
fn serve(identity: Identity, _path: PathBuf, _create: bool) -> bool {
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
        assert_eq!(hello(), json!({"helper":"poracode-execd", "helperVersion":"0.2.0", "protocolVersion":2, "platform":platform(), "arch":arch(), "capabilities":HELLO_CAPABILITIES}).to_string());
    }
}
