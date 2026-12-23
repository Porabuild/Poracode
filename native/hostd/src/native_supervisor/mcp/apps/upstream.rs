//! The host's own connection to a saved MCP server, for the loopback route a
//! chat reaches it through. Stdio, streamable HTTP and legacy SSE use the
//! relay's transports. Calls run concurrently: an app may act while the agent's
//! own call is still running.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use poracode_mcp_relay::config::{UpstreamTransportConfig, parse_filter_config};
use poracode_mcp_relay::framing::{
    Framing, HttpPeer, LATEST_PROTOCOL_VERSION, ManagedChild, SsePeer,
    mcp_filtered_stdio_environment, read_framed_stream,
};
use serde_json::{Value, json};

use crate::native_supervisor::user_mcp::UserMcpTransport;

const CANCEL_POLL: Duration = Duration::from_millis(50);

/// Replies awaited from a stdio server; `None` once its output has ended.
type Pending = Arc<Mutex<Option<HashMap<u64, mpsc::SyncSender<Value>>>>>;

enum Peer {
    Stdio {
        child: Arc<ManagedChild>,
        pending: Pending,
    },
    Http(Arc<HttpPeer>),
    Sse(Arc<SsePeer>),
}

pub(super) struct Connection {
    peer: Peer,
    last_id: AtomicU64,
}

/// The relay's reading of a saved transport, so the host expands and validates
/// it exactly as the launch helper would.
pub(super) fn transport_config(
    name: &str,
    transport: &UserMcpTransport,
) -> Option<UpstreamTransportConfig> {
    let envelope = json!({
        "version": 3,
        "server": {"name": name, "transport": transport},
        "disabledTools": [],
    });
    let encoded = URL_SAFE_NO_PAD.encode(envelope.to_string());
    parse_filter_config(Some(&encoded), None, None, None)
        .ok()
        .map(|config| config.transport)
}

/// What a stdio server starts with. The host may have been launched without the
/// user's shell, so the search path is the one agents get.
fn stdio_environment(explicit: &[(String, String)]) -> Vec<(OsString, OsString)> {
    let is_path = |name: &str| {
        if cfg!(windows) {
            name.eq_ignore_ascii_case("PATH")
        } else {
            name == "PATH"
        }
    };
    let mut environment = mcp_filtered_stdio_environment(explicit);
    if !explicit.iter().any(|(name, _)| is_path(name)) {
        let merged: BTreeMap<String, String> =
            crate::native_supervisor::binary_exec::collect_sanitized_env_with_merged_path();
        if let Some((name, value)) = merged.iter().find(|(name, _)| is_path(name)) {
            environment.retain(|(key, _)| !is_path(&key.to_string_lossy()));
            environment.push((name.into(), value.into()));
        }
    }
    environment
}

/// The answer to a request the server makes of its client.
fn answer_server_request(message: &Value) -> Option<Value> {
    let method = message["method"].as_str()?;
    let id = message.get("id")?;
    Some(if method == "ping" {
        json!({ "jsonrpc": "2.0", "id": id, "result": {} })
    } else {
        json!({ "jsonrpc": "2.0", "id": id,
            "error": { "code": -32601, "message": "Method not found" } })
    })
}

/// One POST of a remote transport, delivering the reply to `id` if it has one.
fn exchange(
    post: impl Fn(&Value) -> Result<Vec<Value>, String>,
    message: &Value,
    id: Option<u64>,
    reply: Option<mpsc::SyncSender<Value>>,
) {
    let Ok(messages) = post(message) else {
        return;
    };
    for received in messages {
        if received.get("method").is_some() {
            if let Some(answer) = answer_server_request(&received) {
                let _ = post(&answer);
            }
        } else if id.is_some_and(|id| received["id"] == id)
            && let Some(reply) = &reply
        {
            let _ = reply.send(received);
        }
    }
}

impl Connection {
    /// Starts or reaches the server and shakes hands with `capabilities`.
    pub(super) fn open(
        transport: &UpstreamTransportConfig,
        capabilities: &Value,
        timeout: Duration,
    ) -> Option<Self> {
        let peer = match transport {
            UpstreamTransportConfig::Stdio(stdio) => {
                let (child, stdout) = ManagedChild::spawn_with_stderr(
                    &stdio.command,
                    &stdio.args,
                    stdio.cwd.as_deref(),
                    &stdio_environment(&stdio.env),
                    Stdio::null(),
                )
                .ok()?;
                let pending: Pending = Arc::new(Mutex::new(Some(HashMap::new())));
                let replies = Arc::clone(&pending);
                // Weak: dropping the connection must be what closes the server.
                let writer = Arc::downgrade(&child);
                std::thread::spawn(move || {
                    let _ = read_framed_stream(stdout, false, |_framing, message| {
                        if message.get("method").is_some() {
                            if let Some(answer) = answer_server_request(&message)
                                && let Some(child) = Weak::upgrade(&writer)
                            {
                                let _ = child.send(&answer, Framing::Line);
                            }
                        } else if let Some(id) = message["id"].as_u64()
                            && let Ok(mut pending) = replies.lock()
                            && let Some(reply) = pending.as_mut().and_then(|map| map.remove(&id))
                        {
                            let _ = reply.send(message);
                        }
                        true
                    });
                    if let Ok(mut pending) = replies.lock() {
                        *pending = None;
                    }
                });
                Peer::Stdio { child, pending }
            }
            UpstreamTransportConfig::Http(http) => Peer::Http(Arc::new(HttpPeer::new(http))),
            UpstreamTransportConfig::Sse(sse) => {
                let peer = SsePeer::new(sse);
                let answerer = Arc::downgrade(&peer);
                peer.set_sink(Arc::new(move |message| {
                    if let Some(answer) = answer_server_request(&message)
                        && let Some(peer) = answerer.upgrade()
                    {
                        std::thread::spawn(move || peer.post_json(&answer, timeout));
                    }
                }));
                Peer::Sse(peer)
            }
        };
        let connection = Self {
            peer,
            last_id: AtomicU64::new(0),
        };
        let initialized = connection.request(
            "initialize",
            json!({
                "protocolVersion": LATEST_PROTOCOL_VERSION,
                "capabilities": capabilities,
                "clientInfo": { "name": "poracode-mcp-apps", "version": "1.0.0" },
            }),
            timeout,
            &AtomicBool::new(false),
        )?;
        if let Some(version) = initialized["protocolVersion"].as_str() {
            match &connection.peer {
                Peer::Http(peer) => peer.set_protocol_version(version.to_owned()),
                Peer::Sse(peer) => peer.set_protocol_version(version.to_owned()),
                Peer::Stdio { .. } => {}
            }
        }
        connection.notify(
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            timeout,
        );
        Some(connection)
    }

    fn notify(&self, message: Value, timeout: Duration) {
        match &self.peer {
            Peer::Stdio { child, .. } => {
                let _ = child.send(&message, Framing::Line);
            }
            Peer::Http(peer) => exchange(
                |message| peer.post_json(message, timeout),
                &message,
                None,
                None,
            ),
            Peer::Sse(peer) => exchange(
                |message| peer.post_json(message, timeout),
                &message,
                None,
                None,
            ),
        }
    }

    /// The reply's result, or nothing on an error, a timeout or a cancellation.
    pub(super) fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancelled: &AtomicBool,
    ) -> Option<Value> {
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        let id = self.last_id.fetch_add(1, Ordering::Relaxed) + 1;
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let (sender, reply) = mpsc::sync_channel(1);
        match &self.peer {
            Peer::Stdio { child, pending } => {
                pending.lock().ok()?.as_mut()?.insert(id, sender);
                child.send(&message, Framing::Line).ok()?;
            }
            Peer::Http(peer) => {
                let peer = Arc::clone(peer);
                std::thread::spawn(move || {
                    exchange(
                        |message| peer.post_json(message, timeout),
                        &message,
                        Some(id),
                        Some(sender),
                    );
                });
            }
            Peer::Sse(peer) => {
                let peer = Arc::clone(peer);
                std::thread::spawn(move || {
                    exchange(
                        |message| peer.post_json(message, timeout),
                        &message,
                        Some(id),
                        Some(sender),
                    );
                });
            }
        }
        let deadline = Instant::now() + timeout;
        let result = loop {
            if cancelled.load(Ordering::Acquire) {
                self.notify(
                    json!({ "jsonrpc": "2.0", "method": "notifications/cancelled",
                        "params": { "requestId": id } }),
                    Duration::from_secs(1),
                );
                break None;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            match reply.recv_timeout(left.min(CANCEL_POLL)) {
                Ok(mut message) => break message.get_mut("result").map(Value::take),
                Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                Err(mpsc::RecvTimeoutError::Timeout) if left.is_zero() => break None,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        };
        if let Peer::Stdio { pending, .. } = &self.peer
            && let Ok(mut pending) = pending.lock()
            && let Some(map) = pending.as_mut()
        {
            map.remove(&id);
        }
        result
    }

    /// Ends the server; requests still waiting fail.
    pub(super) fn close(&self) {
        match &self.peer {
            Peer::Stdio { child, .. } => child.close(),
            Peer::Http(peer) => peer.close(),
            Peer::Sse(peer) => peer.close(),
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.close();
    }
}
