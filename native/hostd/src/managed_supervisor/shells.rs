//! Windows shell catalog discovery owned by the native host.
//!
//! This mirrors the launchable filesystem layouts supported by the desktop
//! Settings catalog. Discovery is best effort: an unreadable optional install
//! directory never prevents the built-in Windows shells from being returned.

#[cfg(windows)]
const APPX_QUERY: &str = "Get-AppxPackage -Name Microsoft.PowerShell* -ErrorAction SilentlyContinue | Sort-Object { if ($_.Name -eq 'Microsoft.PowerShell') { 0 } else { 1 } } | ForEach-Object { $_.InstallLocation }";
#[cfg(windows)]
const APPX_QUERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
#[cfg(windows)]
const APPX_OUTPUT_LIMIT: u64 = 1024 * 1024;
#[cfg(any(windows, test))]
const APPX_LOCATION_LIMIT: usize = 256;
#[cfg(any(windows, test))]
const APPX_PATH_LIMIT: usize = 4096;

#[cfg(windows)]
pub(crate) fn list_available() -> serde_json::Value {
    use std::{collections::HashSet, env, path::PathBuf};

    fn add(
        path: PathBuf,
        kind: &str,
        seen: &mut HashSet<String>,
        out: &mut Vec<serde_json::Value>,
    ) {
        if !path.is_file() {
            return;
        }
        let display = path.to_string_lossy().into_owned();
        if !seen.insert(display.to_lowercase()) {
            return;
        }
        let version = infer_version(&display);
        let mut item = serde_json::json!({"path": display, "kind": kind});
        if kind == "pwsh"
            && let Some(version) = version
        {
            item["version"] = serde_json::Value::String(version);
        }
        out.push(item);
    }

    fn pwsh_version_dirs(root: &std::path::Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(root) else {
            return;
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name == "current" {
                continue;
            }
            out.push(entry.path().join("pwsh.exe"));
        }
    }

    fn package_pwsh(root: &std::path::Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(root) else {
            return;
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.to_lowercase().starts_with("microsoft.powershell") {
                continue;
            }
            let direct = entry.path().join("pwsh.exe");
            if direct.is_file() {
                out.push(direct);
                continue;
            }
            pwsh_version_dirs(&entry.path(), out);
        }
    }

    let mut candidates = Vec::new();
    let mut msix_from_fs = Vec::new();
    let mut app_execution_alias = None;
    for dir in env::var_os("PATH")
        .into_iter()
        .flat_map(|p| env::split_paths(&p).collect::<Vec<_>>())
    {
        for name in ["pwsh.exe", "pwsh"] {
            let candidate = dir.join(name);
            if is_app_execution_alias(&candidate) {
                if app_execution_alias.is_none() && candidate.is_file() {
                    app_execution_alias = Some(candidate);
                }
            } else {
                candidates.push(candidate);
            }
        }
    }

    let mut program_files = Vec::new();
    for key in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(value) = env::var_os(key) {
            let path = PathBuf::from(value);
            if !program_files.iter().any(|p: &PathBuf| p == &path) {
                program_files.push(path);
            }
        }
    }
    for root in &program_files {
        let psroot = root.join("PowerShell");
        pwsh_version_dirs(&psroot, &mut candidates);
        candidates.push(psroot.join("7").join("pwsh.exe"));
        candidates.push(psroot.join("7-preview").join("pwsh.exe"));
        package_pwsh(&root.join("WindowsApps"), &mut msix_from_fs);
    }
    if let Some(home) = env::var_os("USERPROFILE") {
        candidates.push(PathBuf::from(home).join("scoop/apps/pwsh/current/pwsh.exe"));
    }
    let chocolatey = env::var_os("ChocolateyInstall")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData\chocolatey"));
    candidates.push(chocolatey.join("bin/pwsh.exe"));
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        candidates.push(local.join("Microsoft/WinGet/Links/pwsh.exe"));
        candidates.push(local.join("Microsoft/powershell/pwsh.exe"));
        package_pwsh(&local.join("Microsoft/WinGet/Packages"), &mut msix_from_fs);
        pwsh_version_dirs(&local.join("scoop/apps/pwsh"), &mut candidates);
    }
    candidates.extend(msix_from_fs);
    let alias = app_execution_alias.is_some();
    let found = candidates.iter().any(|path| path.is_file());
    if !found {
        candidates.extend(packaged_pwsh(alias));
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for path in candidates {
        // WindowsApps execution aliases are only used as a last-resort fallback.
        if is_app_execution_alias(&path) {
            continue;
        }
        add(path, "pwsh", &mut seen, &mut out);
    }

    let system = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let powershell = system.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let cmd = system.join(r"System32\cmd.exe");
    let powershell = resolve_on_path("powershell.exe")
        .or_else(|| resolve_on_path("powershell"))
        .unwrap_or(powershell);
    let cmd = resolve_on_path("cmd.exe")
        .or_else(|| resolve_on_path("cmd"))
        .unwrap_or(cmd);
    add(powershell, "powershell", &mut seen, &mut out);
    add(cmd, "cmd", &mut seen, &mut out);
    if !out.iter().any(|item| item["kind"] == "pwsh")
        && let Some(alias) = app_execution_alias
    {
        add(alias, "pwsh", &mut seen, &mut out);
    }
    serde_json::Value::Array(out)
}

#[cfg(windows)]
fn is_app_execution_alias(path: &std::path::Path) -> bool {
    let lower = path.to_string_lossy().replace('/', "\\").to_lowercase();
    lower
        .split_once("\\windowsapps\\")
        .is_some_and(|(_, tail)| !tail.contains('\\'))
}

/// The query starts Windows PowerShell, so one answer serves until what it
/// found is gone, or a Store alias appears where it found nothing.
#[cfg(windows)]
fn packaged_pwsh(alias: bool) -> Vec<std::path::PathBuf> {
    static FOUND: std::sync::Mutex<Option<Vec<std::path::PathBuf>>> = std::sync::Mutex::new(None);
    let mut found = FOUND
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let stale = found.as_ref().is_none_or(|paths| {
        (alias && paths.is_empty()) || paths.iter().any(|path| !path.is_file())
    });
    if stale {
        *found = Some(query_appx_install_locations());
    }
    found.clone().unwrap_or_default()
}

/// Query AppX only when no PowerShell 7 was found otherwise.
/// The child has no inherited console, no stdin, a 5 second deadline, and
/// stdout is capped at 1 MiB. This preserves the old fallback without letting
/// a hung PowerShell process or unexpected output stall supervisor dispatch.
#[cfg(windows)]
fn query_appx_install_locations() -> Vec<std::path::PathBuf> {
    use std::{
        io::Read,
        path::PathBuf,
        process::{Command, Stdio},
        thread,
        time::Instant,
    };

    let system_root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("windir"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let powershell = system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let mut command = Command::new(powershell);
    command
        .args(["-NoProfile", "-NonInteractive", "-Command", APPX_QUERY])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let Ok(mut child) = command.spawn() else {
        return Vec::new();
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Vec::new();
    };
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take(APPX_OUTPUT_LIMIT + 1).read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + APPX_QUERY_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(std::time::Duration::from_millis(20));
            }
            Ok(None) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let Ok(bytes) = reader.join() else {
        return Vec::new();
    };
    if !status.is_some_and(|status| status.success()) || bytes.len() as u64 > APPX_OUTPUT_LIMIT {
        return Vec::new();
    }
    parse_appx_install_locations(&String::from_utf8_lossy(&bytes))
        .into_iter()
        .map(|location| PathBuf::from(location).join("pwsh.exe"))
        .filter(|path| path.is_file())
        .collect()
}

#[cfg(any(windows, test))]
fn parse_appx_install_locations(stdout: &str) -> Vec<String> {
    let mut locations = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in stdout.lines().take(APPX_LOCATION_LIMIT) {
        let path = line.trim();
        let bytes = path.as_bytes();
        if path.len() < 3
            || path.len() > APPX_PATH_LIMIT
            || !bytes[0].is_ascii_alphabetic()
            || bytes[1] != b':'
            || !matches!(bytes[2], b'\\' | b'/')
            || path.chars().any(char::is_control)
            || !seen.insert(path.to_lowercase())
        {
            continue;
        }
        locations.push(path.to_owned());
    }
    locations
}

#[cfg(windows)]
fn resolve_on_path(name: &str) -> Option<std::path::PathBuf> {
    use std::env;
    env::var_os("PATH")
        .into_iter()
        .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

#[cfg(any(windows, test))]
fn infer_version(path: &str) -> Option<String> {
    let normalized = path.replace('/', "\\");
    let lower = normalized.to_ascii_lowercase();
    for component in lower.split('\\') {
        let Some((package, rest)) = component.split_once('_') else {
            continue;
        };
        if !matches!(
            package,
            "microsoft.powershell" | "microsoft.powershellpreview"
        ) {
            continue;
        }
        let version = rest.split('_').next()?;
        let parts = version.split('.').count();
        if !(2..=4).contains(&parts)
            || !version
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        {
            continue;
        }
        let version = if parts == 4 {
            version.strip_suffix(".0").unwrap_or(version)
        } else {
            version
        };
        return Some(if package == "microsoft.powershellpreview" {
            format!("{version}-preview")
        } else {
            version.to_owned()
        });
    }
    let lower = lower.strip_suffix("\\pwsh.exe")?;
    let version = lower.rsplit(['\\']).next()?;
    if version != "current" && version != "7" && version != "7-preview" {
        let valid = version
            .split(['.', '-'])
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric()));
        if valid && version.chars().next()?.is_ascii_digit() {
            return Some(version.to_owned());
        }
    }
    None
}

#[cfg(not(windows))]
pub(crate) fn list_available() -> serde_json::Value {
    serde_json::json!([])
}

/// [`list_available`] for Settings, which also asks an install whose path names
/// no full version. Terminal launches skip this: it starts PowerShell.
pub(crate) fn list_with_versions() -> serde_json::Value {
    #[cfg(windows)]
    {
        let mut shells = list_available();
        fill_missing_versions(&mut shells, probe_pwsh_version);
        shells
    }
    #[cfg(not(windows))]
    list_available()
}

#[cfg(any(windows, test))]
fn fill_missing_versions(
    shells: &mut serde_json::Value,
    mut probe: impl FnMut(&std::path::Path) -> Option<String>,
) {
    for shell in shells.as_array_mut().into_iter().flatten() {
        if shell["kind"] != "pwsh" || shell["version"].is_string() {
            continue;
        }
        let Some(path) = shell["path"].as_str() else {
            continue;
        };
        if let Some(version) = probe(std::path::Path::new(path)) {
            shell["version"] = version.into();
        }
    }
}

/// One answer per install, until the executable changes.
#[cfg(windows)]
fn probe_pwsh_version(path: &std::path::Path) -> Option<String> {
    use std::{collections::HashMap, path::PathBuf, sync::Mutex, time::SystemTime};
    /// By executable: when it was modified, and what it answered.
    type Versions = HashMap<PathBuf, (Option<SystemTime>, String)>;
    static FOUND: Mutex<Option<Versions>> = Mutex::new(None);

    let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let mut found = FOUND
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let found = found.get_or_insert_default();
    if let Some((seen, version)) = found.get(path)
        && *seen == modified
    {
        return Some(version.clone());
    }
    let mut command = crate::native_supervisor::binary_exec::hidden_command(path);
    command.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$PSVersionTable.PSVersion.ToString()",
    ]);
    let output = crate::native_supervisor::binary_exec::run_command_with_timeout(
        command,
        std::time::Duration::from_secs(5),
    )
    .ok()
    .filter(|output| output.status.success())?;
    let version = parse_pwsh_version(&String::from_utf8_lossy(&output.stdout))?;
    found.insert(path.to_path_buf(), (modified, version.clone()));
    Some(version)
}

/// The first line that is a version, such as `7.5.1` or `7.6.0-preview.4`.
#[cfg(any(windows, test))]
fn parse_pwsh_version(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .map(str::trim)
        .find(|line| {
            let (numbers, label) = match line.split_once('-') {
                Some((numbers, label)) => (numbers, Some(label)),
                None => (*line, None),
            };
            (2..=4).contains(&numbers.split('.').count())
                && numbers
                    .split('.')
                    .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                && label.is_none_or(|label| {
                    !label.is_empty()
                        && label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
                })
        })
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::{APPX_LOCATION_LIMIT, APPX_PATH_LIMIT, parse_appx_install_locations};

    #[test]
    fn appx_locations_accept_only_absolute_drive_paths_and_dedupe() {
        let output = "C:\\Program Files\\PowerShell\r\n\\server\\share\nrelative\nD:/Apps/PowerShell\nC:\\program files\\powershell\nE:\\\0invalid\n";
        assert_eq!(
            parse_appx_install_locations(output),
            ["C:\\Program Files\\PowerShell", "D:/Apps/PowerShell"]
        );
    }

    #[test]
    fn version_inference_preserves_patch_numbers_after_unicode_directories() {
        for (path, expected) in [
            (r"C:\K\Microsoft.PowerShell_7.5.1.0_x64\pwsh.exe", "7.5.1"),
            (
                r"C:\İ\Microsoft.PowerShellPreview_7.6.0.0_x64\pwsh.exe",
                "7.6.0-preview",
            ),
            (r"C:\Microsoft.PowerShell_7.6.0_x64\pwsh.exe", "7.6.0"),
        ] {
            assert_eq!(super::infer_version(path).as_deref(), Some(expected));
        }
    }

    #[test]
    fn appx_locations_reject_oversized_paths() {
        let output = format!("C:\\{}\\pwsh", "x".repeat(APPX_PATH_LIMIT));
        assert!(parse_appx_install_locations(&output).is_empty());
    }

    #[test]
    fn a_path_without_a_version_is_asked_for_one() {
        let mut shells = serde_json::json!([
            {"path": "C:\\PowerShell\\7\\pwsh.exe", "kind": "pwsh"},
            {"path": "C:\\PowerShell\\7.4.1\\pwsh.exe", "kind": "pwsh", "version": "7.4.1"},
            {"path": "C:\\Windows\\cmd.exe", "kind": "cmd"},
        ]);
        let mut asked = Vec::new();
        super::fill_missing_versions(&mut shells, |path| {
            asked.push(path.to_string_lossy().into_owned());
            super::parse_pwsh_version("Loading profile\r\n7.5.2\r\n")
        });
        assert_eq!(asked, ["C:\\PowerShell\\7\\pwsh.exe"]);
        assert_eq!(shells[0]["version"], "7.5.2");
        assert_eq!(
            super::parse_pwsh_version("7.6.0-preview.4").as_deref(),
            Some("7.6.0-preview.4")
        );
        assert_eq!(super::parse_pwsh_version("not found"), None);
    }

    #[test]
    fn appx_locations_are_capped() {
        let output = (0..APPX_LOCATION_LIMIT + 1)
            .map(|index| format!("C:\\Apps\\PowerShell{index}\n"))
            .collect::<String>();
        assert_eq!(
            parse_appx_install_locations(&output).len(),
            APPX_LOCATION_LIMIT
        );
    }
}
