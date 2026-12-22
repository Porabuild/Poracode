use super::*;

pub(super) fn extract_project_location(loc: &Value) -> Result<PathBuf, String> {
    let kind = loc["kind"]
        .as_str()
        .ok_or_else(|| "projectLocation.kind is required".to_owned())?;
    match kind {
        "posix" | "windows" => {
            let p = loc["path"]
                .as_str()
                .ok_or_else(|| "projectLocation.path is required".to_owned())?;
            Ok(PathBuf::from(p))
        }
        "wsl" => {
            let p = loc["uncPath"]
                .as_str()
                .or_else(|| loc["linuxPath"].as_str())
                .ok_or_else(|| "projectLocation.uncPath is required".to_owned())?;
            Ok(PathBuf::from(p))
        }
        other => Err(format!("Unsupported projectLocation.kind: {other}")),
    }
}

pub(super) fn project_location_key(loc: &Value) -> String {
    match loc["kind"].as_str() {
        Some("wsl") => format!(
            "wsl:{}:{}",
            loc["distro"].as_str().unwrap_or(""),
            loc["linuxPath"].as_str().unwrap_or("")
        ),
        Some(k) => format!("{k}:{}", loc["path"].as_str().unwrap_or("")),
        None => "unknown".to_owned(),
    }
}

pub(super) fn viewed_files_key(repo: &ResolvedRepo, pr_number: u64) -> String {
    format!(
        "{}|{}|{}|{pr_number}",
        repo.forge.as_str(),
        repo.host,
        repo.repository
    )
}

pub(super) fn run_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let git = resolve_binary("git").unwrap_or_else(|| PathBuf::from("git"));
    let output = crate::native_supervisor::binary_exec::hidden_command(git)
        .current_dir(cwd)
        .args(args)
        .output()
        .map_err(|e| format!("Failed to execute git: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub fn resolve_binary(name: &str) -> Option<PathBuf> {
    let candidate = Path::new(name);
    if candidate.is_absolute() && candidate.is_file() {
        return Some(candidate.to_path_buf());
    }
    let exe_name = if cfg!(windows) && !name.ends_with(".exe") {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            let full = dir.join(&exe_name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    let fallback_dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
    for dir in fallback_dirs {
        let full = Path::new(dir).join(&exe_name);
        if full.is_file() {
            return Some(full);
        }
    }
    None
}

pub(super) fn is_no_repo_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("could not resolve to a repository")
        || lower.contains("no such repository")
        || lower.contains("repository not found")
        || lower.contains("not a git repository")
        || lower.contains("no git remotes")
}

pub(in crate::native_supervisor) fn url_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(super) fn percent_decode(value: &str) -> Option<String> {
    percent_encoding_decode(value)
}

pub(super) fn percent_encoding_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            let byte = u8::from_str_radix(hex, 16).ok()?;
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

pub(super) fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

pub(super) fn iso_now() -> String {
    iso_from_ms(now_ms())
}

pub(super) fn iso_from_ms(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    // Civil date conversion (UTC) from Unix timestamp
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}
