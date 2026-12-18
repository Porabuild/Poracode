//! Native Remote Environment management store, raw HTTP streaming proxy,
//! and bidirectional RFC 6455 WebSocket upgrade tunnel
//! (`/api/environments/{environmentId}/proxy/{rawChildPath}`).

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::auth::{AuthStore, AuthenticatedSession};
use crate::http::{HttpStream, MAX_WS_HANDLERS};
use crate::http_v3::{V3DispatchContext, V3Request, V3Response};
use crate::private_file;
use crate::ws::WsReservation;

const ENVIRONMENTS_FILE_NAME: &str = "remote-environments.json";
const ENVIRONMENTS_FORMAT_VERSION: u64 = 1;
const MAX_PROXY_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const MAX_WS_HANDSHAKE_BYTES: usize = 32 * 1024;
const PROXY_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const PROXY_IO_TIMEOUT: Duration = Duration::from_secs(15);

static ENV_STORE_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
static PORT_FORWARDS: OnceLock<Mutex<HashMap<PathBuf, Vec<Value>>>> = OnceLock::new();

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

fn read_store(base_dir: &Path) -> Map<String, Value> {
    let path = base_dir.join(ENVIRONMENTS_FILE_NAME);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Map::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Map::new();
    };
    if val.get("formatVersion").and_then(Value::as_u64) != Some(ENVIRONMENTS_FORMAT_VERSION) {
        return Map::new();
    }
    val.get("environments")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn write_store(base_dir: &Path, envs: &Map<String, Value>) -> Result<(), String> {
    let path = base_dir.join(ENVIRONMENTS_FILE_NAME);
    let doc = json!({
        "formatVersion": ENVIRONMENTS_FORMAT_VERSION,
        "environments": envs,
    });
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())? + "\n";
    private_file::replace(&path, &text).map_err(|e| e.to_string())
}

fn public_projection(rec: &Value) -> Value {
    let Some(obj) = rec.as_object() else {
        return json!({});
    };
    let mut out = Map::new();
    for (k, v) in obj {
        // Strip secrets/credentials from client projections.
        if matches!(
            k.as_str(),
            "childToken" | "accessToken" | "pairingToken" | "privateKey" | "password"
        ) {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    let has_creds = obj
        .get("childToken")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    out.insert("hasCredentials".to_owned(), json!(has_creds));
    Value::Object(out)
}

fn check_expected_revision(rec: &Value, body: &Value) -> Result<(), V3Response> {
    if let Some(expected) = body.get("expectedRevision").and_then(Value::as_u64) {
        let actual = rec.get("revision").and_then(Value::as_u64).unwrap_or(0);
        if actual != expected {
            return Err(V3Response::error(
                409,
                "environment_revision_conflict",
                "Environment changed concurrently; reload and retry.",
            ));
        }
    }
    Ok(())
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

    match route_id {
        "environment-list" => {
            let store = read_store(base_dir);
            let list: Vec<Value> = store.values().map(public_projection).collect();
            V3Response::json(200, json!({ "environments": list }))
        }
        "environment-create" => {
            let body = match req.json_body() {
                Ok(v) => v,
                Err(r) => return r,
            };
            let id = body
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && valid_environment_id(s))
                .map(str::to_owned)
                .unwrap_or_else(|| format!("env-{}", Uuid::new_v4()));
            let mut store = read_store(base_dir);
            if store.contains_key(&id) {
                return V3Response::error(409, "environment_exists", "Environment already exists.");
            }
            let now = iso_now();
            let mut rec = body.as_object().cloned().unwrap_or_default();
            rec.insert("id".to_owned(), json!(id));
            rec.entry("kind").or_insert_with(|| json!("remote"));
            rec.entry("label").or_insert_with(|| json!("Environment"));
            rec.entry("state").or_insert_with(|| json!("disconnected"));
            rec.entry("trust").or_insert_with(|| json!("unknown"));
            rec.insert("revision".to_owned(), json!(1));
            rec.insert("createdAt".to_owned(), json!(now));
            rec.insert("updatedAt".to_owned(), json!(now));
            let val = Value::Object(rec);
            store.insert(id, val.clone());
            if let Err(err) = write_store(base_dir, &store) {
                return V3Response::error(500, "environment_store_error", &err);
            }
            V3Response::json(200, json!({ "environment": public_projection(&val) }))
        }
        "environment-get" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let store = read_store(base_dir);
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
            let mut store = read_store(base_dir);
            let Some(existing) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            if let Err(resp) = check_expected_revision(&existing, &body) {
                return resp;
            }
            let mut rec = existing.as_object().cloned().unwrap_or_default();
            if let Some(patch) = body.as_object() {
                for (k, v) in patch {
                    if !matches!(
                        k.as_str(),
                        "id" | "revision" | "expectedRevision" | "createdAt"
                    ) {
                        rec.insert(k.clone(), v.clone());
                    }
                }
            }
            let rev = rec.get("revision").and_then(Value::as_u64).unwrap_or(1) + 1;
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
            let mut store = read_store(base_dir);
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
        "environment-connect" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let mut store = read_store(base_dir);
            let Some(existing) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            let mut rec = existing.as_object().cloned().unwrap_or_default();
            let base_url = extract_upstream_base_url(&existing);
            let reach_ok = if let Some(ref url_str) = base_url {
                probe_http_or_tcp(url_str)
            } else if let Some((host, port)) = extract_ssh_target(&existing) {
                TcpStream::connect_timeout(
                    &format!("{host}:{port}")
                        .parse()
                        .unwrap_or_else(|_| std::net::SocketAddr::from(([127, 0, 0, 1], port))),
                    Duration::from_secs(3),
                )
                .is_ok()
                    || tcp_connect_hostname(&host, port).is_ok()
            } else {
                false
            };
            rec.insert(
                "state".to_owned(),
                json!(if reach_ok { "connected" } else { "error" }),
            );
            if !reach_ok {
                rec.insert(
                    "lastError".to_owned(),
                    json!("Environment endpoint could not be reached."),
                );
            } else {
                rec.remove("lastError");
            }
            let rev = rec.get("revision").and_then(Value::as_u64).unwrap_or(1) + 1;
            rec.insert("revision".to_owned(), json!(rev));
            rec.insert("updatedAt".to_owned(), json!(iso_now()));
            let val = Value::Object(rec);
            store.insert(env_id.to_owned(), val.clone());
            let _ = write_store(base_dir, &store);
            if !reach_ok {
                return V3Response::error(
                    502,
                    "environment_connect_failed",
                    "Environment endpoint could not be reached.",
                );
            }
            V3Response::json(200, json!({ "environment": public_projection(&val) }))
        }
        "environment-disconnect" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let mut store = read_store(base_dir);
            let Some(existing) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            let mut rec = existing.as_object().cloned().unwrap_or_default();
            rec.insert("state".to_owned(), json!("disconnected"));
            let rev = rec.get("revision").and_then(Value::as_u64).unwrap_or(1) + 1;
            rec.insert("revision".to_owned(), json!(rev));
            rec.insert("updatedAt".to_owned(), json!(iso_now()));
            let val = Value::Object(rec);
            store.insert(env_id.to_owned(), val.clone());
            let _ = write_store(base_dir, &store);
            V3Response::json(200, json!({ "environment": public_projection(&val) }))
        }
        "environment-pairing" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let store = read_store(base_dir);
            let Some(existing) = store.get(env_id) else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            let paired = existing
                .get("childToken")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
            V3Response::json(
                200,
                json!({
                    "environment": public_projection(existing),
                    "pairing": {
                        "paired": paired,
                        "status": if paired { "paired" } else { "unpaired" },
                    }
                }),
            )
        }
        "environment-upgrade" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let store = read_store(base_dir);
            let Some(existing) = store.get(env_id) else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            V3Response::json(200, json!({ "environment": public_projection(existing) }))
        }
        "environment-trust-probe" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let store = read_store(base_dir);
            let Some(existing) = store.get(env_id) else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            let Some((host, port)) = extract_ssh_target(existing) else {
                return V3Response::json(
                    200,
                    json!({ "fingerprint": "", "keyType": "unknown", "trusted": true }),
                );
            };
            match probe_ssh_host_key(&host, port) {
                Ok((key_type, fp)) => V3Response::json(
                    200,
                    json!({
                        "fingerprint": fp,
                        "keyType": key_type,
                    }),
                ),
                Err(err) => V3Response::error(502, "environment_trust_probe_failed", &err),
            }
        }
        "environment-trust-accept" => {
            let env_id = match V3DispatchContext::path_param(params, "environmentId") {
                Ok(id) => id,
                Err(r) => return r,
            };
            let body = req.json_body().unwrap_or_else(|_| json!({}));
            let mut store = read_store(base_dir);
            let Some(existing) = store.get(env_id).cloned() else {
                return V3Response::error(404, "environment_not_found", "Environment not found.");
            };
            if let Err(resp) = check_expected_revision(&existing, &body) {
                return resp;
            }
            let mut rec = existing.as_object().cloned().unwrap_or_default();
            rec.insert("trust".to_owned(), json!("trusted"));
            if let Some(fp) = body.get("fingerprint").and_then(Value::as_str) {
                rec.insert("trustedFingerprint".to_owned(), json!(fp));
            }
            let rev = rec.get("revision").and_then(Value::as_u64).unwrap_or(1) + 1;
            rec.insert("revision".to_owned(), json!(rev));
            rec.insert("updatedAt".to_owned(), json!(iso_now()));
            let val = Value::Object(rec);
            store.insert(env_id.to_owned(), val.clone());
            let _ = write_store(base_dir, &store);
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
            let mut store = read_store(base_dir);
            let mut rec = store
                .get(env_id)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let now = iso_now();
            rec.insert("id".to_owned(), json!(env_id));
            if let Some(legacy_id) = body.get("legacyConnectionId").and_then(Value::as_str) {
                rec.insert("legacyConnectionId".to_owned(), json!(legacy_id));
            }
            rec.entry("kind").or_insert_with(|| json!("remote"));
            rec.entry("label").or_insert_with(|| json!(env_id));
            rec.entry("state").or_insert_with(|| json!("connected"));
            rec.entry("trust").or_insert_with(|| json!("trusted"));
            let rev = rec.get("revision").and_then(Value::as_u64).unwrap_or(0) + 1;
            rec.insert("revision".to_owned(), json!(rev));
            rec.entry("createdAt").or_insert_with(|| json!(now));
            rec.insert("updatedAt".to_owned(), json!(now));
            let val = Value::Object(rec);
            store.insert(env_id.to_owned(), val.clone());
            let _ = write_store(base_dir, &store);
            V3Response::json(200, json!({ "environment": public_projection(&val) }))
        }
        _ => V3Response::error(404, "not_found", "Environment route not found."),
    }
}

pub fn handle_port_mutation(method: &str, body: &Value, base_dir: Option<&Path>) -> V3Response {
    let key = base_dir.map_or_else(|| PathBuf::from("default"), Path::to_path_buf);
    let map = PORT_FORWARDS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    let list = guard.entry(key).or_default();

    match method {
        "listPorts" => V3Response::json(200, json!({ "detected": [], "forwards": list })),
        "forwardPort" => {
            let port = body.get("port").and_then(Value::as_u64).unwrap_or(0);
            if port == 0 {
                return V3Response::error(400, "invalid_request", "Valid port is required.");
            }
            let entry = json!({
                "id": format!("fwd-{port}"),
                "port": port,
                "label": body.get("label").cloned().unwrap_or(Value::Null),
                "createdAt": iso_now(),
            });
            list.retain(|e| e.get("port").and_then(Value::as_u64) != Some(port));
            list.push(entry.clone());
            V3Response::json(200, json!({ "forward": entry, "forwards": list }))
        }
        "enterPortForward" => {
            let port = body.get("port").and_then(Value::as_u64).unwrap_or(0);
            if port == 0 {
                return V3Response::error(400, "invalid_request", "Valid port is required.");
            }
            V3Response::json(200, json!({ "ok": true, "port": port }))
        }
        "unforwardPort" => {
            let port = body.get("port").and_then(Value::as_u64);
            let id = body.get("id").and_then(Value::as_str);
            list.retain(|e| {
                port.is_none_or(|p| e.get("port").and_then(Value::as_u64) != Some(p))
                    && id.is_none_or(|i| e.get("id").and_then(Value::as_str) != Some(i))
            });
            V3Response::json(200, json!({ "ok": true }))
        }
        _ => V3Response::error(400, "invalid_request", "Unsupported port operation."),
    }
}

/// Resolve and execute one proxied HTTP request to a child environment.
pub fn proxy_http_request(
    base_dir: &Path,
    target: &ProxyTarget,
    method: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> V3Response {
    let store = read_store(base_dir);
    let Some(env_rec) = store.get(&target.environment_id) else {
        return V3Response::error(404, "environment_not_found", "Environment not found.");
    };
    let Some(base_url) = extract_upstream_base_url(env_rec) else {
        return V3Response::error(
            503,
            "environment_disconnected",
            "Environment does not have an active upstream endpoint.",
        );
    };
    let Ok(parsed_base) = Url::parse(&base_url) else {
        return V3Response::error(502, "environment_proxy_error", "Invalid environment URL.");
    };
    let child_port = parsed_base.port_or_known_default().unwrap_or(80);
    let upstream_host = parsed_base.host_str().unwrap_or("localhost");
    let is_tls = parsed_base.scheme().eq_ignore_ascii_case("https");
    let upstream_url = build_upstream_url(&parsed_base, &target.raw_child_path, &target.raw_query);

    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(PROXY_IO_TIMEOUT))
        .build()
        .into();

    let mut req = match method.to_ascii_uppercase().as_str() {
        "GET" => agent.get(&upstream_url).force_send_body(),
        "HEAD" => agent.head(&upstream_url).force_send_body(),
        "DELETE" => agent.delete(&upstream_url).force_send_body(),
        "POST" => agent.post(&upstream_url),
        "PUT" => agent.put(&upstream_url),
        "PATCH" => agent.patch(&upstream_url),
        other => {
            return V3Response::error(
                405,
                "method_not_allowed",
                &format!("Unsupported proxy method {other}."),
            );
        }
    };

    for (name, val) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "cookie"
                | "origin"
                | "referer"
                | "accept-encoding"
                | "authorization"
                | "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "content-length"
        ) || lower.starts_with("x-poracode-")
        {
            continue;
        }
        req = req.header(name, val);
    }
    let host_header = upstream_host_header(upstream_host, child_port, is_tls);
    req = req
        .header("Host", &host_header)
        .header("Accept-Encoding", "identity");

    if let Some(child_tok) = env_rec
        .get("childToken")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        req = req.header("Authorization", &format!("Bearer {child_tok}"));
    }

    let resp = match req.send(body) {
        Ok(r) => r,
        Err(_) => {
            return V3Response::error(
                502,
                "environment_proxy_unreachable",
                "Failed to reach child environment endpoint.",
            );
        }
    };
    let status = resp.status().as_u16();
    if (300..400).contains(&status) {
        return V3Response::error(
            502,
            "environment_proxy_redirect_refused",
            "Child environment returned a redirect, which the proxy refuses.",
        );
    }

    let mut content_type = "application/octet-stream".to_owned();
    let mut out_headers = Vec::new();
    for (k, v) in resp.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        if is_hop_by_hop(&lower)
            || lower.starts_with("access-control-")
            || lower == "location"
            || lower == "content-length"
            || lower.starts_with("x-poracode-environment-")
        {
            continue;
        }
        if let Ok(val_str) = v.to_str() {
            if lower == "content-type" {
                content_type = val_str.to_owned();
            } else {
                out_headers.push((lower, val_str.to_owned()));
            }
        }
    }

    let mut out_body = Vec::new();
    if resp
        .into_body()
        .as_reader()
        .take((MAX_PROXY_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut out_body)
        .is_err()
    {
        return V3Response::error(
            502,
            "environment_proxy_read_failed",
            "Failed reading child environment response.",
        );
    }
    if out_body.len() > MAX_PROXY_RESPONSE_BYTES {
        return V3Response::error(
            502,
            "environment_proxy_too_large",
            "Child environment response exceeded size limit.",
        );
    }

    V3Response {
        status,
        content_type,
        body: out_body,
        content_length: None,
        cache_control: Some("no-store".to_owned()),
        headers: out_headers,
    }
}

pub fn authenticate_env_ws_upgrade(
    auth: Option<&AuthStore>,
    environment_id: &str,
    ticket: Option<&str>,
    bearer: Option<&str>,
) -> Result<Option<AuthenticatedSession>, (u16, &'static str, &'static str)> {
    let Some(store) = auth else {
        return Ok(None);
    };
    let scopes = &["session:read", "session:operate"];
    if let Some(tok) = ticket.filter(|s| !s.is_empty()) {
        let session = store
            .consume_environment_ws_ticket(tok, environment_id)
            .map_err(|_| {
                (
                    401,
                    "invalid_websocket_ticket",
                    "Invalid environment WebSocket ticket.",
                )
            })?;
        if !scopes
            .iter()
            .all(|req| session.scopes.iter().any(|s| s == req))
        {
            return Err((
                403,
                "insufficient_scope",
                "Insufficient scope for environment WebSocket.",
            ));
        }
        return Ok(Some(session));
    }
    if let Some(tok) = bearer.filter(|s| !s.is_empty()) {
        let session = store
            .authenticate(tok, scopes)
            .map_err(|_| (401, "unauthorized", "Unauthorized WebSocket connection."))?;
        return Ok(Some(session));
    }
    Err((
        401,
        "invalid_websocket_ticket",
        "Environment WebSocket requires a valid ticket or bearer token.",
    ))
}

/// Connect to the upstream WebSocket server for an environment proxy target,
/// perform the client RFC 6455 handshake, relay `101 Switching Protocols` to the
/// caller stream, and pump bidirectional raw frames until closed or shutdown.
#[allow(clippy::too_many_arguments)]
pub(crate) fn serve_env_ws_proxy(
    base_dir: &Path,
    target: &ProxyTarget,
    client_stream: HttpStream,
    client_leftover: Vec<u8>,
    client_headers: &[(String, String)],
    client_ws_key: &str,
    _reservation: WsReservation,
    shutdown: &AtomicBool,
) {
    let _guard = MAX_WS_HANDLERS;
    let store = read_store(base_dir);
    let Some(env_rec) = store.get(&target.environment_id) else {
        write_http_error(
            client_stream,
            404,
            "environment_not_found",
            "Environment not found.",
        );
        return;
    };
    let Some(base_url) = extract_upstream_base_url(env_rec) else {
        write_http_error(
            client_stream,
            503,
            "environment_disconnected",
            "Environment does not have an active upstream endpoint.",
        );
        return;
    };
    let Ok(parsed) = Url::parse(&base_url) else {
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
    let is_tls = parsed.scheme().eq_ignore_ascii_case("https")
        || parsed.scheme().eq_ignore_ascii_case("wss");
    let default_port = if is_tls { 443 } else { 80 };
    let port = parsed.port_or_known_default().unwrap_or(default_port);
    let path_q = if target.raw_query.is_empty() {
        target.raw_child_path.clone()
    } else {
        format!("{}?{}", target.raw_child_path, target.raw_query)
    };
    let child_token = env_rec
        .get("childToken")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    proxy_ws_tunnel(
        host,
        port,
        is_tls,
        &path_q,
        client_headers,
        child_token.as_deref(),
        client_stream,
        client_leftover,
        client_ws_key,
        shutdown,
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

#[allow(clippy::too_many_arguments)]
pub(crate) fn proxy_ws_tunnel(
    upstream_host: &str,
    upstream_port: u16,
    use_tls: bool,
    upstream_path_query: &str,
    client_headers: &[(String, String)],
    upstream_bearer: Option<&str>,
    mut client_stream: HttpStream,
    client_leftover: Vec<u8>,
    client_ws_key: &str,
    shutdown: &AtomicBool,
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

    let Ok(tcp) = tcp_connect_hostname(upstream_host, upstream_port) else {
        write_http_error(
            client_stream,
            502,
            "upstream_ws_unreachable",
            "Failed connecting to upstream WebSocket.",
        );
        return;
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
    for (k, v) in client_headers {
        let lower = k.to_ascii_lowercase();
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

    let (status_line, resp_headers, upstream_leftover) =
        match read_http_response_head(&mut upstream) {
            Ok(tuple) => tuple,
            Err(msg) => {
                write_http_error(client_stream, 502, "upstream_ws_handshake_failed", &msg);
                return;
            }
        };
    if !status_line.contains(" 101 ") {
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

    relay_nonblocking_bidirectional(client_stream, upstream, shutdown);
}

fn relay_nonblocking_bidirectional(
    mut client: HttpStream,
    mut upstream: UpstreamStream,
    shutdown: &AtomicBool,
) {
    let _ = client.set_nodelay(true);
    let _ = upstream.set_nodelay(true);
    let _ = client.set_nonblocking(true);
    let _ = upstream.set_nonblocking(true);

    let mut c_buf = [0u8; 16 * 1024];
    let mut u_buf = [0u8; 16 * 1024];

    loop {
        if shutdown.load(Ordering::Acquire) {
            break;
        }
        let mut progressed = false;

        match client.read(&mut c_buf) {
            Ok(0) => break,
            Ok(n) => {
                if write_all_nonblocking(&mut upstream, &c_buf[..n], shutdown).is_err() {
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
                if write_all_nonblocking(&mut client, &u_buf[..n], shutdown).is_err() {
                    break;
                }
                progressed = true;
            }
            Err(ref e) if e.kind() == ErrorKind::WouldBlock => {}
            Err(_) => break,
        }

        if !progressed {
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    let _ = upstream.shutdown(Shutdown::Both);
    let _ = client.shutdown(Shutdown::Both);
}

fn write_all_nonblocking<W: Write>(
    writer: &mut W,
    mut data: &[u8],
    shutdown: &AtomicBool,
) -> std::io::Result<()> {
    while !data.is_empty() {
        if shutdown.load(Ordering::Acquire) {
            return Err(std::io::Error::new(ErrorKind::Interrupted, "shutdown"));
        }
        match writer.write(data) {
            Ok(0) => return Err(std::io::Error::new(ErrorKind::WriteZero, "eof")),
            Ok(n) => data = &data[n..],
            Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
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

fn write_http_error(mut stream: HttpStream, status: u16, code: &str, message: &str) {
    let body = json!({ "error": { "code": code, "message": message } }).to_string();
    let resp = format!(
        "HTTP/1.1 {status} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}

fn extract_upstream_base_url(rec: &Value) -> Option<String> {
    rec.get("baseUrl")
        .or_else(|| rec.get("httpBaseUrl"))
        .or_else(|| rec.pointer("/endpoints/httpBaseUrl"))
        .or_else(|| rec.pointer("/endpoint/httpBaseUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(|s| s.trim_end_matches('/').to_owned())
}

fn extract_ssh_target(rec: &Value) -> Option<(String, u16)> {
    let ssh = rec.get("ssh")?;
    let host = ssh
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let port = ssh
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(22);
    Some((host.to_owned(), port))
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

fn probe_http_or_tcp(url_str: &str) -> bool {
    let Ok(url) = Url::parse(url_str) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let port = url.port_or_known_default().unwrap_or(80);
    tcp_connect_hostname(host, port).is_ok()
}

fn probe_ssh_host_key(host: &str, port: u16) -> Result<(String, String), String> {
    let out = Command::new("ssh-keyscan")
        .args(["-T", "5", "-p", &port.to_string(), host])
        .output()
        .map_err(|e| format!("ssh-keyscan failed: {e}"))?;
    if !out.status.success() {
        return Err("Failed probing SSH host key".to_owned());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let _host_part = parts.next();
        if let (Some(key_type), Some(blob)) = (parts.next(), parts.next())
            && let Ok(decoded) = STANDARD.decode(blob)
        {
            let fp = STANDARD.encode(Sha256::digest(&decoded));
            return Ok((
                key_type.to_owned(),
                format!("SHA256:{}", fp.trim_end_matches('=')),
            ));
        }
    }
    Err("No SSH host keys returned".to_owned())
}

fn build_upstream_url(base: &Url, raw_child_path: &str, raw_query: &str) -> String {
    let base_trimmed = base.as_str().trim_end_matches('/');
    if raw_query.is_empty() {
        format!("{base_trimmed}{raw_child_path}")
    } else {
        format!("{base_trimmed}{raw_child_path}?{raw_query}")
    }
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
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::{SocketAddr, TcpListener};
    use std::thread;

    struct MockUpstream {
        addr: SocketAddr,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockUpstream {
        fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            let addr = listener.local_addr().expect("addr");
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);
            let handle = thread::spawn(move || {
                while !stop_flag.load(Ordering::Acquire) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    if stop_flag.load(Ordering::Acquire) {
                        break;
                    }
                    let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                    let mut req_line = String::new();
                    let _ = reader.read_line(&mut req_line);
                    let mut headers = HashMap::new();
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0
                            || line == "\r\n"
                            || line == "\n"
                        {
                            break;
                        }
                        if let Some((k, v)) = line.split_once(':') {
                            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                        }
                    }
                    if headers.get("upgrade").map(String::as_str) == Some("websocket") {
                        let key = headers.get("sec-websocket-key").expect("ws key");
                        let accept = compute_ws_accept(key);
                        let resp = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                        let mut buf = [0u8; 64];
                        if let Ok(n) = stream.read(&mut buf)
                            && n > 0
                        {
                            let _ = stream.write_all(&buf[..n]);
                            let _ = stream.flush();
                        }
                        continue;
                    }

                    let auth = headers.get("authorization").cloned().unwrap_or_default();
                    let body = json!({
                        "reqLine": req_line.trim(),
                        "auth": auth,
                        "cookie": headers.get("cookie").cloned(),
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nLocation: http://secret-child.local/leak\r\nAccess-Control-Allow-Origin: https://evil.test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            });
            Self {
                addr,
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockUpstream {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = TcpStream::connect(self.addr);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    #[test]
    fn validates_proxy_targets_and_forwards_http_without_leaking_headers() {
        assert!(parse_proxy_target("/api/environments/env-1/proxy/../secret").is_err());
        assert!(parse_proxy_target("/api/environments/env-1/proxy/%2e%2e/x").is_err());
        let ok = parse_proxy_target("/api/environments/env-1/proxy/api/snapshot?a=1")
            .expect("ok")
            .expect("match");
        assert_eq!(ok.raw_child_path, "/api/snapshot");
        assert_eq!(ok.raw_query, "a=1");

        let upstream = MockUpstream::start();
        let dir = tempfile::tempdir().expect("tempdir");
        let events = crate::events::EventBus::new();
        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            db: None,
            auth: None,
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: Some(dir.path()),
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        let create_body = serde_json::to_vec(&json!({
            "id": "env-child-1",
            "label": "Child",
            "baseUrl": format!("http://{}", upstream.addr),
            "childToken": "child-secret-tok",
        }))
        .unwrap();
        let created = handle_management_route(
            "environment-create",
            &V3Request {
                method: "POST",
                path: "/api/environments",
                query: &[],
                headers: &[],
                body: &create_body,
            },
            &ctx,
            &Default::default(),
        );
        assert_eq!(created.status, 200);
        let created_json: Value = serde_json::from_slice(&created.body).unwrap();
        assert!(created_json["environment"].get("childToken").is_none());
        assert_eq!(created_json["environment"]["hasCredentials"], true);

        let proxied = proxy_http_request(
            dir.path(),
            &ProxyTarget {
                environment_id: "env-child-1".to_owned(),
                raw_child_path: "/api/snapshot".to_owned(),
                raw_query: "reads=bounded-v1".to_owned(),
            },
            "GET",
            &[
                (
                    "Authorization".to_owned(),
                    "Bearer parent-secret".to_owned(),
                ),
                ("Cookie".to_owned(), "sess=abc".to_owned()),
            ],
            b"",
        );
        assert_eq!(proxied.status, 200);
        assert!(!proxied.headers.iter().any(|(k, _)| k == "location"));
        assert!(
            !proxied
                .headers
                .iter()
                .any(|(k, _)| k.starts_with("access-control-"))
        );
        let body: Value = serde_json::from_slice(&proxied.body).unwrap();
        assert_eq!(body["auth"], "Bearer child-secret-tok");
        assert!(body["cookie"].is_null());
    }

    #[test]
    fn ws_proxy_tunnel_relays_bidirectional_bytes() {
        let upstream = MockUpstream::start();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind pair");
        let pair_addr = listener.local_addr().unwrap();
        let client_conn = TcpStream::connect(pair_addr).unwrap();
        let (server_conn, _) = listener.accept().unwrap();

        let dir = tempfile::tempdir().expect("tempdir");
        write_store(
            dir.path(),
            &serde_json::from_value(json!({
                "env-ws": {
                    "id": "env-ws",
                    "baseUrl": format!("http://{}", upstream.addr),
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let active = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let reservation = WsReservation::try_acquire(&active, 10).unwrap();
        let shutdown = Arc::new(AtomicBool::new(false));
        let sh2 = Arc::clone(&shutdown);
        let dir_path = dir.path().to_path_buf();

        let t = thread::spawn(move || {
            serve_env_ws_proxy(
                &dir_path,
                &ProxyTarget {
                    environment_id: "env-ws".to_owned(),
                    raw_child_path: "/ws".to_owned(),
                    raw_query: "x=1".to_owned(),
                },
                HttpStream::from(server_conn),
                Vec::new(),
                &[],
                "dGhlIHNhbXBsZSBub25jZQ==",
                reservation,
                &sh2,
            );
        });

        let mut cli = client_conn;
        cli.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let (status, _hdrs, _left) = read_http_response_head(&mut cli).expect("101 head");
        assert!(
            status.contains("101 Switching Protocols"),
            "status: {status}"
        );

        cli.write_all(b"PING-BYTES").unwrap();
        cli.flush().unwrap();
        let mut echoed = [0u8; 10];
        cli.read_exact(&mut echoed).expect("echoed");
        assert_eq!(&echoed, b"PING-BYTES");

        shutdown.store(true, Ordering::Release);
        let _ = cli.shutdown(Shutdown::Both);
        let _ = t.join();
    }
}
