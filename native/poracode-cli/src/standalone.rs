//! Standalone zero-Node lifecycle commands for `poracode-cli`.
//!
//! Covers `pair`, `stop`, `up`, `update`, `uninstall`, and `upgrade` so a
//! self-contained installation can configure remote access, control its live
//! owner, validate/extract upgrade tarballs, and uninstall without Node.js.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use crate::args::{
    PairOptions, StopOptions, UninstallOptions, UpOptions, UpdateOptions, UpgradeOptions,
};
use crate::doctor::{HELPERS, HelperSpec};
use crate::resolve::{
    binary_file_name, executable_directory, release_root, resolve_helper, resources_roots,
    target_ids,
};
use crate::status::{OwnerState, default_host_root, inspect, owner_generation, parent_pid};
use crate::up_reachability::{Addresses, has_saved_tls};

mod self_update;

const SETTINGS_FILE: &str = "settings.json";
const SETTINGS_VERSION_KEY: &str = "$poracodeSettingsVersion";
const SETTINGS_DOCUMENT_BASE_VERSION: u64 = 3;
const MAX_SETTINGS_BYTES: u64 = 16 * 1024 * 1024;
const MAX_WRAPPER_SCAN_BYTES: u64 = 64 * 1024;
const INSTALLER_SHIM_MARKER: &str = "rem poracode-installer-shim v1";
const OWNER_STOP_TIMEOUT_SECS: u64 = 10;

fn background_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let command = Command::new(program);
    #[cfg(windows)]
    let command = {
        use std::os::windows::process::CommandExt;
        let mut command = command;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        command
    };
    command
}

#[cfg(windows)]
mod windows_stdio {
    use std::ffi::c_void;
    use std::ptr::without_provenance_mut;

    const STD_INPUT_HANDLE: u32 = 0xFFFF_FFF6;
    const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5;
    const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4;
    const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(n_std_handle: u32) -> *mut c_void;
        fn GetHandleInformation(h_object: *mut c_void, lpdw_flags: *mut u32) -> i32;
        fn SetHandleInformation(h_object: *mut c_void, dw_mask: u32, dw_flags: u32) -> i32;
    }

    pub struct StdioInheritGuard {
        saved: Vec<(*mut c_void, u32)>,
    }

    impl StdioInheritGuard {
        /// Temporarily clear `HANDLE_FLAG_INHERIT` on standard handles so a
        /// detached child spawned with `Stdio::null()` does not inherit pipe
        /// ends held by a parent test/launcher process.
        pub fn disable_inheritance() -> Self {
            let invalid = without_provenance_mut::<c_void>(usize::MAX);
            let mut saved = Vec::with_capacity(3);
            for std_id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
                // SAFETY: `GetStdHandle` accepts standard handle selectors and
                // returns null, `INVALID_HANDLE_VALUE`, or a process handle.
                let handle = unsafe { GetStdHandle(std_id) };
                if handle.is_null() || handle == invalid {
                    continue;
                }
                let mut flags = 0u32;
                // SAFETY: `handle` is valid and `flags` is stack-allocated.
                if unsafe { GetHandleInformation(handle, &raw mut flags) } != 0
                    && (flags & HANDLE_FLAG_INHERIT) != 0
                    // SAFETY: clearing `HANDLE_FLAG_INHERIT` temporarily stops
                    // child processes from inheriting our stdio handles.
                    && unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } != 0
                {
                    saved.push((handle, flags & HANDLE_FLAG_INHERIT));
                }
            }
            Self { saved }
        }
    }

    impl Drop for StdioInheritGuard {
        fn drop(&mut self) {
            for (handle, original_flag) in self.saved.drain(..) {
                // SAFETY: restores the exact `HANDLE_FLAG_INHERIT` bit captured
                // in `disable_inheritance`.
                unsafe {
                    SetHandleInformation(handle, HANDLE_FLAG_INHERIT, original_flag);
                }
            }
        }
    }
}

fn resolve_tar_program() -> OsString {
    #[cfg(windows)]
    {
        let system_root = non_empty_env("SystemRoot")
            .or_else(|| non_empty_env("windir"))
            .unwrap_or_else(|| "C:\\Windows".to_owned());
        let bsdtar = PathBuf::from(system_root).join("System32").join("tar.exe");
        if bsdtar.is_file() {
            return bsdtar.into_os_string();
        }
    }
    OsString::from("tar")
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn hostd_spec() -> Option<&'static HelperSpec> {
    HELPERS.iter().find(|spec| spec.name == "poracode-hostd")
}

fn resolve_hostd() -> Result<PathBuf, String> {
    let spec = hostd_spec().ok_or_else(|| "hostd helper specification is missing".to_owned())?;
    let roots = resources_roots(None);
    resolve_helper(spec, &roots).ok_or_else(|| {
        format!(
            "hostd binary was not found; set {} or stage resources/{}/<target>/{}",
            spec.env, spec.resource, spec.name
        )
    })
}

/// Request a one-time pairing URL from the live `HostControlServer`.
pub fn run_pair(options: &PairOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let hostd = match resolve_hostd() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            return 1;
        }
    };
    let mut command = background_command(&hostd);
    command.args(["--ssh-pair", "--root"]).arg(&root);
    if let Some(scope) = options.scope.as_deref() {
        command.args(["--scope", scope]);
    }
    let output = match command.output() {
        Ok(output) => output,
        Err(error) => {
            eprintln!("poracode-cli: could not run {}: {error}", hostd.display());
            return 1;
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let trimmed = stderr.trim();
        if trimmed.is_empty() {
            eprintln!("poracode-cli: pairing request failed");
        } else {
            eprintln!("{trimmed}");
        }
        return output.status.code().unwrap_or(1);
    }
    let parsed: Value = match serde_json::from_slice(&output.stdout) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("poracode-cli: invalid pairing response: {error}");
            return 1;
        }
    };
    if options.json {
        match serde_json::to_string(&parsed) {
            Ok(line) => println!("{line}"),
            Err(error) => {
                eprintln!("poracode-cli: could not serialize pairing response: {error}");
                return 1;
            }
        }
    } else if let Some(url) = parsed.get("pairingUrl").and_then(Value::as_str) {
        println!("{url}");
    } else {
        eprintln!("poracode-cli: pairing response missing pairingUrl");
        return 1;
    }
    0
}

/// The running owner's generation, only if `pid` is that owner or started it
/// (a launcher knows the `serve` process, not the host inside it).
fn owner_if_started_by(root: &Path, pid: u32) -> Result<String, String> {
    let owner = inspect(root)
        .pid
        .filter(|owner| *owner == pid || parent_pid(*owner) == Some(pid))
        .ok_or("the running owner is not the expected child process; refusing to stop it")?;
    owner_generation(root, owner)
}

/// Request graceful shutdown of the live `HostControlServer`.
pub fn run_stop(options: &StopOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let expected_generation = match options.if_pid.map(|pid| owner_if_started_by(&root, pid)) {
        Some(Err(error)) => {
            eprintln!("poracode-cli: {error}");
            return 1;
        }
        generation => generation.and_then(Result::ok),
    };
    let hostd = match resolve_hostd() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            return 1;
        }
    };
    let mut command = background_command(&hostd);
    command.args(["--host-stop", "--root"]).arg(&root);
    if let Some(generation) = expected_generation {
        command.args(["--owner-generation", &generation]);
    }
    let output = match command.output() {
        Ok(output) => output,
        Err(error) => {
            eprintln!("poracode-cli: could not run {}: {error}", hostd.display());
            return 1;
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let trimmed = stderr.trim();
        if trimmed.is_empty() {
            eprintln!("poracode-cli: stop request failed");
        } else {
            eprintln!("{trimmed}");
        }
        return output.status.code().unwrap_or(1);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        println!("stopped");
    } else {
        println!("{trimmed}");
    }
    0
}

/// Merge `remoteAccess` settings into `<host_root>/settings.json`.
fn confirm_restart() -> bool {
    print!("Restart the background service and stop running turns? [y/N] ");
    let _ = std::io::stdout().flush();
    let mut answer = String::new();
    std::io::stdin().read_line(&mut answer).is_ok() && answer.trim().eq_ignore_ascii_case("y")
}

pub fn run_up(options: &UpOptions) -> i32 {
    use std::io::IsTerminal;
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let addresses = Addresses::detect();
    let interactive = std::io::stdin().is_terminal() && std::io::stderr().is_terminal();
    let planned = saved_remote(&root).and_then(|saved| {
        let options =
            choose_reachability(options, &saved, &addresses, interactive, &mut |question| {
                eprint!("{question}");
                let mut answer = String::new();
                std::io::stdin()
                    .read_line(&mut answer)
                    .map_err(|error| error.to_string())?;
                Ok(answer)
            })?;
        // A LAN listener is always encrypted here; plaintext needs an
        // acknowledgement `up` never gives on the user's behalf.
        let needs_tls = options.bind_mode.as_deref() == Some("lan")
            && !has_saved_tls(&saved)
            && non_empty_env("PORACODE_REMOTE_TLS_CERT").is_none();
        Ok((options, needs_tls))
    });
    let (options, needs_tls) = match planned {
        Ok(planned) => planned,
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            return 1;
        }
    };
    let options = &options;
    let managed = !options.no_service
        && cfg!(any(windows, target_os = "linux", target_os = "macos"))
        && release_root().is_some();
    if managed {
        let confirm = || !interactive || confirm_restart();
        match self_update::run_shared(&confirm) {
            Ok(None) => {}
            Ok(Some(code)) => return code,
            Err(error) => {
                eprintln!("poracode-cli: {error}");
                return 1;
            }
        }
    }
    let mut running = None;
    let service = if managed {
        if options
            .relay_host
            .as_deref()
            .is_some_and(|value| !valid_relay_url(value))
        {
            eprintln!(
                "poracode-cli: the relay URL must not carry credentials, a query, or a fragment"
            );
            return 1;
        }
        let service_lock = match crate::service_native::installation_prefix()
            .and_then(|prefix| PrefixLock::acquire(&prefix, "service-up"))
        {
            Ok(lock) => lock,
            Err(error) => {
                eprintln!("poracode-cli: {error}");
                return 1;
            }
        };
        let service = match crate::service_native::prepare(&root) {
            Ok(service) => service,
            Err(error) => {
                eprintln!("poracode-cli: {error}");
                return 1;
            }
        };
        let owner = inspect(&root);
        match (owner.owner, owner.pid) {
            (OwnerState::Stopped, _) => {}
            (OwnerState::Live, Some(pid)) => {
                if let Err(error) =
                    crate::service_native::qualify_running(&service.0, &service.1, &service.2, pid)
                {
                    eprintln!("poracode-cli: {error}");
                    return 1;
                }
                let changed = match up_settings_changed(&root, options) {
                    Ok(changed) => changed,
                    Err(error) => {
                        eprintln!("poracode-cli: {error}");
                        return 1;
                    }
                };
                if !changed && !needs_tls {
                    drop(service_lock);
                    println!("The background service is already running.");
                    println!("{}", reachability_line(&root, &addresses));
                    return maybe_pair_after_up(options, &root);
                }
                if std::io::stdin().is_terminal()
                    && std::io::stdout().is_terminal()
                    && !confirm_restart()
                {
                    eprintln!("poracode-cli: service was left unchanged");
                    return 1;
                }
                running = Some(pid);
            }
            _ => {
                eprintln!("poracode-cli: host ownership is uncertain; service was left unchanged");
                return 1;
            }
        }
        Some((service, service_lock))
    } else {
        None
    };
    // After any restart confirmation, so a declined run leaves nothing behind.
    if needs_tls && let Err(error) = save_profile_tls(&root) {
        eprintln!("poracode-cli: {error}");
        return 1;
    }
    match apply_up_settings(&root, options) {
        Ok(outcome) => {
            if !outcome.saved_flags.is_empty() {
                println!(
                    "Saved remote access settings: {}",
                    outcome.saved_flags.join(" ")
                );
            }
            println!("Configured bind mode: {}", outcome.effective_bind_mode);
            println!("{}", reachability_line(&root, &addresses));
            if let Some((paths, lock)) = service {
                let (root, executable, definitions) = &paths;
                if let Err(error) = lock.check() {
                    eprintln!("poracode-cli: {error}");
                    return 1;
                }
                if let Err(error) = saved_serve_options(&crate::args::ServeOptions::default(), root)
                {
                    eprintln!(
                        "poracode-cli: settings saved, but service activation refused: {error}"
                    );
                    return 1;
                }
                let activation = match running {
                    Some(pid) => crate::service_native::restart_running(
                        root,
                        executable,
                        definitions,
                        pid,
                        #[cfg(target_os = "macos")]
                        &lock,
                        || {
                            if inspect(root).pid != Some(pid) {
                                return Err("host owner changed before shutdown".into());
                            }
                            let generation = owner_generation(root, pid)?;
                            let control =
                                release_hostd(&release_root().ok_or("Missing service release.")?)?;
                            if !owner_executable_matches(pid, &control) {
                                return Err(
                                    "The service owner is outside the installed release.".into()
                                );
                            }
                            let output = background_command(control)
                                .args(["--host-stop", "--root"])
                                .arg(root)
                                .args(["--owner-generation", &generation])
                                .output()
                                .map_err(|error| error.to_string())?;
                            if !output.status.success() {
                                return Err("authenticated host shutdown failed".into());
                            }
                            Ok(())
                        },
                    ),
                    None => crate::service_native::install_and_start(
                        root,
                        executable,
                        definitions,
                        #[cfg(target_os = "macos")]
                        &lock,
                    ),
                };
                if let Err(error) = activation {
                    eprintln!(
                        "poracode-cli: settings saved, but service activation failed: {error}"
                    );
                    return 1;
                }
                drop(lock);
                println!("Background service started.");
                return maybe_pair_after_up(options, root);
            }
            if options.no_service {
                println!("No background service was changed (--no-service).");
            } else {
                println!(
                    "No background service was changed. Native service installation is unavailable for this release or platform."
                );
            }
            println!("Saved settings apply the next time the server starts.");
            0
        }
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            1
        }
    }
}

/// What `serve` will read from this profile: the saved settings under the
/// server configuration file.
fn saved_remote(root: &Path) -> Result<Map<String, Value>, String> {
    let doc = read_settings_object(&root.join(SETTINGS_FILE))?;
    let mut remote = doc
        .get("remoteAccess")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let path = crate::server_config::default_config_path(root);
    let config = crate::server_config::load(&path)?.unwrap_or_default();
    crate::server_config::apply(&mut remote, &config, false, None);
    Ok(remote)
}

/// Save remote access fields where the next `serve` will read them: the server
/// configuration file when there is one, else the profile's settings.
fn save_remote_fields(root: &Path, fields: Vec<(&str, Value)>) -> Result<(), String> {
    let config_path = crate::server_config::default_config_path(root);
    let in_config = crate::server_config::load(&config_path)?.is_some();
    let path = if in_config {
        config_path
    } else {
        root.join(SETTINGS_FILE)
    };
    let mut doc = read_settings_object(&path)?;
    let fields = fields
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value));
    if in_config {
        doc.extend(fields);
    } else {
        doc.entry(SETTINGS_VERSION_KEY)
            .or_insert_with(|| json!(SETTINGS_DOCUMENT_BASE_VERSION));
        let mut remote = doc
            .get("remoteAccess")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        remote.extend(fields);
        doc.insert("remoteAccess".to_owned(), Value::Object(remote));
        ensure_private_dir(root)?;
    }
    let mut encoded = serde_json::to_string_pretty(&Value::Object(doc))
        .map_err(|error| format!("could not serialize settings: {error}"))?;
    encoded.push('\n');
    write_private_atomic(&path, encoded.as_bytes())
}

/// Flags win; otherwise an interactive run asks, and a script keeps what is
/// saved or is told which flag to pass. Nothing is written here.
fn choose_reachability(
    options: &UpOptions,
    saved: &Map<String, Value>,
    addresses: &Addresses,
    interactive: bool,
    ask: &mut dyn FnMut(&str) -> Result<String, String>,
) -> Result<UpOptions, String> {
    let mut options = options.clone();
    if options.bind_mode.is_some() || options.host.is_some() || options.relay_host.is_some() {
        return Ok(options);
    }
    if interactive {
        let mode = crate::up_reachability::prompt_bind_mode(saved, addresses, ask)?;
        options.bind_mode = Some(mode.to_owned());
    } else if options.port.is_none()
        && !["bindMode", "host", "relayUrl"]
            .iter()
            .any(|key| saved.contains_key(*key))
    {
        return Err(
            "Choose how your other devices reach this machine: --tailnet (Tailscale), --lan (the local network, over HTTPS) or --local-only (this machine only); --relay-url URL adds a relay. Nothing was changed."
                .to_owned(),
        );
    }
    Ok(options)
}

fn save_profile_tls(root: &Path) -> Result<(), String> {
    let profile = crate::server_config::profile_directory(root);
    let tls = crate::up_reachability::ensure_profile_tls(
        &profile,
        &crate::up_reachability::run_init_tls,
    )?;
    if tls.created {
        println!("Created self-signed TLS material for the LAN listener.");
    }
    let path = |path: &Path| path.to_str().map(str::to_owned).ok_or("invalid TLS path");
    save_remote_fields(
        root,
        vec![
            ("tlsCert", json!(path(&tls.cert)?)),
            ("tlsKey", json!(path(&tls.key)?)),
        ],
    )
}

fn reachability_line(root: &Path, addresses: &Addresses) -> String {
    match saved_remote(root) {
        Ok(saved) => crate::up_reachability::describe(&saved, addresses),
        Err(error) => error,
    }
}

fn up_settings_changed(root: &Path, options: &UpOptions) -> Result<bool, String> {
    let mut remote = saved_remote(root)?;
    // An unsaved bind mode is the loopback default.
    remote
        .entry("bindMode")
        .or_insert_with(|| json!("loopback"));
    Ok([
        (
            "bindMode",
            options.bind_mode.as_ref().map(|value| json!(value)),
        ),
        ("host", options.host.as_ref().map(|value| json!(value))),
        ("port", options.port.map(|value| json!(value))),
        (
            "relayUrl",
            options.relay_host.as_ref().map(|value| json!(value)),
        ),
    ]
    .iter()
    .any(|(key, value)| {
        value
            .as_ref()
            .is_some_and(|value| remote.get(*key) != Some(value))
    }))
}

fn wait_for_owner(
    root: &Path,
    timeout: Duration,
    ready: impl Fn(&crate::status::OwnerStatus) -> bool,
) -> Option<crate::status::OwnerStatus> {
    use notify::{EventKind, RecursiveMode, Watcher};
    use std::sync::mpsc::{RecvTimeoutError, sync_channel};

    let deadline = Instant::now() + timeout;
    let (wake, events) = sync_channel(1);
    // Watch the directory before inspecting the owner to catch atomic
    // replacements and removals, including changes during the first read.
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.as_ref().is_ok_and(|event| {
            !event.need_rescan()
                && (matches!(event.kind, EventKind::Access(_))
                    || !event.paths.iter().any(|path| {
                        path.file_name().is_some_and(|name| {
                            name == crate::status::OWNER_JSON_FILE || name == "host-control.json"
                        })
                    }))
        }) {
            return;
        }
        let _ = wake.try_send(event.is_ok());
    })
    .and_then(|mut watcher| {
        watcher.watch(root, RecursiveMode::NonRecursive)?;
        Ok(watcher)
    })
    .ok();
    loop {
        let owner = inspect(root);
        if ready(&owner) {
            return Some(owner);
        }
        let remaining = deadline.checked_duration_since(Instant::now())?;
        if watcher.is_some() {
            if matches!(
                events.recv_timeout(remaining),
                Ok(false) | Err(RecvTimeoutError::Disconnected)
            ) {
                watcher = None;
            }
        } else {
            // Some filesystems provide no native notifications.
            std::thread::sleep(remaining.min(Duration::from_millis(250)));
        }
    }
}

fn maybe_pair_after_up(options: &UpOptions, root: &Path) -> i32 {
    use std::io::IsTerminal;
    if options.no_pair || !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return 0;
    }
    let Ok(saved) = saved_remote(root) else {
        return 1;
    };
    if !crate::up_reachability::reachable(&saved, &Addresses::detect()) {
        return 0;
    }
    println!("Waiting for the service to answer...");
    if wait_for_owner(root, Duration::from_secs(10), |owner| {
        owner.owner == OwnerState::Live
    })
    .is_none()
    {
        eprintln!("poracode-cli: service did not become ready for pairing");
        return 1;
    }
    println!("Scan the code with the Poracode app, or open the link on your other device.");
    // The server CLI draws the QR code; the plain link stands in without Node.
    let profile = crate::server_config::profile_directory(root);
    let args = ["pairings", "create", "--qr"].map(str::to_owned);
    let drawn = crate::server_cli::command_for(&args)
        .and_then(Result::ok)
        .map(|mut command| {
            command.env("PORACODE_BASE_DIR", profile);
            crate::delegate::run_in_foreground(command)
        });
    if drawn == Some(0) {
        return 0;
    }
    run_pair(&PairOptions {
        root: Some(root.to_owned()),
        ..PairOptions::default()
    })
}

struct UpOutcome {
    saved_flags: Vec<String>,
    effective_bind_mode: String,
}

fn apply_up_settings(root: &Path, options: &UpOptions) -> Result<UpOutcome, String> {
    let existing_bind_mode = saved_remote(root)?
        .get("bindMode")
        .and_then(Value::as_str)
        .map(str::to_owned);

    let mut remote_access = Vec::new();
    let mut saved_flags = Vec::new();
    let effective_bind_mode = if let Some(mode) = &options.bind_mode {
        remote_access.push(("bindMode", json!(mode)));
        saved_flags.push("--bind-mode".to_owned());
        saved_flags.push(mode.clone());
        mode.clone()
    } else {
        existing_bind_mode.unwrap_or_else(|| "loopback".to_owned())
    };

    if let Some(host) = &options.host {
        remote_access.push(("host", json!(host)));
        saved_flags.push("--host".to_owned());
    }
    if let Some(port) = options.port {
        remote_access.push(("port", json!(port)));
        saved_flags.push("--port".to_owned());
        saved_flags.push(port.to_string());
    }
    if let Some(relay) = &options.relay_host {
        remote_access.push(("relayUrl", json!(relay)));
        saved_flags.push("--relay-url".to_owned());
    }

    save_remote_fields(root, remote_access)?;

    Ok(UpOutcome {
        saved_flags,
        effective_bind_mode,
    })
}

fn valid_relay_url(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "wss" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

pub(crate) fn saved_serve_options(
    options: &crate::args::ServeOptions,
    root: &Path,
) -> Result<crate::args::ServeOptions, String> {
    let config_path = options
        .config
        .clone()
        .unwrap_or_else(|| crate::server_config::default_config_path(root));
    let config = crate::server_config::load(&config_path)?;
    if config.is_some() {
        eprintln!("poracode-cli: config file: {}", config_path.display());
    }
    resolve_serve_options(
        options,
        root,
        &config.unwrap_or_default(),
        &non_empty_env,
        &crate::server_config::tailnet_ipv4,
    )
}

fn resolve_serve_options(
    options: &crate::args::ServeOptions,
    root: &Path,
    config: &crate::server_config::ServerConfig,
    env: &dyn Fn(&str) -> Option<String>,
    tailnet_address: &dyn Fn() -> Option<String>,
) -> Result<crate::args::ServeOptions, String> {
    let doc = read_settings_object(&root.join(SETTINGS_FILE))?;
    let mut remote = doc
        .get("remoteAccess")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let env_host = env("PORACODE_REMOTE_ACCESS_HOST");
    let env_mode = crate::server_config::environment_bind_mode(env("PORACODE_REMOTE_BIND_MODE"));
    crate::server_config::apply(&mut remote, config, env_host.is_some(), env_mode.as_deref());
    let remote = &remote;
    let mut resolved = options.clone();
    let mode = remote
        .get("bindMode")
        .and_then(Value::as_str)
        .unwrap_or("loopback");
    if !matches!(mode, "loopback" | "lan" | "tailnet") {
        return Err("saved bind mode is invalid".into());
    }
    let tls_cert = env("PORACODE_REMOTE_TLS_CERT");
    let tls_key = env("PORACODE_REMOTE_TLS_KEY");
    let tls_configured = resolve_saved_tls(
        &mut resolved,
        remote,
        tls_cert.as_deref(),
        tls_key.as_deref(),
    )?;
    let lan_acknowledged = env("PORACODE_ALLOW_PLAINTEXT_LAN").as_deref() == Some("1");
    if mode == "lan" && !tls_configured && !lan_acknowledged {
        return Err("saved LAN binding requires TLS or PORACODE_ALLOW_PLAINTEXT_LAN=1".into());
    }
    let saved_host = remote.get("host").and_then(Value::as_str);
    let host = resolved
        .host
        .as_deref()
        .or(env_host.as_deref())
        .or(saved_host);
    let detected = (mode == "tailnet" && host.is_none())
        .then(tailnet_address)
        .flatten();
    if mode == "tailnet" && host.is_none() && detected.is_none() {
        eprintln!("poracode-cli: no Tailscale address found, listening on loopback only");
    }
    let selected_host = host.or(detected.as_deref()).unwrap_or(if mode == "lan" {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    });
    let exposure = selected_host.parse::<std::net::IpAddr>().ok();
    let loopback = selected_host.eq_ignore_ascii_case("localhost")
        || exposure.is_some_and(|ip| ip.is_loopback());
    let tailnet = matches!(exposure, Some(std::net::IpAddr::V4(ip)) if matches!(ip.octets(), [100, 64..=127, _, _]));
    if mode == "tailnet" && !loopback && !tailnet {
        return Err("saved tailnet binding requires a tailnet or loopback address".into());
    }
    if !loopback && !tailnet && !tls_configured && !lan_acknowledged {
        return Err("saved network binding requires TLS or PORACODE_ALLOW_PLAINTEXT_LAN=1".into());
    }
    if resolved.host.is_none() && (host.is_some() || remote.contains_key("bindMode")) {
        resolved.host = Some(selected_host.to_owned());
    }
    if resolved.port.is_none() {
        resolved.port =
            env("PORACODE_REMOTE_ACCESS_PORT").and_then(|value| value.parse::<u16>().ok());
    }
    if resolved.port.is_none()
        && let Some(port) = remote.get("port")
    {
        resolved.port = Some(
            port.as_u64()
                .and_then(|value| u16::try_from(value).ok())
                .ok_or("saved port is invalid")?,
        );
    }
    let explicit_relay = options.passthrough.iter().any(|arg| {
        let flag = arg.split('=').next().unwrap_or_default();
        matches!(flag, "--relay-url" | "--relay-addr")
    }) || env("PORACODE_REMOTE_RELAY_URL").is_some()
        || env("PORACODE_HOSTD_RELAY_ADDR").is_some();
    if !explicit_relay && let Some(relay) = remote.get("relayUrl") {
        let value = relay.as_str().ok_or("saved relay URL is invalid")?;
        if !valid_relay_url(value) {
            return Err(
                "saved relay URL must be a secure URL without credentials, query, or fragment"
                    .into(),
            );
        }
        resolved.passthrough.push("--relay-url".into());
        resolved.passthrough.push(value.to_owned());
    }
    let has_flag = |flag: &str| {
        options
            .passthrough
            .iter()
            .any(|arg| arg.split('=').next() == Some(flag))
    };
    let proxies = options.trusted_proxies.clone().or_else(|| {
        env("PORACODE_REMOTE_TRUSTED_PROXIES")
            .is_none()
            .then(|| config.trusted_proxies())
            .flatten()
    });
    if let Some(proxies) = proxies {
        resolved
            .passthrough
            .extend(["--trusted-proxies".into(), proxies]);
    }
    let drain =
        crate::server_config::drain_deadline_ms(env("PORACODE_SHUTDOWN_DRAIN_DEADLINE_MS"), config);
    if let Some(drain) = drain.filter(|_| !has_flag("--shutdown-drain-ms")) {
        resolved
            .passthrough
            .extend(["--shutdown-drain-ms".into(), drain.to_string()]);
    }
    let level = config
        .text("logLevel")
        .filter(|_| env("PORACODE_LOG_LEVEL").is_none())
        .map(str::to_owned);
    for (flag, value) in [
        ("--log-level", level),
        (
            "--log-max-bytes",
            config.number("logMaxBytes").map(|n| n.to_string()),
        ),
        (
            "--log-max-files",
            config.number("logMaxFiles").map(|n| n.to_string()),
        ),
    ] {
        if let Some(value) = value.filter(|_| !has_flag(flag)) {
            resolved.passthrough.extend([flag.into(), value]);
        }
    }
    Ok(resolved)
}

fn resolve_saved_tls(
    options: &mut crate::args::ServeOptions,
    remote: &Map<String, Value>,
    env_cert: Option<&str>,
    env_key: Option<&str>,
) -> Result<bool, String> {
    let explicit_cert = options
        .passthrough
        .iter()
        .any(|arg| arg == "--tls-cert" || arg.starts_with("--tls-cert="));
    let explicit_key = options
        .passthrough
        .iter()
        .any(|arg| arg == "--tls-key" || arg.starts_with("--tls-key="));
    if explicit_cert || explicit_key {
        if explicit_cert != explicit_key {
            return Err("TLS certificate and key must be configured together".into());
        }
        return Ok(true);
    }
    let (cert, key) = if env_cert.is_some() || env_key.is_some() {
        (env_cert, env_key)
    } else {
        if ["tlsCert", "tlsKey"].iter().any(|key| {
            remote.get(*key).is_some_and(|value| {
                !value.is_null() && value.as_str().is_none_or(|value| value.trim().is_empty())
            })
        }) {
            return Err("saved TLS certificate and key paths must be nonempty strings".into());
        }
        (
            remote.get("tlsCert").and_then(Value::as_str),
            remote.get("tlsKey").and_then(Value::as_str),
        )
    };
    match (
        cert.filter(|value| !value.trim().is_empty()),
        key.filter(|value| !value.trim().is_empty()),
    ) {
        (Some(cert), Some(key)) => {
            options.passthrough.extend([
                "--tls-cert".into(),
                cert.into(),
                "--tls-key".into(),
                key.into(),
            ]);
            Ok(true)
        }
        (None, None) => Ok(false),
        _ => Err("TLS certificate and key must be configured together".into()),
    }
}

fn read_settings_object(path: &Path) -> Result<Map<String, Value>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "{} must be a regular file, not a symlink",
                    path.display()
                ));
            }
            if meta.len() > MAX_SETTINGS_BYTES {
                return Err(format!("{} exceeds maximum settings size", path.display()));
            }
            let raw = fs::read_to_string(path)
                .map_err(|error| format!("could not read {}: {error}", path.display()))?;
            let parsed: Value = serde_json::from_str(&raw)
                .map_err(|error| format!("{} contains invalid JSON: {error}", path.display()))?;
            let Some(obj) = parsed.as_object() else {
                return Err(format!("{} must contain a JSON object", path.display()));
            };
            if let Some(version) = obj.get(SETTINGS_VERSION_KEY)
                && !matches!(version.as_u64(), Some(1..=6))
            {
                return Err(format!(
                    "{} has unsupported settings version {version}",
                    path.display()
                ));
            }
            Ok(obj.clone())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(format!("could not inspect {}: {error}", path.display())),
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    if dir.exists() {
        let meta = fs::symlink_metadata(dir)
            .map_err(|error| format!("could not inspect {}: {error}", dir.display()))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!("{} must be a regular directory", dir.display()));
        }
        return Ok(());
    }
    fs::create_dir_all(dir)
        .map_err(|error| format!("could not create {}: {error}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("could not restrict {}: {error}", dir.display()))?;
    }
    Ok(())
}

pub(crate) fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no parent directory", path.display()))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("settings.json");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(".{file_name}.{}.{nanos}.tmp", std::process::id()));

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }
    let write_res = (|| -> std::io::Result<()> {
        let mut file = open_opts.open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("could not write {}: {error}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("could not restrict {}: {error}", path.display()));
        }
    }
    if let Err(error) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("could not replace {}: {error}", path.display()));
    }
    Ok(())
}

/// Install a published release, the newest of the channel unless one is named.
pub fn run_update(options: &UpdateOptions) -> i32 {
    let result = self_update::run(options);
    let ok = result["ok"] == true;
    let detail = result["detail"].as_str().unwrap_or_default();
    if options.json {
        println!("{result}");
    } else if ok {
        println!("{detail}");
    } else {
        eprintln!("poracode-cli: {detail}");
    }
    i32::from(!ok)
}

/// Remove an installer-managed prefix and command links, preserving profile data.
pub fn run_uninstall(options: &UninstallOptions) -> i32 {
    if !options.yes {
        eprintln!("poracode-cli: Pass --yes to uninstall from a script.");
        return 1;
    }
    match uninstall_prefix(options) {
        Ok(result) => {
            if options.json {
                println!("{result}");
            } else {
                if let Some(removed) = result.get("removedCommands").and_then(Value::as_array) {
                    for entry in removed {
                        if let Some(path) = entry.as_str() {
                            println!("Removed {path}");
                        }
                    }
                }
                if let Some(prefix) = result.get("prefix").and_then(Value::as_str) {
                    if result.get("prefixRemoval").and_then(Value::as_str) == Some("scheduled") {
                        println!("{prefix} will be removed once this command exits.");
                    } else {
                        println!("Removed {prefix}");
                    }
                }
            }
            0
        }
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            1
        }
    }
}

fn abs_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

fn resolve_install_prefix(explicit: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(prefix) = explicit {
        return Ok(abs_path(prefix));
    }
    if let Some(release) = release_root() {
        if let Some(releases_dir) = release.parent()
            && releases_dir
                .file_name()
                .is_some_and(|name| name == "releases")
            && let Some(prefix) = releases_dir.parent()
        {
            return Ok(prefix.to_path_buf());
        }
        return Ok(release);
    }
    if let Some(exe_dir) = executable_directory()
        && let Some(parent) = exe_dir.parent()
    {
        if let Some(releases_dir) = parent.parent()
            && releases_dir
                .file_name()
                .is_some_and(|name| name == "releases")
            && let Some(prefix) = releases_dir.parent()
        {
            return Ok(prefix.to_path_buf());
        }
        if let Some(grandparent) = parent.parent()
            && (grandparent.join("current").exists() || grandparent.join("releases").is_dir())
        {
            return Ok(grandparent.to_path_buf());
        }
        return Ok(parent.to_path_buf());
    }
    Err("Could not determine the install prefix; pass --prefix <dir>.".to_owned())
}

fn default_bin_directory(explicit: Option<&Path>) -> PathBuf {
    if let Some(dir) = explicit {
        return abs_path(dir);
    }
    if let Some(env_dir) = non_empty_env("PORACODE_BIN_DIR") {
        return abs_path(Path::new(&env_dir));
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    if cfg!(windows) {
        let local_app_data = non_empty_env("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        local_app_data.join("Poracode").join("bin")
    } else {
        home.join(".local").join("bin")
    }
}

fn strip_windows_verbatim_prefix_str(text: &str) -> &str {
    if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        // Keep the leading `\\server\share` handled via Owned below; helper
        // returns suffix after `\\?\UNC\`.
        let _ = unc;
    }
    text.strip_prefix("\\\\?\\").unwrap_or(text)
}

fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        return PathBuf::from(format!("\\\\{unc}"));
    }
    if text.starts_with("\\\\?\\") {
        return PathBuf::from(strip_windows_verbatim_prefix_str(&text));
    }
    path
}

fn entry_targets_prefix(entry_path: &Path, bin_dir: &Path, canonical_prefix: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(entry_path) else {
        return false;
    };
    let target = if meta.file_type().is_symlink() {
        let Ok(target) = fs::read_link(entry_path) else {
            return false;
        };
        if target.is_absolute() {
            target
        } else {
            bin_dir.join(target)
        }
    } else if cfg!(windows) && meta.is_file() && meta.len() <= MAX_WRAPPER_SCAN_BYTES {
        let Ok(text) = fs::read_to_string(entry_path) else {
            return false;
        };
        let lines: Vec<_> = text.lines().map(str::trim).collect();
        if lines.len() != 4
            || lines[0] != "@echo off"
            || !lines[1].eq_ignore_ascii_case("setlocal DisableDelayedExpansion")
            || lines[2] != INSTALLER_SHIM_MARKER
        {
            return false;
        }
        let Some(launcher) = lines[3]
            .strip_prefix('"')
            .and_then(|line| line.strip_suffix("\" %*"))
        else {
            return false;
        };
        if launcher
            .get(..5)
            .is_some_and(|s| s.eq_ignore_ascii_case("%~dp0"))
        {
            bin_dir.join(launcher[5..].trim_start_matches(['\\', '/']))
        } else {
            PathBuf::from(launcher)
        }
    } else {
        return false;
    };
    let Some(bin) = target.parent() else {
        return false;
    };
    let Some(current) = bin.parent() else {
        return false;
    };
    let Some(prefix) = current.parent() else {
        return false;
    };
    let equals = |actual: Option<&std::ffi::OsStr>, expected: &str| {
        actual.is_some_and(|name| {
            if cfg!(windows) {
                name.to_string_lossy().eq_ignore_ascii_case(expected)
            } else {
                name == expected
            }
        })
    };
    if !target.is_absolute()
        || !equals(bin.file_name(), "bin")
        || !equals(current.file_name(), "current")
        || !(equals(target.file_name(), "poracode")
            || (cfg!(windows)
                && (equals(target.file_name(), "poracode.cmd")
                    || equals(target.file_name(), "poracode.exe"))))
    {
        return false;
    }
    fs::canonicalize(prefix)
        .map(strip_windows_verbatim_prefix)
        .is_ok_and(|path| {
            if cfg!(windows) {
                path.to_string_lossy()
                    .eq_ignore_ascii_case(&canonical_prefix.to_string_lossy())
            } else {
                path == canonical_prefix
            }
        })
}

pub(crate) fn canonical_install_path(path: &Path) -> Result<PathBuf, String> {
    let mut existing = abs_path(path);
    let mut tail = Vec::new();
    loop {
        match fs::canonicalize(&existing) {
            Ok(path) => {
                let mut resolved = strip_windows_verbatim_prefix(path);
                for part in tail.iter().rev() {
                    if part == ".." {
                        resolved.pop();
                    } else if part != "." {
                        resolved.push(part);
                    }
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let part = existing
                    .file_name()
                    .ok_or("Cannot resolve uninstall path.")?
                    .to_owned();
                tail.push(part);
                if !existing.pop() {
                    return Err("Cannot resolve uninstall path.".into());
                }
            }
            Err(error) => return Err(format!("Cannot resolve {}: {error}", existing.display())),
        }
    }
}

fn qualify_uninstall_prefix(prefix: &Path) -> Result<(), String> {
    const MANAGED: &[&str] = &[
        "current",
        "releases",
        "service-registration.json",
        "service-definition-v1.json",
        "service-launcher-v1.exe",
        "upgrade-journal.json",
        "upgrade.lock",
        "legacy-install-migration.json",
        "service-profile-migration.json",
        ".legacy-migration",
        ".native-service-profile-v1.json",
        "poracode-server.pid",
    ];
    for entry in fs::read_dir(prefix).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        #[cfg(windows)]
        if entry.file_name() == "service-startup.log" {
            crate::service_native::verify_startup_log(&entry.path())?;
            continue;
        }
        if !MANAGED.iter().any(|name| entry.file_name() == *name) {
            return Err(format!(
                "Install prefix contains an unowned entry: {}",
                entry.path().display()
            ));
        }
    }
    for name in [
        ".native-service-profile-v1.json",
        "service-registration.json",
        "service-definition-v1.json",
        "service-launcher-v1.exe",
        "legacy-install-migration.json",
        "service-profile-migration.json",
        ".legacy-migration",
    ] {
        match fs::symlink_metadata(prefix.join(name)) {
            Ok(_) => return Err("Resolve the registered service or pending installation migration before uninstalling.".into()),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    let releases = prefix.join("releases");
    let metadata = fs::symlink_metadata(&releases).map_err(|error| error.to_string())?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || fs::canonicalize(&releases)
            .map(strip_windows_verbatim_prefix)
            .map_err(|error| error.to_string())?
            != releases
    {
        return Err("The releases directory is not owned by this prefix.".into());
    }
    let current = prefix.join("current");
    let metadata = fs::symlink_metadata(&current).map_err(|error| error.to_string())?;
    #[cfg(windows)]
    let linked = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let linked = metadata.file_type().is_symlink();
    let release = fs::canonicalize(&current)
        .map(strip_windows_verbatim_prefix)
        .map_err(|error| error.to_string())?;
    if !linked || release.parent() != Some(releases.as_path()) {
        return Err("The current release is not linked inside this prefix.".into());
    }
    let marker = crate::status::read_metadata(&release.join("standalone.json"), 64 * 1024)
        .map_err(|_| "The current release has no valid standalone marker.")?;
    let marker: Value = serde_json::from_str(&marker).map_err(|_| "Invalid standalone marker.")?;
    if !matches!(
        marker.get("formatVersion").and_then(Value::as_u64),
        Some(1 | 2)
    ) || marker.get("kind").and_then(Value::as_str) != Some("poracode-standalone-runtime")
        || !marker
            .get("version")
            .and_then(Value::as_str)
            .is_some_and(|v| !v.trim().is_empty())
    {
        return Err("The current release is not an installer-managed standalone release.".into());
    }
    let launcher = release.join("bin").join(binary_file_name("poracode"));
    if !launcher.is_file() && !(cfg!(windows) && release.join("bin/poracode.cmd").is_file()) {
        return Err("The current release has no CLI launcher.".into());
    }
    Ok(())
}

fn uninstall_prefix(options: &UninstallOptions) -> Result<Value, String> {
    let prefix = resolve_install_prefix(options.prefix.as_deref())?;
    let canonical_prefix = fs::canonicalize(&prefix)
        .map(strip_windows_verbatim_prefix)
        .map_err(|error| format!("Cannot resolve install prefix: {error}"))?;
    if canonical_prefix.parent().is_none() {
        return Err("Refusing to remove filesystem root.".into());
    }
    let lock = PrefixLock::acquire(&canonical_prefix, "uninstall")?;
    qualify_uninstall_prefix(&canonical_prefix)?;
    let host_root = default_host_root();
    let mut protected = vec![host_root.clone()];
    if let Some(base) = non_empty_env("PORACODE_BASE_DIR") {
        protected.push(PathBuf::from(base));
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        protected.push(PathBuf::from(home));
    }
    for path in protected {
        if canonical_install_path(&path)?.starts_with(&canonical_prefix) {
            return Err("Refusing to remove a prefix containing profile or home data.".into());
        }
    }
    let owner = inspect(&host_root);
    if owner.owner != OwnerState::Stopped || owner.error.is_some() {
        return Err("The host owner is active or uncertain; stop it before uninstalling.".into());
    }

    let bin_dir = default_bin_directory(options.bin_dir.as_deref());
    let mut commands = Vec::new();
    if bin_dir.is_dir() {
        let names: &[&str] = if cfg!(windows) {
            &["poracode.cmd", "poracode.exe"]
        } else {
            &["poracode"]
        };
        for name in names {
            let path = bin_dir.join(name);
            if entry_targets_prefix(&path, &bin_dir, &canonical_prefix) {
                commands.push(path);
            }
        }
    }
    lock.check()?;
    qualify_uninstall_prefix(&canonical_prefix)?;
    let owner = inspect(&host_root);
    if owner.owner != OwnerState::Stopped || owner.error.is_some() {
        return Err("The host owner changed; uninstall was refused.".into());
    }
    let mut removed_commands = Vec::new();
    for path in commands {
        lock.check()?;
        if !entry_targets_prefix(&path, &bin_dir, &canonical_prefix) {
            return Err("The command entry changed; uninstall was refused.".into());
        }
        fs::remove_file(&path)
            .map_err(|error| format!("could not remove {}: {error}", path.display()))?;
        removed_commands.push(path.display().to_string());
    }
    lock.check()?;
    let prefix_removal = remove_prefix_tree(&canonical_prefix)?;
    Ok(json!({
        "ok": true,
        "prefix": canonical_prefix.display().to_string(),
        "removedCommands": removed_commands,
        "prefixRemoval": prefix_removal,
    }))
}

fn remove_prefix_tree(prefix: &Path) -> Result<&'static str, String> {
    if !prefix.try_exists().map_err(|error| error.to_string())? {
        return Ok("removed");
    }
    // Never let delayed cleanup follow the public path into a reinstall.
    let retired = prefix.with_file_name(format!(".poracode-uninstall-{}", uuid::Uuid::new_v4()));
    fs::rename(prefix, &retired)
        .map_err(|error| format!("could not retire {}: {error}", prefix.display()))?;
    #[cfg(windows)]
    remove_retired_junctions(&retired);
    match fs::remove_dir_all(&retired) {
        Ok(()) => Ok("removed"),
        #[cfg(windows)]
        Err(_) => schedule_retired_removal(&retired),
        #[cfg(not(windows))]
        Err(error) => Err(format!("could not remove {}: {error}", retired.display())),
    }
}

/// Remove top-level directory reparse points (such as `current`, which dangles
/// after renaming `prefix`) without following targets. Rust 1.101's LIFO
/// `remove_dir_all` can fail on the running binary in `releases/` before
/// visiting `current`, and Windows PowerShell's .NET Framework
/// `Directory.Delete(..., true)` fails on a dangling junction.
#[cfg(windows)]
fn remove_retired_junctions(retired: &Path) {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

    let Ok(entries) = fs::read_dir(retired) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let attrs = meta.file_attributes();
        if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 && (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            let _ = fs::remove_dir(&path);
        }
    }
}

#[cfg(windows)]
fn schedule_retired_removal(retired: &Path) -> Result<&'static str, String> {
    use std::os::windows::process::CommandExt;

    // Windows keeps the running CLI image open. Wait for this process to exit
    // and pass the unique retirement path as data, outside the script. Strip
    // any remaining directory junctions non-recursively and retry briefly while
    // Windows releases the retired executable mapping.
    let _stdio_guard = windows_stdio::StdioInheritGuard::disable_inheritance();
    let powershell = std::env::var_os("SystemRoot").ok_or("Missing Windows system root")?;
    let script = concat!(
        "$owner = Get-Process -Id $env:PORACODE_RETIRING_PID -ErrorAction SilentlyContinue; ",
        "try { if ($owner -and !$owner.WaitForExit(30000)) { exit 1 } } catch {}; ",
        "$target = $env:PORACODE_RETIRED_INSTALL; ",
        "$deadline = [DateTime]::UtcNow.AddSeconds(30); ",
        "while ([IO.Directory]::Exists($target) -and [DateTime]::UtcNow -lt $deadline) { ",
        "try { ",
        "foreach ($dir in [IO.Directory]::EnumerateDirectories($target)) { ",
        "if (([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { [IO.Directory]::Delete($dir) } ",
        "}; ",
        "[IO.Directory]::Delete($target, $true); ",
        "break ",
        "} catch { Start-Sleep -Milliseconds 100 } ",
        "}; ",
        "if ([IO.Directory]::Exists($target)) { exit 1 }"
    );
    Command::new(Path::new(&powershell).join("System32/WindowsPowerShell/v1.0/powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("PORACODE_RETIRING_PID", std::process::id().to_string())
        .env("PORACODE_RETIRED_INSTALL", retired)
        .current_dir(retired.parent().ok_or("Missing install parent")?)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000)
        .spawn()
        .map_err(|error| {
            format!(
                "could not schedule removal of {}: {error}",
                retired.display()
            )
        })?;
    Ok("scheduled")
}

/// Validate `tar -tzf` and `tar -tvzf` output before extracting any bytes.
///
/// Rejects empty archives, absolute paths, Windows drive/UNC paths,
/// backslashes, `..` traversal components, and symlink/hardlink/special entries.
pub fn validate_tar_listing(names: &str, verbose: &str) -> Result<(), String> {
    let mut entry_count = 0usize;
    for raw_line in names.lines() {
        let entry = raw_line.trim();
        if entry.is_empty() || entry == "." || entry == "./" {
            continue;
        }
        entry_count += 1;
        if !is_contained_archive_entry(entry) {
            return Err(format!(
                "Refusing to extract tarball: unsafe path entry ({entry})"
            ));
        }
    }
    if entry_count == 0 {
        return Err("Refusing to extract empty or unreadable tarball.".to_owned());
    }
    for raw_line in verbose.lines() {
        let trimmed = raw_line.trim_start();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(kind) = trimmed.chars().next()
            && matches!(kind, 'l' | 'h' | 'b' | 'c' | 'p')
        {
            return Err(format!(
                "Refusing to extract tarball: link or special entry is not allowed ({})",
                raw_line.trim()
            ));
        }
    }
    Ok(())
}

fn is_contained_archive_entry(entry: &str) -> bool {
    if entry.is_empty()
        || entry.starts_with('/')
        || entry.starts_with('\\')
        || entry.contains('\\')
        || entry.starts_with("\\\\")
    {
        return false;
    }
    let bytes = entry.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !entry.split('/').any(|segment| segment == "..")
}

/// Stage a verified tarball, swap `<prefix>/current`, and spawn the upgraded daemon.
pub fn run_upgrade(options: &UpgradeOptions) -> i32 {
    match perform_upgrade(options) {
        Ok(result) => {
            if options.json {
                println!("{result}");
            } else if let Some(detail) = result.get("detail").and_then(Value::as_str) {
                println!("{detail}");
            } else if let Some(current) = result.get("current").and_then(Value::as_str) {
                println!("Upgraded {current}");
            }
            0
        }
        Err(error) => {
            if options.json {
                println!(
                    "{}",
                    json!({
                        "ok": false,
                        "rolledBack": false,
                        "detail": error,
                    })
                );
            } else {
                eprintln!("poracode-cli: {error}");
            }
            1
        }
    }
}

// Share the Node installer lock. Reclaim only a well-formed record with a
// dead local PID, and never unlink a successor on release.
pub(crate) struct PrefixLock {
    path: PathBuf,
    record: String,
}

impl PrefixLock {
    pub(crate) fn acquire(prefix: &Path, operation: &str) -> Result<Self, String> {
        let lock = Self::claim(prefix, operation)?;
        if let Some(journal) = read_upgrade_journal(prefix)?
            && !matches!(journal["phase"].as_str(), Some("complete" | "failed"))
        {
            if journal["phase"] == "recovery-required" {
                return Err("This upgrade requires manual recovery. Inspect the database and backup before changing this installation.".into());
            }
            return Err("Resolve the previous upgrade journal with upgrade --resume before changing this installation.".into());
        }
        Ok(lock)
    }

    fn claim(prefix: &Path, operation: &str) -> Result<Self, String> {
        let path = prefix.join("upgrade.lock");
        let token = uuid::Uuid::new_v4().to_string();
        #[cfg(unix)]
        let hostname = {
            let mut bytes = [0u8; 256];
            // SAFETY: the buffer is writable for exactly the supplied size.
            if unsafe { libc::gethostname(bytes.as_mut_ptr().cast(), bytes.len()) } == 0 {
                std::ffi::CStr::from_bytes_until_nul(&bytes)
                    .ok()
                    .and_then(|name| name.to_str().ok())
                    .unwrap_or_default()
                    .to_owned()
            } else {
                String::new()
            }
        };
        #[cfg(not(unix))]
        let hostname = non_empty_env("COMPUTERNAME").unwrap_or_default();
        let record = json!({
            "formatVersion": 1,
            "token": token,
            "pid": std::process::id(),
            "processIdentity": null,
            "hostname": hostname,
            "acquiredAt": crate::backup::now_iso8601(),
            "releaseId": operation,
        })
        .to_string();
        // Exclusive creation also works without hard links. Both installers
        // reject an incomplete record if they race the initial write.
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&path)
            .or_else(|error| {
                if error.kind() == ErrorKind::AlreadyExists && Self::reclaim(&path, &hostname) {
                    options.open(&path)
                } else {
                    Err(error)
                }
            })
            .map_err(|error| {
                if error.kind() == ErrorKind::AlreadyExists {
                    "Install prefix is locked. Verify the holder of upgrade.lock before retrying."
                        .to_owned()
                } else {
                    format!("Cannot claim upgrade.lock: {error}")
                }
            })?;
        if let Err(error) = file.write_all(record.as_bytes()) {
            // A partial record is never eligible for stale-lock recovery.
            drop(file);
            if crate::status::read_metadata(&path, record.len() as u64)
                .is_ok_and(|text| record.starts_with(&text))
            {
                let _ = fs::remove_file(&path);
            }
            return Err(format!("Cannot write upgrade.lock: {error}"));
        }
        Ok(Self { path, record })
    }

    fn reclaim(path: &Path, hostname: &str) -> bool {
        let Ok(observed) = crate::status::read_metadata(path, 16 * 1024) else {
            return false;
        };
        let Ok(record) = serde_json::from_str::<Value>(&observed) else {
            return false;
        };
        let Some(pid) = record["pid"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
            return false;
        };
        if record["formatVersion"] != 1
            || record["token"]
                .as_str()
                .is_none_or(|value| value.len() < 16)
            || record
                .get("processIdentity")
                .is_none_or(|v| !v.is_null() && !v.is_string())
            || !record["acquiredAt"].is_string()
            || !record["releaseId"].is_string()
            || hostname.is_empty()
            || record["hostname"]
                .as_str()
                .is_none_or(|name| !name.eq_ignore_ascii_case(hostname))
            || pid == 0
            || pid > i32::MAX as u32
            || crate::status::pid_is_alive(pid)
        {
            return false;
        }
        Self::quarantine_stale(path, &observed)
    }

    fn quarantine_stale(path: &Path, observed: &str) -> bool {
        // Follow the Node installer protocol. A live successor may replace
        // the dead lock between inspection and rename.
        let quarantine =
            path.with_file_name(format!("upgrade.lock.stale-{}", uuid::Uuid::new_v4()));
        if fs::rename(path, &quarantine).is_err() {
            return false;
        }
        let stale =
            crate::status::read_metadata(&quarantine, 16 * 1024).is_ok_and(|s| s == observed);
        if !stale
            && let Err(error) = fs::hard_link(&quarantine, path)
            && error.kind() != ErrorKind::AlreadyExists
        {
            // Preserve the displaced lock for manual recovery.
            return false;
        }
        let _ = fs::remove_file(quarantine);
        stale
    }

    pub(crate) fn check(&self) -> Result<(), String> {
        if crate::status::read_metadata(&self.path, self.record.len() as u64)
            .is_ok_and(|record| record == self.record)
        {
            Ok(())
        } else {
            Err("Install prefix lock changed; operation refused.".to_owned())
        }
    }
}

impl Drop for PrefixLock {
    fn drop(&mut self) {
        if self.check().is_ok() {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub(crate) fn read_upgrade_journal(prefix: &Path) -> Result<Option<Value>, String> {
    let text = match crate::status::read_metadata(&prefix.join("upgrade-journal.json"), 256 * 1024)
    {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Cannot read upgrade journal: {error}")),
    };
    let invalid = "Invalid or unsupported upgrade journal; inspect the installation.";
    let journal: Value = serde_json::from_str(&text).map_err(|_| invalid)?;
    if journal["formatVersion"] != 1
        || !matches!(
            journal["phase"].as_str(),
            Some(
                "staging"
                    | "staged"
                    | "draining"
                    | "drained"
                    | "backup-captured"
                    | "swapped"
                    | "candidate-started"
                    | "qualified"
                    | "complete"
                    | "failed"
                    | "recovery-required"
            )
        )
        || !["prefix", "releaseId", "releaseDir", "updatedAt"]
            .iter()
            .all(|key| journal.get(*key).is_some_and(Value::is_string))
        || ![
            "previousTarget",
            "detail",
            "backupPath",
            "expectedVersion",
            "expectedEntrypointSha256",
        ]
        .iter()
        .all(|key| {
            journal
                .get(*key)
                .is_some_and(|v| v.is_null() || v.is_string())
        })
        || !journal["forwardOnlyMigration"].is_boolean()
    {
        return Err(invalid.into());
    }
    Ok(Some(journal))
}

pub(crate) fn upgrade_journal(
    prefix: &Path,
    release_id: &str,
    release_dir: &Path,
    previous_target: Option<&Path>,
) -> Value {
    json!({
        "formatVersion": 1,
        "prefix": prefix,
        "releaseId": release_id,
        "releaseDir": release_dir,
        "previousTarget": previous_target,
        "backupPath": null,
        "expectedVersion": null,
        "expectedEntrypointSha256": null,
        // Conservative until the staged helper has inspected the profile.
        "forwardOnlyMigration": true
    })
}

fn write_upgrade_journal(
    lock: &PrefixLock,
    prefix: &Path,
    journal: &mut Value,
    phase: &str,
    detail: Option<&str>,
) -> Result<(), String> {
    write_upgrade_journal_with_sync(lock, prefix, journal, phase, detail, || {
        #[cfg(unix)]
        fs::File::open(prefix)?.sync_all()?;
        Ok(())
    })
}

fn write_upgrade_journal_with_sync(
    lock: &PrefixLock,
    prefix: &Path,
    journal: &mut Value,
    phase: &str,
    detail: Option<&str>,
    sync_directory: impl FnOnce() -> std::io::Result<()>,
) -> Result<(), String> {
    lock.check()?;
    let mut checkpoint = journal.clone();
    checkpoint["phase"] = json!(phase);
    checkpoint["updatedAt"] = json!(crate::backup::now_iso8601());
    checkpoint["detail"] = json!(detail);

    let path = prefix.join("upgrade-journal.json");
    let tmp = prefix.join(format!(".upgrade-journal-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        // A service running as another user must be able to read admission state.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o644))?;
        }
        file.write_all(checkpoint.to_string().as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, &path)?;
        *journal = checkpoint.clone();
        sync_directory()?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not checkpoint upgrade journal: {error}"));
    }
    Ok(())
}

struct NativeCandidate {
    hostd: PathBuf,
    version: String,
    digest: String,
}

impl NativeCandidate {
    fn inspect(release: &Path, journal: Option<&Value>) -> Result<Self, String> {
        let hostd = release_hostd(release)?;
        let digest = entrypoint_digest(&hostd)?;
        if let Some(record) = journal
            && record["nativeHostSha256"] != digest
        {
            return Err("The staged host digest differs from the upgrade journal.".into());
        }
        let output = poracode_hello::probe(&hostd, 64 * 1024).map_err(|e| e.to_string())?;
        let hello: Value = serde_json::from_slice(&output.stdout)
            .map_err(|_| "The staged host returned an invalid handshake.")?;
        if !output.status.success()
            || hello["helper"] != "poracode-hostd"
            || !hello["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.iter().any(|c| c == "upgrade-admission-v1"))
        {
            return Err("The staged host does not support verified upgrade admission.".into());
        }
        let version = crate::resolve::release_version_from_dir(release)
            .or_else(|| hello["helperVersion"].as_str().map(str::to_owned))
            .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
            .ok_or("The staged host version is invalid.")?;
        if let Some(record) = journal
            && record["expectedVersion"] != version
        {
            return Err("The staged version differs from the upgrade journal.".into());
        }
        Ok(Self {
            hostd,
            version,
            digest,
        })
    }

    fn staging_args(&self, release: &Path) -> Vec<OsString> {
        let mut args = vec!["--staging".into()];
        args.extend(self.build_args(release));
        args
    }

    fn build_args(&self, release: &Path) -> Vec<OsString> {
        vec![
            "--build-root".into(),
            release.as_os_str().to_owned(),
            "--build-layout-kind".into(),
            "prefix".into(),
            "--build-version".into(),
            self.version.clone().into(),
            "--build-entrypoint-sha256".into(),
            self.digest.clone().into(),
        ]
    }

    fn required_backup(&self, root: &Path) -> Result<Option<u64>, String> {
        let database = root.join("state.sqlite");
        if !registration_present(&database)? {
            for suffix in ["-wal", "-shm", "-journal"] {
                if registration_present(&root.join(format!("state.sqlite{suffix}")))? {
                    return Err("Missing profile database with leftover SQLite journals.".into());
                }
            }
            return Ok(None);
        }
        let output = background_command(&self.hostd)
            .arg("--upgrade-plan")
            .arg(database)
            .output()
            .map_err(|error| error.to_string())?;
        let invalid =
            "The staged host cannot migrate this database. Check the schema and host version.";
        if !output.status.success() {
            return Err(invalid.into());
        }
        let plan: Value = serde_json::from_slice(&output.stdout).map_err(|_| invalid)?;
        let current = plan["schemaVersion"].as_u64().ok_or(invalid)?;
        if current > plan["latestSchemaVersion"].as_u64().ok_or(invalid)? {
            return Err(invalid.into());
        }
        Ok(plan["backupRequired"]
            .as_bool()
            .ok_or(invalid)?
            .then_some(current))
    }

    fn capture_backup(
        &self,
        root: &Path,
        prefix: &Path,
        id: &str,
        schema: u64,
    ) -> Result<PathBuf, String> {
        let parent = prefix.join("backups");
        if !registration_present(&parent)? {
            fs::create_dir(&parent).map_err(|e| e.to_string())?;
        }
        if canonical_install_path(&parent)? != parent || !parent.is_dir() {
            return Err("The backup directory is outside this installation.".into());
        }
        let destination = parent.join(format!("{id}-pre-migration"));
        let output = background_command(&self.hostd)
            .arg("--upgrade-backup")
            .arg(root)
            .arg(&destination)
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success()
            || !destination.is_dir()
            || !serde_json::from_slice::<Value>(&output.stdout)
                .is_ok_and(|reply| reply["schemaVersion"] == schema)
        {
            return Err(
                "The pre-migration backup failed or the database changed. Release switch refused."
                    .into(),
            );
        }
        Ok(destination)
    }

    fn verify_backup(&self, root: &Path, prefix: &Path, journal: &Value) -> Result<(), String> {
        let pending = self.required_backup(root)?;
        if pending.is_none()
            && journal["forwardOnlyMigration"] == false
            && journal["backupPath"].is_null()
        {
            return Ok(());
        }
        let invalid = "Cannot resume without the original verified pre-migration backup.";
        let id = journal["releaseId"].as_str().ok_or(invalid)?;
        let path = prefix.join("backups").join(format!("{id}-pre-migration"));
        if journal["backupPath"] != json!(path)
            || !path.is_dir()
            || canonical_install_path(&path)? != path
        {
            return Err(invalid.into());
        }
        let receipt = path.join("poracode-backup.json");
        let text = crate::status::read_metadata(&receipt, 64 * 1024).map_err(|_| invalid)?;
        let record: Value = serde_json::from_str(&text).map_err(|_| invalid)?;
        if journal["nativeBackupReceiptSha256"] != entrypoint_digest(&receipt)?
            || record["sourceDataRoot"] != json!(root)
            || pending.is_some_and(|schema| {
                record["databaseSchemaVersion"]
                    .as_u64()
                    .is_none_or(|before| before > schema)
            })
            || !background_command(&self.hostd)
                .arg("--upgrade-verify-backup")
                .arg(&path)
                .output()
                .map_err(|e| e.to_string())?
                .status
                .success()
        {
            return Err(invalid.into());
        }
        Ok(())
    }

    fn control(&self, root: &Path, generation: &str, admit: bool) -> Result<Value, String> {
        let mut cmd = background_command(&self.hostd);
        cmd.arg(if admit {
            "--upgrade-admit"
        } else {
            "--upgrade-status"
        })
        .arg("--root")
        .arg(root)
        .args(["--owner-generation", generation]);
        if admit {
            cmd.args([
                "--expected-version",
                &self.version,
                "--expected-sha256",
                &self.digest,
            ]);
        }
        let reply = cmd.output().map_err(|e| e.to_string())?;
        if !reply.status.success() {
            return Err("The staged host rejected the authenticated upgrade request.".into());
        }
        let status: Value = serde_json::from_slice(&reply.stdout)
            .map_err(|_| "The staged host returned an invalid status.")?;
        if status["mode"] != "headless"
            || status["dataRoot"] != json!(root)
            || (!admit && status["usesDefaultDatabase"] != true)
        {
            return Err("Cannot verify the default database for this headless host.".into());
        }
        Ok(status)
    }

    fn probe(
        &self,
        root: &Path,
        release: &Path,
        generation: &str,
        admit: bool,
    ) -> Result<Value, String> {
        let status = self.control(root, generation, admit)?;
        let build = &status["build"];
        if build["root"] != json!(release)
            || build["layoutKind"] != "prefix"
            || build["version"] != self.version
            || build["entrypointSha256"] != self.digest
        {
            return Err("The staged owner does not match the selected profile and build.".into());
        }
        Ok(status)
    }

    fn qualify(
        &self,
        lock: &PrefixLock,
        prefix: &Path,
        journal: &Value,
        service: Option<&(PathBuf, PathBuf, PathBuf)>,
        allow_admit: bool,
    ) -> Result<(), String> {
        let release = Path::new(
            journal["releaseDir"]
                .as_str()
                .ok_or("Missing staged directory.")?,
        );
        let root = match service {
            Some((root, _, _)) => root.clone(),
            None => canonical_install_path(&default_host_root())?,
        };
        let timeout = Duration::from_secs(15);
        let owner = wait_for_owner(&root, timeout, |status| {
            status.owner == OwnerState::Live && root.join("host-control.json").is_file()
        })
        .ok_or("Upgraded host did not publish its control endpoint.")?;
        let pid = owner.pid.ok_or("Missing upgraded host PID.")?;
        if !owner_executable_matches(pid, &self.hostd) {
            return Err("The replacement host is outside the staged release.".into());
        }
        let verify_service = || {
            if let Some((profile, executable, definitions)) = service {
                crate::service_native::qualify_running(profile, executable, definitions, pid)?;
            }
            Ok::<(), String>(())
        };
        verify_service()?;
        let generation = crate::status::owner_generation(&root, pid)?;
        let mut status = self.probe(&root, release, &generation, false)?;
        if let Some(expected) = journal.get("nativeLaunchSha256")
            && status["launchSha256"] != *expected
        {
            return Err("The replacement host has a different launch configuration.".into());
        }
        if status["admission"] == "held" {
            if !allow_admit || status["state"] != "starting" {
                return Err("The candidate is held. Use upgrade --resume --confirm.".into());
            }
            check_recovery_state(lock, prefix, Some(release), journal)?;
            if entrypoint_digest(&self.hostd)? != self.digest {
                return Err("The staged host changed before admission.".into());
            }
            status = self.probe(&root, release, &generation, true)?;
        }
        if status["state"] == "starting" && status["admission"] == "open" {
            status = self.probe(&root, release, &generation, false)?;
        }
        if status["admission"] != "open"
            || status["state"] != "ready"
            || !status["endpoint"].as_str().is_some_and(|ep| {
                url::Url::parse(ep).is_ok_and(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.port_or_known_default().is_some_and(|port| port > 0)
                })
            })
        {
            return Err("The upgraded host did not become ready.".into());
        }
        if crate::status::owner_generation(&root, pid)? != generation
            || !owner_executable_matches(pid, &self.hostd)
        {
            return Err("The upgraded host owner changed.".into());
        }
        verify_service()?;
        check_recovery_state(lock, prefix, Some(release), journal)
    }
}

struct PreSwapRecovery {
    previous: PathBuf,
    host: NativeCandidate,
    launcher_hash: String,
    schema: Option<u64>,
    prior_pid: u32,
    prior_generation: String,
    service: Option<(PathBuf, PathBuf, PathBuf)>,
    root: PathBuf,
    database: same_file::Handle,
}

fn profile_schema(hostd: &Path, root: &Path) -> Result<Option<u64>, String> {
    if !registration_present(&root.join("state.sqlite"))? {
        return Ok(None);
    }
    let output = background_command(hostd)
        .arg("--upgrade-plan")
        .arg(root.join("state.sqlite"))
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("Cannot verify the profile schema for recovery.".into());
    }
    let plan: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "Cannot read the profile schema for recovery.")?;
    plan["schemaVersion"]
        .as_u64()
        .map(Some)
        .ok_or_else(|| "Missing profile schema.".into())
}

// Normal service and direct launches report the helper directory. Only a
// staged launch has explicit prefix metadata. Always verify the process image
// separately before accepting this default identity.
fn matches_direct_build(build: &Value, hostd: &Path) -> bool {
    build["layoutKind"] == "checkout"
        && build.get("entrypointSha256").is_some_and(Value::is_null)
        && build["root"].as_str().is_some_and(|dir| {
            Path::new(dir).is_absolute()
                && fs::canonicalize(dir)
                    .map(strip_windows_verbatim_prefix)
                    .ok()
                    .as_deref()
                    == hostd.parent()
        })
}

fn capture_pre_swap_recovery(
    prefix: &Path,
    previous: &Path,
    release: &Path,
    root: &Path,
    candidate: &NativeCandidate,
) -> Result<Option<PreSwapRecovery>, String> {
    let service = upgrade_service(prefix, release, root)?;
    let owner = inspect(root);
    if owner.owner == OwnerState::Stopped && owner.error.is_none() {
        return Ok(None);
    }
    let pid = owner
        .pid
        .filter(|_| owner.owner == OwnerState::Live && owner.error.is_none())
        .ok_or("Host owner state is uncertain; upgrade was not activated.")?;
    let hostd = release_hostd(previous)?;
    if !owner_executable_matches(pid, &hostd) {
        return Err("The previous owner does not match the current release.".into());
    }
    if let Some((profile, executable, definitions)) = &service {
        crate::service_native::qualify_running(profile, executable, definitions, pid)?;
    }
    let generation = owner_generation(root, pid)?;
    // Use the candidate's control client so an older release need not implement
    // the newer CLI handshake.
    let status = candidate.control(root, &generation, false)?;
    let build = &status["build"];

    let digest = entrypoint_digest(&hostd)?;
    let version = build["version"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .ok_or("The previous host version is invalid.")?;
    if !matches_direct_build(build, &hostd)
        && (build["root"] != json!(previous)
            || build["layoutKind"] != "prefix"
            || build["entrypointSha256"] != digest
            || crate::resolve::release_version_from_dir(previous).is_some_and(|v| v != version))
    {
        return Err("The previous owner does not match the current release.".into());
    }
    let host = NativeCandidate {
        hostd,
        version: crate::resolve::release_version_from_dir(previous)
            .unwrap_or_else(|| version.to_owned()),
        digest,
    };
    if status["state"] != "ready" || status["admission"] != "open" {
        return Err("The previous owner is not ready.".into());
    }
    Ok(Some(PreSwapRecovery {
        previous: previous.to_owned(),
        launcher_hash: entrypoint_digest(&qualify_staged_launcher(previous)?)?,
        schema: profile_schema(&candidate.hostd, root)?,
        prior_pid: pid,
        prior_generation: generation,
        root: root.to_owned(),
        database: same_file::Handle::from_path(root.join("state.sqlite"))
            .map_err(|e| e.to_string())?,
        host,
        service,
    }))
}

fn check_pre_swap_evidence(
    lock: &PrefixLock,
    prefix: &Path,
    journal: &Value,
    recovery: &PreSwapRecovery,
    owner: &crate::status::OwnerStatus,
    schema: Option<u64>,
) -> Result<(), String> {
    check_recovery_state(lock, prefix, Some(&recovery.previous), journal)?;
    if owner.owner != OwnerState::Stopped || owner.error.is_some() {
        return Err("The previous owner is not confirmed stopped.".into());
    }
    if canonical_install_path(&recovery.root)? != recovery.root
        || same_file::Handle::from_path(recovery.root.join("state.sqlite"))
            .map_err(|e| e.to_string())?
            != recovery.database
        || entrypoint_digest(&recovery.host.hostd)? != recovery.host.digest
        || entrypoint_digest(&qualify_staged_launcher(&recovery.previous)?)?
            != recovery.launcher_hash
        || schema != recovery.schema
    {
        return Err("The previous release or profile schema changed.".into());
    }
    Ok(())
}

fn recover_pre_swap_host(
    lock: &PrefixLock,
    prefix: &Path,
    journal: &mut Value,
    recovery: &PreSwapRecovery,
    candidate: &NativeCandidate,
) -> Result<(), String> {
    let root = &recovery.root;
    check_recovery_state(lock, prefix, Some(&recovery.previous), journal)?;
    let owner = inspect(root);
    check_pre_swap_evidence(
        lock,
        prefix,
        journal,
        recovery,
        &owner,
        profile_schema(&candidate.hostd, root)?,
    )?;
    if upgrade_profile(prefix)? != *root
        || upgrade_service(prefix, &recovery.previous, root)? != recovery.service
    {
        return Err("The previous host registration changed.".into());
    }
    if let Some((_, executable, definitions)) = &recovery.service {
        crate::service_native::wait_existing_stopped(root, executable, definitions)?;
    } else if recovery.host.required_backup(root)?.is_some() {
        return Err("Restarting the previous host would require a migration backup.".into());
    }
    let (args, digest) = saved_upgrade_launch(candidate, root)?;
    if journal["nativeLaunchSha256"] != digest {
        return Err("The saved launch configuration changed.".into());
    }
    check_pre_swap_evidence(
        lock,
        prefix,
        journal,
        recovery,
        &inspect(root),
        profile_schema(&candidate.hostd, root)?,
    )?;
    // The old launcher must see a terminal journal before it can start.
    write_upgrade_journal(
        lock,
        prefix,
        journal,
        "failed",
        Some("Restoring the previous host before the release switch."),
    )?;
    check_recovery_state(lock, prefix, Some(&recovery.previous), journal)?;
    let spawned = if let Some((_, executable, definitions)) = &recovery.service {
        crate::service_native::start_existing(
            root,
            executable,
            definitions,
            #[cfg(target_os = "macos")]
            lock,
        )?;
        None
    } else {
        let pid = spawn_upgraded_daemon(&recovery.previous, &recovery.host, args, false)?;
        write_private_atomic(
            &prefix.join("poracode-server.pid"),
            format!("{pid}\n").as_bytes(),
        )?;
        Some(pid)
    };
    let owner = wait_for_owner(root, Duration::from_secs(15), |status| {
        status.owner == OwnerState::Live && root.join("host-control.json").is_file()
    })
    .ok_or("The previous host did not start.")?;
    let pid = owner.pid.ok_or("Missing restored host PID.")?;
    if spawned.is_some_and(|expected| expected != pid)
        || !owner_executable_matches(pid, &recovery.host.hostd)
    {
        return Err("The restored host is outside the previous release.".into());
    }
    if let Some((_, executable, definitions)) = &recovery.service {
        crate::service_native::qualify_running(root, executable, definitions, pid)?;
    }
    let generation = owner_generation(root, pid)?;
    if generation == recovery.prior_generation {
        return Err("The previous owner generation was not retired.".into());
    }
    let status = candidate.control(root, &generation, false)?;
    let build = &status["build"];
    if status["state"] != "ready"
        || status["admission"] != "open"
        || status["launchSha256"] != journal["nativeLaunchSha256"]
        || entrypoint_digest(&recovery.host.hostd)? != recovery.host.digest
        || !(recovery.service.is_some() && matches_direct_build(build, &recovery.host.hostd)
            || build["root"] == json!(recovery.previous)
                && build["layoutKind"] == "prefix"
                && build["version"] == recovery.host.version
                && build["entrypointSha256"] == recovery.host.digest)
    {
        return Err("The previous host did not become ready.".into());
    }
    check_recovery_state(lock, prefix, Some(&recovery.previous), journal)
}
fn current_release(prefix: &Path) -> Result<Option<PathBuf>, String> {
    let link = prefix.join("current");
    match fs::symlink_metadata(&link) {
        Ok(_) => {
            let current = fs::canonicalize(&link)
                .map(strip_windows_verbatim_prefix)
                .map_err(|error| error.to_string())?;
            if !current.is_dir() || current.parent() != Some(prefix.join("releases").as_path()) {
                return Err("The current release is outside the selected prefix.".into());
            }
            Ok(Some(current))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Cannot inspect current release: {error}")),
    }
}

fn check_recovery_state(
    lock: &PrefixLock,
    prefix: &Path,
    current: Option<&Path>,
    journal: &Value,
) -> Result<(), String> {
    lock.check()?;
    if current_release(prefix)?.as_deref() != current
        || read_upgrade_journal(prefix)?.as_ref() != Some(journal)
    {
        return Err("The upgrade journal or current release changed during recovery.".into());
    }
    Ok(())
}

fn recover_upgrade(
    options: &UpgradeOptions,
    prefix: &Path,
    lock: &PrefixLock,
    current: Option<&Path>,
    original: &Value,
) -> Result<Option<Value>, String> {
    let phase = original["phase"].as_str().ok_or("Missing upgrade phase.")?;
    if matches!(phase, "complete" | "failed" | "recovery-required") {
        return Err("The upgrade journal is terminal. There is nothing to resume.".into());
    }
    if !options.confirm && (options.abandon_journal || !matches!(phase, "staging" | "staged")) {
        return Err("Recovery after drain or abandoning a journal requires --confirm.".into());
    }
    let root = upgrade_profile(prefix)?;
    if original["prefix"] != json!(prefix) || original["nativeProfileRoot"] != json!(root) {
        return Err("The upgrade journal does not identify this native prefix and profile.".into());
    }
    let id = original["releaseId"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                && !matches!(*s, "." | "..")
        })
        .ok_or("Invalid interrupted release identifier.")?;
    let release = prefix.join("releases").join(id);
    if original["releaseDir"] != json!(release)
        || (registration_present(&release)?
            && fs::canonicalize(&release)
                .map(strip_windows_verbatim_prefix)
                .ok()
                .as_ref()
                != Some(&release))
    {
        return Err("The interrupted release is not a direct release of this prefix.".into());
    }
    let owner = inspect(&root);
    if owner.error.is_some() || owner.owner == OwnerState::Stale {
        return Err("The host owner is uncertain; recovery refused.".into());
    }
    #[cfg(windows)]
    let current = if current.is_none()
        && matches!(phase, "drained" | "backup-captured")
        && owner.owner == OwnerState::Stopped
        && (options.abandon_journal || options.from.is_some())
        && let Some(previous) = original["previousTarget"].as_str()
    {
        let previous = Path::new(previous);
        repair_interrupted_junction(lock, prefix, id, previous, &release, original)?;
        Some(previous)
    } else {
        current
    };
    let active = current == Some(&release);
    if !active {
        if matches!(phase, "swapped" | "candidate-started" | "qualified")
            || original["previousTarget"] != json!(current)
        {
            return Err("The current release changed since the upgrade was interrupted.".into());
        }
        if owner.owner == OwnerState::Live {
            let previous = current.ok_or("Cannot identify the previous live release.")?;
            wait_for_upgraded_daemon(&root, &release_hostd(previous)?)?;
        }
        if !options.abandon_journal {
            if options.from.is_none() {
                return Err("Resuming before the switch requires --from <tarball>.".into());
            }
            // Keep the lock and the prior journal until the replacement archive
            // has passed validation. A journal alone never authorizes deletion.
            return Ok(None);
        }
    } else {
        if matches!(phase, "staging" | "staged" | "draining")
            || original["previousTarget"] == json!(release)
        {
            return Err("The interrupted phase does not match the current release.".into());
        }
        let candidate = NativeCandidate::inspect(&release, Some(original))?;
        let entrypoint = qualify_staged_launcher(&release)?;
        if original["expectedEntrypointSha256"] != entrypoint_digest(&entrypoint)? {
            return Err("The staged entrypoint changed after the interruption.".into());
        }

        candidate.verify_backup(&root, prefix, original)?;
        let service = upgrade_service(prefix, &release, &root)?;
        let mut journal = original.clone();
        if owner.owner == OwnerState::Stopped {
            if options.abandon_journal || phase == "qualified" {
                return Err(
                    "Cannot verify admission of the current release without a live owner.".into(),
                );
            }
            if let Some((profile, exe, definitions)) = &service {
                crate::service_native::wait_existing_stopped(profile, exe, definitions)?;
            }
            check_recovery_state(lock, prefix, current, original)?;

            write_upgrade_journal(
                lock,
                prefix,
                &mut journal,
                "candidate-started",
                Some("Resuming the staged host."),
            )?;
            start_candidate(
                prefix,
                &release,
                &candidate,
                service.as_ref(),
                #[cfg(target_os = "macos")]
                lock,
            )?;
        }
        candidate.qualify(
            lock,
            prefix,
            &journal,
            service.as_ref(),
            !options.abandon_journal && phase != "qualified",
        )?;

        if !options.abandon_journal {
            write_upgrade_journal(lock, prefix, &mut journal, "complete", None)?;
            return Ok(Some(
                json!({"ok":true,"prefix":prefix,"current":prefix.join("current"),
                "releaseId":id,"releaseDir":release,"resumed":true,"outcome":"upgraded","rolledBack":false}),
            ));
        }
    }
    check_recovery_state(lock, prefix, current, original)?;
    fs::remove_file(prefix.join("upgrade-journal.json")).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    fs::File::open(prefix)
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(Some(
        json!({"ok":true,"prefix":prefix,"current":prefix.join("current"),
        "releaseId":id,"releaseDir":release,"resumed":true,"outcome":"unchanged","rolledBack":false,
        "detail":"Removed the interrupted upgrade journal. Releases and profile data are unchanged."}),
    ))
}

pub(crate) fn installed_staging_args(release: &Path, root: &Path) -> Result<Vec<OsString>, String> {
    let Some(releases) = release
        .parent()
        .filter(|p| p.file_name().is_some_and(|s| s == "releases"))
    else {
        return Ok(Vec::new());
    };
    let prefix = releases.parent().ok_or("Invalid installed prefix.")?;
    let Some(journal) = read_upgrade_journal(prefix)? else {
        return Ok(Vec::new());
    };
    if matches!(journal["phase"].as_str(), Some("complete" | "failed")) {
        return Ok(Vec::new());
    }
    if journal["releaseDir"] != json!(release) {
        if matches!(journal["phase"].as_str(), Some("staging" | "staged"))
            && journal["previousTarget"] == json!(release)
        {
            return Ok(Vec::new());
        }
        return Err("Another release is awaiting upgrade recovery.".into());
    }
    if journal["prefix"] != json!(prefix)
        || journal["nativeProfileRoot"] != json!(canonical_install_path(root)?)
        || current_release(prefix)?.as_deref() != Some(release)
        || !matches!(
            journal["phase"].as_str(),
            Some("swapped" | "candidate-started")
        )
    {
        return Err("The interrupted upgrade does not authorize this release and profile.".into());
    }
    let candidate = NativeCandidate::inspect(release, Some(&journal))?;
    if journal["expectedEntrypointSha256"] != entrypoint_digest(&qualify_staged_launcher(release)?)?
    {
        return Err("The staged service launcher changed after the interruption.".into());
    }
    candidate.verify_backup(&canonical_install_path(root)?, prefix, &journal)?;
    let resolved = resolve_helper(
        hostd_spec().ok_or("Missing host helper specification.")?,
        &resources_roots(None),
    )
    .ok_or("Missing host helper.")?;
    if resolved != candidate.hostd {
        return Err("A different host helper cannot serve the staged release.".into());
    }
    Ok(candidate.staging_args(release))
}

fn start_candidate(
    prefix: &Path,
    release: &Path,
    candidate: &NativeCandidate,
    service: Option<&(PathBuf, PathBuf, PathBuf)>,
    #[cfg(target_os = "macos")] lock: &PrefixLock,
) -> Result<(), String> {
    if let Some((root, executable, definitions)) = service {
        return crate::service_native::start_existing(
            root,
            executable,
            definitions,
            #[cfg(target_os = "macos")]
            lock,
        );
    }
    let root = canonical_install_path(&default_host_root())?;
    let options = saved_serve_options(&crate::args::ServeOptions::default(), &root)?;
    let pid = spawn_upgraded_daemon(
        release,
        candidate,
        crate::delegate::serve_arguments(&options, &root),
        true,
    )?;
    write_private_atomic(
        &prefix.join("poracode-server.pid"),
        format!("{pid}\n").as_bytes(),
    )
}

fn refuse_pending_migration(prefix: &Path) -> Result<(), String> {
    for name in [
        "legacy-install-migration.json",
        "service-profile-migration.json",
        ".legacy-migration",
    ] {
        if registration_present(&prefix.join(name))? {
            return Err("Resolve the pending install migration before upgrading.".into());
        }
    }
    Ok(())
}

/// Runs tar on a release archive. `mode` is `t`, `tv` or `x`.
fn run_tar(mode: &str, archive: &Path, into: Option<&Path>) -> Result<String, String> {
    let is_zip = archive
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"));
    let flag = format!("-{mode}{}f", if is_zip { "" } else { "z" });
    let mut command = background_command(resolve_tar_program());
    command.arg(&flag).arg(archive);
    if let Some(directory) = into {
        command.arg("-C").arg(directory);
    }
    let output = command
        .output()
        .map_err(|error| format!("could not run tar: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "tar {flag} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Refuses an archive with entries outside its folder, before any is extracted.
fn check_archive(archive: &Path) -> Result<(), String> {
    validate_tar_listing(
        &run_tar("t", archive, None)?,
        &run_tar("tv", archive, None)?,
    )
}

fn extract_archive(archive: &Path, directory: &Path) -> Result<(), String> {
    run_tar("x", archive, Some(directory)).map(drop)
}

fn perform_upgrade(options: &UpgradeOptions) -> Result<Value, String> {
    let recovering = options.resume || options.abandon_journal;
    if let Some(path) = &options.from {
        let meta = fs::metadata(path)
            .map_err(|error| format!("cannot read tarball {}: {error}", path.display()))?;
        if !meta.is_file() {
            return Err(format!("tarball {} is not a regular file", path.display()));
        }
    }

    let prefix = resolve_install_prefix(options.prefix.as_deref())?;
    let releases_dir = prefix.join("releases");
    if !recovering {
        fs::create_dir_all(&releases_dir)
            .map_err(|error| format!("could not create {}: {error}", releases_dir.display()))?;
    }
    let canonical_prefix = fs::canonicalize(&prefix)
        .map(strip_windows_verbatim_prefix)
        .map_err(|error| error.to_string())?;
    if fs::canonicalize(&releases_dir)
        .map(strip_windows_verbatim_prefix)
        .map_err(|error| error.to_string())?
        != canonical_prefix.join("releases")
    {
        return Err("The releases directory is outside the selected prefix.".into());
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let release_id = format!("upgrade-{ts}-{}", std::process::id());
    let lock = if recovering {
        PrefixLock::claim(&canonical_prefix, "upgrade-recovery")?
    } else {
        PrefixLock::acquire(&canonical_prefix, &release_id)?
    };
    refuse_pending_migration(&canonical_prefix)?;
    let current_link = canonical_prefix.join("current");
    let interrupted = if recovering {
        let journal =
            read_upgrade_journal(&canonical_prefix)?.ok_or("No interrupted upgrade journal.")?;
        if let Some(result) = recover_upgrade(
            options,
            &canonical_prefix,
            &lock,
            current_release(&canonical_prefix)?.as_deref(),
            &journal,
        )? {
            return Ok(result);
        }
        Some(journal)
    } else {
        None
    };
    let previous_target = current_release(&canonical_prefix)?;
    if interrupted
        .as_ref()
        .is_some_and(|j| j["previousTarget"] != json!(previous_target))
    {
        return Err("The previous release changed during recovery.".into());
    }
    let tarball = abs_path(
        options
            .from
            .as_deref()
            .ok_or("Restaging requires --from <tarball>.")?,
    );

    check_archive(&tarball)?;

    let release_dir = canonical_prefix.join("releases").join(&release_id);
    let mut journal = upgrade_journal(
        &canonical_prefix,
        &release_id,
        &release_dir,
        previous_target.as_deref(),
    );
    let root = upgrade_profile(&canonical_prefix)?;
    journal["nativeProfileRoot"] = json!(root);
    if let Some(interrupted) = interrupted.as_ref() {
        check_recovery_state(
            &lock,
            &canonical_prefix,
            previous_target.as_deref(),
            interrupted,
        )?;
    }
    let mut last_journal = read_upgrade_journal(&canonical_prefix)?;
    if last_journal != interrupted
        && (recovering
            || last_journal
                .as_ref()
                .is_some_and(|j| !matches!(j["phase"].as_str(), Some("complete" | "failed"))))
    {
        return Err("The upgrade journal changed during staging.".into());
    }
    let mut checkpoint = |journal: &mut Value, phase: &str, detail: Option<&str>| {
        if read_upgrade_journal(&canonical_prefix)? != last_journal {
            return Err("The upgrade journal was replaced.".to_owned());
        }
        let result = write_upgrade_journal(&lock, &canonical_prefix, journal, phase, detail);
        if result.is_ok()
            || read_upgrade_journal(&canonical_prefix)
                .ok()
                .flatten()
                .as_ref()
                == Some(journal)
        {
            last_journal = Some(journal.clone());
        }
        result
    };
    let mut phase = "staging";
    checkpoint(&mut journal, phase, None)?;

    let mut pre_swap_recovery = None;
    let mut pre_swap_stop_requested = false;
    let mut created = false;
    let result = (|| -> Result<Value, String> {
        fs::create_dir(&release_dir)
            .map_err(|error| format!("could not create {}: {error}", release_dir.display()))?;

        created = true;
        extract_archive(&tarball, &release_dir)?;

        let entrypoint = qualify_staged_launcher(&release_dir)?;
        let candidate = NativeCandidate::inspect(&release_dir, None)?;
        let backup_schema = candidate.required_backup(&root)?;
        journal["forwardOnlyMigration"] = json!(backup_schema.is_some());
        journal["nativeHostSha256"] = json!(candidate.digest);
        journal["expectedVersion"] = json!(candidate.version);
        journal["expectedEntrypointSha256"] = json!(entrypoint_digest(&entrypoint)?);

        #[cfg(windows)]
        if registration_present(&canonical_prefix.join(".native-service-profile-v1.json"))?
            || registration_present(&root.join(".native-service-v1.json"))?
        {
            journal["nativeWindowsService"] =
                crate::service_native::stage_upgrade(&canonical_prefix, &root, &release_dir)?;
        }

        phase = "staged";
        checkpoint(&mut journal, phase, None)?;
        if let Some(previous) = previous_target.as_deref() {
            pre_swap_recovery = capture_pre_swap_recovery(
                &canonical_prefix,
                previous,
                &release_dir,
                &root,
                &candidate,
            )?;
        }
        let service = stop_live_owner_if_running(
            &canonical_prefix,
            &release_dir,
            &root,
            &candidate,
            |config| {
                check_recovery_state(
                    &lock,
                    &canonical_prefix,
                    previous_target.as_deref(),
                    &journal,
                )?;
                let recovery = pre_swap_recovery
                    .as_ref()
                    .ok_or("The host started during upgrade preparation.")?;
                let owner = inspect(&root);
                if owner.pid != Some(recovery.prior_pid)
                    || crate::status::owner_generation(&root, recovery.prior_pid)?
                        != recovery.prior_generation
                {
                    return Err("The previous host owner changed before shutdown.".into());
                }
                journal["nativeLaunchSha256"] = json!(config);
                checkpoint(&mut journal, "draining", None)?;
                pre_swap_stop_requested = true;
                phase = "draining";
                Ok(())
            },
        )?;
        phase = "drained";
        checkpoint(&mut journal, phase, None)?;
        check_recovery_state(
            &lock,
            &canonical_prefix,
            previous_target.as_deref(),
            &journal,
        )?;
        if candidate.required_backup(&root)? != backup_schema {
            return Err("The database migration plan changed during shutdown.".into());
        }
        if let Some(schema) = backup_schema {
            let path = candidate.capture_backup(&root, &canonical_prefix, &release_id, schema)?;
            check_recovery_state(
                &lock,
                &canonical_prefix,
                previous_target.as_deref(),
                &journal,
            )?;
            journal["nativeBackupReceiptSha256"] =
                json!(entrypoint_digest(&path.join("poracode-backup.json"))?);
            journal["backupPath"] = json!(path);
            phase = "backup-captured";
            checkpoint(&mut journal, phase, None)?;
        }
        check_recovery_state(
            &lock,
            &canonical_prefix,
            previous_target.as_deref(),
            &journal,
        )?;

        if let Err(error) =
            swap_current_link(&canonical_prefix, &current_link, &release_id, &release_dir)
        {
            if let Err(restore) = restore_missing_previous_link(
                &lock,
                &canonical_prefix,
                &current_link,
                previous_target.as_deref(),
            ) {
                return Err(format!(
                    "{error}; could not restore the previous link: {restore}"
                ));
            }
            return Err(error);
        }
        phase = "swapped";
        checkpoint(&mut journal, phase, None)?;
        phase = "candidate-started";
        checkpoint(&mut journal, phase, None)?;
        check_recovery_state(&lock, &canonical_prefix, Some(&release_dir), &journal)?;
        if journal["expectedEntrypointSha256"] != entrypoint_digest(&entrypoint)?
            || entrypoint_digest(&candidate.hostd)? != candidate.digest
        {
            return Err("The staged entrypoint changed before launch.".into());
        }
        start_candidate(
            &canonical_prefix,
            &release_dir,
            &candidate,
            service.as_ref(),
            #[cfg(target_os = "macos")]
            &lock,
        )?;
        candidate.qualify(&lock, &canonical_prefix, &journal, service.as_ref(), true)?;

        checkpoint(&mut journal, "complete", None)?;
        Ok(json!({
            "ok": true,
            "rolledBack": false,
            "prefix": canonical_prefix.display().to_string(),
            "current": current_link.display().to_string(),
            "releaseId": release_id,
            "resumed": options.resume,
            "backupPath": journal["backupPath"],
            "releaseDir": release_dir.display().to_string(),
        }))
    })();
    if let Err(error) = result {
        // A stop request may have succeeded even when its confirmation failed.
        // Never roll back code or data after a possible candidate launch.
        if read_upgrade_journal(&canonical_prefix)? != last_journal {
            return Err(format!("{error}; preserving a changed upgrade journal."));
        }
        if pre_swap_stop_requested
            && matches!(phase, "drained" | "backup-captured")
            && let Some(recovery) = pre_swap_recovery.as_ref()
        {
            let candidate = NativeCandidate::inspect(&release_dir, Some(&journal));
            match candidate.and_then(|candidate| {
                recover_pre_swap_host(&lock, &canonical_prefix, &mut journal, recovery, &candidate)
            }) {
                Ok(()) => {
                    return Err(format!(
                        "{error}; the previous host was restarted and verified."
                    ));
                }
                Err(recovery_error) => {
                    return Err(format!(
                        "{error}; previous host recovery was not confirmed: {recovery_error}. Check service status before running poracode up --root <profile>."
                    ));
                }
            }
        }
        let recorded = if matches!(phase, "staging" | "staged") {
            if created {
                lock.check()?;
                fs::remove_dir_all(&release_dir).map_err(|cleanup| {
                    format!("{error} Could not remove staged release: {cleanup}")
                })?;
            }
            "failed"
        } else {
            // Node treats recovery-required as terminal and refuses to resume it.
            phase
        };
        write_upgrade_journal(
            &lock,
            &canonical_prefix,
            &mut journal,
            recorded,
            Some("Upgrade interrupted; inspect the installation before retrying."),
        )
        .map_err(|journal_error| format!("{error}; {journal_error}"))?;
        let guidance = if pre_swap_stop_requested {
            " Check service status and the upgrade journal before restarting or resuming."
        } else {
            ""
        };
        return Err(format!(
            "{error}; upgrade journal records {recorded}.{guidance}"
        ));
    }
    result
}

fn restore_missing_previous_link(
    lock: &PrefixLock,
    prefix: &Path,
    current_link: &Path,
    previous: Option<&Path>,
) -> Result<(), String> {
    lock.check()?;
    let Some(previous) = previous else {
        return Ok(());
    };
    if !matches!(fs::symlink_metadata(current_link), Err(e) if e.kind() == ErrorKind::NotFound) {
        return Ok(());
    }
    if fs::canonicalize(previous)
        .map(strip_windows_verbatim_prefix)
        .ok()
        .as_deref()
        != Some(previous)
        || previous.parent() != Some(prefix.join("releases").as_path())
    {
        return Err("The previous release is no longer within this prefix.".into());
    }
    // Create without replacing anything that appeared since the inspection.
    #[cfg(unix)]
    let restored = std::os::unix::fs::symlink(previous, current_link);
    #[cfg(windows)]
    let restored = create_junction(current_link, previous);
    restored.map_err(|error| error.to_string())
}

fn entrypoint_digest(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    use std::io::Read;
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            return Ok(crate::backup::hex_digest(hasher.finalize()));
        }
        hasher.update(&buffer[..read]);
    }
}

fn qualify_staged_launcher(release: &Path) -> Result<PathBuf, String> {
    let launcher = release.join("bin").join(binary_file_name("poracode"));
    let launcher = if cfg!(windows) && !launcher.is_file() {
        release.join("bin").join("poracode.cmd")
    } else {
        launcher
    };
    let metadata = match fs::symlink_metadata(&launcher) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return release_hostd(release);
        }
        Err(error) => return Err(error.to_string()),
    };
    let physical_release = fs::canonicalize(release).map_err(|error| error.to_string())?;
    let physical_launcher = fs::canonicalize(&launcher).map_err(|error| error.to_string())?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || !physical_launcher.starts_with(physical_release)
    {
        return Err("The staged CLI launcher is not a regular file within the release.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err("The staged CLI launcher is not executable.".into());
        }
    }
    Ok(launcher)
}

pub(crate) fn registration_present(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Cannot inspect service registration: {error}")),
    }
}

pub(crate) fn release_hostd(release: &Path) -> Result<PathBuf, String> {
    let spec = hostd_spec().ok_or("Hostd helper specification is missing.")?;
    let hostd = target_ids()
        .into_iter()
        .map(|target| {
            release
                .join("resources")
                .join(spec.resource)
                .join(target)
                .join(binary_file_name(spec.name))
        })
        .find(|path| path.is_file())
        .ok_or("The release has no hostd helper.")?;
    let physical_release = fs::canonicalize(release).map_err(|error| error.to_string())?;
    let physical_hostd = fs::canonicalize(&hostd).map_err(|error| error.to_string())?;
    if !physical_hostd.starts_with(physical_release)
        || fs::symlink_metadata(&hostd)
            .map_err(|error| error.to_string())?
            .file_type()
            .is_symlink()
    {
        return Err("The hostd helper is outside the release or aliased.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::metadata(&hostd)
            .map_err(|error| error.to_string())?
            .permissions()
            .mode()
            & 0o111
            == 0
        {
            return Err("The hostd helper is not executable.".into());
        }
    }
    Ok(hostd)
}

fn upgrade_profile(prefix: &Path) -> Result<PathBuf, String> {
    let default = canonical_install_path(&default_host_root())?;
    if registration_present(&prefix.join(".native-service-profile-v1.json"))? {
        let root = crate::service_native::registered_root(prefix)?;
        if non_empty_env("PORACODE_BASE_DIR").is_some() && root != default {
            return Err("The selected profile conflicts with the registered service.".into());
        }
        return Ok(root);
    }
    Ok(default)
}

fn upgrade_service(
    prefix: &Path,
    staged: &Path,
    host_root: &Path,
) -> Result<Option<(PathBuf, PathBuf, PathBuf)>, String> {
    let service = if registration_present(&prefix.join(".native-service-profile-v1.json"))?
        || registration_present(&prefix.join("service-registration.json"))?
        || registration_present(&host_root.join(".native-service-v1.json"))?
    {
        let service = crate::service_native::prepare(host_root)?;
        if service
            .1
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            != Some(prefix)
        {
            return Err("The registered service belongs to another prefix.".into());
        }
        crate::service_native::qualify_existing(&service.0, &service.1, &service.2)?;
        if !staged
            .join("bin")
            .join(binary_file_name("poracode"))
            .is_file()
        {
            return Err("The staged release has no native CLI for the registered service.".into());
        }
        release_hostd(staged)?;
        Some(service)
    } else {
        None
    };
    Ok(service)
}

fn saved_upgrade_launch(
    candidate: &NativeCandidate,
    root: &Path,
) -> Result<(Vec<OsString>, String), String> {
    let options = saved_serve_options(&crate::args::ServeOptions::default(), root)?;
    let args = crate::delegate::serve_arguments(&options, root);
    let expected = background_command(&candidate.hostd)
        .arg("--upgrade-config")
        .args(&args)
        .output()
        .map_err(|error| error.to_string())?;
    let text = String::from_utf8_lossy(&expected.stdout);
    let digest = text.trim();
    if !expected.status.success() || digest.len() != 64 {
        return Err("Cannot verify the saved launch configuration.".into());
    }
    Ok((args, digest.to_owned()))
}

fn stop_live_owner_if_running(
    prefix: &Path,
    staged: &Path,
    profile: &Path,
    candidate: &NativeCandidate,
    before_stop: impl FnOnce(&str) -> Result<(), String>,
) -> Result<Option<(PathBuf, PathBuf, PathBuf)>, String> {
    let host_root = profile.to_owned();
    let service = upgrade_service(prefix, staged, &host_root)?;
    let status = inspect(&host_root);
    if status.error.is_some() || status.owner == OwnerState::Stale {
        return Err("Host owner state is uncertain; upgrade was not activated.".into());
    }
    if status.owner == OwnerState::Stopped {
        if let Some((root, executable, definitions)) = &service {
            crate::service_native::wait_existing_stopped(root, executable, definitions)?;
        }
        return Ok(service);
    }
    let pid = status
        .pid
        .filter(|pid| *pid != 0)
        .ok_or("Missing host owner PID.")?;
    let generation = crate::status::owner_generation(&host_root, pid)?;
    let release = fs::canonicalize(prefix.join("current"))
        .map_err(|error| format!("Cannot qualify the current release: {error}"))?;
    let releases = fs::canonicalize(prefix.join("releases")).map_err(|error| error.to_string())?;
    if release.parent() != Some(releases.as_path()) {
        return Err("Current release is outside the selected prefix.".into());
    }
    let hostd = release_hostd(&release)?;
    if !owner_executable_matches(pid, &hostd) {
        return Err(
            "The running owner does not belong to the selected release; upgrade was not activated."
                .into(),
        );
    }
    if let Some((root, executable, definitions)) = &service {
        crate::service_native::qualify_running(root, executable, definitions, pid)?;
    }
    let root = canonical_install_path(&host_root)?;
    let running = candidate.control(&root, &generation, false)
        .map_err(|_| "Cannot verify the running host uses this profile and its default database. Check for --database or an older host before stopping it manually.")?;
    if inspect(&host_root).pid != Some(pid)
        || crate::status::owner_generation(&host_root, pid)? != generation
    {
        return Err("Host owner changed before shutdown.".into());
    }
    let (_, digest) = saved_upgrade_launch(candidate, &root)?;
    if running["launchSha256"] != digest {
        return Err("The live listener, TLS, relay or supervisor options cannot be reproduced. Save matching settings before upgrading.".into());
    }
    before_stop(&digest)?;
    let output = background_command(&hostd)
        .args(["--host-stop", "--root"])
        .arg(&host_root)
        .args(["--owner-generation", &generation])
        .output()
        .map_err(|error| format!("Could not request host shutdown: {error}"))?;
    if !output.status.success() {
        return Err("Authenticated host shutdown failed; upgrade was not activated.".into());
    }
    // The owner record disappears before the sibling SQLite lease is released.
    // Wait for process exit before another release can attempt acquisition.
    wait_for_retirement(pid, Duration::from_secs(OWNER_STOP_TIMEOUT_SECS))?;
    let stopped = inspect(&host_root);
    if stopped.owner != OwnerState::Stopped || stopped.error.is_some() {
        return Err("Host shutdown was not confirmed; upgrade was not activated.".into());
    }
    if let Some((root, executable, definitions)) = &service {
        crate::service_native::wait_existing_stopped(root, executable, definitions)?;
    }
    Ok(service)
}

#[cfg(target_os = "macos")]
pub(crate) use crate::macos_service::process::wait_for_retirement;

#[cfg(not(target_os = "macos"))]
pub(crate) fn wait_for_retirement(pid: u32, timeout: Duration) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        // SAFETY: pidfd_open takes a PID and zero flags, returning a new fd.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
        if fd >= 0 {
            // SAFETY: take unique ownership of the successful syscall result.
            let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
            let mut poll = libc::pollfd {
                fd: fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let deadline = Instant::now() + timeout;
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                // SAFETY: poll references one live descriptor and one writable entry.
                let count = unsafe { libc::poll(&mut poll, 1, remaining.as_millis() as i32) };
                if count > 0 && poll.revents & libc::POLLIN != 0 {
                    return Ok(());
                }
                // A signal for something else, such as another child that ended.
                if count < 0
                    && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR)
                    && Instant::now() < deadline
                {
                    continue;
                }
                return Err("Host exit was not confirmed.".into());
            }
        }
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
        };
        // SAFETY: wait-only access, no handle inheritance, one close on success.
        unsafe {
            let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if !handle.is_null() {
                let result = WaitForSingleObject(handle, timeout.as_millis() as u32);
                CloseHandle(handle);
                return if result == WAIT_OBJECT_0 {
                    Ok(())
                } else {
                    Err("Host exit was not confirmed.".into())
                };
            }
        }
    }
    // Older kernels without process descriptors still need a bounded wait.
    let deadline = Instant::now() + timeout;
    while crate::status::pid_is_alive(pid) {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("Host exit was not confirmed.")?;
        std::thread::sleep(remaining.min(Duration::from_millis(100)));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn owner_executable_matches(pid: u32, expected: &Path) -> bool {
    let (Ok(actual), Ok(expected)) = (
        fs::canonicalize(format!("/proc/{pid}/exe")),
        fs::canonicalize(expected),
    ) else {
        return false;
    };
    let Ok(args) = fs::read(format!("/proc/{pid}/cmdline")) else {
        return false;
    };
    let args: Vec<_> = args.split(|byte| *byte == 0).collect();
    actual == expected
        && args.contains(&b"--serve".as_slice())
        && !args.contains(&b"--desktop-ipc".as_slice())
}

#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn owner_executable_matches(pid: u32, expected: &Path) -> bool {
    let Some(actual) = owner_image(pid) else {
        return false;
    };
    matches!((fs::canonicalize(actual), fs::canonicalize(expected)), (Ok(actual), Ok(expected)) if actual == expected)
}

#[cfg(windows)]
fn owner_image(pid: u32) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };

    let mut buffer = vec![0_u16; 32768];
    let mut size = buffer.len() as u32;
    // SAFETY: request image metadata only, without handle inheritance. The
    // output capacity is in UTF-16 units and the handle is closed exactly once.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
    }
    Some(OsString::from_wide(buffer.get(..size as usize)?).into())
}

#[cfg(target_os = "macos")]
pub(crate) fn owner_image(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let pid = i32::try_from(pid).ok()?;
    let mut buffer = [0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the live byte buffer has the advertised writable capacity.
    let len = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    let path = buffer.get(..usize::try_from(len).ok()?)?;
    (!path.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(path)))
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn owner_executable_matches(_: u32, _: &Path) -> bool {
    false
}

#[cfg(unix)]
fn swap_current_link(
    prefix: &Path,
    current_link: &Path,
    release_id: &str,
    _release_dir: &Path,
) -> Result<(), String> {
    let relative_target = Path::new("releases").join(release_id);
    let tmp_link = prefix.join(format!(".current.tmp.{}", std::process::id()));
    std::os::unix::fs::symlink(&relative_target, &tmp_link)
        .map_err(|error| format!("could not create current symlink: {error}"))?;
    fs::rename(&tmp_link, current_link).map_err(|error| {
        let _ = fs::remove_file(&tmp_link);
        format!("could not replace {}: {error}", current_link.display())
    })
}

#[cfg(windows)]
pub(crate) fn create_junction(link: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    use windows_sys::Win32::System::{
        IO::DeviceIoControl, Ioctl::FSCTL_SET_REPARSE_POINT,
        SystemServices::IO_REPARSE_TAG_MOUNT_POINT,
    };

    let target = strip_windows_verbatim_prefix(fs::canonicalize(target)?);
    let print: Vec<u16> = target.as_os_str().encode_wide().collect();
    if print.get(1) != Some(&u16::from(b':')) || print.len() > (16 * 1024 - 28) / 4 {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            "expected a local drive path fitting a junction",
        ));
    }
    let substitute: Vec<u16> = r"\??\"
        .encode_utf16()
        .chain(print.iter().copied())
        .collect();
    // REPARSE_DATA_BUFFER stores byte offsets from the path buffer. Each
    // length excludes its UTF-16 terminator. The full buffer must fit 16 KiB.
    let sub_bytes = (substitute.len() * 2) as u16;
    let print_bytes = (print.len() * 2) as u16;
    let mut buffer = IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes().to_vec();
    for field in [
        12 + sub_bytes + print_bytes,
        0,
        0,
        sub_bytes,
        sub_bytes + 2,
        print_bytes,
    ] {
        buffer.extend(field.to_le_bytes());
    }
    for unit in substitute.into_iter().chain([0]).chain(print).chain([0]) {
        buffer.extend(unit.to_le_bytes());
    }
    fs::create_dir(link)?;
    let result = (|| {
        let directory = OpenOptions::new()
            .write(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(link)?;
        let mut returned = 0;
        // SAFETY: this synchronous operation borrows the open directory and
        // complete input buffer for the duration of the call. No output data.
        let success = unsafe {
            DeviceIoControl(
                directory.as_raw_handle(),
                FSCTL_SET_REPARSE_POINT,
                buffer.as_ptr().cast(),
                buffer.len() as u32,
                std::ptr::null_mut(),
                0,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if success == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir(link);
    }
    result
}

#[cfg(windows)]
fn repair_interrupted_junction(
    lock: &PrefixLock,
    prefix: &Path,
    id: &str,
    previous: &Path,
    release: &Path,
    journal: &Value,
) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

    let saved = prefix.join(format!(".current.previous-{id}"));
    let next = prefix.join(format!(".current.next-{id}"));
    if previous.parent() != Some(prefix.join("releases").as_path()) || previous == release {
        return Err("Invalid previous release in interrupted junction switch.".into());
    }
    for (link, target) in [(&saved, previous), (&next, release)] {
        let metadata = fs::symlink_metadata(link).map_err(|error| error.to_string())?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
            || !target.is_dir()
            || canonical_install_path(link)? != target
        {
            return Err("The interrupted release junctions no longer match the journal.".into());
        }
    }
    check_recovery_state(lock, prefix, None, journal)?;
    // No candidate could have launched via current between the two renames.
    // Recreate only the verified prior junction, without replacing a new one.
    restore_missing_previous_link(lock, prefix, &prefix.join("current"), Some(previous))?;
    check_recovery_state(lock, prefix, Some(previous), journal)?;
    let _ = fs::remove_dir(saved);
    let _ = fs::remove_dir(next);
    Ok(())
}

#[cfg(windows)]
fn swap_current_link(
    prefix: &Path,
    current_link: &Path,
    release_id: &str,
    release_dir: &Path,
) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

    let had_current = match fs::symlink_metadata(current_link) {
        Ok(meta) if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => true,
        Ok(_) => return Err("The current release is not a junction.".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => false,
        Err(error) => return Err(error.to_string()),
    };
    let next = prefix.join(format!(".current.next-{release_id}"));
    let previous = prefix.join(format!(".current.previous-{release_id}"));
    create_junction(&next, release_dir)
        .map_err(|error| format!("could not create current junction: {error}"))?;

    if had_current && let Err(error) = fs::rename(current_link, &previous) {
        let _ = fs::remove_dir(&next);
        return Err(format!("could not retain current junction: {error}"));
    }
    if let Err(error) = fs::rename(&next, current_link) {
        let _ = fs::remove_dir(&next);
        if had_current {
            fs::rename(&previous, current_link).map_err(|restore| {
                format!(
                    "could not switch release: {error}; could not restore {}: {restore}",
                    previous.display()
                )
            })?;
        }
        return Err(format!("could not switch release: {error}"));
    }
    if had_current {
        let _ = fs::remove_dir(previous);
    }
    Ok(())
}

fn spawn_upgraded_daemon(
    release_dir: &Path,
    candidate: &NativeCandidate,
    mut args: Vec<OsString>,
    staging: bool,
) -> Result<u32, String> {
    args.push("--server-banner".into());
    if let Some(base) = non_empty_env("PORACODE_BASE_DIR") {
        args.push("--profile-namespace".into());
        args.push(base.into());
    }
    if staging {
        args.push("--staging".into());
    } else {
        args.push("--host-control".into());
    }
    args.extend(candidate.build_args(release_dir));

    let renderer = release_dir.join("renderer");
    if renderer.join("index.html").is_file() {
        args.push("--web-root".into());
        args.push(renderer.into_os_string());
    }
    let roots = [release_dir.join("resources")];
    for (name, flag) in [
        ("poracode-hostdb-writer", "--hostdb-writer"),
        ("poracode-execd", "--execd"),
        ("poracode-mcp-relay", "--mcp-relay"),
    ] {
        if let Some(spec) = HELPERS.iter().find(|s| s.name == name)
            && let Some(path) = resolve_helper(spec, &roots)
        {
            args.push(flag.into());
            args.push(path.into_os_string());
        }
    }
    spawn_detached(&candidate.hostd, &args, release_dir).map(|child| child.id())
}

pub(crate) fn wait_for_upgraded_daemon(root: &Path, hostd: &Path) -> Result<(), String> {
    let timeout = Duration::from_secs(15);
    let deadline = Instant::now() + timeout;
    let owner = wait_for_owner(root, timeout, |status| {
        status.owner == OwnerState::Live && root.join("host-control.json").is_file()
    })
    .ok_or("Upgraded host did not publish its control endpoint.")?;
    let pid = owner.pid.ok_or("Missing upgraded host PID.")?;
    if !owner_executable_matches(pid, hostd) {
        return Err("The replacement host is outside the staged release.".into());
    }
    let generation = owner_generation(root, pid)?;
    // Discovery is published just before the listener binds. Check the
    // authenticated endpoint for this generation, never an arbitrary open port.
    let mut delay = Duration::from_millis(50);
    loop {
        let reply = background_command(hostd)
            .arg("--ssh-owner-status")
            .arg("--root")
            .arg(root)
            .output()
            .map_err(|error| error.to_string())?;
        let text = String::from_utf8_lossy(&reply.stdout);
        if reply.status.success()
            && text
                .lines()
                .any(|line| line.strip_prefix("generation=") == Some(&generation))
            && text.lines().any(|line| {
                line.strip_prefix("port=")
                    .and_then(|port| port.parse::<u16>().ok())
                    .is_some_and(|port| port > 0)
            })
        {
            return Ok(());
        }
        if crate::status::owner_generation(root, pid).as_ref() != Ok(&generation) {
            return Err("The replacement host exited or changed during startup.".into());
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("The upgraded host did not become ready.")?;
        std::thread::sleep(remaining.min(delay));
        delay = (delay * 2).min(Duration::from_secs(1));
    }
}

fn spawn_detached(binary: &Path, args: &[OsString], cwd: &Path) -> Result<Child, String> {
    #[cfg(windows)]
    let _stdio_guard = windows_stdio::StdioInheritGuard::disable_inheritance();
    let mut command = Command::new(binary);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000 | 0x0000_0008);
    }
    command
        .spawn()
        .map_err(|error| format!("could not spawn {}: {error}", binary.display()))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    #[cfg(windows)]
    #[test]
    fn background_host_command_does_not_create_a_console() {
        let output = super::background_command(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "standalone::tests::background_host_console_child",
            ])
            .env("PORACODE_TEST_BACKGROUND_CONSOLE", "1")
            .output()
            .expect("run console probe");
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    }

    #[cfg(windows)]
    #[test]
    fn background_host_console_child() {
        if std::env::var_os("PORACODE_TEST_BACKGROUND_CONSOLE").is_none() {
            return;
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> *mut std::ffi::c_void;
        }
        // SAFETY: GetConsoleWindow takes no arguments and returns a window handle.
        assert!(unsafe { GetConsoleWindow() }.is_null());
    }

    /// Any handled signal ends `poll` early, such as the one for an unrelated
    /// child that ended.
    #[cfg(target_os = "linux")]
    #[test]
    fn retirement_wait_survives_an_unrelated_signal() {
        use std::os::unix::thread::JoinHandleExt;
        use std::time::Duration;

        extern "C" fn ignore(_: libc::c_int) {}
        // SAFETY: the handler does nothing, and no other code uses SIGUSR2.
        let previous = unsafe {
            libc::signal(
                libc::SIGUSR2,
                ignore as extern "C" fn(libc::c_int) as libc::sighandler_t,
            )
        };
        assert_ne!(previous, libc::SIG_ERR);
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("0.4")
            .spawn()
            .expect("child");
        let pid = child.id();
        let waiter =
            std::thread::spawn(move || super::wait_for_retirement(pid, Duration::from_secs(10)));
        for _ in 0..5 {
            std::thread::sleep(Duration::from_millis(40));
            // SAFETY: the thread is not joined yet, so its handle is valid.
            unsafe { libc::pthread_kill(waiter.as_pthread_t() as libc::pthread_t, libc::SIGUSR2) };
        }
        let result = waiter.join().expect("waiter");
        child.wait().expect("child status");
        assert_eq!(result, Ok(()));
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn retirement_requires_process_exit() {
        assert!(wait_for_retirement(std::process::id(), Duration::ZERO).is_err());
        let mut child = Command::new(std::env::current_exe().expect("test binary"))
            .arg("--list")
            .stdout(Stdio::null())
            .spawn()
            .expect("spawn");
        let retired = wait_for_retirement(child.id(), Duration::from_secs(5));
        assert!(child.wait().expect("wait").success());
        retired.expect("observed process exit");
    }

    #[test]
    fn owner_watch_observes_atomic_publication_and_removal() {
        let dir = tempfile::tempdir().expect("profile");
        let root = dir.path();
        let path = root.join(crate::status::OWNER_JSON_FILE);
        let staged = root.join("staged");
        fs::write(
            &staged,
            json!({"formatVersion":1, "pid":std::process::id()}).to_string(),
        )
        .expect("stage");
        let start = Instant::now();
        let owner = wait_for_owner(root, Duration::from_secs(5), |status| {
            if staged.exists() {
                fs::rename(&staged, &path).expect("publish");
            }
            status.owner == OwnerState::Live
        })
        .expect("live");
        assert_eq!(owner.pid, Some(std::process::id()));
        assert!(
            wait_for_owner(root, Duration::from_secs(5), |status| {
                if path.exists() {
                    fs::remove_file(&path).expect("release");
                }
                status.owner == OwnerState::Stopped
            })
            .is_some()
        );
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(wait_for_owner(root, Duration::ZERO, |_| false).is_none());
    }

    #[test]
    fn up_no_pair_does_not_read_profile_or_create_a_grant() {
        let options = UpOptions {
            no_pair: true,
            ..UpOptions::default()
        };
        assert_eq!(
            maybe_pair_after_up(&options, Path::new("nonexistent-profile")),
            0
        );
    }

    #[test]
    fn up_asks_only_an_interactive_run_and_saves_into_the_config_file() {
        let dir = tempfile::tempdir().expect("dir");
        let root = dir.path().join("profile.host-v1");
        let options = UpOptions::default();
        let addresses = Addresses::default();
        let mut unasked = |_: &str| Err("asked".to_owned());
        let refused = choose_reachability(&options, &Map::new(), &addresses, false, &mut unasked)
            .expect_err("nothing saved");
        assert!(refused.contains("--tailnet"), "{refused}");
        let chosen = choose_reachability(&options, &Map::new(), &addresses, true, &mut |_| {
            Ok("1".to_owned())
        })
        .expect("asked");
        assert_eq!(chosen.bind_mode.as_deref(), Some("tailnet"));

        let config = dir.path().join("profile.server.json");
        fs::write(&config, r#"{"bindMode":"loopback","port":49300}"#).expect("config");
        apply_up_settings(&root, &chosen).expect("apply");
        let written: Value =
            serde_json::from_str(&fs::read_to_string(&config).expect("read")).expect("json");
        assert_eq!(written, json!({"bindMode":"tailnet","port":49300}));
        assert_eq!(saved_remote(&root).expect("saved")["bindMode"], "tailnet");
    }

    #[test]
    fn unchanged_settings_do_not_restart() {
        let root = tempfile::tempdir().expect("profile");
        fs::write(
            root.path().join(SETTINGS_FILE),
            r#"{"remoteAccess":{"bindMode":"loopback","port":49200}}"#,
        )
        .expect("settings");
        let options = UpOptions {
            bind_mode: Some("loopback".into()),
            port: Some(49200),
            ..UpOptions::default()
        };
        assert!(!up_settings_changed(root.path(), &options).expect("compare"));
        let changed = UpOptions {
            port: Some(49201),
            ..options
        };
        assert!(up_settings_changed(root.path(), &changed).expect("compare"));
    }

    #[test]
    fn saved_tls_pair_and_environment_precedence() {
        let remote = json!({"tlsCert":"/saved/cert.pem","tlsKey":"/saved/key.pem"});
        let remote = remote.as_object().expect("settings");
        let mut options = crate::args::ServeOptions::default();
        assert!(resolve_saved_tls(&mut options, remote, None, None).expect("saved TLS"));
        assert_eq!(
            options.passthrough,
            [
                "--tls-cert",
                "/saved/cert.pem",
                "--tls-key",
                "/saved/key.pem"
            ]
        );

        let mut options = crate::args::ServeOptions::default();
        assert!(
            resolve_saved_tls(
                &mut options,
                remote,
                Some("/env/cert.pem"),
                Some("/env/key.pem")
            )
            .expect("environment TLS")
        );
        assert_eq!(
            options.passthrough,
            ["--tls-cert", "/env/cert.pem", "--tls-key", "/env/key.pem"]
        );
        assert!(
            resolve_saved_tls(
                &mut crate::args::ServeOptions::default(),
                remote,
                Some("/env/cert.pem"),
                None
            )
            .is_err()
        );
    }

    #[test]
    fn server_config_file_drives_serve_and_yields_to_environment_and_flags() {
        let dir = tempfile::tempdir().expect("dir");
        let root = dir.path().join("profile.host-v1");
        fs::create_dir(&root).expect("root");
        fs::write(
            root.join(SETTINGS_FILE),
            r#"{"remoteAccess":{"bindMode":"loopback","host":"127.0.0.9","port":49100}}"#,
        )
        .expect("settings");
        fs::write(
            dir.path().join("profile.server.json"),
            r#"{"bindMode":"lan","port":49300,"tlsCert":"/c.pem","tlsKey":"/k.pem",
                "relayUrl":"wss://relay.example/host","trustedProxies":["10.0.0.1","10.1.0.0/16"],
                "shutdownDrainDeadlineMs":20000,"logLevel":"warn","logMaxFiles":3}"#,
        )
        .expect("config");
        let config = crate::server_config::load(&crate::server_config::default_config_path(&root))
            .expect("valid config")
            .expect("present config");
        let resolve = |options: &crate::args::ServeOptions, vars: &[(&str, &str)]| {
            resolve_serve_options(
                options,
                &root,
                &config,
                &|name| {
                    vars.iter()
                        .find(|(key, _)| *key == name)
                        .map(|(_, value)| (*value).to_owned())
                },
                &|| None,
            )
            .expect("resolved")
        };

        let file = resolve(&Default::default(), &[]);
        assert_eq!(file.host.as_deref(), Some("0.0.0.0"));
        assert_eq!(file.port, Some(49300));
        assert_eq!(
            file.passthrough,
            [
                "--tls-cert",
                "/c.pem",
                "--tls-key",
                "/k.pem",
                "--relay-url",
                "wss://relay.example/host",
                "--trusted-proxies",
                "10.0.0.1,10.1.0.0/16",
                "--shutdown-drain-ms",
                "20000",
                "--log-level",
                "warn",
                "--log-max-files",
                "3",
            ]
        );

        let environment = resolve(
            &Default::default(),
            &[
                ("PORACODE_REMOTE_BIND_MODE", "loopback"),
                ("PORACODE_REMOTE_ACCESS_PORT", "49400"),
                ("PORACODE_REMOTE_TRUSTED_PROXIES", "10.9.9.9"),
            ],
        );
        assert_eq!(environment.host.as_deref(), Some("127.0.0.1"));
        assert_eq!(environment.port, Some(49400));
        // The host process reads the variable itself.
        assert!(
            !environment
                .passthrough
                .contains(&"--trusted-proxies".to_owned())
        );

        let flags = resolve(
            &crate::args::ServeOptions {
                host: Some("127.0.0.3".into()),
                port: Some(49500),
                trusted_proxies: Some("10.2.2.2".into()),
                ..Default::default()
            },
            &[("PORACODE_REMOTE_ACCESS_HOST", "127.0.0.4")],
        );
        assert_eq!(flags.host.as_deref(), Some("127.0.0.3"));
        assert_eq!(flags.port, Some(49500));
        assert!(flags.passthrough.contains(&"10.2.2.2".to_owned()));

        let missing = crate::args::ServeOptions {
            config: Some(dir.path().join("broken.json")),
            ..Default::default()
        };
        fs::write(dir.path().join("broken.json"), r#"{"nope":1}"#).expect("config");
        assert!(saved_serve_options(&missing, &root).is_err());
    }

    #[test]
    fn saved_lan_with_tls_uses_the_lan_bind() {
        let root = tempfile::tempdir().expect("profile");
        fs::write(
            root.path().join(SETTINGS_FILE),
            r#"{"remoteAccess":{"bindMode":"lan","tlsCert":"/cert.pem","tlsKey":"/key.pem"}}"#,
        )
        .expect("settings");
        let resolved = saved_serve_options(&crate::args::ServeOptions::default(), root.path())
            .expect("TLS LAN settings");
        assert_eq!(resolved.host.as_deref(), Some("0.0.0.0"));
        assert!(resolved.passthrough.iter().any(|arg| arg == "--tls-cert"));
    }

    #[test]
    fn saved_serve_settings_respect_exposure_and_relay_policy() {
        let root = tempfile::tempdir().expect("profile");
        let options = crate::args::ServeOptions::default();
        std::fs::write(
            root.path().join(SETTINGS_FILE),
            r#"{"remoteAccess":{"bindMode":"loopback","host":"127.0.0.2","port":49200}}"#,
        )
        .expect("settings");
        let resolved = saved_serve_options(&options, root.path()).expect("loopback settings");
        assert_eq!(resolved.host.as_deref(), Some("127.0.0.2"));
        assert_eq!(resolved.port, Some(49200));
        std::fs::write(
            root.path().join(SETTINGS_FILE),
            r#"{"remoteAccess":{"relayUrl":"wss://relay.example/host"}}"#,
        )
        .expect("settings");
        let relay = saved_serve_options(&options, root.path()).expect("secure relay");
        assert_eq!(
            relay.passthrough,
            ["--relay-url", "wss://relay.example/host"]
        );
        std::fs::write(
            root.path().join(SETTINGS_FILE),
            r#"{"remoteAccess":{"bindMode":"tailnet"}}"#,
        )
        .expect("settings");
        for (address, expected) in [(None, "127.0.0.1"), (Some("100.64.9.9"), "100.64.9.9")] {
            let resolved = resolve_serve_options(
                &options,
                root.path(),
                &Default::default(),
                &|_| None,
                &|| address.map(str::to_owned),
            )
            .expect("detected tailnet address");
            assert_eq!(resolved.host.as_deref(), Some(expected));
        }
        std::fs::write(
            root.path().join(SETTINGS_FILE),
            r#"{"remoteAccess":{"bindMode":"tailnet","host":"100.64.5.2"}}"#,
        )
        .expect("settings");
        let resolved = saved_serve_options(&options, root.path()).expect("tailnet settings");
        assert_eq!(resolved.host.as_deref(), Some("100.64.5.2"));
        for settings in [
            r#"{"remoteAccess":{"bindMode":"lan"}}"#,
            r#"{"remoteAccess":{"bindMode":"tailnet","host":"0.0.0.0"}}"#,
            r#"{"remoteAccess":{"host":"0.0.0.0"}}"#,
            r#"{"remoteAccess":{"relayUrl":"ws://relay.example/host"}}"#,
            r#"{"remoteAccess":{"relayUrl":"wss://user:pass@relay.example/host"}}"#,
        ] {
            std::fs::write(root.path().join(SETTINGS_FILE), settings).expect("settings");
            assert!(saved_serve_options(&options, root.path()).is_err());
            if settings.contains("bindMode") && !settings.contains("tailnet") {
                let explicit = crate::args::ServeOptions {
                    host: Some("127.0.0.1".into()),
                    ..options.clone()
                };
                assert!(saved_serve_options(&explicit, root.path()).is_err());
            }
        }
    }

    use super::*;

    #[test]
    fn direct_build_requires_the_verified_helper_directory_and_no_claimed_digest() {
        let dir = tempfile::tempdir().expect("fixture");
        let root = canonical_install_path(dir.path()).expect("root");
        let hostd = root.join("hostd");
        let mut build = json!({"root": root, "layoutKind":"checkout","entrypointSha256":null});
        assert!(matches_direct_build(&build, &hostd));
        assert!(!matches_direct_build(&build, &root.join("other/hostd")));
        build["entrypointSha256"] = json!("unexpected");
        assert!(!matches_direct_build(&build, &hostd));
        build["entrypointSha256"] = Value::Null;
        build["layoutKind"] = json!("prefix");
        assert!(!matches_direct_build(&build, &hostd));
    }

    #[test]
    fn pre_swap_recovery_requires_unchanged_stopped_owner_build_journal_and_schema() {
        let dir = tempfile::tempdir().expect("fixture");
        let prefix = fs::canonicalize(dir.path())
            .map(strip_windows_verbatim_prefix)
            .expect("prefix");
        let previous = prefix.join("releases/old");
        let other = prefix.join("releases/other");
        fs::create_dir_all(previous.join("bin")).expect("old");
        fs::create_dir_all(&other).expect("other");
        let launcher = previous.join("bin").join(binary_file_name("poracode"));
        fs::write(&launcher, b"launcher").expect("launcher");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700)).expect("permissions");
        }
        let hostd = previous.join("hostd");
        fs::write(&hostd, b"host").expect("host");
        let lock = PrefixLock::acquire(&prefix, "test").expect("lock");
        restore_missing_previous_link(&lock, &prefix, &prefix.join("current"), Some(&previous))
            .expect("link");
        let mut journal = upgrade_journal(&prefix, "new", &other, Some(&previous));
        write_upgrade_journal(&lock, &prefix, &mut journal, "drained", None).expect("journal");
        let root = prefix.join("profile");
        fs::create_dir(&root).expect("profile");
        let database = root.join("state.sqlite");
        fs::write(&database, b"old").expect("database");
        let recovery = PreSwapRecovery {
            previous: previous.clone(),
            host: NativeCandidate {
                digest: entrypoint_digest(&hostd).expect("digest"),
                hostd: hostd.clone(),
                version: "old".into(),
            },
            launcher_hash: entrypoint_digest(&launcher).expect("launcher digest"),
            schema: Some(84),
            prior_pid: 1,
            prior_generation: "prior".into(),
            service: None,
            root: root.clone(),
            database: same_file::Handle::from_path(&database).expect("database identity"),
        };
        let stopped = inspect(&root);
        assert_eq!(
            profile_schema(
                &prefix.join("missing-hostd"),
                &prefix.join("missing-profile")
            )
            .expect("missing database"),
            None
        );
        let check = |owner: &crate::status::OwnerStatus, schema, record: &Value| {
            check_pre_swap_evidence(&lock, &prefix, record, &recovery, owner, schema).is_ok()
        };
        assert!(check(&stopped, Some(84), &journal));
        assert!(!check(&stopped, None, &journal));
        let mut live = stopped.clone();
        live.owner = OwnerState::Live;
        assert!(!check(&live, Some(84), &journal));
        let mut uncertain = stopped.clone();
        uncertain.error = Some("uncertain".into());
        assert!(!check(&uncertain, Some(84), &journal));
        assert!(!check(&stopped, Some(85), &journal));
        let mut changed = journal.clone();
        changed["phase"] = json!("swapped");
        assert!(!check(&stopped, Some(84), &changed));
        fs::write(&hostd, b"changed").expect("change host");
        assert!(!check(&stopped, Some(84), &journal));
        fs::write(&hostd, b"host").expect("restore host");
        fs::write(&launcher, b"changed").expect("change launcher");
        assert!(!check(&stopped, Some(84), &journal));
        fs::write(&launcher, b"launcher").expect("restore launcher");
        fs::rename(&database, root.join("original")).expect("move database");
        fs::write(&database, b"other").expect("replacement");
        assert!(!check(&stopped, Some(84), &journal));
        fs::remove_file(&database).expect("remove replacement");
        fs::rename(root.join("original"), &database).expect("restore original");
        assert!(check(&stopped, Some(84), &journal));
        swap_current_link(&prefix, &prefix.join("current"), "other", &other).expect("switch");
        assert!(!check(&stopped, Some(84), &journal));
    }
    #[test]
    fn upgrade_journal_is_atomic_and_compatible_with_shared_schema() {
        let dir = tempfile::tempdir().unwrap();
        let lock = PrefixLock::acquire(dir.path(), "test").unwrap();
        let release = dir.path().join("releases/test");
        let previous = dir.path().join("releases/old");
        let mut journal = upgrade_journal(dir.path(), "test", &release, Some(&previous));
        write_upgrade_journal(&lock, dir.path(), &mut journal, "staging", None).unwrap();

        let path = dir.path().join("upgrade-journal.json");
        let initial: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(initial["formatVersion"], 1);
        assert_eq!(initial["phase"], "staging");
        assert_eq!(initial["previousTarget"], json!(previous));
        assert_eq!(initial["forwardOnlyMigration"], true);
        assert!(initial["updatedAt"].as_str().unwrap().ends_with('Z'));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o644
            );
        }
        let entrypoint = dir.path().join("entrypoint");
        fs::write(&entrypoint, b"abc").unwrap();
        journal["expectedEntrypointSha256"] = json!(entrypoint_digest(&entrypoint).unwrap());
        write_upgrade_journal(
            &lock,
            dir.path(),
            &mut journal,
            "candidate-started",
            Some("Interrupted"),
        )
        .unwrap();

        let updated: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(updated["phase"], "candidate-started");
        assert_eq!(
            updated["expectedEntrypointSha256"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(updated["releaseDir"], json!(release));
        drop(lock);
        assert!(PrefixLock::acquire(dir.path(), "next").is_err());
    }

    #[test]
    fn restore_only_repairs_a_missing_link_to_a_verified_previous_release() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = fs::canonicalize(dir.path())
            .map(strip_windows_verbatim_prefix)
            .unwrap();
        let releases = prefix.join("releases");
        let previous = releases.join("old");
        let other = releases.join("other");
        fs::create_dir_all(&previous).unwrap();
        fs::create_dir_all(&other).unwrap();
        let lock = PrefixLock::acquire(&prefix, "test").unwrap();
        let current = prefix.join("current");
        assert!(restore_missing_previous_link(&lock, &prefix, &current, Some(&prefix)).is_err());
        assert!(!current.exists());
        restore_missing_previous_link(&lock, &prefix, &current, Some(&previous)).unwrap();
        assert_eq!(
            fs::canonicalize(&current)
                .map(strip_windows_verbatim_prefix)
                .unwrap(),
            previous
        );
        swap_current_link(&prefix, &current, "other", &other).unwrap();
        restore_missing_previous_link(&lock, &prefix, &current, Some(&previous)).unwrap();
        assert_eq!(
            fs::canonicalize(current)
                .map(strip_windows_verbatim_prefix)
                .unwrap(),
            other
        );
    }

    #[test]
    fn malformed_terminal_journal_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("upgrade-journal.json");
        let malformed = r#"{"formatVersion":1,"phase":"complete"}"#;
        fs::write(&path, malformed).unwrap();
        assert!(PrefixLock::acquire(dir.path(), "next").is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), malformed);
    }

    #[test]
    fn install_lock_preserves_pending_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("upgrade-journal.json");
        for phase in [
            "draining",
            "swapped",
            "recovery-required",
            "complete",
            "failed",
        ] {
            let text = json!({
                "formatVersion": 1, "phase": phase, "prefix": dir.path(),
                "releaseId": "test", "releaseDir": dir.path().join("releases/test"),
                "previousTarget": null, "updatedAt": crate::backup::now_iso8601(), "detail": null,
                "backupPath": null, "expectedVersion": null, "expectedEntrypointSha256": null,
                "forwardOnlyMigration": true
            })
            .to_string();
            fs::write(&journal, &text).unwrap();
            assert_eq!(
                PrefixLock::acquire(dir.path(), "new").is_ok(),
                matches!(phase, "complete" | "failed")
            );
            assert!(!dir.path().join("upgrade.lock").exists());
            assert_eq!(fs::read_to_string(&journal).unwrap(), text);
        }
    }

    #[test]
    fn stale_reclamation_restores_a_racing_live_successor() {
        let dir = tempfile::tempdir().unwrap();
        let lock = PrefixLock::acquire(dir.path(), "live").unwrap();
        assert!(!PrefixLock::quarantine_stale(&lock.path, "previous record"));
        lock.check().unwrap();
    }

    #[test]
    fn directory_sync_failure_preserves_the_replaced_checkpoint() {
        let dir = tempfile::tempdir().unwrap();
        let lock = PrefixLock::acquire(dir.path(), "test").unwrap();
        let release = dir.path().join("releases/new");
        let mut journal = upgrade_journal(dir.path(), "new", &release, None);
        write_upgrade_journal(&lock, dir.path(), &mut journal, "draining", None).unwrap();

        let result = write_upgrade_journal_with_sync(
            &lock,
            dir.path(),
            &mut journal,
            "drained",
            None,
            || Err(std::io::Error::other("fixture")),
        );
        assert!(result.is_err());
        assert_eq!(journal["phase"], "drained");
        assert_eq!(read_upgrade_journal(dir.path()).unwrap(), Some(journal));
    }

    #[test]
    fn failed_journal_replace_preserves_the_previous_checkpoint() {
        let dir = tempfile::tempdir().unwrap();
        let lock = PrefixLock::acquire(dir.path(), "test").unwrap();
        let release = dir.path().join("releases/new");
        let mut journal = upgrade_journal(dir.path(), "new", &release, None);
        write_upgrade_journal(&lock, dir.path(), &mut journal, "staged", None).unwrap();

        let path = dir.path().join("upgrade-journal.json");
        let previous = dir.path().join("previous-journal");
        fs::rename(&path, &previous).unwrap();
        fs::create_dir(&path).unwrap();
        let checkpoint = journal.clone();
        assert!(write_upgrade_journal(&lock, dir.path(), &mut journal, "swapped", None).is_err());
        assert_eq!(journal, checkpoint);

        fs::remove_dir(&path).unwrap();
        fs::rename(&previous, &path).unwrap();
        assert_eq!(read_upgrade_journal(dir.path()).unwrap(), Some(checkpoint));
    }

    #[test]
    fn interrupted_journal_writes_never_override_the_checkpoint() {
        let dir = tempfile::tempdir().unwrap();
        let lock = PrefixLock::acquire(dir.path(), "test").unwrap();
        let release = dir.path().join("releases/new");
        let mut journal = upgrade_journal(dir.path(), "new", &release, None);
        write_upgrade_journal(&lock, dir.path(), &mut journal, "staged", None).unwrap();

        let path = dir.path().join("upgrade-journal.json");
        let partial = dir.path().join(".upgrade-journal-partial.tmp");
        let complete = dir.path().join(".upgrade-journal-complete.tmp");
        fs::write(&partial, b"{\"phase\":").unwrap();
        let mut next = journal.clone();
        next["phase"] = json!("swapped");
        fs::write(&complete, next.to_string()).unwrap();

        assert_eq!(
            read_upgrade_journal(dir.path()).unwrap(),
            Some(journal.clone())
        );
        let serialized = journal.to_string();
        let truncated = &serialized.as_bytes()[..serialized.len() / 2];
        fs::write(&path, truncated).unwrap();
        assert!(read_upgrade_journal(dir.path()).is_err());
        assert_eq!(fs::read(&path).unwrap(), truncated);
        assert_eq!(fs::read(&partial).unwrap(), b"{\"phase\":");
        assert_eq!(fs::read_to_string(&complete).unwrap(), next.to_string());
        fs::remove_file(&path).unwrap();
        assert_eq!(read_upgrade_journal(dir.path()).unwrap(), None);
        assert!(partial.exists() && complete.exists());
    }

    #[test]
    fn recovery_refuses_replaced_journal_or_changed_release() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = canonical_install_path(dir.path()).unwrap();
        let lock = PrefixLock::acquire(&prefix, "test").unwrap();
        let release = prefix.join("releases/test");
        fs::create_dir_all(&release).unwrap();
        let mut journal = upgrade_journal(&prefix, "test", &release, None);
        write_upgrade_journal(&lock, &prefix, &mut journal, "staged", None).unwrap();
        check_recovery_state(&lock, &prefix, None, &journal).unwrap();
        swap_current_link(&prefix, &prefix.join("current"), "test", &release).unwrap();
        assert!(check_recovery_state(&lock, &prefix, None, &journal).is_err());
        let mut replacement = journal.clone();
        write_upgrade_journal(&lock, &prefix, &mut replacement, "swapped", None).unwrap();
        assert!(check_recovery_state(&lock, &prefix, Some(&release), &journal).is_err());
        assert_eq!(read_upgrade_journal(&prefix).unwrap(), Some(replacement));
    }

    #[test]
    fn recovery_checks_host_digest_before_invoking_staged_binary() {
        let dir = tempfile::tempdir().unwrap();
        let spec = hostd_spec().unwrap();
        let path = dir
            .path()
            .join("resources")
            .join(spec.resource)
            .join(&target_ids()[0])
            .join(binary_file_name(spec.name));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "changed").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let record = json!({"nativeHostSha256": "0".repeat(64)});
        let error = NativeCandidate::inspect(dir.path(), Some(&record))
            .err()
            .unwrap();
        assert!(error.contains("digest differs"), "{error}");
    }

    #[cfg(windows)]
    #[test]
    fn interrupted_junction_requires_both_verified_links_before_repair() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = canonical_install_path(dir.path()).unwrap();
        let lock = PrefixLock::acquire(&prefix, "test").unwrap();
        let old = prefix.join("releases/old");
        let new = prefix.join("releases/new");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&new).unwrap();
        let mut journal = upgrade_journal(&prefix, "new", &new, Some(&old));
        write_upgrade_journal(&lock, &prefix, &mut journal, "drained", None).unwrap();
        let next = prefix.join(".current.next-new");
        create_junction(&prefix.join(".current.previous-new"), &old).unwrap();
        create_junction(&next, &old).unwrap();
        let repair = || repair_interrupted_junction(&lock, &prefix, "new", &old, &new, &journal);
        assert!(repair().is_err());
        assert!(current_release(&prefix).unwrap().is_none());
        fs::remove_dir(&next).unwrap();
        create_junction(&next, &new).unwrap();
        repair().unwrap();
        assert_eq!(current_release(&prefix).unwrap(), Some(old));
        assert!(new.is_dir());
        assert!(!next.exists());
    }

    #[test]
    fn install_lock_recovers_after_holder_exit() {
        let dir = tempfile::tempdir().unwrap();
        let first = PrefixLock::acquire(dir.path(), "first").unwrap();
        let mut record: Value = serde_json::from_str(&first.record).unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        record["pid"] = json!(child.id());
        assert!(child.wait().unwrap().success());
        fs::write(&first.path, record.to_string()).unwrap();
        drop(first);
        let next = PrefixLock::acquire(dir.path(), "second").expect("recover stale record");
        next.check().unwrap();
    }

    #[test]
    fn install_lock_excludes_competitors_and_preserves_a_replacement() {
        let dir = tempfile::tempdir().expect("prefix");
        let root = dir.path();
        let path = root.join("upgrade.lock");
        let first = PrefixLock::acquire(root, "first").expect("lock");
        let record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(record["pid"], std::process::id());
        assert_eq!(record["formatVersion"], 1);
        assert!(PrefixLock::acquire(root, "second").is_err());
        first.check().expect("still held");
        fs::remove_file(&path).unwrap();
        let replacement = PrefixLock::acquire(root, "third").unwrap();
        assert!(first.check().is_err());
        drop(first);
        replacement.check().expect("replacement preserved");
        drop(replacement);
        assert!(!path.exists());
        fs::write(&path, "unreadable").unwrap();
        assert!(PrefixLock::acquire(root, "uninstall").is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "unreadable");
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn running_image_must_match_the_selected_release() {
        let exe = std::env::current_exe().expect("current exe");
        let pid = std::process::id();
        assert!(owner_executable_matches(pid, &exe));
        assert!(!owner_executable_matches(
            pid,
            exe.parent().expect("directory")
        ));
        assert!(!owner_executable_matches(0, &exe));
    }

    #[cfg(windows)]
    #[test]
    fn junction_switch_preserves_releases_and_literal_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        let prefix = dir.path().join("A&B %TEMP% !literal!");
        let current = prefix.join("current");
        let first = prefix.join("releases/first");
        let second = prefix.join("releases/second");
        fs::create_dir_all(&first).expect("first");
        fs::create_dir_all(&second).expect("second");
        fs::write(first.join("existing"), "keep").expect("fixture");
        swap_current_link(&prefix, &current, "first", &first).expect("first link");
        assert_eq!(fs::read(current.join("existing")).expect("linked"), b"keep");
        assert!(swap_current_link(&prefix, &current, "second", &second).is_ok());
        assert_eq!(
            fs::canonicalize(&current).expect("current"),
            fs::canonicalize(&second).expect("second")
        );
        assert_eq!(
            fs::read(first.join("existing")).expect("unchanged"),
            b"keep"
        );
        fs::create_dir(prefix.join(".current.next-blocked")).expect("conflict");
        assert!(swap_current_link(&prefix, &current, "blocked", &first).is_err());
        assert_eq!(
            fs::canonicalize(current).expect("unchanged"),
            fs::canonicalize(second).expect("unchanged")
        );
    }

    #[cfg(unix)]
    #[test]
    fn staged_launcher_must_be_executable_and_inside_release() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().expect("tempdir");
        let release = dir.path().join("release");
        fs::create_dir_all(release.join("bin")).expect("bin");
        let launcher = release.join("bin/poracode");
        assert!(qualify_staged_launcher(&release).is_err());
        fs::write(&launcher, "fixture").expect("launcher");
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o644)).expect("mode");
        assert!(qualify_staged_launcher(&release).is_err());
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).expect("mode");
        assert!(qualify_staged_launcher(&release).is_ok());
        fs::remove_file(&launcher).expect("remove launcher");
        let external = dir.path().join("external");
        fs::write(&external, "fixture").expect("external");
        symlink(external, launcher).expect("link");
        assert!(qualify_staged_launcher(&release).is_err());
    }

    #[test]
    fn validate_tar_listing_accepts_clean_entries_and_rejects_traversal_and_links() {
        assert!(
            validate_tar_listing(
                "./\nbin/\nbin/poracode\npackage.json\n",
                "drwxr-xr-x 0/0 0 ./\n-rwxr-xr-x 0/0 12 bin/poracode\n-rw-r--r-- 0/0 30 package.json\n",
            )
            .is_ok()
        );
        for bad_name in [
            "/etc/passwd\n",
            "foo/../../etc/passwd\n",
            "../outside\n",
            "foo\\bar\n",
            "C:\\Windows\\system32\n",
        ] {
            let err = validate_tar_listing(bad_name, "-rw-r--r-- 0/0 10 file\n")
                .expect_err("must reject unsafe path");
            assert!(err.contains("unsafe path"), "{err}");
        }
        for bad_verbose in [
            "lrwxrwxrwx 0/0 0 link -> /etc/passwd\n",
            "hrwxr-xr-x 0/0 0 hard link to target\n",
        ] {
            let err = validate_tar_listing("link\n", bad_verbose).expect_err("must reject link");
            assert!(err.contains("link or special"), "{err}");
        }
    }

    #[test]
    fn apply_up_settings_writes_settings_json_atomically() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("profile.host-v1");
        let outcome = apply_up_settings(
            &root,
            &UpOptions {
                root: Some(root.clone()),
                bind_mode: Some("loopback".to_owned()),
                host: None,
                port: Some(49200),
                relay_host: None,
                no_service: true,
                no_pair: false,
            },
        )
        .expect("apply up settings");
        assert_eq!(outcome.effective_bind_mode, "loopback");
        assert_eq!(
            outcome.saved_flags,
            vec!["--bind-mode", "loopback", "--port", "49200"]
        );
        let raw = fs::read_to_string(root.join("settings.json")).expect("read settings.json");
        let parsed: Value = serde_json::from_str(&raw).expect("parse settings.json");
        assert_eq!(parsed["$poracodeSettingsVersion"], 3);
        assert_eq!(parsed["remoteAccess"]["bindMode"], "loopback");
        assert_eq!(parsed["remoteAccess"]["port"], 49200);
    }

    #[test]
    fn resolve_tar_program_returns_non_empty_executable() {
        let program = resolve_tar_program();
        assert!(!program.is_empty());
        if !cfg!(windows) {
            assert_eq!(program, "tar");
        }
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_and_unc_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\D:\a\b")),
            PathBuf::from(r"D:\a\b")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\srv\share\dir")),
            PathBuf::from(r"\\srv\share\dir")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from("/tmp/poracode")),
            PathBuf::from("/tmp/poracode")
        );
    }

    #[test]
    fn read_settings_object_accepts_v6_and_rejects_v7() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.json");
        fs::write(
            &path,
            serde_json::to_string(&json!({ "$poracodeSettingsVersion": 6 })).expect("json"),
        )
        .expect("write v6");
        let loaded = read_settings_object(&path).expect("v6 settings must load");
        assert_eq!(loaded["$poracodeSettingsVersion"], 6);

        fs::write(
            &path,
            serde_json::to_string(&json!({ "$poracodeSettingsVersion": 7 })).expect("json"),
        )
        .expect("write v7");
        let err = read_settings_object(&path).expect_err("v7 settings must fail");
        assert!(err.contains("unsupported settings version"), "{err}");
    }

    #[cfg(windows)]
    #[test]
    fn remove_retired_junctions_clears_dangling_current_junction_without_touching_releases() {
        let dir = tempfile::tempdir().expect("tempdir");
        let prefix = dir.path().join("prefix");
        let release = prefix.join("releases").join("1.0.0");
        fs::create_dir_all(&release).expect("release dir");
        fs::write(release.join("marker"), "ok").expect("marker");
        let current = prefix.join("current");
        create_junction(&current, &release).expect("create current junction");

        // Renaming the prefix leaves `retired/current` dangling at the old path.
        let retired = dir.path().join(".poracode-uninstall-test");
        fs::rename(&prefix, &retired).expect("retire prefix");
        assert!(fs::symlink_metadata(retired.join("current")).is_ok());

        remove_retired_junctions(&retired);
        assert!(fs::symlink_metadata(retired.join("current")).is_err());
        assert_eq!(
            fs::read_to_string(retired.join("releases").join("1.0.0").join("marker"))
                .expect("marker kept"),
            "ok"
        );
    }
}
