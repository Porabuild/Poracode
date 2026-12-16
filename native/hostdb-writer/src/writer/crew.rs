//! Match threadCrewBindingSchema and pinThreadConfigCrew on persisted JSON.
//! Only rewrite complete, recognized bindings. Malformed and future data
//! must survive a round trip byte-for-byte.
use serde_json::Value;

fn fields(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|o| o.keys().all(|key| keys.contains(&key.as_str())))
}

fn string(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| (min..=max).contains(&s.encode_utf16().count()))
}

fn selection(value: &Value) -> bool {
    fields(
        value,
        &[
            "agentKind",
            "model",
            "runtimeVariant",
            "effort",
            "fast",
            "contextSize",
        ],
    ) && string(&value["agentKind"], 1, 128)
        && string(&value["model"], 1, 256)
        && ["runtimeVariant", "effort", "contextSize"]
            .iter()
            .all(|key| value.get(*key).is_none_or(|v| string(v, 1, 64)))
        && value.get("fast").is_none_or(Value::is_boolean)
}

fn version(crew: &Value) -> Option<u64> {
    let current = crew.get("version")?.as_u64()?;
    let roles = crew.get("roles")?.as_array()?;
    if !matches!(current, 1..=3)
        || !(1..=64).contains(&roles.len())
        || !fields(crew, &["version", "crewId", "name", "policy", "roles"])
        || !matches!(crew.get("policy")?.as_str()?, "crew-only" | "crew-first")
        || !crew.get("crewId").is_none_or(|v| string(v, 1, 64))
        || !crew.get("name").is_none_or(|v| string(v, 1, 40))
    {
        return None;
    }
    let mut large = roles.len() > 6;
    let mut pinned = false;
    for role in roles {
        let id = role.get("id")?.as_str()?;
        if !fields(
            role,
            &[
                "id",
                "label",
                "brief",
                "noEdits",
                "selection",
                "fallbacks",
                "parallel",
            ],
        ) || !(1..=32).contains(&id.len())
            || id.starts_with('-')
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || !string(&role["label"], 1, 24)
            || !role.get("brief").is_none_or(|v| string(v, 0, 160))
            || role
                .get("noEdits")
                .is_some_and(|v| v.as_bool() != Some(true))
        {
            return None;
        }
        if let Some(parallel) = role.get("parallel") {
            let count = parallel.as_u64()?;
            if !(1..=64).contains(&count) {
                return None;
            }
            large |= count > 4;
        }
        let fallbacks = match role.get("fallbacks") {
            None => &[][..],
            Some(Value::Array(items)) if items.len() <= 3 => items.as_slice(),
            _ => return None,
        };
        for member in std::iter::once(role.get("selection")?).chain(fallbacks) {
            if !selection(member) {
                return None;
            }
            pinned |= member.get("runtimeVariant").is_some();
        }
    }
    Some(if large {
        3
    } else if pinned || current == 2 {
        2
    } else {
        1
    })
}

pub(super) fn pin(thread: &mut Value) {
    if let Some(config) = thread.get_mut("config") {
        pin_config(config);
    }
}

pub(super) fn pin_config(config: &mut Value) {
    if let Some(crew) = config.get_mut("crew")
        && let Some(target) = version(crew)
        && let Some(record) = crew.as_object_mut()
    {
        record.insert("version".into(), Value::from(target));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pins_large_and_runtime_specific_crews_but_leaves_unknown_data_unchanged() {
        let role = json!({"id":"a","label":"A","selection":{"agentKind":"codex","model":"m"}});
        let mut crew = json!({"version":3,"policy":"crew-only","roles":[role]});
        assert_eq!(version(&crew), Some(1));
        crew["roles"][0]["fallbacks"] =
            json!([{"agentKind":"grok","model":"m","runtimeVariant":"sdk"}]);
        assert_eq!(version(&crew), Some(2));
        crew["roles"][0]["parallel"] = json!(5);
        crew["version"] = json!(1);
        assert_eq!(version(&crew), Some(3));
        crew["version"] = json!(4);
        assert_eq!(version(&crew), None);
        crew["version"] = json!(1);
        crew["roles"][0]["unknown"] = json!(true);
        assert_eq!(version(&crew), None);
    }
}
