#![allow(clippy::unwrap_used, clippy::panic)]

use super::*;
use crate::events::EventBus;

fn authority(root: &std::path::Path) -> SettingsAuthority {
    SettingsAuthority::open(root).unwrap()
}

fn command(value: Value) -> ProfileCommand {
    serde_json::from_value(value).unwrap()
}

fn seal(value: &str) -> Result<String, String> {
    Ok(format!("lc-safe:v1:{value}"))
}

fn apply(authority: &SettingsAuthority, value: Value) -> Result<Option<Value>, ProfileError> {
    let secrets = Secrets {
        accepts_sealed: false,
        seal: &seal,
    };
    run(authority, &EventBus::new(), &command(value), &secrets)
}

fn saved(authority: &SettingsAuthority) -> Map<String, Value> {
    authority.read_full().unwrap().settings
}

fn devin(id: &str, auth: Value) -> Value {
    json!({ "kind": "create", "payload": {
        "driver": "devin", "id": id, "displayName": id, "config": { "auth": auth },
    } })
}

#[test]
fn a_new_profile_is_validated_sealed_and_read_back_redacted() {
    let root = tempfile::tempdir().unwrap();
    let authority = authority(root.path());
    let create = json!({ "kind": "create", "payload": {
        "driver": "cursor", "id": "work", "displayName": " Work ",
        "environment": { "GROK_BUILD_API_KEY": { "value": "fixture-secret" } },
    } });
    let instance = apply(&authority, create.clone()).unwrap().unwrap();
    assert_eq!(instance["driver"], "grok");
    assert_eq!(instance["displayName"], "Work");
    assert_eq!(
        instance["environment"]["CURSOR_API_KEY"]["value"],
        "lc-safe:v1:fixture-secret"
    );
    let shown = redacted_profiles(&saved(&authority));
    assert_eq!(
        shown["work"]["environment"]["CURSOR_API_KEY"],
        json!({ "value": REDACTED_SECRET_VALUE, "sensitive": true })
    );

    let duplicate = apply(&authority, create).unwrap_err();
    assert_eq!(duplicate.code, "profile_already_exists");

    let keep = json!({ "kind": "set-environment", "instanceId": "work",
        "environment": { "CURSOR_API_KEY": { "value": REDACTED_SECRET_VALUE } } });
    let kept = apply(&authority, keep).unwrap().unwrap();
    assert_eq!(kept["environment"], instance["environment"]);

    let sealed = json!({ "kind": "set-environment", "instanceId": "work",
        "environment": { "CURSOR_API_KEY": { "value": "lc-safe:v1:other" } } });
    let refused = apply(&authority, sealed).unwrap_err();
    assert_eq!(refused.code, "profile_invalid_environment");
}

#[test]
fn an_account_owner_cannot_be_removed_from_under_its_dependents() {
    let root = tempfile::tempdir().unwrap();
    let authority = authority(root.path());
    apply(
        &authority,
        devin("owner", json!({ "kind": "isolated-owner" })),
    )
    .unwrap();
    apply(
        &authority,
        devin(
            "shared",
            json!({ "kind": "owner-reference", "ownerId": "owner" }),
        ),
    )
    .unwrap();
    for change in [
        json!({ "kind": "remove", "instanceId": "owner" }),
        json!({ "kind": "update", "instanceId": "owner", "enabled": false }),
    ] {
        let error = apply(&authority, change).unwrap_err();
        assert_eq!(error.code, "profile_dependency_violation");
    }
    // A writer that bypasses the profile commands is held to the same rule.
    let mut instances = saved(&authority)["agentInstances"].clone();
    instances.as_object_mut().unwrap().remove("owner");
    let mut patch = Map::new();
    patch.insert("agentInstances".to_owned(), instances);
    let options = SettingsWriteOptions {
        allow_privacy_write: false,
        allow_owner_managed_write: true,
    };
    let error = authority.patch(patch, None, options).unwrap_err();
    assert!(error.to_string().contains("needs account owner"), "{error}");
}

#[test]
fn removal_takes_the_profiles_settings_with_it() {
    let root = tempfile::tempdir().unwrap();
    let authority = authority(root.path());
    apply(
        &authority,
        json!({ "kind": "create", "payload": {
            "driver": "grok", "id": "work", "displayName": "Work",
        } }),
    )
    .unwrap();
    let mut patch = Map::new();
    patch.insert(
        "disabledAgents".to_owned(),
        json!(["grok:work", "cursor:work", "grok"]),
    );
    patch.insert(
        "favoriteModels".to_owned(),
        json!([{ "agentKind": "grok:work", "modelId": "m" }]),
    );
    let options = SettingsWriteOptions {
        allow_privacy_write: false,
        allow_owner_managed_write: true,
    };
    authority.patch(patch, None, options).unwrap();

    apply(
        &authority,
        json!({ "kind": "remove", "instanceId": "work" }),
    )
    .unwrap();
    let settings = saved(&authority);
    assert_eq!(settings["agentInstances"], json!({}));
    assert_eq!(settings["disabledAgents"], json!(["grok"]));
    assert_eq!(settings["favoriteModels"], json!([]));

    let missing = apply(
        &authority,
        json!({ "kind": "remove", "instanceId": "work" }),
    );
    assert_eq!(missing.unwrap_err().status, 404);
}
