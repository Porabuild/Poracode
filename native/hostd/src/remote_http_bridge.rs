//! Off-main remote HTTP bridge (`poracode-hostd --remote-http-bridge-v1`).
//!
//! Speaks newline-delimited JSON frames (v3) over stdin/stdout with the
//! Electron main process, owning outbound HTTP/HTTPS connections, leaf
//! certificate fingerprint pinning, redirect handling, decompression,
//! replayable upload retention budgets, and credit-gated response streaming.

use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::io::{self, BufRead, BufWriter, Write};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use brotli::DecompressorWriter;
use flate2::write::{GzDecoder, ZlibDecoder};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Empty, Full};
use hyper::body::{Body as _, Bytes, Incoming};
use hyper::client::conn::http1;
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Request as HyperRequest, Uri};
use hyper_util::rt::TokioIo;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as TlsError, RootCertStore, SignatureScheme,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::net::{TcpStream, lookup_host};
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::{JoinHandle, JoinSet};
use tokio_rustls::TlsConnector;
use url::{Host, Url};
use webpki::EndEntityCert;

pub const PROTOCOL_VERSION: u32 = 3;
pub const MAX_ACTIVE_REQUESTS: usize = 192;
pub const MAX_ACTIVE_REQUESTS_PER_WINDOW: usize = 96;
pub const MAX_REQUEST_BODY_BYTES: u64 = 64 * 1024 * 1024;
pub const UPLOAD_RETENTION_BUDGET_BYTES: u64 = 96 * 1024 * 1024;
pub const UPLOAD_CREDIT_BYTES: u64 = 4 * 1024 * 1024;
pub const UPLOAD_CHUNK_BYTES: usize = 1024 * 1024;
pub const MAX_RESPONSE_BODY_BYTES: u64 = 64 * 1024 * 1024;
pub const RESPONSE_CREDIT_BYTES: u64 = 4 * 1024 * 1024;
pub const REQUEST_TIMEOUT_MS: u64 = 600_000;
pub const MAX_URL_LENGTH: usize = 4096;
pub const MAX_HEADER_COUNT: usize = 64;
pub const MAX_HEADER_NAME_LENGTH: usize = 256;
pub const MAX_HEADER_VALUE_LENGTH: usize = 8192;
pub const MAX_HEADER_TOTAL_BYTES: usize = 32 * 1024;
pub const MAX_RESPONSE_HEADER_COUNT: usize = 4096;
pub const MAX_RESPONSE_HEADER_NAME_LENGTH: usize = 1024;
pub const MAX_RESPONSE_HEADER_VALUE_LENGTH: usize = 16 * 1024;
pub const MAX_RESPONSE_HEADER_TOTAL_BYTES: usize = 64 * 1024;
pub const MAX_RESPONSE_STATUS_TEXT_LENGTH: usize = 1024;
pub const MAX_ERROR_MESSAGE_LENGTH: usize = 512;
pub const FREE_SOCKET_IDLE_MS: u64 = 55_000;

const MAX_REDIRECTS: usize = 20;
const POOL_MAX_HOSTS: usize = 32;
const POOL_MAX_IDLE_PER_HOST: usize = 16;
const MAX_STDIN_LINE_BYTES: usize = 2 * 1024 * 1024;
const STREAM_CHUNK_EMIT_CAP: usize = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

type HyperBody = UnsyncBoxBody<Bytes, Infallible>;

#[derive(Clone, Debug)]
pub struct BridgeConfig {
    pub timeout_ms: u64,
    pub max_response_body_bytes: u64,
    pub max_request_body_bytes: u64,
    pub upload_retention_budget_bytes: u64,
    pub max_active_requests: usize,
    pub max_active_requests_per_window: usize,
}

impl Default for BridgeConfig {
    fn default() -> Self {
        let timeout_ms = std::env::var("PORACODE_REMOTE_HTTP_BRIDGE_TIMEOUT_MS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|ms| *ms > 0)
            .unwrap_or(REQUEST_TIMEOUT_MS);
        Self {
            timeout_ms,
            max_response_body_bytes: MAX_RESPONSE_BODY_BYTES,
            max_request_body_bytes: MAX_REQUEST_BODY_BYTES,
            upload_retention_budget_bytes: UPLOAD_RETENTION_BUDGET_BYTES,
            max_active_requests: MAX_ACTIVE_REQUESTS,
            max_active_requests_per_window: MAX_ACTIVE_REQUESTS_PER_WINDOW,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStats {
    pub active_requests: usize,
    pub opened_requests: u64,
    pub completed_requests: u64,
    pub failed_requests: u64,
    pub cancelled_requests: u64,
    pub timed_out_requests: u64,
    pub rejected_requests: u64,
    pub protocol_violations: u64,
    pub uploaded_bytes: u64,
    pub downloaded_bytes: u64,
    pub retained_upload_bytes: u64,
    pub peak_retained_upload_bytes: u64,
    pub reserved_upload_bytes: u64,
    pub upload_accounted_bytes: u64,
    pub peak_upload_accounted_bytes: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum OutboundFrame {
    Ready {
        v: u32,
    },
    UploadGrant {
        v: u32,
        #[serde(rename = "requestId")]
        request_id: String,
        generation: u64,
        bytes: u64,
    },
    Head {
        v: u32,
        #[serde(rename = "requestId")]
        request_id: String,
        generation: u64,
        status: u16,
        #[serde(rename = "statusText")]
        status_text: String,
        headers: Vec<(String, String)>,
    },
    Chunk {
        v: u32,
        #[serde(rename = "requestId")]
        request_id: String,
        generation: u64,
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    End {
        v: u32,
        #[serde(rename = "requestId")]
        request_id: String,
        generation: u64,
    },
    Error {
        v: u32,
        #[serde(rename = "requestId")]
        request_id: String,
        generation: u64,
        code: String,
        message: String,
    },
    Settled {
        v: u32,
        generation: u64,
        #[serde(rename = "requestId")]
        request_id: String,
        outcome: Outcome,
        #[serde(rename = "receivedBytes")]
        received_bytes: u64,
        #[serde(rename = "sentBytes")]
        sent_bytes: u64,
    },
    StatsReply {
        v: u32,
        generation: u64,
        #[serde(rename = "queryId")]
        query_id: u64,
        stats: BridgeStats,
    },
}

#[derive(Clone, Debug)]
struct OpenDescriptor {
    generation: u64,
    sender_id: u64,
    request_id: String,
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    has_body: bool,
    body_bytes: u64,
    cert_fingerprint: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenRaw {
    v: Value,
    kind: String,
    generation: Value,
    sender_id: Value,
    request_id: Value,
    url: Value,
    method: Value,
    headers: HashMap<String, Value>,
    has_body: bool,
    body_bytes: Value,
    #[serde(default)]
    cert_fingerprint: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadChunkRaw {
    v: Value,
    request_id: Value,
    data_base64: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadEndRaw {
    v: Value,
    request_id: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreditRaw {
    v: Value,
    request_id: Value,
    bytes: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelRaw {
    v: Value,
    #[serde(default)]
    generation: Option<Value>,
    request_id: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AbortWindowRaw {
    v: Value,
    generation: Value,
    sender_id: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AbortAllRaw {
    v: Value,
    generation: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatsQueryRaw {
    v: Value,
    generation: Value,
    query_id: Value,
}

#[derive(Debug)]
enum InboundFrame {
    Open(OpenDescriptor),
    UploadChunk {
        request_id: String,
        data: Vec<u8>,
    },
    UploadEnd {
        request_id: String,
    },
    Credit {
        request_id: String,
        bytes: u64,
    },
    Cancel {
        generation: Option<u64>,
        request_id: String,
    },
    AbortWindow {
        sender_id: u64,
    },
    AbortAll,
    StatsQuery {
        generation: u64,
        query_id: u64,
    },
}

fn as_safe_u64(value: &Value) -> Option<u64> {
    if value.is_f64() {
        return None;
    }
    value.as_u64()
}

fn as_generation(value: &Value) -> Option<u64> {
    as_safe_u64(value).filter(|generation| *generation >= 1)
}

fn is_valid_request_id(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    let bytes = value.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
            continue;
        }
        if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    let version = bytes[14];
    if !(b'1'..=b'8').contains(&version) {
        return false;
    }
    matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

fn is_valid_fingerprint(fp: &str) -> bool {
    fp.len() == 64
        && fp
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_inbound_line(line: &[u8]) -> Option<InboundFrame> {
    let raw: Value = serde_json::from_slice(line).ok()?;
    let obj = raw.as_object()?;
    let v = as_safe_u64(obj.get("v")?)?;
    if v != u64::from(PROTOCOL_VERSION) {
        return None;
    }
    let kind = obj.get("kind")?.as_str()?;
    match kind {
        "open" => {
            let open: OpenRaw = serde_json::from_value(raw).ok()?;
            if open.kind != "open" || as_safe_u64(&open.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let generation = as_generation(&open.generation)?;
            let sender_id = as_safe_u64(&open.sender_id)?;
            let request_id = open.request_id.as_str()?.to_owned();
            if !is_valid_request_id(&request_id) {
                return None;
            }
            let url = open.url.as_str()?.to_owned();
            if url.encode_utf16().count() > MAX_URL_LENGTH {
                return None;
            }
            let method = open.method.as_str()?.to_owned();
            if !matches!(method.as_str(), "GET" | "POST" | "HEAD" | "DELETE") {
                return None;
            }
            if open.headers.len() > MAX_HEADER_COUNT {
                return None;
            }
            let mut total_header_len = 0usize;
            let mut headers = Vec::with_capacity(open.headers.len());
            for (name, val_json) in open.headers {
                let value = val_json.as_str()?.to_owned();
                let name_len = name.encode_utf16().count();
                let value_len = value.encode_utf16().count();
                if name_len > MAX_HEADER_NAME_LENGTH || value_len > MAX_HEADER_VALUE_LENGTH {
                    return None;
                }
                total_header_len = total_header_len
                    .checked_add(name_len)?
                    .checked_add(value_len)?;
                if total_header_len > MAX_HEADER_TOTAL_BYTES {
                    return None;
                }
                headers.push((name, value));
            }
            let body_bytes = as_safe_u64(&open.body_bytes)?;
            if body_bytes > MAX_REQUEST_BODY_BYTES || (!open.has_body && body_bytes != 0) {
                return None;
            }
            if let Some(fp) = open.cert_fingerprint.as_deref()
                && !is_valid_fingerprint(fp)
            {
                return None;
            }
            Some(InboundFrame::Open(OpenDescriptor {
                generation,
                sender_id,
                request_id,
                url,
                method,
                headers,
                has_body: open.has_body,
                body_bytes,
                cert_fingerprint: open.cert_fingerprint,
            }))
        }
        "upload-chunk" => {
            let chunk: UploadChunkRaw = serde_json::from_value(raw).ok()?;
            if as_safe_u64(&chunk.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let request_id = chunk.request_id.as_str()?.to_owned();
            if !is_valid_request_id(&request_id) {
                return None;
            }
            let data_base64 = chunk.data_base64.as_str()?;
            let data = base64::engine::general_purpose::STANDARD
                .decode(data_base64)
                .ok()?;
            if data.len() > UPLOAD_CHUNK_BYTES {
                return None;
            }
            Some(InboundFrame::UploadChunk { request_id, data })
        }
        "upload-end" => {
            let end: UploadEndRaw = serde_json::from_value(raw).ok()?;
            if as_safe_u64(&end.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let request_id = end.request_id.as_str()?.to_owned();
            if !is_valid_request_id(&request_id) {
                return None;
            }
            Some(InboundFrame::UploadEnd { request_id })
        }
        "credit" => {
            let credit: CreditRaw = serde_json::from_value(raw).ok()?;
            if as_safe_u64(&credit.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let request_id = credit.request_id.as_str()?.to_owned();
            if !is_valid_request_id(&request_id) {
                return None;
            }
            let bytes = as_safe_u64(&credit.bytes)?;
            if bytes == 0 || bytes > RESPONSE_CREDIT_BYTES {
                return None;
            }
            Some(InboundFrame::Credit { request_id, bytes })
        }
        "cancel" => {
            let cancel: CancelRaw = serde_json::from_value(raw).ok()?;
            if as_safe_u64(&cancel.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let generation = match cancel.generation {
                None | Some(Value::Null) => None,
                Some(ref val) => Some(as_generation(val)?),
            };
            let request_id = cancel.request_id.as_str()?.to_owned();
            if !is_valid_request_id(&request_id) {
                return None;
            }
            Some(InboundFrame::Cancel {
                generation,
                request_id,
            })
        }
        "abort-window" => {
            let abort: AbortWindowRaw = serde_json::from_value(raw).ok()?;
            if as_safe_u64(&abort.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let _generation = as_generation(&abort.generation)?;
            let sender_id = as_safe_u64(&abort.sender_id)?;
            Some(InboundFrame::AbortWindow { sender_id })
        }
        "abort-all" => {
            let abort: AbortAllRaw = serde_json::from_value(raw).ok()?;
            if as_safe_u64(&abort.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let _generation = as_generation(&abort.generation)?;
            Some(InboundFrame::AbortAll)
        }
        "stats-query" => {
            let query: StatsQueryRaw = serde_json::from_value(raw).ok()?;
            if as_safe_u64(&query.v) != Some(u64::from(PROTOCOL_VERSION)) {
                return None;
            }
            let generation = as_generation(&query.generation)?;
            let query_id = as_safe_u64(&query.query_id)?;
            Some(InboundFrame::StatsQuery {
                generation,
                query_id,
            })
        }
        _ => None,
    }
}

fn bounded_message(message: &str) -> String {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return "Remote request failed.".to_owned();
    }
    let mut utf16_len = 0usize;
    let mut end_byte = 0usize;
    for (idx, ch) in trimmed.char_indices() {
        let units = ch.len_utf16();
        if utf16_len + units > MAX_ERROR_MESSAGE_LENGTH {
            break;
        }
        utf16_len += units;
        end_byte = idx + ch.len_utf8();
    }
    trimmed[..end_byte].to_owned()
}

#[derive(Clone)]
struct CancelToken {
    tx: Arc<watch::Sender<bool>>,
}

impl CancelToken {
    fn new() -> Self {
        let (tx, _) = watch::channel(false);
        Self { tx: Arc::new(tx) }
    }

    fn cancel(&self) {
        let _ = self.tx.send(true);
    }

    fn is_cancelled(&self) -> bool {
        *self.tx.borrow()
    }

    async fn cancelled(&self) {
        let mut rx = self.tx.subscribe();
        if *rx.borrow_and_update() {
            return;
        }
        while rx.changed().await.is_ok() {
            if *rx.borrow() {
                return;
            }
        }
    }
}

struct CreditState {
    bytes: Mutex<u64>,
    notify: Notify,
}

impl CreditState {
    fn new() -> Self {
        Self {
            bytes: Mutex::new(0),
            notify: Notify::new(),
        }
    }

    fn add(&self, grant: u64) {
        if let Ok(mut guard) = self.bytes.lock() {
            *guard = guard.saturating_add(grant).min(RESPONSE_CREDIT_BYTES);
        }
        self.notify.notify_one();
    }

    async fn take(&self, max_want: usize, cancel: &CancelToken) -> Option<usize> {
        loop {
            if cancel.is_cancelled() {
                return None;
            }
            if let Ok(mut guard) = self.bytes.lock()
                && *guard > 0
            {
                let allowed = (*guard).min(max_want as u64) as usize;
                *guard -= allowed as u64;
                return Some(allowed);
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return None,
                _ = self.notify.notified() => {}
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RequestPhase {
    Collecting,
    Dispatching,
    Streaming,
}

struct ActiveRequest {
    descriptor: OpenDescriptor,
    phase: Arc<Mutex<RequestPhase>>,
    body: Option<Vec<u8>>,
    upload_bytes: u64,
    reserved_bytes: u64,
    accounted_bytes: u64,
    credit: Arc<CreditState>,
    cancel: CancelToken,
    received_bytes: Arc<AtomicU64>,
    sent_bytes: Arc<AtomicU64>,
}

enum TaskEvent {
    TimedOut {
        request_id: String,
        generation: u64,
    },
    Finished {
        request_id: String,
        generation: u64,
        result: Result<(), RequestError>,
    },
}

#[derive(Debug)]
struct RequestError {
    code: &'static str,
    message: String,
}

impl RequestError {
    fn network(message: impl Into<String>) -> Self {
        Self {
            code: "network",
            message: message.into(),
        }
    }

    fn too_large(message: impl Into<String>) -> Self {
        Self {
            code: "too-large",
            message: message.into(),
        }
    }

    fn cert_mismatch() -> Self {
        Self {
            code: "certificate_fingerprint_mismatch",
            message: "certificate_fingerprint_mismatch".to_owned(),
        }
    }
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct PoolKey {
    origin: String,
    cert_fingerprint: Option<String>,
}

struct PooledConnection {
    sender: http1::SendRequest<HyperBody>,
    driver: Option<JoinHandle<()>>,
    last_used: Instant,
}

impl PooledConnection {
    fn is_alive(&self) -> bool {
        !self.driver.as_ref().is_none_or(JoinHandle::is_finished)
            && !self.sender.is_closed()
            && self.last_used.elapsed() < Duration::from_millis(FREE_SOCKET_IDLE_MS)
    }
}

impl Drop for PooledConnection {
    fn drop(&mut self) {
        if let Some(driver) = self.driver.take() {
            driver.abort();
        }
    }
}

struct PoolInner {
    buckets: HashMap<PoolKey, Vec<PooledConnection>>,
    lru: VecDeque<PoolKey>,
}

struct HttpPool {
    inner: tokio::sync::Mutex<PoolInner>,
    crypto_provider: Arc<rustls::crypto::CryptoProvider>,
    unpinned_tls: OnceLock<Result<Arc<ClientConfig>, String>>,
}

impl HttpPool {
    fn new() -> Self {
        Self {
            inner: tokio::sync::Mutex::new(PoolInner {
                buckets: HashMap::new(),
                lru: VecDeque::new(),
            }),
            crypto_provider: Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
            unpinned_tls: OnceLock::new(),
        }
    }

    fn unpinned_tls_config(&self) -> Result<Arc<ClientConfig>, RequestError> {
        self.unpinned_tls
            .get_or_init(|| build_unpinned_tls_config(Arc::clone(&self.crypto_provider)))
            .clone()
            .map_err(RequestError::network)
    }

    async fn take_idle(&self, key: &PoolKey) -> Option<PooledConnection> {
        let mut inner = self.inner.lock().await;
        let bucket = inner.buckets.get_mut(key)?;
        while let Some(conn) = bucket.pop() {
            if conn.is_alive() {
                if bucket.is_empty() {
                    inner.buckets.remove(key);
                    inner.lru.retain(|existing| existing != key);
                }
                return Some(conn);
            }
        }
        inner.buckets.remove(key);
        inner.lru.retain(|existing| existing != key);
        None
    }

    async fn store_idle(&self, key: PoolKey, mut conn: PooledConnection) {
        if !conn.is_alive() {
            return;
        }
        if !matches!(
            tokio::time::timeout(Duration::from_millis(50), conn.sender.ready()).await,
            Ok(Ok(()))
        ) {
            return;
        }
        if !conn.is_alive() {
            return;
        }
        conn.last_used = Instant::now();
        let mut inner = self.inner.lock().await;
        for bucket in inner.buckets.values_mut() {
            bucket.retain(PooledConnection::is_alive);
        }
        inner.buckets.retain(|_, bucket| !bucket.is_empty());
        let inner = &mut *inner;
        let buckets = &inner.buckets;
        inner.lru.retain(|existing| buckets.contains_key(existing));

        if !inner.buckets.contains_key(&key) {
            while inner.buckets.len() >= POOL_MAX_HOSTS {
                if let Some(oldest) = inner.lru.pop_front() {
                    inner.buckets.remove(&oldest);
                } else {
                    break;
                }
            }
            inner.lru.push_back(key.clone());
        } else {
            inner.lru.retain(|existing| existing != &key);
            inner.lru.push_back(key.clone());
        }
        let bucket = inner.buckets.entry(key).or_default();
        if bucket.len() < POOL_MAX_IDLE_PER_HOST {
            bucket.push(conn);
        }
    }

    async fn evict_key(&self, key: &PoolKey) {
        let mut inner = self.inner.lock().await;
        inner.buckets.remove(key);
        inner.lru.retain(|existing| existing != key);
    }

    async fn clear_all(&self) {
        let mut inner = self.inner.lock().await;
        inner.buckets.clear();
        inner.lru.clear();
    }

    async fn connect(&self, url: &Url, key: &PoolKey) -> Result<PooledConnection, RequestError> {
        let port = url
            .port_or_known_default()
            .filter(|p| *p > 0)
            .ok_or_else(|| RequestError::network("URL is missing a valid port."))?;
        let tcp = match url.host() {
            Some(Host::Domain(domain)) => {
                tokio::time::timeout(CONNECT_TIMEOUT, connect_domain_parallel(domain, port))
                    .await
                    .map_err(|_| RequestError::network("Connection timed out."))??
            }
            Some(Host::Ipv4(ip)) => tokio::time::timeout(
                CONNECT_TIMEOUT,
                TcpStream::connect(SocketAddr::from((ip, port))),
            )
            .await
            .map_err(|_| RequestError::network("Connection timed out."))?
            .map_err(|err| RequestError::network(err.to_string()))?,
            Some(Host::Ipv6(ip)) => tokio::time::timeout(
                CONNECT_TIMEOUT,
                TcpStream::connect(SocketAddr::from((ip, port))),
            )
            .await
            .map_err(|_| RequestError::network("Connection timed out."))?
            .map_err(|err| RequestError::network(err.to_string()))?,
            None => return Err(RequestError::network("URL is missing a host.")),
        };
        let _ = tcp.set_nodelay(true);

        if url.scheme() == "https" {
            let server_name = match url.host() {
                Some(Host::Domain(domain)) => ServerName::try_from(domain.to_owned())
                    .map_err(|_| RequestError::network("Invalid TLS server name."))?,
                Some(Host::Ipv4(ip)) => ServerName::IpAddress(ip.into()),
                Some(Host::Ipv6(ip)) => ServerName::IpAddress(ip.into()),
                None => return Err(RequestError::network("URL is missing a host.")),
            };
            let mismatch_flag = Arc::new(AtomicBool::new(false));
            let tls_config = if let Some(fp) = key.cert_fingerprint.as_deref() {
                let verifier = Arc::new(PinnedLeafVerifier {
                    expected_fingerprint: fp.to_owned(),
                    mismatch: Arc::clone(&mismatch_flag),
                    provider: Arc::clone(&self.crypto_provider),
                });
                let config = ClientConfig::builder_with_provider(Arc::clone(&self.crypto_provider))
                    .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
                    .map_err(|_| RequestError::network("Unable to configure TLS versions."))?
                    .dangerous()
                    .with_custom_certificate_verifier(verifier)
                    .with_no_client_auth();
                Arc::new(config)
            } else {
                self.unpinned_tls_config()?
            };
            let tls = tokio::time::timeout(
                CONNECT_TIMEOUT,
                TlsConnector::from(tls_config).connect(server_name, tcp),
            )
            .await
            .map_err(|_| RequestError::network("TLS handshake timed out."))?
            .map_err(|err| {
                if mismatch_flag.load(Ordering::SeqCst)
                    || err.to_string().contains("certificate_fingerprint_mismatch")
                {
                    RequestError::cert_mismatch()
                } else {
                    RequestError::network(err.to_string())
                }
            })?;
            let (sender, conn) = http1::Builder::new()
                .max_headers(MAX_RESPONSE_HEADER_COUNT + 1)
                .handshake::<_, HyperBody>(TokioIo::new(tls))
                .await
                .map_err(|err| RequestError::network(err.to_string()))?;
            let driver = tokio::spawn(async move {
                let _ = conn.await;
            });
            Ok(PooledConnection {
                sender,
                driver: Some(driver),
                last_used: Instant::now(),
            })
        } else if url.scheme() == "http" {
            let (sender, conn) = http1::Builder::new()
                .max_headers(MAX_RESPONSE_HEADER_COUNT + 1)
                .handshake::<_, HyperBody>(TokioIo::new(tcp))
                .await
                .map_err(|err| RequestError::network(err.to_string()))?;
            let driver = tokio::spawn(async move {
                let _ = conn.await;
            });
            Ok(PooledConnection {
                sender,
                driver: Some(driver),
                last_used: Instant::now(),
            })
        } else {
            Err(RequestError::network(format!(
                "Unsupported URL scheme: {}",
                url.scheme()
            )))
        }
    }
}

async fn connect_domain_parallel(domain: &str, port: u16) -> Result<TcpStream, RequestError> {
    let addrs: Vec<SocketAddr> = lookup_host((domain, port))
        .await
        .map_err(|err| RequestError::network(err.to_string()))?
        .take(8)
        .collect();
    if addrs.is_empty() {
        return Err(RequestError::network(format!(
            "Failed to resolve host {domain}:{port}."
        )));
    }
    let mut set = JoinSet::new();
    for addr in addrs {
        set.spawn(TcpStream::connect(addr));
    }
    let mut last_err: Option<std::io::Error> = None;
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(Ok(stream)) => {
                set.abort_all();
                return Ok(stream);
            }
            Ok(Err(err)) => last_err = Some(err),
            Err(_) => {}
        }
    }
    Err(RequestError::network(
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| format!("Connection to {domain}:{port} failed.")),
    ))
}

pub(crate) fn build_unpinned_tls_config(
    provider: Arc<rustls::crypto::CryptoProvider>,
) -> Result<Arc<ClientConfig>, String> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    for cert in rustls_native_certs::load_native_certs().certs {
        let _ = roots.add(cert);
    }
    if let Ok(extra_path) = std::env::var("NODE_EXTRA_CA_CERTS")
        && !extra_path.trim().is_empty()
        && let Ok(pem) = std::fs::read(extra_path.trim())
    {
        for cert in CertificateDer::pem_slice_iter(&pem).flatten() {
            let _ = roots.add(cert);
        }
    }
    let config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|_| "Unable to configure TLS protocol versions.".to_owned())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

#[derive(Debug)]
struct PinnedLeafVerifier {
    expected_fingerprint: String,
    mismatch: Arc<AtomicBool>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for PinnedLeafVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        EndEntityCert::try_from(end_entity)
            .map_err(|_| TlsError::InvalidCertificate(rustls::CertificateError::BadEncoding))?;
        let digest = sha256_hex(end_entity.as_ref());
        if digest != self.expected_fingerprint {
            self.mismatch.store(true, Ordering::SeqCst);
            return Err(TlsError::General(
                "certificate_fingerprint_mismatch".to_owned(),
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub struct RemoteHttpBridgeEngine {
    config: BridgeConfig,
    pool: Arc<HttpPool>,
    out_tx: mpsc::UnboundedSender<OutboundFrame>,
    task_tx: mpsc::UnboundedSender<TaskEvent>,
    task_rx: mpsc::UnboundedReceiver<TaskEvent>,
    requests: HashMap<String, ActiveRequest>,
    sender_counts: HashMap<u64, usize>,
    opened_requests: u64,
    completed_requests: u64,
    failed_requests: u64,
    cancelled_requests: u64,
    timed_out_requests: u64,
    rejected_requests: u64,
    protocol_violations: u64,
    uploaded_bytes: u64,
    downloaded_bytes: u64,
    reserved_upload_bytes: u64,
    retained_upload_bytes: u64,
    upload_accounted_bytes: u64,
    peak_retained_upload_bytes: u64,
    peak_upload_accounted_bytes: u64,
    debug_log: bool,
}

impl RemoteHttpBridgeEngine {
    pub fn new(config: BridgeConfig, out_tx: mpsc::UnboundedSender<OutboundFrame>) -> Self {
        let (task_tx, task_rx) = mpsc::unbounded_channel();
        let debug_log =
            std::env::var("PORACODE_REMOTE_HTTP_BRIDGE_DEBUG").is_ok_and(|value| value == "1");
        Self {
            config,
            pool: Arc::new(HttpPool::new()),
            out_tx,
            task_tx,
            task_rx,
            requests: HashMap::new(),
            sender_counts: HashMap::new(),
            opened_requests: 0,
            completed_requests: 0,
            failed_requests: 0,
            cancelled_requests: 0,
            timed_out_requests: 0,
            rejected_requests: 0,
            protocol_violations: 0,
            uploaded_bytes: 0,
            downloaded_bytes: 0,
            reserved_upload_bytes: 0,
            retained_upload_bytes: 0,
            upload_accounted_bytes: 0,
            peak_retained_upload_bytes: 0,
            peak_upload_accounted_bytes: 0,
            debug_log,
        }
    }

    pub fn stats(&self) -> BridgeStats {
        BridgeStats {
            active_requests: self.requests.len(),
            opened_requests: self.opened_requests,
            completed_requests: self.completed_requests,
            failed_requests: self.failed_requests,
            cancelled_requests: self.cancelled_requests,
            timed_out_requests: self.timed_out_requests,
            rejected_requests: self.rejected_requests,
            protocol_violations: self.protocol_violations,
            uploaded_bytes: self.uploaded_bytes,
            downloaded_bytes: self.downloaded_bytes,
            retained_upload_bytes: self.retained_upload_bytes,
            peak_retained_upload_bytes: self.peak_retained_upload_bytes,
            reserved_upload_bytes: self.reserved_upload_bytes,
            upload_accounted_bytes: self.upload_accounted_bytes,
            peak_upload_accounted_bytes: self.peak_upload_accounted_bytes,
        }
    }

    pub async fn step_task_event(&mut self) -> Option<()> {
        let event = self.task_rx.recv().await?;
        self.handle_task_event(event).await;
        Some(())
    }

    pub fn handle_raw_line(&mut self, line: &[u8]) {
        match parse_inbound_line(line) {
            Some(frame) => self.handle_frame(frame),
            None => {
                self.protocol_violations += 1;
            }
        }
    }

    pub fn drain_task_events_nonblocking(&mut self) {
        while let Ok(event) = self.task_rx.try_recv() {
            match event {
                TaskEvent::TimedOut {
                    request_id,
                    generation,
                } => {
                    if let Some(req) = self.requests.get(&request_id)
                        && req.descriptor.generation == generation
                    {
                        let msg = format!(
                            "Remote request timed out after {}ms.",
                            self.config.timeout_ms
                        );
                        self.abort_request(&request_id, "timeout", &msg, true);
                    }
                }
                TaskEvent::Finished {
                    request_id,
                    generation,
                    result,
                } => {
                    if let Some(req) = self.requests.get(&request_id)
                        && req.descriptor.generation == generation
                    {
                        match result {
                            Ok(()) => self.complete_request(&request_id),
                            Err(err) => {
                                self.abort_request(&request_id, err.code, &err.message, true)
                            }
                        }
                    }
                }
            }
        }
    }

    async fn handle_task_event(&mut self, event: TaskEvent) {
        match event {
            TaskEvent::TimedOut {
                request_id,
                generation,
            } => {
                if let Some(req) = self.requests.get(&request_id)
                    && req.descriptor.generation == generation
                {
                    let msg = format!(
                        "Remote request timed out after {}ms.",
                        self.config.timeout_ms
                    );
                    self.abort_request(&request_id, "timeout", &msg, true);
                }
            }
            TaskEvent::Finished {
                request_id,
                generation,
                result,
            } => {
                if let Some(req) = self.requests.get(&request_id)
                    && req.descriptor.generation == generation
                {
                    match result {
                        Ok(()) => self.complete_request(&request_id),
                        Err(err) => self.abort_request(&request_id, err.code, &err.message, true),
                    }
                }
            }
        }
    }

    fn handle_frame(&mut self, frame: InboundFrame) {
        match frame {
            InboundFrame::Open(desc) => self.handle_open(desc),
            InboundFrame::UploadChunk { request_id, data } => {
                self.handle_upload_chunk(&request_id, &data)
            }
            InboundFrame::UploadEnd { request_id } => self.handle_upload_end(&request_id),
            InboundFrame::Credit { request_id, bytes } => self.handle_credit(&request_id, bytes),
            InboundFrame::Cancel {
                generation,
                request_id,
            } => self.handle_cancel(&request_id, generation),
            InboundFrame::AbortWindow { sender_id } => {
                let ids: Vec<String> = self
                    .requests
                    .iter()
                    .filter(|(_, req)| req.descriptor.sender_id == sender_id)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in ids {
                    self.abort_request(&id, "cancelled", "Remote request cancelled.", true);
                }
            }
            InboundFrame::AbortAll => {
                self.abort_all();
            }
            InboundFrame::StatsQuery {
                generation,
                query_id,
            } => {
                let _ = self.out_tx.send(OutboundFrame::StatsReply {
                    v: PROTOCOL_VERSION,
                    generation,
                    query_id,
                    stats: self.stats(),
                });
            }
        }
    }

    pub fn abort_all(&mut self) {
        let ids: Vec<String> = self.requests.keys().cloned().collect();
        for id in ids {
            self.abort_request(&id, "cancelled", "Remote request cancelled.", true);
        }
        let pool = Arc::clone(&self.pool);
        tokio::spawn(async move {
            pool.clear_all().await;
        });
    }

    fn handle_open(&mut self, desc: OpenDescriptor) {
        if self.requests.contains_key(&desc.request_id) {
            self.reject_open(
                &desc,
                "protocol",
                "A remote request with this id is already active.",
                false,
            );
            return;
        }
        if self.requests.len() >= self.config.max_active_requests {
            self.reject_open(
                &desc,
                "overloaded",
                "Too many active remote requests.",
                true,
            );
            return;
        }
        if self
            .sender_counts
            .get(&desc.sender_id)
            .copied()
            .unwrap_or(0)
            >= self.config.max_active_requests_per_window
        {
            self.reject_open(
                &desc,
                "overloaded",
                "Too many active remote requests for this window.",
                true,
            );
            return;
        }
        if desc.body_bytes > self.config.max_request_body_bytes {
            self.reject_open(&desc, "too-large", "request body too large", true);
            return;
        }
        if self.upload_accounted_bytes.saturating_add(desc.body_bytes)
            > self.config.upload_retention_budget_bytes
        {
            self.reject_open(
                &desc,
                "overloaded",
                "upload retention budget exceeded",
                true,
            );
            return;
        }

        let body_bytes = desc.body_bytes;
        let has_body = desc.has_body;
        let request_id = desc.request_id.clone();
        let generation = desc.generation;
        let sender_id = desc.sender_id;

        let cancel = CancelToken::new();
        let req = ActiveRequest {
            descriptor: desc,
            phase: Arc::new(Mutex::new(RequestPhase::Collecting)),
            body: None,
            upload_bytes: 0,
            reserved_bytes: body_bytes,
            accounted_bytes: body_bytes,
            credit: Arc::new(CreditState::new()),
            cancel: cancel.clone(),
            received_bytes: Arc::new(AtomicU64::new(0)),
            sent_bytes: Arc::new(AtomicU64::new(0)),
        };

        self.requests.insert(request_id.clone(), req);
        *self.sender_counts.entry(sender_id).or_insert(0) += 1;
        self.opened_requests += 1;
        if body_bytes > 0 {
            self.reserved_upload_bytes += body_bytes;
            self.upload_accounted_bytes += body_bytes;
            self.peak_upload_accounted_bytes = self
                .peak_upload_accounted_bytes
                .max(self.upload_accounted_bytes);
        }

        let timeout_ms = self.config.timeout_ms;
        let task_tx = self.task_tx.clone();
        let timeout_request_id = request_id.clone();
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {}
                _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
                    if !cancel.is_cancelled() {
                        let _ = task_tx.send(TaskEvent::TimedOut {
                            request_id: timeout_request_id,
                            generation,
                        });
                    }
                }
            }
        });

        if !has_body || body_bytes == 0 {
            self.dispatch_request(&request_id);
            return;
        }

        let _ = self.out_tx.send(OutboundFrame::UploadGrant {
            v: PROTOCOL_VERSION,
            request_id,
            generation,
            bytes: body_bytes.min(UPLOAD_CREDIT_BYTES),
        });
    }

    fn reject_open(&mut self, desc: &OpenDescriptor, code: &str, message: &str, notify_main: bool) {
        self.rejected_requests += 1;
        let _ = self.out_tx.send(OutboundFrame::Error {
            v: PROTOCOL_VERSION,
            request_id: desc.request_id.clone(),
            generation: desc.generation,
            code: code.to_owned(),
            message: bounded_message(message),
        });
        if self.debug_log {
            eprintln!("[poracode] remote-http-bridge rejected code={code}");
        }
        if notify_main {
            let _ = self.out_tx.send(OutboundFrame::Settled {
                v: PROTOCOL_VERSION,
                generation: desc.generation,
                request_id: desc.request_id.clone(),
                outcome: Outcome::Failed,
                received_bytes: 0,
                sent_bytes: 0,
            });
        }
    }

    fn handle_upload_chunk(&mut self, request_id: &str, data: &[u8]) {
        let Some(req) = self.requests.get_mut(request_id) else {
            return;
        };
        let phase = req
            .phase
            .lock()
            .map(|guard| *guard)
            .unwrap_or(RequestPhase::Collecting);
        if phase != RequestPhase::Collecting {
            self.protocol_violations += 1;
            return;
        }
        let chunk_len = data.len() as u64;
        if req.upload_bytes.saturating_add(chunk_len) > req.descriptor.body_bytes {
            self.abort_request(request_id, "too-large", "request body too large", true);
            return;
        }
        let body = req.body.get_or_insert_with(|| {
            Vec::with_capacity((req.descriptor.body_bytes as usize).min(UPLOAD_CHUNK_BYTES * 4))
        });
        body.extend_from_slice(data);
        req.upload_bytes += chunk_len;
        req.reserved_bytes -= chunk_len;
        self.uploaded_bytes += chunk_len;
        self.reserved_upload_bytes -= chunk_len;
        self.retained_upload_bytes += chunk_len;
        self.peak_retained_upload_bytes = self
            .peak_retained_upload_bytes
            .max(self.retained_upload_bytes);

        let grant = chunk_len.min(req.descriptor.body_bytes - req.upload_bytes);
        if grant > 0 {
            let _ = self.out_tx.send(OutboundFrame::UploadGrant {
                v: PROTOCOL_VERSION,
                request_id: req.descriptor.request_id.clone(),
                generation: req.descriptor.generation,
                bytes: grant,
            });
        }
    }

    fn handle_upload_end(&mut self, request_id: &str) {
        let should_dispatch = self
            .requests
            .get(request_id)
            .and_then(|req| {
                req.phase
                    .lock()
                    .ok()
                    .map(|g| *g == RequestPhase::Collecting)
            })
            .unwrap_or(false);
        if should_dispatch {
            self.dispatch_request(request_id);
        }
    }

    fn handle_credit(&mut self, request_id: &str, bytes: u64) {
        let Some(req) = self.requests.get(request_id) else {
            return;
        };
        let phase = req
            .phase
            .lock()
            .map(|g| *g)
            .unwrap_or(RequestPhase::Collecting);
        if !matches!(phase, RequestPhase::Dispatching | RequestPhase::Streaming) {
            return;
        }
        req.credit.add(bytes);
    }

    fn handle_cancel(&mut self, request_id: &str, generation: Option<u64>) {
        let Some(req) = self.requests.get(request_id) else {
            return;
        };
        if let Some(expected_gen) = generation
            && expected_gen != req.descriptor.generation
        {
            self.protocol_violations += 1;
            return;
        }
        self.abort_request(request_id, "cancelled", "Remote request cancelled.", false);
    }

    fn dispatch_request(&mut self, request_id: &str) {
        let Some(req) = self.requests.get_mut(request_id) else {
            return;
        };
        if let Ok(mut phase) = req.phase.lock() {
            if *phase != RequestPhase::Collecting {
                return;
            }
            *phase = RequestPhase::Dispatching;
        }
        let body = if req.descriptor.has_body {
            Some(Bytes::from(req.body.take().unwrap_or_default()))
        } else {
            None
        };
        let descriptor = req.descriptor.clone();
        let phase = Arc::clone(&req.phase);
        let credit = Arc::clone(&req.credit);
        let cancel = req.cancel.clone();
        let received_bytes = Arc::clone(&req.received_bytes);
        let sent_bytes = Arc::clone(&req.sent_bytes);
        let pool = Arc::clone(&self.pool);
        let out_tx = self.out_tx.clone();
        let task_tx = self.task_tx.clone();
        let max_response_body_bytes = self.config.max_response_body_bytes;
        let generation = descriptor.generation;
        let req_id = descriptor.request_id.clone();

        tokio::spawn(async move {
            let result = execute_http_request(
                descriptor,
                body,
                max_response_body_bytes,
                phase,
                credit,
                cancel.clone(),
                received_bytes,
                sent_bytes,
                pool,
                out_tx,
            )
            .await;
            if !cancel.is_cancelled() {
                let _ = task_tx.send(TaskEvent::Finished {
                    request_id: req_id,
                    generation,
                    result,
                });
            }
        });
    }

    fn complete_request(&mut self, request_id: &str) {
        let Some(req) = self.requests.get(request_id) else {
            return;
        };
        let received = req.received_bytes.load(Ordering::Relaxed);
        let generation = req.descriptor.generation;
        self.completed_requests += 1;
        self.downloaded_bytes += received;
        let _ = self.out_tx.send(OutboundFrame::End {
            v: PROTOCOL_VERSION,
            request_id: request_id.to_owned(),
            generation,
        });
        self.retire_request(request_id, Outcome::Completed);
    }

    fn abort_request(&mut self, request_id: &str, code: &str, message: &str, post_error: bool) {
        let Some(req) = self.requests.get(request_id) else {
            return;
        };
        let generation = req.descriptor.generation;
        match code {
            "cancelled" => self.cancelled_requests += 1,
            "timeout" => self.timed_out_requests += 1,
            _ => self.failed_requests += 1,
        }
        if post_error {
            let _ = self.out_tx.send(OutboundFrame::Error {
                v: PROTOCOL_VERSION,
                request_id: request_id.to_owned(),
                generation,
                code: code.to_owned(),
                message: bounded_message(message),
            });
        }
        let outcome = if code == "cancelled" {
            Outcome::Cancelled
        } else {
            Outcome::Failed
        };
        self.retire_request(request_id, outcome);
    }

    fn retire_request(&mut self, request_id: &str, outcome: Outcome) {
        let Some(mut req) = self.requests.remove(request_id) else {
            return;
        };
        req.cancel.cancel();
        if let Some(count) = self.sender_counts.get_mut(&req.descriptor.sender_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.sender_counts.remove(&req.descriptor.sender_id);
            }
        }
        if req.accounted_bytes > 0 {
            self.upload_accounted_bytes = self
                .upload_accounted_bytes
                .saturating_sub(req.accounted_bytes);
            self.reserved_upload_bytes = self
                .reserved_upload_bytes
                .saturating_sub(req.reserved_bytes);
            self.retained_upload_bytes =
                self.retained_upload_bytes.saturating_sub(req.upload_bytes);
            req.accounted_bytes = 0;
            req.reserved_bytes = 0;
            req.upload_bytes = 0;
        }
        req.body = None;

        let received = req.received_bytes.load(Ordering::Relaxed);
        let sent = req.sent_bytes.load(Ordering::Relaxed);
        let _ = self.out_tx.send(OutboundFrame::Settled {
            v: PROTOCOL_VERSION,
            generation: req.descriptor.generation,
            request_id: req.descriptor.request_id.clone(),
            outcome,
            received_bytes: received,
            sent_bytes: sent,
        });
        if self.debug_log {
            eprintln!(
                "[poracode] remote-http-bridge settled outcome={outcome:?} receivedBytes={received} sentBytes={sent} activeRequests={} retainedUploadBytes={}",
                self.requests.len(),
                self.retained_upload_bytes
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_http_request(
    descriptor: OpenDescriptor,
    mut body: Option<Bytes>,
    max_response_body_bytes: u64,
    phase: Arc<Mutex<RequestPhase>>,
    credit: Arc<CreditState>,
    cancel: CancelToken,
    received_bytes: Arc<AtomicU64>,
    sent_bytes: Arc<AtomicU64>,
    pool: Arc<HttpPool>,
    out_tx: mpsc::UnboundedSender<OutboundFrame>,
) -> Result<(), RequestError> {
    let mut url =
        Url::parse(&descriptor.url).map_err(|_| RequestError::network("Invalid request URL."))?;
    validate_http_url(&url, descriptor.cert_fingerprint.is_some())?;

    let mut method = descriptor.method.clone();
    let mut headers = descriptor.headers.clone();
    let pinned_fp = descriptor.cert_fingerprint.clone();
    let mut redirects = 0usize;

    let (response, used_conn, pool_key) = loop {
        let origin = canonical_origin(&url);
        let pool_key = PoolKey {
            origin,
            cert_fingerprint: pinned_fp.clone(),
        };
        let (response, conn) = send_with_stale_retry(
            &url,
            &method,
            &headers,
            body.as_ref(),
            &pool_key,
            &pool,
            &cancel,
        )
        .await?;

        let status = response.status().as_u16();
        let location = response
            .headers()
            .get(hyper::header::LOCATION)
            .and_then(|val| val.to_str().ok())
            .map(str::to_owned);

        if pinned_fp.is_none()
            && matches!(status, 301 | 302 | 303 | 307 | 308)
            && let Some(loc) = location
        {
            if redirects >= MAX_REDIRECTS {
                return Err(RequestError::network("Too many redirects."));
            }
            let next_url = url
                .join(&loc)
                .map_err(|_| RequestError::network("Invalid redirect URL."))?;
            validate_http_url(&next_url, false)?;

            // Drain/drop redirect response body cleanly before reusing or dropping conn.
            let mut incoming = response.into_body();
            let drained_cleanly = drain_redirect_body(&mut incoming, &cancel).await;
            if drained_cleanly {
                pool.store_idle(pool_key, conn).await;
            }

            if !same_origin(&url, &next_url) {
                headers.retain(|(name, _)| {
                    !matches!(
                        name.to_ascii_lowercase().as_str(),
                        "authorization" | "cookie" | "origin" | "host"
                    )
                });
            }

            let drop_body = (matches!(status, 301 | 302) && method == "POST")
                || (status == 303 && !matches!(method.as_str(), "GET" | "HEAD"));
            if drop_body {
                method = "GET".to_owned();
                body = None;
                headers.retain(|(name, _)| {
                    !matches!(
                        name.to_ascii_lowercase().as_str(),
                        "content-length"
                            | "content-type"
                            | "content-encoding"
                            | "content-language"
                            | "content-location"
                    )
                });
            }

            url = next_url;
            redirects += 1;
            continue;
        }

        break (response, conn, pool_key);
    };

    if cancel.is_cancelled() {
        return Ok(());
    }

    let status = response.status().as_u16();
    let status_text = response
        .extensions()
        .get::<hyper::ext::ReasonPhrase>()
        .map(|rp| String::from_utf8_lossy(rp.as_bytes()).into_owned())
        .unwrap_or_else(|| {
            response
                .status()
                .canonical_reason()
                .unwrap_or("")
                .to_owned()
        });

    let null_body = method == "HEAD" || status < 200 || matches!(status, 204 | 205 | 304);

    let raw_content_encoding = if !null_body {
        response
            .headers()
            .get(hyper::header::CONTENT_ENCODING)
            .and_then(|val| val.to_str().ok())
            .map(|val| val.trim().to_ascii_lowercase())
    } else {
        None
    };
    let encoding = match raw_content_encoding.as_deref() {
        Some("gzip" | "x-gzip") => Some(ContentEncoding::Gzip),
        Some("deflate") => Some(ContentEncoding::Deflate),
        Some("br") => Some(ContentEncoding::Brotli),
        _ => None,
    };

    if !null_body
        && encoding.is_none()
        && let Some(cl) = response
            .headers()
            .get(hyper::header::CONTENT_LENGTH)
            .and_then(|val| val.to_str().ok())
            .and_then(|val| val.trim().parse::<u64>().ok())
        && cl > max_response_body_bytes
    {
        return Err(RequestError::too_large("response body too large"));
    }

    let mut response_headers = Vec::with_capacity(response.headers().len());
    for (name, value) in response.headers().iter() {
        let lower_name = name.as_str().to_owned();
        if encoding.is_some()
            && matches!(lower_name.as_str(), "content-encoding" | "content-length")
        {
            continue;
        }
        let val_str = value
            .to_str()
            .map(str::to_owned)
            .unwrap_or_else(|_| value.as_bytes().iter().map(|&b| b as char).collect());
        response_headers.push((lower_name, val_str));
    }

    if !is_response_head_within_bounds(&status_text, &response_headers) {
        return Err(RequestError::too_large("response metadata too large"));
    }

    let _ = out_tx.send(OutboundFrame::Head {
        v: PROTOCOL_VERSION,
        request_id: descriptor.request_id.clone(),
        generation: descriptor.generation,
        status,
        status_text,
        headers: response_headers,
    });

    if null_body {
        let body = response.into_body();
        if body.is_end_stream() {
            pool.store_idle(pool_key, used_conn).await;
        }
        return Ok(());
    }

    if let Ok(mut p) = phase.lock() {
        *p = RequestPhase::Streaming;
    }

    let mut incoming = response.into_body();
    let mut decompressor =
        encoding.map(|enc| StreamDecompressor::new(enc, max_response_body_bytes));

    let clean_eof = loop {
        let frame_opt = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Ok(()),
            next = incoming.frame() => next,
        };
        let Some(frame_res) = frame_opt else {
            break true;
        };
        let frame = frame_res.map_err(|err| RequestError::network(err.to_string()))?;
        let Ok(data) = frame.into_data() else {
            continue;
        };
        if data.is_empty() {
            continue;
        }
        let plain_bytes: Vec<u8> = if let Some(ref mut dec) = decompressor {
            dec.push_chunk(&data)?
        } else {
            let next_total = received_bytes
                .load(Ordering::Relaxed)
                .saturating_add(data.len() as u64);
            if next_total > max_response_body_bytes {
                return Err(RequestError::too_large("response body too large"));
            }
            data.to_vec()
        };

        if !plain_bytes.is_empty() {
            if decompressor.is_some() {
                let next_total = received_bytes
                    .load(Ordering::Relaxed)
                    .saturating_add(plain_bytes.len() as u64);
                if next_total > max_response_body_bytes {
                    return Err(RequestError::too_large("response body too large"));
                }
            }
            received_bytes.fetch_add(plain_bytes.len() as u64, Ordering::Relaxed);
            emit_credit_gated_chunks(
                &plain_bytes,
                &descriptor,
                &credit,
                &cancel,
                &sent_bytes,
                &out_tx,
            )
            .await?;
        }
    };

    if let Some(dec) = decompressor {
        let trailing = dec.finish()?;
        if !trailing.is_empty() {
            let next_total = received_bytes
                .load(Ordering::Relaxed)
                .saturating_add(trailing.len() as u64);
            if next_total > max_response_body_bytes {
                return Err(RequestError::too_large("response body too large"));
            }
            received_bytes.fetch_add(trailing.len() as u64, Ordering::Relaxed);
            emit_credit_gated_chunks(
                &trailing,
                &descriptor,
                &credit,
                &cancel,
                &sent_bytes,
                &out_tx,
            )
            .await?;
        }
    }

    if clean_eof && !cancel.is_cancelled() {
        pool.store_idle(pool_key, used_conn).await;
    }

    Ok(())
}

async fn emit_credit_gated_chunks(
    bytes: &[u8],
    descriptor: &OpenDescriptor,
    credit: &CreditState,
    cancel: &CancelToken,
    sent_bytes: &AtomicU64,
    out_tx: &mpsc::UnboundedSender<OutboundFrame>,
) -> Result<(), RequestError> {
    let mut offset = 0usize;
    while offset < bytes.len() {
        let want = (bytes.len() - offset).min(STREAM_CHUNK_EMIT_CAP);
        let Some(allowed) = credit.take(want, cancel).await else {
            return Ok(());
        };
        let slice = &bytes[offset..offset + allowed];
        let encoded = base64::engine::general_purpose::STANDARD.encode(slice);
        offset += allowed;
        sent_bytes.fetch_add(allowed as u64, Ordering::Relaxed);
        let _ = out_tx.send(OutboundFrame::Chunk {
            v: PROTOCOL_VERSION,
            request_id: descriptor.request_id.clone(),
            generation: descriptor.generation,
            data_base64: encoded,
        });
    }
    Ok(())
}

async fn drain_redirect_body(incoming: &mut Incoming, cancel: &CancelToken) -> bool {
    if incoming.is_end_stream() {
        return true;
    }
    let mut drained = 0usize;
    const MAX_REDIRECT_DRAIN: usize = 256 * 1024;
    loop {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return false,
            frame = incoming.frame() => match frame {
                None => return true,
                Some(Ok(f)) => {
                    if let Ok(data) = f.into_data() {
                        drained = drained.saturating_add(data.len());
                        if drained > MAX_REDIRECT_DRAIN {
                            return false;
                        }
                    }
                }
                Some(Err(_)) => return false,
            }
        }
    }
}

async fn send_with_stale_retry(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Option<&Bytes>,
    pool_key: &PoolKey,
    pool: &HttpPool,
    cancel: &CancelToken,
) -> Result<(hyper::Response<Incoming>, PooledConnection), RequestError> {
    let can_retry_stale = body.is_none() && matches!(method, "GET" | "HEAD" | "OPTIONS");
    let mut attempt_reused = true;
    loop {
        if cancel.is_cancelled() {
            return Err(RequestError::network("Remote request cancelled."));
        }
        let (mut conn, reused) = if attempt_reused {
            if let Some(idle) = pool.take_idle(pool_key).await {
                (idle, true)
            } else {
                let fresh = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(RequestError::network("Remote request cancelled.")),
                    res = pool.connect(url, pool_key) => res?,
                };
                (fresh, false)
            }
        } else {
            let fresh = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(RequestError::network("Remote request cancelled.")),
                res = pool.connect(url, pool_key) => res?,
            };
            (fresh, false)
        };

        let request = build_hyper_request(url, method, headers, body.cloned())?;
        if let Err(err) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(RequestError::network("Remote request cancelled.")),
            res = conn.sender.ready() => res,
        } {
            if reused && can_retry_stale && !cancel.is_cancelled() {
                pool.evict_key(pool_key).await;
                attempt_reused = false;
                continue;
            }
            return Err(RequestError::network(err.to_string()));
        }

        let send_res = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(RequestError::network("Remote request cancelled.")),
            res = conn.sender.send_request(request) => res,
        };
        match send_res {
            Ok(response) => return Ok((response, conn)),
            Err(err) => {
                if reused && can_retry_stale && !cancel.is_cancelled() {
                    pool.evict_key(pool_key).await;
                    attempt_reused = false;
                    continue;
                }
                return Err(RequestError::network(err.to_string()));
            }
        }
    }
}

fn build_hyper_request(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Option<Bytes>,
) -> Result<HyperRequest<HyperBody>, RequestError> {
    let parsed_method = Method::from_bytes(method.as_bytes())
        .map_err(|_| RequestError::network("Unsupported HTTP method."))?;
    let path_and_query = origin_form_uri(url);
    let uri: Uri = path_and_query
        .parse()
        .map_err(|_| RequestError::network("Invalid request URI."))?;
    let mut header_map = HeaderMap::new();
    let mut has_host = false;
    let mut has_accept_encoding = false;
    let mut has_content_length = false;

    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection" | "transfer-encoding" | "keep-alive"
        ) {
            continue;
        }
        if lower == "host" {
            has_host = true;
        } else if lower == "accept-encoding" {
            has_accept_encoding = true;
        } else if lower == "content-length" {
            has_content_length = true;
        }
        let header_name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| RequestError::network("Invalid request header name."))?;
        let header_value = HeaderValue::from_str(value)
            .map_err(|_| RequestError::network("Invalid request header value."))?;
        header_map.append(header_name, header_value);
    }

    if !has_host {
        let host_val = host_header_value(url);
        let hv = HeaderValue::from_str(&host_val)
            .map_err(|_| RequestError::network("Invalid Host header."))?;
        header_map.insert(hyper::header::HOST, hv);
    }
    if !has_accept_encoding && method != "HEAD" {
        header_map.insert(
            hyper::header::ACCEPT_ENCODING,
            HeaderValue::from_static("gzip, deflate, br"),
        );
    }
    if let Some(ref b) = body
        && !has_content_length
        && let Ok(hv) = HeaderValue::from_str(&b.len().to_string())
    {
        header_map.insert(hyper::header::CONTENT_LENGTH, hv);
    }

    let hyper_body: HyperBody = match body {
        Some(b) => Full::new(b).boxed_unsync(),
        None => Empty::<Bytes>::new().boxed_unsync(),
    };

    let mut builder = HyperRequest::builder().method(parsed_method).uri(uri);
    if let Some(map) = builder.headers_mut() {
        *map = header_map;
    }
    builder
        .body(hyper_body)
        .map_err(|err| RequestError::network(err.to_string()))
}

fn validate_http_url(url: &Url, require_https: bool) -> Result<(), RequestError> {
    if require_https {
        if url.scheme() != "https" {
            return Err(RequestError::network("A certificate pin requires HTTPS."));
        }
    } else if !matches!(url.scheme(), "http" | "https") {
        return Err(RequestError::network("Unsupported URL scheme."));
    }
    if url.host().is_none() {
        return Err(RequestError::network("URL is missing a host."));
    }
    Ok(())
}

fn canonical_origin(url: &Url) -> String {
    let scheme = url.scheme().to_ascii_lowercase();
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let port = url.port_or_known_default().unwrap_or(0);
    format!("{scheme}://{host}:{port}")
}

fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme().eq_ignore_ascii_case(right.scheme())
        && left
            .host_str()
            .zip(right.host_str())
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
        && left.port_or_known_default() == right.port_or_known_default()
}

fn origin_form_uri(url: &Url) -> String {
    let path = if url.path().is_empty() {
        "/"
    } else {
        url.path()
    };
    match url.query() {
        Some(q) => format!("{path}?{q}"),
        None => path.to_owned(),
    }
}

fn host_header_value(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}

fn is_response_head_within_bounds(status_text: &str, headers: &[(String, String)]) -> bool {
    if status_text.encode_utf16().count() > MAX_RESPONSE_STATUS_TEXT_LENGTH {
        return false;
    }
    if headers.len() > MAX_RESPONSE_HEADER_COUNT {
        return false;
    }
    let mut total = 0usize;
    for (name, value) in headers {
        let name_len = name.encode_utf16().count();
        let value_len = value.encode_utf16().count();
        if name_len > MAX_RESPONSE_HEADER_NAME_LENGTH
            || value_len > MAX_RESPONSE_HEADER_VALUE_LENGTH
        {
            return false;
        }
        total = total.saturating_add(name_len).saturating_add(value_len);
        if total > MAX_RESPONSE_HEADER_TOTAL_BYTES {
            return false;
        }
    }
    true
}

#[derive(Clone, Copy)]
enum ContentEncoding {
    Gzip,
    Deflate,
    Brotli,
}

struct SinkState {
    buf: Vec<u8>,
    total_written: u64,
    limit: u64,
    overflowed: bool,
}

#[derive(Clone)]
struct SharedBoundedSink(Arc<std::sync::Mutex<SinkState>>);

impl SharedBoundedSink {
    fn new(limit: u64) -> Self {
        Self(Arc::new(std::sync::Mutex::new(SinkState {
            buf: Vec::new(),
            total_written: 0,
            limit,
            overflowed: false,
        })))
    }

    fn take_bytes(&self) -> Vec<u8> {
        self.0
            .lock()
            .map(|mut guard| std::mem::take(&mut guard.buf))
            .unwrap_or_default()
    }

    fn is_overflowed(&self) -> bool {
        self.0.lock().map(|g| g.overflowed).unwrap_or(false)
    }
}

impl io::Write for SharedBoundedSink {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let mut guard = self
            .0
            .lock()
            .map_err(|_| io::Error::other("decompression sink poisoned"))?;
        let next = guard.total_written.saturating_add(data.len() as u64);
        if next > guard.limit {
            guard.overflowed = true;
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "response body too large",
            ));
        }
        guard.total_written = next;
        guard.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

enum DecoderKind {
    Gzip(GzDecoder<SharedBoundedSink>),
    Deflate(ZlibDecoder<SharedBoundedSink>),
    Brotli(Box<DecompressorWriter<SharedBoundedSink>>),
}

struct StreamDecompressor {
    kind: DecoderKind,
    sink: SharedBoundedSink,
    compressed_bytes_seen: u64,
}

impl StreamDecompressor {
    fn new(encoding: ContentEncoding, max_bytes: u64) -> Self {
        let sink = SharedBoundedSink::new(max_bytes);
        let kind = match encoding {
            ContentEncoding::Gzip => DecoderKind::Gzip(GzDecoder::new(sink.clone())),
            ContentEncoding::Deflate => DecoderKind::Deflate(ZlibDecoder::new(sink.clone())),
            ContentEncoding::Brotli => {
                DecoderKind::Brotli(Box::new(DecompressorWriter::new(sink.clone(), 4096)))
            }
        };
        Self {
            kind,
            sink,
            compressed_bytes_seen: 0,
        }
    }

    fn push_chunk(&mut self, chunk: &[u8]) -> Result<Vec<u8>, RequestError> {
        self.compressed_bytes_seen = self
            .compressed_bytes_seen
            .saturating_add(chunk.len() as u64);
        let res = match &mut self.kind {
            DecoderKind::Gzip(d) => d.write_all(chunk).and_then(|()| d.flush()),
            DecoderKind::Deflate(d) => d.write_all(chunk).and_then(|()| d.flush()),
            DecoderKind::Brotli(d) => d.write_all(chunk).and_then(|()| d.flush()),
        };
        if let Err(err) = res {
            if self.sink.is_overflowed() {
                return Err(RequestError::too_large("response body too large"));
            }
            return Err(RequestError::network(format!(
                "Failed to decompress response body: {err}"
            )));
        }
        Ok(self.sink.take_bytes())
    }

    fn finish(self) -> Result<Vec<u8>, RequestError> {
        if self.compressed_bytes_seen == 0 {
            return Ok(Vec::new());
        }
        let res = match self.kind {
            DecoderKind::Gzip(d) => d.finish().map(|_| ()),
            DecoderKind::Deflate(d) => d.finish().map(|_| ()),
            DecoderKind::Brotli(mut d) => d.close(),
        };
        if let Err(err) = res {
            if self.sink.is_overflowed() {
                return Err(RequestError::too_large("response body too large"));
            }
            return Err(RequestError::network(format!(
                "Failed to finish response decompression: {err}"
            )));
        }
        Ok(self.sink.take_bytes())
    }
}

enum StdinEvent {
    Line(Vec<u8>),
    OversizedLine,
}

fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<StdinEvent>> {
    let mut line = Vec::with_capacity(512);
    let mut oversized = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if line.is_empty() && !oversized {
                return Ok(None);
            }
            if oversized {
                return Ok(Some(StdinEvent::OversizedLine));
            }
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(StdinEvent::Line(line)));
        }
        let newline_pos = available.iter().position(|b| *b == b'\n');
        let consumed = newline_pos.map_or(available.len(), |idx| idx + 1);
        let content_len = if newline_pos.is_some() {
            consumed - 1
        } else {
            consumed
        };
        let remaining = max_bytes.saturating_sub(line.len());
        let copy_len = content_len.min(remaining);
        line.extend_from_slice(&available[..copy_len]);
        if copy_len < content_len {
            oversized = true;
        }
        reader.consume(consumed);
        if newline_pos.is_some() {
            if oversized {
                return Ok(Some(StdinEvent::OversizedLine));
            }
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(StdinEvent::Line(line)));
        }
    }
}

pub fn serve() -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|err| format!("Unable to start remote HTTP bridge runtime: {err}"))?;

    runtime.block_on(serve_stdio(BridgeConfig::default()))
}

pub async fn serve_with_channels(
    config: BridgeConfig,
    mut in_rx: mpsc::Receiver<Vec<u8>>,
    out_tx: mpsc::UnboundedSender<OutboundFrame>,
) {
    let mut engine = RemoteHttpBridgeEngine::new(config, out_tx.clone());
    let _ = out_tx.send(OutboundFrame::Ready {
        v: PROTOCOL_VERSION,
    });

    loop {
        tokio::select! {
            line = in_rx.recv() => match line {
                Some(bytes) => {
                    if !bytes.is_empty() {
                        engine.handle_raw_line(&bytes);
                    }
                }
                None => break,
            },
            maybe_event = engine.task_rx.recv() => {
                if let Some(event) = maybe_event {
                    engine.handle_task_event(event).await;
                }
            }
        }
    }

    engine.abort_all();
}

async fn serve_stdio(config: BridgeConfig) -> Result<(), String> {
    let (in_tx, mut in_rx) = mpsc::channel::<StdinEvent>(256);
    std::thread::Builder::new()
        .name("remote-http-bridge-stdin".to_owned())
        .spawn(move || {
            let stdin = io::stdin();
            let mut reader = io::BufReader::new(stdin.lock());
            while let Ok(Some(event)) = read_bounded_line(&mut reader, MAX_STDIN_LINE_BYTES) {
                if in_tx.blocking_send(event).is_err() {
                    break;
                }
            }
        })
        .map_err(|err| format!("Unable to spawn stdin reader thread: {err}"))?;

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutboundFrame>();
    let writer_handle = tokio::task::spawn_blocking(move || -> io::Result<()> {
        let stdout = io::stdout();
        let mut writer = BufWriter::new(stdout.lock());
        while let Some(frame) = out_rx.blocking_recv() {
            serde_json::to_writer(&mut writer, &frame).map_err(io::Error::other)?;
            writer.write_all(b"\n")?;
            while let Ok(next_frame) = out_rx.try_recv() {
                serde_json::to_writer(&mut writer, &next_frame).map_err(io::Error::other)?;
                writer.write_all(b"\n")?;
            }
            writer.flush()?;
        }
        Ok(())
    });

    let mut engine = RemoteHttpBridgeEngine::new(config, out_tx.clone());
    let _ = out_tx.send(OutboundFrame::Ready {
        v: PROTOCOL_VERSION,
    });

    loop {
        tokio::select! {
            event = in_rx.recv() => match event {
                Some(StdinEvent::Line(bytes)) => {
                    if !bytes.is_empty() {
                        engine.handle_raw_line(&bytes);
                    }
                }
                Some(StdinEvent::OversizedLine) => {
                    engine.protocol_violations += 1;
                }
                None => break,
            },
            maybe_task = engine.task_rx.recv() => {
                if let Some(task_event) = maybe_task {
                    engine.handle_task_event(task_event).await;
                }
            }
        }
    }

    engine.abort_all();
    drop(engine);
    drop(out_tx);
    let _ = writer_handle.await;
    Ok(())
}
