//! `poracode-wslexec` — distro-local execution custody over NDJSON stdio.
//!
//! - `--hello` prints the staging/protocol handshake and exits 0.
//! - `--serve-v1` prints the same hello line, then serves requests until stdin
//!   EOF, unframed garbage, or `shutdown`. Every exit path retires children.
//! - Any unknown argument fails closed; request-level `protocolVersion`
//!   mismatches fail closed as well.

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod output;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod protocol;

#[cfg(target_os = "linux")]
mod daemon;
#[cfg(target_os = "linux")]
mod process;
#[cfg(target_os = "linux")]
mod pty;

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
        [flag] if flag == "--serve-v1" => serve(),
        _ => {
            let _ = writeln!(
                io::stderr(),
                "usage: poracode-wslexec (--hello | --serve-v1)"
            );
            ExitCode::from(2)
        }
    }
}
