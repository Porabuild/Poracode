//! The remote-access audit trail: one JSON line per security-relevant event in
//! `<root>/remote-audit.jsonl`. Lines carry ids, route templates and scope
//! names, never credentials or content. Writing happens on its own thread
//! behind a bounded queue, so a slow disk never stalls a request.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const MAX_BYTES: u64 = 10 * 1024 * 1024;
const MAX_FILES: u64 = 5;
const QUEUE_LIMIT: usize = 20_000;
const BATCH: usize = 512;
const RETRY: Duration = Duration::from_millis(100);
const FLUSH_DEADLINE: Duration = Duration::from_secs(5);

/// The audited routes. `auditRoutes.test.ts` keeps this equal to the `audit`
/// attribute of the remote route contracts.
static ROUTE_KINDS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("remote_audit_routes.json")).unwrap_or_default()
});

pub(crate) fn route_kind(route_id: &str) -> Option<&'static str> {
    ROUTE_KINDS.get(route_id).map(String::as_str)
}

enum Message {
    Event(Value),
    Flush(SyncSender<()>),
}

pub(crate) struct RemoteAudit {
    root: PathBuf,
    queue: OnceLock<Option<SyncSender<Message>>>,
    dropped: Arc<AtomicU64>,
}

fn event(kind: &str, session_id: Option<&str>, detail: Value) -> Value {
    let mut line = json!({
        "v": 1,
        "at": poracode_hostdb_writer::writer::now_iso(),
        "kind": kind,
        "detail": detail,
    });
    if let Some(session_id) = session_id {
        line["sessionId"] = json!(session_id);
    }
    line
}

/// Waits for a process that holds the trail. New events queue up meanwhile, and
/// the queue counts the ones it has no room for.
fn append(root: &std::path::Path, events: &[Value]) -> std::io::Result<()> {
    let mut reported = false;
    loop {
        match crate::managed_audit::append_batch(root, events, MAX_BYTES, MAX_FILES) {
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if !std::mem::replace(&mut reported, true) {
                    eprintln!("poracode-hostd: the remote audit log is busy, waiting for it");
                }
                std::thread::sleep(RETRY);
            }
            result => return result,
        }
    }
}

fn write(root: &std::path::Path, receiver: Receiver<Message>, dropped: Arc<AtomicU64>) {
    while let Ok(first) = receiver.recv() {
        let mut events = Vec::new();
        let mut flushed = Vec::new();
        let mut next = Some(first);
        while let Some(message) = next {
            match message {
                Message::Event(event) => events.push(event),
                Message::Flush(done) => flushed.push(done),
            }
            next = (events.len() < BATCH)
                .then(|| receiver.try_recv().ok())
                .flatten();
        }
        let lost = dropped.swap(0, Ordering::AcqRel);
        if lost > 0 {
            events.push(event(
                "audit_queue_dropped",
                None,
                json!({ "dropped": lost }),
            ));
        }
        if !events.is_empty()
            && let Err(error) = append(root, &events)
        {
            eprintln!("poracode-hostd: could not append the remote audit log: {error}");
        }
        for done in flushed {
            let _ = done.send(());
        }
    }
}

impl RemoteAudit {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            root,
            queue: OnceLock::new(),
            dropped: Arc::default(),
        }
    }

    fn queue(&self) -> Option<&SyncSender<Message>> {
        self.queue
            .get_or_init(|| {
                let (sender, receiver) = sync_channel(QUEUE_LIMIT);
                let root = self.root.clone();
                let dropped = Arc::clone(&self.dropped);
                std::thread::Builder::new()
                    .name("remote-audit".to_owned())
                    .spawn(move || write(&root, receiver, dropped))
                    .map_err(|error| {
                        eprintln!("poracode-hostd: the remote audit log is unavailable: {error}")
                    })
                    .ok()
                    .map(|_| sender)
            })
            .as_ref()
    }

    pub(crate) fn record(&self, kind: &str, session_id: Option<&str>, detail: Value) {
        let Some(queue) = self.queue() else {
            return;
        };
        if let Err(TrySendError::Full(_)) =
            queue.try_send(Message::Event(event(kind, session_id, detail)))
        {
            self.dropped.fetch_add(1, Ordering::AcqRel);
        }
    }

    /// Wait, briefly, for everything recorded so far to reach the file.
    pub(crate) fn flush(&self) {
        let Some(Some(queue)) = self.queue.get() else {
            return;
        };
        let deadline = Instant::now() + FLUSH_DEADLINE;
        let (done, wait) = sync_channel(1);
        let mut request = Message::Flush(done);
        // A blocking send on a full queue could outlast the deadline.
        while let Err(TrySendError::Full(unsent)) = queue.try_send(request) {
            if Instant::now() >= deadline {
                return;
            }
            request = unsent;
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = wait.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use crate::auth::{AuthStore, OPERATOR_SCOPES, PairingOptions};
    use crate::events::EventBus;
    use crate::http_v3::{V3DispatchContext, V3Request, dispatch_v3_api};

    use super::*;

    fn lines(root: &std::path::Path) -> Vec<Value> {
        std::fs::read_to_string(root.join("remote-audit.jsonl"))
            .expect("audit file")
            .lines()
            .map(|line| serde_json::from_str(line).expect("json line"))
            .collect()
    }

    #[test]
    fn records_the_session_life_cycle_without_credentials() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = AuthStore::open(&dir.path().join("remote-access-auth.json"));
        let (credential, _, pairing_id) = auth.mint_pairing().expect("mint");
        let first = auth
            .exchange_pairing(&credential, None, Some(json!({"label": "Phone"})))
            .expect("exchange");
        let token = |value: &Value, key: &str| value[key].as_str().expect("token").to_owned();
        let second = auth
            .refresh(&token(&first, "refreshToken"))
            .expect("refresh");
        auth.refresh(&token(&second, "refreshToken"))
            .expect("use the successor");
        auth.refresh(&token(&first, "refreshToken"))
            .expect_err("reuse");
        auth.flush_audit();

        let lines = lines(dir.path());
        let kinds: Vec<&str> = lines.iter().filter_map(|l| l["kind"].as_str()).collect();
        assert_eq!(
            kinds,
            [
                "pair",
                "token_exchange",
                "token_exchange",
                "token_exchange",
                "refresh_reuse"
            ]
        );
        assert_eq!(lines[0]["detail"]["pairingId"], pairing_id);
        assert_eq!(lines[1]["detail"]["clientLabel"], "Phone");
        assert!(lines[4]["sessionId"].is_string());
        let text = serde_json::to_string(&lines).expect("text");
        for secret in [
            credential,
            token(&first, "accessToken"),
            token(&first, "refreshToken"),
            token(&second, "refreshToken"),
        ] {
            assert!(!text.contains(&secret), "a credential reached the log");
        }
    }

    #[test]
    fn events_wait_in_order_while_another_process_holds_the_trail() {
        let dir = tempfile::tempdir().expect("tempdir");
        let audit = RemoteAudit::new(dir.path().to_path_buf());
        let held = crate::managed_audit::lock_audit(dir.path()).expect("lock");
        audit.record("pair", None, json!({ "n": 1 }));
        // Longer than one attempt waits for the lock.
        std::thread::sleep(Duration::from_millis(400));
        audit.record("revoke", None, json!({ "n": 2 }));
        assert!(!dir.path().join("remote-audit.jsonl").exists());
        drop(held);
        audit.flush();
        let kinds: Vec<Value> = lines(dir.path())
            .into_iter()
            .map(|line| line["kind"].clone())
            .collect();
        assert_eq!(kinds, ["pair", "revoke"]);
    }

    #[test]
    fn records_audited_routes_for_the_calling_session() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth = AuthStore::open(&dir.path().join("remote-access-auth.json"));
        let (credential, _, _) = auth
            .mint_pairing_with_options(
                PairingOptions {
                    scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                    label: None,
                    ttl_ms: 60_000,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let tokens = auth
            .exchange_pairing(&credential, None, None)
            .expect("exchange");
        let bearer = format!("Bearer {}", tokens["accessToken"].as_str().expect("token"));
        let events = EventBus::new();
        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "helper",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: false,
            forwards: None,
            environments: None,
            db: None,
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };
        let send = |method: &str, path: &str| {
            let headers = vec![
                ("authorization".to_owned(), bearer.clone()),
                (
                    crate::http_v3::REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                    crate::REMOTE_PROTOCOL_VERSION.to_string(),
                ),
            ];
            let request = V3Request {
                method,
                path,
                query: &[],
                headers: &headers,
                body: br#"{}"#,
            };
            dispatch_v3_api(&request, &ctx).expect("route");
        };
        send("GET", "/api/threads");
        send("POST", "/api/threads/t1/send");
        auth.flush_audit();

        let lines = lines(dir.path());
        let last = lines.last().expect("line");
        assert_eq!(last["kind"], "thread_send");
        assert_eq!(last["detail"]["path"], "/api/threads/{threadId}/send");
        assert_eq!(last["sessionId"], tokens["sessionId"]);
        // Reads are not audited: pairing, exchange and the send.
        assert_eq!(lines.len(), 3);
    }
}
