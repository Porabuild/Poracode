#![cfg_attr(not(windows), allow(dead_code))]
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(unix)]
mod posix_runtime;
mod protocol;
mod pty_bridge;
mod reconcile_decision;
mod recovery;
mod stderr_tail;
mod store;
mod terminal_events;
#[cfg(windows)]
mod windows_runtime;

use protocol::{
    Framing, INVENTORY_PROTOCOL_VERSION, PROTOCOL_VERSION,
    v3::{Provisioning, capabilities},
};
use serde_json::json;
use std::ffi::OsString;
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
fn hello(version: u64) -> String {
    json!({"helper":"poracode-execd", "helperVersion":env!("CARGO_PKG_VERSION"), "protocolVersion":version, "platform":platform(), "arch":arch(), "capabilities":capabilities(version)}).to_string()
}
/// Remove the opt-in `--binary-framing` flag anywhere in the argument list.
/// The environment switch is the normal path; the flag exists for manual runs.
fn take_binary_framing_flag(args: &mut Vec<OsString>) -> bool {
    let mut requested = false;
    args.retain(|arg| {
        if arg.as_os_str() == "--binary-framing" {
            requested = true;
            false
        } else {
            true
        }
    });
    requested
}
fn run() -> bool {
    let mut args: Vec<_> = std::env::args_os().skip(1).collect();
    let flag = take_binary_framing_flag(&mut args);
    if args.len() == 1 && args[0] == "--hello" {
        return writeln!(io::stdout().lock(), "{}", hello(PROTOCOL_VERSION)).is_ok();
    }
    if args.len() == 1 && args[0] == "--hello-v6" {
        return writeln!(io::stdout().lock(), "{}", hello(INVENTORY_PROTOCOL_VERSION)).is_ok();
    }
    if args.len() == 1 && args[0] == "--pty" {
        return pty_bridge::run();
    }
    if args.len() != 2 || args[0] != "--serve" {
        let _ = writeln!(io::stderr(), "executor: invalid arguments");
        return false;
    }
    let frame = protocol::read_frame(&mut io::BufReader::new(io::stdin().lock()));
    let Ok(Some(frame)) = frame else {
        let _ = writeln!(io::stderr(), "executor: invalid provisioning");
        return false;
    };
    let Ok(provisioning) = Provisioning::parse(&frame) else {
        let _ = writeln!(io::stderr(), "executor: invalid provisioning");
        return false;
    };
    if let Some(id) = &provisioning.migration_id {
        protocol::set_migration_id(id);
    }
    protocol::set_protocol_version(provisioning.protocol_version);
    drop(frame);
    close_bootstrap_input();
    let framing = if flag || protocol::framing_from_env() == Framing::Binary {
        Framing::Binary
    } else {
        Framing::Ndjson
    };
    protocol::set_framing(framing);
    serve(provisioning, PathBuf::from(&args[1]))
}
#[cfg(windows)]
fn close_bootstrap_input() {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE, SetStdHandle};
    unsafe {
        if let Ok(handle) = GetStdHandle(STD_INPUT_HANDLE) {
            let _ = SetStdHandle(STD_INPUT_HANDLE, HANDLE::default());
            let _ = CloseHandle(handle);
        }
    }
}
#[cfg(not(windows))]
fn close_bootstrap_input() {}
#[cfg(windows)]
fn serve(provisioning: Provisioning, path: PathBuf) -> bool {
    windows_runtime::serve(provisioning, path)
}
#[cfg(unix)]
fn serve(provisioning: Provisioning, path: PathBuf) -> bool {
    posix_runtime::serve(provisioning, path)
}
#[cfg(not(any(windows, unix)))]
fn serve(provisioning: Provisioning, _path: PathBuf) -> bool {
    let response = json!({"v":5,"rootId":provisioning.root_id,"type":"error", "code":"unsupported", "detail":"Windows ConPTY is required"});
    let _ = writeln!(io::stdout().lock(), "{response}");
    false
}
fn main() -> ExitCode {
    // A launcher in a new Windows process group can pass its Ctrl+C ignore
    // flag through this windowless executor to every new ConPTY session.
    // SAFETY: null restores normal inheritance before any child or worker starts.
    #[cfg(windows)]
    unsafe {
        let _ = windows::Win32::System::Console::SetConsoleCtrlHandler(None, false);
    }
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
        assert_eq!(hello(PROTOCOL_VERSION), json!({"helper":"poracode-execd", "helperVersion":"0.5.0", "protocolVersion":5, "platform":platform(), "arch":arch(), "capabilities":protocol::v3::CAPABILITIES}).to_string());
    }

    #[test]
    fn hello_v6_only_adds_inventory_pages_and_orphan_reconcile_capabilities()
    -> serde_json::Result<()> {
        let v6: serde_json::Value = serde_json::from_str(&hello(INVENTORY_PROTOCOL_VERSION))?;
        let mut expected = protocol::v3::CAPABILITIES.to_vec();
        expected.push("executor-inventory-pages-v1");
        expected.push("orphan-reconcile-v1");
        assert_eq!(v6["protocolVersion"], 6);
        assert_eq!(v6["capabilities"], json!(expected));
        Ok(())
    }

    #[test]
    fn hello_advertises_pipe_custody_only_where_it_is_implemented() {
        let hello = hello(PROTOCOL_VERSION);
        #[cfg(any(unix, windows))]
        assert!(
            hello.contains("\"pipe-custody-v1\""),
            "native hello advertises pipe custody: {hello}"
        );
        #[cfg(not(any(unix, windows)))]
        assert!(
            !hello.contains("\"pipe-custody-v1\""),
            "unsupported platform advertised pipe custody: {hello}"
        );
    }

    #[test]
    fn binary_framing_is_an_opt_in_flag() {
        let mut plain = vec![OsString::from("--serve"), OsString::from("/tmp/state")];
        assert!(!take_binary_framing_flag(&mut plain));
        assert_eq!(plain.len(), 2);
        let mut flagged = vec![
            OsString::from("--serve"),
            OsString::from("--binary-framing"),
            OsString::from("/tmp/state"),
        ];
        assert!(take_binary_framing_flag(&mut flagged));
        assert_eq!(
            flagged,
            vec![OsString::from("--serve"), OsString::from("/tmp/state")]
        );
    }
}
