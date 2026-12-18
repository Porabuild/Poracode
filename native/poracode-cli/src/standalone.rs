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
    binary_file_name, executable_directory, release_root, release_version, resolve_helper,
    resources_roots, target_ids,
};
use crate::status::{OwnerState, default_host_root, inspect};

const SETTINGS_FILE: &str = "settings.json";
const SETTINGS_VERSION_KEY: &str = "$poracodeSettingsVersion";
const SETTINGS_DOCUMENT_BASE_VERSION: u64 = 3;
const MAX_SETTINGS_BYTES: u64 = 16 * 1024 * 1024;
const MAX_WRAPPER_SCAN_BYTES: u64 = 64 * 1024;
const INSTALLER_SHIM_MARKER: &str = "rem poracode-installer-shim v1";
const OWNER_STOP_POLL_MS: u64 = 50;
const OWNER_STOP_TIMEOUT_SECS: u64 = 10;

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
    let mut command = Command::new(&hostd);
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

/// Request graceful shutdown of the live `HostControlServer`.
pub fn run_stop(options: &StopOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let hostd = match resolve_hostd() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            return 1;
        }
    };
    let output = match Command::new(&hostd)
        .args(["--host-stop", "--root"])
        .arg(&root)
        .output()
    {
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
pub fn run_up(options: &UpOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    match apply_up_settings(&root, options) {
        Ok(outcome) => {
            if !outcome.saved_flags.is_empty() {
                println!(
                    "Saved remote access settings: {}",
                    outcome.saved_flags.join(" ")
                );
            }
            println!("{}", describe_reachability(&outcome.effective_bind_mode));
            if options.no_service {
                println!("No background service was changed (--no-service).");
                println!("Saved settings apply the next time the server starts.");
            }
            0
        }
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            1
        }
    }
}

struct UpOutcome {
    saved_flags: Vec<String>,
    effective_bind_mode: String,
}

fn apply_up_settings(root: &Path, options: &UpOptions) -> Result<UpOutcome, String> {
    let settings_path = root.join(SETTINGS_FILE);
    let mut doc = read_settings_object(&settings_path)?;

    let existing_bind_mode = doc
        .get("remoteAccess")
        .and_then(Value::as_object)
        .and_then(|ra| ra.get("bindMode"))
        .and_then(Value::as_str)
        .map(str::to_owned);

    if options.bind_mode.is_none()
        && options.host.is_none()
        && options.port.is_none()
        && options.relay_host.is_none()
        && existing_bind_mode.is_none()
    {
        return Err(
            "choose how other devices reach this machine: --local-only, --tailnet, --lan, or --bind-mode <mode>"
                .to_owned(),
        );
    }

    if !doc.contains_key(SETTINGS_VERSION_KEY) {
        doc.insert(
            SETTINGS_VERSION_KEY.to_owned(),
            json!(SETTINGS_DOCUMENT_BASE_VERSION),
        );
    }

    let mut remote_access = doc
        .get("remoteAccess")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut saved_flags = Vec::new();
    let effective_bind_mode = if let Some(mode) = &options.bind_mode {
        remote_access.insert("bindMode".to_owned(), json!(mode));
        saved_flags.push("--bind-mode".to_owned());
        saved_flags.push(mode.clone());
        mode.clone()
    } else {
        existing_bind_mode.unwrap_or_else(|| "loopback".to_owned())
    };

    if let Some(host) = &options.host {
        remote_access.insert("host".to_owned(), json!(host));
        saved_flags.push("--host".to_owned());
        saved_flags.push(host.clone());
    }
    if let Some(port) = options.port {
        remote_access.insert("port".to_owned(), json!(port));
        saved_flags.push("--port".to_owned());
        saved_flags.push(port.to_string());
    }
    if let Some(relay) = &options.relay_host {
        remote_access.insert("relayUrl".to_owned(), json!(relay));
        saved_flags.push("--relay-url".to_owned());
        saved_flags.push(relay.clone());
    }

    doc.insert("remoteAccess".to_owned(), Value::Object(remote_access));

    ensure_private_dir(root)?;
    let mut encoded = serde_json::to_string_pretty(&Value::Object(doc))
        .map_err(|error| format!("could not serialize settings: {error}"))?;
    encoded.push('\n');
    write_private_atomic(&settings_path, encoded.as_bytes())?;

    Ok(UpOutcome {
        saved_flags,
        effective_bind_mode,
    })
}

fn describe_reachability(bind_mode: &str) -> &'static str {
    match bind_mode {
        "tailnet" => "Other devices reach this machine through Tailscale.",
        "lan" => "Devices on your local network can reach this machine.",
        _ => "Only this machine can connect.",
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
                && !matches!(version.as_u64(), Some(1..=5))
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

fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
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

/// Report standalone release version currency.
pub fn run_update(options: &UpdateOptions) -> i32 {
    let current = release_version();
    let requested = options
        .version
        .as_deref()
        .map(|v| v.strip_prefix('v').unwrap_or(v).trim());

    match (current.as_deref(), requested) {
        (Some(cur), None) => {
            if options.json {
                println!(
                    "{}",
                    json!({
                        "ok": true,
                        "outcome": "current",
                        "version": cur,
                        "previous": cur,
                    })
                );
            } else {
                println!("Poracode {cur} is already up to date.");
            }
            0
        }
        (Some(cur), Some(target)) if cur == target => {
            if options.json {
                println!(
                    "{}",
                    json!({
                        "ok": true,
                        "outcome": "current",
                        "version": cur,
                        "previous": cur,
                    })
                );
            } else {
                println!("Poracode {cur} is already up to date.");
            }
            0
        }
        (cur, Some(target)) => {
            let detail = format!(
                "Cannot update to {target} offline; stage a release tarball with `poracode upgrade --from <tarball> --prefix <prefix>`."
            );
            if options.json {
                println!(
                    "{}",
                    json!({
                        "ok": false,
                        "outcome": "failed",
                        "version": target,
                        "previous": cur,
                        "detail": detail,
                    })
                );
            } else {
                eprintln!("poracode-cli: {detail}");
            }
            1
        }
        (None, None) => {
            let detail = "Cannot determine the installed Poracode release version.".to_owned();
            if options.json {
                println!(
                    "{}",
                    json!({
                        "ok": false,
                        "outcome": "failed",
                        "detail": detail,
                    })
                );
            } else {
                eprintln!("poracode-cli: {detail}");
            }
            1
        }
    }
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

fn canonical_for_prefix_compare(path: &Path) -> PathBuf {
    strip_windows_verbatim_prefix(fs::canonicalize(path).unwrap_or_else(|_| abs_path(path)))
}

fn entry_targets_prefix(
    entry_path: &Path,
    bin_dir: &Path,
    prefix: &Path,
    canonical_prefix: &Path,
) -> bool {
    let Ok(meta) = fs::symlink_metadata(entry_path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        if let Ok(resolved) = fs::read_link(entry_path) {
            let joined = if resolved.is_absolute() {
                resolved
            } else {
                bin_dir.join(resolved)
            };
            if joined.starts_with(prefix) || joined.starts_with(canonical_prefix) {
                return true;
            }
            if let Some(written_prefix) = extract_prefix_before_current_bin(&joined) {
                let canonical_written = canonical_for_prefix_compare(&written_prefix);
                if canonical_written == *canonical_prefix {
                    return true;
                }
            }
        }
        if let Ok(canonical_target) = fs::canonicalize(entry_path)
            && canonical_target.starts_with(canonical_prefix)
        {
            return true;
        }
        return false;
    }
    if meta.is_file() {
        let Some(name) = entry_path.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        if !name.starts_with("poracode") {
            return false;
        }
        if meta.len() > MAX_WRAPPER_SCAN_BYTES {
            return false;
        }
        let Ok(text) = fs::read_to_string(entry_path) else {
            return false;
        };
        if cfg!(windows) && !text.contains(INSTALLER_SHIM_MARKER) {
            return false;
        }
        let prefix_text = prefix.to_string_lossy();
        let canonical_text = canonical_prefix.to_string_lossy();
        if text.contains(prefix_text.as_ref()) || text.contains(canonical_text.as_ref()) {
            return true;
        }
        if let Some(shim_launcher) = extract_windows_shim_launcher(&text) {
            let resolved = if Path::new(&shim_launcher).is_absolute() {
                PathBuf::from(&shim_launcher)
            } else if let Some(rel) = shim_launcher
                .strip_prefix("%~dp0\\")
                .or_else(|| shim_launcher.strip_prefix("%~dp0/"))
                .or_else(|| shim_launcher.strip_prefix("%~dp0"))
            {
                bin_dir.join(rel)
            } else {
                bin_dir.join(&shim_launcher)
            };
            if let Some(written_prefix) = extract_prefix_before_current_bin(&resolved)
                && canonical_for_prefix_compare(&written_prefix) == *canonical_prefix
            {
                return true;
            }
        }
    }
    false
}

fn extract_prefix_before_current_bin(target: &Path) -> Option<PathBuf> {
    let normalized = target.to_string_lossy().replace('\\', "/");
    for suffix in [
        "/current/bin/poracode",
        "/current/bin/poracode.cmd",
        "/current/bin/poracode.exe",
    ] {
        if let Some(prefix) = normalized.strip_suffix(suffix)
            && !prefix.is_empty()
        {
            return Some(PathBuf::from(prefix));
        }
    }
    None
}

fn extract_windows_shim_launcher(text: &str) -> Option<String> {
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix('"')
            && let Some((target, _)) = rest.split_once('"')
            && trimmed.ends_with("%*")
        {
            return Some(target.to_owned());
        }
    }
    None
}

fn uninstall_prefix(options: &UninstallOptions) -> Result<Value, String> {
    let prefix = resolve_install_prefix(options.prefix.as_deref())?;
    if prefix.parent().is_none() {
        return Err("Refusing to remove filesystem root.".to_owned());
    }
    let canonical_prefix = canonical_for_prefix_compare(&prefix);
    let host_root = canonical_for_prefix_compare(&default_host_root());
    if canonical_prefix == host_root {
        return Err("Refusing to remove the profile data root.".to_owned());
    }
    if let Some(base_dir) = non_empty_env("PORACODE_BASE_DIR")
        && canonical_prefix == canonical_for_prefix_compare(Path::new(&base_dir))
    {
        return Err("Refusing to remove PORACODE_BASE_DIR profile data.".to_owned());
    }

    let bin_dir = default_bin_directory(options.bin_dir.as_deref());
    let mut removed_commands = Vec::new();
    if bin_dir.is_dir() {
        let entries = fs::read_dir(&bin_dir)
            .map_err(|error| format!("could not scan {}: {error}", bin_dir.display()))?;
        for entry in entries.flatten() {
            let entry_path = entry.path();
            if entry_targets_prefix(&entry_path, &bin_dir, &prefix, &canonical_prefix) {
                fs::remove_file(&entry_path).map_err(|error| {
                    format!("could not remove {}: {error}", entry_path.display())
                })?;
                removed_commands.push(entry_path.display().to_string());
            }
        }
    }
    removed_commands.sort();

    let prefix_removal = remove_prefix_tree(&canonical_prefix)?;
    Ok(json!({
        "ok": true,
        "prefix": canonical_prefix.display().to_string(),
        "removedCommands": removed_commands,
        "prefixRemoval": prefix_removal,
    }))
}

#[cfg(not(windows))]
fn remove_prefix_tree(prefix: &Path) -> Result<&'static str, String> {
    if prefix.exists() || fs::symlink_metadata(prefix).is_ok() {
        fs::remove_dir_all(prefix)
            .map_err(|error| format!("could not remove {}: {error}", prefix.display()))?;
    }
    Ok("removed")
}

#[cfg(windows)]
fn remove_prefix_tree(prefix: &Path) -> Result<&'static str, String> {
    if !prefix.exists() && fs::symlink_metadata(prefix).is_err() {
        return Ok("removed");
    }
    if fs::remove_dir_all(prefix).is_ok() {
        return Ok("removed");
    }
    let prefix_str = prefix.to_string_lossy();
    if prefix_str
        .chars()
        .any(|ch| matches!(ch, '"' | '%' | '^' | '&' | '|' | '<' | '>'))
    {
        return Err(format!(
            "Refusing to schedule removal of an unusual path: {prefix_str}"
        ));
    }
    let loop_cmd = format!(
        "for /l %n in (1,1,30) do (rmdir /s /q \"{prefix_str}\" 2>nul & if not exist \"{prefix_str}\" exit /b 0 & ping -n 2 127.0.0.1 >nul)"
    );
    use std::os::windows::process::CommandExt;
    let _stdio_guard = windows_stdio::StdioInheritGuard::disable_inheritance();
    let mut cmd = Command::new("cmd.exe");
    cmd.raw_arg("/d")
        .raw_arg("/s")
        .raw_arg("/c")
        .raw_arg(format!("\"{loop_cmd}\""))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000 | 0x0000_0008);
    cmd.spawn()
        .map_err(|error| format!("could not schedule removal of {prefix_str}: {error}"))?;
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

fn perform_upgrade(options: &UpgradeOptions) -> Result<Value, String> {
    let tarball = abs_path(&options.from);
    let tarball_meta = fs::metadata(&tarball)
        .map_err(|error| format!("cannot read tarball {}: {error}", tarball.display()))?;
    if !tarball_meta.is_file() {
        return Err(format!(
            "tarball {} is not a regular file",
            tarball.display()
        ));
    }

    let prefix = resolve_install_prefix(options.prefix.as_deref())?;
    let releases_dir = prefix.join("releases");
    fs::create_dir_all(&releases_dir)
        .map_err(|error| format!("could not create {}: {error}", releases_dir.display()))?;
    let canonical_prefix = canonical_for_prefix_compare(&prefix);

    let is_zip = tarball
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"));
    let list_flag = if is_zip { "-tf" } else { "-tzf" };
    let verbose_flag = if is_zip { "-tvf" } else { "-tvzf" };
    let extract_flag = if is_zip { "-xf" } else { "-xzf" };
    let tar = resolve_tar_program();

    let list_out = Command::new(&tar)
        .arg(list_flag)
        .arg(&tarball)
        .output()
        .map_err(|error| format!("failed to inspect tarball with tar: {error}"))?;
    if !list_out.status.success() {
        return Err(format!(
            "tar {list_flag} failed: {}",
            String::from_utf8_lossy(&list_out.stderr).trim()
        ));
    }
    let verbose_out = Command::new(&tar)
        .arg(verbose_flag)
        .arg(&tarball)
        .output()
        .map_err(|error| format!("failed to inspect tarball permissions with tar: {error}"))?;
    if !verbose_out.status.success() {
        return Err(format!(
            "tar {verbose_flag} failed: {}",
            String::from_utf8_lossy(&verbose_out.stderr).trim()
        ));
    }

    let names = String::from_utf8_lossy(&list_out.stdout);
    let verbose = String::from_utf8_lossy(&verbose_out.stdout);
    validate_tar_listing(&names, &verbose)?;

    stop_live_owner_if_running();

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let release_id = format!("upgrade-{ts}-{}", std::process::id());
    let release_dir = canonical_prefix.join("releases").join(&release_id);
    fs::create_dir_all(&release_dir)
        .map_err(|error| format!("could not create {}: {error}", release_dir.display()))?;

    let extract_out = Command::new(&tar)
        .arg(extract_flag)
        .arg(&tarball)
        .arg("-C")
        .arg(&release_dir)
        .output();
    match extract_out {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            let _ = fs::remove_dir_all(&release_dir);
            return Err(format!(
                "tar {extract_flag} failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Err(error) => {
            let _ = fs::remove_dir_all(&release_dir);
            return Err(format!("failed to extract tarball with tar: {error}"));
        }
    }

    let current_link = canonical_prefix.join("current");
    swap_current_link(&canonical_prefix, &current_link, &release_id, &release_dir)?;

    if let Some(pid) = spawn_upgraded_daemon(&release_dir)? {
        let pid_path = canonical_prefix.join("poracode-server.pid");
        fs::write(&pid_path, format!("{pid}\n"))
            .map_err(|error| format!("could not write {}: {error}", pid_path.display()))?;
        wait_for_upgraded_daemon_listen();
    }

    Ok(json!({
        "ok": true,
        "rolledBack": false,
        "prefix": canonical_prefix.display().to_string(),
        "current": current_link.display().to_string(),
        "releaseId": release_id,
        "releaseDir": release_dir.display().to_string(),
    }))
}

fn stop_live_owner_if_running() {
    let host_root = default_host_root();
    if inspect(&host_root).owner != OwnerState::Live {
        return;
    }
    let Ok(hostd) = resolve_hostd() else {
        return;
    };
    let _ = Command::new(&hostd)
        .args(["--host-stop", "--root"])
        .arg(&host_root)
        .output();
    let deadline = Instant::now() + Duration::from_secs(OWNER_STOP_TIMEOUT_SECS);
    while Instant::now() < deadline {
        if inspect(&host_root).owner != OwnerState::Live {
            break;
        }
        std::thread::sleep(Duration::from_millis(OWNER_STOP_POLL_MS));
    }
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
    let _ = fs::remove_file(&tmp_link);
    std::os::unix::fs::symlink(&relative_target, &tmp_link)
        .map_err(|error| format!("could not create current symlink: {error}"))?;
    if fs::rename(&tmp_link, current_link).is_err() {
        let _ = fs::remove_file(&tmp_link);
        if fs::symlink_metadata(current_link).is_ok() {
            fs::remove_file(current_link).map_err(|error| {
                format!("could not replace {}: {error}", current_link.display())
            })?;
        }
        std::os::unix::fs::symlink(&relative_target, current_link)
            .map_err(|error| format!("could not create {}: {error}", current_link.display()))?;
    }
    Ok(())
}

#[cfg(windows)]
fn swap_current_link(
    _prefix: &Path,
    current_link: &Path,
    _release_id: &str,
    release_dir: &Path,
) -> Result<(), String> {
    if fs::symlink_metadata(current_link).is_ok() {
        let _ = fs::remove_dir(current_link).or_else(|_| fs::remove_file(current_link));
    }
    let output = Command::new("cmd.exe")
        .args([
            "/d",
            "/c",
            "mklink",
            "/J",
            &current_link.to_string_lossy(),
            &release_dir.to_string_lossy(),
        ])
        .output()
        .map_err(|error| format!("could not create current junction: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "mklink /J failed with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

fn spawn_upgraded_daemon(release_dir: &Path) -> Result<Option<u32>, String> {
    let cli_candidates = [
        release_dir.join("bin").join(binary_file_name("poracode")),
        release_dir.join("bin").join("poracode.cmd"),
    ];
    for launcher in cli_candidates {
        if launcher.is_file() {
            let child = spawn_detached(&launcher, &[OsString::from("serve")], release_dir)?;
            return Ok(Some(child.id()));
        }
    }
    let release_resources = release_dir.join("resources");
    let hostd_bin = if let Some(spec) = hostd_spec() {
        let mut candidate = None;
        for target in target_ids() {
            let path = release_resources
                .join(spec.resource)
                .join(target)
                .join(binary_file_name(spec.name));
            if path.is_file() {
                candidate = Some(path);
                break;
            }
        }
        candidate.or_else(|| resolve_helper(spec, &[release_resources]))
    } else {
        None
    };
    if let Some(hostd) = hostd_bin {
        let root = default_host_root();
        let mut args: Vec<OsString> = vec![
            "--serve".into(),
            "--root".into(),
            root.into_os_string(),
            "--host-control".into(),
            "--server-banner".into(),
        ];
        if let Some(host) = non_empty_env("PORACODE_REMOTE_ACCESS_HOST") {
            args.push("--host".into());
            args.push(host.into());
        }
        if let Some(port) = non_empty_env("PORACODE_REMOTE_ACCESS_PORT")
            && port.parse::<u16>().is_ok()
        {
            args.push("--port".into());
            args.push(port.into());
        }
        let renderer = release_dir.join("renderer");
        if renderer.join("index.html").is_file() {
            args.push("--web-root".into());
            args.push(renderer.into_os_string());
        }
        if let Some(ver) = release_version() {
            args.push("--build-version".into());
            args.push(ver.into());
        }
        let roots = resources_roots(Some(release_dir));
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
        let child = spawn_detached(&hostd, &args, release_dir)?;
        return Ok(Some(child.id()));
    }
    Ok(None)
}

fn wait_for_upgraded_daemon_listen() {
    use std::net::{TcpStream, ToSocketAddrs};

    let Some(port) = non_empty_env("PORACODE_REMOTE_ACCESS_PORT")
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|&p| p > 0)
    else {
        return;
    };
    let host = non_empty_env("PORACODE_REMOTE_ACCESS_HOST")
        .filter(|h| h != "0.0.0.0" && h != "::")
        .unwrap_or_else(|| "127.0.0.1".to_owned());
    let Ok(mut addrs) = (host.as_str(), port).to_socket_addrs() else {
        return;
    };
    let Some(addr) = addrs.next() else {
        return;
    };
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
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

    use super::*;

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
}
