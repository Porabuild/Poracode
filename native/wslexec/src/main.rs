//! `poracode-wslexec` — distro-local execution custody over NDJSON.
//!
//! - `--hello` prints the frozen v1 staging/protocol handshake and exits 0.
//! - `--serve-v1` prints the same hello line, then serves requests until stdin
//!   EOF, unframed garbage, or `shutdown`. Every exit path retires children.
//!   This path is the W2 daemon, byte-frozen for mismatched-version fallback.
//! - `--serve-v2` is the thin launcher: a byte-transparent stdio<->unix-socket
//!   bridge that wakes the detached v2 daemon when absent.
//! - `--daemon-v2` is the internal detached daemon mode (spawned by the
//!   launcher; it must never be attached to a relay session directly).
//! - `--commands-v1` and `--watch-v1` run private, EOF-scoped command and watch services.
//! - Any unknown argument fails closed; request-level `protocolVersion`
//!   mismatches fail closed as well.

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod output;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod protocol;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod retention;

#[cfg(target_os = "linux")]
mod bridge;
#[cfg(target_os = "linux")]
mod checkpoint;
#[cfg(target_os = "linux")]
mod command_server;
#[cfg(target_os = "linux")]
mod commands;
#[cfg(target_os = "linux")]
mod daemon;
#[cfg(target_os = "linux")]
mod daemon_v2;
#[cfg(target_os = "linux")]
mod launcher;
#[cfg(target_os = "linux")]
mod process;
#[cfg(target_os = "linux")]
mod pty;
#[cfg(target_os = "linux")]
mod watch;

use std::io::{self, Write as _};
use std::process::ExitCode;

fn serve() -> ExitCode {
    #[cfg(target_os = "linux")]
    {
        daemon::run()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = writeln!(
            io::stderr(),
            "[poracode-wslexec] execution custody is only supported on Linux"
        );
        ExitCode::from(2)
    }
}

fn serve_v2() -> ExitCode {
    #[cfg(target_os = "linux")]
    {
        launcher::run()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = writeln!(
            io::stderr(),
            "[poracode-wslexec] execution custody is only supported on Linux"
        );
        ExitCode::from(2)
    }
}

fn daemon_v2() -> ExitCode {
    #[cfg(target_os = "linux")]
    {
        daemon_v2::run()
    }
    #[cfg(not(target_os = "linux"))]
    {
        ExitCode::from(2)
    }
}

fn main() -> ExitCode {
    #[cfg(target_os = "linux")]
    daemon::ignore_session_signals();

    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [flag] if flag == "--hello" => {
            let hello = protocol::hello_line();
            let mut stdout = io::stdout().lock();
            let result = stdout
                .write_all(hello.as_bytes())
                .and_then(|()| stdout.write_all(b"\n"))
                .and_then(|()| stdout.flush());
            match result {
                Ok(()) => ExitCode::SUCCESS,
                Err(_) => ExitCode::from(1),
            }
        }
        #[cfg(target_os = "linux")]
        [flag] if flag == "--bridge-v1" => bridge::run(),
        #[cfg(target_os = "linux")]
        [flag] if flag == "--watch-v1" => watch::run(),
        #[cfg(target_os = "linux")]
        [flag] if flag == "--commands-v1" => command_server::run(),
        [flag] if flag == "--serve-v1" => serve(),
        [flag] if flag == "--serve-v2" => serve_v2(),
        [flag] if flag == "--daemon-v2" => daemon_v2(),
        _ => {
            let _ = writeln!(
                io::stderr(),
                "usage: poracode-wslexec (--hello | --serve-v1 | --serve-v2 | --daemon-v2 | --commands-v1 | --watch-v1 | --bridge-v1)"
            );
            ExitCode::from(2)
        }
    }
}
