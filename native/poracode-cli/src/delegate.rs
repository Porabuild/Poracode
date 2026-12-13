//! Delegate `serve` and `relay` to their installed Rust helpers.
//!
//! Both subcommands resolve the helper exactly like the runtime does
//! (`PORACODE_HOSTD_BIN` / `PORACODE_RELAY_BIN`, then sibling `resources`
//! trees), spawn it with inherited stdio, and exit with the child's status so
//! supervisors and service managers observe one process.
//!
//! The helper inherits the CLI's stdio and process group. On Unix the CLI also
//! installs lightweight `SIGINT`/`SIGTERM` handlers that forward the signal to
//! the child and wait for it to exit, so a signal sent to the CLI PID alone
//! still shuts down `poracode-hostd` / `poracode-relay` instead of orphaning
//! it. On Windows the equivalent console-control handler forwards Ctrl+C and
//! Ctrl+Break as Ctrl+Break to the child's process group.

use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, ExitStatus};
#[cfg(unix)]
use std::sync::atomic::{AtomicI32, Ordering};
#[cfg(windows)]
use std::sync::atomic::{AtomicU32, Ordering};

use crate::args::{RelayOptions, ServeOptions};
use crate::doctor::{HELPERS, HelperSpec};
use crate::resolve::{resolve_helper, resources_roots};
use crate::status::default_host_root;

/// Direct child PID the installed Unix signal handlers forward to.
#[cfg(unix)]
static CHILD_PID: AtomicI32 = AtomicI32::new(0);
/// Direct child PID the installed Windows console handler forwards to.
#[cfg(windows)]
static CHILD_PID: AtomicU32 = AtomicU32::new(0);

#[cfg(unix)]
extern "C" fn forward_signal(signal: libc::c_int) {
    let pid = CHILD_PID.load(Ordering::SeqCst);
    if pid > 0 {
        // SAFETY: `kill` is async-signal-safe, and the stored PID is the direct
        // child; a dead PID only makes the call a no-op.
        unsafe {
            libc::kill(pid, signal);
        }
    }
}

#[cfg(unix)]
fn install_signal_forwarders() -> std::io::Result<()> {
    for signal in [libc::SIGINT, libc::SIGTERM] {
        // SAFETY: the handler only touches an atomic and calls `kill(2)`, both
        // async-signal-safe; it stays installed for the process lifetime.
        let previous = unsafe {
            libc::signal(
                signal,
                forward_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
            )
        };
        if previous == libc::SIG_ERR {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(windows)]
mod windows_console {
    use std::sync::atomic::Ordering;

    use super::CHILD_PID;

    const CTRL_C_EVENT: u32 = 0;
    const CTRL_BREAK_EVENT: u32 = 1;
    /// Keep the helper out of this console's Ctrl+C process group.
    pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(
            handler: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
        fn GenerateConsoleCtrlEvent(ctrl_event: u32, process_group_id: u32) -> i32;
    }

    unsafe extern "system" fn console_control(event: u32) -> i32 {
        if event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT {
            return 0;
        }
        let pid = CHILD_PID.load(Ordering::SeqCst);
        if pid != 0 {
            // SAFETY: the helper was created as the leader of `pid`'s process
            // group, so Ctrl+Break reaches it and not this process.
            unsafe {
                GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, pid);
            }
        }
        // Handled: keep waiting for the helper's clean exit.
        1
    }

    pub fn install() -> std::io::Result<()> {
        // SAFETY: the handler is a 'static function that stays installed for
        // the process lifetime.
        let installed = unsafe { SetConsoleCtrlHandler(Some(console_control), 1) };
        if installed == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

fn spec_for(name: &str) -> Option<&'static HelperSpec> {
    HELPERS.iter().find(|spec| spec.name == name)
}

/// Build the `poracode-hostd` argument list.
pub fn serve_arguments(options: &ServeOptions, root: &Path) -> Vec<OsString> {
    let mut arguments: Vec<OsString> = vec![
        "--serve".into(),
        "--root".into(),
        root.as_os_str().to_os_string(),
    ];
    if let Some(host) = &options.host {
        arguments.push("--host".into());
        arguments.push(host.as_str().into());
    }
    if let Some(port) = options.port {
        arguments.push("--port".into());
        arguments.push(port.to_string().into());
    }
    if options.framed_ipc {
        arguments.push("--framed-ipc".into());
    }
    arguments.extend(options.passthrough.iter().map(OsString::from));
    arguments
}

/// Build the `poracode-relay` argument list.
pub fn relay_arguments(options: &RelayOptions) -> Vec<OsString> {
    let mut arguments: Vec<OsString> = vec!["--serve".into()];
    if let Some(host) = &options.host {
        arguments.push("--host".into());
        arguments.push(host.as_str().into());
    }
    if let Some(port) = options.port {
        arguments.push("--port".into());
        arguments.push(port.to_string().into());
    }
    arguments.extend(options.passthrough.iter().map(OsString::from));
    arguments
}

fn delegate(spec: &HelperSpec, arguments: &[OsString], noun: &str) -> i32 {
    let roots = resources_roots(None);
    let Some(binary) = resolve_helper(spec, &roots) else {
        eprintln!(
            "poracode-cli: {noun} binary was not found; set {} or stage resources/{}/<target>/{}",
            spec.env, spec.resource, spec.name
        );
        return 1;
    };
    #[cfg(unix)]
    if let Err(error) = install_signal_forwarders() {
        eprintln!("poracode-cli: could not install signal forwarding: {error}");
        return 1;
    }
    #[cfg(windows)]
    if let Err(error) = windows_console::install() {
        eprintln!("poracode-cli: could not install console signal forwarding: {error}");
        return 1;
    }
    let mut command = Command::new(&binary);
    command.args(arguments);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Keep the helper out of this console's Ctrl+C group so only the
        // installed handler delivers the forwarded Ctrl+Break.
        command.creation_flags(windows_console::CREATE_NEW_PROCESS_GROUP);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            eprintln!(
                "poracode-cli: could not run {} at {}: {error}",
                spec.name,
                binary.display()
            );
            return 1;
        }
    };
    #[cfg(unix)]
    CHILD_PID.store(i32::try_from(child.id()).unwrap_or(0), Ordering::SeqCst);
    #[cfg(windows)]
    CHILD_PID.store(child.id(), Ordering::SeqCst);
    let status = child.wait();
    #[cfg(unix)]
    CHILD_PID.store(0, Ordering::SeqCst);
    #[cfg(windows)]
    CHILD_PID.store(0, Ordering::SeqCst);
    match status {
        Ok(status) => exit_code(status),
        Err(error) => {
            eprintln!(
                "poracode-cli: lost {} at {}: {error}",
                spec.name,
                binary.display()
            );
            1
        }
    }
}

fn exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    1
}

/// Resolve and run `poracode-hostd --serve ...`.
pub fn run_serve(options: &ServeOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let arguments = serve_arguments(options, &root);
    match spec_for("poracode-hostd") {
        Some(spec) => delegate(spec, &arguments, "hostd"),
        None => {
            eprintln!("poracode-cli: hostd helper specification is missing");
            1
        }
    }
}

/// Resolve and run `poracode-relay --serve ...`.
pub fn run_relay(options: &RelayOptions) -> i32 {
    let arguments = relay_arguments(options);
    match spec_for("poracode-relay") {
        Some(spec) => delegate(spec, &arguments, "relay"),
        None => {
            eprintln!("poracode-cli: relay helper specification is missing");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn serve_arguments_forward_root_bind_flags_and_passthrough() {
        let options = ServeOptions {
            root: Some(PathBuf::from("/ignored")),
            host: Some("0.0.0.0".to_owned()),
            port: Some(8080),
            framed_ipc: true,
            passthrough: vec!["--shutdown-drain-ms".to_owned(), "5".to_owned()],
        };
        let arguments = serve_arguments(&options, Path::new("/root"));
        let rendered: Vec<String> = arguments
            .iter()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            rendered,
            vec![
                "--serve",
                "--root",
                "/root",
                "--host",
                "0.0.0.0",
                "--port",
                "8080",
                "--framed-ipc",
                "--shutdown-drain-ms",
                "5",
            ]
        );
    }

    #[test]
    fn relay_arguments_omit_absent_bind_flags() {
        let options = RelayOptions {
            host: None,
            port: None,
            passthrough: Vec::new(),
        };
        assert_eq!(relay_arguments(&options), vec![OsString::from("--serve")]);
    }
}
