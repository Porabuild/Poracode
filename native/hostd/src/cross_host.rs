use crate::db::EmbeddedDb;
use crate::desktop_ipc::protocol::NativeRequestManager;
use aws_lc_rs::hmac;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak, mpsc};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub(crate) type SendFrame = Arc<dyn Fn(&Value) -> bool + Send + Sync>;
const MAX_BINDINGS: usize = 4096;
const MAX_PENDING: usize = 256;
const MAX_FRAME: usize = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);
const UNAVAILABLE: &str = "The referenced thread could not be read from its host.";

pub(crate) fn valid_nonce(s: &str) -> bool {
    s.len() == 36
        && Uuid::parse_str(s)
            .is_ok_and(|id| id.get_version_num() == 4 && id.get_variant() == uuid::Variant::RFC4122)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Registration {
    target_thread_id: String,
    reference: Option<String>,
    source_host_id: String,
    source_thread_id: String,
    grant_id: String,
    responder: String,
    socket_nonce: Option<String>,
    ttl_ms: u64,
}

// Field order is part of the canonical v2 reference used by the renderer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reference<'a> {
    source_host_id: &'a str,
    source_thread_id: &'a str,
    grant_id: &'a str,
    broker_epoch: &'a str,
    owner: &'a str,
    responder: &'a str,
    proof: &'a str,
}

struct Socket {
    principal: String,
    nonce: String,
    generation: u64,
    send: SendFrame,
    superseded: HashSet<String>,
}
struct Binding {
    connection: Option<String>,
    registration: Registration,
    expires: Instant,
}
struct Pending {
    connection: String,
    request: Value,
    reply: mpsc::SyncSender<Result<Value, String>>,
}

#[derive(Default)]
struct State {
    generation: u64,
    sockets: HashMap<String, Socket>,
    bindings: HashMap<String, Binding>,
    pending: HashMap<String, Pending>,
    desktop: Weak<NativeRequestManager>,
}

pub(crate) struct ReadRelay {
    epoch: String,
    key: Option<hmac::Key>,
    state: Mutex<State>,
}
impl Default for ReadRelay {
    fn default() -> Self {
        let mut bytes = [0u8; 32];
        Self {
            epoch: Uuid::new_v4().to_string(),
            key: getrandom::fill(&mut bytes)
                .ok()
                .map(|()| hmac::Key::new(hmac::HMAC_SHA256, &bytes)),
            state: Mutex::default(),
        }
    }
}
impl ReadRelay {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn attach_desktop(&self, native: &Arc<NativeRequestManager>) {
        self.state().desktop = Arc::downgrade(native);
    }

    pub(crate) fn connect(&self, id: &str, principal: &str, nonce: &str, send: SendFrame) -> bool {
        let mut state = self.state();
        if !valid_nonce(nonce)
            || state
                .sockets
                .values()
                .any(|s| s.principal == principal && s.nonce == nonce)
        {
            return false;
        }
        state.generation += 1;
        let generation = state.generation;
        state.sockets.insert(
            id.to_owned(),
            Socket {
                principal: principal.to_owned(),
                nonce: nonce.to_owned(),
                generation,
                send,
                superseded: HashSet::new(),
            },
        );
        true
    }

    pub(crate) fn disconnect(&self, id: &str) {
        let mut state = self.state();
        if state.sockets.remove(id).is_some() {
            state
                .bindings
                .retain(|_, b| b.connection.as_deref() != Some(id));
            state.pending.retain(|_, p| p.connection != id);
        }
    }

    fn reference(&self, principal: &str, r: &Registration) -> Option<String> {
        let key = self.key.as_ref()?;
        let digest = |data: Value| {
            URL_SAFE_NO_PAD.encode(hmac::sign(key, data.to_string().as_bytes()).as_ref())
        };
        let owner = digest(json!(["principal", principal]));
        let proof = digest(json!([
            "reference",
            r.target_thread_id,
            r.source_host_id,
            r.source_thread_id,
            r.grant_id,
            self.epoch,
            owner,
            r.responder
        ]));
        let bound = Reference {
            source_host_id: &r.source_host_id,
            source_thread_id: &r.source_thread_id,
            grant_id: &r.grant_id,
            broker_epoch: &self.epoch,
            owner: &owner,
            responder: &r.responder,
            proof: &proof,
        };
        let reference = format!(
            "xhost-thread-read:v2.{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&bound).ok()?)
        );
        (reference.len() <= 2048 && r.reference.as_ref().is_none_or(|v| v == &reference))
            .then_some(reference)
    }

    pub(crate) fn register(&self, principal: &str, body: Value) -> Option<String> {
        if principal.is_empty()
            || body.get("reference").is_some_and(Value::is_null)
            || body.get("socketNonce").is_some_and(Value::is_null)
        {
            return None;
        }
        let r: Registration = serde_json::from_value(body).ok()?;
        let valid = |id: &str, max| {
            !id.is_empty() && id.encode_utf16().count() <= max && !id.chars().any(char::is_control)
        };
        if !valid(&r.target_thread_id, 512)
            || !valid(&r.source_thread_id, 512)
            || !valid(&r.source_host_id, 256)
            || !valid_nonce(&r.grant_id)
            || !(1..=3_600_000).contains(&r.ttl_ms)
        {
            return None;
        }
        let reference = self.reference(principal, &r)?;
        let mut state = self.state();
        let now = Instant::now();
        state.bindings.retain(|_, b| b.expires > now);
        if state.bindings.len() >= MAX_BINDINGS && !state.bindings.contains_key(&reference) {
            return None;
        }
        let connection = match (r.responder.as_str(), r.socket_nonce.as_deref()) {
            ("managed", None) if state.desktop.upgrade().is_some() => None,
            ("relay", Some(nonce)) => {
                let (id, socket) = state
                    .sockets
                    .iter()
                    .find(|(_, s)| s.principal == principal && s.nonce == nonce)?;
                if socket.superseded.len() >= MAX_BINDINGS || socket.superseded.contains(&reference)
                {
                    return None;
                }
                let (id, generation) = (id.clone(), socket.generation);
                for older in state.sockets.values_mut().filter(|s| {
                    s.principal == principal
                        && s.generation < generation
                        && s.superseded.len() < MAX_BINDINGS
                }) {
                    older.superseded.insert(reference.clone());
                }
                Some(id)
            }
            _ => return None,
        };
        state.bindings.insert(
            reference.clone(),
            Binding {
                connection,
                expires: now + Duration::from_millis(r.ttl_ms),
                registration: r,
            },
        );
        Some(reference)
    }

    // Only references in an actual thread mention can acquire a durable grant.
    // A registration alone never authorizes a read.
    pub(crate) fn stage(&self, db: &EmbeddedDb, body: &Value) -> Result<Option<String>, String> {
        let Some(segments) = body["segments"].as_array() else {
            return Ok(None);
        };
        let mut refs = Vec::new();
        for segment in segments.iter().filter(|s| s["kind"] == "thread") {
            let Some(reference) = segment["threadId"]
                .as_str()
                .filter(|s| s.starts_with("xhost-thread-read:v2."))
            else {
                continue;
            };
            let state = self.state();
            let b = state
                .bindings
                .get(reference)
                .filter(|b| {
                    b.expires > Instant::now()
                        && b.registration.target_thread_id == body["threadId"]
                })
                .ok_or(UNAVAILABLE)?;
            refs.push(json!({
                "reference":reference,
                "sourceHostId":b.registration.source_host_id,
                "sourceThreadId":b.registration.source_thread_id
            }));
        }
        if refs.is_empty() {
            return Ok(None);
        }
        let id = Uuid::new_v4().to_string();
        let item = body["userMessageItemId"].as_str().unwrap_or(&id);
        db.execute_op(
            "cross_host_grants",
            &json!({
                "action":"grant","receivingThreadId":body["threadId"],"grantId":id,
                "sourceItemId":item,"createdAt":poracode_hostdb_writer::writer::now_iso(),
                "references":refs
            }),
        )
        .map_err(|e| e.message)?;
        Ok(Some(id))
    }

    pub(crate) fn read(
        &self,
        db: &EmbeddedDb,
        target: &str,
        args: &Value,
    ) -> Result<Value, String> {
        let reference = args["threadId"].as_str().ok_or(UNAVAILABLE)?;
        let grant = db
            .execute_op(
                "cross_host_grants",
                &json!({"action":"read","receivingThreadId":target,"reference":reference}),
            )
            .map_err(|e| e.message)?;
        if grant != "active" {
            return Err("Cross-host thread read has no active mention grant.".to_owned());
        }
        let mut state = self.state();
        let binding = state
            .bindings
            .get(reference)
            .filter(|b| b.expires > Instant::now() && b.registration.target_thread_id == target)
            .ok_or(UNAVAILABLE)?;
        let r = &binding.registration;
        let mut request = json!({"threadId":reference,"receivingThreadId":target,"version":1});
        for (key, min, max) in [
            ("limit", 1, 100),
            ("before", 0, 9_007_199_254_740_991),
            ("maxChars", 500, 10_000),
        ] {
            if let Some(value) = args.get(key) {
                if !value.as_u64().is_some_and(|v| (min..=max).contains(&v)) {
                    return Err(format!("Invalid {key}."));
                }
                request[key] = value.clone();
            }
        }
        let Some(id) = binding.connection.clone() else {
            let desktop = state.desktop.upgrade().ok_or(UNAVAILABLE)?;
            drop(state);
            let page = desktop
                .request_operation("cross-host-thread-read", request.clone())
                .map_err(|_| UNAVAILABLE)?;
            request["reference"] = json!(reference);
            return checked_page(&request, &page);
        };
        if state.pending.len() >= MAX_PENDING {
            return Err(UNAVAILABLE.into());
        }
        let send = state.sockets.get(&id).ok_or(UNAVAILABLE)?.send.clone();
        let request_id = Uuid::new_v4().to_string();
        let mut frame = json!({
            "type":"cross-host-read-request","requestId":request_id,
            "targetThreadId":target,"reference":reference,
            "sourceHostId":r.source_host_id,"sourceThreadId":r.source_thread_id,
            "grantId":r.grant_id,"timeoutMs":TIMEOUT.as_millis()
        });
        for key in ["limit", "before", "maxChars"] {
            if let Some(value) = request.get(key) {
                frame[key] = value.clone();
            }
        }
        let (reply, rx) = mpsc::sync_channel(1);
        state.pending.insert(
            request_id.clone(),
            Pending {
                connection: id,
                request: frame.clone(),
                reply,
            },
        );
        drop(state);
        if !send(&frame) {
            self.state().pending.remove(&request_id);
            return Err(UNAVAILABLE.into());
        }
        match rx.recv_timeout(TIMEOUT) {
            Ok(reply) => reply,
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(UNAVAILABLE.into()),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.cancel(&request_id);
                Err("Cross-host thread read timed out.".into())
            }
        }
    }

    fn cancel(&self, id: &str) {
        let mut state = self.state();
        let Some(pending) = state.pending.remove(id) else {
            return;
        };
        let send = state
            .sockets
            .get(&pending.connection)
            .map(|s| s.send.clone());
        drop(state);
        let _ = pending
            .reply
            .try_send(Err("Cross-host thread read cancelled.".into()));
        if let Some(send) = send {
            send(
                &json!({"type":"cross-host-read-cancel","requestId":id,"grantId":pending.request["grantId"]}),
            );
        }
    }

    pub(crate) fn cancel_thread(&self, thread: &str) {
        let ids = self
            .state()
            .pending
            .iter()
            .filter(|(_, p)| p.request["targetThreadId"] == thread)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ids {
            self.cancel(&id);
        }
    }

    pub(crate) fn respond(&self, connection: &str, result: &Value) {
        let Some(id) = result["requestId"].as_str() else {
            return;
        };
        let mut state = self.state();
        let Some(pending) = state.pending.get(id) else {
            return;
        };
        if pending.connection != connection
            || ["targetThreadId", "reference", "grantId"]
                .iter()
                .any(|key| pending.request[*key] != result[*key])
        {
            return;
        }
        let Some(pending) = state.pending.remove(id) else {
            return;
        };
        drop(state);
        let outcome = &result["outcome"];
        let reply = if crate::events::serialized_json_len(result) > MAX_FRAME {
            Err(UNAVAILABLE.to_owned())
        } else if outcome["status"] != "ok" {
            Err(match outcome["code"].as_str() {
                Some("cancelled") => "Cross-host thread read cancelled.",
                Some("timeout") => "Cross-host thread read timed out.",
                Some("401" | "403") => "The source host refused access to the thread.",
                Some("404") => "The referenced thread no longer exists on its host.",
                Some("409") => "The source host could not provide complete thread history.",
                Some("500") => "The source host could not read the thread.",
                _ => UNAVAILABLE,
            }
            .to_owned())
        } else {
            checked_page(&pending.request, &outcome["page"])
        };
        let _ = pending.reply.try_send(reply);
    }
}

fn checked_page(request: &Value, page: &Value) -> Result<Value, String> {
    if !crate::managed_listener::ws::valid_relay_page(page)
        || page["threadId"] != request["reference"]
    {
        return Err(UNAVAILABLE.into());
    }
    let items = page["items"].as_array().ok_or(UNAVAILABLE)?;
    if page["messageCount"].as_u64() != Some(items.len() as u64)
        || items.len() as u64 > request["limit"].as_u64().unwrap_or(30)
        || items.iter().any(|i| {
            i["type"] != format!("{}_message", i["role"].as_str().unwrap_or_default())
                || i["text"].as_str().is_some_and(|s| {
                    s.encode_utf16().count() as u64
                        > request["maxChars"].as_u64().unwrap_or(2000) + 1
                })
        })
        || page["nextCursor"].as_u64().is_some_and(|next| {
            items.is_empty()
                || request["before"]
                    .as_u64()
                    .is_some_and(|before| next >= before)
        })
    {
        return Err(UNAVAILABLE.into());
    }
    Ok(page.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_newer_socket_of_the_same_principal_can_rebind_a_reference() -> Result<(), &'static str>
    {
        let relay = ReadRelay::default();
        let nonce = || Uuid::new_v4().to_string();
        let old = nonce();
        let new = nonce();
        assert!(relay.connect("first", "a", &old, Arc::new(|_| true)));
        assert!(!relay.connect("duplicate", "a", &old, Arc::new(|_| true)));
        assert!(relay.connect("second", "a", &new, Arc::new(|_| true)));
        assert!(relay.connect("other", "b", &new, Arc::new(|_| true)));
        let mut body = json!({
            "targetThreadId":"t","sourceHostId":"origin","sourceThreadId":"s",
            "grantId":nonce(),"socketNonce":old,"responder":"relay","ttlMs":10000
        });
        let unavailable = ReadRelay {
            key: None,
            ..ReadRelay::default()
        };
        assert!(unavailable.connect("first", "a", &old, Arc::new(|_| true)));
        assert!(unavailable.register("a", body.clone()).is_none());
        let reference = relay
            .register("a", body.clone())
            .ok_or("initial registration failed")?;
        body["reference"] = json!(reference);
        body["socketNonce"] = json!(new);
        assert!(relay.register("b", body.clone()).is_none());
        assert_eq!(
            relay.register("a", body.clone()).as_deref(),
            Some(reference.as_str())
        );
        body["socketNonce"] = json!(old);
        assert!(relay.register("a", body.clone()).is_none());
        body["targetThreadId"] = json!("other");
        assert!(relay.register("a", body).is_none());
        relay.disconnect("first");
        assert!(relay.state().bindings.contains_key(&reference));
        relay.disconnect("second");
        assert!(relay.state().bindings.is_empty());
        Ok(())
    }
}
