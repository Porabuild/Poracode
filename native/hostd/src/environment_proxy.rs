//! Native Remote Environment management store, raw HTTP streaming proxy,
//! and bidirectional RFC 6455 WebSocket upgrade tunnel
//! (`/api/environments/{environmentId}/proxy/{rawChildPath}`).

mod controller;
mod http;
mod identity;
mod observed;
mod records;
mod store;
mod trust;

pub use controller::{EnvironmentReconnectSuppression, EnvironmentRuntime};

use crate::socket::PrivateClone as _;
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Map, Value, json};
use url::Url;
use uuid::Uuid;

use crate::auth::{AuthStore, AuthenticatedSession};
use crate::http::{Connection, MAX_WS_HANDLERS};
use crate::http_v3::{V3DispatchContext, V3Request, V3Response};
use crate::private_file;
use crate::ws::WsReservation;

const ENVIRONMENTS_FILE_NAME: &str = "remote-environments.json";
const ENVIRONMENTS_FORMAT_VERSION: u64 = 1;
/// Matches what a client accepts (`DEFAULT_REMOTE_RESPONSE_MAX_BYTES`).
const MAX_PROXY_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
/// Above this, only a couple of responses are buffered at once.
const ORDINARY_PROXY_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const MAX_WS_HANDSHAKE_BYTES: usize = 32 * 1024;
const PROXY_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const PROXY_IO_TIMEOUT: Duration = Duration::from_secs(15);

static ENV_STORE_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

fn lock_for(base_dir: &Path) -> Arc<Mutex<()>> {
    let map = ENV_STORE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(
        guard
            .entry(base_dir.to_path_buf())
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProxyTarget {
    pub environment_id: String,
    pub raw_child_path: String,
    pub raw_query: String,
}

/// Strict path parser and traversal guard matching `managed_routes::parse_request_target`
/// (`C2`: zero decoding before checking for encoded slashes/backslashes/dots/controls).
pub fn parse_proxy_target(
    target: &str,
) -> Result<Option<ProxyTarget>, (&'static str, &'static str)> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let prefix = "/api/environments/";
    if !path.starts_with(prefix) {
        return Ok(None);
    }
    let after = &path[prefix.len()..];
    let Some((id, rest)) = after.split_once('/') else {
        return Ok(None);
    };
    if id.is_empty() {
        return Ok(None);
    }
    let (first, child) = rest.split_once('/').unwrap_or((rest, ""));
    if first != "proxy" {
        if first == "." || first == ".." || contains_encoded_separator_or_dot(first) {
            return Err((
                "invalid_environment_proxy_path",
                "Invalid environment proxy path.",
            ));
        }
        return Ok(None);
    }
    if !valid_environment_id(id) {
        return Err((
            "invalid_environment_proxy_path",
            "Invalid environment identifier.",
        ));
    }
    let raw_child_path = if child.is_empty() {
        "/".to_owned()
    } else {
        format!("/{child}")
    };
    if unsafe_child_path(&raw_child_path) {
        return Err((
            "invalid_environment_proxy_path",
            "Environment proxy path traversal is forbidden.",
        ));
    }
    Ok(Some(ProxyTarget {
        environment_id: id.to_owned(),
        raw_child_path,
        raw_query: query.to_owned(),
    }))
}

// Preserve the child query byte-for-byte while removing parent credentials,
// including percent-encoded spellings of the parameter names.
fn strip_parent_query(query: &str, media: bool) -> String {
    query
        .split('&')
        .filter(|part| {
            let key = part.split('=').next().unwrap_or_default();
            let decoded = url::form_urlencoded::parse(key.as_bytes())
                .next()
                .map(|(key, _)| key);
            !decoded
                .is_some_and(|key| key == "parentTicket" || (media && key == "parentMediaTicket"))
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn valid_environment_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '-'))
}

fn contains_encoded_separator_or_dot(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    lower.contains("%2f") || lower.contains("%5c") || lower.contains("%2e")
}

fn unsafe_child_path(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    if !path.starts_with('/') || path.starts_with("//") {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    if lower.contains('\\') || lower.contains("%2f") || lower.contains("%5c") {
        return true;
    }
    let bytes = lower.as_bytes();
    let control = |pair: &[u8]| {
        matches!(pair, [b'0' | b'1', x, ..] if x.is_ascii_hexdigit()) || pair.starts_with(b"7f")
    };
    for (i, &byte) in bytes.iter().enumerate() {
        if byte.is_ascii_control() {
            return true;
        }
        if byte == b'%' {
            let tail = &bytes[i + 1..];
            if control(tail) || tail.strip_prefix(b"25").is_some_and(control) {
                return true;
            }
        }
    }
    lower
        .split('/')
        .any(|segment| matches!(segment.replace("%2e", ".").as_str(), "." | ".."))
}

const MAX_STORE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_ENVIRONMENTS: usize = 1000;

fn read_bounded_store_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Environment store is unavailable.".to_owned()),
    };
    let metadata = file
        .metadata()
        .map_err(|_| "Environment store is unavailable.".to_owned())?;
    if !metadata.is_file() || metadata.len() > MAX_STORE_BYTES {
        return Err("Environment store is invalid or exceeds the size limit.".to_owned());
    }
    let mut raw = Vec::new();
    file.take(MAX_STORE_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "Environment store is unavailable.".to_owned())?;
    if raw.len() as u64 > MAX_STORE_BYTES {
        return Err("Environment store exceeds the size limit.".to_owned());
    }
    Ok(Some(raw))
}

fn valid_uuid(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 36
            && Uuid::parse_str(s).is_ok_and(|id| {
                id.is_nil()
                    || id.is_max()
                    || (matches!(id.get_version_num(), 1..=8)
                        && id.get_variant() == uuid::Variant::RFC4122)
            })
    })
}

fn valid_credential_ref(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        (1..=128).contains(&s.len())
            && s.as_bytes()[0].is_ascii_alphanumeric()
            && !s.contains("..")
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    })
}

fn node_environment_projection(record: &Value) -> Option<Value> {
    let obj = record.as_object()?;
    let fields = [
        "environmentId",
        "revision",
        "label",
        "target",
        "port",
        "credentialRef",
        "trust",
        "runtime",
        "childIdentity",
        "legacyConnectionIds",
        "desired",
        "createdAt",
        "updatedAt",
    ];
    if !obj.keys().all(|key| fields.contains(&key.as_str())) {
        return None;
    }

    let valid_fingerprint = |value: &Value| {
        value
            .as_str()
            .and_then(|s| s.strip_prefix("SHA256:"))
            .is_some_and(|s| {
                s.len() == 43
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
            })
    };
    if !valid_uuid(obj.get("environmentId")?)
        || !(1..=9007199254740991).contains(&obj.get("revision")?.as_u64()?)
        || !obj
            .get("label")?
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.trim().encode_utf16().count() <= 100)
        || !obj.get("target")?.as_str().is_some_and(|s| {
            let s = s.trim();
            let mut parts = s.split('@');
            !s.is_empty()
                && s.encode_utf16().count() <= 255
                && !s.starts_with('-')
                && parts.clone().count() <= 2
                && parts.all(|p| {
                    !p.is_empty()
                        && !p
                            .chars()
                            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | ':'))
                })
        })
        || obj
            .get("port")
            .is_some_and(|v| !v.as_u64().is_some_and(|n| (1..=65535).contains(&n)))
        || obj
            .get("credentialRef")
            .is_some_and(|v| !valid_credential_ref(v))
        || !matches!(obj.get("desired")?.as_str(), Some("enabled" | "disabled"))
        || !obj
            .get("createdAt")?
            .as_u64()
            .is_some_and(|n| n <= 9007199254740991)
        || !obj
            .get("updatedAt")?
            .as_u64()
            .is_some_and(|n| n <= 9007199254740991)
    {
        return None;
    }
    let trust = obj.get("trust")?.as_object()?;
    match trust.get("state")?.as_str()? {
        "unknown" if trust.len() == 1 => {}
        "observed" if trust.len() == 2 && valid_fingerprint(trust.get("observedFingerprint")?) => {}
        "pinned"
            if trust.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "state" | "hostKeyFingerprint" | "observedFingerprint"
                )
            }) && valid_fingerprint(trust.get("hostKeyFingerprint")?)
                && trust
                    .get("observedFingerprint")
                    .is_none_or(valid_fingerprint) => {}
        _ => return None,
    }
    let runtime = obj.get("runtime")?.as_object()?;
    if !runtime
        .keys()
        .all(|k| matches!(k.as_str(), "hash" | "appVersion"))
        || !runtime.get("hash")?.as_str().is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        || runtime.get("appVersion").is_some_and(|v| {
            !v.as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.trim().encode_utf16().count() <= 64)
        })
        || obj.get("childIdentity").is_some_and(|v| {
            !v.as_object().is_some_and(|o| {
                o.len() == 1
                    && o.get("desktopId")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
            })
        })
        || !obj
            .get("legacyConnectionIds")?
            .as_array()?
            .iter()
            .all(valid_uuid)
        || obj.get("legacyConnectionIds")?.as_array()?.len() > 1
    {
        return None;
    }
    let mut projection = Map::new();
    for key in [
        "environmentId",
        "revision",
        "label",
        "target",
        "port",
        "trust",
        "runtime",
        "childIdentity",
        "legacyConnectionIds",
        "desired",
        "createdAt",
        "updatedAt",
    ] {
        if let Some(value) = obj.get(key) {
            projection.insert(key.to_owned(), value.clone());
        }
    }
    projection.insert(
        "credential".to_owned(),
        json!(if obj.contains_key("credentialRef") {
            "configured"
        } else {
            "none"
        }),
    );
    projection.insert("state".to_owned(), json!("disconnected"));
    Some(Value::Object(projection))
}

fn read_node_environments(base_dir: &Path) -> Result<Map<String, Value>, String> {
    let mut records = store::read(base_dir)?;
    for record in records.values_mut() {
        *record = node_environment_projection(record).ok_or("Invalid environment record.")?;
    }
    Ok(records)
}

fn check_environment_id_collisions(
    native: &Map<String, Value>,
    node: &Map<String, Value>,
) -> Result<(), V3Response> {
    let mut ids = std::collections::HashSet::new();
    if native
        .keys()
        .chain(node.keys())
        .any(|id| !ids.insert(id.to_ascii_lowercase()))
    {
        return Err(store_error(
            "Environment stores contain conflicting identifiers.",
        ));
    }
    for record in native.values().chain(node.values()) {
        for legacy_id in record.get("legacyConnectionId").into_iter().chain(
            record
                .get("legacyConnectionIds")
                .and_then(Value::as_array)
                .into_iter()
                .flatten(),
        ) {
            if !valid_uuid(legacy_id)
                || legacy_id
                    .as_str()
                    .is_none_or(|id| !ids.insert(id.to_ascii_lowercase()))
            {
                return Err(store_error(
                    "Environment stores contain conflicting identifiers.",
                ));
            }
        }
    }
    Ok(())
}

fn read_store(base_dir: &Path) -> Result<Map<String, Value>, String> {
    let Some(raw) = read_bounded_store_file(&base_dir.join(ENVIRONMENTS_FILE_NAME))? else {
        return Ok(Map::new());
    };
    let mut val: Value =
        serde_json::from_slice(&raw).map_err(|_| "Environment store is invalid.".to_owned())?;
    if val.get("formatVersion").and_then(Value::as_u64) != Some(ENVIRONMENTS_FORMAT_VERSION)
        || val.as_object().is_none_or(|obj| obj.len() != 2)
    {
        return Err("Environment store format is unsupported.".to_owned());
    }
    let Value::Object(envs) = val["environments"].take() else {
        return Err("Environment store is invalid.".to_owned());
    };
    if envs.len() > MAX_ENVIRONMENTS
        || envs.iter().any(|(id, rec)| {
            !valid_environment_id(id)
                || !valid_environment_config(rec)
                || rec.get("id").and_then(Value::as_str) != Some(id)
        })
    {
        return Err("Environment store is invalid or exceeds the record limit.".to_owned());
    }
    Ok(envs)
}

fn store_error(message: &str) -> V3Response {
    V3Response::error(503, "environment_store_error", message)
}

fn load_store(base_dir: &Path) -> Result<Map<String, Value>, V3Response> {
    read_store(base_dir).map_err(|error| store_error(&error))
}

fn write_store(base_dir: &Path, envs: &Map<String, Value>) -> Result<(), String> {
    // Refuse to replace an unreadable or unsupported store, including on first write.
    read_store(base_dir)?;
    if envs.len() > MAX_ENVIRONMENTS
        || envs.iter().any(|(id, rec)| {
            !valid_environment_id(id)
                || !valid_environment_config(rec)
                || rec.get("id").and_then(Value::as_str) != Some(id)
        })
    {
        return Err("Environment store is invalid or exceeds the record limit.".to_owned());
    }
    let node = read_node_environments(base_dir)?;
    check_environment_id_collisions(envs, &node)
        .map_err(|_| "Environment stores contain conflicting identifiers.".to_owned())?;
    let path = base_dir.join(ENVIRONMENTS_FILE_NAME);
    let doc = json!({
        "formatVersion": ENVIRONMENTS_FORMAT_VERSION,
        "environments": envs,
    });
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())? + "\n";
    if text.len() as u64 > MAX_STORE_BYTES {
        return Err("Environment store exceeds the size limit.".to_owned());
    }
    private_file::replace(&path, &text)
        .map_err(|_| "Environment store could not be saved.".to_owned())
}

fn public_projection(rec: &Value) -> Value {
    let Some(obj) = rec.as_object() else {
        return json!({});
    };
    let mut out = Map::new();
    for key in [
        "id",
        "environmentId",
        "revision",
        "label",
        "target",
        "port",
        "kind",
        "desired",
        "createdAt",
        "updatedAt",
        "legacyConnectionId",
    ] {
        if let Some(value) = obj
            .get(key)
            .filter(|v| v.is_string() || v.is_number() || v.is_boolean())
        {
            out.insert(key.to_owned(), value.clone());
        }
    }
    for (key, fields) in [
        (
            "trust",
            &["state", "observedFingerprint", "hostKeyFingerprint"][..],
        ),
        ("runtime", &["hash", "appVersion"][..]),
        ("childIdentity", &["desktopId"][..]),
        ("ssh", &["host", "port"][..]),
    ] {
        if let Some(value) = obj.get(key) {
            if let Some(nested) = value.as_object() {
                let mut filtered = Map::new();
                for field in fields {
                    if let Some(v) = nested
                        .get(*field)
                        .filter(|v| v.is_string() || v.is_number())
                    {
                        filtered.insert((*field).to_owned(), v.clone());
                    }
                }
                out.insert(key.to_owned(), Value::Object(filtered));
            } else if key == "trust" && value.is_string() {
                out.insert(key.to_owned(), value.clone());
            }
        }
    }
    let has_creds = obj
        .get("childToken")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    out.insert("state".to_owned(), json!("disconnected"));
    out.insert("hasCredentials".to_owned(), json!(has_creds));
    Value::Object(out)
}

fn check_expected_revision(rec: &Value, body: &Value) -> Result<(), V3Response> {
    let Some(expected) = body
        .get("expectedRevision")
        .and_then(Value::as_u64)
        .filter(|v| *v > 0)
    else {
        return Err(V3Response::error(
            400,
            "invalid_revision",
            "A revision is required.",
        ));
    };
    if rec.get("revision").and_then(Value::as_u64) != Some(expected) {
        return Err(V3Response::error(
            409,
            "environment_revision_conflict",
            "Environment changed concurrently; reload and retry.",
        ));
    }
    Ok(())
}

fn check_legacy_id(
    value: &Value,
    native: &Map<String, Value>,
    node: &Map<String, Value>,
) -> Result<(), V3Response> {
    let Some(id) = value.as_str().filter(|_| valid_uuid(value)) else {
        return Err(V3Response::error(
            400,
            "invalid_environment",
            "A legacy connection ID is required.",
        ));
    };
    if native
        .keys()
        .chain(node.keys())
        .any(|key| key.eq_ignore_ascii_case(id))
        || native.values().chain(node.values()).any(|rec| {
            rec.get("legacyConnectionId")
                .into_iter()
                .chain(
                    rec.get("legacyConnectionIds")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten(),
                )
                .any(|value| value.as_str().is_some_and(|s| s.eq_ignore_ascii_case(id)))
        })
    {
        return Err(V3Response::error(
            409,
            "environment_exists",
            "Legacy connection already adopted.",
        ));
    }
    Ok(())
}

fn valid_management_fields(body: &Value, create: bool) -> bool {
    body.as_object().is_some_and(|fields| {
        fields.keys().all(|key| {
            matches!(
                key.as_str(),
                "label" | "target" | "port" | "credentialRef" | "desired"
            ) || (create && key == "legacyConnectionId")
        })
    })
}

/// Dispatch all 12 Remote Environment management routes natively when no external
/// JS supervisor bridge is attached.
pub fn handle_management_route(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &std::collections::BTreeMap<String, String>,
) -> V3Response {
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::error(
            503,
            "environment_management_unavailable",
            "Server-owned environments are not available on this host.",
        );
    };
    let _guard = lock_for(base_dir);
    let _lock = _guard.lock().unwrap_or_else(|p| p.into_inner());
    let node = match store::read(base_dir) {
        Ok(records) => records,
        Err(error) => return store_error(&error),
    };
    let native = match load_store(base_dir) {
        Ok(native) => native,
        Err(response) => return response,
    };
    if let Err(response) = check_environment_id_collisions(&native, &node) {
        return response;
    }
    if native.len() + node.len() > MAX_ENVIRONMENTS {
        return store_error("Environment stores exceed the record limit.");
    }
    let project = |record: &Value| match ctx.environments {
        Some(runtime) => runtime.project(record),
        None => node_environment_projection(record)
            .ok_or_else(|| store_error("Invalid environment record.")),
    };
    if route_id == "environment-list" {
        // Legacy host records lack the identity and trust fields required by the client schema.
        let mut list = Vec::with_capacity(node.len());
        for record in node.values() {
            match project(record) {
                Ok(public) => list.push(public),
                Err(response) => return response,
            }
        }
        return V3Response::json(200, json!({"environments":list}));
    }
    let id = params.get("environmentId").map(String::as_str);
    let canonical = id.and_then(|id| node.iter().find(|(key, _)| key.eq_ignore_ascii_case(id)));
    if route_id == "environment-create" || canonical.is_some() {
        if route_id == "environment-get"
            && let Some((_, record)) = canonical
        {
            return match project(record) {
                Ok(public) => V3Response::json(200, json!({"environment":public})),
                Err(response) => response,
            };
        }
        if route_id == "environment-create" {
            let body = match req.json_body() {
                Ok(body) => body,
                Err(response) => return response,
            };
            if !valid_management_fields(&body, true)
                || !valid_environment_config(&body)
                || body.get("label").is_none()
                || body.get("target").is_none()
            {
                return V3Response::error(
                    400,
                    "invalid_environment",
                    "Invalid environment configuration.",
                );
            }
        }
        let Some(runtime) = ctx.environments else {
            return V3Response::error(
                409,
                "environment_read_only",
                "This environment is managed by the host.",
            );
        };
        let id = canonical.map(|(key, _)| key.to_owned());
        let previous = canonical.map(|(_, record)| record.clone());
        drop(node);
        drop(native);
        drop(_lock);
        return runtime
            .handle(base_dir, route_id, id.as_deref(), req, previous)
            .unwrap_or_else(|response| response);
    }
    let _permit = if matches!(
        route_id,
        "environment-update"
            | "environment-delete"
            | "environment-disconnect"
            | "environment-trust-accept"
            | "environment-adopt-legacy"
    ) {
        let Some(permit) = ctx
            .environments
            .and_then(|runtime| runtime.permit.as_ref())
            .and_then(|permit| permit.acquire(base_dir))
        else {
            return V3Response::error(
                503,
                "environment_management_unavailable",
                "The host environment write permit is unavailable.",
            );
        };
        Some(permit)
    } else {
        None
    };
    match route_id {
        "environment-get" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let store = native;
            let Some(rec) = store.get(env_id) else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            V3Response::json(200, json!({ "environment": public_projection(rec) }))
        }
        "environment-update" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let mut store = native;
            let Some(existing) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            if let Err(resp) = check_expected_revision(&existing, &body) {
                return resp;
            }
            let Some(patch) = body
                .get("patch")
                .filter(|p| valid_management_fields(p, false))
                .and_then(Value::as_object)
            else {
                return V3Response::error(400, "invalid_environment", "Invalid environment patch.");
            };
            let mut rec = existing.as_object().cloned().unwrap_or_default();
            for (key, value) in patch {
                if matches!(key.as_str(), "port" | "credentialRef") && value.is_null() {
                    rec.remove(key);
                } else {
                    rec.insert(key.clone(), value.clone());
                }
            }

            if !valid_environment_config(&Value::Object(rec.clone())) {
                return V3Response::error(
                    400,
                    "invalid_environment",
                    "Invalid environment configuration.",
                );
            }
            if existing.get("target") != rec.get("target")
                || existing.get("port") != rec.get("port")
                || existing.get("credentialRef") != rec.get("credentialRef")
            {
                for key in [
                    "childToken",
                    "baseUrl",
                    "httpBaseUrl",
                    "endpoint",
                    "endpoints",
                    "ssh",
                ] {
                    rec.remove(key);
                }
                rec.remove("trustedFingerprint");
                rec.remove("observedFingerprint");
                rec.insert("trust".to_owned(), json!("unknown"));
                rec.insert("state".to_owned(), json!("disconnected"));
            }
            let rev = rec
                .get("revision")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .saturating_add(1);
            rec.insert("revision".to_owned(), json!(rev));
            rec.insert("updatedAt".to_owned(), json!(iso_now()));
            let val = Value::Object(rec);
            store.insert(env_id.to_owned(), val.clone());
            if let Err(err) = write_store(base_dir, &store) {
                return V3Response::error(500, "environment_store_error", &err);
            }
            V3Response::json(200, json!({ "environment": public_projection(&val) }))
        }
        "environment-delete" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = req.json_body().unwrap_or_else(|_| json!({}));
            let mut store = native;
            let Some(existing) = store.get(env_id) else {
                return V3Response::json(200, json!({ "ok": true }));
            };
            if let Err(resp) = check_expected_revision(existing, &body) {
                return resp;
            }
            store.remove(env_id);
            if let Err(err) = write_store(base_dir, &store) {
                return V3Response::error(500, "environment_store_error", &err);
            }
            V3Response::json(200, json!({ "ok": true }))
        }
        "environment-connect" | "environment-pairing" | "environment-upgrade" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            if !native.contains_key(env_id) {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            }
            V3Response::error(
                503,
                "environment_management_unavailable",
                "This legacy environment requires the host connection runtime.",
            )
        }
        "environment-disconnect" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let mut store = native;
            let Some(existing) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            let mut rec = existing.as_object().cloned().unwrap_or_default();
            rec.insert("state".to_owned(), json!("disconnected"));
            let rev = rec
                .get("revision")
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .saturating_add(1);
            rec.insert("revision".to_owned(), json!(rev));
            rec.insert("updatedAt".to_owned(), json!(iso_now()));
            let val = Value::Object(rec);
            store.insert(env_id.to_owned(), val.clone());
            if let Err(error) = write_store(base_dir, &store) {
                return store_error(&error);
            }
            V3Response::json(200, json!({ "environment": public_projection(&val) }))
        }
        "environment-trust-probe" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let Some(existing) = native.get(env_id) else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            let config = ctx
                .environments
                .and_then(|runtime| runtime.ssh.as_ref())
                .and_then(|ssh| ssh.environment_config_file());
            match trust::probe(existing, config.as_deref()) {
                Ok((key_type, fingerprint)) => V3Response::json(
                    200,
                    json!({"fingerprint": fingerprint, "keyType": key_type}),
                ),
                Err(_) => V3Response::error(
                    502,
                    "environment_trust_probe_failed",
                    "Unable to verify SSH host key.",
                ),
            }
        }
        "environment-trust-accept" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = req.json_body().unwrap_or_else(|_| json!({}));
            let mut store = native;
            let Some(existing) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            if let Err(resp) = check_expected_revision(&existing, &body) {
                return resp;
            }
            let mut rec = existing.as_object().cloned().unwrap_or_default();
            let Some(fingerprint) = body.get("fingerprint").and_then(Value::as_str) else {
                return V3Response::error(
                    400,
                    "invalid_fingerprint",
                    "A verified fingerprint is required.",
                );
            };
            let config = ctx
                .environments
                .and_then(|runtime| runtime.ssh.as_ref())
                .and_then(|ssh| ssh.environment_config_file());
            let Ok((_, observed)) = trust::probe(&existing, config.as_deref()) else {
                return V3Response::error(
                    502,
                    "environment_trust_probe_failed",
                    "Unable to verify SSH host key.",
                );
            };
            if fingerprint != observed {
                return V3Response::error(
                    409,
                    "environment_fingerprint_mismatch",
                    "SSH host key changed.",
                );
            }
            rec.insert(
                "trust".to_owned(),
                json!({"state": "pinned", "hostKeyFingerprint": observed}),
            );
            rec.insert("trustedFingerprint".to_owned(), json!(observed));
            let rev = rec.get("revision").and_then(Value::as_u64).unwrap_or(1) + 1;
            rec.insert("revision".to_owned(), json!(rev));
            rec.insert("updatedAt".to_owned(), json!(iso_now()));
            let val = Value::Object(rec);
            store.insert(env_id.to_owned(), val.clone());
            if let Err(error) = write_store(base_dir, &store) {
                return store_error(&error);
            }
            V3Response::json(200, json!({ "environment": public_projection(&val) }))
        }
        "environment-adopt-legacy" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let mut store = native;
            let Some(mut rec) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            if let Err(resp) = check_expected_revision(&rec, &body) {
                return resp;
            }
            if let Err(resp) = check_legacy_id(&body["legacyConnectionId"], &store, &node) {
                return resp;
            }
            if rec.get("legacyConnectionId").is_some() {
                return V3Response::error(
                    409,
                    "environment_exists",
                    "Environment already adopted a connection.",
                );
            }
            rec["legacyConnectionId"] = body["legacyConnectionId"].clone();

            rec["revision"] = json!(rec["revision"].as_u64().unwrap_or(0).saturating_add(1));
            rec["updatedAt"] = json!(iso_now());

            store.insert(env_id.to_owned(), rec.clone());
            if let Err(error) = write_store(base_dir, &store) {
                return store_error(&error);
            }
            V3Response::json(200, json!({ "environment": public_projection(&rec) }))
        }
        _ => V3Response::error(404, "not_found", "Environment route not found."),
    }
}

type ProxyFailure = (u16, &'static str, &'static str);
pub(crate) fn target_identity(
    base_dir: &Path,
    runtime: &EnvironmentRuntime,
    id: &str,
) -> Option<(String, String)> {
    proxy_record(base_dir, id, Some(runtime))
        .ok()
        .map(|(_, target)| target.identity)
}

fn proxy_record(
    base_dir: &Path,
    id: &str,
    runtime: Option<&EnvironmentRuntime>,
) -> Result<(Value, controller::Target), ProxyFailure> {
    let unavailable = (
        503,
        "environment_store_error",
        "Environment store is unavailable.",
    );
    let native = read_store(base_dir).map_err(|_| unavailable)?;
    let node = store::read(base_dir).map_err(|_| unavailable)?;
    check_environment_id_collisions(&native, &node).map_err(|_| unavailable)?;
    if let Some((_, record)) = node.iter().find(|(key, _)| key.eq_ignore_ascii_case(id)) {
        let Some(runtime) = runtime else {
            return Err((
                409,
                "environment_read_only",
                "This environment is managed by the host.",
            ));
        };
        let active = runtime.target(record).ok_or((
            503,
            "environment_disconnected",
            "An authenticated SSH connection is required.",
        ))?;
        return Ok((record.clone(), active));
    }
    if native.contains_key(id) {
        // Persisted endpoints and credentials cannot prove ownership of a live tunnel.
        return Err((
            503,
            "environment_disconnected",
            "An authenticated SSH connection is required.",
        ));
    }
    Err((404, "environment_not_found", "Environment not found."))
}

struct ChildSocket {
    stream: TcpStream,
    _guard: crate::forward_registry::ForwardSocketGuard,
    lifetime: crate::forward_registry::ForwardLifetime,
}

fn dial_child(
    runtime: Option<&EnvironmentRuntime>,
    record: &Value,
    active: &controller::Target,
) -> Option<ChildSocket> {
    let url = Url::parse(&active.endpoint).ok()?;
    let ip = url
        .host_str()?
        .trim_matches(['[', ']'])
        .parse::<std::net::IpAddr>()
        .ok()?;
    if !ip.is_loopback() || url.scheme() != "http" {
        return None;
    }
    let address = std::net::SocketAddr::new(ip, url.port_or_known_default()?);
    let stream = TcpStream::connect_timeout(&address, PROXY_CONNECT_TIMEOUT).ok()?;
    let guard = active.lifetime.register_socket(&stream).ok()?;
    let current = runtime?.target(record)?;
    if !current.lifetime.same_instance(&active.lifetime) {
        return None;
    }
    Some(ChildSocket {
        stream,
        _guard: guard,
        lifetime: current.lifetime,
    })
}

/// Stream an authenticated media request through the currently owned child tunnel.
#[allow(clippy::too_many_arguments)]
pub(crate) fn stream_media_request(
    base_dir: &Path,
    runtime: Option<&EnvironmentRuntime>,
    target: ProxyTarget,
    method: &str,
    headers: Vec<(String, String)>,
    body: hyper::body::Bytes,
    identity: &(String, String),
    lifetime: &crate::forward_registry::ForwardLifetime,
    deadline_ms: u64,
    cors_headers: &[(String, String)],
    client: &mut Connection,
) -> Result<(), V3Response> {
    let (record, active) = proxy_record(base_dir, &target.environment_id, runtime)
        .map_err(|(status, code, message)| V3Response::error(status, code, message))?;

    if identity != &active.identity || lifetime.is_revoked() {
        return Err(V3Response::error(
            403,
            "environment_media_invalid",
            "The environment changed.",
        ));
    }
    let socket = dial_child(runtime, &record, &active).ok_or_else(|| {
        V3Response::error(
            503,
            "environment_disconnected",
            "The child tunnel is unavailable.",
        )
    })?;
    let query = strip_parent_query(&target.raw_query, true);
    let url = format!(
        "{}{}{}",
        active.endpoint.trim_end_matches('/'),
        target.raw_child_path,
        if query.is_empty() {
            String::new()
        } else {
            format!("?{query}")
        }
    );
    drop((query, target, record, active));
    http::stream_media(
        socket,
        method,
        url,
        headers,
        body,
        lifetime,
        deadline_ms,
        cors_headers,
        client,
    )
}

/// Resolve and execute one proxied HTTP request to a child environment.
#[allow(clippy::too_many_arguments)]
pub(crate) fn proxy_http_request(
    base_dir: &Path,
    runtime: Option<&EnvironmentRuntime>,
    target: &ProxyTarget,
    method: &str,
    headers: &[(String, String)],
    body: hyper::body::Bytes,
    child_authorization: Option<&str>,
    media_identity: Option<&(String, String)>,
    parent_urls: (&str, &str),
) -> V3Response {
    let (env_rec, active) = match proxy_record(base_dir, &target.environment_id, runtime) {
        Ok(record) => record,
        Err((status, code, message)) => return V3Response::error(status, code, message),
    };

    let authorized = match media_identity {
        Some(identity) => identity == &active.identity && child_authorization.is_none(),
        None => headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("x-poracode-environment-authorization")),
    };
    if !authorized {
        return V3Response::error(
            401,
            "missing_environment_authorization",
            "Missing environment authorization.",
        );
    }
    let Some(socket) = dial_child(runtime, &env_rec, &active) else {
        return V3Response::error(
            503,
            "environment_disconnected",
            "The child tunnel is unavailable.",
        );
    };
    let query = strip_parent_query(&target.raw_query, true);
    let url = format!(
        "{}{}{}",
        active.endpoint.trim_end_matches('/'),
        target.raw_child_path,
        if query.is_empty() {
            String::new()
        } else {
            format!("?{query}")
        }
    );
    let response = http::exchange(
        socket.stream,
        method,
        &url,
        headers,
        body,
        child_authorization,
    );
    if response.status != 200 || !identity::is_descriptor_path(&target.raw_child_path) {
        return response;
    }
    relay_descriptor(response, &target.environment_id, &active, parent_urls)
}

/// A child that stopped being the verified one loses its tunnel until the
/// environment connects, and is verified, again.
fn relay_descriptor(
    mut response: V3Response,
    environment_id: &str,
    active: &controller::Target,
    parent_urls: (&str, &str),
) -> V3Response {
    let prefix = format!("/api/environments/{environment_id}/proxy/");
    match identity::relayed_descriptor(&response.body, &active.identity.1, &prefix, parent_urls) {
        Ok(body) => {
            response.body = body;
            "application/json; charset=utf-8".clone_into(&mut response.content_type);
            response
        }
        Err(identity::VerifyError::Changed) => {
            active.lifetime.revoke();
            V3Response::error(
                502,
                "environment_identity_changed",
                "The environment child identity changed; the tunnel was closed.",
            )
        }
        Err(_) => V3Response::error(
            502,
            "environment_descriptor_invalid",
            "The environment descriptor could not be read.",
        ),
    }
}

pub fn authenticate_env_ws_upgrade(
    auth: Option<&AuthStore>,
    environment_id: &str,
    ticket: Option<&str>,
) -> Result<AuthenticatedSession, (u16, &'static str, &'static str)> {
    let store = auth.ok_or((401, "unauthorized", "Authentication is required."))?;
    let token = ticket.filter(|s| !s.is_empty()).ok_or((
        401,
        "missing_parent_ticket",
        "A parent environment WebSocket ticket is required.",
    ))?;
    let session = store
        .consume_environment_ws_ticket(token, environment_id)
        .map_err(|_| {
            (
                401,
                "invalid_websocket_ticket",
                "Invalid environment WebSocket ticket.",
            )
        })?;
    if !crate::http_v3::ENV_USE
        .iter()
        .all(|scope| session.scopes.iter().any(|s| s == scope))
    {
        return Err((
            403,
            "insufficient_scope",
            "Insufficient scope for environment WebSocket.",
        ));
    }
    Ok(session)
}

/// Connect to the upstream WebSocket server for an environment proxy target,
/// perform the client RFC 6455 handshake, relay `101 Switching Protocols` to the
/// caller stream, and pump bidirectional raw frames until closed or shutdown.
#[allow(clippy::too_many_arguments)]
pub(crate) fn serve_env_ws_proxy(
    base_dir: &Path,
    runtime: Option<&EnvironmentRuntime>,
    target: ProxyTarget,
    client_stream: Connection,
    client_leftover: Vec<u8>,
    client_headers: Vec<(String, String)>,
    client_ws_key: &str,
    _reservation: WsReservation,
    shutdown: &AtomicBool,
) {
    let _guard = MAX_WS_HANDLERS;
    let (env_rec, active) = match proxy_record(base_dir, &target.environment_id, runtime) {
        Ok(record) => record,
        Err((status, code, message)) => {
            write_http_error(client_stream, status, code, message);
            return;
        }
    };

    let Some(connected) = dial_child(runtime, &env_rec, &active) else {
        write_http_error(
            client_stream,
            503,
            "environment_disconnected",
            "The child tunnel is unavailable.",
        );
        return;
    };
    let Ok(parsed) = Url::parse(&active.endpoint) else {
        write_http_error(
            client_stream,
            502,
            "environment_proxy_error",
            "Invalid URL.",
        );
        return;
    };

    let Some(host) = parsed.host_str() else {
        write_http_error(
            client_stream,
            502,
            "environment_proxy_error",
            "Missing host.",
        );
        return;
    };
    let port = parsed.port_or_known_default().unwrap_or(80);

    let child_query = strip_parent_query(&target.raw_query, false);
    let path_q = if child_query.is_empty() {
        target.raw_child_path.clone()
    } else {
        format!("{}?{}", target.raw_child_path, child_query)
    };
    drop((target, env_rec, active, child_query));
    proxy_ws_tunnel_inner(
        host,
        port,
        false,
        path_q,
        client_headers,
        None,
        client_stream,
        client_leftover,
        client_ws_key,
        shutdown,
        None,
        None,
        Some(connected),
    );
}

fn upstream_host_header(host: &str, port: u16, is_tls: bool) -> String {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if bare.eq_ignore_ascii_case("localhost") || bare == "127.0.0.1" || bare == "::1" {
        return format!("localhost:{port}");
    }
    let default_port = if is_tls { 443 } else { 80 };
    let formatted_host = if bare.contains(':') {
        format!("[{bare}]")
    } else {
        bare.to_owned()
    };
    if port == default_port {
        formatted_host
    } else {
        format!("{formatted_host}:{port}")
    }
}

enum UpstreamStream {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}

impl UpstreamStream {
    fn socket(&self) -> &TcpStream {
        match self {
            Self::Plain(socket) => socket,
            Self::Tls(stream) => &stream.sock,
        }
    }

    fn set_nonblocking(&self, nonblocking: bool) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.set_nonblocking(nonblocking),
            Self::Tls(s) => s.sock.set_nonblocking(nonblocking),
        }
    }

    fn set_nodelay(&self, nodelay: bool) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.set_nodelay(nodelay),
            Self::Tls(s) => s.sock.set_nodelay(nodelay),
        }
    }

    fn shutdown(&self, how: Shutdown) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.shutdown(how),
            Self::Tls(s) => s.sock.shutdown(how),
        }
    }
}

impl Read for UpstreamStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => {
                while s.conn.wants_write() {
                    match s.conn.write_tls(&mut s.sock) {
                        Ok(0) => break,
                        Ok(_) => {}
                        Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                        Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                        Err(e) => return Err(e),
                    }
                }
                s.read(buf)
            }
        }
    }
}

impl Write for UpstreamStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.write(buf),
            Self::Tls(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.flush(),
            Self::Tls(s) => s.flush(),
        }
    }
}

fn ws_tls_client_config() -> Result<Arc<rustls::ClientConfig>, String> {
    static CONFIG: OnceLock<Result<Arc<rustls::ClientConfig>, String>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = rustls::RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            for cert in rustls_native_certs::load_native_certs().certs {
                let _ = roots.add(cert);
            }
            let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
            let config = rustls::ClientConfig::builder_with_provider(provider)
                .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
                .map_err(|_| "unable to configure TLS protocol versions".to_owned())?
                .with_root_certificates(roots)
                .with_no_client_auth();
            Ok(Arc::new(config))
        })
        .clone()
}

pub(crate) fn serve_forward_ws(
    lifetime: &crate::forward_registry::ForwardLifetime,
    raw_target: String,
    headers: Vec<(String, String)>,
    stream: Connection,
    leftover: Vec<u8>,
    key: &str,
    shutdown: &AtomicBool,
) {
    if !raw_target.starts_with('/')
        || raw_target.starts_with("//")
        || raw_target.contains(['\\', '#'])
        || raw_target.bytes().any(|byte| byte <= 0x20 || byte == 0x7f)
    {
        write_http_error(
            stream,
            400,
            "invalid_websocket_request",
            "Invalid forward target.",
        );
        return;
    }
    let Ok(_client_guard) = lifetime.register_socket(stream.socket()) else {
        write_http_error(stream, 403, "forward_not_found", "Port forward not found.");
        return;
    };
    proxy_ws_tunnel_inner(
        "localhost",
        lifetime.target_port(),
        false,
        raw_target,
        headers,
        None,
        stream,
        leftover,
        key,
        shutdown,
        None,
        Some(lifetime),
        None,
    );
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn proxy_ws_tunnel(
    upstream_host: &str,
    upstream_port: u16,
    use_tls: bool,
    upstream_path_query: String,
    client_headers: Vec<(String, String)>,
    upstream_bearer: Option<&str>,
    client_stream: Connection,
    client_leftover: Vec<u8>,
    client_ws_key: &str,
    shutdown: &AtomicBool,
    lease: Option<&dyn Fn() -> Option<Duration>>,
) {
    proxy_ws_tunnel_inner(
        upstream_host,
        upstream_port,
        use_tls,
        upstream_path_query,
        client_headers,
        upstream_bearer,
        client_stream,
        client_leftover,
        client_ws_key,
        shutdown,
        lease,
        None,
        None,
    );
}

#[allow(clippy::too_many_arguments)]
fn proxy_ws_tunnel_inner(
    upstream_host: &str,
    upstream_port: u16,
    use_tls: bool,
    upstream_path_query: String,
    client_headers: Vec<(String, String)>,
    upstream_bearer: Option<&str>,
    mut client_stream: Connection,
    client_leftover: Vec<u8>,
    client_ws_key: &str,
    shutdown: &AtomicBool,
    lease: Option<&dyn Fn() -> Option<Duration>>,
    forward: Option<&crate::forward_registry::ForwardLifetime>,
    connected: Option<ChildSocket>,
) {
    if upstream_path_query.contains(['\r', '\n'])
        || upstream_bearer.is_some_and(|tok| tok.contains(['\r', '\n']))
    {
        write_http_error(
            client_stream,
            400,
            "invalid_websocket_request",
            "Invalid control characters in WebSocket proxy target.",
        );
        return;
    }

    let mut child_guards = None;
    let tcp = if let Some(child) = connected {
        let Ok(client_guard) = child.lifetime.register_socket(client_stream.socket()) else {
            return;
        };
        child_guards = Some((child.lifetime, child._guard, client_guard));
        Ok(child.stream)
    } else if let Some(lifetime) = forward {
        let candidates = [
            std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            std::net::IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
        ];
        candidates
            .into_iter()
            .filter(|host| Some(*host) != lifetime.shadowed_loopback())
            .find_map(|host| {
                TcpStream::connect_timeout(
                    &std::net::SocketAddr::new(host, upstream_port),
                    PROXY_CONNECT_TIMEOUT,
                )
                .ok()
            })
            .ok_or_else(|| "Forward target is unreachable.".to_owned())
    } else {
        tcp_connect_hostname(upstream_host, upstream_port)
    };
    let Ok(tcp) = tcp else {
        write_http_error(
            client_stream,
            502,
            "upstream_ws_unreachable",
            "Failed connecting to upstream WebSocket.",
        );
        return;
    };
    let _upstream_guard = if let Some(lifetime) = forward {
        let Ok(guard) = lifetime.register_socket(&tcp) else {
            write_http_error(
                client_stream,
                403,
                "forward_not_found",
                "Port forward not found.",
            );
            return;
        };
        Some(guard)
    } else {
        None
    };
    let _ = tcp.set_nodelay(true);
    let _ = tcp.set_read_timeout(Some(PROXY_IO_TIMEOUT));
    let _ = tcp.set_write_timeout(Some(PROXY_IO_TIMEOUT));

    let mut upstream = if use_tls {
        let Ok(cfg) = ws_tls_client_config() else {
            write_http_error(
                client_stream,
                502,
                "upstream_ws_tls_error",
                "Failed initializing TLS trust store.",
            );
            return;
        };
        let bare = upstream_host.trim_start_matches('[').trim_end_matches(']');
        let Ok(server_name) = rustls::pki_types::ServerName::try_from(bare.to_owned()) else {
            write_http_error(
                client_stream,
                502,
                "upstream_ws_tls_error",
                "Invalid TLS server name for upstream WebSocket.",
            );
            return;
        };
        let Ok(conn) = rustls::ClientConnection::new(cfg, server_name) else {
            write_http_error(
                client_stream,
                502,
                "upstream_ws_tls_error",
                "Failed creating TLS session for upstream WebSocket.",
            );
            return;
        };
        let mut tls_stream = Box::new(rustls::StreamOwned::new(conn, tcp));
        while tls_stream.conn.is_handshaking() {
            if tls_stream.conn.complete_io(&mut tls_stream.sock).is_err() {
                write_http_error(
                    client_stream,
                    502,
                    "upstream_ws_tls_failed",
                    "Upstream TLS handshake failed.",
                );
                return;
            }
        }
        UpstreamStream::Tls(tls_stream)
    } else {
        UpstreamStream::Plain(tcp)
    };

    let mut nonce_raw = [0u8; 16];
    if getrandom::fill(&mut nonce_raw).is_err() {
        write_http_error(client_stream, 500, "ws_handshake_error", "Random error.");
        return;
    }
    let up_key = STANDARD.encode(nonce_raw);

    let host_hdr = upstream_host_header(upstream_host, upstream_port, use_tls);
    let mut req_txt = format!(
        "GET {upstream_path_query} HTTP/1.1\r\nHost: {host_hdr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {up_key}\r\nSec-WebSocket-Version: 13\r\n"
    );
    if let Some(tok) = upstream_bearer {
        req_txt.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    let connection_tokens = client_headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("connection"))
        .flat_map(|(_, value)| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .collect::<std::collections::HashSet<_>>();
    for (k, v) in &client_headers {
        let lower = k.to_ascii_lowercase();
        if forward.is_some()
            && lower != "sec-websocket-protocol"
            && lower != "host"
            && lower != "content-length"
            && !crate::forward_http::hop_by_hop(&lower)
            && !connection_tokens.contains(&lower)
            && !lower.starts_with("sec-websocket-")
            && !crate::forward_http::reserved_header(&lower)
        {
            if hyper::header::HeaderName::from_bytes(lower.as_bytes()).is_err() {
                continue;
            }
            let value = if lower == "cookie" {
                v.split(';')
                    .map(str::trim)
                    .filter(|crumb| {
                        !crumb.is_empty() && !crate::forward_http::reserved_cookie(crumb)
                    })
                    .collect::<Vec<_>>()
                    .join("; ")
            } else {
                v.clone()
            };
            if !value.is_empty() && hyper::header::HeaderValue::from_str(&value).is_ok() {
                req_txt.push_str(&format!("{lower}: {value}\r\n"));
            }
        }
        if lower == "sec-websocket-protocol" {
            let safe = v.replace(['\r', '\n'], "");
            if !safe.is_empty() {
                req_txt.push_str(&format!("Sec-WebSocket-Protocol: {safe}\r\n"));
            }
        }
    }
    req_txt.push_str("\r\n");

    if upstream.write_all(req_txt.as_bytes()).is_err() || upstream.flush().is_err() {
        write_http_error(
            client_stream,
            502,
            "upstream_ws_handshake_failed",
            "Upstream write failed.",
        );
        return;
    }

    drop((req_txt, upstream_path_query, connection_tokens));
    let (status_line, resp_headers, upstream_leftover) =
        match read_http_response_head(&mut upstream) {
            Ok(tuple) => tuple,
            Err(msg) => {
                write_http_error(client_stream, 502, "upstream_ws_handshake_failed", &msg);
                return;
            }
        };
    let offered = client_headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-protocol"))
        .flat_map(|(_, v)| v.split(',').map(str::trim))
        .collect::<Vec<_>>();
    let values = |name: &str| {
        resp_headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect::<Vec<_>>()
    };
    let accepts = values("sec-websocket-accept");
    let protocols = values("sec-websocket-protocol");
    let upgrade = values("upgrade")
        .into_iter()
        .any(|v| v.eq_ignore_ascii_case("websocket"));
    let connection = values("connection")
        .into_iter()
        .flat_map(|v| v.split(','))
        .any(|v| v.trim().eq_ignore_ascii_case("upgrade"));
    let valid = status_line.split_whitespace().take(2).collect::<Vec<_>>() == ["HTTP/1.1", "101"]
        && upgrade
        && connection
        && accepts.len() == 1
        && accepts[0] == compute_ws_accept(&up_key)
        && protocols.len() <= 1
        && protocols.first().is_none_or(|p| offered.contains(p))
        && values("sec-websocket-extensions").is_empty();
    if !valid {
        write_http_error(
            client_stream,
            502,
            "upstream_ws_rejected",
            "Upstream refused WebSocket upgrade.",
        );
        return;
    }

    let accept = compute_ws_accept(client_ws_key);
    let mut client_resp = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n"
    );
    for (k, v) in &resp_headers {
        let lower = k.to_ascii_lowercase();
        if forward.is_some()
            && lower == "set-cookie"
            && !crate::forward_http::reserved_cookie(v)
            && hyper::header::HeaderValue::from_str(v).is_ok()
        {
            client_resp.push_str(&format!("Set-Cookie: {v}\r\n"));
        }
        if lower == "sec-websocket-protocol" {
            let safe = v.replace(['\r', '\n'], "");
            if !safe.is_empty() {
                client_resp.push_str(&format!("Sec-WebSocket-Protocol: {safe}\r\n"));
            }
        }
    }
    client_resp.push_str("\r\n");
    if client_stream.write_all(client_resp.as_bytes()).is_err() || client_stream.flush().is_err() {
        return;
    }

    if !upstream_leftover.is_empty() && client_stream.write_all(&upstream_leftover).is_err() {
        return;
    }
    if !client_leftover.is_empty() && upstream.write_all(&client_leftover).is_err() {
        return;
    }
    let _ = client_stream.flush();
    let _ = upstream.flush();

    // The relay can live for hours. Release handshake cookies and headers first.
    drop((
        client_headers,
        client_resp,
        resp_headers,
        client_leftover,
        upstream_leftover,
    ));
    let lifetime = forward.or_else(|| child_guards.as_ref().map(|(life, _, _)| life));
    relay_nonblocking_bidirectional(client_stream, upstream, shutdown, lease, lifetime);
}

// Wait for either socket until its lease expires or the client socket is shut down.
fn wait_relay_readable(
    client: &TcpStream,
    upstream: &TcpStream,
    wake: Option<&TcpStream>,
    timeout: i32,
) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let _ = wake;
        let mut fds = [
            libc::pollfd {
                fd: client.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: upstream.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        // Both socket owners remain alive throughout poll.
        #[allow(unsafe_code)]
        let result = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, timeout) };
        if result < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{POLLRDNORM, WSAPOLLFD, WSAPoll};
        let mut fds = [
            WSAPOLLFD {
                fd: client.as_raw_socket() as usize,
                events: POLLRDNORM,
                revents: 0,
            },
            WSAPOLLFD {
                fd: upstream.as_raw_socket() as usize,
                events: POLLRDNORM,
                revents: 0,
            },
            WSAPOLLFD {
                fd: wake.map_or(0, |socket| socket.as_raw_socket() as usize),
                events: POLLRDNORM,
                revents: 0,
            },
        ];
        let count = if wake.is_some() { 3 } else { 2 };
        // All socket owners remain alive throughout WSAPoll.
        #[allow(unsafe_code)]
        let result = unsafe { WSAPoll(fds.as_mut_ptr(), count, timeout) };
        if result < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (client, upstream, wake);
        std::thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}

fn relay_nonblocking_bidirectional(
    mut client: Connection,
    mut upstream: UpstreamStream,
    shutdown: &AtomicBool,
    lease: Option<&dyn Fn() -> Option<Duration>>,
    forward: Option<&crate::forward_registry::ForwardLifetime>,
) {
    let _ = client.set_nodelay(true);
    let _ = upstream.set_nodelay(true);
    if client.set_nonblocking(true).is_err() || upstream.set_nonblocking(true).is_err() {
        return;
    }
    let Ok(client_socket) = client.socket().try_clone_private() else {
        return;
    };
    let Ok(upstream_socket) = upstream.socket().try_clone_private() else {
        return;
    };
    #[cfg(windows)]
    let wake = if let Some(lifetime) = forward {
        // WSAPoll may not wake when another SOCKET handle shuts down the
        // polled socket. Poll the peer of a separately registered socket.
        let pair = || -> std::io::Result<_> {
            let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
            let writer = TcpStream::connect(listener.local_addr()?)?;
            let (reader, peer) = listener.accept()?;
            if peer != writer.local_addr()? {
                return Err(std::io::ErrorKind::ConnectionAborted.into());
            }
            let guard = lifetime.register_socket(&writer)?;
            Ok((reader, writer, guard))
        };
        let Ok(pair) = pair() else {
            return;
        };
        Some(pair)
    } else {
        None
    };
    #[cfg(windows)]
    let wake_reader = wake.as_ref().map(|(reader, _, _)| reader);
    #[cfg(not(windows))]
    let wake_reader = None;
    let mut c_buf = [0u8; 16 * 1024];
    let mut u_buf = [0u8; 16 * 1024];

    let mut lease_deadline = match lease {
        Some(check) => match check() {
            Some(duration) if !duration.is_zero() => Some(std::time::Instant::now() + duration),
            _ => return,
        },
        None => None,
    };
    while !shutdown.load(Ordering::Acquire) && !forward.is_some_and(|f| f.is_revoked()) {
        if lease_deadline.is_some_and(|deadline| std::time::Instant::now() >= deadline) {
            let Some(duration) = lease.and_then(|check| check()).filter(|d| !d.is_zero()) else {
                break;
            };
            lease_deadline = Some(std::time::Instant::now() + duration);
        }
        let mut progressed = false;
        match client.read(&mut c_buf) {
            Ok(0) => break,
            Ok(n) => {
                if write_all_nonblocking(&mut upstream, &upstream_socket, &c_buf[..n], shutdown)
                    .is_err()
                {
                    break;
                }
                progressed = true;
            }
            Err(ref e) if e.kind() == ErrorKind::WouldBlock => {}
            Err(_) => break,
        }
        match upstream.read(&mut u_buf) {
            Ok(0) => break,
            Ok(n) => {
                if write_all_nonblocking(&mut client, &client_socket, &u_buf[..n], shutdown)
                    .is_err()
                {
                    break;
                }
                progressed = true;
            }
            Err(ref e) if e.kind() == ErrorKind::WouldBlock => {}
            Err(_) => break,
        }
        if !progressed {
            let timeout = lease_deadline.map_or(-1, |deadline| {
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                left.as_millis()
                    .saturating_add(u128::from(left.subsec_nanos() % 1_000_000 != 0))
                    .clamp(1, i32::MAX as u128) as i32
            });
            if wait_relay_readable(&client_socket, &upstream_socket, wake_reader, timeout).is_err()
            {
                break;
            }
        }
    }
    let _ = upstream.shutdown(Shutdown::Both);
    let _ = client.shutdown(Shutdown::Both);
}

fn write_all_nonblocking<W: Write>(
    writer: &mut W,
    socket: &TcpStream,
    mut data: &[u8],
    shutdown: &AtomicBool,
) -> std::io::Result<()> {
    let deadline = std::time::Instant::now() + PROXY_IO_TIMEOUT;
    while !data.is_empty() {
        if shutdown.load(Ordering::Acquire) {
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        if std::time::Instant::now() >= deadline {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        match writer.write(data) {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(n) => data = &data[n..],
            Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                crate::http::wait_socket(
                    socket,
                    true,
                    Some(deadline.min(std::time::Instant::now() + Duration::from_millis(250))),
                )?;
            }
            Err(ref e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    loop {
        if shutdown.load(Ordering::Acquire) {
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        if std::time::Instant::now() >= deadline {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        match writer.flush() {
            Ok(()) => return Ok(()),
            Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                crate::http::wait_socket(
                    socket,
                    true,
                    Some(deadline.min(std::time::Instant::now() + Duration::from_millis(250))),
                )?;
            }
            Err(ref e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
}

fn compute_ws_accept(key: &str) -> String {
    let combined = format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let d = aws_lc_rs::digest::digest(
        &aws_lc_rs::digest::SHA1_FOR_LEGACY_USE_ONLY,
        combined.as_bytes(),
    );
    STANDARD.encode(d.as_ref())
}

type HttpResponseHead = (String, Vec<(String, String)>, Vec<u8>);

fn read_http_response_head<R: Read>(stream: &mut R) -> Result<HttpResponseHead, String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let head_end = loop {
        let n = stream.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("EOF during upstream handshake".to_owned());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_WS_HANDSHAKE_BYTES {
            return Err("Upstream handshake response too large".to_owned());
        }
    };
    let head_str = String::from_utf8_lossy(&buf[..head_end]);
    let mut lines = head_str.split("\r\n");
    let status = lines.next().unwrap_or("").to_owned();
    let mut headers = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_owned(), v.trim().to_owned()));
        }
    }
    let leftover = buf[head_end + 4..].to_vec();
    Ok((status, headers, leftover))
}

fn write_http_error(mut stream: Connection, status: u16, code: &str, message: &str) {
    let body = json!({ "error": { "code": code, "message": message } }).to_string();
    let resp = format!(
        "HTTP/1.1 {status} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}

fn valid_base_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw.trim()) else {
        return false;
    };
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
    {
        return false;
    }
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        None => false,
    };
    url.scheme() == "https" || (url.scheme() == "http" && loopback)
}

fn valid_ssh_target(target: &str) -> bool {
    if target.is_empty() || target.len() > 255 || target.starts_with('-') {
        return false;
    }
    let parts: Vec<_> = target.split('@').collect();
    (1..=2).contains(&parts.len())
        && parts.iter().all(|part| {
            !part.is_empty()
                && !part.starts_with('-')
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
}

fn valid_environment_config(rec: &Value) -> bool {
    let Some(obj) = rec.as_object() else {
        return false;
    };
    if obj
        .get("port")
        .is_some_and(|v| !v.as_u64().is_some_and(|n| (1..=65535).contains(&n)))
        || obj.get("revision").is_some_and(|v| {
            !v.as_u64()
                .is_some_and(|n| (1..=9007199254740991).contains(&n))
        })
        || obj.get("label").is_some_and(|v| {
            !v.as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.trim().encode_utf16().count() <= 100)
        })
        || obj
            .get("desired")
            .is_some_and(|v| !matches!(v.as_str(), Some("enabled" | "disabled")))
    {
        return false;
    }
    if obj
        .get("legacyConnectionId")
        .is_some_and(|id| !valid_uuid(id))
        || obj.get("legacyConnectionIds").is_some_and(|ids| {
            !ids.as_array()
                .is_some_and(|ids| ids.len() <= 1 && ids.iter().all(valid_uuid))
        })
    {
        return false;
    }
    if obj
        .get("credentialRef")
        .is_some_and(|v| !valid_credential_ref(v))
    {
        return false;
    }
    for key in ["baseUrl", "httpBaseUrl"] {
        if let Some(value) = obj.get(key)
            && !value.as_str().is_some_and(valid_base_url)
        {
            return false;
        }
    }
    for key in ["endpoints", "endpoint"] {
        if let Some(value) = obj.get(key) {
            let Some(nested) = value.as_object() else {
                return false;
            };
            if let Some(url) = nested.get("httpBaseUrl")
                && !url.as_str().is_some_and(valid_base_url)
            {
                return false;
            }
        }
    }
    if let Some(target) = obj.get("target")
        && !target.as_str().is_some_and(valid_ssh_target)
    {
        return false;
    }
    if let Some(ssh) = obj.get("ssh") {
        let Some(ssh) = ssh.as_object() else {
            return false;
        };
        if !ssh
            .get("host")
            .and_then(Value::as_str)
            .is_some_and(valid_ssh_target)
        {
            return false;
        }
        if let Some(port) = ssh.get("port")
            && !port.as_u64().is_some_and(|p| (1..=65535).contains(&p))
        {
            return false;
        }
    }
    if let Some(token) = obj.get("childToken")
        && !token.as_str().is_some_and(|s| !s.contains(['\r', '\n']))
    {
        return false;
    }
    true
}

fn tcp_connect_hostname(host: &str, port: u16) -> Result<TcpStream, String> {
    use std::net::ToSocketAddrs;
    let addr = format!("{host}:{port}")
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or_else(|| "Unable to resolve environment host".to_owned())?;
    TcpStream::connect_timeout(&addr, PROXY_CONNECT_TIMEOUT).map_err(|e| e.to_string())
}

fn is_hop_by_hop(lower: &str) -> bool {
    matches!(
        lower,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

fn iso_now() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
