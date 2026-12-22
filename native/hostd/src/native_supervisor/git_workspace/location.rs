//! Project locations and path checks.

use super::*;

impl ProjectLocation {
    pub(super) fn kind_str(&self) -> &'static str {
        match self {
            Self::Posix { .. } => "posix",
            Self::Windows { .. } => "windows",
            Self::Wsl { .. } => "wsl",
        }
    }

    pub(super) fn is_wsl(&self) -> bool {
        matches!(self, Self::Wsl { .. })
    }

    pub(super) fn fs_path(&self) -> String {
        match self {
            Self::Posix { path, .. } | Self::Windows { path, .. } => path.clone(),
            Self::Wsl {
                linux_path,
                unc_path,
                ..
            } => wsl_drvf_to_windows_path(linux_path).unwrap_or_else(|| unc_path.clone()),
        }
    }

    /// The path this host opens for an absolute path of the project's system.
    /// For WSL a Linux path such as one printed by Git becomes a Windows path.
    pub(super) fn host_path(&self, absolute: &str) -> PathBuf {
        match self {
            Self::Wsl { distro, .. } if absolute.starts_with('/') => PathBuf::from(
                wsl_drvf_to_windows_path(absolute)
                    .unwrap_or_else(|| to_wsl_unc_path(distro, absolute)),
            ),
            _ => PathBuf::from(absolute),
        }
    }

    pub(super) fn posix_path(&self) -> &str {
        match self {
            Self::Posix { path, .. } | Self::Windows { path, .. } => path,
            Self::Wsl { linux_path, .. } => linux_path,
        }
    }

    pub(super) fn identity(&self) -> String {
        match self {
            Self::Wsl {
                distro, linux_path, ..
            } => format!("wsl:{distro}:{linux_path}"),
            Self::Windows { path, .. } => {
                format!("windows:{}", to_forward_slash(path).to_lowercase())
            }
            Self::Posix { path, .. } => format!("posix:{path}"),
        }
    }

    pub(super) fn with_worktree_path(&self, worktree_path: &str) -> Self {
        match self {
            Self::Posix {
                remote_server_id, ..
            } => Self::Posix {
                path: worktree_path.to_owned(),
                remote_server_id: remote_server_id.clone(),
            },
            Self::Windows {
                remote_server_id, ..
            } => Self::Windows {
                path: worktree_path.to_owned(),
                remote_server_id: remote_server_id.clone(),
            },
            Self::Wsl {
                distro,
                remote_server_id,
                ..
            } => Self::Wsl {
                distro: distro.clone(),
                linux_path: worktree_path.to_owned(),
                unc_path: to_wsl_unc_path(distro, worktree_path),
                remote_server_id: remote_server_id.clone(),
            },
        }
    }

    pub(super) fn project_name(&self) -> String {
        let raw = self.posix_path();
        raw.split(['/', '\\'])
            .rfind(|s| !s.is_empty())
            .unwrap_or(raw)
            .to_owned()
    }
}

pub(super) fn to_forward_slash(path: &str) -> String {
    if path.contains('\\') {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

pub(super) fn to_wsl_unc_path(distro: &str, linux_path: &str) -> String {
    let trimmed = linux_path.trim_start_matches('/').replace('/', "\\");
    format!("\\\\wsl.localhost\\{distro}\\{trimmed}")
}

pub(super) fn wsl_drvf_to_windows_path(linux_path: &str) -> Option<String> {
    let rest = linux_path.strip_prefix("/mnt/")?;
    let mut chars = rest.chars();
    let drive = chars.next()?;
    if !drive.is_ascii_lowercase() {
        return None;
    }
    let tail = match chars.next() {
        None => "",
        Some('/') => &rest[2..],
        Some(_) => return None,
    };
    let joined = tail
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\\");
    Some(format!("{}:\\{joined}", drive.to_ascii_uppercase()))
}

pub(super) fn normalize_project_relative_path(input: &str) -> Result<String, String> {
    if input.contains('\0') {
        return Err("Invalid null byte in path.".to_owned());
    }
    let normalized = to_forward_slash(input);
    let trimmed = normalized.trim_matches('/');
    let mut parts = Vec::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("Path traversal is not allowed.".to_owned());
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

pub(super) fn resolve_lexical_entry_path(
    root: &Path,
    normalized_rel: &str,
) -> Result<PathBuf, String> {
    let mut target = root.to_path_buf();
    if !normalized_rel.is_empty() {
        for part in normalized_rel.split('/') {
            if part.is_empty() || part == "." {
                continue;
            }
            if part == ".." {
                return Err("Path traversal is not allowed.".to_owned());
            }
            target.push(part);
        }
    }
    Ok(target)
}

pub(super) fn resolve_contained_existing_path(
    root: &Path,
    relative: &str,
) -> Result<PathBuf, String> {
    let normalized = normalize_project_relative_path(relative)?;
    let canonical_root = fs::canonicalize(root)
        .map_err(|err| format!("Failed to resolve project root {}: {err}", root.display()))?;
    if normalized.is_empty() {
        return Ok(canonical_root);
    }
    let lexical = resolve_lexical_entry_path(&canonical_root, &normalized)?;
    let canonical_target = fs::canonicalize(&lexical)
        .map_err(|err| format!("Failed to resolve path {relative}: {err}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Path escapes the project root.".to_owned());
    }
    Ok(canonical_target)
}

pub(super) fn assert_safe_mutation_path(
    root: &Path,
    normalized_rel: &str,
    include_target: bool,
) -> Result<(PathBuf, PathBuf), String> {
    let canonical_root = fs::canonicalize(root)
        .map_err(|err| format!("Failed to resolve project root {}: {err}", root.display()))?;
    let parts: Vec<&str> = normalized_rel
        .split('/')
        .filter(|p| !p.is_empty())
        .collect();
    let check_len = if include_target {
        parts.len()
    } else {
        parts.len().saturating_sub(1)
    };
    let mut current = canonical_root.clone();
    for (idx, part) in parts.iter().enumerate() {
        current.push(part);
        if idx < check_len {
            match fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(
                            "Symbolic links are not allowed for project mutations.".to_owned()
                        );
                    }
                    let deepest_existing = fs::canonicalize(&current)
                        .map_err(|err| format!("Failed to resolve path: {err}"))?;
                    if !deepest_existing.starts_with(&canonical_root) {
                        return Err("Path escapes the project root.".to_owned());
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
                Err(err) => return Err(format!("Failed to inspect path: {err}")),
            }
        }
    }
    let lexical = resolve_lexical_entry_path(&canonical_root, normalized_rel)?;
    Ok((canonical_root, lexical))
}

pub(super) fn validate_entry_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Name cannot be empty.".to_owned());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("Name cannot contain path separators.".to_owned());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("Invalid name.".to_owned());
    }
    Ok(trimmed.to_owned())
}

pub(super) fn sanitize_worktree_branch_name(branch: &str) -> String {
    let stripped = branch.strip_prefix("origin/").unwrap_or(branch);
    let replaced = stripped.replace('/', "-");
    let mut out = String::with_capacity(replaced.len());
    let mut prev_dash = false;
    for ch in replaced.chars() {
        let mapped = if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            ch
        } else {
            '-'
        };
        if mapped == '-' {
            if !prev_dash {
                out.push('-');
            }
            prev_dash = true;
        } else {
            out.push(mapped);
            prev_dash = false;
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        "worktree".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub(super) fn sanitize_worktree_path_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut prev_dash = false;
    for ch in value.trim().chars() {
        let mapped = if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            ch
        } else {
            '-'
        };
        if mapped == '-' {
            if !prev_dash {
                out.push('-');
            }
            prev_dash = true;
        } else {
            out.push(mapped);
            prev_dash = false;
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        "project".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub(super) fn worktree_repo_dir_name(location: &ProjectLocation) -> String {
    let repo_name = sanitize_worktree_path_segment(&location.project_name());
    let digest = Sha256::digest(location.identity().as_bytes());
    let hex = digest
        .iter()
        .take(2)
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    format!("{repo_name}-{hex}")
}

pub(super) fn home_directory() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(profile);
        }
    }
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home);
    }
    PathBuf::from("/")
}

/// Where worktrees go when no setting names a folder. A WSL project keeps them
/// in the distro's own home, because the host's data folder is a Windows path.
pub(super) fn resolve_built_in_worktree_root(
    base_dir: &Path,
    location: &ProjectLocation,
) -> Result<PathBuf, String> {
    if let ProjectLocation::Wsl { distro, .. } = location {
        let home = crate::native_supervisor::mcp::resolve_wsl_home(distro)
            .ok_or_else(|| format!("Could not find the home folder in WSL distro {distro}."))?;
        return Ok(PathBuf::from(format!(
            "{}/.poracode/worktrees",
            home.trim_end_matches('/')
        )));
    }
    Ok(if base_dir.as_os_str().is_empty() {
        home_directory().join(".poracode").join("worktrees")
    } else {
        base_dir.join("worktrees")
    })
}

pub(super) fn compute_default_worktree_path(
    base_dir: &Path,
    location: &ProjectLocation,
    branch: &str,
    root_override: Option<&str>,
    omit_repo_dir: bool,
) -> Result<String, String> {
    let branch_dir = sanitize_worktree_branch_name(branch);
    let root = match root_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(root) => PathBuf::from(root),
        None => resolve_built_in_worktree_root(base_dir, location)?,
    };
    Ok(if location.is_wsl() {
        let root_str = to_forward_slash(&root.to_string_lossy());
        let root_trimmed = root_str.trim_end_matches('/');
        if omit_repo_dir {
            format!("{root_trimmed}/{branch_dir}")
        } else {
            format!(
                "{root_trimmed}/{}/{}",
                worktree_repo_dir_name(location),
                branch_dir
            )
        }
    } else if omit_repo_dir {
        root.join(branch_dir).to_string_lossy().into_owned()
    } else {
        root.join(worktree_repo_dir_name(location))
            .join(branch_dir)
            .to_string_lossy()
            .into_owned()
    })
}

pub(super) fn normalize_worktree_path(location: &ProjectLocation, path: &str) -> String {
    if location.is_wsl() {
        return path.to_owned();
    }
    lexical_normalize(path).to_lowercase()
}

pub(super) fn lexical_normalize(path: &str) -> String {
    let forward = to_forward_slash(path);
    let (prefix, rest) = if let Some(rest) = forward.strip_prefix("//?/UNC/") {
        ("//?/UNC/", rest)
    } else if let Some(rest) = forward.strip_prefix("//?/") {
        ("//?/", rest)
    } else if let Some(rest) = forward.strip_prefix("//") {
        ("//", rest)
    } else if let Some(rest) = forward.strip_prefix('/') {
        ("/", rest)
    } else {
        ("", forward.as_str())
    };
    let mut parts: Vec<&str> = Vec::new();
    let rooted = !prefix.is_empty() || rest.as_bytes().get(1) == Some(&b':');
    let protected = if prefix == "//" || prefix == "//?/UNC/" {
        2
    } else if rooted && (rest.as_bytes().get(1) == Some(&b':')) {
        1
    } else {
        0
    };
    for seg in rest.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.len() > protected && parts.last().copied() != Some("..") {
                parts.pop();
            } else if !rooted {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    let joined = parts.join("/");
    if joined.is_empty() {
        if prefix.is_empty() {
            ".".to_owned()
        } else {
            prefix.to_owned()
        }
    } else if protected == 1 && parts.len() == 1 {
        format!("{prefix}{joined}/")
    } else {
        format!("{prefix}{joined}")
    }
}

pub(super) fn resolve_cloned_project_path(parent: &ProjectLocation, name: &str) -> String {
    match parent {
        ProjectLocation::Posix { path, .. } => {
            format!("{}/{}", path.trim_end_matches('/'), name)
        }
        ProjectLocation::Windows { path, .. } => {
            format!("{}\\{}", path.trim_end_matches(['\\', '/']), name)
        }
        ProjectLocation::Wsl { unc_path, .. } => {
            format!("{}\\{}", unc_path.trim_end_matches(['\\', '/']), name)
        }
    }
}

pub(super) fn is_valid_git_branch_name(branch: &str) -> bool {
    if branch.is_empty() || branch == "@" || branch == "HEAD" || branch.starts_with('-') {
        return false;
    }
    if branch.starts_with('/') || branch.ends_with('/') || branch.ends_with('.') {
        return false;
    }
    if branch.contains("//") || branch.contains("..") || branch.contains("@{") {
        return false;
    }
    for ch in branch.chars() {
        let code = ch as u32;
        if code <= 32 || code == 127 {
            return false;
        }
        if matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\') {
            return false;
        }
    }
    branch
        .split('/')
        .all(|seg| !seg.is_empty() && !seg.starts_with('.') && !seg.ends_with(".lock"))
}

pub(super) fn is_full_commit_oid(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn is_valid_git_revision(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && !value.starts_with('-')
        && !value.chars().any(char::is_whitespace)
}

pub(super) fn is_valid_transfer_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (8..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}
