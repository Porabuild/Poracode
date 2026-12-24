//! Agents a development session shows before its own discovery.
//!
//! A fresh development data root has no saved inventory, and a mock session
//! never looks for a CLI. The launch scripts name the installed app's inventory
//! in [`SEED_ENV`]; this reads it and never writes it.

use super::super::detection::status_cache::read_status_cache_file;
use super::super::launch_guard::is_dev_session;
use super::*;

const SEED_ENV: &str = "PORACODE_DEV_AGENT_STATUS_SEED";

/// What a mock session keeps of a saved agent. Its screenshots are shared, so
/// accounts, sign-in commands and local paths stay out.
const MOCK_FIELDS: [&str; 6] = [
    "installed",
    "version",
    "authState",
    "presentationAuthStates",
    "presentationAuthUsesProviderLogin",
    "capabilities",
];
const MOCK_VARIANT_FIELDS: [&str; 6] = [
    "installed",
    "version",
    "authState",
    "authUsesProviderLogin",
    "presentationMode",
    "capabilities",
];

/// The inventory this process was told to start from. Packaged apps have none.
pub(super) fn seed_path(var: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if !is_dev_session(&var) {
        return None;
    }
    var(SEED_ENV)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

impl DetectionUsageService {
    /// Show the agents of another inventory until this root has its own. The
    /// inventory stays incomplete, so discovery still runs and saves the result.
    pub(super) fn seed_statuses(&self, path: &Path, is_mock: bool) {
        if self.status_cache_complete.load(Ordering::Acquire) {
            return;
        }
        let mut guard = self
            .accepted_statuses
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let rows = seed_rows(path, &guard.0);
        guard.0.extend(rows.into_iter().filter_map(|mut row| {
            if !is_mock {
                apply_terminal_login_env(&mut row);
                return Some(row);
            }
            let spec = find_detection_spec(row["kind"].as_str()?)?;
            // No search folders, so no CLI is looked up or run.
            let mut status = probe_spec_native(spec, Some(&[]));
            restore_mock_agent(&mut status, &[row]);
            Some(status)
        }));
    }
}

/// Installed native agents from `path` that `known` does not list.
fn seed_rows(path: &Path, known: &[Value]) -> Vec<Value> {
    let Some(saved) = read_status_cache_file(path) else {
        return Vec::new();
    };
    saved
        .windows
        .into_iter()
        .filter(|row| {
            row["installed"] == true
                // Profiles belong to the other data root's settings, and so can
                // a runtime that is installed apart from the CLI.
                && row["kind"].as_str().and_then(find_detection_spec).is_some()
                && row.get("sessionRuntimeRouting").is_none()
                && !known.iter().any(|own| own["kind"] == row["kind"])
        })
        .collect()
}

/// Give a mock session's unprobed `status` what `saved` knows about the agent.
pub(super) fn restore_mock_agent(status: &mut Value, saved: &[Value]) {
    let Some(row) = saved
        .iter()
        .find(|row| row["kind"] == status["kind"] && row["installed"] == true)
    else {
        return;
    };
    copy_fields(status, row, &MOCK_FIELDS);
    // Terminal sign-in types this into a plain shell, which no launch guard sees.
    if let Some(fields) = status.as_object_mut() {
        fields.remove("loginCommand");
        fields.remove("loginCommandDisplay");
    }
    if let Some(variants) = row["runtimeVariants"].as_object() {
        status["runtimeVariants"] = variants
            .iter()
            .map(|(name, variant)| {
                let mut kept = Value::Object(serde_json::Map::new());
                copy_fields(&mut kept, variant, &MOCK_VARIANT_FIELDS);
                (name.clone(), kept)
            })
            .collect::<serde_json::Map<_, _>>()
            .into();
    }
}

fn copy_fields(to: &mut Value, from: &Value, fields: &[&str]) {
    for &field in fields {
        if let Some(value) = from.get(field) {
            to[field] = value.clone();
        }
    }
    if let Some(capabilities) = to.get_mut("capabilities") {
        drop_commands(capabilities);
    }
}

/// These name and describe the user's own skills, at any depth.
fn drop_commands(capabilities: &mut Value) {
    if let Some(fields) = capabilities.as_object_mut() {
        fields.remove("slashCommands");
        fields.remove("disabledSkillNames");
        fields.values_mut().for_each(drop_commands);
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use serde_json::json;

    use super::super::super::detection::status_cache::STATUS_CACHE_VERSION;
    use super::*;

    fn saved(version: u32, rows: &Value) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("agent-status-cache.json");
        std::fs::write(
            &path,
            json!({ "version": version, "windows": rows, "wsl": [] }).to_string(),
        )
        .expect("write seed");
        (dir, path)
    }

    #[test]
    fn only_a_development_session_reads_a_seed() {
        let path = |vars: &[(&str, &str)]| {
            seed_path(|name| {
                vars.iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_owned())
            })
        };
        assert_eq!(path(&[(SEED_ENV, "/seed")]), None);
        assert_eq!(path(&[("PORACODE_IS_DEV", "1")]), None);
        assert_eq!(path(&[("PORACODE_IS_DEV", "1"), (SEED_ENV, "")]), None);
        assert_eq!(
            path(&[("PORACODE_IS_DEV", "1"), (SEED_ENV, "/seed")]),
            Some(PathBuf::from("/seed"))
        );
    }

    #[test]
    fn seeds_installed_built_in_agents_the_session_does_not_know() {
        let rows = json!([
            { "kind": "claude", "installed": true },
            { "kind": "codex", "installed": true },
            { "kind": "codex:work", "installed": true },
            { "kind": "opencode", "installed": false },
            { "kind": "grok", "installed": true, "sessionRuntimeRouting": {} },
        ]);
        let (_dir, path) = saved(STATUS_CACHE_VERSION, &rows);
        let seeded = seed_rows(&path, &[json!({ "kind": "claude" })]);
        assert_eq!(seeded, [json!({ "kind": "codex", "installed": true })]);
    }

    #[test]
    fn a_seed_follows_the_status_cache_version_policy() {
        let rows = json!([
            { "kind": "claude", "installed": true },
            { "kind": "antigravity", "installed": true },
        ]);
        let (_old, old) = saved(98, &rows);
        assert_eq!(
            seed_rows(&old, &[]),
            [json!({ "kind": "claude", "installed": true })]
        );
        let (_future, future) = saved(STATUS_CACHE_VERSION + 1, &rows);
        assert!(seed_rows(&future, &[]).is_empty());
        assert!(seed_rows(Path::new("/missing"), &[]).is_empty());
    }

    #[test]
    fn a_mock_agent_keeps_no_personal_details() {
        let row = json!({
            "kind": "claude", "installed": true, "version": "2.1.0",
            "authState": "authenticated",
            "executablePath": "/Users/someone/.local/bin/claude",
            "providerMetadata": { "authenticatedAs": "someone@example.test" },
            "loginCommand": "/Users/someone/.local/bin/claude login",
            "capabilities": {
                "models": [{ "id": "opus", "label": "Opus" }],
                "slashCommands": [{ "name": "private-skill" }],
                "disabledSkillNames": ["private-skill"],
                "presentationCapabilities": {
                    "gui": { "slashCommands": [{ "name": "private-skill" }], "modes": ["plan"] }
                }
            },
            "runtimeVariants": { "cli": {
                "installed": true, "loginCommand": "/Users/someone/login",
                "providerMetadata": { "authenticatedAs": "someone@example.test" }
            } }
        });
        let mut status = json!({
            "kind": "claude", "installed": false, "loginCommand": "claude login"
        });
        restore_mock_agent(&mut status, std::slice::from_ref(&row));
        assert_eq!(status["installed"], true);
        assert_eq!(status["version"], "2.1.0");
        assert!(status.get("loginCommand").is_none());
        assert_eq!(status["capabilities"]["models"][0]["id"], "opus");
        assert_eq!(
            status["capabilities"]["presentationCapabilities"]["gui"],
            json!({ "modes": ["plan"] })
        );
        assert_eq!(
            status["runtimeVariants"],
            json!({ "cli": { "installed": true } })
        );
        let text = status.to_string();
        assert!(
            !text.contains("someone") && !text.contains("private-skill"),
            "{text}"
        );

        let mut other = json!({ "kind": "codex", "installed": false });
        restore_mock_agent(&mut other, &[row]);
        assert_eq!(other, json!({ "kind": "codex", "installed": false }));
    }
}
