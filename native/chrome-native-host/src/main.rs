use std::io;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use poracode_chrome_native_host::{
    EXTENSION_IDS_ENV, HOST_DIR_ENV, resolve_extension_ids, resolve_host_dir, run, write_hello,
};

/// The generated JavaScript host exits after 5 s when Chrome leaves stdin
/// open; keep the same bound so a stalled browser cannot pin a process.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(5);

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|argument| argument == "--hello") {
        let mut stdout = io::stdout().lock();
        return match write_hello(&mut stdout) {
            Ok(()) => ExitCode::SUCCESS,
            Err(_) => ExitCode::from(1),
        };
    }

    std::thread::spawn(|| {
        std::thread::sleep(STARTUP_TIMEOUT);
        std::process::exit(1);
    });

    let override_dir = std::env::var_os(HOST_DIR_ENV).map(PathBuf::from);
    let home = home_dir();
    let host_dir = resolve_host_dir(override_dir.as_deref(), home.as_deref());
    let extra_ids = std::env::var(EXTENSION_IDS_ENV).ok();
    let extension_ids = resolve_extension_ids(extra_ids.as_deref());

    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let code = run(
        &args,
        &mut stdin,
        &mut stdout,
        host_dir.as_deref(),
        &extension_ids,
    );
    ExitCode::from(u8::try_from(code).unwrap_or(1))
}

fn home_dir() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}
