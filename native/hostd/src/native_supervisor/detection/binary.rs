//! Cross-platform binary resolution, Windows `.cmd`/`.shim` unwrapping,
//! POSIX login-shell environment priming, and timeout-bounded probe execution.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use super::probe_scope;

pub(crate) mod project_env;

/// `<data root>/agent-probe`, named by the host that owns the data root.
static PROBE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

pub(crate) fn set_probe_root(data_root: &Path) {
    let mut dir = PROBE_DIR.lock().unwrap_or_else(|p| p.into_inner());
    *dir = Some(data_root.join("agent-probe"));
}

/// The empty folder capability probes run in on macOS and Linux. Some CLIs
/// index their working folder, and in a home folder that brings up macOS
/// privacy prompts. `None` on Windows, in a distribution, and when this user
/// cannot have such a folder.
pub(crate) fn empty_probe_dir() -> Option<PathBuf> {
    if cfg!(windows) || probe_scope::current().is_some() {
        return None;
    }
    let dir = PROBE_DIR
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()?;
    own_directory(&dir).then_some(dir)
}

/// Create `dir` for this user alone. A link, or another user's folder, is
/// refused.
fn own_directory(dir: &Path) -> bool {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    let Ok(metadata) = builder.create(dir).and_then(|()| fs::symlink_metadata(dir)) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // SAFETY: geteuid has no preconditions.
        if metadata.uid() != unsafe { libc::geteuid() } {
            return false;
        }
        if metadata.is_dir() && fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).is_err()
        {
            return false;
        }
    }
    metadata.is_dir()
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
const WINDOWS_EXE_EXTENSIONS: &[&str] = &[".exe", ".cmd", ".bat", ".com", ".ps1"];

type RegistryPathsCache = OnceLock<Mutex<Option<(Option<String>, Option<String>)>>>;

#[cfg(not(windows))]
type PosixEnvCache = OnceLock<Mutex<Option<Option<BTreeMap<String, String>>>>>;

#[cfg(not(windows))]
static PRIMED_POSIX_ENV: PosixEnvCache = OnceLock::new();
static WINDOWS_REGISTRY_PATHS_CACHE: RegistryPathsCache = OnceLock::new();

#[derive(Clone, Debug, Default)]
pub struct CommandOutput {
    pub ok: bool,
    pub status_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

pub fn user_home_dir() -> Option<PathBuf> {
    if let Some(distro) = probe_scope::current() {
        return Some(distro.home.clone());
    }
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub fn any_env_nonempty(vars: &[&str], extra: &BTreeMap<String, String>) -> bool {
    vars.iter().any(|k| {
        extra.get(*k).is_some_and(|v| !v.trim().is_empty())
            || probe_scope::host_env(k).is_some_and(|v| !v.trim().is_empty())
    })
}

pub fn parse_semver_triplet(version: &str) -> Option<(u32, u32, u32)> {
    let mut digits_start = None;
    for (idx, ch) in version.char_indices() {
        if ch.is_ascii_digit() {
            digits_start = Some(idx);
            break;
        }
    }
    let slice = &version[digits_start?..];
    let token = slice
        .split(|c: char| !c.is_ascii_digit() && c != '.')
        .next()?;
    let mut parts = token.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    Some((major, minor, patch))
}

pub fn invalidate_binary_caches() {
    project_env::clear();
    #[cfg(not(windows))]
    if let Some(m) = PRIMED_POSIX_ENV.get()
        && let Ok(mut g) = m.lock()
    {
        *g = None;
    }
    if let Some(m) = WINDOWS_REGISTRY_PATHS_CACHE.get()
        && let Ok(mut g) = m.lock()
    {
        *g = None;
    }
}

#[cfg(windows)]
fn expand_windows_env_vars(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let bytes = value.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(rel_end) = bytes[i + 1..].iter().position(|&b| b == b'%')
        {
            let name = &value[i + 1..i + 1 + rel_end];
            if !name.is_empty()
                && let Some(val) = env::vars()
                    .find(|(k, _)| k.eq_ignore_ascii_case(name))
                    .map(|(_, v)| v)
            {
                out.push_str(&val);
                i += 1 + rel_end + 1;
                continue;
            }
        }
        if let Some(ch) = value[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

#[cfg(windows)]
fn cached_windows_registry_paths() -> (Option<String>, Option<String>) {
    let cell = WINDOWS_REGISTRY_PATHS_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cell.lock()
        && let Some(cached) = guard.as_ref()
    {
        return cached.clone();
    }
    let raw = crate::windows_path::read_paths();
    let pair = (
        raw["userPath"].as_str().map(str::to_owned),
        raw["machinePath"].as_str().map(str::to_owned),
    );
    if let Ok(mut guard) = cell.lock() {
        *guard = Some(pair.clone());
    }
    pair
}

#[cfg(windows)]
fn windows_search_dirs() -> Vec<PathBuf> {
    let mut raw_dirs: Vec<PathBuf> = Vec::new();
    if let Some(path_var) = env::var_os("PATH") {
        raw_dirs.extend(env::split_paths(&path_var));
    }
    let (user_path, machine_path) = cached_windows_registry_paths();
    for reg_val in [user_path, machine_path].into_iter().flatten() {
        let expanded = expand_windows_env_vars(&reg_val);
        raw_dirs.extend(env::split_paths(&expanded));
    }
    if let Some(home) = user_home_dir() {
        for rel in [
            ".local/bin",
            ".bun/bin",
            ".cargo/bin",
            ".npm-global/bin",
            "AppData/Roaming/npm",
        ] {
            raw_dirs.push(home.join(rel));
        }
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut normal: Vec<PathBuf> = Vec::new();
    let mut windows_apps: Vec<PathBuf> = Vec::new();
    for dir in raw_dirs {
        let s = dir.to_string_lossy();
        let trimmed = s.trim().trim_matches('"');
        if trimmed.is_empty() {
            continue;
        }
        let key = trimmed.to_ascii_lowercase();
        if !seen.insert(key.clone()) {
            continue;
        }
        let pb = PathBuf::from(trimmed);
        if is_windows_alias_dir(&pb) {
            windows_apps.push(pb);
        } else {
            normal.push(pb);
        }
    }
    normal.extend(windows_apps);
    normal
}

const LOGIN_ENV_START: &str = "__PORACODE_ENV_START__";
const LOGIN_ENV_END: &str = "__PORACODE_ENV_END__";

/// Shell command that prints the environment between two marker lines.
pub(crate) fn login_env_script() -> String {
    format!("printf '{LOGIN_ENV_START}\\n'; env; printf '\\n{LOGIN_ENV_END}\\n'")
}

/// Read the environment printed by [`login_env_script`], ignoring shell noise.
/// A line that does not name a variable continues the value above it.
pub(crate) fn parse_login_env(stdout: &str) -> BTreeMap<String, String> {
    let mut lines: Vec<&str> = stdout
        .lines()
        .map(|line| line.trim_end_matches('\r'))
        .skip_while(|line| *line != LOGIN_ENV_START)
        .skip(1)
        .take_while(|line| *line != LOGIN_ENV_END)
        .collect();
    // The script ends the dump with an empty line of its own.
    while lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    let mut map = BTreeMap::<String, String>::new();
    let mut current: Option<String> = None;
    for line in lines {
        if line.starts_with("BASH_FUNC_") {
            current = None;
        } else if let Some((key, value)) = line.split_once('=').filter(|(key, _)| env_name(key)) {
            map.insert(key.to_owned(), value.to_owned());
            current = Some(key.to_owned());
        } else if let Some(value) = current.as_ref().and_then(|key| map.get_mut(key)) {
            value.push('\n');
            value.push_str(line);
        }
    }
    map
}

/// Whether `key` names a variable. `+` and `/` are left out so that a line of
/// base64 inside a multiline value is not mistaken for one.
fn env_name(key: &str) -> bool {
    key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-:@".contains(&b))
}

/// The login-shell environment, when an earlier call already captured it.
#[cfg(not(windows))]
pub(crate) fn cached_login_shell_env() -> Option<BTreeMap<String, String>> {
    PRIMED_POSIX_ENV.get()?.try_lock().ok()?.clone().flatten()
}

#[cfg(not(windows))]
pub(crate) fn posix_login_shell_env() -> Option<BTreeMap<String, String>> {
    let cell = PRIMED_POSIX_ENV.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(cached) = guard.as_ref() {
        return cached.clone();
    }
    let shell = project_env::user_shell();
    let home = user_home_dir().unwrap_or_else(|| PathBuf::from("/tmp"));
    let script = login_env_script();
    let out = run_raw_command_with_timeout(
        Path::new(&shell),
        &["-l", "-i", "-c", &script],
        &BTreeMap::new(),
        Some(&home),
        Duration::from_secs(15),
    );
    let parsed = if out.ok {
        let map = parse_login_env(&out.stdout);
        if map.is_empty() { None } else { Some(map) }
    } else {
        None
    };
    *guard = Some(parsed.clone());
    parsed
}

#[cfg(not(windows))]
fn is_executable_regular_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
        .unwrap_or(false)
}

#[cfg(windows)]
fn is_executable_regular_file(path: &Path) -> bool {
    path.is_file()
}

pub fn resolve_binary_with_search(name: &str, custom_dirs: Option<&[PathBuf]>) -> Option<PathBuf> {
    // The distribution's own login shell looks the name up.
    if probe_scope::current().is_some() {
        return Some(PathBuf::from(name.trim())).filter(|path| !path.as_os_str().is_empty());
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_absolute() && is_executable_regular_file(direct) {
        return Some(unwrap_resolved_binary(direct));
    }

    if let Some(dirs) = custom_dirs {
        return find_in_dirs(trimmed, dirs);
    }
    #[cfg(windows)]
    {
        let path_dirs: Vec<PathBuf> = env::var_os("PATH")
            .into_iter()
            .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
            .map(|dir| PathBuf::from(dir.to_string_lossy().trim().trim_matches('"')))
            .collect();
        let dirs = windows_search_dirs();
        let selected = find_windows_agent_binary(trimmed, &dirs, &path_dirs)?;
        Some(prefer_native_launcher(
            trimmed,
            selected,
            &dirs,
            user_home_dir().as_deref(),
        ))
    }
    #[cfg(not(windows))]
    resolve_binary(trimmed)
}

pub fn resolve_binary(name: &str) -> Option<PathBuf> {
    if probe_scope::current().is_some() {
        return resolve_binary_with_search(name, None);
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_absolute() && is_executable_regular_file(direct) {
        return Some(unwrap_resolved_binary(direct));
    }

    #[cfg(windows)]
    {
        let dirs = windows_search_dirs();
        let selected = find_in_dirs(trimmed, &dirs)?;
        Some(prefer_native_launcher(
            trimmed,
            selected,
            &dirs,
            user_home_dir().as_deref(),
        ))
    }

    #[cfg(not(windows))]
    {
        let mut dirs: Vec<PathBuf> = Vec::new();
        let mut seen = HashSet::new();
        let mut push_path_str = |path_str: &str| {
            for dir in env::split_paths(path_str) {
                let key = dir.to_string_lossy().into_owned();
                if !key.is_empty() && seen.insert(key) {
                    dirs.push(dir);
                }
            }
        };
        if let Some(ambient) = env::var_os("PATH") {
            push_path_str(&ambient.to_string_lossy());
        }
        if let Some(login_env) = posix_login_shell_env()
            && let Some(login_path) = login_env.get("PATH")
        {
            push_path_str(login_path);
        }
        if let Some(home) = user_home_dir() {
            for rel in [
                ".local/bin".to_owned(),
                format!(".{trimmed}/bin"),
                ".bun/bin".to_owned(),
                ".cargo/bin".to_owned(),
                ".npm-global/bin".to_owned(),
                "go/bin".to_owned(),
                "bin".to_owned(),
            ] {
                let dir = home.join(rel);
                let key = dir.to_string_lossy().into_owned();
                if seen.insert(key) {
                    dirs.push(dir);
                }
            }
        }
        for sys in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
            if seen.insert(sys.to_owned()) {
                dirs.push(PathBuf::from(sys));
            }
        }
        #[cfg(target_os = "macos")]
        {
            dirs.iter().map(|dir| dir.join(trimmed)).find(|path| {
                is_executable_regular_file(path)
                    && !super::providers::incomplete_installation(trimmed, path)
            })
        }
        #[cfg(not(target_os = "macos"))]
        find_in_dirs(trimmed, &dirs)
    }
}

#[cfg(windows)]
fn is_windows_alias_dir(dir: &Path) -> bool {
    dir.to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase()
        .trim_end_matches('\\')
        .ends_with("\\appdata\\local\\microsoft\\windowsapps")
}

#[cfg(windows)]
fn prefer_native_launcher(
    name: &str,
    selected: PathBuf,
    dirs: &[PathBuf],
    home: Option<&Path>,
) -> PathBuf {
    if selected
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"))
        && let Some(suffix) = super::providers::windows_native_bin(name)
        && let Some(dir) = home.map(|home| home.join(suffix))
        && dir.is_absolute()
        && dirs.contains(&dir)
        && let Ok(native) = fs::canonicalize(&dir)
        && !env::current_dir()
            .and_then(fs::canonicalize)
            .is_ok_and(|cwd| cwd == native)
    {
        let exe = dir.join(format!("{name}.exe"));
        if exe.is_file() {
            return exe;
        }
    }
    selected
}

#[cfg(windows)]
fn find_windows_agent_binary(
    name: &str,
    dirs: &[PathBuf],
    path_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if name.contains(['\\', '/', ':']) {
        return None;
    }
    let mut selected = None;
    let mut fallback = None;
    let mut windows_apps = None;
    let mut current_dir = None;
    let mut system_dirs = None;
    for dir in dirs {
        if !dir.is_absolute() {
            continue;
        }
        let Some(candidate) = find_in_dirs(name, std::slice::from_ref(dir)) else {
            continue;
        };
        let Ok(canonical) = fs::canonicalize(dir) else {
            continue;
        };
        let key = canonical.to_string_lossy().to_lowercase();
        let current_dir = current_dir.get_or_insert_with(|| {
            env::current_dir()
                .ok()
                .and_then(|path| fs::canonicalize(path).ok())
                .map(|path| path.to_string_lossy().to_lowercase())
        });
        if current_dir.as_deref() == Some(key.as_str()) {
            continue;
        }
        let system_dirs = system_dirs.get_or_insert_with(|| {
            env::var_os("SystemRoot")
                .map(PathBuf::from)
                .into_iter()
                .flat_map(|root| [root.clone(), root.join("System32"), root.join("SysWOW64")])
                .filter_map(|path| fs::canonicalize(path).ok())
                .map(|path| path.to_string_lossy().to_lowercase())
                .collect::<HashSet<_>>()
        });
        if system_dirs.contains(&key) {
            return Some(candidate);
        }
        if is_windows_alias_dir(dir) {
            windows_apps.get_or_insert(candidate);
        } else if path_dirs.iter().any(|path| {
            path.to_string_lossy()
                .eq_ignore_ascii_case(&dir.to_string_lossy())
        }) {
            selected = Some(candidate);
        } else {
            fallback.get_or_insert(candidate);
        }
    }
    selected.or(fallback).or(windows_apps)
}
fn find_in_dirs(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let lower = name.to_ascii_lowercase();
        let has_known_ext = WINDOWS_EXE_EXTENSIONS
            .iter()
            .any(|ext| lower.ends_with(ext));
        for dir in dirs {
            if has_known_ext {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(unwrap_resolved_binary(&candidate));
                }
            } else {
                for ext in WINDOWS_EXE_EXTENSIONS {
                    let candidate = dir.join(format!("{name}{ext}"));
                    if candidate.is_file() {
                        return Some(unwrap_resolved_binary(&candidate));
                    }
                }
            }
        }
        None
    }

    #[cfg(not(windows))]
    {
        for dir in dirs {
            let candidate = dir.join(name);
            if is_executable_regular_file(&candidate) {
                return Some(candidate);
            }
        }
        None
    }
}

fn unwrap_resolved_binary(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(target) = resolve_windows_scoop_shim(path) {
            return target;
        }
        if let Some(target) = resolve_windows_cmd_exe_target(path) {
            return target;
        }
        path.to_path_buf()
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

#[cfg(windows)]
fn resolve_windows_scoop_shim(path: &Path) -> Option<PathBuf> {
    let ext = path.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("exe") {
        return None;
    }
    let shim_path = path.with_extension("shim");
    let body = fs::read_to_string(shim_path).ok()?;
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.to_ascii_lowercase().starts_with("args")
            && trimmed[4..].trim_start().starts_with('=')
        {
            return None;
        }
    }
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("path").or_else(|| {
            trimmed
                .get(..4)
                .filter(|p| p.eq_ignore_ascii_case("path"))
                .map(|_| &trimmed[4..])
        }) {
            let rest = rest.trim_start();
            if let Some(val) = rest.strip_prefix('=') {
                let target = val.trim().trim_matches('"');
                let lower = target.to_ascii_lowercase();
                if (lower.ends_with(".exe") || lower.ends_with(".com"))
                    && Path::new(target).is_file()
                {
                    return Some(PathBuf::from(target));
                }
            }
        }
    }
    None
}

/// Extract the `%dp0%`-relative Node script entry from an npm/pnpm `.cmd` shim.
pub fn extract_windows_cmd_shim_script(body: &str) -> Option<String> {
    // Search line-by-line or across body for `%~dp0\...` / `%dp0%\...` followed by `%*`.
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('@') && trimmed.to_ascii_lowercase().starts_with("@echo")
        {
            continue;
        }
        if let Some(rel) = find_dp0_script_in_invocation(trimmed) {
            return Some(rel);
        }
    }
    // Check variable-indirected shims (e.g. SET "CLI_JS=%~dp0\..." then "%NODE_EXE%" "%CLI_JS%" %*).
    for line in body.lines() {
        let trimmed = line.trim();
        if !trimmed.contains("%*") {
            continue;
        }
        let tokens = split_cmd_tokens(trimmed);
        if tokens.len() >= 3 && tokens.last().is_some_and(|t| t == "%*") {
            let script_tok = tokens[tokens.len() - 2].trim_matches(|c| c == '"' || c == '\'');
            if script_tok.starts_with('%') && script_tok.ends_with('%') && script_tok.len() > 2 {
                let var_name = &script_tok[1..script_tok.len() - 1];
                if let Some(rel) = find_dp0_var_assignment(body, var_name)
                    && !has_windows_native_ext(&rel)
                {
                    return Some(rel);
                }
            }
        }
    }
    None
}

fn split_cmd_tokens(line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in line.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
            cur.push(ch);
        } else if !in_quotes && ch.is_whitespace() {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

fn strip_dp0_prefix(token: &str) -> Option<&str> {
    let unquoted = token.trim_matches(|c| c == '"' || c == '\'');
    let lower = unquoted.to_ascii_lowercase();
    for prefix in ["%~dp0\\", "%~dp0/", "%dp0%\\", "%dp0%/"] {
        if lower.starts_with(prefix) {
            return Some(&unquoted[prefix.len()..]);
        }
    }
    None
}

fn has_windows_native_ext(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".exe", ".cmd", ".bat", ".com", ".ps1"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn find_dp0_script_in_invocation(line: &str) -> Option<String> {
    let tokens = split_cmd_tokens(line);
    let star_idx = tokens.iter().position(|t| t == "%*")?;
    if star_idx < 2 {
        return None;
    }
    let script_tok = tokens[star_idx - 1].as_str();
    let rel = strip_dp0_prefix(script_tok)?;
    let lower = rel.to_ascii_lowercase();
    if lower.ends_with(".js") || lower.ends_with(".cjs") || lower.ends_with(".mjs") {
        return Some(rel.to_owned());
    }
    let prog = tokens[star_idx - 2]
        .trim_matches(|c| c == '"' || c == '\'')
        .to_ascii_lowercase();
    let is_node_prog = prog == "%_prog%"
        || prog == "node"
        || prog == "node.exe"
        || prog.ends_with("\\node.exe")
        || prog.ends_with("/node.exe")
        || prog.ends_with("\\node")
        || prog.ends_with("/node");
    if is_node_prog && !has_windows_native_ext(rel) {
        return Some(rel.to_owned());
    }
    None
}

fn find_dp0_var_assignment(body: &str, var_name: &str) -> Option<String> {
    for line in body.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if !lower.starts_with("set") {
            continue;
        }
        let rest = trimmed[3..].trim_start();
        let rest = rest.strip_prefix('"').unwrap_or(rest);
        let Some((lhs, rhs)) = rest.split_once('=') else {
            continue;
        };
        if !lhs.trim().eq_ignore_ascii_case(var_name) {
            continue;
        }
        let rhs_clean = rhs.trim().trim_end_matches('"').trim();
        if let Some(rel) = strip_dp0_prefix(rhs_clean) {
            return Some(rel.to_owned());
        }
    }
    None
}

#[cfg(windows)]
fn resolve_windows_cmd_exe_target(path: &Path) -> Option<PathBuf> {
    let ext = path.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("cmd") {
        return None;
    }
    let body = fs::read_to_string(path).ok()?;
    if extract_windows_cmd_shim_script(&body).is_some() {
        return None;
    }
    for line in body.lines() {
        for token in split_cmd_tokens(line.trim()) {
            let clean = token
                .trim_start_matches('@')
                .trim_matches(|c| c == '"' || c == '\'');
            if let Some(rel) = strip_dp0_prefix(clean)
                && rel.to_ascii_lowercase().ends_with(".exe")
                && let Some(parent) = path.parent()
            {
                let candidate = parent.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

pub fn resolve_windows_node_cmd_shim(bin: &Path) -> Option<(PathBuf, PathBuf)> {
    let ext = bin.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("cmd") {
        return None;
    }
    let body = fs::read_to_string(bin).ok()?;
    let rel = extract_windows_cmd_shim_script(&body)?;
    let base_dir = bin.parent()?;
    let mut script = base_dir.to_path_buf();
    for seg in rel.split(['/', '\\']) {
        if !seg.is_empty() {
            script.push(seg);
        }
    }
    if !script.is_file() {
        return None;
    }
    let local_node = base_dir.join("node.exe");
    let node_bin = if local_node.is_file() {
        local_node
    } else {
        resolve_binary("node").unwrap_or_else(|| PathBuf::from("node"))
    };
    Some((node_bin, script))
}

#[cfg(windows)]
fn quote_cmd_token(token: &str) -> String {
    if token.is_empty()
        || token.contains([
            ' ', '\t', '"', '&', '|', '<', '>', '(', ')', '^', '%', '!', ';', ',',
        ])
    {
        format!("\"{}\"", token.replace('"', "\"\""))
    } else {
        token.to_owned()
    }
}

pub fn build_probe_command(
    bin: &Path,
    args: &[&str],
    env_overrides: &BTreeMap<String, String>,
    cwd: Option<&Path>,
) -> Command {
    if let Some(distro) = probe_scope::current() {
        return probe_scope::distro_command(&distro, bin, args, env_overrides);
    }
    #[cfg(windows)]
    let mut cmd = {
        let ext = bin
            .extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        let mut c = if let Some((node_bin, script)) = resolve_windows_node_cmd_shim(bin) {
            let mut inner = Command::new(node_bin);
            inner.arg(script);
            inner.args(args);
            inner
        } else if ext == "cmd" || ext == "bat" {
            let mut inner = Command::new("cmd.exe");
            inner.args(["/d", "/s", "/c"]);
            let mut line = format!("\"{}\"", bin.to_string_lossy());
            for arg in args {
                line.push(' ');
                line.push_str(&quote_cmd_token(arg));
            }
            inner.raw_arg(format!("\"{line}\""));
            inner
        } else if ext == "ps1" {
            let mut inner = Command::new("powershell.exe");
            inner.args([
                "-NoLogo",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ]);
            inner.arg(bin);
            inner.args(args);
            inner
        } else {
            let mut inner = Command::new(bin);
            inner.args(args);
            inner
        };
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        use std::os::unix::process::CommandExt;
        let mut c = Command::new(bin);
        c.args(args);
        if let Some(login_env) = posix_login_shell_env() {
            for (k, v) in login_env {
                if env::var_os(&k).is_none() {
                    c.env(k, v);
                } else if k == "PATH" {
                    let ambient = env::var("PATH").unwrap_or_default();
                    if !ambient.is_empty() && v != ambient {
                        c.env("PATH", format!("{ambient}:{v}"));
                    }
                }
            }
        }
        c.process_group(0);
        c
    };

    if let Some(dir) = cwd
        && dir.is_dir()
    {
        cmd.current_dir(dir);
    }
    for (k, v) in env_overrides {
        cmd.env(k, v);
    }
    cmd
}

#[cfg(not(windows))]
fn run_raw_command_with_timeout(
    bin: &Path,
    args: &[&str],
    env_overrides: &BTreeMap<String, String>,
    cwd: Option<&Path>,
    timeout: Duration,
) -> CommandOutput {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    if let Some(dir) = cwd
        && dir.is_dir()
    {
        cmd.current_dir(dir);
    }
    for (k, v) in env_overrides {
        cmd.env(k, v);
    }
    wait_child_output(cmd, timeout)
}

pub fn run_command_with_timeout(
    bin: &Path,
    args: &[&str],
    env_overrides: &BTreeMap<String, String>,
    cwd: Option<&Path>,
    timeout: Duration,
) -> CommandOutput {
    let mut cmd = build_probe_command(bin, args, env_overrides, cwd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    wait_child_output(cmd, timeout)
}

fn wait_child_output(cmd: Command, timeout: Duration) -> CommandOutput {
    match super::super::binary_exec::run_command_with_timeout(cmd, timeout) {
        Ok(output) => CommandOutput {
            ok: output.status.success(),
            status_code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            timed_out: false,
        },
        Err(error) => CommandOutput {
            timed_out: error == "Command timed out",
            ..CommandOutput::default()
        },
    }
}

// Interactive probes exchange messages before exiting. Keep the process tree
// and its reader together even when protocol parsing returns early via `?`.
pub(crate) struct InteractiveProbe<T> {
    stdin: Option<std::sync::mpsc::SyncSender<String>>,
    pub rx: std::sync::mpsc::Receiver<T>,
    child: Child,
    #[cfg(windows)]
    job: super::super::binary_exec::probe_job::Job,
    #[cfg(unix)]
    lease: Option<super::live_probes::ProbeLease>,
    reader: Option<std::thread::JoinHandle<()>>,
    writer: Option<std::thread::JoinHandle<()>>,
}

impl<T> InteractiveProbe<T> {
    pub fn send(&self, frame: &str) -> Option<()> {
        if frame.len() > 1024 * 1024 {
            return None;
        }
        self.stdin.as_ref()?.try_send(frame.to_owned()).ok()
    }
}

impl<T> Drop for InteractiveProbe<T> {
    fn drop(&mut self) {
        self.stdin.take();
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        if let Ok(pgid) = libc::pid_t::try_from(self.child.id()) {
            // SAFETY: this probe's child is still unreaped and owns the group.
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
        #[cfg(unix)]
        self.lease.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

pub(crate) fn spawn_interactive_probe<T: Send + 'static>(
    cmd: Command,
    name: &str,
    parse: impl Fn(&str) -> Option<T> + Send + 'static,
) -> Option<InteractiveProbe<T>> {
    use std::io::{BufRead, BufReader, Read, Write};
    #[cfg(windows)]
    let job = super::super::binary_exec::probe_job::Job::new().ok()?;
    #[cfg(windows)]
    let child = job.spawn(cmd).ok()?;
    #[cfg(unix)]
    let child = {
        use std::os::unix::process::CommandExt;
        let mut cmd = cmd;
        cmd.process_group(0).spawn().ok()?
    };
    let (tx, rx) = std::sync::mpsc::sync_channel(128);
    let mut probe = InteractiveProbe {
        stdin: None,
        rx,
        child,
        #[cfg(windows)]
        job,
        #[cfg(unix)]
        lease: None,
        reader: None,
        writer: None,
    };
    #[cfg(unix)]
    {
        // Refused while the host exits: dropping the probe stops its processes.
        probe.lease = Some(super::live_probes::lease(probe.child.id())?);
    }
    if let Some(mut stdin) = probe.child.stdin.take() {
        // Keep the response deadline enforceable even when a peer stops reading.
        // The largest initialization burst contains six requests.
        let (send, requests) = std::sync::mpsc::sync_channel::<String>(8);
        probe.stdin = Some(send);
        probe.writer = Some(
            std::thread::Builder::new()
                .name("probe-stdin".into())
                .spawn(move || {
                    for frame in requests {
                        if writeln!(stdin, "{frame}").is_err() || stdin.flush().is_err() {
                            break;
                        }
                    }
                })
                .ok()?,
        );
    }
    let stdout = probe.child.stdout.take()?;
    probe.reader = Some(
        std::thread::Builder::new()
            .name(name.to_owned())
            .spawn(move || {
                // Cap the whole exchange, including noise and unterminated lines.
                let mut reader = BufReader::new(stdout).take(4 * 1024 * 1024 + 1);
                let mut line = String::new();
                while reader.read_line(&mut line).is_ok_and(|n| n > 0) && reader.limit() > 0 {
                    if let Some(message) = parse(line.trim())
                        && tx.try_send(message).is_err()
                    {
                        break;
                    }
                    line.clear();
                }
            })
            .ok()?,
    );
    Some(probe)
}

pub fn read_binary_version_bounded(
    bin: &Path,
    version_args: &[&str],
    env_overrides: &BTreeMap<String, String>,
    timeout: Duration,
) -> Option<String> {
    let out = run_command_with_timeout(bin, version_args, env_overrides, None, timeout);
    if !out.ok {
        return None;
    }
    let combined = format!("{} {}", out.stdout, out.stderr);
    extract_semver_like(&combined)
}

fn is_numeric_part(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())
}

fn parse_semver_token(raw: &str) -> Option<(String, bool)> {
    let cleaned = raw
        .trim_matches(|c: char| !c.is_ascii_alphanumeric())
        .trim_start_matches(['v', 'V'])
        .trim_matches(|c: char| !c.is_ascii_alphanumeric());
    if cleaned.is_empty() {
        return None;
    }
    let core = cleaned.split('-').next().unwrap_or(cleaned);
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() >= 3 && parts.iter().take(3).all(|p| is_numeric_part(p)) {
        return Some((cleaned.to_owned(), true));
    }
    if parts.len() == 2 && is_numeric_part(parts[0]) && is_numeric_part(parts[1]) {
        return Some((cleaned.to_owned(), false));
    }
    None
}

pub fn extract_semver_like(text: &str) -> Option<String> {
    let mut fallback_two_part: Option<String> = None;
    for token in
        text.split(|c: char| c.is_whitespace() || matches!(c, '/' | ',' | '=' | ':' | '(' | ')'))
    {
        if let Some((ver, is_three_part)) = parse_semver_token(token) {
            if is_three_part {
                return Some(ver);
            }
            if fallback_two_part.is_none() {
                fallback_two_part = Some(ver);
            }
        }
    }
    fallback_two_part
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn capability_probes_get_a_folder_of_their_own_in_the_data_root() {
        let root = tempfile::tempdir().expect("root");
        let dir = root.path().join("data/agent-probe");
        assert!(own_directory(&dir));
        assert!(own_directory(&dir), "an existing folder is reused");
        let file = root.path().join("taken");
        fs::write(&file, "").expect("file");
        assert!(!own_directory(&file));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&dir).expect("folder").permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
            let link = root.path().join("link");
            std::os::unix::fs::symlink(&dir, &link).expect("link");
            assert!(!own_directory(&link), "a link is refused");
            set_probe_root(root.path());
            assert_eq!(empty_probe_dir(), Some(root.path().join("agent-probe")));
        }
    }

    #[test]
    fn bounded_probes_recognize_prefixed_versions_and_prefer_full_triplets() {
        assert_eq!(extract_semver_like("agy/1.6.3").as_deref(), Some("1.6.3"));
        assert_eq!(
            extract_semver_like("runtime 26.13 cli=v0.3.0-rc.4").as_deref(),
            Some("0.3.0-rc.4")
        );
    }

    #[test]
    fn ignores_sentence_punctuation_after_cli_versions() {
        assert_eq!(
            extract_semver_like(
                "GitHub Copilot CLI 1.0.129.\nRun 'copilot update' to check for updates."
            )
            .as_deref(),
            Some("1.0.129")
        );
        assert_eq!(
            extract_semver_like("v1.0.129-beta.2.").as_deref(),
            Some("1.0.129-beta.2")
        );
    }

    #[test]
    fn probe_pipe_holder_fixture() {
        match std::env::var("PORACODE_PROBE_PIPE_FIXTURE").as_deref() {
            Ok("parent") => {
                let mut child = Command::new(std::env::current_exe().unwrap())
                    .args(["probe_pipe_holder_fixture", "--nocapture"])
                    .env("PORACODE_PROBE_PIPE_FIXTURE", "hold")
                    .stdout(Stdio::inherit())
                    .stderr(Stdio::inherit())
                    .spawn()
                    .unwrap();
                // Simulate a launcher that exits successfully while its live
                // child keeps both pipes. The outer probe owns their cleanup.
                assert!(child.try_wait().unwrap().is_none());
                std::process::exit(0);
            }
            Ok("hold") => {
                println!("holding pipes");
                std::thread::sleep(Duration::from_secs(5));
            }
            Ok(mode @ ("flood" | "oversize")) => {
                use std::io::Write;
                let output = if mode == "flood" {
                    "response\n".repeat(256)
                } else {
                    "x".repeat(4 * 1024 * 1024 + 1)
                };
                // The reader closes its pipe at the limit. Avoid libtest
                // printing its summary to that closed pipe in this child.
                let mut stdout = std::io::stdout().lock();
                if let Err(error) = stdout
                    .write_all(output.as_bytes())
                    .and_then(|()| stdout.flush())
                {
                    assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
                }
                std::process::exit(0);
            }
            _ => {}
        }
    }

    #[test]
    fn interactive_probe_reaps_pipe_holder_after_launcher_exit() {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["probe_pipe_holder_fixture", "--nocapture"])
            .env("PORACODE_PROBE_PIPE_FIXTURE", "parent")
            .stdout(Stdio::piped());
        let probe = spawn_interactive_probe(cmd, "probe-reader", |line| {
            line.contains("holding pipes").then_some(())
        })
        .unwrap();
        probe.rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let start = std::time::Instant::now();
        drop(probe);
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn interactive_probe_can_stop_when_peer_does_not_read() {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["probe_pipe_holder_fixture", "--nocapture"])
            .env("PORACODE_PROBE_PIPE_FIXTURE", "hold")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let probe = spawn_interactive_probe(cmd, "probe-reader", |line| {
            line.contains("holding pipes").then_some(())
        })
        .unwrap();
        probe.rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let start = std::time::Instant::now();
        let frame = "x".repeat(1024 * 1024);
        assert!(probe.send(&frame).is_some());
        assert!(probe.send(&format!("{frame}x")).is_none());
        assert!((0..10).any(|_| probe.send(&frame).is_none()));
        drop(probe);
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn interactive_probe_bounds_pending_messages_and_unterminated_output() {
        for (mode, count) in [("flood", 128), ("oversize", 0)] {
            let mut cmd = Command::new(std::env::current_exe().unwrap());
            cmd.args(["probe_pipe_holder_fixture", "--nocapture"])
                .env("PORACODE_PROBE_PIPE_FIXTURE", mode)
                .stdout(Stdio::piped());
            let mut probe = spawn_interactive_probe(cmd, "probe-reader", |line| {
                (line.contains("response") || line.len() > 1024).then_some(())
            })
            .unwrap();
            probe.reader.take().unwrap().join().unwrap();
            assert_eq!(probe.rx.try_iter().count(), count);
        }
    }

    #[test]
    fn probe_times_out_when_descendant_holds_pipes() {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["probe_pipe_holder_fixture", "--nocapture"])
            .env("PORACODE_PROBE_PIPE_FIXTURE", "parent");
        let result = wait_child_output(cmd, Duration::from_secs(1));
        assert!(!result.ok);
        assert!(result.timed_out);
    }

    #[test]
    fn probe_rejects_output_over_budget() {
        #[cfg(windows)]
        let cmd = {
            let mut cmd = Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-Command", "[Console]::Write('x' * 1048577)"]);
            cmd
        };
        #[cfg(unix)]
        let cmd = {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "head -c 1048577 /dev/zero"]);
            cmd
        };
        let result = wait_child_output(cmd, Duration::from_secs(10));
        assert!(!result.ok);
        assert!(result.stdout.is_empty());
    }

    #[test]
    fn extracts_npm_and_pnpm_cmd_shim_scripts() {
        let npm_shim = r#"@ECHO off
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
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
"#;
        assert_eq!(
            extract_windows_cmd_shim_script(npm_shim).as_deref(),
            Some("node_modules\\@openai\\codex\\bin\\codex.js")
        );

        let extensionless = r#""%_prog%"  "%dp0%\node_modules\@xai-official\grok\bin\grok" %*"#;
        assert_eq!(
            extract_windows_cmd_shim_script(extensionless).as_deref(),
            Some("node_modules\\@xai-official\\grok\\bin\\grok")
        );

        let indirect = r#"
SET "CLI_JS=%~dp0\node_modules\demo\bin\cli.js"
"%NODE_EXE%" "%CLI_JS%" %*
"#;
        assert_eq!(
            extract_windows_cmd_shim_script(indirect).as_deref(),
            Some("node_modules\\demo\\bin\\cli.js")
        );
    }

    #[cfg(windows)]
    #[test]
    fn native_provider_launchers_win_over_legacy_npm_shims_on_path() {
        let root = tempfile::tempdir().unwrap();
        for (name, folder) in [("grok", ".grok/bin"), ("qwen", ".qwen/bin/qwen")] {
            let bin = root.path().join(folder);
            fs::create_dir_all(&bin).unwrap();
            let exe = bin.join(format!("{name}.exe"));
            let shim = root.path().join(format!("{name}.cmd"));
            fs::write(&exe, "native").unwrap();
            fs::write(&shim, "npm").unwrap();
            let home = Some(root.path());
            assert_eq!(prefer_native_launcher(name, shim.clone(), &[], home), shim);
            assert_eq!(
                prefer_native_launcher(name, shim.clone(), std::slice::from_ref(&bin), Some(&bin)),
                shim
            );
            assert_eq!(
                prefer_native_launcher(name, shim.clone(), &[bin], home),
                exe
            );
            assert_eq!(
                resolve_binary_with_search(shim.to_str().unwrap(), None),
                Some(shim)
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn selects_last_windows_agent_path_without_overriding_explicit_paths() {
        let root = tempfile::tempdir().expect("tempdir");
        let npm = root.path().join("npm");
        let native = root.path().join("WindowsApps/OpenAI.Codex/resources");
        let aliases = root.path().join("AppData/Local/Microsoft/WindowsApps");
        fs::create_dir_all(&aliases).expect("aliases");
        fs::write(aliases.join("codex.exe"), "alias").expect("synthetic alias");
        fs::create_dir_all(&npm).expect("npm directory");
        fs::create_dir_all(&native).expect("native directory");
        let cmd = npm.join("codex.cmd");
        let exe = native.join("codex.exe");
        fs::write(&cmd, "@echo off\r\n").expect("npm shim");
        fs::write(&exe, "synthetic executable").expect("native executable");
        assert_eq!(
            find_windows_agent_binary(
                "codex",
                &[npm.clone(), native.clone(), aliases.clone()],
                &[npm.clone(), native, aliases]
            ),
            Some(exe)
        );
        assert_eq!(
            find_windows_agent_binary(
                "codex",
                &[
                    root.path().join("npm"),
                    root.path().join("WindowsApps/OpenAI.Codex/resources")
                ],
                &[
                    root.path().join("npm"),
                    root.path().join("WindowsApps/OpenAI.Codex/resources")
                ],
            ),
            Some(
                root.path()
                    .join("WindowsApps/OpenAI.Codex/resources/codex.exe")
            )
        );
        assert_eq!(
            resolve_binary_with_search(cmd.to_str().expect("path"), None),
            Some(cmd)
        );
        assert_eq!(
            resolve_binary_with_search("codex", Some(&[npm])),
            Some(root.path().join("npm/codex.cmd"))
        );
    }
    #[cfg(windows)]
    #[test]
    fn windows_system_directory_keeps_priority_over_path_candidates() {
        let Some(root) = env::var_os("SystemRoot").map(PathBuf::from) else {
            return;
        };
        let system = root.join("System32");
        let system_cmd = system.join("cmd.exe");
        if !system_cmd.is_file() {
            return;
        }
        let temp = tempfile::tempdir().expect("tempdir");
        let candidate = temp.path().join("cmd.exe");
        fs::write(&candidate, "synthetic candidate").expect("candidate");
        assert_eq!(
            find_windows_agent_binary(
                "cmd",
                &[temp.path().to_path_buf(), system.clone()],
                &[temp.path().to_path_buf()],
            ),
            Some(system_cmd)
        );
    }

    #[cfg(windows)]
    #[test]
    fn resolves_cmd_shim_in_custom_search_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cmd_path = dir.path().join("command-code.cmd");
        let script_dir = dir.path().join("node_modules/command-code/bin");
        fs::create_dir_all(&script_dir).unwrap();
        let script_path = script_dir.join("cli.js");
        fs::write(&script_path, "console.log('1.0.0');\n").unwrap();
        fs::write(
            &cmd_path,
            "\"%_prog%\" \"%dp0%\\node_modules\\command-code\\bin\\cli.js\" %*\r\n",
        )
        .unwrap();

        let resolved =
            resolve_binary_with_search("command-code", Some(&[dir.path().to_path_buf()]))
                .expect("should resolve .cmd");
        assert_eq!(resolved, cmd_path);
        let (_node, unwrapped_script) =
            resolve_windows_node_cmd_shim(&resolved).expect("should unwrap node script");
        assert_eq!(unwrapped_script, script_path);
    }
}
