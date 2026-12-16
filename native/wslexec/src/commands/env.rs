use std::collections::BTreeMap;
use std::env;
use std::path::Path;
use std::sync::OnceLock;
use std::sync::atomic::AtomicBool;

use serde_json::Map;

use super::CommandSpec;
use super::process::{self, MAX_ENV_OUTPUT_BYTES};

static LOGIN_ENV: OnceLock<BTreeMap<String, String>> = OnceLock::new();

const ENV_NAME_MAX: usize = 256;
const ENV_VALUE_MAX: usize = 256 * 1024;

pub fn for_command(
    spec: &CommandSpec,
    cancelled: &AtomicBool,
) -> Result<BTreeMap<String, String>, String> {
    let mut base = if spec.login_env {
        login_environment(cancelled)
    } else {
        current_environment()
    };
    sanitize(&mut base);
    base.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
    for (key, value) in &spec.env {
        let value = value
            .as_str()
            .ok_or_else(|| "env values must be strings".to_owned())?;
        if key.len() > ENV_NAME_MAX || value.len() > ENV_VALUE_MAX {
            return Err("env entry exceeds its limit".into());
        }
        base.insert(key.clone(), value.to_owned());
    }
    Ok(base)
}

// Only the fixed forge configuration keys can cross this private pipe.
pub(super) fn forge_environment(cancelled: &AtomicBool) -> BTreeMap<String, String> {
    let mut environment = login_environment(cancelled);
    environment.retain(|key, value| {
        !value.is_empty()
            && matches!(
                key.as_str(),
                "GIT_SSH"
                    | "GIT_SSH_COMMAND"
                    | "GIT_SSH_VARIANT"
                    | "HOME"
                    | "APPDATA"
                    | "XDG_CONFIG_HOME"
                    | "GLAB_CONFIG_DIR"
                    | "TEA_CONFIG"
                    | "GITLAB_HOST"
                    | "GITLAB_URI"
                    | "GITLAB_SUBFOLDER"
                    | "GITLAB_TOKEN"
                    | "GITLAB_ACCESS_TOKEN"
                    | "GLAB_TOKEN"
                    | "GITEA_HOST"
                    | "GITEA_TOKEN"
                    | "FORGEJO_HOST"
                    | "FORGEJO_TOKEN"
                    | "BITBUCKET_ACCESS_TOKEN"
                    | "BITBUCKET_EMAIL"
                    | "BITBUCKET_API_TOKEN"
                    | "AZURE_DEVOPS_EXT_PAT"
                    | "AZURE_DEVOPS_ORG_SERVICE_URL"
                    | "CAFE_HOST"
                    | "CAFE_TOKEN"
                    | "CAFE_AUTH_FILE"
            )
    });
    environment
}

fn login_environment(cancelled: &AtomicBool) -> BTreeMap<String, String> {
    LOGIN_ENV
        .get_or_init(|| capture_login_environment(cancelled).unwrap_or_else(current_environment))
        .clone()
}

fn capture_login_environment(cancelled: &AtomicBool) -> Option<BTreeMap<String, String>> {
    let mut current = current_environment();
    sanitize(&mut current);
    let shell = current
        .get("SHELL")
        .filter(|shell| Path::new(shell).is_absolute())
        .cloned()
        .or_else(|| {
            let spec = CommandSpec {
                binary: "sh".into(),
                cwd: "/".into(),
                args: vec![
                    "-lc".into(),
                    "getent passwd \"$(id -un)\" | cut -d: -f7".into(),
                ],
                env: Map::new(),
                login_env: false,
                timeout_ms: 3_000,
                input: None,
                max_output_bytes: MAX_ENV_OUTPUT_BYTES,
            };
            // Preserve shell selection behavior without interpolating any
            // application-supplied command value.
            let result = process::run_with_env(spec, cancelled, &current, 1024 * 1024, None);
            result
                .ok
                .then(|| result.stdout.trim().to_owned())
                .filter(|path| Path::new(path).is_absolute())
        })
        .or_else(|| {
            if Path::new("/bin/bash").exists() {
                Some("/bin/bash".into())
            } else {
                Some("/bin/sh".into())
            }
        })?;

    let spec = CommandSpec {
        binary: shell,
        cwd: "/".into(),
        args: vec!["-l".into(), "-i".into(), "-c".into(), "env -0".into()],
        env: Map::new(),
        login_env: false,
        timeout_ms: 10_000,
        input: None,
        max_output_bytes: MAX_ENV_OUTPUT_BYTES,
    };
    let result = process::run_with_env(spec, cancelled, &current, MAX_ENV_OUTPUT_BYTES, None);
    if !result.ok {
        return None;
    }
    let mut parsed = parse_env_block(result.stdout.as_bytes());
    if parsed.is_empty() {
        parsed = current;
    }
    sanitize(&mut parsed);
    Some(parsed)
}

fn current_environment() -> BTreeMap<String, String> {
    env::vars_os()
        .filter_map(|(key, value)| {
            let key = key.to_string_lossy().into_owned();
            let value = value.to_string_lossy().into_owned();
            valid_name(&key).then_some((key, value))
        })
        .collect()
}

fn parse_env_block(bytes: &[u8]) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for raw in bytes.split(|byte| *byte == 0) {
        let entry = String::from_utf8_lossy(raw);
        let Some((name, value)) = entry.split_once('=') else {
            continue;
        };
        let key = name.rsplit('\n').next().unwrap_or_default();
        if valid_name(key) {
            env.insert(key.to_owned(), value.to_owned());
        }
    }
    env
}

fn valid_name(key: &str) -> bool {
    let mut chars = key.chars();
    matches!(chars.next(), Some('A'..='Z' | 'a'..='z' | '_'))
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn sanitize(env: &mut BTreeMap<String, String>) {
    for key in [
        "PORACODE_HOOK_SECRET",
        "PORACODE_HOOK_PROTOCOL_VERSION",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        env.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_shell_noise_and_nul_separated_entries() {
        let parsed =
            parse_env_block(b"login noise\nPATH=/usr/bin\0EMPTY=\09bad=ignored\0_valid=ok\0");
        assert_eq!(parsed.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(parsed.get("EMPTY").map(String::as_str), Some(""));
        assert!(!parsed.contains_key("9bad"));
        assert_eq!(parsed.get("_valid").map(String::as_str), Some("ok"));
    }

    #[test]
    fn sanitizes_poracode_and_git_environment_overrides() {
        let mut env = BTreeMap::from([
            ("PORACODE_HOOK_SECRET".into(), "private".into()),
            ("GIT_DIR".into(), "/repo/.git".into()),
            ("PATH".into(), "/usr/bin".into()),
        ]);
        sanitize(&mut env);
        assert_eq!(env, BTreeMap::from([("PATH".into(), "/usr/bin".into())]));
    }
}
