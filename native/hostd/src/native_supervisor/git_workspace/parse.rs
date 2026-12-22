//! Parsers for git output.

use super::*;

// ---------------------------------------------------------------------------
// Git Status & Diff Parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitRemoteInfo {
    pub(super) url: String,
    pub(super) platform: String,
    pub(super) owner: String,
    pub(super) repo: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitFileChange {
    pub(super) path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) old_path: Option<String>,
    pub(super) status: String,
    pub(super) staged: bool,
    pub(super) insertions: usize,
    pub(super) deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitRemoteFetchProblem {
    pub(super) remote: String,
    pub(super) message: String,
    pub(super) failed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitStatusResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) detail: Option<String>,
    pub(super) is_repo: bool,
    pub(super) branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) head_sha: Option<String>,
    pub(super) tracking: String,
    pub(super) has_remote: bool,
    pub(super) remote_info: Option<GitRemoteInfo>,
    pub(super) ahead: usize,
    pub(super) behind: usize,
    pub(super) staged: Vec<GitFileChange>,
    pub(super) unstaged: Vec<GitFileChange>,
    pub(super) total_insertions: usize,
    pub(super) total_deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) merge_in_progress: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) merge_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) conflict_files: Option<Vec<GitFileChange>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) remote_fetch_problem: Option<GitRemoteFetchProblem>,
}

pub(super) struct ParsedPorcelainStatus {
    pub(super) branch: String,
    pub(super) head_sha: String,
    pub(super) tracking: String,
    pub(super) ahead: usize,
    pub(super) behind: usize,
    pub(super) staged: Vec<GitFileChange>,
    pub(super) unstaged: Vec<GitFileChange>,
    pub(super) conflict_files: Vec<String>,
    pub(super) merge_in_progress: bool,
}

#[derive(Debug, Clone)]
pub(super) struct DiffStatEntry {
    pub(super) path: String,
    pub(super) insertions: usize,
    pub(super) deletions: usize,
}

pub(super) fn unquote_git_path(raw: &str) -> String {
    if raw.len() < 2 || !raw.starts_with('"') || !raw.ends_with('"') {
        return raw.to_owned();
    }
    let body = &raw[1..raw.len() - 1];
    let bytes = body.as_bytes();
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let mut octal_len = 0usize;
            let mut octal_val: u32 = 0;
            while octal_len < 3 && i + 1 + octal_len < bytes.len() {
                let b = bytes[i + 1 + octal_len];
                if (b'0'..=b'7').contains(&b) {
                    octal_val = octal_val * 8 + u32::from(b - b'0');
                    octal_len += 1;
                } else {
                    break;
                }
            }
            if octal_len > 0 {
                out.push((octal_val & 0xFF) as u8);
                i += 1 + octal_len;
                continue;
            }
            let rest = &body[i + 1..];
            if let Some(ch) = rest.chars().next() {
                match ch {
                    'n' => out.push(b'\n'),
                    'r' => out.push(b'\r'),
                    't' => out.push(b'\t'),
                    '"' => out.push(b'"'),
                    '\\' => out.push(b'\\'),
                    other => {
                        let mut buf = [0u8; 4];
                        out.extend_from_slice(other.encode_utf8(&mut buf).as_bytes());
                    }
                }
                i += 1 + ch.len_utf8();
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(super) fn parse_status_porcelain_v2(output: &str) -> ParsedPorcelainStatus {
    let mut branch = String::new();
    let mut head_sha = String::new();
    let mut tracking = String::new();
    let mut ahead = 0usize;
    let mut behind = 0usize;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut conflict_files = Vec::new();
    let mut merge_in_progress = false;

    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("# ") {
            if let Some(oid) = rest.strip_prefix("branch.oid ") {
                let trimmed = oid.trim();
                if trimmed != "(initial)" {
                    head_sha = trimmed.to_owned();
                }
            } else if let Some(head) = rest.strip_prefix("branch.head ") {
                branch = head.trim().to_owned();
            } else if let Some(up) = rest.strip_prefix("branch.upstream ") {
                tracking = up.trim().to_owned();
            } else if let Some(ab) = rest.strip_prefix("branch.ab ") {
                let mut parts = ab.split_whitespace();
                if let (Some(a), Some(b)) = (parts.next(), parts.next()) {
                    ahead = a
                        .strip_prefix('+')
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    behind = b
                        .strip_prefix('-')
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                }
            }
            continue;
        }

        if line.starts_with("u ") {
            merge_in_progress = true;
            let parts: Vec<&str> = line.split(' ').collect();
            if parts.len() > 10 {
                let path = to_forward_slash(&unquote_git_path(&parts[10..].join(" ")));
                conflict_files.push(path);
            }
            continue;
        }

        if let Some(raw_path) = line.strip_prefix("? ") {
            unstaged.push(GitFileChange {
                path: to_forward_slash(&unquote_git_path(raw_path)),
                old_path: None,
                status: "?".to_owned(),
                staged: false,
                insertions: 0,
                deletions: 0,
            });
            continue;
        }

        let kind = line.as_bytes().first().copied();
        if kind != Some(b'1') && kind != Some(b'2') {
            continue;
        }
        let mut tab_parts = line.splitn(2, '\t');
        let head_part = tab_parts.next().unwrap_or("");
        let old_part = tab_parts.next();
        let fields: Vec<&str> = head_part.split(' ').collect();
        let Some(xy) = fields.get(1) else {
            continue;
        };
        let xy_bytes = xy.as_bytes();
        if xy_bytes.len() < 2 {
            continue;
        }
        let index_status = xy_bytes[0] as char;
        let worktree_status = xy_bytes[1] as char;
        let path_start = if kind == Some(b'2') { 9 } else { 8 };
        if fields.len() <= path_start {
            continue;
        }
        let path = to_forward_slash(&unquote_git_path(&fields[path_start..].join(" ")));
        let old_path = if kind == Some(b'2') {
            old_part.map(|p| to_forward_slash(&unquote_git_path(p)))
        } else {
            None
        };

        if index_status != '.' {
            staged.push(GitFileChange {
                path: path.clone(),
                old_path: old_path.clone(),
                status: index_status.to_string(),
                staged: true,
                insertions: 0,
                deletions: 0,
            });
        }
        if worktree_status != '.' {
            unstaged.push(GitFileChange {
                path,
                old_path,
                status: worktree_status.to_string(),
                staged: false,
                insertions: 0,
                deletions: 0,
            });
        }
    }

    ParsedPorcelainStatus {
        branch,
        head_sha,
        tracking,
        ahead,
        behind,
        staged,
        unstaged,
        conflict_files,
        merge_in_progress,
    }
}

pub(super) fn resolve_numstat_rename_path(raw_path: &str) -> String {
    if let Some(arrow) = raw_path.find(" => ")
        && !raw_path.contains('{')
    {
        return unquote_git_path(&raw_path[arrow + 4..]);
    }
    let decoded = unquote_git_path(raw_path);
    if let Some(brace_start) = decoded.find('{')
        && let Some(rel_end) = decoded[brace_start..].find('}')
        && let Some(rel_arrow) = decoded[brace_start..brace_start + rel_end].find(" => ")
    {
        let brace_end = brace_start + rel_end;
        let arrow = brace_start + rel_arrow;
        let prefix = &decoded[..brace_start];
        let suffix = &decoded[brace_end + 1..];
        let new_inner = &decoded[arrow + 4..brace_end];
        let combined = format!("{prefix}{new_inner}{suffix}");
        let mut collapsed = String::with_capacity(combined.len());
        let mut prev_slash = false;
        for ch in combined.chars() {
            if ch == '/' {
                if !prev_slash {
                    collapsed.push('/');
                }
                prev_slash = true;
            } else {
                collapsed.push(ch);
                prev_slash = false;
            }
        }
        return collapsed;
    }
    decoded
}

pub(super) fn parse_diff_numstat(output: &str) -> Vec<DiffStatEntry> {
    let mut entries = Vec::new();
    for raw_line in output.trim().lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(3, '\t');
        let (Some(ins_raw), Some(del_raw), Some(raw_path)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if raw_path.is_empty() {
            continue;
        }
        entries.push(DiffStatEntry {
            path: to_forward_slash(&resolve_numstat_rename_path(raw_path)),
            insertions: ins_raw.parse::<usize>().unwrap_or(0),
            deletions: del_raw.parse::<usize>().unwrap_or(0),
        });
    }
    entries
}

pub(super) fn apply_numstat_to_side(
    files: Vec<GitFileChange>,
    numstat: Option<&str>,
) -> Vec<GitFileChange> {
    let Some(raw) = numstat else {
        return files;
    };
    let stats: HashMap<String, DiffStatEntry> = parse_diff_numstat(raw)
        .into_iter()
        .map(|e| (e.path.clone(), e))
        .collect();
    let mut out = Vec::with_capacity(files.len());
    for mut file in files {
        if file.status == "?" {
            out.push(file);
            continue;
        }
        if let Some(stat) = stats.get(&file.path) {
            file.insertions = stat.insertions;
            file.deletions = stat.deletions;
            out.push(file);
        }
    }
    out
}

pub(super) fn apply_numstat_counts(
    parsed: &mut ParsedPorcelainStatus,
    staged_numstat: Option<&str>,
    unstaged_numstat: Option<&str>,
) {
    let staged = std::mem::take(&mut parsed.staged);
    let unstaged = std::mem::take(&mut parsed.unstaged);
    parsed.staged = apply_numstat_to_side(staged, staged_numstat);
    parsed.unstaged = apply_numstat_to_side(unstaged, unstaged_numstat);
}

pub(super) fn sum_change_totals(parsed: &ParsedPorcelainStatus) -> (usize, usize) {
    let ins = parsed
        .staged
        .iter()
        .chain(parsed.unstaged.iter())
        .map(|f| f.insertions)
        .sum();
    let del = parsed
        .staged
        .iter()
        .chain(parsed.unstaged.iter())
        .map(|f| f.deletions)
        .sum();
    (ins, del)
}

pub(super) fn percent_decode_segment(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(super) fn parse_scp_remote(value: &str) -> Option<(&str, &str)> {
    let without_user = match value.find('@') {
        Some(at) => {
            let before_colon = value.find(':')?;
            if at < before_colon && !value[..at].contains('/') {
                &value[at + 1..]
            } else {
                value
            }
        }
        None => value,
    };
    let colon = without_user.find(':')?;
    let host = &without_user[..colon];
    let path = &without_user[colon + 1..];
    if host.is_empty() || host.contains('/') || path.is_empty() {
        return None;
    }
    Some((host, path))
}

pub(super) fn parse_forge_remote(value: &str) -> Option<ForgeRemote> {
    let trimmed = value.trim();
    let candidate = if trimmed.contains("://") {
        trimmed.to_owned()
    } else if let Some((host, path)) = parse_scp_remote(trimmed) {
        format!("ssh://{host}/{path}")
    } else {
        return None;
    };
    let url = url::Url::parse(&candidate).ok()?;
    if !matches!(url.scheme(), "https" | "http" | "ssh") {
        return None;
    }
    let hostname = url.host_str()?;
    let raw_path = url.path().trim_matches('/');
    let stripped_git = raw_path.strip_suffix(".git").unwrap_or(raw_path);
    let parts: Vec<String> = stripped_git
        .split('/')
        .map(percent_decode_segment)
        .collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || p == "." || p == ".." || p.contains(['\\', '\0', '\r', '\n', '/']))
    {
        return None;
    }
    if hostname == "ssh.dev.azure.com" && parts.len() == 4 && parts[0] == "v3" {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", parts[1]),
            path: format!("{}/{}", parts[2], parts[3]),
        });
    }
    if hostname == "dev.azure.com" && parts.len() == 4 && parts[2] == "_git" {
        return Some(ForgeRemote {
            host: format!("https://dev.azure.com/{}", parts[0]),
            path: format!("{}/{}", parts[1], parts[3]),
        });
    }
    if hostname.ends_with(".visualstudio.com")
        && let Some(idx) = parts.iter().position(|p| p == "_git")
        && idx >= 1
        && idx + 1 < parts.len()
    {
        let host_with_port = match url.port() {
            Some(p) => format!("{hostname}:{p}"),
            None => hostname.to_owned(),
        };
        return Some(ForgeRemote {
            host: format!("https://{host_with_port}"),
            path: format!("{}/{}", parts[idx - 1], parts[idx + 1]),
        });
    }
    if parts.len() < 2 {
        return None;
    }
    let host_part = if url.scheme() == "ssh" {
        hostname.to_owned()
    } else {
        match url.port() {
            Some(p) => format!("{hostname}:{p}"),
            None => hostname.to_owned(),
        }
    };
    Some(ForgeRemote {
        host: format!("https://{host_part}"),
        path: parts.join("/"),
    })
}

pub(super) fn detect_platform(hostname: &str) -> &'static str {
    let lower = hostname.to_lowercase();
    if lower == "github.com" || lower.contains("github") {
        "github"
    } else if lower == "gitlab.com" || lower.contains("gitlab") {
        "gitlab"
    } else if lower == "bitbucket.org" || lower.contains("bitbucket") {
        "bitbucket"
    } else {
        "unknown"
    }
}

pub(super) fn parse_remote_url(raw_url: &str) -> Option<GitRemoteInfo> {
    let parsed = parse_forge_remote(raw_url)?;
    let mut segments: Vec<&str> = parsed.path.split('/').collect();
    let repo = segments.pop()?.to_owned();
    let owner = segments.join("/");
    let hostname = url::Url::parse(&parsed.host)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .unwrap_or_default();
    Some(GitRemoteInfo {
        url: raw_url.to_owned(),
        platform: detect_platform(&hostname).to_owned(),
        owner,
        repo,
    })
}

pub(super) fn parse_remote_info(remote_output: &str) -> (bool, Option<GitRemoteInfo>) {
    let lines: Vec<&str> = remote_output
        .trim()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .collect();
    let has_remote = !lines.is_empty();
    let mut remote_info = None;
    if has_remote {
        let origin_line = lines
            .iter()
            .find(|l| l.starts_with("origin\t") && l.contains("(fetch)"))
            .or_else(|| lines.iter().find(|l| l.contains("(fetch)")));
        if let Some(line) = origin_line
            && let Some(tab) = line.find('\t')
        {
            let rest = &line[tab + 1..];
            if let Some(url_token) = rest.split_whitespace().next() {
                remote_info = parse_remote_url(url_token);
            }
        }
    }
    (has_remote, remote_info)
}

pub(super) fn strip_commit_message_comments(raw: &str) -> String {
    raw.lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

pub(super) fn is_non_repo_error(location: &ProjectLocation, err: &GitCommandError) -> bool {
    if is_git_admission_error(&err.message) {
        return false;
    }
    let combined = format!("{}\n{}", err.stderr, err.message);
    let lower = combined.to_lowercase();
    if lower.contains("not a git repository") || lower.contains("must be run in a work tree") {
        return true;
    }
    if err.stderr.trim().is_empty() && err.code == Some(128) {
        return true;
    }
    if !location.is_wsl() && !Path::new(&location.fs_path()).exists() {
        return true;
    }
    false
}

pub(super) fn redact_fetch_problem_message(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(1000));
    for token in raw.split_whitespace() {
        if !cleaned.is_empty() {
            cleaned.push(' ');
        }
        if let Ok(mut parsed) = url::Url::parse(token)
            && !parsed.username().is_empty()
        {
            let _ = parsed.set_username("redacted");
            let _ = parsed.set_password(None);
            cleaned.push_str(parsed.as_str());
            continue;
        }
        cleaned.push_str(token);
    }
    if cleaned.len() > 1000 {
        cleaned.truncate(1000);
    }
    cleaned
}

pub(super) fn now_iso_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis();
    format_unix_iso(secs, millis)
}

pub(super) fn format_unix_iso(secs: u64, millis: u32) -> String {
    // Civil date conversion from Unix days (Howard Hinnant's algorithm).
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub(super) fn split_combined_diff(raw: &str) -> Map<String, Value> {
    let mut map = Map::new();
    if raw.trim().is_empty() {
        return map;
    }
    let mut chunks: Vec<&str> = Vec::new();
    let mut start = 0usize;
    let bytes = raw.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        let at_line_start = idx == 0 || bytes[idx - 1] == b'\n';
        if at_line_start && raw[idx..].starts_with("diff --git ") {
            if idx > start {
                chunks.push(&raw[start..idx]);
            }
            start = idx;
        }
        idx += 1;
    }
    if start < raw.len() {
        chunks.push(&raw[start..]);
    }
    for chunk in chunks {
        if chunk.trim().is_empty() {
            continue;
        }
        if let Some(first_line) = chunk.lines().next()
            && let Some(path) = extract_b_path_from_diff_header(first_line)
        {
            map.insert(to_forward_slash(&path), Value::String(chunk.to_owned()));
        }
    }
    map
}

pub(super) fn extract_b_path_from_diff_header(line: &str) -> Option<String> {
    let rest = line.strip_prefix("diff --git ")?;
    if rest.starts_with('"') {
        let mut escaped = false;
        let mut end_first = None;
        for (idx, ch) in rest.char_indices().skip(1) {
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                end_first = Some(idx);
                break;
            }
        }
        let end = end_first?;
        let after = rest[end + 1..].trim_start();
        let unquoted = unquote_git_path(after);
        return Some(unquoted.strip_prefix("b/").unwrap_or(&unquoted).to_owned());
    }
    if let Some(pos) = rest.rfind(" b/") {
        return Some(rest[pos + 3..].to_owned());
    }
    None
}

// ---------------------------------------------------------------------------
// Core Git Status, Diff, Stage, Commit, Branches, Remotes, Sync & Merge
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitBranchInfo {
    pub(super) name: String,
    pub(super) current: bool,
    pub(super) commit: String,
    pub(super) is_remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) remote: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitBranchListResult {
    pub(super) current: String,
    pub(super) branches: Vec<GitBranchInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) default_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitWorktreeInfo {
    pub(super) path: String,
    pub(super) branch: String,
    pub(super) commit: String,
    pub(super) is_main: bool,
}

pub(super) fn parse_branch_list_output(output: &str) -> GitBranchListResult {
    let mut current = String::new();
    let mut origin_default: Option<String> = None;
    let mut other_default: Option<String> = None;
    let mut has_origin = false;
    let mut branches = Vec::new();

    for raw_line in output.trim().lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        let ref_name = parts.first().copied().unwrap_or("");
        let commit = parts.get(1).copied().unwrap_or("").to_owned();
        let is_current = parts.get(2).copied() == Some("*");
        let symref = parts.get(3).copied().unwrap_or("").trim();

        if ref_name.starts_with("refs/remotes/origin/") {
            has_origin = true;
        }
        if ref_name.ends_with("/HEAD") {
            if let Some(target) = symref.strip_prefix("refs/remotes/")
                && !target.is_empty()
            {
                if ref_name == "refs/remotes/origin/HEAD" {
                    origin_default = Some(target.to_owned());
                } else if other_default.is_none() {
                    other_default = Some(target.to_owned());
                }
            }
            continue;
        }

        let is_remote = ref_name.starts_with("refs/remotes/");
        let mut remote = None;
        let name = if is_remote {
            let trimmed = ref_name.strip_prefix("refs/remotes/").unwrap_or(ref_name);
            if let Some(slash) = trimmed.find('/') {
                remote = Some(trimmed[..slash].to_owned());
                trimmed[slash + 1..].to_owned()
            } else {
                trimmed.to_owned()
            }
        } else {
            ref_name
                .strip_prefix("refs/heads/")
                .unwrap_or(ref_name)
                .to_owned()
        };

        if is_current {
            current = name.clone();
        }
        branches.push(GitBranchInfo {
            name,
            current: is_current,
            commit,
            is_remote,
            remote,
        });
    }

    let default_branch = origin_default.or(if has_origin { None } else { other_default });
    GitBranchListResult {
        current,
        branches,
        default_branch,
    }
}

pub(super) fn normalize_worktree_listed_path(raw_path: &str, location: &ProjectLocation) -> String {
    match location {
        ProjectLocation::Wsl { .. } => raw_path.to_owned(),
        ProjectLocation::Windows { .. } => raw_path.replace('/', "\\"),
        ProjectLocation::Posix { .. } => lexical_normalize(raw_path),
    }
}

pub(super) fn parse_worktree_list_output(
    raw: &str,
    location: &ProjectLocation,
) -> Vec<GitWorktreeInfo> {
    let mut worktrees = Vec::new();
    let normalized = raw.replace("\r\n", "\n");
    for block in normalized.split("\n\n") {
        let block = block.trim();
        if block.is_empty() {
            continue;
        }
        let mut path = String::new();
        let mut commit = String::new();
        let mut branch = String::new();
        for line in block.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                path = normalize_worktree_listed_path(p, location);
            } else if let Some(h) = line.strip_prefix("HEAD ") {
                commit = h.to_owned();
            } else if let Some(b) = line.strip_prefix("branch ") {
                branch = b.strip_prefix("refs/heads/").unwrap_or(b).to_owned();
            }
        }
        if !path.is_empty() {
            let is_main = worktrees.is_empty();
            worktrees.push(GitWorktreeInfo {
                path,
                branch,
                commit,
                is_main,
            });
        }
    }
    worktrees
}

pub(super) fn extract_conflict_files(detail: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in detail.lines() {
        if !line.contains("CONFLICT") {
            continue;
        }
        if let Some(colon) = line.find(':') {
            let after = line[colon + 1..].trim();
            let path = after
                .strip_prefix("Merge conflict in ")
                .unwrap_or(after)
                .trim();
            if !path.is_empty() {
                out.push(path.to_owned());
            }
        }
    }
    out
}

pub(super) fn extract_commit_hash_from_output(output: &str) -> String {
    for line in output.lines() {
        if let Some(open) = line.find('[')
            && let Some(rel_close) = line[open + 1..].find(']')
        {
            let inner = &line[open + 1..open + 1 + rel_close];
            if let Some(last_tok) = inner.split_whitespace().last()
                && !last_tok.is_empty()
                && last_tok.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return last_tok.to_owned();
            }
        }
    }
    String::new()
}

pub(super) fn is_missing_git_identity_error(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("identity unknown")
        || lower.contains("unable to auto-detect email")
        || lower.contains("empty ident name")
        || lower.contains("no name was given")
        || lower.contains("no email was given")
}
