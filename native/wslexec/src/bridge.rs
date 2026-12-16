//! Linux WSL hook and browser-MCP HTTP ingress, replacing the Node bridge.

mod mcp;

use std::io::{self, Write};
use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http_body_util::{BodyExt as _, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{AUTHORIZATION, CONNECTION, CONTENT_TYPE};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use poracode_hook_contract::{
    HookEventRejection, intent_to_state, validate_agent_event_for_protocol,
};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, oneshot};
use tokio::task::JoinSet;

const BRIDGE_VERSION: &str = "3.0.0";
const HOOK_PATH: &str = "/v1/agent-event";
const MCP_PATH: &str = "/mcp";
const MAX_HOOK_BODY_BYTES: usize = poracode_hook_contract::MAX_BODY_BYTES;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_HEADER_COUNT: usize = 64;
const MAX_CONNECTIONS: usize = 64;
const HEADER_DEADLINE: Duration = Duration::from_secs(10);
const HOOK_BODY_DEADLINE: Duration = Duration::from_secs(2);
const SHUTDOWN_GRACE: Duration = Duration::from_millis(250);

static STDOUT: Mutex<()> = Mutex::new(());

pub fn run() -> ExitCode {
    let Some(secret) = std::env::var("PORACODE_HOOK_SECRET")
        .ok()
        .filter(|secret| !secret.is_empty())
    else {
        emit(&json!({"type":"error","message":"PORACODE_HOOK_SECRET missing in bridge env"}));
        return ExitCode::from(2);
    };
    let protocol_version =
        protocol_version_from(&std::env::var("PORACODE_HOOK_PROTOCOL_VERSION").unwrap_or_default());
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            emit(&json!({"type":"error","message":error.to_string()}));
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(serve(secret, protocol_version)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            emit(&json!({"type":"error","message":error.to_string()}));
            ExitCode::FAILURE
        }
    }
}

async fn serve(secret: String, protocol_version: u32) -> io::Result<()> {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?;
    let address = listener.local_addr()?;
    emit(&json!({
        "type": "boot",
        "port": address.port(),
        "protocolVersion": protocol_version,
        "version": BRIDGE_VERSION,
    }));

    let (shutdown_tx, mut shutdown) = oneshot::channel();
    std::thread::Builder::new()
        .name("bridge-owner".into())
        .spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
            let _ = shutdown_tx.send(());
        })?;

    let secret: Arc<str> = Arc::from(secret);
    let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            accepted = listener.accept() => {
                let (stream, _) = accepted?;
                if let Ok(permit) = permits.clone().try_acquire_owned() {
                    let secret = secret.clone();
                    connections.spawn(async move {
                        let _permit = permit;
                        serve_connection(stream, secret, protocol_version).await;
                    });
                } else {
                    // The connection is dropped immediately under overload;
                    // it cannot create unbounded tasks or request buffers.
                    drop(stream);
                }
            }
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
        }
    }
    drop(listener);
    if tokio::time::timeout(SHUTDOWN_GRACE, async {
        while connections.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        connections.abort_all();
        while connections.join_next().await.is_some() {}
    }
    Ok(())
}

async fn serve_connection(stream: TcpStream, secret: Arc<str>, protocol_version: u32) {
    let service = service_fn(move |request| {
        let secret = secret.clone();
        async move {
            Ok::<_, std::convert::Infallible>(
                handle_request(request, &secret, protocol_version).await,
            )
        }
    });
    let mut builder = hyper::server::conn::http1::Builder::new();
    builder
        .half_close(true)
        .timer(hyper_util::rt::TokioTimer::new())
        .max_buf_size(MAX_HEADER_BYTES)
        .max_headers(MAX_HEADER_COUNT)
        .header_read_timeout(HEADER_DEADLINE);
    let _ = builder
        .serve_connection(TokioIo::new(stream), service)
        .await;
}

async fn handle_request(
    request: Request<Incoming>,
    secret: &str,
    protocol_version: u32,
) -> Response<Full<Bytes>> {
    let path = request.uri().path();
    if path == MCP_PATH || path == format!("{MCP_PATH}/") {
        if request.method() != Method::OPTIONS && !authorized(request.headers(), secret) {
            return error_response(StatusCode::UNAUTHORIZED, "EAUTH", "unauthorized");
        }
        return mcp::proxy(request).await;
    }
    if request.method() != Method::POST {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "EMETHOD",
            "method_not_allowed",
        );
    }
    if !authorized(request.headers(), secret) {
        return error_response(StatusCode::UNAUTHORIZED, "EAUTH", "unauthorized");
    }
    if path == HOOK_PATH {
        return handle_hook(request, protocol_version).await;
    }
    error_response(
        StatusCode::NOT_FOUND,
        "ENOENT",
        &format!("no handler for {path}"),
    )
}

async fn handle_hook(request: Request<Incoming>, protocol_version: u32) -> Response<Full<Bytes>> {
    let body = match tokio::time::timeout(
        HOOK_BODY_DEADLINE,
        read_body_limited(request.into_body(), MAX_HOOK_BODY_BYTES),
    )
    .await
    {
        Ok(Ok(body)) => body,
        Ok(Err(_)) | Err(_) => {
            return raw_json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({"error":"payload_too_large"}),
            );
        }
    };
    let validated = match validate_agent_event_for_protocol(&body, i64::from(protocol_version)) {
        Ok(validated) => validated,
        Err(rejection) => return hook_rejection_response(rejection, protocol_version),
    };
    // Preserve the original payload (including ignored extension keys) on the
    // event stream after the shared contract has validated it.
    let parsed = match serde_json::from_slice::<Value>(&body) {
        Ok(parsed) => parsed,
        Err(_) => {
            return raw_json_response(StatusCode::BAD_REQUEST, json!({"error":"invalid_json"}));
        }
    };
    let (status, body) = match validated.disposition {
        poracode_hook_contract::AgentEventDisposition::AcceptedDowngraded {
            supported_protocol,
        } => (
            StatusCode::OK,
            json!({"ok":true,"downgraded":true,"supportedProtocol":supported_protocol}),
        ),
        poracode_hook_contract::AgentEventDisposition::Accepted => {
            (StatusCode::ACCEPTED, json!({"ok":true}))
        }
    };
    let change = intent_to_state(validated.envelope.intent);
    emit(&json!({"type":"event","payload":parsed,"change":change}));
    raw_json_response(status, body)
}

async fn read_body_limited(mut body: Incoming, limit: usize) -> Result<Vec<u8>, ()> {
    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| ())?;
        let Some(data) = frame.data_ref() else {
            continue;
        };
        if bytes.len().saturating_add(data.len()) > limit {
            return Err(());
        }
        bytes.extend_from_slice(data);
    }
    Ok(bytes)
}

fn authorized(headers: &hyper::HeaderMap, secret: &str) -> bool {
    let mut values = headers.get_all(AUTHORIZATION).iter();
    let Some(value) = values.next() else {
        return false;
    };
    values.next().is_none()
        && value
            .to_str()
            .is_ok_and(|value| value == format!("Bearer {secret}"))
}

fn hook_rejection_response(
    rejection: HookEventRejection,
    supported_protocol: u32,
) -> Response<Full<Bytes>> {
    let status = StatusCode::from_u16(rejection.http_status()).unwrap_or(StatusCode::BAD_REQUEST);
    let mut body = json!({"error":rejection.error_code()});
    match rejection {
        HookEventRejection::UpgradeRequired { min_protocol, .. } => {
            body["supportedProtocol"] = json!(supported_protocol);
            body["minProtocol"] = json!(min_protocol);
        }
        HookEventRejection::PayloadTooLarge { .. }
        | HookEventRejection::InvalidJson { .. }
        | HookEventRejection::InvalidEnvelope { .. } => {}
    }
    raw_json_response(status, body)
}

fn protocol_version_from(value: &str) -> u32 {
    value
        .parse::<f64>()
        .ok()
        .filter(|n| *n >= 1.0 && *n <= f64::from(u32::MAX) && n.fract() == 0.0)
        .map_or(1, |n| n as u32)
}

fn error_response(status: StatusCode, code: &str, message: &str) -> Response<Full<Bytes>> {
    raw_json_response(status, json!({"ok":false,"code":code,"message":message}))
}

fn raw_json_response(status: StatusCode, value: Value) -> Response<Full<Bytes>> {
    let body = serde_json::to_vec(&value).unwrap_or_default();
    let mut response = Response::new(Full::new(Bytes::from(body)));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        hyper::header::HeaderValue::from_static("application/json"),
    );
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        response
            .headers_mut()
            .insert(CONNECTION, hyper::header::HeaderValue::from_static("close"));
    }
    response
}

fn emit(value: &Value) {
    let Ok(_guard) = STDOUT.lock() else {
        return;
    };
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    if serde_json::to_writer(&mut stdout, value).is_ok() {
        let _ = stdout.write_all(b"\n");
        let _ = stdout.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    fn valid_event() -> Value {
        json!({
            "protocolVersion": 1,
            "agentKind": "codex",
            "pluginVersion": "1.2.3",
            "ts": 0,
            "intent": "session.started",
            "threadId": "thread-1",
        })
    }

    #[test]
    fn validates_hook_envelopes_with_the_shared_contract() {
        let event = valid_event().to_string();
        assert!(validate_agent_event_for_protocol(event.as_bytes(), 1).is_ok());
        let mut event = valid_event();
        event["intent"] = json!("unknown");
        assert!(validate_agent_event_for_protocol(event.to_string().as_bytes(), 1).is_err());
        let mut event = valid_event();
        event["protocolVersion"] = json!(0);
        assert!(matches!(
            validate_agent_event_for_protocol(event.to_string().as_bytes(), 1),
            Err(HookEventRejection::UpgradeRequired { .. })
        ));
    }

    #[test]
    fn authorization_is_exact_and_rejects_duplicate_headers() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer token"));
        assert!(authorized(&headers, "token"));
        assert!(!authorized(&headers, "other"));
        headers.append(AUTHORIZATION, HeaderValue::from_static("Bearer token"));
        assert!(!authorized(&headers, "token"));
    }

    #[test]
    fn protocol_numbering_handles_invalid_and_zero_values_like_bridge() {
        assert_eq!(protocol_version_from("3.0"), 3);
        assert_eq!(protocol_version_from("0"), 1);
        assert_eq!(protocol_version_from("bad"), 1);
    }
}
