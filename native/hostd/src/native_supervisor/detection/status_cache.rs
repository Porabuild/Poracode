//! Status cache codec, per-provider compatibility policies, future-version
//! write protection, and atomic file persistence.
//!
//! Mirrors `src/shared/agentStatusCache.ts` and
//! `src/shared/agents/statusCachePolicies.ts`.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::native_supervisor::detection::providers::PROVIDER_STATUS_CACHE_POLICIES;

pub const STATUS_CACHE_VERSION: u32 = 100;
pub const MIN_COMPAT_STATUS_CACHE_VERSION: u32 = 67;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct BinaryStamp {
    path: PathBuf,
    size: u64,
    modified_ns: u128,
}

impl BinaryStamp {
    fn read(path: &Path) -> Option<Self> {
        let path = path.canonicalize().ok()?;
        if path.as_os_str().len() > 4096 || !path.is_file() {
            return None;
        }
        // A script or package-manager shim can stay unchanged across CLI upgrades.
        let mut file = fs::File::open(&path).ok()?;
        let mut magic = [0; 4];
        file.read_exact(&mut magic).ok()?;
        if !magic.starts_with(b"MZ")
            && !matches!(
                &magic,
                b"\x7fELF" | b"\xcf\xfa\xed\xfe" | b"\xca\xfe\xba\xbe"
            )
        {
            return None;
        }
        let meta = file.metadata().ok()?;
        Some(Self {
            path,
            size: meta.len(),
            modified_ns: meta
                .modified()
                .ok()?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_nanos(),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct VersionProbe {
    kind: String,
    binary: BinaryStamp,
    version: String,
    checked_ms: u128,
}

/// The versions one native sweep measured, with at most one result per agent kind.
#[derive(Default)]
pub(crate) struct StartupVersions {
    previous: Vec<VersionProbe>,
    /// Startup trusts a recent result without running the executable again.
    reuse_recent: bool,
    measured: Mutex<Vec<VersionProbe>>,
}

impl StartupVersions {
    pub(crate) fn load(base_dir: &Path) -> Self {
        Self {
            reuse_recent: true,
            ..Self::remembered(base_dir)
        }
    }

    /// Every probe runs; an earlier result only stands in for one that fails.
    pub(crate) fn remembered(base_dir: &Path) -> Self {
        let previous = read_status_cache_at(base_dir)
            .filter(|cache| cache.from_cache)
            .map(|cache| cache.versions)
            .unwrap_or_default();
        Self {
            previous,
            ..Self::default()
        }
    }

    pub(crate) fn probe(
        &self,
        kind: &str,
        path: &Path,
        now: u128,
        run: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        let Some(binary) = BinaryStamp::read(path) else {
            return run();
        };
        let known = self.previous.iter().find(|p| {
            p.kind == kind && p.binary == binary && p.version.len() <= 128 && !p.version.is_empty()
        });
        let recent = known.filter(|p| {
            self.reuse_recent
                && now
                    .checked_sub(p.checked_ms)
                    .is_some_and(|age| age < 15 * 60 * 1000)
        });
        let result = if let Some(hit) = recent {
            hit.clone()
        } else {
            let fresh = run();
            let unchanged = BinaryStamp::read(path).as_ref() == Some(&binary);
            match fresh {
                Some(version) if version.len() <= 128 && unchanged => VersionProbe {
                    kind: kind.to_owned(),
                    binary,
                    version,
                    checked_ms: now,
                },
                Some(version) => return Some(version),
                // A busy machine can miss the probe's deadline; the same file
                // still has the version it last reported.
                None => known.filter(|_| unchanged)?.clone(),
            }
        };
        let version = result.version.clone();
        self.measured
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(result);
        Some(version)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StatusCacheFile {
    pub version: u32,
    #[serde(default)]
    pub windows: Vec<Value>,
    #[serde(default)]
    pub wsl: Vec<Value>,
    // Optional native-only hints. Older writers omit them, and clients only see status rows.
    #[serde(
        default,
        rename = "nativeVersionProbesV1",
        skip_serializing_if = "Vec::is_empty"
    )]
    versions: Vec<VersionProbe>,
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
    versions: Vec<VersionProbe>,
}

pub fn read_status_cache_at(base_dir: &Path) -> Option<DecodedStatusCache> {
    read_status_cache_file(&status_cache_path_for(base_dir))
}

pub(crate) fn read_status_cache_file(path: &Path) -> Option<DecodedStatusCache> {
    let text = fs::read_to_string(path).ok()?;
    let raw: Value = serde_json::from_str(&text).ok()?;
    let version_u64 = raw.get("version").and_then(Value::as_u64)?;
    let version = u32::try_from(version_u64).unwrap_or(u32::MAX);
    if version > STATUS_CACHE_VERSION {
        return Some(DecodedStatusCache {
            windows: Vec::new(),
            wsl: Vec::new(),
            from_cache: false,
            future_version: true,
            versions: Vec::new(),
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
        versions: if version == STATUS_CACHE_VERSION {
            cache.versions
        } else {
            Vec::new()
        },
    })
}

pub fn write_status_cache_atomic(base_dir: &Path, windows: &[Value], wsl: &[Value]) -> bool {
    write_status_cache_with_versions(base_dir, windows, wsl, Some(&StartupVersions::default()))
}

pub(crate) fn write_status_cache_with_versions(
    base_dir: &Path,
    windows: &[Value],
    wsl: &[Value],
    versions: Option<&StartupVersions>,
) -> bool {
    let path = status_cache_path_for(base_dir);
    let existing = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let version = existing.as_ref().and_then(|v| v["version"].as_u64());
    if version > Some(u64::from(STATUS_CACHE_VERSION)) {
        return false;
    }
    let mut kept: Vec<VersionProbe> = existing
        .filter(|_| version == Some(u64::from(STATUS_CACHE_VERSION)))
        .and_then(|mut cache| {
            serde_json::from_value(cache.get_mut("nativeVersionProbesV1")?.take()).ok()
        })
        .unwrap_or_default();
    // A WSL-only sweep must preserve the latest native sweep, including its original
    // timestamps. A scoped or partly failed sweep keeps what it did not measure.
    let versions = match versions {
        Some(sweep) => {
            let mut measured = sweep
                .measured
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            kept.retain(|old| {
                !measured.iter().any(|new| new.kind == old.kind)
                    && windows
                        .iter()
                        .any(|row| row["kind"].as_str() == Some(old.kind.as_str()))
            });
            measured.append(&mut kept);
            measured
        }
        None => kept,
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = StatusCacheFile {
        version: STATUS_CACHE_VERSION,
        windows: windows.to_vec(),
        wsl: wsl.to_vec(),
        versions,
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
        assert!(is_status_cache_entry_compatible("opencode", 94));
        assert!(is_status_cache_entry_compatible("copilot", 95));
    }

    #[test]
    fn rechecks_antigravity_runtime_versions_from_v98() {
        assert!(!is_status_cache_entry_compatible("antigravity", 98));
        assert!(!is_status_cache_entry_compatible("antigravity", 99));
        assert!(is_status_cache_entry_compatible(
            "antigravity",
            STATUS_CACHE_VERSION
        ));
        assert!(is_status_cache_entry_compatible("claude", 98));
        assert!(is_status_cache_entry_compatible("claude", 99));
    }

    #[test]
    fn rechecks_legacy_launchers_and_sdk_variants_from_v96() {
        for kind in ["qwen", "qwen:work", "grok", "grok:work"] {
            assert!(!is_status_cache_entry_compatible(kind, 96));
            assert!(is_status_cache_entry_compatible(kind, STATUS_CACHE_VERSION));
        }
        assert!(is_status_cache_entry_compatible("devin", 96));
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
        assert!(is_status_cache_entry_compatible("opencode", 93));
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

    #[test]
    fn startup_reuses_only_recent_successful_native_version_probes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let bin = root.join("agent");
        fs::write(&bin, b"\x7fELFv1").unwrap();
        // Existing status rows have no probe time, even if the file was just written.
        assert!(write_status_cache_atomic(
            root,
            &[json!({"kind":"fixture","version":"0.9"})],
            &[]
        ));
        let cold = StartupVersions::load(root);
        assert_eq!(
            cold.probe("fixture", &bin, 100, || Some("1.0".into()))
                .as_deref(),
            Some("1.0")
        );
        assert!(write_status_cache_with_versions(
            root,
            &[],
            &[],
            Some(&cold)
        ));
        assert!(write_status_cache_with_versions(
            root,
            &[],
            &[json!({"kind":"fixture"})],
            None
        ));
        let warm = StartupVersions::load(root);
        assert_eq!(
            warm.probe("fixture", &bin, 200, || None).as_deref(),
            Some("1.0")
        );
        assert!(write_status_cache_with_versions(
            root,
            &[],
            &[],
            Some(&warm)
        ));
        let again = StartupVersions::load(root);
        for now in [900_100, 99] {
            let mut ran = false;
            let version = again.probe("fixture", &bin, now, || {
                ran = true;
                None
            });
            assert!(ran, "a stale result must be probed again");
            assert_eq!(version.as_deref(), Some("1.0"));
        }
        again.measured.lock().unwrap().clear();
        assert_eq!(again.probe("different", &bin, 300, || None), None);
        fs::write(&bin, b"\x7fELFupgraded").unwrap();
        assert_eq!(again.probe("fixture", &bin, 300, || None), None);
        fs::write(&bin, b"#!/bin/sh").unwrap();
        assert_eq!(
            again
                .probe("fixture", &bin, 400, || Some("2.0".into()))
                .as_deref(),
            Some("2.0")
        );
        assert!(again.measured.lock().unwrap().is_empty());
    }

    #[test]
    fn keeps_the_last_version_of_an_unchanged_binary_when_a_probe_fails() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let bin = root.join("agent");
        let other = root.join("other");
        fs::write(&bin, b"\x7fELFv1").unwrap();
        fs::write(&other, b"\x7fELFv1").unwrap();
        let rows = [json!({"kind":"fixture"}), json!({"kind":"second"})];
        let first = StartupVersions::load(root);
        first.probe("fixture", &bin, 100, || Some("1.0".into()));
        assert!(write_status_cache_with_versions(
            root,
            &rows,
            &[],
            Some(&first)
        ));

        // A sweep that only measured another executable keeps this one.
        let scoped = StartupVersions::load(root);
        scoped.probe("second", &other, 200, || Some("2.0".into()));
        assert!(write_status_cache_with_versions(
            root,
            &rows,
            &[],
            Some(&scoped)
        ));

        let late = 100 + 24 * 60 * 60 * 1000;
        let busy = StartupVersions::load(root);
        assert_eq!(
            busy.probe("fixture", &bin, late, || None).as_deref(),
            Some("1.0")
        );
        assert!(write_status_cache_with_versions(
            root,
            &rows,
            &[],
            Some(&busy)
        ));
        let after = StartupVersions::load(root);
        assert_eq!(
            after.probe("fixture", &bin, late + 1, || None).as_deref(),
            Some("1.0")
        );
        fs::write(&bin, b"\x7fELFupgraded").unwrap();
        assert_eq!(after.probe("fixture", &bin, late + 2, || None), None);
    }
}
