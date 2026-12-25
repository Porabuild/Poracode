//! Cross-platform binary resolution, Windows `.cmd`/`.bat`/`.ps1` shim
//! unwrapping, registry-backed `PATH` merging, and bounded-timeout command
//! execution for `poracode-hostd`.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::OsStr;
use std::fs;

use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
#[cfg(unix)]
use std::sync::Arc;
#[cfg(not(windows))]
use std::sync::{Condvar, Mutex};
#[cfg(unix)]
use std::thread;
use std::time::Duration;
#[cfg(not(windows))]
use std::time::Instant;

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

/// PTY output is drawn by an xterm, whatever terminal the host was started from.
pub fn set_terminal_type(env: &mut BTreeMap<String, String>) {
    env.insert("TERM".to_owned(), "xterm-256color".to_owned());
    env.insert("COLORTERM".to_owned(), "truecolor".to_owned());
}

/// Agents reach this host's MCP servers on loopback, so a configured proxy must
/// not capture those requests.
pub fn bypass_proxy_for_loopback(env: &mut BTreeMap<String, String>) {
    let proxied = env.iter().any(|(key, value)| {
        ["http_proxy", "https_proxy", "all_proxy"]
            .iter()
            .any(|name| key.eq_ignore_ascii_case(name))
            && !value.is_empty()
    });
    if !proxied {
        return;
    }
    let mut hosts: Vec<String> = Vec::new();
    let saved = env
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("no_proxy"))
        .flat_map(|(_, value)| value.split(','));
    for host in saved.chain(["127.0.0.1", "localhost", "::1"]) {
        let host = host.trim();
        if !host.is_empty() && !hosts.iter().any(|known| known.eq_ignore_ascii_case(host)) {
            hosts.push(host.to_owned());
        }
    }
    // `*` already bypasses everything.
    if hosts.iter().any(|host| host == "*") {
        return;
    }
    let hosts = hosts.join(",");
    env.retain(|key, _| !key.eq_ignore_ascii_case("no_proxy"));
    env.insert("NO_PROXY".to_owned(), hosts.clone());
    env.insert("no_proxy".to_owned(), hosts);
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
    #[cfg(windows)]
    if custom_dirs.is_none() && name.trim().eq_ignore_ascii_case("codex") {
        return super::detection::binary::resolve_binary_with_search(name, None);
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
    // `%~dp0` ends in a backslash itself.
    lower
        .strip_prefix("%~dp0")
        .filter(|rest| !rest.is_empty())
        .map(|_| &trimmed["%~dp0".len()..])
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
pub(super) fn wsl_system_directory() -> Result<PathBuf, String> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }

    let mut buffer = vec![0u16; 32_768];
    // SAFETY: the buffer is writable for the supplied number of UTF-16 units.
    let length = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) };
    if length == 0 || length as usize >= buffer.len() {
        return Err("Cannot resolve the Windows system directory.".to_owned());
    }
    let directory = PathBuf::from(OsString::from_wide(&buffer[..length as usize]));
    if !directory.is_absolute() || !directory.join("wsl.exe").is_file() {
        return Err("Windows System32 wsl.exe is unavailable.".to_owned());
    }
    Ok(directory)
}

#[cfg(not(windows))]
pub(super) fn wsl_system_directory() -> Result<PathBuf, String> {
    Err("WSL is available only on Windows.".to_owned())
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

/// Resolve a command an agent asks the host to run. Without arguments, agents
/// send a whole shell line, such as `git status && ls`, as the command.
pub fn resolve_shell_line(command: &str, args: &[String]) -> (String, Vec<String>) {
    if !args.is_empty() || resolve_binary(command).is_some() {
        return resolve_launch_command(command, args);
    }
    #[cfg(windows)]
    {
        use base64::Engine as _;

        let shell = resolve_binary("pwsh")
            .unwrap_or_else(|| windows_system_command(r"WindowsPowerShell\v1.0\powershell.exe"));
        // -EncodedCommand otherwise reports 1 for any failing native command.
        let script = format!(
            "$ErrorActionPreference = 'Stop'; {command}\nif (-not $?) {{ if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}; exit 1 }}"
        );
        let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
        let args = [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
        ];
        let args = args.map(str::to_owned).into_iter().chain([encoded]);
        (shell.to_string_lossy().into_owned(), args.collect())
    }
    #[cfg(not(windows))]
    {
        let bash = Path::new("/bin/bash");
        let shell = if bash.is_file() {
            "/bin/bash"
        } else {
            "/bin/sh"
        };
        (shell.to_owned(), vec!["-c".to_owned(), command.to_owned()])
    }
}

/// Whether launching `command` goes through a Windows shell, which re-parses
/// the arguments.
pub fn launches_through_shell(command: &str) -> bool {
    let (program, _) = resolve_launch_command(command, &[]);
    cfg!(windows)
        && Path::new(&program)
            .file_stem()
            .and_then(OsStr::to_str)
            .is_some_and(|stem| {
                ["cmd", "powershell", "pwsh"]
                    .iter()
                    .any(|shell| stem.eq_ignore_ascii_case(shell))
            })
}

pub fn hidden_command(program: impl AsRef<OsStr>) -> Command {
    let command = Command::new(program);
    #[cfg(windows)]
    let command = {
        use std::os::windows::process::CommandExt;
        let mut command = command;
        command.creation_flags(CREATE_NO_WINDOW);
        command
    };
    command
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

fn signal_child_process_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id();
        if pid > 0
            && let Ok(pgid) = libc::pid_t::try_from(pid)
        {
            // SAFETY: `cmd.process_group(0)` placed this child in its own
            // process group whose pgid equals `pid`, and `child` has not been
            // waited/reaped yet so the pgid is still valid.
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }
    #[cfg(windows)]
    {
        let pid = child.id();
        if pid > 0 {
            let _ = hidden_command("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
    let _ = child.kill();
}

fn kill_child(child: &mut Child, kill_tree: bool) {
    if kill_tree {
        signal_child_process_tree(child);
    } else {
        let _ = child.kill();
    }
}

pub(super) enum ChildWaitError {
    TimedOut,
    Failed(String),
}

#[cfg(unix)]
pub(super) fn wait_unreaped_child(
    child: &mut Child,
    timeout: Duration,
    kill_tree: bool,
    sweep_group: bool,
) -> Result<ExitStatus, ChildWaitError> {
    let pid = child.id();
    let pair = Arc::new((Mutex::new(false), Condvar::new()));
    let pair_bg = Arc::clone(&pair);
    let waiter = thread::Builder::new()
        .name("poracode-child-wait".to_owned())
        .stack_size(512 * 1024)
        .spawn(move || {
            let raw_pid = libc::id_t::from(pid);
            let exited = loop {
                // SAFETY: `siginfo_t` is plain C POD; zeroing before `waitid` is standard.
                let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
                // SAFETY: `raw_pid` is an unreaped direct child of this process; `WNOWAIT`
                // blocks until exit without reaping so the caller can safely kill or reap.
                let rc = unsafe {
                    libc::waitid(
                        libc::P_PID,
                        raw_pid,
                        &mut info,
                        libc::WEXITED | libc::WNOWAIT,
                    )
                };
                if rc == 0 {
                    break Ok(());
                }
                let error = std::io::Error::last_os_error();
                if error.kind() != std::io::ErrorKind::Interrupted {
                    break Err(error);
                }
            };
            let mut done = pair_bg.0.lock().unwrap_or_else(|p| p.into_inner());
            *done = true;
            pair_bg.1.notify_all();
            exited
        });

    match waiter {
        Ok(waiter_handle) => {
            let deadline = Instant::now() + timeout;
            let timed_out = {
                let mut done = pair.0.lock().unwrap_or_else(|p| p.into_inner());
                while !*done {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let (guard, _) = pair
                        .1
                        .wait_timeout(done, remaining)
                        .unwrap_or_else(|p| p.into_inner());
                    done = guard;
                }
                !*done
            };
            if timed_out {
                kill_child(child, kill_tree);
                let _ = waiter_handle.join();
                let _ = child.wait();
                return Err(ChildWaitError::TimedOut);
            }
            if let Err(error) = waiter_handle
                .join()
                .unwrap_or_else(|_| Err(std::io::Error::other("child waiter panicked")))
            {
                if error.raw_os_error() != Some(libc::ECHILD)
                    && matches!(child.try_wait(), Ok(None))
                {
                    kill_child(child, kill_tree);
                    let _ = child.wait();
                }
                return Err(ChildWaitError::Failed(error.to_string()));
            }
            if sweep_group {
                // WNOWAIT keeps the group leader's PID reserved until the final wait.
                signal_child_process_tree(child);
            }
            child
                .wait()
                .map_err(|err| ChildWaitError::Failed(err.to_string()))
        }
        Err(err) => {
            kill_child(child, kill_tree);
            let _ = child.wait();
            Err(ChildWaitError::Failed(format!(
                "failed to spawn wait thread: {err}"
            )))
        }
    }
}

pub(super) fn wait_child_with_timeout(
    child: &mut Child,
    timeout: Duration,
    kill_tree: bool,
) -> Result<ExitStatus, ChildWaitError> {
    match child.try_wait() {
        Ok(Some(status)) => return Ok(status),
        Ok(None) => {}
        Err(err) => {
            kill_child(child, kill_tree);
            let _ = child.wait();
            return Err(ChildWaitError::Failed(err.to_string()));
        }
    }

    #[cfg(unix)]
    {
        wait_unreaped_child(child, timeout, kill_tree, false)
    }

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
        use windows::Win32::System::Threading::WaitForSingleObject;

        let handle = HANDLE(child.as_raw_handle());
        let millis = timeout.as_millis().min(u128::from(u32::MAX - 1)) as u32;
        // SAFETY: the child owns the process handle throughout the wait.
        let result = unsafe { WaitForSingleObject(handle, millis) };
        if result == WAIT_OBJECT_0 {
            return child
                .wait()
                .map_err(|error| ChildWaitError::Failed(error.to_string()));
        }
        let error = if result == WAIT_TIMEOUT {
            ChildWaitError::TimedOut
        } else {
            ChildWaitError::Failed(std::io::Error::last_os_error().to_string())
        };
        kill_child(child, kill_tree);
        let _ = child.wait();
        Err(error)
    }

    #[cfg(not(any(unix, windows)))]
    {
        let deadline = Instant::now() + timeout;
        let sleep_pair = (Mutex::new(()), Condvar::new());
        let mut slice_ms = 1u64;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return Ok(status),
                Ok(None) => {
                    let now = Instant::now();
                    if now >= deadline {
                        kill_child(child, kill_tree);
                        let _ = child.wait();
                        return Err(ChildWaitError::TimedOut);
                    }
                    let remaining = deadline.saturating_duration_since(now);
                    let wait_dur = Duration::from_millis(slice_ms).min(remaining);
                    let guard = sleep_pair.0.lock().unwrap_or_else(|p| p.into_inner());
                    let _ = sleep_pair.1.wait_timeout(guard, wait_dur);
                    slice_ms = (slice_ms * 2).min(50);
                }
                Err(err) => {
                    kill_child(child, kill_tree);
                    let _ = child.wait();
                    return Err(ChildWaitError::Failed(err.to_string()));
                }
            }
        }
    }
}

/// Run a `Command` with stdin closed and a bounded wall-clock timeout,
/// collecting stdout and stderr without pipe deadlock and killing the child on
/// timeout.
pub fn run_command_with_timeout(cmd: Command, timeout: Duration) -> Result<Output, String> {
    run_command_with_input(cmd, timeout, &[], &tokio::sync::Notify::new())
}

/// [`run_command_with_timeout`] for a question an agent or a shell answers about
/// itself: it changes nothing, so it is stopped at once when the host exits.
/// An install or update is not, because stopping one halfway breaks it.
pub fn run_probe_command(cmd: Command, timeout: Duration) -> Result<Output, String> {
    let cancel = tokio::sync::Notify::new();
    run_command_bounded(cmd, timeout, &[], &cancel, 1024 * 1024, true)
}

/// Run a command with an explicit per-stream output limit.
pub fn run_command_with_output_limit(
    cmd: Command,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<Output, String> {
    run_command_bounded(
        cmd,
        timeout,
        &[],
        &tokio::sync::Notify::new(),
        max_output_bytes,
        false,
    )
}

/// Run a bounded probe with input followed by EOF.
pub fn run_command_with_input(
    cmd: Command,
    timeout: Duration,
    input: &[u8],
    cancel: &tokio::sync::Notify,
) -> Result<Output, String> {
    run_command_bounded(cmd, timeout, input, cancel, 1024 * 1024, false)
}

/// [`run_command_with_input`] for replies that can be large, such as diffs.
pub fn run_command_with_io(
    cmd: Command,
    timeout: Duration,
    input: &[u8],
    max_output_bytes: usize,
) -> Result<Output, String> {
    let cancel = tokio::sync::Notify::new();
    run_command_bounded(cmd, timeout, input, &cancel, max_output_bytes, false)
}

#[cfg(unix)]
fn kill_group(child: &tokio::process::Child) {
    if let Some(pid) = child.id()
        && let Ok(pgid) = libc::pid_t::try_from(pid)
    {
        // SAFETY: the command leads its own group and is not reaped yet.
        unsafe {
            libc::killpg(pgid, libc::SIGKILL);
        }
    }
}

fn run_command_bounded(
    cmd: Command,
    timeout: Duration,
    input: &[u8],
    cancel: &tokio::sync::Notify,
    max_output_bytes: usize,
    ends_with_host: bool,
) -> Result<Output, String> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return std::thread::scope(|scope| {
            let worker = std::thread::Builder::new()
                .name("poracode-probe".to_owned())
                .spawn_scoped(scope, move || {
                    run_command_bounded(
                        cmd,
                        timeout,
                        input,
                        cancel,
                        max_output_bytes,
                        ends_with_host,
                    )
                })
                .map_err(|error| format!("Failed starting probe worker: {error}"))?;
            worker
                .join()
                .map_err(|_| "Probe worker failed".to_owned())?
        });
    }
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let mut cmd = cmd;
    if input.len() > 1024 * 1024 {
        return Err("Command input exceeded limit".to_owned());
    }

    cmd.stdin(if input.is_empty() {
        Stdio::null()
    } else {
        Stdio::piped()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("Failed to create probe runtime: {e}"))?;
    runtime.block_on(async move {
        #[cfg(windows)]
        let job = probe_job::Job::new()?;
        #[cfg(not(windows))]
        let mut child = tokio::process::Command::from(cmd)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Failed to spawn process: {e}"))?;
        #[cfg(windows)]
        let mut child = job.spawn(cmd)?;
        // Windows needs no list: closing the job stops the command.
        #[cfg(windows)]
        let _ = ends_with_host;
        #[cfg(unix)]
        let lease = match child.id().filter(|_| ends_with_host) {
            None => None,
            Some(pid) => {
                let lease = super::detection::live_probes::lease(pid);
                if lease.is_none() {
                    kill_group(&child);
                    let _ = child.kill().await;
                    return Err("The host is exiting".to_owned());
                }
                lease
            }
        };
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("Missing stdout pipe")?;
        let stderr = child.stderr.take().ok_or("Missing stderr pipe")?;
        #[cfg(windows)]
        let (stdin, stdout, stderr) = {
            use tokio::process::{ChildStderr, ChildStdin, ChildStdout};
            let pipe_error = |e| format!("Failed opening probe pipe: {e}");
            (
                stdin
                    .map(ChildStdin::from_std)
                    .transpose()
                    .map_err(pipe_error)?,
                ChildStdout::from_std(stdout).map_err(pipe_error)?,
                ChildStderr::from_std(stderr).map_err(pipe_error)?,
            )
        };
        async fn read_pipe(
            pipe: impl tokio::io::AsyncRead + Unpin,
            max_output_bytes: usize,
        ) -> Result<Vec<u8>, String> {
            let mut buf = Vec::new();
            pipe.take((max_output_bytes as u64).saturating_add(1))
                .read_to_end(&mut buf)
                .await
                .map_err(|e| format!("Failed reading process output: {e}"))?;
            if buf.len() > max_output_bytes {
                return Err("Command output exceeded limit".to_owned());
            }
            Ok(buf)
        }
        let exchange = async {
            let (stdout, stderr, ()) = tokio::try_join!(
                read_pipe(stdout, max_output_bytes),
                read_pipe(stderr, max_output_bytes),
                async {
                    if let Some(mut stdin) = stdin {
                        stdin
                            .write_all(input)
                            .await
                            .map_err(|e| format!("Failed writing process input: {e}"))?;
                        stdin
                            .shutdown()
                            .await
                            .map_err(|e| format!("Failed closing process input: {e}"))?;
                    }
                    Ok::<(), String>(())
                }
            )?;
            // The wait below reaps the command, and its ID may be reused then.
            #[cfg(unix)]
            drop(lease);
            #[cfg(not(windows))]
            let status = child.wait().await;
            #[cfg(windows)]
            let status = match child.try_wait() {
                Ok(Some(status)) => Ok(status),
                Err(error) => Err(error),
                // A child can close both pipes before exiting. Terminating the
                // job also wakes this wait on cancellation or deadline expiry.
                Ok(None) => tokio::task::spawn_blocking(move || child.wait())
                    .await
                    .map_err(|e| format!("Probe wait worker failed: {e}"))?,
            };
            let status = status.map_err(|e| format!("Failed waiting for process: {e}"))?;
            Ok(Output {
                status,
                stdout,
                stderr,
            })
        };
        let result = tokio::select! {
            result = tokio::time::timeout(timeout, exchange) => result,
            () = cancel.notified() => Ok(Err("Command cancelled".to_owned())),
        };
        match result {
            Ok(Ok(output)) => Ok(output),
            result => {
                #[cfg(unix)]
                kill_group(&child);
                #[cfg(windows)]
                job.terminate();
                #[cfg(not(windows))]
                let _ = child.kill().await;
                match result {
                    Ok(Err(error)) => Err(error),
                    _ => Err("Command timed out".to_owned()),
                }
            }
        }
    })
}

#[cfg(windows)]
pub(super) mod probe_job {
    use std::mem::DropGuard;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::{ChildExt, CommandExt};
    use std::process::{Child, Command};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows::Win32::System::Threading::{CREATE_SUSPENDED, ResumeThread};
    use windows::core::PCWSTR;

    pub struct Job(OwnedHandle);

    impl Job {
        pub fn new() -> Result<Self, String> {
            // SAFETY: the unnamed job handle is transferred to OwnedHandle.
            let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
                .map_err(|e| format!("Failed creating probe job: {e}"))?;
            let job = Self(unsafe { OwnedHandle::from_raw_handle(handle.0) });
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: limits points to a valid extended limit structure.
            unsafe {
                SetInformationJobObject(
                    HANDLE(job.0.as_raw_handle()),
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )
            }
            .map_err(|e| format!("Failed configuring probe job: {e}"))?;
            Ok(job)
        }

        pub fn spawn(&self, mut cmd: Command) -> Result<Child, String> {
            // Hold the initial thread until the job owns the entire future tree.
            let child = cmd
                .creation_flags(CREATE_SUSPENDED.0 | super::CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("Failed to spawn process: {e}"))?;
            let child = DropGuard::new(child, |mut child| {
                let _ = child.kill();
                let _ = child.wait();
            });
            // SAFETY: the job and child own the handles through assignment and resume.
            unsafe {
                AssignProcessToJobObject(
                    HANDLE(self.0.as_raw_handle()),
                    HANDLE(child.as_raw_handle()),
                )
            }
            .map_err(|error| format!("Failed assigning probe job: {error}"))?;
            // SAFETY: this is the live, suspended primary thread of the assigned child.
            if unsafe { ResumeThread(HANDLE(child.main_thread_handle().as_raw_handle())) } != 1 {
                return Err("Failed to resume probe process".to_owned());
            }
            Ok(DropGuard::dismiss(child))
        }

        pub fn terminate(&self) {
            // SAFETY: the job handle is owned by this guard.
            let _ = unsafe { TerminateJobObject(HANDLE(self.0.as_raw_handle()), 1) };
        }
    }
}
#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn an_inherited_terminal_type_is_replaced() {
        let mut env = BTreeMap::from([("TERM".to_owned(), "dumb".to_owned())]);
        set_terminal_type(&mut env);
        assert_eq!(env["TERM"], "xterm-256color");
    }

    #[test]
    fn bounded_probe_can_run_inside_an_existing_runtime() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            #[cfg(windows)]
            let cmd = {
                let mut cmd = Command::new("cmd.exe");
                cmd.args(["/d", "/c", "echo", "ok"]);
                cmd
            };
            #[cfg(unix)]
            let cmd = {
                let mut cmd = Command::new("sh");
                cmd.args(["-c", "printf ok"]);
                cmd
            };
            let output = run_command_with_timeout(cmd, Duration::from_secs(10)).unwrap();
            assert!(output.status.success());
            assert!(String::from_utf8_lossy(&output.stdout).contains("ok"));
        });
    }
    #[cfg(windows)]
    #[test]
    fn wsl_resolves_only_in_the_system_directory() {
        match wsl_system_directory() {
            Ok(directory) => {
                assert!(directory.is_absolute());
                assert!(directory.join("wsl.exe").is_file());
            }
            Err(error) => assert!(
                error == "Windows System32 wsl.exe is unavailable."
                    || error == "Cannot resolve the Windows system directory."
            ),
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn wsl_system_directory_is_unavailable_off_windows() {
        assert!(wsl_system_directory().is_err());
    }

    #[test]
    fn explicit_output_limit_rejects_overflow_without_truncating() {
        let command = |stderr: bool| {
            #[cfg(windows)]
            {
                let mut cmd = Command::new("powershell.exe");
                cmd.args([
                    "-NoProfile",
                    "-Command",
                    if stderr {
                        "[Console]::Error.Write('12345')"
                    } else {
                        "[Console]::Write('12345')"
                    },
                ]);
                cmd
            }
            #[cfg(not(windows))]
            {
                let mut cmd = Command::new("sh");
                cmd.args([
                    "-c",
                    if stderr {
                        "printf 12345 >&2"
                    } else {
                        "printf 12345"
                    },
                ]);
                cmd
            }
        };
        for stderr in [false, true] {
            let output =
                run_command_with_output_limit(command(stderr), Duration::from_secs(10), 5).unwrap();
            assert_eq!(
                if stderr {
                    &output.stderr
                } else {
                    &output.stdout
                },
                b"12345"
            );
            let error = run_command_with_output_limit(command(stderr), Duration::from_secs(10), 4)
                .unwrap_err();
            assert!(error.contains("exceeded limit"));
        }
    }

    #[test]
    fn sends_input_and_closes_stdin() {
        #[cfg(windows)]
        let cmd = {
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-Command",
                "[Console]::Write([Console]::In.ReadToEnd())",
            ]);
            cmd
        };
        #[cfg(not(windows))]
        let cmd = Command::new("cat");
        let output = run_command_with_input(
            cmd,
            Duration::from_secs(10),
            b"{\"key\":1}",
            &tokio::sync::Notify::new(),
        )
        .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"{\"key\":1}");
    }

    #[test]
    fn times_out_when_child_does_not_read_input() {
        #[cfg(windows)]
        let cmd = {
            let mut cmd = Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 10"]);
            cmd
        };
        #[cfg(not(windows))]
        let cmd = {
            let mut cmd = Command::new("sleep");
            cmd.arg("10");
            cmd
        };
        let err = run_command_with_input(
            cmd,
            Duration::from_millis(300),
            &vec![b'x'; 1024 * 1024],
            &tokio::sync::Notify::new(),
        )
        .unwrap_err();
        assert!(err.contains("timed out"));
    }

    #[test]
    fn pending_cancellation_stops_a_blocked_probe() {
        #[cfg(windows)]
        let cmd = {
            let mut cmd = Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 10"]);
            cmd
        };
        #[cfg(not(windows))]
        let cmd = {
            let mut cmd = Command::new("sleep");
            cmd.arg("10");
            cmd
        };
        let cancel = tokio::sync::Notify::new();
        cancel.notify_one();
        let err = run_command_with_input(cmd, Duration::from_secs(2), b"{}", &cancel).unwrap_err();
        assert_eq!(err, "Command cancelled");
    }

    #[test]
    fn rejects_excessive_command_output() {
        #[cfg(windows)]
        let mut cmd = {
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-Command",
                "[Console]::Write(('x' * 1100000))",
            ]);
            cmd
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "head -c 1100000 /dev/zero"]);
            cmd
        };
        cmd.env("PORACODE_TEST_PROBE", "1");
        assert!(run_command_with_timeout(cmd, Duration::from_secs(10)).is_err());
    }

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

        let managed_install = "@ECHO off\r\nSETLOCAL\r\nSET \"node=node\"\r\n\"%node%\" \"%~dp0pi-launcher.js\" %*\r\nEXIT /B %ERRORLEVEL%\r\n";
        assert_eq!(
            extract_windows_cmd_shim_script(managed_install).as_deref(),
            Some("pi-launcher.js")
        );
    }

    #[cfg(windows)]
    #[test]
    fn codex_launch_preserves_explicit_binary_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = dir.path().join("codex.exe");
        fs::write(&binary, b"synthetic executable").expect("fixture");
        let (program, args) =
            resolve_launch_command(binary.to_str().expect("path"), &["app-server".to_owned()]);
        assert_eq!(PathBuf::from(program), binary);
        assert_eq!(args, ["app-server"]);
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
