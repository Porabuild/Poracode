//! Bounded native discovery for Pi's on-disk session index.
use super::scanner_file::{is_reparse_point, open_regular_file};
use serde_json::{Value, json};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_PATH_UNITS: usize = 32 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_TOTAL_HEADER_BYTES: usize = 64 * 1024 * 1024;
const MAX_SCAN_ENTRIES: usize = 100_000;
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

struct Session {
    id: String,
    path: String,
    mtime_ms: f64,
}

/// List direct `*.jsonl` session files in Pi's `<root>/<cwd-slug>` layout.
/// A malformed or inaccessible individual entry is skipped so concurrent Pi
/// writes can be retried by the next session discovery pass.
pub(super) fn list_sessions(root: &str, cwd: &str) -> Result<Value, String> {
    let root = parse_absolute_path(root, "Pi session root")?;
    let _cwd_path = parse_absolute_path(cwd, "Pi project cwd")?;
    let mut sessions = Vec::new();
    let mut scanned = 0usize;
    let mut header_budget = 0usize;

    let groups = match fs::read_dir(&root) {
        Ok(groups) => groups,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"sessions": []}));
        }
        Err(_) => return Ok(json!({"sessions": []})),
    };
    for group in groups {
        let Ok(group) = group else { continue };
        scanned = scanned
            .checked_add(1)
            .ok_or("Pi session scan exceeded its entry limit")?;
        if scanned > MAX_SCAN_ENTRIES {
            return Err("Pi session scan exceeded its entry limit".into());
        }
        let group_path = group.path();
        if !group
            .metadata()
            .is_ok_and(|metadata| metadata.is_dir() && !is_reparse_point(&metadata))
        {
            continue;
        }
        let Ok(files) = fs::read_dir(&group_path) else {
            continue;
        };
        for file_entry in files {
            let Ok(file_entry) = file_entry else { continue };
            scanned = scanned
                .checked_add(1)
                .ok_or("Pi session scan exceeded its entry limit")?;
            if scanned > MAX_SCAN_ENTRIES {
                return Err("Pi session scan exceeded its entry limit".into());
            }
            let path = file_entry.path();
            if path.extension().and_then(|extension| extension.to_str()) != Some("jsonl") {
                continue;
            }
            if header_budget.saturating_add(MAX_HEADER_BYTES) > MAX_TOTAL_HEADER_BYTES {
                return Err("Pi session metadata scan exceeded its byte limit".into());
            }
            header_budget += MAX_HEADER_BYTES;
            let Some((id, session_cwd)) = read_session_header(&path) else {
                continue;
            };
            if session_cwd != cwd {
                continue;
            }
            let Ok(metadata) = file_entry.metadata() else {
                continue;
            };
            let mtime_ms = metadata
                .modified()
                .ok()
                .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
                .map_or(0.0, |duration| duration.as_secs_f64() * 1000.0);
            sessions.push(Session {
                id,
                path: path.to_string_lossy().into_owned(),
                mtime_ms,
            });
        }
    }

    build_response(sessions)
}

fn build_response(mut sessions: Vec<Session>) -> Result<Value, String> {
    sessions.sort_by(|left, right| {
        right
            .mtime_ms
            .total_cmp(&left.mtime_ms)
            .then_with(|| left.path.cmp(&right.path))
    });
    let sessions = sessions
        .into_iter()
        .map(|session| {
            json!({
                "id": session.id,
                "path": session.path,
                "mtimeMs": session.mtime_ms,
            })
        })
        .collect::<Vec<_>>();
    let response = json!({"sessions": sessions});
    let encoded = serde_json::to_vec(&response).map_err(|_| "Pi session response is invalid")?;
    if encoded.len() > MAX_RESPONSE_BYTES {
        return Err("Pi session response exceeded its byte limit".into());
    }
    Ok(response)
}

fn parse_absolute_path(value: &str, label: &str) -> Result<PathBuf, String> {
    if value.is_empty() || value.contains('\0') || value.encode_utf16().count() > MAX_PATH_UNITS {
        return Err(format!("invalid {label}"));
    }
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err(format!("invalid {label}"));
    }
    Ok(path)
}

fn read_session_header(path: &Path) -> Option<(String, String)> {
    let mut file = open_regular_file(path).ok()?;
    let mut bytes = Vec::with_capacity(MAX_HEADER_BYTES);
    file.by_ref()
        .take(MAX_HEADER_BYTES as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    let newline = bytes
        .iter()
        .position(|byte| *byte == b'\n')
        .unwrap_or(bytes.len());
    let header: Value = serde_json::from_slice(&bytes[..newline]).ok()?;
    if header["type"] != "session" {
        return None;
    }
    Some((
        header["id"].as_str()?.to_owned(),
        header["cwd"].as_str()?.to_owned(),
    ))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn lists_matching_session_headers_sorted_by_modification_time() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let repo_dir = temp.path().join("repo");
        let other_dir = temp.path().join("elsewhere");
        let repo_cwd = repo_dir.to_str().ok_or("repo path is not utf8")?;
        let other_cwd = other_dir.to_str().ok_or("other path is not utf8")?;
        let root = temp.path().join("sessions");
        let group = root.join("project-slug");
        fs::create_dir_all(&group).map_err(|error| error.to_string())?;
        let older = group.join("older.jsonl");
        let newer = group.join("newer.jsonl");
        fs::write(
            &older,
            format!(
                "{}\n",
                json!({"type": "session", "id": "old", "cwd": repo_cwd})
            ),
        )
        .map_err(|error| error.to_string())?;
        fs::write(
            &newer,
            format!(
                "{}\n",
                json!({"type": "session", "id": "new", "cwd": repo_cwd})
            ),
        )
        .map_err(|error| error.to_string())?;
        let other = group.join("other.jsonl");
        fs::write(
            &other,
            format!(
                "{}\n",
                json!({"type": "session", "id": "other", "cwd": other_cwd})
            ),
        )
        .map_err(|error| error.to_string())?;
        let malformed = group.join("malformed.jsonl");
        fs::write(&malformed, "not-json\n").map_err(|error| error.to_string())?;
        let non_session = group.join("event.jsonl");
        fs::write(&non_session, "{\"type\":\"message\"}\n").map_err(|error| error.to_string())?;
        let output = list_sessions(root.to_str().ok_or("root path is not utf8")?, repo_cwd)?;
        let rows = output["sessions"].as_array().ok_or("sessions missing")?;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], "new");
        assert_eq!(rows[1]["id"], "old");
        assert_eq!(rows[0]["path"], newer.to_string_lossy().as_ref());
        Ok(())
    }

    #[test]
    fn bounds_headers_and_rejects_invalid_paths() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let repo_dir = temp.path().join("repo");
        let repo_cwd = repo_dir.to_str().ok_or("repo path is not utf8")?;
        let root = temp.path().join("sessions");
        let group = root.join("slug");
        fs::create_dir_all(&group).map_err(|error| error.to_string())?;
        fs::write(
            group.join("large.jsonl"),
            format!(
                "{{\"type\":\"session\",\"id\":\"{}",
                "x".repeat(MAX_HEADER_BYTES)
            ),
        )
        .map_err(|error| error.to_string())?;
        let output = list_sessions(root.to_str().ok_or("root path is not utf8")?, repo_cwd)?;
        assert_eq!(output["sessions"].as_array().map(Vec::len), Some(0));
        assert!(list_sessions("relative", repo_cwd).is_err());
        assert!(list_sessions(root.to_str().ok_or("root path is not utf8")?, "relative").is_err());
        Ok(())
    }

    #[test]
    fn rejects_responses_over_the_transport_budget() {
        let sessions = (0..300)
            .map(|index| Session {
                id: index.to_string(),
                path: format!("/{}", "p".repeat(MAX_PATH_UNITS)),
                mtime_ms: index as f64,
            })
            .collect();
        assert_eq!(
            build_response(sessions),
            Err("Pi session response exceeded its byte limit".into())
        );
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinked_session_files() -> Result<(), String> {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let root = temp.path().join("sessions");
        let group = root.join("slug");
        fs::create_dir_all(&group).map_err(|error| error.to_string())?;
        let outside = temp.path().join("outside.jsonl");
        fs::write(
            &outside,
            "{\"type\":\"session\",\"id\":\"link\",\"cwd\":\"/repo\"}\n",
        )
        .map_err(|error| error.to_string())?;
        symlink(outside, group.join("linked.jsonl")).map_err(|error| error.to_string())?;
        let output = list_sessions(root.to_str().ok_or("root path is not utf8")?, "/repo")?;
        assert_eq!(output["sessions"].as_array().map(Vec::len), Some(0));
        Ok(())
    }
}
