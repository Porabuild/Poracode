//! Status cache codec, per-provider compatibility policies, future-version
//! write protection, and atomic file persistence.
//!
//! Mirrors `src/shared/agentStatusCache.ts` and
//! `src/shared/agents/statusCachePolicies.ts`.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::native_supervisor::detection::providers::PROVIDER_STATUS_CACHE_POLICIES;

pub const STATUS_CACHE_VERSION: u32 = 96;
pub const MIN_COMPAT_STATUS_CACHE_VERSION: u32 = 67;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StatusCacheFile {
    pub version: u32,
    #[serde(default)]
    pub windows: Vec<Value>,
    #[serde(default)]
    pub wsl: Vec<Value>,
}

pub fn is_status_cache_entry_compatible(kind: &str, version: u32) -> bool {
    PROVIDER_STATUS_CACHE_POLICIES.iter().all(|policy| {
        let is_retired = policy
            .retired_kinds
            .iter()
            .any(|retired| kind == *retired || kind.starts_with(&format!("{retired}:")));
        if is_retired {
            return false;
        }
        let matches_kind = kind == policy.kind || kind.starts_with(&format!("{}:", policy.kind));
        !matches_kind || version >= policy.minimum_version
    })
}

pub fn status_cache_path_for(base_dir: &Path) -> PathBuf {
    base_dir.join("cache").join("agent-status-cache.json")
}

#[derive(Clone, Debug, PartialEq)]
pub struct DecodedStatusCache {
    pub windows: Vec<Value>,
    pub wsl: Vec<Value>,
    pub from_cache: bool,
    pub future_version: bool,
}

pub fn read_status_cache_at(base_dir: &Path) -> Option<DecodedStatusCache> {
    let text = fs::read_to_string(status_cache_path_for(base_dir)).ok()?;
    let raw: Value = serde_json::from_str(&text).ok()?;
    let version_u64 = raw.get("version").and_then(Value::as_u64)?;
    let version = u32::try_from(version_u64).unwrap_or(u32::MAX);
    if version > STATUS_CACHE_VERSION {
        return Some(DecodedStatusCache {
            windows: Vec::new(),
            wsl: Vec::new(),
            from_cache: false,
            future_version: true,
        });
    }
    if version < MIN_COMPAT_STATUS_CACHE_VERSION {
        return None;
    }
    let cache: StatusCacheFile = serde_json::from_value(raw).ok()?;
    let orig_w = cache.windows.len();
    let orig_l = cache.wsl.len();
    let windows: Vec<Value> = cache
        .windows
        .into_iter()
        .filter(|entry| {
            entry["envKind"].as_str() != Some("wsl")
                && entry["kind"]
                    .as_str()
                    .is_some_and(|k| is_status_cache_entry_compatible(k, cache.version))
        })
        .collect();
    let wsl: Vec<Value> = cache
        .wsl
        .into_iter()
        .filter(|entry| {
            let env_ok = matches!(entry["envKind"].as_str(), None | Some("wsl"));
            env_ok
                && entry["kind"]
                    .as_str()
                    .is_some_and(|k| is_status_cache_entry_compatible(k, cache.version))
        })
        .collect();
    let complete = windows.len() == orig_w && wsl.len() == orig_l;
    Some(DecodedStatusCache {
        windows,
        wsl,
        from_cache: complete,
        future_version: false,
    })
}

pub fn write_status_cache_atomic(base_dir: &Path, windows: &[Value], wsl: &[Value]) -> bool {
    let path = status_cache_path_for(base_dir);
    if let Ok(existing) = fs::read_to_string(&path)
        && let Ok(parsed) = serde_json::from_str::<Value>(&existing)
        && parsed["version"].as_u64() > Some(u64::from(STATUS_CACHE_VERSION))
    {
        return false;
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = StatusCacheFile {
        version: STATUS_CACHE_VERSION,
        windows: windows.to_vec(),
        wsl: wsl.to_vec(),
    };
    let Ok(encoded) = serde_json::to_string(&payload) else {
        return false;
    };
    let tmp_path = path.with_extension(format!("json.tmp.{}", uuid::Uuid::new_v4()));
    if fs::write(&tmp_path, encoded).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    for attempt in 0..3 {
        if fs::rename(&tmp_path, &path).is_ok() {
            return true;
        }
        if attempt < 2 {
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    }
    let _ = fs::remove_file(&tmp_path);
    false
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rechecks_login_commands_and_punctuated_versions_from_v94() {
        for kind in ["antigravity", "copilot"] {
            assert!(!is_status_cache_entry_compatible(kind, 94));
            assert!(is_status_cache_entry_compatible(kind, STATUS_CACHE_VERSION));
        }
        assert!(is_status_cache_entry_compatible("codex", 94));
    }

    #[test]
    fn rechecks_devin_collapsed_families_and_grouping_from_v95() {
        for kind in ["devin", "devin:work"] {
            assert!(!is_status_cache_entry_compatible(kind, 94));
            assert!(!is_status_cache_entry_compatible(kind, 95));
            assert!(is_status_cache_entry_compatible(kind, STATUS_CACHE_VERSION));
        }
        assert!(is_status_cache_entry_compatible("claude", 94));
        assert!(is_status_cache_entry_compatible("antigravity", 95));
        assert!(is_status_cache_entry_compatible("copilot", 95));
    }

    #[test]
    fn rechecks_outdated_catalogs_and_profiles_from_v93() {
        for kind in [
            "antigravity",
            "codex",
            "commandcode",
            "devin",
            "grok",
            "kimi",
            "qoder",
            "qwen",
        ] {
            assert!(!is_status_cache_entry_compatible(kind, 93));
            assert!(!is_status_cache_entry_compatible(
                &format!("{kind}:work"),
                93
            ));
            assert!(is_status_cache_entry_compatible(kind, STATUS_CACHE_VERSION));
        }
        assert!(is_status_cache_entry_compatible("claude", 93));
    }

    #[test]
    fn rejects_v91_and_retired_entries_and_filters_wsl() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = status_cache_path_for(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            serde_json::to_string(&json!({
                "version": 91,
                "windows": [
                    { "kind": "claude", "installed": true },
                    { "kind": "unaffected-custom", "installed": true },
                    { "kind": "cursor", "installed": true },
                    { "kind": "acp-generic:cursor", "installed": true },
                    { "kind": "acp-generic:antigravity-acp", "installed": true },
                    { "kind": "unaffected-custom", "envKind": "wsl", "installed": true }
                ],
                "wsl": [
                    { "kind": "codex", "envKind": "wsl", "installed": true },
                    { "kind": "unaffected-custom", "envKind": "wsl", "installed": true },
                    { "kind": "unaffected-custom", "envKind": "windows", "installed": true }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let decoded = read_status_cache_at(dir.path()).expect("decoded");
        assert!(!decoded.future_version);
        assert!(!decoded.from_cache);
        assert_eq!(decoded.windows.len(), 1);
        assert_eq!(decoded.windows[0]["kind"], "unaffected-custom");
        assert_eq!(decoded.wsl.len(), 1);
        assert_eq!(decoded.wsl[0]["kind"], "unaffected-custom");
        assert_eq!(decoded.wsl[0]["envKind"], "wsl");

        let prev_v92 = json!({
            "version": 92,
            "windows": [
                { "kind": "pi", "installed": false, "capabilities": { "models": [] } },
                { "kind": "claude", "installed": true, "capabilities": { "models": [] } },
                { "kind": "unaffected-custom", "installed": true, "capabilities": { "models": [] } }
            ],
            "wsl": [
                { "kind": "qwen", "installed": true, "envKind": "wsl", "capabilities": { "models": [] } },
                { "kind": "unaffected-custom", "installed": true, "envKind": "wsl", "capabilities": { "models": [] } }
            ]
        });
        fs::write(&path, serde_json::to_string(&prev_v92).unwrap()).unwrap();
        let decoded = read_status_cache_at(dir.path()).expect("decoded");
        assert!(!decoded.future_version);
        assert!(!decoded.from_cache);
        assert_eq!(decoded.windows.len(), 1);
        assert_eq!(decoded.windows[0]["kind"], "unaffected-custom");
        assert_eq!(decoded.wsl.len(), 1);
        assert_eq!(decoded.wsl[0]["kind"], "unaffected-custom");
        assert_eq!(decoded.wsl[0]["envKind"], "wsl");

        write_status_cache_atomic(
            dir.path(),
            &[json!({ "kind": "claude", "installed": true })],
            &[],
        );
        let decoded2 = read_status_cache_at(dir.path()).expect("decoded2");
        assert!(decoded2.from_cache);
        assert_eq!(decoded2.windows.len(), 1);
        assert_eq!(decoded2.windows[0]["kind"], "claude");
    }

    #[test]
    fn refuses_to_overwrite_future_cache_version_even_with_changed_schema() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = status_cache_path_for(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = serde_json::to_string(&json!({
            "version": STATUS_CACHE_VERSION + 5,
            "futurePayload": { "entries": [1, 2, 3] }
        }))
        .unwrap();
        fs::write(&path, &original).unwrap();

        let decoded = read_status_cache_at(dir.path()).expect("decoded");
        assert!(decoded.future_version);
        assert!(!decoded.from_cache);

        assert!(!write_status_cache_atomic(dir.path(), &[], &[]));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    }
}
