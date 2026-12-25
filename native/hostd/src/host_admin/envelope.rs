//! Admin request envelope: version gates, read-only classification, redaction.

use std::sync::LazyLock;

use regex::Regex;

use super::*;

pub fn is_readonly_admin_action(action: &str) -> bool {
    matches!(
        action,
        "clients-list"
            | "pairings-list"
            | "providers-list"
            | "providers-inventory"
            | "providers-catalog"
            | "providers-drivers"
            | "providers-check-add"
            | "providers-prepare-configuration"
            | "auth-methods"
            | "auth-accounts"
            | "auth-read"
            | "auth-write"
            | "plugins-list"
            | "mcp-list"
            | "mcp-inspect"
            | "mcp-check-add"
            | "mcp-prepare-configuration"
            | "mcp-auth-status"
            | "plugin-accounts-list"
            | "catalogs-list"
            | "catalogs-inspect"
            | "package-inspect"
            | "projects-list"
            | "projects-inspect"
            | "sessions-list"
            | "sessions-inspect"
            | "sessions-export-read"
            | "sessions-export-cancel"
            | "run-options"
            | "run-read"
            | "run-cancel"
            | "run-request-read"
    )
}

pub(super) fn parse_and_validate_admin_request(
    payload: &Value,
) -> Result<(u64, Map<String, Value>), String> {
    let obj = payload
        .as_object()
        .ok_or_else(|| "Admin payload must be an object.".to_owned())?;
    for key in obj.keys() {
        if key != "adminVersion" && key != "command" {
            return Err(format!("Unsupported admin request key '{key}'."));
        }
    }
    let version = obj
        .get("adminVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| "Missing or invalid adminVersion.".to_owned())?;
    if !(HOST_ADMIN_MIN_VERSION..=HOST_ADMIN_MAX_VERSION).contains(&version) {
        return Err(format!("Unsupported adminVersion {version}."));
    }
    let command = obj
        .get("command")
        .and_then(Value::as_object)
        .ok_or_else(|| "Admin payload missing command object.".to_owned())?;
    let action = command
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "Admin command missing action.".to_owned())?;

    if !is_action_valid_for_version(version, action) {
        return Err(format!(
            "Action '{action}' is not valid under adminVersion {version}."
        ));
    }
    Ok((version, command.clone()))
}

pub(super) fn is_action_valid_for_version(version: u64, action: &str) -> bool {
    match version {
        1 => matches!(
            action,
            "providers-list"
                | "providers-catalog"
                | "providers-install"
                | "providers-add"
                | "providers-configure"
                | "auth-methods"
                | "auth-login"
                | "auth-logout"
                | "auth-read"
                | "auth-write"
                | "auth-close"
                | "clients-list"
                | "clients-revoke"
                | "pairings-list"
                | "pairings-revoke"
        ),
        2 => {
            is_action_valid_for_version(1, action)
                || matches!(
                    action,
                    "auth-accounts"
                        | "providers-remove"
                        | "providers-unset-environment"
                        | "pairings-create"
                )
        }
        3 => matches!(
            action,
            "providers-prepare-configuration" | "providers-configure-checked"
        ),
        4 => matches!(
            action,
            "plugins-list" | "plugins-refresh" | "mcp-list" | "mcp-inspect"
        ),
        5 => matches!(action, "providers-drivers" | "providers-check-add"),
        6 => matches!(action, "mcp-set-enabled" | "mcp-remove"),
        7 => matches!(
            action,
            "mcp-add" | "mcp-prepare-configuration" | "mcp-configure-checked"
        ),
        8 => matches!(
            action,
            "sessions-list" | "sessions-inspect" | "sessions-stop"
        ),
        9 => action == "mcp-check-add",
        10 => matches!(
            action,
            "plugin-accounts-list"
                | "plugin-account-select"
                | "plugin-account-logout"
                | "mcp-auth-status"
                | "mcp-auth-logout"
        ),
        11 => matches!(
            action,
            "mcp-auth-start"
                | "mcp-auth-wait"
                | "plugin-account-start"
                | "plugin-account-wait"
                | "integration-auth-cancel"
        ),
        12 => matches!(
            action,
            "catalogs-list"
                | "catalogs-add"
                | "catalogs-inspect"
                | "catalogs-refresh"
                | "catalogs-remove"
                | "package-inspect"
                | "package-install"
                | "package-update"
                | "package-remove"
                | "plugin-enabled"
        ),
        13 => matches!(
            action,
            "sessions-export-start" | "sessions-export-read" | "sessions-export-cancel"
        ),
        14 => matches!(
            action,
            "projects-list" | "projects-add" | "projects-inspect"
        ),
        15 => matches!(
            action,
            "run-options" | "run-prepare" | "run-start" | "run-read" | "run-cancel"
        ),
        16 => action == "custom-providers",
        17 => action == "providers-inventory",
        18 => action == "sessions-update",
        19 => action == "run-resume-prepare",
        20 => matches!(action, "run-directory-prepare" | "run-directory-options"),
        21 => matches!(
            action,
            "run-files-prepare" | "run-resume-files-prepare" | "run-directory-files-prepare"
        ),
        22 | 23 => matches!(
            action,
            "run-interactive-prepare" | "run-request-read" | "run-request-respond"
        ),
        24 => action == "run-tool-events-prepare",
        25 => matches!(action, "run-repositories" | "run-repositories-prepare"),
        _ => false,
    }
}

pub(super) fn admin_error_result(admin_version: u64, message: &str) -> Value {
    let redacted = redact_diagnostic_line(message);
    let trimmed: String = if redacted.is_empty() {
        "Administration failed. Run doctor for diagnostics.".to_owned()
    } else {
        redacted.chars().take(2_000).collect()
    };
    json!({
        "adminVersion": admin_version,
        "outcome": {
            "ok": false,
            "error": trimmed,
        }
    })
}

/// Credential shapes, the same as `REDACTIONS` in `serverDoctorIo.ts` plus
/// `name=value` secrets.
static REDACTIONS: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    [
        (r"poracode://\S+", "poracode://[redacted]"),
        (
            r#"(?i)(authorization["'=:\s]{1,6})[A-Za-z0-9._-]{16,}"#,
            "${1}[redacted]",
        ),
        (r"(?i)(Bearer\s+)\S+", "${1}[redacted]"),
        (
            r#"(?i)(PORACODE_SECRET_STORAGE_KEY[=":\s]+)\S+"#,
            "${1}[redacted]",
        ),
        (
            r#"(?i)((?:token|key|secret)=)[^\s&,;"']+"#,
            "${1}[redacted]",
        ),
        // Runs this long are key or token material, not prose.
        (r"[A-Za-z0-9+/_=-]{43,}", "[redacted]"),
    ]
    .into_iter()
    .map(|(pattern, replacement)| {
        #[allow(clippy::expect_used)]
        let pattern = Regex::new(pattern).expect("static redaction pattern");
        (pattern, replacement)
    })
    .collect()
});

pub fn redact_diagnostic_line(input: &str) -> String {
    let mut line = input.replace(['\r', '\n'], " ");
    for (pattern, replacement) in REDACTIONS.iter() {
        line = pattern.replace_all(&line, *replacement).into_owned();
    }
    line.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::redact_diagnostic_line;

    #[test]
    fn credential_shapes_are_masked_and_prose_is_kept() {
        let secret = "k".repeat(43);
        for (line, expected) in [
            (
                "open poracode://pair?x=1 now",
                "open poracode://[redacted] now",
            ),
            (
                "Authorization: abcdefgh12345678",
                "Authorization: [redacted]",
            ),
            (
                "authorization: Bearer abc",
                "authorization: Bearer [redacted]",
            ),
            ("apiKey=abc&next=1", "apiKey=[redacted]&next=1"),
            (
                "PORACODE_SECRET_STORAGE_KEY=abc",
                "PORACODE_SECRET_STORAGE_KEY=[redacted]",
            ),
            ("The run\nstopped.", "The run stopped."),
        ] {
            assert_eq!(redact_diagnostic_line(line), expected);
        }
        assert_eq!(
            redact_diagnostic_line(&format!("got {secret}.")),
            "got [redacted]."
        );
    }
}
