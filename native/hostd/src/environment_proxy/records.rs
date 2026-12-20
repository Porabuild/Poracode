use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::{MAX_ENVIRONMENTS, node_environment_projection, valid_uuid};
use crate::http_v3::V3Response;

fn invalid() -> V3Response {
    V3Response::error(
        400,
        "invalid_environment",
        "Invalid environment configuration.",
    )
}

fn fields(value: &Value, allowed: &[&str]) -> Result<(), V3Response> {
    if value
        .as_object()
        .is_some_and(|obj| obj.keys().all(|key| allowed.contains(&key.as_str())))
    {
        Ok(())
    } else {
        Err(invalid())
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(9_007_199_254_740_991) as u64
}

fn revised(record: &mut Value) -> Result<(), V3Response> {
    let revision = record
        .get("revision")
        .and_then(Value::as_u64)
        .and_then(|revision| revision.checked_add(1))
        .filter(|revision| *revision <= 9_007_199_254_740_991)
        .ok_or_else(invalid)?;
    record["revision"] = json!(revision);
    record["updatedAt"] = json!(now());
    Ok(())
}

fn validate(record: &Value) -> Result<(), V3Response> {
    node_environment_projection(record).ok_or_else(invalid)?;
    Ok(())
}

fn check_revision(record: &Value, body: &Value) -> Result<(), V3Response> {
    let expected = body
        .get("expectedRevision")
        .and_then(Value::as_u64)
        .filter(|revision| (1..=9_007_199_254_740_991).contains(revision))
        .ok_or_else(|| V3Response::error(400, "invalid_revision", "A revision is required."))?;
    if record.get("revision").and_then(Value::as_u64) != Some(expected) {
        return Err(V3Response::error(
            409,
            "environment_revision_conflict",
            "Environment changed concurrently; reload and retry.",
        ));
    }
    Ok(())
}

fn id_in_use(records: &Map<String, Value>, id: &str) -> bool {
    records.iter().any(|(key, record)| {
        key.eq_ignore_ascii_case(id)
            || record
                .get("legacyConnectionIds")
                .and_then(Value::as_array)
                .is_some_and(|ids| {
                    ids.iter().any(|value| {
                        value
                            .as_str()
                            .is_some_and(|other| other.eq_ignore_ascii_case(id))
                    })
                })
    })
}

fn check_legacy(records: &Map<String, Value>, value: &Value) -> Result<(), V3Response> {
    if !valid_uuid(value) {
        return Err(invalid());
    }
    let id = value.as_str().ok_or_else(invalid)?;
    if id_in_use(records, id) {
        return Err(V3Response::error(
            409,
            "environment_exists",
            "Legacy connection already adopted.",
        ));
    }
    Ok(())
}

fn runtime_value(runtime: Option<Value>) -> Result<Value, V3Response> {
    runtime.ok_or_else(|| {
        V3Response::error(
            503,
            "environment_runtime_unavailable",
            "The host runtime is unavailable.",
        )
    })
}

fn normalize(value: &Value, key: &str) -> Value {
    if matches!(key, "label" | "target")
        && let Some(text) = value.as_str()
    {
        return json!(text.trim());
    }
    value.clone()
}

pub(super) fn mutate(
    route: &str,
    id: Option<&str>,
    body: &Value,
    records: &mut Map<String, Value>,
    runtime: Option<Value>,
) -> Result<Value, V3Response> {
    if route == "environment-create" {
        fields(
            body,
            &[
                "label",
                "target",
                "port",
                "credentialRef",
                "desired",
                "legacyConnectionId",
            ],
        )?;
        if records.len() >= MAX_ENVIRONMENTS
            || body.get("label").is_none()
            || body.get("target").is_none()
        {
            return Err(invalid());
        }
        let legacy = body.get("legacyConnectionId");
        if let Some(legacy) = legacy {
            check_legacy(records, legacy)?;
        }
        let mut environment_id = Uuid::new_v4().to_string();
        for _ in 0..8 {
            if !id_in_use(records, &environment_id)
                && legacy
                    .and_then(Value::as_str)
                    .is_none_or(|id| !id.eq_ignore_ascii_case(&environment_id))
            {
                break;
            }
            environment_id = Uuid::new_v4().to_string();
        }
        if id_in_use(records, &environment_id)
            || legacy
                .and_then(Value::as_str)
                .is_some_and(|id| id.eq_ignore_ascii_case(&environment_id))
        {
            return Err(V3Response::error(
                409,
                "environment_exists",
                "Environment already exists.",
            ));
        }
        let timestamp = now();
        let mut record = json!({
            "environmentId": environment_id, "revision": 1,
            "label": normalize(&body["label"], "label"),
            "target": normalize(&body["target"], "target"),
            "trust": {"state": "unknown"}, "runtime": runtime_value(runtime)?,
            "legacyConnectionIds": legacy.into_iter().cloned().collect::<Vec<_>>(),
            "desired": body.get("desired").cloned().unwrap_or_else(|| json!("enabled")),
            "createdAt": timestamp, "updatedAt": timestamp
        });
        for key in ["port", "credentialRef"] {
            if let Some(value) = body.get(key) {
                record[key] = value.clone();
            }
        }
        validate(&record)?;
        records.insert(environment_id, record.clone());
        return Ok(record);
    }

    match route {
        "environment-update" => fields(body, &["expectedRevision", "patch"])?,
        "environment-adopt-legacy" => fields(body, &["expectedRevision", "legacyConnectionId"])?,
        "environment-delete" | "environment-upgrade" => fields(body, &["expectedRevision"])?,
        _ => {
            return Err(V3Response::error(
                404,
                "not_found",
                "Environment route not found.",
            ));
        }
    }
    let id = id
        .ok_or_else(|| V3Response::error(404, "environment_not_found", "Environment not found."))?;
    let current = records
        .get(id)
        .cloned()
        .ok_or_else(|| V3Response::error(404, "environment_not_found", "Environment not found."))?;
    check_revision(&current, body)?;
    if route == "environment-delete" {
        records.remove(id);
        return Ok(Value::Null);
    }

    let mut next = current.clone();
    match route {
        "environment-update" => {
            let patch = body.get("patch").ok_or_else(invalid)?;
            fields(
                patch,
                &["label", "target", "port", "credentialRef", "desired"],
            )?;
            for (key, value) in patch.as_object().ok_or_else(invalid)? {
                if matches!(key.as_str(), "port" | "credentialRef") && value.is_null() {
                    next.as_object_mut().ok_or_else(invalid)?.remove(key);
                } else {
                    next[key] = normalize(value, key);
                }
            }
            if next.get("target") != current.get("target")
                || next.get("port") != current.get("port")
            {
                next["trust"] = json!({"state": "unknown"});
            }
        }
        "environment-adopt-legacy" => {
            let legacy = body.get("legacyConnectionId").ok_or_else(invalid)?;
            if !valid_uuid(legacy) {
                return Err(invalid());
            }
            let ids = current["legacyConnectionIds"]
                .as_array()
                .ok_or_else(invalid)?;
            if ids.iter().any(|id| {
                id.as_str()
                    .zip(legacy.as_str())
                    .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
            }) {
                return Ok(current);
            }
            if !ids.is_empty() {
                return Err(V3Response::error(
                    409,
                    "environment_exists",
                    "Environment already adopted a connection.",
                ));
            }
            check_legacy(records, legacy)?;
            next["legacyConnectionIds"] = json!([legacy]);
        }
        "environment-upgrade" => {
            if current.get("desired").and_then(Value::as_str) != Some("enabled") {
                return Err(V3Response::error(
                    403,
                    "environment_not_authorized",
                    "Environment is disabled.",
                ));
            }
            next["runtime"] = runtime_value(runtime)?;
        }
        _ => unreachable!(),
    }
    validate(&next)?;
    if next == current {
        return Ok(current);
    }
    revised(&mut next)?;
    validate(&next)?;
    records.insert(id.to_owned(), next.clone());
    Ok(next)
}

pub(super) fn pin_child(record: &mut Value, desktop_id: &str) -> Result<(), V3Response> {
    if desktop_id.is_empty() {
        return Err(invalid());
    }
    if let Some(existing) = record
        .get("childIdentity")
        .and_then(|v| v.get("desktopId"))
        .and_then(Value::as_str)
    {
        if existing == desktop_id {
            return Ok(());
        }
        return Err(V3Response::error(
            409,
            "environment_child_identity_changed",
            "Child identity changed.",
        ));
    }
    let mut next = record.clone();
    next["childIdentity"] = json!({"desktopId": desktop_id});
    revised(&mut next)?;
    validate(&next)?;
    *record = next;
    Ok(())
}

pub(super) fn pin_trust(record: &mut Value, fingerprint: &str) -> Result<(), V3Response> {
    if !fingerprint.strip_prefix("SHA256:").is_some_and(|digest| {
        digest.len() == 43
            && digest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    }) {
        return Err(invalid());
    }
    let trust = json!({"state": "pinned", "hostKeyFingerprint": fingerprint, "observedFingerprint": fingerprint});
    if record.get("trust") == Some(&trust) {
        return Ok(());
    }
    let mut next = record.clone();
    next["trust"] = trust;
    revised(&mut next)?;
    validate(&next)?;
    *record = next;
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    fn create(records: &mut Map<String, Value>) -> Value {
        mutate(
            "environment-create",
            None,
            &json!({"label": " Remote ", "target": " user@host ",
            "port": 22, "credentialRef": "agent:one"}),
            records,
            Some(json!({"hash": "a".repeat(64)})),
        )
        .unwrap()
    }

    #[test]
    fn updates_are_strict_cas_and_preserve_identity() {
        let mut records = Map::new();
        let mut record = create(&mut records);
        let id = record["environmentId"].as_str().unwrap().to_owned();
        assert_eq!(record["label"], "Remote");
        assert_eq!(record["target"], "user@host");
        pin_child(&mut record, "child").unwrap();
        let fingerprint = format!("SHA256:{}", "a".repeat(43));
        pin_trust(&mut record, &fingerprint).unwrap();
        records.insert(id.clone(), record.clone());
        let revision = record["revision"].as_u64().unwrap();
        let unchanged = mutate(
            "environment-update",
            Some(&id),
            &json!({
                "expectedRevision": revision, "patch": {"label": "Remote"}
            }),
            &mut records,
            None,
        )
        .unwrap();
        assert_eq!(unchanged, record);
        assert!(
            mutate(
                "environment-update",
                Some(&id),
                &json!({
                    "expectedRevision": 1, "patch": {"label": "changed"}
                }),
                &mut records,
                None
            )
            .is_err()
        );
        let credential = mutate(
            "environment-update",
            Some(&id),
            &json!({
                "expectedRevision": revision, "patch": {"credentialRef": null}
            }),
            &mut records,
            None,
        )
        .unwrap();
        assert_eq!(credential["trust"], record["trust"]);
        assert!(credential.get("credentialRef").is_none());
        let changed = mutate(
            "environment-update",
            Some(&id),
            &json!({
                "expectedRevision": revision + 1, "patch": {"target": "other"}
            }),
            &mut records,
            None,
        )
        .unwrap();
        assert_eq!(changed["trust"], json!({"state": "unknown"}));
        assert_eq!(changed["childIdentity"]["desktopId"], "child");
        assert!(pin_child(&mut record, "different").is_err());
        assert!(
            mutate(
                "environment-update",
                Some(&id),
                &json!({
                    "expectedRevision": revision + 2, "patch": {"runtime": {}}
                }),
                &mut records,
                None
            )
            .is_err()
        );
    }

    #[test]
    fn adoption_upgrade_and_delete_preserve_namespace_and_revision() {
        let mut records = Map::new();
        let first = create(&mut records);
        let second = create(&mut records);
        let a = first["environmentId"].as_str().unwrap();
        let b = second["environmentId"].as_str().unwrap();
        let legacy = Uuid::new_v4().to_string();
        let adopted = mutate(
            "environment-adopt-legacy",
            Some(a),
            &json!({
                "expectedRevision": 1, "legacyConnectionId": legacy
            }),
            &mut records,
            None,
        )
        .unwrap();
        assert_eq!(adopted["revision"], 2);
        assert_eq!(
            mutate(
                "environment-adopt-legacy",
                Some(a),
                &json!({
                    "expectedRevision": 2, "legacyConnectionId": legacy
                }),
                &mut records,
                None
            )
            .unwrap(),
            adopted
        );
        assert!(
            mutate(
                "environment-adopt-legacy",
                Some(b),
                &json!({
                    "expectedRevision": 1, "legacyConnectionId": legacy
                }),
                &mut records,
                None
            )
            .is_err()
        );
        assert!(
            mutate(
                "environment-adopt-legacy",
                Some(b),
                &json!({
                    "expectedRevision": 1, "legacyConnectionId": b
                }),
                &mut records,
                None
            )
            .is_err()
        );
        let upgraded = mutate(
            "environment-upgrade",
            Some(a),
            &json!({"expectedRevision": 2}),
            &mut records,
            Some(json!({"hash": "b".repeat(64)})),
        )
        .unwrap();
        assert_eq!(upgraded["revision"], 3);
        assert!(
            mutate(
                "environment-delete",
                Some(a),
                &json!({"expectedRevision": 2}),
                &mut records,
                None
            )
            .is_err()
        );
        assert_eq!(
            mutate(
                "environment-delete",
                Some(a),
                &json!({"expectedRevision": 3}),
                &mut records,
                None
            )
            .unwrap(),
            Value::Null
        );
        assert!(!records.contains_key(a));
    }

    #[test]
    fn invalid_inputs_never_change_records() {
        let mut records = Map::new();
        for body in [
            json!({"label": "x", "target": "-bad"}),
            json!({"label": "x", "target": "host", "credentialRef": "../secret"}),
            json!({"label": "x", "target": "host", "port": null}),
            json!({"label": "x", "target": "host", "runtime": {"hash": "a".repeat(64)}}),
        ] {
            assert!(
                mutate(
                    "environment-create",
                    None,
                    &body,
                    &mut records,
                    Some(json!({"hash": "a".repeat(64)}))
                )
                .is_err()
            );
            assert!(records.is_empty());
        }
        let record = create(&mut records);
        let id = record["environmentId"].as_str().unwrap();
        assert!(
            mutate(
                "environment-upgrade",
                Some(id),
                &json!({"expectedRevision": 1}),
                &mut records,
                Some(json!({"hash": "bad"}))
            )
            .is_err()
        );
        assert_eq!(records[id], record);
        let mut pinned = record.clone();
        assert!(pin_trust(&mut pinned, "bad").is_err());
        assert_eq!(pinned, record);
    }
}
