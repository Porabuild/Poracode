//! Stdio coordinator for one or more authenticated TCP forward gateways.
use std::{collections::HashMap, io, sync::Arc, time::Duration};

use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    time::timeout,
};
use uuid::Uuid;

#[path = "forward_gateway/tcp.rs"]
pub(crate) mod tcp;

const MAX_LINE_BYTES: usize = 16 * 1024;
const AUTH_TIMEOUT_DEFAULT_MS: u64 = 10_000;
const AUTH_TIMEOUT_MAX_MS: u64 = 60_000;
const MAX_CONNECTIONS_PER_FORWARD: usize = 64;
const EVENT_CAPACITY: usize = 128;

struct Gateway {
    forward: tcp::TcpForward,
}

enum Event {
    Authorize {
        id: String,
        nonce: String,
        credential: String,
        decision: oneshot::Sender<bool>,
    },
}

type Pending = HashMap<(String, String), oneshot::Sender<bool>>;

/// Serves the bounded JSON-lines stdio protocol used by a single caller.
pub fn serve() -> Result<(), String> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("create forward gateway runtime: {error}"))?
        .block_on(serve_async())
        .map_err(|error| format!("forward gateway stdio: {error}"))
}

async fn serve_async() -> io::Result<()> {
    let (event_tx, mut event_rx) = mpsc::channel::<Event>(EVENT_CAPACITY);
    let (line_tx, mut line_rx) = mpsc::channel::<io::Result<Vec<u8>>>(8);
    let input_task = tokio::spawn(read_lines(BufReader::new(tokio::io::stdin()), line_tx));
    let mut stdout = tokio::io::stdout();
    let mut gateways = HashMap::<String, Gateway>::new();
    let mut pending = Pending::new();

    loop {
        tokio::select! {
            line = line_rx.recv() => match line {
                Some(Ok(line)) => {
                    let parsed = serde_json::from_slice::<Value>(&line);
                    let response = match parsed {
                        Ok(command) => handle_command(command, &event_tx, &mut gateways, &mut pending).await,
                        Err(error) => Some(error_reply("", format!("invalid JSON command: {error}"))),
                    };
                    if let Some(response) = response {
                        write_json_line(&mut stdout, &response).await?;
                    }
                }
                Some(Err(error)) => {
                    write_json_line(&mut stdout, &error_reply("", error.to_string())).await?;
                }
                None => break,
            },
            event = event_rx.recv() => match event {
                Some(Event::Authorize { id, nonce, credential, decision }) => {
                    if !gateways.contains_key(&id) {
                        let _ = decision.send(false);
                        continue;
                    }
                    let key = (id.clone(), nonce.clone());
                    pending.retain(|_, previous| !previous.is_closed());
                    if decision.is_closed() {
                        continue;
                    }
                    if let Some(previous) = pending.remove(&key) { let _ = previous.send(false); }
                    pending.insert(key, decision);
                    write_json_line(&mut stdout, &json!({
                        "op": "authorize", "id": id, "nonce": nonce, "credential": credential
                    })).await?;
                }
                None => break,
            }
        }
    }

    for (_, decision) in pending.drain() {
        let _ = decision.send(false);
    }
    for (_, gateway) in gateways.drain() {
        gateway.forward.stop().await;
    }
    input_task.abort();
    Ok(())
}

async fn read_lines<R: AsyncBufRead + Unpin>(mut input: R, tx: mpsc::Sender<io::Result<Vec<u8>>>) {
    loop {
        match read_bounded_line(&mut input).await {
            Ok(Some(line)) => {
                if tx.send(Ok(line)).await.is_err() {
                    return;
                }
            }
            Ok(None) => return,
            Err(error) => {
                let recoverable_frame_error = error.kind() == io::ErrorKind::InvalidData;
                if tx.send(Err(error)).await.is_err() {
                    return;
                }
                if !recoverable_frame_error {
                    return;
                }
            }
        }
    }
}

/// Reads at most MAX_LINE_BYTES into memory, draining oversized lines before
/// resuming so one bad frame cannot desynchronize the JSON-lines protocol.
async fn read_bounded_line<R: AsyncBufRead + Unpin>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::with_capacity(256);
    let mut oversized = false;
    loop {
        let available = input.fill_buf().await?;
        if available.is_empty() {
            if line.is_empty() && !oversized {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unterminated stdio command",
            ));
        }
        let consumed = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(available.len(), |at| at + 1);
        let has_newline = available.get(consumed.wrapping_sub(1)) == Some(&b'\n');
        let content_len = if has_newline { consumed - 1 } else { consumed };
        let remaining_capacity = MAX_LINE_BYTES.saturating_sub(line.len());
        let copy_len = content_len.min(remaining_capacity);
        line.extend_from_slice(&available[..copy_len]);
        if copy_len < content_len {
            oversized = true;
        }
        input.consume(consumed);
        if has_newline {
            if oversized {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "stdio command exceeds 16 KiB",
                ));
            }
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(line));
        }
    }
}

async fn handle_command(
    command: Value,
    event_tx: &mpsc::Sender<Event>,
    gateways: &mut HashMap<String, Gateway>,
    pending: &mut Pending,
) -> Option<Value> {
    let id = command
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    match command.get("op").and_then(Value::as_str) {
        Some("open") => {
            if Uuid::parse_str(&id).is_err() {
                return Some(error_reply(id, "id must be a UUID".into()));
            }
            if gateways.contains_key(&id) {
                return Some(error_reply(id, "gateway is already open".into()));
            }
            let host = match command.get("host").and_then(Value::as_str) {
                Some(host) if !host.trim().is_empty() => host.trim().to_owned(),
                _ => return Some(error_reply(id, "host is required".into())),
            };
            let target_port = match command.get("targetPort").and_then(Value::as_u64) {
                Some(port @ 1..=65535) => port as u16,
                _ => {
                    return Some(error_reply(
                        id,
                        "targetPort must be between 1 and 65535".into(),
                    ));
                }
            };
            let requested_timeout = match command.get("authTimeoutMs") {
                None => AUTH_TIMEOUT_DEFAULT_MS,
                Some(value) => match value.as_u64() {
                    Some(value) if value > 0 => value,
                    _ => {
                        return Some(error_reply(
                            id,
                            "authTimeoutMs must be a positive integer".into(),
                        ));
                    }
                },
            };
            let auth_timeout = Duration::from_millis(requested_timeout.min(AUTH_TIMEOUT_MAX_MS));
            let callback_id = id.clone();
            let callback_events = event_tx.clone();
            let authorize: Arc<dyn Fn(String, String) -> BoxFuture<'static, bool> + Send + Sync> =
                Arc::new(move |nonce: String, credential: String| {
                    let callback_id = callback_id.clone();
                    let callback_events = callback_events.clone();
                    Box::pin(async move {
                        let (decision, response) = oneshot::channel();
                        if callback_events
                            .send(Event::Authorize {
                                id: callback_id,
                                nonce,
                                credential,
                                decision,
                            })
                            .await
                            .is_err()
                        {
                            return false;
                        }
                        timeout(auth_timeout, response)
                            .await
                            .ok()
                            .and_then(Result::ok)
                            .unwrap_or(false)
                    })
                });
            match tcp::start_forward(
                &host,
                target_port,
                MAX_CONNECTIONS_PER_FORWARD,
                auth_timeout,
                authorize,
            )
            .await
            {
                Ok(forward) => {
                    let port = forward.listen_port;
                    let shadowed_loopback = forward.shadowed_loopback;
                    gateways.insert(id.clone(), Gateway { forward });
                    Some(json!({
                        "op": "opened", "id": id, "port": port,
                        "shadowedLoopback": shadowed_loopback
                    }))
                }
                Err(error) => Some(error_reply(id, error.to_string())),
            }
        }
        Some("close") => {
            let Some(gateway) = gateways.remove(&id) else {
                return Some(error_reply(id, "gateway is not open".into()));
            };
            let keys = pending
                .keys()
                .filter(|(pending_id, _)| pending_id == &id)
                .cloned()
                .collect::<Vec<_>>();
            for key in keys {
                if let Some(decision) = pending.remove(&key) {
                    let _ = decision.send(false);
                }
            }
            gateway.forward.stop().await;
            Some(json!({ "op": "closed", "id": id }))
        }
        Some("admit") => {
            let nonce = match command.get("nonce").and_then(Value::as_str) {
                Some(nonce) if !nonce.is_empty() => nonce,
                _ => return None,
            };
            let allowed = match command.get("allowed").and_then(Value::as_bool) {
                Some(allowed) => allowed,
                None => return None,
            };
            match pending.remove(&(id.clone(), nonce.to_owned())) {
                Some(decision) => {
                    let _ = decision.send(allowed);
                    None
                }
                None => None,
            }
        }
        _ => Some(error_reply(id, "unknown gateway operation".into())),
    }
}

fn error_reply(id: impl Into<String>, message: String) -> Value {
    json!({ "op": "error", "id": id.into(), "message": message })
}

async fn write_json_line<W: AsyncWrite + Unpin>(output: &mut W, value: &Value) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(value).map_err(io::Error::other)?;
    bytes.push(b'\n');
    output.write_all(&bytes).await?;
    output.flush().await
}
