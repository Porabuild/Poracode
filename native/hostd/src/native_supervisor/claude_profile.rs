use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

pub(super) struct ClaudeProfileLaunch {
    pub(super) env: BTreeMap<String, String>,
    pub(super) model: Option<String>,
    pub(super) context_length: Option<u64>,
}

/// Profiles of this provider cannot launch inside a WSL distribution.
#[cfg(any(windows, test))]
pub(super) fn lacks_wsl_support(driver: &str) -> bool {
    driver == "claude"
}

pub(super) fn claude_profile_launch(
    data_root: &Path,
    id: &str,
    config: &Value,
    custom_env: &BTreeMap<String, String>,
    wsl: bool,
) -> Result<ClaudeProfileLaunch, String> {
    if wsl {
        return Err("Claude profiles are not supported in WSL".into());
    }
    if custom_env.iter().any(|(key, value)| {
        super::host_only_env(key)
            || !key.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
            || !key.bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric())
            || value.contains('\0')
    }) {
        return Err("Invalid Claude profile environment".into());
    }
    let local = config.get("local").filter(|value| !value.is_null());
    let home = if local.is_some() {
        if matches!(id, "" | "." | "..") {
            return Err("Invalid Claude profile ID".into());
        }
        super::sessions::managed_profile_home(data_root, "claude", id)?
    } else {
        config["configDir"]
            .as_str()
            .ok_or("Claude profile config directory is required")?
            .to_owned()
    };
    let home = super::sessions::native_profile_home(&home)?
        .into_os_string()
        .into_string()
        .map_err(|_| "Invalid Claude profile config directory")?;
    let mut env = custom_env.clone();
    let mut set = |key: &str, value: &str| {
        env.retain(|existing, _| !existing.eq_ignore_ascii_case(key));
        env.insert(key.to_owned(), value.to_owned());
    };
    let (model, context_length) = if let Some(local) = local {
        let endpoint = local["endpoint"]
            .as_str()
            .map(str::trim)
            .ok_or("Invalid local Claude endpoint")?;
        let url = url::Url::parse(endpoint).map_err(|_| "Invalid local Claude endpoint")?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || endpoint.len() > 2048
        {
            return Err("Invalid local Claude endpoint".into());
        }
        let model = local["model"]
            .as_str()
            .map(str::trim)
            .filter(|model| {
                !model.is_empty() && model.len() <= 200 && !model.chars().any(char::is_control)
            })
            .ok_or("Invalid local Claude model")?;
        let length = match (local.get("contextLength"), local.get("baseModel")) {
            (None, None) => None,
            (Some(length), Some(base)) => {
                if base
                    .as_str()
                    .is_none_or(|base| base.trim().is_empty() || base.len() > 200)
                {
                    return Err("Invalid local Claude base model".into());
                }
                Some(
                    length
                        .as_u64()
                        .filter(|n| (1000..=10_000_000).contains(n))
                        .ok_or("Invalid local Claude context length")?,
                )
            }
            _ => return Err("Invalid local Claude context configuration".into()),
        };
        set("ANTHROPIC_BASE_URL", endpoint);
        set("ANTHROPIC_AUTH_TOKEN", "poracode-local-profile");
        for key in [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_API_KEY_HELPER",
            "CLAUDE_CODE_API_KEY_HELPER",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_CUSTOM_HEADERS",
            "AWS_BEARER_TOKEN_BEDROCK",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
            "CLAUDE_CODE_USE_MANTLE",
            "CLAUDE_CODE_USE_ANTHROPIC_AWS",
        ] {
            set(key, "");
        }
        for key in [
            "ANTHROPIC_MODEL",
            "ANTHROPIC_DEFAULT_FABLE_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_SUBAGENT_MODEL",
        ] {
            set(key, model);
        }
        if let Some(length) = length {
            set("CLAUDE_CODE_MAX_CONTEXT_TOKENS", &length.to_string());
            if length >= 100_000 {
                set("CLAUDE_CODE_AUTO_COMPACT_WINDOW", &length.to_string());
            }
        }
        (Some(model.to_owned()), length)
    } else {
        (None, None)
    };
    set("CLAUDE_CONFIG_DIR", &home);
    Ok(ClaudeProfileLaunch {
        env,
        model,
        context_length,
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn profile_identity_and_local_route_win_over_custom_environment() {
        let dir = tempfile::tempdir().expect("directory");
        let custom = BTreeMap::from([
            ("CLAUDE_CONFIG_DIR".into(), "wrong".into()),
            ("anthropic_api_key".into(), "fixture".into()),
            ("ANTHROPIC_BASE_URL".into(), "https://example.test".into()),
            ("CUSTOM".into(), "preserved".into()),
        ]);
        let launch = claude_profile_launch(
            dir.path(),
            "work",
            &json!({
                "configDir":"ignored",
                "local":{"endpoint":"http://127.0.0.1:11434", "model":"fixture",
                    "baseModel":"base", "contextLength":100000}
            }),
            &custom,
            false,
        )
        .expect("profile");
        assert_eq!(launch.model.as_deref(), Some("fixture"));
        assert_eq!(launch.context_length, Some(100000));
        assert_eq!(launch.env["ANTHROPIC_API_KEY"], "");
        assert!(!launch.env.contains_key("anthropic_api_key"));
        assert_eq!(launch.env["ANTHROPIC_AUTH_TOKEN"], "poracode-local-profile");
        assert_eq!(launch.env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:11434");
        assert_eq!(launch.env["CUSTOM"], "preserved");
        assert!(launch.env["CLAUDE_CONFIG_DIR"].ends_with("work"));
        assert!(
            claude_profile_launch(
                dir.path(),
                "..",
                &json!({
                    "local":{"endpoint":"http://localhost", "model":"fixture"}
                }),
                &custom,
                false
            )
            .is_err()
        );
        assert!(
            claude_profile_launch(
                dir.path(),
                "work",
                &json!({
                    "configDir":"~/.claude"
                }),
                &custom,
                true
            )
            .is_err()
        );
    }
}
