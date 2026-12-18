//! Cross-platform binary resolution, Windows `.cmd`/`.bat`/`.ps1` shim
//! unwrapping, registry-backed `PATH` merging, and bounded-timeout command
//! execution for `poracode-hostd`.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Ordered executable extensions probed on Windows when a command name has none.
#[cfg(windows)]
const WINDOWS_EXEC_EXTENSIONS: &[&str] = &["exe", "com", "cmd", "bat", "ps1"];

/// Return the current user's home directory (`HOME` or `USERPROFILE`).
pub fn user_home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn env_var_case_insensitive(name: &str) -> Option<String> {
    if let Ok(val) = env::var(name)
        && !val.is_empty()
    {
        return Some(val);
    }
    #[cfg(windows)]
    {
        for (k, v) in env::vars() {
            if k.eq_ignore_ascii_case(name) && !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

/// Expand `%VAR%` placeholders in Windows registry PATH entries against the
/// current environment (case-insensitively).
pub fn expand_windows_env_vars(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let var_name = &after_start[..end];
            if !var_name.is_empty()
                && let Some(val) = env_var_case_insensitive(var_name)
            {
                out.push_str(&val);
            } else {
                out.push('%');
                out.push_str(var_name);
                out.push('%');
            }
            rest = &after_start[end + 1..];
        } else {
            out.push('%');
            out.push_str(after_start);
            rest = "";
        }
    }
    out.push_str(rest);
    out
}

fn normalize_dir_key(path: &Path) -> String {
    let s = path.to_string_lossy();
    #[cfg(windows)]
    {
        s.trim_end_matches(['\\', '/']).to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s.trim_end_matches('/').to_owned()
    }
}

fn push_unique_dir(dirs: &mut Vec<PathBuf>, seen: &mut HashSet<String>, dir: PathBuf) {
    if dir.as_os_str().is_empty() {
        return;
    }
    let key = normalize_dir_key(&dir);
    if key.is_empty() || !seen.insert(key) {
        return;
    }
    dirs.push(dir);
}

/// Build the ordered list of search directories for CLI binary discovery:
/// process `PATH`, expanded Windows Registry User + Machine `Path`, and
/// well-known CLI installation directories.
pub fn default_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            push_unique_dir(&mut dirs, &mut seen, dir);
        }
    }

    #[cfg(windows)]
    {
        let reg = crate::windows_path::read_paths();
        for key in ["userPath", "machinePath"] {
            if let Some(raw) = reg.get(key).and_then(|v| v.as_str()) {
                let expanded = expand_windows_env_vars(raw);
                for dir in env::split_paths(&expanded) {
                    push_unique_dir(&mut dirs, &mut seen, dir);
                }
            }
        }
        if let Some(appdata) = env_var_case_insensitive("APPDATA") {
            push_unique_dir(&mut dirs, &mut seen, Path::new(&appdata).join("npm"));
        }
        if let Some(local_appdata) = env_var_case_insensitive("LOCALAPPDATA") {
            let local = Path::new(&local_appdata);
            push_unique_dir(
                &mut dirs,
                &mut seen,
                local.join("Microsoft").join("WinGet").join("Links"),
            );
            push_unique_dir(&mut dirs, &mut seen, local.join("pnpm"));
            push_unique_dir(&mut dirs, &mut seen, local.join("agy").join("bin"));
            push_unique_dir(&mut dirs, &mut seen, local.join("Programs").join("muse"));
            push_unique_dir(&mut dirs, &mut seen, local.join("cursor-agent"));
        }
        if let Some(home) = user_home_dir() {
            for rel in [
                r"scoop\shims",
                r".volta\bin",
                r".local\bin",
                r".bun\bin",
                r".cargo\bin",
                r".opencode\bin",
                r".opencode2\node_modules\@opencode\cli\bin",
                r".grok\bin",
                r".kimi-code\bin",
                "bin",
            ] {
                push_unique_dir(&mut dirs, &mut seen, home.join(rel));
            }
        }
    }

    #[cfg(not(windows))]
    {
        for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
            push_unique_dir(&mut dirs, &mut seen, PathBuf::from(dir));
        }
        if let Some(home) = user_home_dir() {
            for rel in [
                ".local/bin",
                ".opencode/bin",
                ".opencode2/node_modules/@opencode/cli/bin",
                ".bun/bin",
                ".cargo/bin",
                ".npm-global/bin",
                ".volta/bin",
                ".grok/bin",
                ".kimi-code/bin",
                "go/bin",
                "bin",
            ] {
                push_unique_dir(&mut dirs, &mut seen, home.join(rel));
            }
        }
    }

    dirs
}

/// Join [`default_search_dirs`] into a platform `PATH` string when on Windows.
#[cfg(windows)]
pub fn merged_windows_path_string() -> Option<String> {
    let dirs = default_search_dirs();
    env::join_paths(dirs)
        .ok()
        .map(|os| os.to_string_lossy().into_owned())
}

/// Collect host environment variables with sanitized keys and merged Windows
/// registry `PATH` (when on Windows).
pub fn collect_sanitized_env_with_merged_path() -> BTreeMap<String, String> {
    let mut env_map = BTreeMap::new();
    for (k, v) in env::vars() {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            continue;
        }
        env_map.insert(k, v);
    }
    #[cfg(windows)]
    if let Some(merged) = merged_windows_path_string() {
        env_map.retain(|k, _| !k.eq_ignore_ascii_case("PATH"));
        env_map.insert("PATH".to_owned(), merged);
    }
    env_map
}

#[cfg(windows)]
pub fn is_windows_app_execution_alias(path: &Path) -> bool {
    let norm = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    if let Some(idx) = norm.find(r"\appdata\local\microsoft\windowsapps\") {
        let rest = &norm[idx + r"\appdata\local\microsoft\windowsapps\".len()..];
        return !rest.is_empty() && !rest.contains('\\');
    }
    false
}

#[cfg(not(windows))]
pub fn is_windows_app_execution_alias(_path: &Path) -> bool {
    false
}

#[cfg(windows)]
fn has_windows_exec_ext(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".exe", ".com", ".cmd", ".bat", ".ps1"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// Unwrap a Scoop `.shim` sidecar (`path = "..."`) when it passes no extra `args =`.
pub fn resolve_windows_scoop_shim_target(path: &Path) -> Option<PathBuf> {
    let ext = path.extension().and_then(OsStr::to_str)?;
    if !ext.eq_ignore_ascii_case("exe") {
        return None;
    }
    let shim_path = path.with_extension("shim");
    let body = fs::read_to_string(&shim_path).ok()?;
    let mut target_path: Option<PathBuf> = None;
    for line in body.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("args") && lower[4..].trim_start().starts_with('=') {
            return None;
        }
        if lower.starts_with("path")
            && let Some(rhs) = trimmed[4..].trim_start().strip_prefix('=')
        {
            let val = rhs.trim().trim_matches('"');
            if !val.is_empty() {
                target_path = Some(PathBuf::from(val));
            }
        }
    }
    let target = target_path?;
    let target_ext = target.extension().and_then(OsStr::to_str)?;
    if (target_ext.eq_ignore_ascii_case("exe") || target_ext.eq_ignore_ascii_case("com"))
        && target.is_file()
    {
        return Some(target);
    }
    None
}

fn is_executable_candidate(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !path.is_file() {
            return false;
        }
        if let Ok(meta) = fs::metadata(path) {
            return (meta.permissions().mode() & 0o111) != 0;
        }
        true
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

fn probe_name_in_dir(dir: &Path, name: &str) -> Vec<PathBuf> {
    let mut matches = Vec::new();
    #[cfg(windows)]
    {
        if has_windows_exec_ext(name) {
            let full = dir.join(name);
            if is_executable_candidate(&full) {
                matches.push(full);
            }
        } else {
            for ext in WINDOWS_EXEC_EXTENSIONS {
                let full = dir.join(format!("{name}.{ext}"));
                if is_executable_candidate(&full) {
                    matches.push(full);
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let full = dir.join(name);
        if is_executable_candidate(&full) {
            matches.push(full);
        }
    }
    matches
}

/// Resolve an executable binary name using `custom_dirs` (when `Some`) or the
/// default merged search paths. On Windows, searches `.exe`, `.com`, `.cmd`,
/// `.bat`, and `.ps1` in priority order and deprioritizes Store App Execution
/// Aliases when a real package image exists.
pub fn resolve_binary_with_search(name: &str, custom_dirs: Option<&[PathBuf]>) -> Option<PathBuf> {
    if name.trim().is_empty() {
        return None;
    }
    let candidate = Path::new(name);
    if candidate.is_absolute() || name.contains('/') || name.contains('\\') {
        if is_executable_candidate(candidate) {
            return Some(
                resolve_windows_scoop_shim_target(candidate)
                    .unwrap_or_else(|| candidate.to_path_buf()),
            );
        }
        #[cfg(windows)]
        if !has_windows_exec_ext(name) {
            for ext in WINDOWS_EXEC_EXTENSIONS {
                let with_ext = PathBuf::from(format!("{name}.{ext}"));
                if is_executable_candidate(&with_ext) {
                    return Some(resolve_windows_scoop_shim_target(&with_ext).unwrap_or(with_ext));
                }
            }
        }
        return None;
    }

    let owned_dirs;
    let dirs: &[PathBuf] = match custom_dirs {
        Some(dirs) => dirs,
        None => {
            owned_dirs = default_search_dirs();
            &owned_dirs
        }
    };

    let mut alias_fallback: Option<PathBuf> = None;
    for dir in dirs {
        for found in probe_name_in_dir(dir, name) {
            if is_windows_app_execution_alias(&found) {
                if alias_fallback.is_none() {
                    alias_fallback = Some(found);
                }
                continue;
            }
            return Some(resolve_windows_scoop_shim_target(&found).unwrap_or(found));
        }
    }
    alias_fallback
}

/// Resolve an executable binary using the default merged search directories.
pub fn resolve_binary(name: &str) -> Option<PathBuf> {
    resolve_binary_with_search(name, None)
}

/// Extract the `%dp0%`-relative Node script entry from an npm/pnpm `.cmd` shim.
pub fn extract_windows_cmd_shim_script(body: &str) -> Option<String> {
    let mut vars: BTreeMap<String, String> = BTreeMap::new();
    for line in body.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("set ")
            && let Some(eq) = rest.find('=')
        {
            let orig_rest = &trimmed[4..];
            let orig_lhs = orig_rest[..eq].trim().trim_start_matches('"');
            let orig_rhs = orig_rest[eq + 1..].trim().trim_end_matches('"').trim();
            if let Some(rel) = strip_dp0_prefix(orig_rhs) {
                vars.entry(orig_lhs.to_ascii_lowercase())
                    .or_insert_with(|| rel.to_owned());
            }
        }
    }

    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('@') && trimmed.to_ascii_lowercase().starts_with("@echo")
        {
            continue;
        }
        // Look for tokens with %~dp0 or %dp0% followed by %*
        if !trimmed.contains("%*") {
            continue;
        }
        let tokens = split_cmd_tokens(trimmed);
        for (idx, tok) in tokens.iter().enumerate() {
            if let Some(rel) = strip_dp0_prefix(tok) {
                let lower = rel.to_ascii_lowercase();
                if lower.ends_with(".js") || lower.ends_with(".cjs") || lower.ends_with(".mjs") {
                    return Some(rel.to_owned());
                }
                if idx > 0 {
                    let prev_lower = tokens[idx - 1].to_ascii_lowercase();
                    let is_node_invoker = prev_lower == "%_prog%"
                        || prev_lower == "node"
                        || prev_lower == "node.exe"
                        || prev_lower.ends_with("\\node.exe")
                        || prev_lower.ends_with("/node.exe")
                        || prev_lower.ends_with("\\node")
                        || prev_lower.ends_with("/node");
                    if is_node_invoker && !has_windows_exec_ext(&lower) {
                        return Some(rel.to_owned());
                    }
                }
            } else if idx > 0 && tok.starts_with('%') && tok.ends_with('%') && tok.len() > 2 {
                let var_key = tok[1..tok.len() - 1].to_ascii_lowercase();
                if let Some(rel) = vars.get(&var_key) {
                    let prev_lower = tokens[idx - 1].to_ascii_lowercase();
                    let is_node_invoker = prev_lower.contains("node") || prev_lower == "%_prog%";
                    if is_node_invoker && !has_windows_exec_ext(&rel.to_ascii_lowercase()) {
                        return Some(rel.clone());
                    }
                }
            }
        }
    }
    None
}

fn strip_dp0_prefix(token: &str) -> Option<&str> {
    let trimmed = token.trim_matches(|c| c == '"' || c == '\'');
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["%~dp0\\", "%~dp0/", "%dp0%\\", "%dp0%/"] {
        if lower.starts_with(prefix) {
            return Some(&trimmed[prefix.len()..]);
        }
    }
    None
}

fn split_cmd_tokens(line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    for ch in line.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ' ' | '\t' if !in_quotes => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(ch),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

#[cfg(windows)]
fn windows_system_command(name: &str) -> PathBuf {
    let root = env_var_case_insensitive("SystemRoot")
        .or_else(|| env_var_case_insensitive("windir"))
        .unwrap_or_else(|| r"C:\Windows".to_owned());
    Path::new(&root).join("System32").join(name)
}

#[cfg(windows)]
fn resolve_windows_node_cmd_shim(bin: &Path) -> Option<(PathBuf, PathBuf)> {
    let body = fs::read_to_string(bin).ok()?;
    let rel_script = extract_windows_cmd_shim_script(&body)?;
    let base_dir = bin.parent()?;
    let mut script_path = base_dir.to_path_buf();
    for part in rel_script.split(['\\', '/']) {
        if !part.is_empty() {
            script_path.push(part);
        }
    }
    if !script_path.is_file() {
        return None;
    }
    let local_node = base_dir.join("node.exe");
    let node_bin = if local_node.is_file() {
        local_node
    } else {
        resolve_binary("node")?
    };
    Some((node_bin, script_path))
}

/// Convert a binary path + arguments into an executable `(program, args)` pair
/// suitable for direct `CreateProcessW` / `std::process::Command` execution on
/// Windows (unwrapping `.cmd`/`.bat`/`.ps1` shims). On non-Windows platforms,
/// returns `(bin, args)` unchanged.
pub fn resolve_launch_for_binary(bin: &Path, args: &[String]) -> (PathBuf, Vec<String>) {
    #[cfg(windows)]
    {
        let ext = bin
            .extension()
            .and_then(OsStr::to_str)
            .map(str::to_ascii_lowercase);
        match ext.as_deref() {
            Some("cmd" | "bat") => {
                if let Some((node_bin, script_path)) = resolve_windows_node_cmd_shim(bin) {
                    let mut out_args = Vec::with_capacity(args.len() + 1);
                    out_args.push(script_path.to_string_lossy().into_owned());
                    out_args.extend(args.iter().cloned());
                    return (node_bin, out_args);
                }
                let mut out_args = Vec::with_capacity(args.len() + 4);
                out_args.extend([
                    "/d".to_owned(),
                    "/c".to_owned(),
                    "call".to_owned(),
                    bin.to_string_lossy().into_owned(),
                ]);
                out_args.extend(args.iter().cloned());
                return (windows_system_command("cmd.exe"), out_args);
            }
            Some("ps1") => {
                let ps = resolve_binary("pwsh").unwrap_or_else(|| {
                    windows_system_command(r"WindowsPowerShell\v1.0\powershell.exe")
                });
                let mut out_args = Vec::with_capacity(args.len() + 6);
                out_args.extend([
                    "-NoLogo".to_owned(),
                    "-NoProfile".to_owned(),
                    "-NonInteractive".to_owned(),
                    "-ExecutionPolicy".to_owned(),
                    "Bypass".to_owned(),
                    "-File".to_owned(),
                    bin.to_string_lossy().into_owned(),
                ]);
                out_args.extend(args.iter().cloned());
                return (ps, out_args);
            }
            _ => {}
        }
    }
    (bin.to_path_buf(), args.to_vec())
}

/// Resolve a command string (bare binary name or full path) and its arguments
/// for direct OS/execd spawning.
pub fn resolve_launch_command(command: &str, args: &[String]) -> (String, Vec<String>) {
    let resolved = resolve_binary(command).unwrap_or_else(|| PathBuf::from(command));
    let (prog, final_args) = resolve_launch_for_binary(&resolved, args);
    (prog.to_string_lossy().into_owned(), final_args)
}

/// Build a `std::process::Command` for `bin` with `args`, unwrapping Windows
/// `.cmd`/`.bat`/`.ps1` shims, applying `CREATE_NO_WINDOW` on Windows, and
/// injecting the refreshed merged Windows `PATH`.
pub fn command_for_binary(bin: &Path, args: &[String]) -> Command {
    let (prog, final_args) = resolve_launch_for_binary(bin, args);
    let mut cmd = Command::new(&prog);
    cmd.args(&final_args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
        if let Some(merged_path) = merged_windows_path_string() {
            cmd.env("PATH", merged_path);
        }
    }
    cmd
}

/// Run a `Command` with stdin closed and a bounded wall-clock timeout,
/// collecting stdout and stderr without pipe deadlock and killing the child on
/// timeout.
pub fn run_command_with_timeout(mut cmd: Command, timeout: Duration) -> Result<Output, String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn process: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_handle = thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut r) = stderr {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err("Command timed out".to_owned());
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(format!("Failed waiting for process: {e}"));
            }
        }
    };

    let stdout_bytes = out_handle.join().unwrap_or_default();
    let stderr_bytes = err_handle.join().unwrap_or_default();
    Ok(Output {
        status,
        stdout: stdout_bytes,
        stderr: stderr_bytes,
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn extracts_npm_cmd_shim_scripts_across_layouts() {
        let standard_npm = r#"
@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
"#;
        assert_eq!(
            extract_windows_cmd_shim_script(standard_npm).as_deref(),
            Some(r"node_modules\@openai\codex\bin\codex.js")
        );

        let extensionless_bin = r#"
"%_prog%" "%dp0%\node_modules\@xai-official\grok\bin\grok" %*
"#;
        assert_eq!(
            extract_windows_cmd_shim_script(extensionless_bin).as_deref(),
            Some(r"node_modules\@xai-official\grok\bin\grok")
        );

        let indirect_npm11 = r#"
@ECHO off
SET "CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"
"%NODE_EXE%" "%CLI_JS%" %*
"#;
        assert_eq!(
            extract_windows_cmd_shim_script(indirect_npm11).as_deref(),
            Some(r"node_modules\npm\bin\npm-cli.js")
        );

        let exe_wrapper = r#"
@echo off
"%~dp0\app\muse.exe" %*
"#;
        assert_eq!(extract_windows_cmd_shim_script(exe_wrapper), None);
    }

    #[cfg(windows)]
    #[test]
    fn resolves_windows_cmd_over_ps1_and_exe_over_cmd() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path();

        fs::write(bin_dir.join("codex.ps1"), "Write-Output 'ps1'\n").unwrap();
        fs::write(bin_dir.join("codex.cmd"), "@echo 0.50.0\r\n").unwrap();
        let resolved_cmd = resolve_binary_with_search("codex", Some(&[bin_dir.to_path_buf()]))
            .expect("should resolve codex.cmd");
        assert_eq!(
            resolved_cmd.file_name().and_then(|n| n.to_str()),
            Some("codex.cmd")
        );

        fs::write(bin_dir.join("codex.exe"), b"MZ").unwrap();
        let resolved_exe = resolve_binary_with_search("codex", Some(&[bin_dir.to_path_buf()]))
            .expect("should prefer codex.exe");
        assert_eq!(
            resolved_exe.file_name().and_then(|n| n.to_str()),
            Some("codex.exe")
        );
    }

    #[cfg(windows)]
    #[test]
    fn executes_cmd_shim_and_respects_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let cmd_path = dir.path().join("agent-ver.cmd");
        fs::write(&cmd_path, "@echo off\r\necho agent-ver 1.2.3\r\n").unwrap();

        let cmd = command_for_binary(&cmd_path, &["--version".to_owned()]);
        let out = run_command_with_timeout(cmd, Duration::from_secs(5)).expect("cmd execution");
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("1.2.3"));

        let spaced_dir = dir.path().join("dir with spaces");
        fs::create_dir_all(&spaced_dir).unwrap();
        let spaced_cmd = spaced_dir.join("agent ver.cmd");
        fs::write(&spaced_cmd, "@echo off\r\necho %~1\r\n").unwrap();
        let cmd_spaced = command_for_binary(&spaced_cmd, &["arg with spaces".to_owned()]);
        let out_spaced =
            run_command_with_timeout(cmd_spaced, Duration::from_secs(5)).expect("spaced cmd");
        assert!(out_spaced.status.success());
        assert!(String::from_utf8_lossy(&out_spaced.stdout).contains("arg with spaces"));

        let slow_cmd = dir.path().join("slow.cmd");
        fs::write(&slow_cmd, "@echo off\r\nping -n 10 127.0.0.1 >nul\r\n").unwrap();
        let cmd2 = command_for_binary(&slow_cmd, &[]);
        let err = run_command_with_timeout(cmd2, Duration::from_millis(150)).unwrap_err();
        assert!(err.contains("timed out"));
    }

    #[test]
    fn expands_windows_env_placeholders() {
        // SAFETY: read-only check using existing env var name.
        let path_var = env::var("PATH")
            .or_else(|_| env::var("Path"))
            .unwrap_or_default();
        if !path_var.is_empty() {
            let expanded = expand_windows_env_vars("%PATH%\\extra");
            assert_eq!(expanded, format!("{path_var}\\extra"));
        }
    }
}
