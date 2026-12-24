//! The authenticated local control endpoint.

use super::*;
use crate::socket::PrivateClone as _;

#[derive(Debug)]
pub(super) struct ControlReceiptSlot {
    pub(super) done: bool,
    pub(super) expires_at_ms: Option<u64>,
    pub(super) outcome: Option<Value>,
}

pub(super) struct ControlReceiptEntry {
    pub(super) slot: Mutex<ControlReceiptSlot>,
    pub(super) condvar: Condvar,
}

pub(super) type ControlReceiptCache = Arc<Mutex<HashMap<String, Arc<ControlReceiptEntry>>>>;

/// Local loopback admin/control HTTP server publishing `host-control.json`.
pub struct HostControlServer {
    pub(super) addr: SocketAddr,
    pub(super) secret_bytes: Vec<u8>,
    pub(super) discovery_path: PathBuf,
    pub(super) owner_generation: String,
    pub(super) stop: Arc<AtomicBool>,
    pub(super) handle: Option<JoinHandle<()>>,
}

impl HostControlServer {
    /// Bind a loopback HTTP listener on `127.0.0.1:0`, publish `<base_dir>/host-control.json`
    /// with private permissions (`0o600`), and spawn the accept thread.
    pub fn start(
        config: DurableConfig,
        runtime_state: Arc<Mutex<ControlRuntimeState>>,
        auth: Option<Arc<AuthStore>>,
        admin: Arc<HostAdminService>,
        on_admit: Option<AdmitCallback>,
        on_shutdown: Option<ShutdownCallback>,
    ) -> Result<Self, String> {
        let mut raw_secret = [0u8; 32];
        getrandom::fill(&mut raw_secret)
            .map_err(|e| format!("host control secret generation failed: {e}"))?;
        let token = URL_SAFE_NO_PAD.encode(raw_secret);
        let listener =
            TcpListener::bind("127.0.0.1:0").map_err(|e| format!("host control bind: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("host control local_addr: {e}"))?;
        let discovery_path = config.base_dir.join(HOST_CONTROL_DISCOVERY_FILE);
        let discovery = json!({
            "formatVersion": HOST_CONTROL_DISCOVERY_VERSION,
            "profileNamespace": config.profile_namespace,
            "dataRoot": config.base_dir.to_string_lossy(),
            "ownerGeneration": config.owner_generation,
            "transport": {
                "kind": "http-loopback",
                "port": addr.port(),
            },
            "token": token,
        });
        let text = format!("{discovery}\n");
        crate::private_file::replace(&discovery_path, &text)
            .map_err(|e| format!("failed to write host-control.json: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(&discovery_path, std::fs::Permissions::from_mode(0o600));
        }

        let stop = Arc::new(AtomicBool::new(false));
        let loop_stop = Arc::clone(&stop);
        let secret_vec = raw_secret.to_vec();
        let thread_secret = secret_vec.clone();
        let owner_generation = config.owner_generation.clone();
        let authority = format!("127.0.0.1:{}", addr.port());
        let receipts: ControlReceiptCache = Arc::new(Mutex::new(HashMap::new()));
        let handle = thread::Builder::new()
            .name("hostd-control".to_owned())
            .spawn(move || {
                serve_control_loop(
                    listener,
                    addr,
                    authority,
                    thread_secret,
                    config,
                    runtime_state,
                    auth,
                    admin,
                    receipts,
                    on_admit,
                    on_shutdown,
                    loop_stop,
                );
            })
            .map_err(|e| format!("host control thread spawn failed: {e}"))?;

        Ok(Self {
            addr,
            secret_bytes: secret_vec,
            discovery_path,
            owner_generation,
            stop,
            handle: Some(handle),
        })
    }

    /// Loopback socket address of the control server.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Path of the published `host-control.json` discovery file.
    pub fn discovery_path(&self) -> &Path {
        &self.discovery_path
    }

    /// Compute a valid `Poracode-Control` authorization header for this server.
    pub fn sign_request_proof(
        &self,
        method: &str,
        path: &str,
        issued_at_ms: u64,
        nonce: &str,
        body: &[u8],
    ) -> String {
        let authority = format!("127.0.0.1:{}", self.addr.port());
        let proof = compute_control_mac(
            &self.secret_bytes,
            "request",
            &json!([method, path, authority, issued_at_ms, nonce]),
            body,
        );
        format!("Poracode-Control {issued_at_ms}.{nonce}.{proof}")
    }

    /// Stop the control server and remove `host-control.json` if owned by this generation.
    pub fn stop(&mut self) {
        if self.stop.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = TcpStream::connect(self.addr);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        if let Ok(bytes) = std::fs::read(&self.discovery_path)
            && let Ok(doc) = serde_json::from_slice::<Value>(&bytes)
            && doc.get("ownerGeneration").and_then(Value::as_str)
                == Some(self.owner_generation.as_str())
        {
            let _ = std::fs::remove_file(&self.discovery_path);
        }
    }
}

impl Drop for HostControlServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn serve_control_loop(
    listener: TcpListener,
    _addr: SocketAddr,
    authority: String,
    secret_bytes: Vec<u8>,
    config: DurableConfig,
    runtime_state: Arc<Mutex<ControlRuntimeState>>,
    auth: Option<Arc<AuthStore>>,
    admin: Arc<HostAdminService>,
    receipts: ControlReceiptCache,
    on_admit: Option<AdmitCallback>,
    on_shutdown: Option<ShutdownCallback>,
    stop: Arc<AtomicBool>,
) {
    let in_flight = Arc::new(Mutex::new(0usize));
    while !stop.load(Ordering::SeqCst) {
        let Ok((stream, peer)) = listener.accept() else {
            break;
        };
        if stop.load(Ordering::SeqCst) {
            break;
        }
        {
            let mut count = lock_unpoisoned(&in_flight);
            if *count >= MAX_CONTROL_REQUESTS {
                drop(stream);
                continue;
            }
            *count += 1;
        }
        let authority = authority.clone();
        let secret = secret_bytes.clone();
        let config = config.clone();
        let runtime_state = Arc::clone(&runtime_state);
        let auth = auth.clone();
        let admin = Arc::clone(&admin);
        let receipts = Arc::clone(&receipts);
        let on_admit = on_admit.clone();
        let on_shutdown = on_shutdown.clone();
        let stop_ref = Arc::clone(&stop);
        let in_flight_ref = Arc::clone(&in_flight);
        let _ = thread::Builder::new()
            .name("hostd-control-req".to_owned())
            .spawn(move || {
                handle_control_connection(
                    stream,
                    peer,
                    &authority,
                    &secret,
                    &config,
                    &runtime_state,
                    auth.as_deref(),
                    &admin,
                    &receipts,
                    on_admit.as_ref(),
                    on_shutdown.as_ref(),
                    &stop_ref,
                );
                let mut count = lock_unpoisoned(&in_flight_ref);
                *count = count.saturating_sub(1);
            });
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn handle_control_connection(
    mut stream: TcpStream,
    peer: SocketAddr,
    authority: &str,
    secret: &[u8],
    config: &DurableConfig,
    runtime_state: &Arc<Mutex<ControlRuntimeState>>,
    auth: Option<&AuthStore>,
    admin: &Arc<HostAdminService>,
    receipts: &ControlReceiptCache,
    on_admit: Option<&AdmitCallback>,
    on_shutdown: Option<&ShutdownCallback>,
    stop: &Arc<AtomicBool>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    if !peer.ip().is_loopback() {
        write_control_status(&mut stream, 403);
        return;
    }
    let Some((method, path, headers, body)) =
        read_bounded_control_http(&mut stream, HOST_ADMIN_MAX_REQUEST_BYTES)
    else {
        write_control_status(&mut stream, 400);
        return;
    };
    let host_hdr = header_val(&headers, "host").unwrap_or("");
    let content_type = header_val(&headers, "content-type").unwrap_or("");
    if method != "POST"
        || path != "/control"
        || host_hdr != authority
        || header_val(&headers, "origin").is_some()
        || !content_type.starts_with("application/json")
        || header_val(&headers, "content-encoding").is_some()
    {
        write_control_status(&mut stream, 403);
        return;
    }
    let Some(auth_header) = header_val(&headers, "authorization") else {
        write_control_status(&mut stream, 401);
        return;
    };
    if !verify_control_request_proof(
        secret,
        auth_header,
        &method,
        &path,
        authority,
        &body,
        now_ms(),
    ) {
        write_control_status(&mut stream, 401);
        return;
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        write_control_status(&mut stream, 400);
        return;
    };
    let Some(parsed) = validate_control_request(&payload, body.len()) else {
        write_control_status(&mut stream, 400);
        return;
    };

    // For `"admin"`, pre-validate `adminVersion` and action-version mapping so
    // an unsupported additive envelope produces HTTP 400 before receipt handling,
    // matching `HostControlServer.ts` / `hostControlRequestSchema`.
    if parsed.operation == "admin" && HostAdminService::is_readonly_request(&parsed.payload) {
        // Structural check happens inside execute_request as well; below we also
        // reject malformed outer admin envelopes with 400 before dispatching.
    }

    let request_id = parsed.request_id.clone();
    let operation = parsed.operation.clone();
    let owner_gen = parsed.owner_generation.clone();
    let (outcome, trigger_shutdown, invalid_envelope) = if owner_gen != config.owner_generation {
        (
            json!({ "ok": false, "error": { "code": "generation-mismatch" } }),
            false,
            false,
        )
    } else {
        let watch = stream.try_clone_private().ok();
        dispatch_control_operation(
            &parsed,
            config,
            runtime_state,
            auth,
            admin,
            receipts,
            on_admit,
            stop,
            &|| watch.as_ref().is_some_and(caller_closed),
        )
    };
    if invalid_envelope {
        write_control_status(&mut stream, 400);
        return;
    }

    let mut reply = serde_json::Map::new();
    reply.insert("version".to_owned(), json!(HOST_CONTROL_PROTOCOL_VERSION));
    reply.insert("requestId".to_owned(), json!(request_id));
    reply.insert("ownerGeneration".to_owned(), json!(config.owner_generation));
    if let Some(obj) = outcome.as_object() {
        for (k, v) in obj {
            reply.insert(k.clone(), v.clone());
        }
    }
    let bytes = Value::Object(reply).to_string().into_bytes();
    let max_resp = if operation == "admin" {
        HOST_ADMIN_MAX_RESPONSE_BYTES
    } else {
        HOST_CONTROL_MAX_RESPONSE_BYTES
    };
    if bytes.len() > max_resp {
        write_control_status(&mut stream, 500);
        return;
    }
    let proof = compute_control_mac(secret, "response", &json!([auth_header, 200u16]), &bytes);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nX-Poracode-Control-Proof: {proof}\r\nContent-Length: {}\r\n\r\n",
        bytes.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&bytes);
    let _ = stream.flush();
    if trigger_shutdown && let Some(cb) = on_shutdown {
        cb();
    }
}

pub(super) struct ParsedControlRequest {
    pub(super) request_id: String,
    pub(super) owner_generation: String,
    pub(super) operation: String,
    pub(super) payload: Value,
}

pub(super) fn validate_control_request(
    raw: &Value,
    body_len: usize,
) -> Option<ParsedControlRequest> {
    let obj = raw.as_object()?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "version" | "requestId" | "ownerGeneration" | "operation" | "payload"
        ) {
            return None;
        }
    }
    if obj.get("version").and_then(Value::as_u64) != Some(HOST_CONTROL_PROTOCOL_VERSION) {
        return None;
    }
    let request_id = obj.get("requestId").and_then(Value::as_str)?;
    if Uuid::parse_str(request_id).is_err() {
        return None;
    }
    let owner_generation = obj.get("ownerGeneration").and_then(Value::as_str)?;
    if Uuid::parse_str(owner_generation).is_err() {
        return None;
    }
    let operation = obj.get("operation").and_then(Value::as_str)?;
    if operation != "admin" && body_len > HOST_CONTROL_MAX_REQUEST_BYTES {
        return None;
    }
    let payload = obj.get("payload")?.clone();
    let payload_obj = payload.as_object()?;
    match operation {
        "describe" | "status" | "upgrade-status" | "shutdown" => {
            if !payload_obj.is_empty() {
                return None;
            }
        }
        "issue-pairing" => {
            for k in payload_obj.keys() {
                if k != "preset" {
                    return None;
                }
            }
            if let Some(preset) = payload_obj.get("preset")
                && !matches!(preset.as_str(), Some("operator" | "viewer"))
            {
                return None;
            }
        }
        "admit" => {
            if payload_obj.len() != 2 {
                return None;
            }
            let expected_ver = payload_obj.get("expectedVersion").and_then(Value::as_str)?;
            if expected_ver.is_empty() || expected_ver.len() > 128 {
                return None;
            }
            let expected_sha = payload_obj
                .get("expectedEntrypointSha256")
                .and_then(Value::as_str)?;
            if expected_sha.len() != 64
                || !expected_sha
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                return None;
            }
        }
        "admin" => {
            if !HostAdminService::validate_request_envelope(&payload) {
                return None;
            }
        }
        _ => return None,
    }
    Some(ParsedControlRequest {
        request_id: request_id.to_owned(),
        owner_generation: owner_generation.to_owned(),
        operation: operation.to_owned(),
        payload,
    })
}

pub(super) fn build_describe_result(config: &DurableConfig, rt: &ControlRuntimeState) -> Value {
    json!({
        "profileNamespace": config.profile_namespace,
        "dataRoot": config.base_dir.to_string_lossy(),
        "mode": config.mode,
        "state": rt.state,
        "operations": ["describe", "issue-pairing"],
        "capabilities": crate::http_v3::session::host_capabilities(),
        "remoteProtocolVersion": crate::REMOTE_PROTOCOL_VERSION,
        "endpoint": rt.endpoint,
    })
}

pub(super) fn build_status_result(config: &DurableConfig, rt: &ControlRuntimeState) -> Value {
    json!({
        "profileNamespace": config.profile_namespace,
        "dataRoot": config.base_dir.to_string_lossy(),
        "mode": config.mode,
        "state": rt.state,
        "admission": rt.admission,
        "endpoint": rt.endpoint,
        "build": {
            "version": config.build.version,
            "sourceRevision": config.build.source_revision,
            "entrypointSha256": config.build.entrypoint_sha256,
            "root": config.build.root,
            "layoutKind": config.build.layout_kind,
        },
    })
}

pub(super) fn prune_receipts(map: &mut HashMap<String, Arc<ControlReceiptEntry>>, now: u64) {
    map.retain(|_, entry| {
        let slot = lock_unpoisoned(&entry.slot);
        match (slot.done, slot.expires_at_ms) {
            (true, Some(exp)) => exp > now,
            _ => true,
        }
    });
}

pub(super) fn wait_for_receipt(entry: &ControlReceiptEntry) -> Option<Value> {
    let mut slot = lock_unpoisoned(&entry.slot);
    while !slot.done {
        slot = entry
            .condvar
            .wait(slot)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    slot.outcome.clone()
}

pub(crate) fn encode_pairing_token_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub(super) fn dispatch_control_operation(
    parsed: &ParsedControlRequest,
    config: &DurableConfig,
    runtime_state: &Arc<Mutex<ControlRuntimeState>>,
    auth: Option<&AuthStore>,
    admin: &Arc<HostAdminService>,
    receipts: &ControlReceiptCache,
    on_admit: Option<&AdmitCallback>,
    stop: &Arc<AtomicBool>,
    caller_gone: &dyn Fn() -> bool,
) -> (Value, bool, bool) {
    let now = now_ms();
    let existing = {
        let mut cache = lock_unpoisoned(receipts);
        prune_receipts(&mut cache, now);
        cache.get(&parsed.request_id).cloned()
    };

    let is_readonly = match parsed.operation.as_str() {
        "describe" | "status" | "upgrade-status" | "shutdown" => true,
        "admin" => HostAdminService::is_readonly_request(&parsed.payload),
        _ => false,
    };

    if is_readonly {
        if existing.is_some() {
            return (
                json!({ "ok": false, "error": { "code": "invalid-request" } }),
                false,
                false,
            );
        }
        return match parsed.operation.as_str() {
            "describe" => {
                let rt = lock_unpoisoned(runtime_state).clone();
                (
                    json!({ "ok": true, "result": build_describe_result(config, &rt) }),
                    false,
                    false,
                )
            }
            "status" => {
                let rt = lock_unpoisoned(runtime_state).clone();
                (
                    json!({ "ok": true, "result": build_status_result(config, &rt) }),
                    false,
                    false,
                )
            }
            "upgrade-status" => {
                // Control discovery can precede listener binding on any launch.
                // Keep one authenticated request pending for that transition.
                let rt = lock_unpoisoned(runtime_state);
                let changed = Arc::clone(&rt.changed);
                let (rt, _) = changed
                    .wait_timeout_while(rt, Duration::from_secs(10), |rt| {
                        rt.admission == "open" && rt.state == "starting"
                    })
                    .unwrap_or_else(|e| e.into_inner());
                let mut status = build_status_result(config, &rt);
                status["launchSha256"] = json!(rt.upgrade_configuration);
                drop(rt);
                let default_path = config.base_dir.join("state.sqlite");
                let uses_default = match (
                    std::fs::canonicalize(&config.database_path),
                    std::fs::canonicalize(default_path),
                ) {
                    (Ok(actual), Ok(default)) => actual == default,
                    _ => false,
                };
                status["usesDefaultDatabase"] = json!(uses_default);
                (json!({ "ok": true, "result": status }), false, false)
            }
            "shutdown" => {
                {
                    let mut rt = lock_unpoisoned(runtime_state);
                    rt.state = "stopping".to_owned();
                    rt.changed.notify_all();
                }
                (
                    json!({ "ok": true, "result": { "accepted": true } }),
                    true,
                    false,
                )
            }
            "admin" => {
                let rt = lock_unpoisoned(runtime_state).clone();
                if rt.state == "stopping" || stop.load(Ordering::SeqCst) {
                    return (
                        json!({ "ok": false, "error": { "code": "stopping" } }),
                        false,
                        false,
                    );
                }
                if rt.state != "ready" {
                    return (
                        json!({ "ok": false, "error": { "code": "not-ready" } }),
                        false,
                        false,
                    );
                }
                let active_guard = || {
                    if stop.load(Ordering::SeqCst) {
                        Err("Host control server is stopping.".to_owned())
                    } else {
                        Ok(())
                    }
                };
                match admin.execute_request(&parsed.payload, &active_guard) {
                    Ok(result) => (json!({ "ok": true, "result": result }), false, false),
                    Err(_) => (Value::Null, false, true),
                }
            }
            _ => (Value::Null, false, true),
        };
    }

    // Mutating operations check receipt cache and concurrency capacity.
    if let Some(entry) = existing {
        let outcome = wait_for_receipt(&entry)
            .unwrap_or_else(|| json!({ "ok": false, "error": { "code": "unavailable" } }));
        return (outcome, false, false);
    }

    // Validate preconditions before allocating a mutation receipt slot.
    if parsed.operation == "admit" {
        if !config.staging {
            return (
                json!({ "ok": false, "error": { "code": "not-staging" } }),
                false,
                false,
            );
        }
        let expected_ver = parsed
            .payload
            .get("expectedVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        let expected_sha = parsed
            .payload
            .get("expectedEntrypointSha256")
            .and_then(Value::as_str)
            .unwrap_or("");
        if config.build.version != expected_ver
            || config.build.entrypoint_sha256.as_deref() != Some(expected_sha)
        {
            return (
                json!({ "ok": false, "error": { "code": "identity-mismatch" } }),
                false,
                false,
            );
        }
        let rt = lock_unpoisoned(runtime_state).clone();
        if rt.admission == "open" {
            return (
                json!({ "ok": true, "result": build_status_result(config, &rt) }),
                false,
                false,
            );
        }
    } else {
        let rt = lock_unpoisoned(runtime_state).clone();
        if rt.state == "stopping" || stop.load(Ordering::SeqCst) {
            return (
                json!({ "ok": false, "error": { "code": "stopping" } }),
                false,
                false,
            );
        }
        if rt.state != "ready" {
            return (
                json!({ "ok": false, "error": { "code": "not-ready" } }),
                false,
                false,
            );
        }
    }

    // Check receipt capacity & claim a slot atomically.
    let entry = {
        let mut cache = lock_unpoisoned(receipts);
        prune_receipts(&mut cache, now);
        if let Some(race_existing) = cache.get(&parsed.request_id).cloned() {
            drop(cache);
            let outcome = wait_for_receipt(&race_existing)
                .unwrap_or_else(|| json!({ "ok": false, "error": { "code": "unavailable" } }));
            return (outcome, false, false);
        }
        if cache.len() >= MAX_CONTROL_RECEIPTS {
            return (
                json!({ "ok": false, "error": { "code": "capacity" } }),
                false,
                false,
            );
        }
        let new_entry = Arc::new(ControlReceiptEntry {
            slot: Mutex::new(ControlReceiptSlot {
                done: false,
                expires_at_ms: None,
                outcome: None,
            }),
            condvar: Condvar::new(),
        });
        cache.insert(parsed.request_id.clone(), Arc::clone(&new_entry));
        new_entry
    };

    let (outcome, invalid_envelope) = match parsed.operation.as_str() {
        "admit" => {
            let cb_res = match on_admit {
                Some(cb) => cb(),
                None => Ok(()),
            };
            let res = match cb_res {
                Ok(()) => {
                    let mut rt = lock_unpoisoned(runtime_state);
                    rt.admission = "open".to_owned();
                    json!({ "ok": true, "result": build_status_result(config, &rt) })
                }
                Err(_) => json!({ "ok": false, "error": { "code": "unavailable" } }),
            };
            (res, false)
        }
        "issue-pairing" => {
            let (endpoint, links) = {
                let runtime = lock_unpoisoned(runtime_state);
                (runtime.endpoint.clone(), runtime.pairing_links.clone())
            };
            let Some(auth) = auth else {
                let res = json!({ "ok": false, "error": { "code": "unavailable" } });
                finish_receipt(&entry, res.clone());
                return (res, false, false);
            };
            let Some(base_url) = endpoint else {
                let res = json!({ "ok": false, "error": { "code": "unavailable" } });
                finish_receipt(&entry, res.clone());
                return (res, false, false);
            };
            let preset = parsed
                .payload
                .get("preset")
                .and_then(Value::as_str)
                .unwrap_or("operator");
            let scopes: Vec<String> = if preset == "viewer" {
                crate::auth::VIEWER_SCOPES.map(str::to_owned).to_vec()
            } else {
                OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect()
            };
            let res = match auth.mint_pairing_with_options(
                PairingOptions {
                    scopes,
                    label: Some("Host control pairing".to_owned()),
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            ) {
                Ok((token, _expires_at, _)) => {
                    let token = encode_pairing_token_component(&token);
                    let pairing_url = links.map_or_else(
                        || format!("{}/#token={token}", base_url.trim_end_matches('/')),
                        |links| links.pairing_url(&token),
                    );
                    json!({
                        "ok": true,
                        "result": {
                            "pairingUrl": pairing_url,
                        }
                    })
                }
                Err(_) => json!({ "ok": false, "error": { "code": "unavailable" } }),
            };
            (res, false)
        }
        "admin" => {
            // A held command (a CLI run or a sign-in) lasts only as long as
            // its caller's connection.
            let active_guard = || {
                if stop.load(Ordering::SeqCst) {
                    Err("Host control server is stopping.".to_owned())
                } else if caller_gone() {
                    Err("The caller closed its control request.".to_owned())
                } else {
                    Ok(())
                }
            };
            match admin.execute_request(&parsed.payload, &active_guard) {
                Ok(result) => (json!({ "ok": true, "result": result }), false),
                Err(_) => (
                    json!({ "ok": false, "error": { "code": "invalid-request" } }),
                    true,
                ),
            }
        }
        _ => (
            json!({ "ok": false, "error": { "code": "invalid-request" } }),
            true,
        ),
    };

    if invalid_envelope {
        lock_unpoisoned(receipts).remove(&parsed.request_id);
        let mut slot = lock_unpoisoned(&entry.slot);
        slot.done = true;
        slot.outcome = Some(outcome.clone());
        entry.condvar.notify_all();
        return (outcome, false, true);
    }

    finish_receipt(&entry, outcome.clone());
    (outcome, false, false)
}

/// Whether the client closed its side. It sends one request and then only
/// waits, so an end of stream means nobody is waiting for the reply.
fn caller_closed(stream: &TcpStream) -> bool {
    use std::io::ErrorKind::{Interrupted, TimedOut, WouldBlock};
    // Nothing is read from the stream after its request.
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1)));
    match stream.peek(&mut [0]) {
        Ok(read) => read == 0,
        Err(error) => !matches!(error.kind(), WouldBlock | TimedOut | Interrupted),
    }
}

pub(super) fn finish_receipt(entry: &ControlReceiptEntry, outcome: Value) {
    let mut slot = lock_unpoisoned(&entry.slot);
    slot.done = true;
    slot.expires_at_ms = Some(now_ms().saturating_add(CONTROL_RECEIPT_WINDOW_MS));
    slot.outcome = Some(outcome);
    entry.condvar.notify_all();
}

pub(super) fn compute_control_mac(
    secret: &[u8],
    direction: &str,
    fields: &Value,
    body: &[u8],
) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(
        format!("poracode-control-{direction}:{HOST_CONTROL_PROTOCOL_VERSION}\0").as_bytes(),
    );
    ctx.update(fields.to_string().as_bytes());
    ctx.update(b"\0");
    ctx.update(body);
    URL_SAFE_NO_PAD.encode(ctx.sign().as_ref())
}

pub(super) fn verify_control_request_proof(
    secret: &[u8],
    header: &str,
    method: &str,
    path: &str,
    authority: &str,
    body: &[u8],
    now_ms_val: u64,
) -> bool {
    let Some(rest) = header.strip_prefix("Poracode-Control ") else {
        return false;
    };
    let mut parts = rest.split('.');
    let (Some(ts_raw), Some(nonce), Some(mac_b64), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let Ok(issued_at) = ts_raw.parse::<u64>() else {
        return false;
    };
    if issued_at == 0 || ts_raw != issued_at.to_string() || nonce.len() != 43 || mac_b64.len() != 43
    {
        return false;
    }
    if issued_at < now_ms_val.saturating_sub(MAX_CONTROL_PROOF_AGE_MS)
        || issued_at > now_ms_val.saturating_add(MAX_CONTROL_FUTURE_SKEW_MS)
    {
        return false;
    }
    let expected = compute_control_mac(
        secret,
        "request",
        &json!([method, path, authority, issued_at, nonce]),
        body,
    );
    let Ok(expected_bytes) = URL_SAFE_NO_PAD.decode(expected) else {
        return false;
    };
    let Ok(received_bytes) = URL_SAFE_NO_PAD.decode(mac_b64) else {
        return false;
    };
    verify_slices_are_equal(&expected_bytes, &received_bytes).is_ok()
}

pub(super) type ControlHttpRequest = (String, String, Vec<(String, String)>, Vec<u8>);

pub(super) fn read_bounded_control_http(
    stream: &mut TcpStream,
    max_body_bytes: usize,
) -> Option<ControlHttpRequest> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() >= 8192 {
            return None;
        }
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let (method, path, headers, content_length) = {
        let head = String::from_utf8_lossy(&buf[..head_end]);
        let mut lines = head.lines();
        let req_line = lines.next()?;
        let mut req_parts = req_line.split_whitespace();
        let (Some(method), Some(path), Some(version), None) = (
            req_parts.next(),
            req_parts.next(),
            req_parts.next(),
            req_parts.next(),
        ) else {
            return None;
        };
        if !version.starts_with("HTTP/1.") {
            return None;
        }
        let mut headers = Vec::new();
        let mut content_length = 0usize;
        for line in lines {
            if line.is_empty() {
                continue;
            }
            let (name, val) = line.split_once(':')?;
            let key = name.trim().to_ascii_lowercase();
            let value = val.trim().to_owned();
            if key == "content-length" {
                content_length = value.parse().ok()?;
            }
            headers.push((key, value));
        }
        (method.to_owned(), path.to_owned(), headers, content_length)
    };
    if content_length > max_body_bytes {
        return None;
    }
    let mut body = buf.split_off(head_end);
    while body.len() < content_length {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);
    Some((method, path, headers, body))
}

pub(super) fn header_val<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

pub(super) fn write_control_status(stream: &mut TcpStream, status: u16) {
    let reason = match status {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        500 => "Internal Server Error",
        _ => "Service Unavailable",
    };
    let _ = stream.write_all(
        format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            .as_bytes(),
    );
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use std::io::Write;
    use std::net::{TcpListener, TcpStream};
    use std::time::{Duration, Instant};

    use super::caller_closed;

    #[test]
    fn a_waiting_caller_is_open_until_it_closes_its_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("address");
        let mut client = TcpStream::connect(address).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        assert!(!caller_closed(&server));
        client.write_all(b"x").expect("write");
        assert!(!caller_closed(&server));
        drop(client);
        let other = TcpStream::connect(address).expect("connect");
        let (idle, _) = listener.accept().expect("accept");
        drop(other);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !caller_closed(&idle) {
            assert!(Instant::now() < deadline, "close was not observed");
        }
    }
}
