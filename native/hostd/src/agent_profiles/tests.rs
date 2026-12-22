#![allow(clippy::unwrap_used)]

use super::*;
use serde_json::json;

fn map(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap()
}

#[test]
fn legacy_and_alias_spellings_resolve_to_the_canonical_driver() {
    let driver = profile_driver("cursor").unwrap();
    assert_eq!(driver.driver, "grok");
    let saved = save_environment(
        driver,
        &map(json!({ "GROK_BUILD_API_KEY": { "value": "raw" } })),
        None,
        |value| Ok(format!("lc-safe:v1:{}", value.len())),
    )
    .unwrap();
    assert_eq!(
        saved,
        map(json!({ "CURSOR_API_KEY": { "value": "lc-safe:v1:3", "sensitive": true } }))
    );
    assert_eq!(
        save_environment(
            driver,
            &map(json!({ "PATH": { "value": "x" } })),
            None,
            |_| { unreachable!("nothing may be sealed for a refused name") }
        ),
        Err(EnvironmentError::Refused(
            "grok profiles only support CURSOR_API_KEY.".to_owned()
        ))
    );
}

#[test]
fn saved_environment_keeps_redacted_secrets_and_drops_empty_values() {
    let driver = profile_driver("claude").unwrap();
    let stored = map(json!({ "TOKEN": { "value": "lc-safe:v1:kept", "sensitive": true } }));
    let saved = save_environment(
        driver,
        &map(json!({
            "TOKEN": { "value": crate::managed_secret::REDACTED_SECRET_VALUE, "sensitive": true },
            "GONE": { "value": "", "sensitive": true },
            "PLAIN": { "value": "visible" },
        })),
        Some(&stored),
        |_| unreachable!("no new secret was submitted"),
    )
    .unwrap();
    assert_eq!(
        saved,
        map(json!({
            "TOKEN": { "value": "lc-safe:v1:kept", "sensitive": true },
            "PLAIN": { "value": "visible" },
        }))
    );
}

#[test]
fn configs_follow_the_typescript_schemas() {
    let check = |driver: &str, config: Value| {
        profile_driver(driver)
            .unwrap()
            .validate_config(Some(&config))
    };
    assert!(check("claude", json!({ "configDir": "~/.claude-work" })).is_ok());
    assert!(check("claude", json!({})).is_err());
    assert!(check("codex", json!({ "homeDir": "" })).is_err());
    assert!(check("opencode", json!({})).is_ok());
    assert!(check("opencode", json!({ "connection": "local" })).is_err());
    assert!(
        check(
            "opencode",
            json!({ "connection": "local", "endpoint": "http://127.0.0.1:1/v1", "model": "m" })
        )
        .is_ok()
    );
    assert!(check("devin", json!({ "format": 3 })).is_err());
    assert!(check("devin", json!({ "format": 1, "cloudDefaults": {} })).is_err());
    assert!(
        profile_driver("claude")
            .unwrap()
            .validate_config(None)
            .is_err()
    );
    assert!(
        profile_driver("grok")
            .unwrap()
            .validate_config(None)
            .is_ok()
    );
}

#[test]
fn a_write_may_not_break_an_account_owner_binding() {
    let before = map(json!({
        "owner": { "driver": "devin", "displayName": "Owner", "config": { "auth": { "kind": "isolated-owner" } } },
        "user": { "driver": "devin", "config": { "auth": { "kind": "owner-reference", "ownerId": "owner" } } },
    }));
    assert!(assert_dependencies(&Map::new(), &before).is_ok());
    let mut removed = before.clone();
    removed.remove("owner");
    let error = assert_dependencies(&before, &removed).unwrap_err();
    assert!(error.starts_with("Profile \"user\" needs account owner \"Owner\"."));
    // Already broken: it stays editable.
    assert!(assert_dependencies(&removed, &removed).is_ok());
}
