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
use crate::resolve::{release_root, resolve_helper, resources_roots};
use crate::status::default_host_root;
use poracode_hello::backend::{Selection, backend_override, saved_blood};
use poracode_hello::launch::{self, OVERRIDES};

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

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn spec_for(name: &str) -> Option<&'static HelperSpec> {
    HELPERS.iter().find(|spec| spec.name == name)
}

fn read_remote_access_defaults(root: &Path) -> (Option<String>, Option<u16>) {
    let Ok(raw) = std::fs::read_to_string(root.join("settings.json")) else {
        return (None, None);
    };
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return (None, None);
    };
    let Some(ra) = doc
        .get("remoteAccess")
        .and_then(serde_json::Value::as_object)
    else {
        return (None, None);
    };
    let host = ra
        .get("host")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(
            || match ra.get("bindMode").and_then(serde_json::Value::as_str) {
                Some("lan") => Some("0.0.0.0".to_owned()),
                Some("loopback") => Some("127.0.0.1".to_owned()),
                _ => None,
            },
        );
    let port = ra
        .get("port")
        .and_then(serde_json::Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0);
    (host, port)
}

/// Build the `poracode-hostd` argument list.
pub fn serve_arguments(options: &ServeOptions, root: &Path) -> Vec<OsString> {
    let env_host = non_empty_env("PORACODE_REMOTE_ACCESS_HOST");
    let env_port =
        non_empty_env("PORACODE_REMOTE_ACCESS_PORT").and_then(|value| value.parse::<u16>().ok());
    let (settings_host, settings_port) = read_remote_access_defaults(root);
    serve_arguments_with_defaults(
        options,
        root,
        env_host.as_deref().or(settings_host.as_deref()),
        env_port.or(settings_port),
    )
}

fn serve_arguments_with_defaults(
    options: &ServeOptions,
    root: &Path,
    env_host: Option<&str>,
    env_port: Option<u16>,
) -> Vec<OsString> {
    let mut arguments: Vec<OsString> = vec![
        "--serve".into(),
        "--root".into(),
        root.as_os_str().to_os_string(),
    ];
    if let Some(host) = options.host.as_deref().or(env_host) {
        arguments.push("--host".into());
        arguments.push(host.into());
    }
    if let Some(port) = options.port.or(env_port) {
        arguments.push("--port".into());
        arguments.push(port.to_string().into());
    }
    if options.open {
        arguments.push("--open".into());
    }
    if let Some(ns) = &options.profile_namespace {
        arguments.push("--profile-namespace".into());
        arguments.push(ns.into());
    }
    if let Some(mode) = &options.host_mode {
        arguments.push("--host-mode".into());
        arguments.push(mode.into());
    }
    if let Some(ver) = &options.build_version {
        arguments.push("--build-version".into());
        arguments.push(ver.into());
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

fn delegate(
    spec: &HelperSpec,
    arguments: &[OsString],
    noun: &str,
    extra_env: &[(&str, &OsString)],
) -> i32 {
    let roots = resources_roots(None);
    let selected = if spec.name == "poracode-relay" {
        helper_plan(&default_host_root(), &roots).and_then(|p| p.path("relay"))
    } else {
        None
    };
    let pin_relay = selected.is_some();
    let Some(binary) = selected.or_else(|| resolve_helper(spec, &roots)) else {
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
    if pin_relay || non_empty_env(spec.env).is_none() {
        command.env(spec.env, &binary);
    }
    for (key, value) in extra_env {
        command.env(key, value);
    }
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

/// Give `command` this terminal and return its exit code.
///
/// On Unix it replaces this process. On Windows it stays in this console's
/// Ctrl+C group, and this process only waits for it.
pub(crate) fn run_in_foreground(mut command: Command) -> i32 {
    #[cfg(unix)]
    let result = {
        use std::os::unix::process::CommandExt;
        Err(command.exec())
    };
    #[cfg(windows)]
    let result = windows_console::install().and_then(|()| command.status());
    match result {
        Ok(status) => exit_code(status),
        Err(error) => {
            eprintln!(
                "poracode-cli: could not run {}: {error}",
                command.get_program().to_string_lossy()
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

/// Only installed resources (or an explicit absolute developer root) are
/// eligible. Windows services and direct hostd launches also resolve in hostd.
fn helper_plan(root: &Path, roots: &[std::path::PathBuf]) -> Option<Selection> {
    if launch::pinned_service() {
        return None;
    }
    let hostd = spec_for("poracode-hostd").and_then(|spec| resolve_helper(spec, roots));
    let resources = launch::resources(hostd.as_deref())?;
    // Explicit Rust pins the installed Rust tree even if another launch left
    // a Blood path in the environment. Preserve normal developer discovery
    // when the user has not selected a backend.
    let selection = backend_override();
    let requested = selection.unwrap_or_else(|| saved_blood(root));
    (requested || selection.is_some()).then(|| Selection::resolve(Some(resources), requested, None))
}

/// Resolve and run `poracode-hostd --serve ...`.
pub fn run_serve(options: &ServeOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let resolved = if options.framed_ipc {
        options.clone()
    } else {
        match crate::standalone::saved_serve_options(options, &root) {
            Ok(resolved) => resolved,
            Err(error) => {
                eprintln!("poracode-cli: {error}");
                return 1;
            }
        }
    };
    let mut arguments = serve_arguments(&resolved, &root);
    let headless = non_empty_env("PORACODE_HEADLESS_SERVER").as_deref() == Some("1");
    let release = release_root();
    let mut extra_env_owned: Vec<(&'static str, OsString)> = Vec::new();
    if !options.framed_ipc || headless || release.is_some() {
        let has_flag = |flag: &str| {
            options
                .passthrough
                .iter()
                .any(|arg| arg == flag || arg.starts_with(&format!("{flag}=")))
        };
        if !options.framed_ipc && !has_flag("--server-banner") {
            arguments.push("--server-banner".into());
        }
        if !has_flag("--host-control") {
            arguments.push("--host-control".into());
        }
        if !has_flag("--profile-namespace")
            && let Some(base_dir) = non_empty_env("PORACODE_BASE_DIR")
        {
            arguments.push("--profile-namespace".into());
            arguments.push(base_dir.into());
        }
        if !has_flag("--web-root") {
            if let Some(web_root) = non_empty_env("PORACODE_WEB_ROOT") {
                arguments.push("--web-root".into());
                arguments.push(web_root.into());
            } else if let Some(release_dir) = &release {
                let renderer = release_dir.join("renderer");
                if renderer.join("index.html").is_file() {
                    arguments.push("--web-root".into());
                    arguments.push(renderer.into_os_string());
                }
            }
        }
        if non_empty_env("PORACODE_COMPUTER_USE_HELPER_ROOT").is_none()
            && let Some(release_dir) = &release
        {
            let cu_root = release_dir.join("resources").join("computer-use-helper");
            if cu_root.is_dir() {
                extra_env_owned.push((
                    "PORACODE_COMPUTER_USE_HELPER_ROOT",
                    cu_root.into_os_string(),
                ));
            }
        }
        let roots = resources_roots(None);
        let plan = helper_plan(&root, &roots);
        if let Some(selected) = plan.as_ref() {
            if selected.active() {
                for (key, slot) in OVERRIDES {
                    if let Some(path) = selected.path(slot) {
                        extra_env_owned.push((key, path.into_os_string()));
                    }
                }
            } else if let Some(reason) = selected.status()["fallbackReason"].as_str() {
                extra_env_owned.push(("PORACODE_HELPER_FALLBACK", reason.into()));
            }
        }
        for (name, flag) in [
            ("poracode-hostdb-writer", "--hostdb-writer"),
            ("poracode-execd", "--execd"),
            ("poracode-mcp-relay", "--mcp-relay"),
            ("poracode-credstore", "--credstore"),
        ] {
            if !has_flag(flag)
                && let Some(path) = plan
                    .as_ref()
                    .and_then(|p| p.path(flag.trim_start_matches('-')))
                    .filter(|path| path.is_file())
                    .or_else(|| spec_for(name).and_then(|spec| resolve_helper(spec, &roots)))
            {
                arguments.push(flag.into());
                arguments.push(path.into_os_string());
            }
        }
    }
    if let Some(dir) = &release {
        match crate::standalone::installed_staging_args(dir, &root) {
            Ok(staging) => arguments.extend(staging),
            Err(error) => {
                eprintln!("poracode-cli: {error}");
                return 1;
            }
        }
    }
    let extra_env_refs: Vec<(&str, &OsString)> =
        extra_env_owned.iter().map(|(k, v)| (*k, v)).collect();
    match spec_for("poracode-hostd") {
        Some(spec) => delegate(spec, &arguments, "hostd", &extra_env_refs),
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
        Some(spec) => delegate(spec, &arguments, "relay", &[]),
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
            ..ServeOptions::default()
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
    fn serve_arguments_fall_back_to_env_host_and_port() {
        let options = ServeOptions::default();
        let arguments = serve_arguments_with_defaults(
            &options,
            Path::new("/root"),
            Some("127.0.0.1"),
            Some(49200),
        );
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
                "127.0.0.1",
                "--port",
                "49200"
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

    #[test]
    fn serve_arguments_read_settings_json_remote_access_and_forward_new_flags()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        std::fs::write(
            dir.path().join("settings.json"),
            r#"{"remoteAccess":{"bindMode":"lan","port":49222}}"#,
        )?;
        let options = ServeOptions {
            open: true,
            profile_namespace: Some("staging".to_owned()),
            host_mode: Some("cli".to_owned()),
            build_version: Some("2.1.0".to_owned()),
            ..ServeOptions::default()
        };
        let args = serve_arguments(&options, dir.path());
        let rendered: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            rendered,
            vec![
                "--serve",
                "--root",
                &dir.path().to_string_lossy(),
                "--host",
                "0.0.0.0",
                "--port",
                "49222",
                "--open",
                "--profile-namespace",
                "staging",
                "--host-mode",
                "cli",
                "--build-version",
                "2.1.0",
            ]
        );
        Ok(())
    }
}
