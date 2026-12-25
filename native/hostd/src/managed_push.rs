//! Managed persistence for paired push registrations.
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const FORMAT_VERSION: u64 = 2;
const FIELDS: &[&str] = &[
    "deviceId",
    "platform",
    "deviceToken",
    "pushToStartToken",
    "activityTokens",
    "webPushSubscription",
    "webAppBasePath",
    "appVersion",
    "routing",
    "alertPreferences",
    "updatedAt",
];

#[derive(Debug)]
struct Store {
    registrations: BTreeMap<String, Value>,
    writable: bool,
}

impl Store {
    fn open(root: &Path) -> Self {
        let path = file_path(root);
        let unavailable = || Self {
            registrations: BTreeMap::new(),
            writable: false,
        };
        // A damaged file starts over: devices register again on their own.
        let empty = || Self {
            registrations: BTreeMap::new(),
            writable: true,
        };
        match path.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return empty(),
            Ok(meta) if meta.is_file() => (),
            _ => return unavailable(),
        }
        let Ok(bytes) = std::fs::read(&path) else {
            return unavailable();
        };
        let Ok(raw) = serde_json::from_slice::<Value>(&bytes) else {
            return empty();
        };
        let version = raw.get("formatVersion").and_then(Value::as_u64);
        if raw.get("formatVersion").is_some() && !matches!(version, Some(1 | 2)) {
            return unavailable();
        }
        let Some(items) = raw.get("registrations").and_then(Value::as_array) else {
            return empty();
        };
        if items
            .iter()
            .any(|item| !valid_stored(item, version.unwrap_or(0)))
        {
            return empty();
        }
        let mut registrations = BTreeMap::new();
        for item in items {
            let mut row = project_fields(item);
            if let Some(fields) = row.as_object_mut() {
                if version.is_none() {
                    fields.remove("routing");
                }
                if version != Some(2) {
                    fields.remove("alertPreferences");
                }
            }
            registrations.insert(identity(&row), row);
        }
        Self {
            registrations,
            writable: true,
        }
    }

    fn rows(self) -> Value {
        Value::Array(self.registrations.into_values().collect())
    }

    fn persist(&self, root: &Path) -> Result<(), String> {
        if !self.writable {
            return Err("push registration file is unreadable or uses a newer format".into());
        }
        let path = file_path(root);
        let file = json!({
          "formatVersion":FORMAT_VERSION,
          "registrations":self.registrations.values().collect::<Vec<_>>()
        });
        let text = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())? + "\n";
        crate::private_file::replace(&path, &text).map_err(|e| e.to_string())
    }
}

fn file_path(root: &Path) -> PathBuf {
    root.join("push-registrations.json")
}
fn project_fields(value: &Value) -> Value {
    let Some(object) = value.as_object() else {
        return Value::Null;
    };
    let mut out = Map::new();
    for field in FIELDS {
        if let Some(v) = object.get(*field) {
            out.insert((*field).into(), v.clone());
        }
    }
    if !out.contains_key("activityTokens") {
        out.insert("activityTokens".into(), json!({}));
    }
    if let Some(Value::String(id)) = out
        .get_mut("routing")
        .and_then(|r| r.get_mut("clientConnectionId"))
    {
        id.make_ascii_lowercase();
    }
    Value::Object(out)
}
fn routing(value: &Value) -> Option<&Value> {
    value.get("routing").filter(|r| r.is_object())
}
pub(crate) fn identity(value: &Value) -> String {
    if let Some(route) = routing(value) {
        let id = route
            .get("clientConnectionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        format!("routed:{id}")
    } else {
        format!(
            "legacy:{}",
            value.get("deviceId").and_then(Value::as_str).unwrap_or("")
        )
    }
}
fn valid_stored(v: &Value, version: u64) -> bool {
    let Some(id) = v.get("deviceId").and_then(Value::as_str) else {
        return false;
    };
    if id.is_empty()
        || !matches!(
            v.get("platform").and_then(Value::as_str),
            Some("ios" | "android" | "web")
        )
        || v.get("updatedAt").and_then(Value::as_u64).is_none()
    {
        return false;
    }
    if v.get("activityTokens")
        .and_then(Value::as_object)
        .is_none_or(|m| {
            m.iter()
                .any(|(k, t)| k.is_empty() || t.as_str().is_none_or(str::is_empty))
        })
    {
        return false;
    }
    for field in [
        "deviceToken",
        "pushToStartToken",
        "appVersion",
        "webAppBasePath",
    ] {
        if v.get(field)
            .is_some_and(|x| x.as_str().is_none_or(str::is_empty))
        {
            return false;
        }
    }
    if version >= 1 && v.get("routing").is_some_and(|r| !valid_routing(r)) {
        return false;
    }
    if version == 2
        && v.get("alertPreferences")
            .is_some_and(|x| !valid_preferences(x))
    {
        return false;
    }
    if v.get("webPushSubscription")
        .is_some_and(|x| !valid_subscription(x))
    {
        return false;
    }
    true
}
fn valid_routing(v: &Value) -> bool {
    v.get("version").and_then(Value::as_u64) == Some(1)
        && v.get("clientConnectionId")
            .and_then(Value::as_str)
            .is_some_and(valid_uuid)
        && v.get("desktopId")
            .and_then(Value::as_str)
            .is_some_and(valid_route_id)
}
fn valid_uuid(s: &str) -> bool {
    s.len() == 36 && uuid::Uuid::parse_str(s).is_ok()
}
fn valid_route_id(s: &str) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= 512 && !s.bytes().any(|b| b.is_ascii_control())
}
fn valid_preferences(v: &Value) -> bool {
    v.get("sound").is_some_and(Value::is_boolean)
        && ["done", "needsAttention", "error"].iter().all(|k| {
            v.pointer(&format!("/statuses/{k}"))
                .is_some_and(Value::is_boolean)
        })
}
fn valid_subscription(v: &Value) -> bool {
    v.get("endpoint")
        .and_then(Value::as_str)
        .is_some_and(|s| s.starts_with("https://") || s.starts_with("http://"))
        && (v.get("expirationTime").is_some_and(Value::is_null)
            || v.get("expirationTime").and_then(Value::as_u64).is_some())
        && v.pointer("/keys/p256dh")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        && v.pointer("/keys/auth")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
}
fn valid_incoming(v: &Value) -> bool {
    let mut stored = project_fields(v);
    stored["updatedAt"] = json!(0);
    if !valid_stored(&stored, 2)
        || v.get("deviceId")
            .and_then(Value::as_str)
            .is_none_or(|s| s.encode_utf16().count() < 8)
    {
        return false;
    }
    let platform = v["platform"].as_str().unwrap_or("");
    if platform == "android"
        && (v.get("pushToStartToken").is_some() || v.get("activityTokens").is_some())
    {
        return false;
    }
    if platform != "web"
        && (v.get("webPushSubscription").is_some() || v.get("webAppBasePath").is_some())
    {
        return false;
    }
    if platform == "web"
        && (!v
            .pointer("/webPushSubscription/endpoint")
            .and_then(Value::as_str)
            .is_some_and(|x| x.starts_with("https://"))
            || v["webAppBasePath"].as_str().is_none_or(|x| {
                !x.starts_with('/') || x.starts_with("//") || x.contains(['?', '#'])
            }))
    {
        return false;
    }
    if platform == "web"
        && (v.get("routing").is_some()
            || v.get("alertPreferences").is_some()
            || v.get("deviceToken").is_some()
            || v.get("pushToStartToken").is_some()
            || v.get("activityTokens").is_some()
            || v.get("webPushSubscription").is_none()
            || v.get("webAppBasePath").is_none())
    {
        return false;
    }
    true
}
fn same_identity(a: &Value, b: &Value) -> bool {
    a["deviceId"] == b["deviceId"]
        && a["platform"] == b["platform"]
        && a.pointer("/routing/clientConnectionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .eq_ignore_ascii_case(
                b.pointer("/routing/clientConnectionId")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            )
        && a.pointer("/routing/desktopId") == b.pointer("/routing/desktopId")
}
fn matches_token(current: &Value, sent: &Value, reference: &Value) -> bool {
    if !same_identity(current, sent) {
        return false;
    }
    match reference.get("kind").and_then(Value::as_str) {
        Some("web") => {
            current.get("webPushSubscription").is_some()
                && current.get("webPushSubscription") == sent.get("webPushSubscription")
        }
        Some("device") => {
            current.get("deviceToken").is_some()
                && current.get("deviceToken") == sent.get("deviceToken")
        }
        Some("pushToStart") => {
            current.get("pushToStartToken").is_some()
                && current.get("pushToStartToken") == sent.get("pushToStartToken")
        }
        Some("activity") => reference
            .get("activityId")
            .and_then(Value::as_str)
            .is_some_and(|id| {
                current["activityTokens"].get(id).is_some()
                    && current["activityTokens"].get(id) == sent["activityTokens"].get(id)
            }),
        _ => false,
    }
}

pub fn dispatch(root: &Path, op: &str, params: &Value) -> Result<Value, String> {
    let mut store = Store::open(root);
    if op != "host.push.list" && !store.writable {
        return Err("push registration file is unreadable or uses a newer format".into());
    }
    match op {
        "host.push.list" => Ok(store.rows()),
        "host.push.upsert" => {
            let incoming = params
                .get("registration")
                .ok_or("registration is required")?;
            if !valid_incoming(incoming) {
                return Err("invalid push registration".into());
            }
            let mut next = project_fields(incoming);

            let key = identity(&next);
            let existing = store.registrations.get(&key);
            let old = existing.filter(|v| v["platform"] == next["platform"]);

            for field in [
                "deviceToken",
                "pushToStartToken",
                "webPushSubscription",
                "webAppBasePath",
                "appVersion",
                "alertPreferences",
            ] {
                if next.get(field).is_none()
                    && let Some(v) = old.and_then(|v| v.get(field))
                {
                    next[field] = v.clone();
                }
            }
            if let Some(old_activity) = old
                .and_then(|v| v.get("activityTokens"))
                .and_then(Value::as_object)
            {
                let mut merged = old_activity.clone();
                if let Some(new_activity) = next.get("activityTokens").and_then(Value::as_object) {
                    merged.extend(new_activity.clone());
                }
                next["activityTokens"] = Value::Object(merged);
            }
            next["updatedAt"] = json!(now_ms());
            if next.get("routing").is_some() {
                store.registrations.remove(&format!(
                    "legacy:{}",
                    next["deviceId"].as_str().unwrap_or("")
                ));
            }
            store.registrations.insert(key, next);
            store.persist(root)?;
            Ok(store.rows())
        }
        "host.push.remove" => {
            let id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or("deviceId is required")?;
            let before = store.registrations.len();
            if let Some(route) = params.get("routing") {
                if !valid_routing(route) {
                    return Err("invalid routing identity".into());
                }
                let key = identity(&json!({"deviceId":id,"routing":route}));
                if store
                    .registrations
                    .get(&key)
                    .is_some_and(|v| v["deviceId"] == id)
                {
                    store.registrations.remove(&key);
                }
            } else {
                store.registrations.retain(|_, v| v["deviceId"] != id);
            }
            if store.registrations.len() != before {
                store.persist(root)?;
            }
            Ok(store.rows())
        }
        "host.push.removeToken" => {
            let sent = params.get("sent").ok_or("sent registration is required")?;
            let reference = params.get("ref").ok_or("token reference is required")?;
            let key = identity(sent);
            let Some(mut current) = store.registrations.get(&key).cloned() else {
                return Ok(store.rows());
            };
            if !matches_token(&current, sent, reference) {
                return Ok(store.rows());
            }
            match reference["kind"].as_str().unwrap_or("") {
                "device" => {
                    if let Some(object) = current.as_object_mut() {
                        object.remove("deviceToken");
                    }
                }
                "pushToStart" => {
                    if let Some(object) = current.as_object_mut() {
                        object.remove("pushToStartToken");
                    }
                }
                "activity" => {
                    let id = reference["activityId"]
                        .as_str()
                        .ok_or("activityId required")?;
                    let Some(tokens) = current
                        .get_mut("activityTokens")
                        .and_then(Value::as_object_mut)
                    else {
                        return Ok(store.rows());
                    };
                    if tokens.remove(id).is_none() {
                        return Ok(store.rows());
                    }
                }
                "web" => {
                    if let Some(object) = current.as_object_mut() {
                        object.remove("webPushSubscription");
                        object.remove("webAppBasePath");
                    }
                }
                _ => return Err("invalid token reference".into()),
            }
            let any = current.get("deviceToken").is_some()
                || current.get("pushToStartToken").is_some()
                || current.get("webPushSubscription").is_some()
                || current
                    .get("activityTokens")
                    .and_then(Value::as_object)
                    .is_some_and(|m| !m.is_empty());
            if any {
                current["updatedAt"] = json!(now_ms());
                store.registrations.insert(key, current);
            } else {
                store.registrations.remove(&key);
            }
            store.persist(root)?;
            Ok(store.rows())
        }
        _ => Err(format!("unsupported managed push operation: {op}")),
    }
}
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    #[test]
    fn upgrades_legacy_and_routed_rows() {
        let d = tempdir().unwrap();
        let route = json!({"version":1,"clientConnectionId":"ABCDEFAB-1234-4123-8123-123456789ABC","desktopId":"Mac / 🍎"});
        let row = json!({"platform":"android","deviceId":"android-1","activityTokens":{},"deviceToken":"token","updatedAt":5,"routing":route,"alertPreferences":{}});
        for version in [0, 1] {
            let mut file = json!({"registrations":[row]});
            let mut incoming = json!({"platform":"android","deviceId":"android-1"});
            if version == 1 {
                file["formatVersion"] = json!(1);
                incoming["routing"] = route.clone();
            }
            std::fs::write(file_path(d.path()), file.to_string()).unwrap();
            let rows = dispatch(
                d.path(),
                "host.push.upsert",
                &json!({"registration":incoming}),
            )
            .unwrap();
            assert_eq!(rows[0]["deviceToken"], "token");
            assert_eq!(rows[0].get("routing").is_some(), version == 1);
            if version == 1 {
                assert_eq!(
                    rows[0]["routing"]["clientConnectionId"],
                    "abcdefab-1234-4123-8123-123456789abc"
                );
            }
            let persisted: Value =
                serde_json::from_slice(&std::fs::read(file_path(d.path())).unwrap()).unwrap();
            assert_eq!(persisted["formatVersion"], 2);
        }
    }
    #[test]
    fn activity_ids_are_literal() {
        let d = tempdir().unwrap();
        let incoming =
            json!({"platform":"ios","deviceId":"device-1","activityTokens":{"a/~":"token"}});
        dispatch(
            d.path(),
            "host.push.upsert",
            &json!({"registration":incoming}),
        )
        .unwrap();
        let rows = dispatch(
            d.path(),
            "host.push.removeToken",
            &json!({"sent":incoming,"ref":{"kind":"activity","activityId":"a/~"}}),
        )
        .unwrap();
        assert_eq!(rows, json!([]));
    }
    #[test]
    fn a_damaged_file_is_replaced_by_the_next_registration() {
        let incoming = json!({"platform":"ios","deviceId":"device-1","deviceToken":"token"});
        for damaged in [
            &[255_u8][..],
            b"",
            b"{ truncated",
            b"[]",
            br#"{"formatVersion":2}"#,
            br#"{"formatVersion":2,"registrations":[{"deviceId":""}]}"#,
        ] {
            let d = tempdir().unwrap();
            std::fs::write(file_path(d.path()), damaged).unwrap();
            assert_eq!(
                dispatch(d.path(), "host.push.list", &json!({})).unwrap(),
                json!([])
            );
            // Reading alone leaves the file as it was.
            assert_eq!(std::fs::read(file_path(d.path())).unwrap(), damaged);
            let rows = dispatch(
                d.path(),
                "host.push.upsert",
                &json!({"registration":incoming}),
            )
            .unwrap();
            assert_eq!(rows[0]["deviceToken"], "token", "{damaged:?}");
            assert_eq!(
                dispatch(d.path(), "host.push.list", &json!({})).unwrap(),
                rows
            );
        }
        // Something that cannot be read at all is left alone.
        let d = tempdir().unwrap();
        std::fs::create_dir(file_path(d.path())).unwrap();
        dispatch(
            d.path(),
            "host.push.upsert",
            &json!({"registration":incoming}),
        )
        .unwrap_err();
    }
    use super::*;
    use tempfile::tempdir;
    #[test]
    fn upsert_remove_and_future_version_guard() {
        let d = tempdir().unwrap();
        let reg =
            json!({"deviceId":"device-123","platform":"ios","deviceToken":"a","activityTokens":{}});
        let result = dispatch(d.path(), "host.push.upsert", &json!({"registration":reg})).unwrap();
        assert_eq!(result.as_array().unwrap().len(), 1);
        dispatch(
            d.path(),
            "host.push.remove",
            &json!({"deviceId":"device-123"}),
        )
        .unwrap();
        assert_eq!(
            dispatch(d.path(), "host.push.list", &json!({})).unwrap(),
            json!([])
        );
        std::fs::write(
            file_path(d.path()),
            r#"{"formatVersion":99,"registrations":[]}"#,
        )
        .unwrap();
        assert!(
            dispatch(
                d.path(),
                "host.push.upsert",
                &json!({"registration":{"deviceId":"device-123","platform":"ios"}})
            )
            .is_err()
        );
        assert_eq!(
            std::fs::read_to_string(file_path(d.path())).unwrap(),
            r#"{"formatVersion":99,"registrations":[]}"#
        );
    }
    #[test]
    fn preserves_token_refresh_when_removing_stale_credential() {
        let d = tempdir().unwrap();
        let old = json!({"deviceId":"device-123","platform":"ios","deviceToken":"old","activityTokens":{}});
        let new = json!({"deviceId":"device-123","platform":"ios","deviceToken":"new","activityTokens":{}});
        dispatch(d.path(), "host.push.upsert", &json!({"registration":old})).unwrap();
        dispatch(d.path(), "host.push.upsert", &json!({"registration":new})).unwrap();
        let current=dispatch(d.path(),"host.push.removeToken",&json!({"sent":{"deviceId":"device-123","platform":"ios","deviceToken":"old","activityTokens":{}},"ref":{"kind":"device"}})).unwrap();
        assert_eq!(current[0]["deviceToken"], "new");
    }
}
