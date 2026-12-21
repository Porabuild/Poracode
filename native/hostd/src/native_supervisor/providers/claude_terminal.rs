use serde_json::Value;

pub(super) fn append_config(args: &mut Vec<String>, config: &Value) {
    if !args.iter().any(|arg| arg == "--model")
        && let Some(model) = config
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        args.extend(["--model".into(), model.to_owned()]);
    }
    if !args.iter().any(|arg| arg == "--effort")
        && let Some(effort) = config
            .get("effort")
            .or_else(|| config.get("reasoningEffort"))
            .and_then(Value::as_str)
            .and_then(|effort| match effort {
                "xHigh" | "xhigh" => Some("xhigh"),
                "low" | "medium" | "high" | "max" => Some(effort),
                _ => None,
            })
    {
        args.extend(["--effort".into(), effort.to_owned()]);
    }
}

/// Wait for the interactive composer footer, which is absent from the
/// workspace trust dialog. Output may be split across PTY chunks.
pub(super) fn ready(output: &str) -> bool {
    let Some((_, composer)) = output.rsplit_once('❯') else {
        return false;
    };
    // Cursor positioning sequences often replace spaces between words.
    composer.contains("shortcuts")
        || (composer.contains("shift+tab") && composer.contains("cycle"))
        || (output.contains("/effort") && composer.contains("───"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn composer_readiness_excludes_trust_dialog() {
        assert!(!ready("Do you trust the files in this folder?"));
        assert!(ready("❯ ─── ? for shortcuts"));
        assert!(ready("low · /effort ─── ❯ ─── ⏵⏵ auto mode on"));
        assert!(ready("❯ ─── (shift+tab\x1b[40Gto\x1b[44Gcycle)"));
        assert!(!ready("❯ No, exit\nYes, I trust this folder"));
    }

    #[test]
    fn maps_high_effort_and_preserves_profile_override() {
        let mut args = Vec::new();
        append_config(&mut args, &json!({"effort": "xHigh"}));
        assert_eq!(args, ["--effort", "xhigh"]);
        append_config(&mut args, &json!({"effort": "low"}));
        assert_eq!(args, ["--effort", "xhigh"]);
    }

    #[test]
    fn selected_model_and_effort_are_forwarded() {
        let mut args = vec!["--mcp-config".to_owned(), "config.json".to_owned()];
        append_config(&mut args, &json!({"model": "haiku", "effort": "low"}));
        assert_eq!(
            args,
            [
                "--mcp-config",
                "config.json",
                "--model",
                "haiku",
                "--effort",
                "low"
            ]
        );
        let mut profile = vec!["--model".to_owned(), "custom".to_owned()];
        append_config(&mut profile, &json!({"model": "haiku", "effort": "none"}));
        assert_eq!(profile, ["--model", "custom"]);
    }
}
