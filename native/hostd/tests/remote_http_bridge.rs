//! Integration tests for `poracode_hostd::remote_http_bridge`.

use std::collections::HashMap;
use std::io::{self, Write};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
use base64::Engine as _;
use brotli::CompressorWriter;
use flate2::Compression;
use flate2::write::{GzEncoder, ZlibEncoder};
use poracode_hostd::remote_http_bridge::{
    BridgeConfig, OutboundFrame, Outcome, PROTOCOL_VERSION, RESPONSE_CREDIT_BYTES,
    UPLOAD_CHUNK_BYTES, UPLOAD_CREDIT_BYTES, serve_with_channels,
};
use rustls::ServerConfig;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_rustls::TlsAcceptor;
use uuid::Uuid;

type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

struct BridgeHarness {
    in_tx: mpsc::Sender<Vec<u8>>,
    out_rx: mpsc::UnboundedReceiver<OutboundFrame>,
    task: tokio::task::JoinHandle<()>,
}

impl BridgeHarness {
    async fn start(config: BridgeConfig) -> Result<Self, String> {
        let (in_tx, in_rx) = mpsc::channel(256);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(serve_with_channels(config, in_rx, out_tx));
        match tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await {
            Ok(Some(OutboundFrame::Ready { v })) if v == PROTOCOL_VERSION => {}
            other => return Err(format!("expected ready frame, got {other:?}")),
        }
        Ok(Self {
            in_tx,
            out_rx,
            task,
        })
    }

    async fn send_json(&self, value: Value) -> Result<(), String> {
        let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        self.in_tx
            .send(bytes)
            .await
            .map_err(|e| format!("send frame failed: {e}"))
    }

    async fn next_frame(&mut self) -> Result<OutboundFrame, String> {
        tokio::time::timeout(Duration::from_secs(5), self.out_rx.recv())
            .await
            .map_err(|_| "timed out waiting for outbound frame".to_owned())?
            .ok_or_else(|| "bridge output channel closed".to_owned())
    }

    async fn query_stats(
        &mut self,
        generation: u64,
        query_id: u64,
    ) -> Result<poracode_hostd::remote_http_bridge::BridgeStats, String> {
        self.send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "stats-query",
            "generation": generation,
            "queryId": query_id,
        }))
        .await?;
        loop {
            match self.next_frame().await? {
                OutboundFrame::StatsReply {
                    query_id: got_id,
                    stats,
                    ..
                } if got_id == query_id => return Ok(stats),
                _ => {}
            }
        }
    }

    async fn shutdown(self) {
        drop(self.in_tx);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.task).await;
    }
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

fn payload_of(len: usize) -> Vec<u8> {
    (0..len).map(|idx| (idx % 251) as u8).collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn der_tlv(tag: u8, contents: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    if contents.len() < 0x80 {
        out.push(contents.len() as u8);
    } else {
        let mut len_bytes = Vec::new();
        let mut value = contents.len();
        while value > 0 {
            len_bytes.push((value & 0xff) as u8);
            value >>= 8;
        }
        len_bytes.reverse();
        out.push(0x80 | (len_bytes.len() as u8));
        out.extend_from_slice(&len_bytes);
    }
    out.extend_from_slice(contents);
    out
}

fn der_seq(parts: &[&[u8]]) -> Vec<u8> {
    let total: Vec<u8> = parts.iter().flat_map(|p| p.iter().copied()).collect();
    der_tlv(0x30, &total)
}

fn pem_wrap(label: &str, der: &[u8]) -> String {
    let encoded = base64::engine::general_purpose::STANDARD.encode(der);
    let wrapped: Vec<&str> = encoded
        .as_bytes()
        .chunks(64)
        .map(|c| std::str::from_utf8(c).unwrap_or_default())
        .collect();
    format!(
        "-----BEGIN {label}-----\n{}\n-----END {label}-----\n",
        wrapped.join("\n")
    )
}

fn generate_test_cert_pair()
-> Result<(TlsAcceptor, String), Box<dyn std::error::Error + Send + Sync>> {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
        .map_err(|e| format!("generate pkcs8: {e:?}"))?;
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref())
        .map_err(|e| format!("parse pkcs8: {e:?}"))?;

    let sig_alg = der_seq(&[
        &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02],
        &[0x05, 0x00],
    ]);
    let cn = der_seq(&[
        &[0x06, 0x03, 0x55, 0x04, 0x03],
        &der_tlv(0x0c, b"127.0.0.1"),
    ]);
    let name = der_seq(&[&der_tlv(0x31, &cn)]);
    let validity = der_seq(&[
        &der_tlv(0x17, b"200101000000Z"),
        &der_tlv(0x18, b"20990101000000Z"),
    ]);
    let mut pub_bitstring = vec![0x00];
    pub_bitstring.extend_from_slice(pair.public_key().as_ref());
    let spki_alg = der_seq(&[
        &[0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01],
        &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07],
    ]);
    let spki = der_seq(&[&spki_alg, &der_tlv(0x03, &pub_bitstring)]);
    let version = der_tlv(0xa0, &[0x02, 0x01, 0x02]);
    let serial = [0x02, 0x01, 0x01];
    let tbs = der_seq(&[&version, &serial, &sig_alg, &name, &validity, &name, &spki]);
    let sig = pair
        .sign(&rng, &tbs)
        .map_err(|e| format!("sign tbs: {e:?}"))?;
    let mut sig_bitstring = vec![0x00];
    sig_bitstring.extend_from_slice(sig.as_ref());
    let cert_der = der_seq(&[&tbs, &sig_alg, &der_tlv(0x03, &sig_bitstring)]);
    let fp = sha256_hex(&cert_der);

    let cert_pem = pem_wrap("CERTIFICATE", &cert_der);
    let key_pem = pem_wrap("PRIVATE KEY", pkcs8.as_ref());
    let certs: Vec<CertificateDer<'static>> =
        CertificateDer::pem_slice_iter(cert_pem.as_bytes()).collect::<Result<_, _>>()?;
    let key = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())?;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])?
        .with_no_client_auth()
        .with_single_cert(certs, key)?;
    Ok((TlsAcceptor::from(Arc::new(config)), fp))
}

struct ParsedHttpRequest {
    #[allow(dead_code)]
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request<S>(stream: &mut BufReader<S>) -> io::Result<Option<ParsedHttpRequest>>
where
    S: tokio::io::AsyncRead + Unpin,
{
    let mut request_line = String::new();
    let n = stream.read_line(&mut request_line).await?;
    if n == 0 {
        return Ok(None);
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let path = parts.next().unwrap_or("/").to_owned();

    let mut headers = HashMap::new();
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        let read = stream.read_line(&mut line).await?;
        if read == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        stream.read_exact(&mut body).await?;
    }
    Ok(Some(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
    }))
}

async fn spawn_raw_tcp_server<F, Fut>(
    handler: F,
) -> Result<(SocketAddr, oneshot::Sender<()>, tokio::task::JoinHandle<()>), io::Error>
where
    F: Fn(TcpStream) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let (stop_tx, mut stop_rx) = oneshot::channel();
    let handler = Arc::new(handler);
    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = listener.accept() => {
                    if let Ok((stream, _)) = accepted {
                        let h = Arc::clone(&handler);
                        tokio::spawn(async move {
                            h(stream).await;
                        });
                    }
                }
            }
        }
    });
    Ok((addr, stop_tx, handle))
}

async fn drive_download_to_end(
    harness: &mut BridgeHarness,
    request_id: &str,
) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
    let mut status = 0u16;
    let mut headers = Vec::new();
    let mut body = Vec::new();
    let mut got_head = false;
    let mut got_end = false;
    let mut got_settled = false;

    while !(got_end && got_settled) {
        match harness.next_frame().await? {
            OutboundFrame::Head {
                request_id: id,
                status: s,
                headers: h,
                ..
            } if id == request_id => {
                got_head = true;
                status = s;
                headers = h;
                harness
                    .send_json(json!({
                        "v": PROTOCOL_VERSION,
                        "kind": "credit",
                        "requestId": request_id,
                        "bytes": RESPONSE_CREDIT_BYTES,
                    }))
                    .await?;
            }
            OutboundFrame::Chunk {
                request_id: id,
                data_base64,
                ..
            } if id == request_id => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data_base64)
                    .map_err(|e| e.to_string())?;
                body.extend_from_slice(&bytes);
                harness
                    .send_json(json!({
                        "v": PROTOCOL_VERSION,
                        "kind": "credit",
                        "requestId": request_id,
                        "bytes": RESPONSE_CREDIT_BYTES,
                    }))
                    .await?;
            }
            OutboundFrame::End { request_id: id, .. } if id == request_id => {
                got_end = true;
            }
            OutboundFrame::Settled {
                request_id: id,
                outcome,
                ..
            } if id == request_id => {
                if outcome != Outcome::Completed {
                    return Err(format!("expected Completed, got {outcome:?}"));
                }
                got_settled = true;
            }
            OutboundFrame::Error {
                request_id: id,
                code,
                message,
                ..
            } if id == request_id => {
                return Err(format!("unexpected error {code}: {message}"));
            }
            _ => {}
        }
    }
    if !got_head {
        return Err("never received head frame".to_owned());
    }
    Ok((status, headers, body))
}

#[tokio::test]
async fn streams_8mib_binary_response_with_credit_backpressure_and_byte_identity() -> TestResult {
    let payload = Arc::new(payload_of(8 * 1024 * 1024));
    let expected_sha = sha256_hex(&payload);
    let payload_srv = Arc::clone(&payload);
    let (addr, stop_tx, srv_handle) = spawn_raw_tcp_server(move |stream| {
        let payload = Arc::clone(&payload_srv);
        async move {
            let mut reader = BufReader::new(stream);
            if read_http_request(&mut reader).await.ok().flatten().is_some() {
                let mut stream = reader.into_inner();
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&payload).await;
            }
        }
    })
    .await?;

    let mut harness = BridgeHarness::start(BridgeConfig::default()).await?;
    let req_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": req_id,
            "url": format!("http://{addr}/binary"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0
        }))
        .await?;

    // Wait for head; verify no chunk arrives before credit is granted.
    match harness.next_frame().await? {
        OutboundFrame::Head {
            request_id, status, ..
        } if request_id == req_id => {
            assert_eq!(status, 200);
        }
        OutboundFrame::Chunk { .. } => {
            return Err("received chunk before credit was granted".into());
        }
        other => return Err(format!("unexpected frame before head: {other:?}").into()),
    }
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert!(harness.out_rx.try_recv().is_err());

    // Grant 1000 bytes -> must receive at most 1000 bytes.
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "credit",
            "requestId": req_id,
            "bytes": 1000
        }))
        .await?;

    let mut received = Vec::new();
    while received.is_empty() {
        if let OutboundFrame::Chunk { data_base64, .. } = harness.next_frame().await? {
            let decoded = base64::engine::general_purpose::STANDARD.decode(data_base64)?;
            received.extend_from_slice(&decoded);
        }
    }
    tokio::time::sleep(Duration::from_millis(25)).await;
    while let Ok(OutboundFrame::Chunk { data_base64, .. }) = harness.out_rx.try_recv() {
        let decoded = base64::engine::general_purpose::STANDARD.decode(data_base64)?;
        received.extend_from_slice(&decoded);
    }
    assert!(received.len() <= 1000);

    // Pull the rest.
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "credit",
            "requestId": req_id,
            "bytes": RESPONSE_CREDIT_BYTES
        }))
        .await?;

    let mut got_end = false;
    let mut got_settled = false;
    while !(got_end && got_settled) {
        match harness.next_frame().await? {
            OutboundFrame::Chunk { data_base64, .. } => {
                let decoded = base64::engine::general_purpose::STANDARD.decode(data_base64)?;
                received.extend_from_slice(&decoded);
                harness
                    .send_json(json!({
                        "v": PROTOCOL_VERSION,
                        "kind": "credit",
                        "requestId": req_id,
                        "bytes": RESPONSE_CREDIT_BYTES
                    }))
                    .await?;
            }
            OutboundFrame::End { .. } => got_end = true,
            OutboundFrame::Settled { outcome, .. } => {
                assert_eq!(outcome, Outcome::Completed);
                got_settled = true;
            }
            other => return Err(format!("unexpected frame: {other:?}").into()),
        }
    }

    assert_eq!(received.len(), payload.len());
    assert_eq!(sha256_hex(&received), expected_sha);

    let stats = harness.query_stats(1, 1).await?;
    assert_eq!(stats.active_requests, 0);
    assert_eq!(stats.completed_requests, 1);
    assert_eq!(stats.downloaded_bytes, payload.len() as u64);

    harness.shutdown().await;
    let _ = stop_tx.send(());
    let _ = srv_handle.await;
    Ok(())
}

#[tokio::test]
async fn handles_head_204_205_304_65_headers_9000_header_and_metadata_cap() -> TestResult {
    let mut many_headers = String::new();
    for i in 0..65 {
        many_headers.push_str(&format!("X-Many-{i}: v\r\n"));
    }
    let long_val = "a".repeat(9000);
    let huge_val = "b".repeat(70 * 1024);

    let (addr, stop_tx, srv_handle) = spawn_raw_tcp_server(move |stream| {
        let many_headers = many_headers.clone();
        let long_val = long_val.clone();
        let huge_val = huge_val.clone();
        async move {
            let mut reader = BufReader::new(stream);
            while let Ok(Some(req)) = read_http_request(&mut reader).await {
                let stream = reader.get_mut();
                let resp = match req.path.as_str() {
                    "/head" => "HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n".to_owned(),
                    "/204" => "HTTP/1.1 204 No Content\r\n\r\n".to_owned(),
                    "/205" => "HTTP/1.1 205 Reset Content\r\n\r\n".to_owned(),
                    "/304" => "HTTP/1.1 304 Not Modified\r\n\r\n".to_owned(),
                    "/many" => {
                        format!("HTTP/1.1 200 OK\r\n{many_headers}Content-Length: 2\r\n\r\nok")
                    }
                    "/long" => format!(
                        "HTTP/1.1 200 OK\r\nX-Long: {long_val}\r\nContent-Length: 2\r\n\r\nok"
                    ),
                    "/huge-meta" => format!(
                        "HTTP/1.1 200 OK\r\nX-Huge: {huge_val}\r\nContent-Length: 2\r\n\r\nok"
                    ),
                    _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_owned(),
                };
                if stream.write_all(resp.as_bytes()).await.is_err() {
                    break;
                }
            }
        }
    })
    .await?;

    let mut harness = BridgeHarness::start(BridgeConfig::default()).await?;

    for (method, path, expected_status) in [
        ("HEAD", "/head", 200u16),
        ("GET", "/204", 204),
        ("GET", "/205", 205),
        ("GET", "/304", 304),
    ] {
        let id = new_id();
        harness
            .send_json(json!({
                "v": PROTOCOL_VERSION,
                "kind": "open",
                "generation": 1,
                "senderId": 1,
                "requestId": id,
                "url": format!("http://{addr}{path}"),
                "method": method,
                "headers": {},
                "hasBody": false,
                "bodyBytes": 0
            }))
            .await?;
        let (status, _, body) = drive_download_to_end(&mut harness, &id).await?;
        assert_eq!(status, expected_status);
        assert!(body.is_empty());
    }

    let many_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": many_id,
            "url": format!("http://{addr}/many"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0
        }))
        .await?;
    let (status, hdrs, body) = drive_download_to_end(&mut harness, &many_id).await?;
    assert_eq!(status, 200);
    assert_eq!(body, b"ok");
    assert!(
        hdrs.iter()
            .filter(|(k, _)| k.starts_with("x-many-"))
            .count()
            == 65
    );

    let long_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": long_id,
            "url": format!("http://{addr}/long"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0
        }))
        .await?;
    let (_, hdrs, body) = drive_download_to_end(&mut harness, &long_id).await?;
    assert_eq!(body, b"ok");
    assert!(hdrs.iter().any(|(k, v)| k == "x-long" && v.len() == 9000));

    let huge_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": huge_id,
            "url": format!("http://{addr}/huge-meta"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0
        }))
        .await?;
    let mut got_err = false;
    let mut got_settled = false;
    while !(got_err && got_settled) {
        match harness.next_frame().await? {
            OutboundFrame::Error { code, message, .. } => {
                assert_eq!(code, "too-large");
                assert_eq!(message, "response metadata too large");
                got_err = true;
            }
            OutboundFrame::Settled { outcome, .. } => {
                assert_eq!(outcome, Outcome::Failed);
                got_settled = true;
            }
            other => return Err(format!("unexpected frame: {other:?}").into()),
        }
    }

    harness.shutdown().await;
    let _ = stop_tx.send(());
    let _ = srv_handle.await;
    Ok(())
}

#[tokio::test]
async fn enforces_upload_retention_budget_and_cross_origin_307_replay_stripping() -> TestResult {
    let payload = payload_of(512 * 1024);
    let expected_sha = sha256_hex(&payload);
    let received_headers = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
    let received_body = Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let rh = Arc::clone(&received_headers);
    let rb = Arc::clone(&received_body);

    let (target_addr, stop_target, target_handle) = spawn_raw_tcp_server(move |stream| {
        let rh = Arc::clone(&rh);
        let rb = Arc::clone(&rb);
        async move {
            let mut reader = BufReader::new(stream);
            if let Ok(Some(req)) = read_http_request(&mut reader).await {
                *rh.lock().await = req.headers;
                *rb.lock().await = req.body;
                let mut stream = reader.into_inner();
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
            }
        }
    })
    .await?;

    let (redir_addr, stop_redir, redir_handle) = spawn_raw_tcp_server(move |stream| async move {
        let mut reader = BufReader::new(stream);
        if read_http_request(&mut reader).await.ok().flatten().is_some() {
            let mut stream = reader.into_inner();
            let resp = format!(
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{target_addr}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        }
    })
    .await?;

    let mut harness = BridgeHarness::start(BridgeConfig {
        upload_retention_budget_bytes: 600 * 1024,
        ..BridgeConfig::default()
    })
    .await?;

    let req_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": req_id,
            "url": format!("http://{redir_addr}/start"),
            "method": "POST",
            "headers": {
                "authorization": "Bearer secret",
                "cookie": "sid=1",
                "origin": format!("http://{redir_addr}")
            },
            "hasBody": true,
            "bodyBytes": payload.len()
        }))
        .await?;

    match harness.next_frame().await? {
        OutboundFrame::UploadGrant { bytes, .. } => {
            assert_eq!(bytes, (payload.len() as u64).min(UPLOAD_CREDIT_BYTES));
        }
        other => return Err(format!("expected upload-grant, got {other:?}").into()),
    }

    // A second request exceeding the 600 KiB upload retention budget must be rejected with settled(failed).
    let over_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": over_id,
            "url": format!("http://{target_addr}/over"),
            "method": "POST",
            "headers": {},
            "hasBody": true,
            "bodyBytes": 200 * 1024
        }))
        .await?;
    match harness.next_frame().await? {
        OutboundFrame::Error {
            request_id, code, ..
        } => {
            assert_eq!(request_id, over_id);
            assert_eq!(code, "overloaded");
        }
        other => return Err(format!("expected overloaded error, got {other:?}").into()),
    }
    match harness.next_frame().await? {
        OutboundFrame::Settled {
            request_id,
            outcome,
            ..
        } => {
            assert_eq!(request_id, over_id);
            assert_eq!(outcome, Outcome::Failed);
        }
        other => return Err(format!("expected settled(failed), got {other:?}").into()),
    }

    let encoded = base64::engine::general_purpose::STANDARD.encode(&payload);
    assert!(payload.len() <= UPLOAD_CHUNK_BYTES);
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "upload-chunk",
            "requestId": req_id,
            "dataBase64": encoded
        }))
        .await?;
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "upload-end",
            "requestId": req_id
        }))
        .await?;

    let (status, _, body) = drive_download_to_end(&mut harness, &req_id).await?;
    assert_eq!(status, 200);
    assert_eq!(body, b"ok");
    assert_eq!(sha256_hex(&received_body.lock().await), expected_sha);
    let hdrs = received_headers.lock().await;
    assert!(!hdrs.contains_key("authorization"));
    assert!(!hdrs.contains_key("cookie"));
    assert!(!hdrs.contains_key("origin"));

    let stats = harness.query_stats(1, 2).await?;
    assert_eq!(stats.retained_upload_bytes, 0);
    assert_eq!(stats.reserved_upload_bytes, 0);
    assert_eq!(stats.upload_accounted_bytes, 0);
    assert_eq!(stats.rejected_requests, 1);

    harness.shutdown().await;
    let _ = stop_target.send(());
    let _ = stop_redir.send(());
    let _ = target_handle.await;
    let _ = redir_handle.await;
    Ok(())
}

#[tokio::test]
async fn pinned_tls_reuses_connection_refuses_swapped_cert_retries_stale_get_and_decompresses()
-> TestResult {
    let (acceptor_a, fp_a) = generate_test_cert_pair()?;
    let (acceptor_b, _fp_b) = generate_test_cert_pair()?;
    let active_acceptor = Arc::new(std::sync::Mutex::new(acceptor_a));
    let handshakes = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(AtomicUsize::new(0));

    let acc_srv = Arc::clone(&active_acceptor);
    let hs_srv = Arc::clone(&handshakes);
    let req_srv = Arc::clone(&requests);
    let (addr, stop_tx, srv_handle) = spawn_raw_tcp_server(move |stream| {
        let acc = acc_srv.lock().ok().map(|g| g.clone());
        let hs = Arc::clone(&hs_srv);
        let reqs = Arc::clone(&req_srv);
        async move {
            let Some(acc) = acc else { return };
            let Ok(tls) = acc.accept(stream).await else {
                return;
            };
            hs.fetch_add(1, Ordering::SeqCst);
            let mut reader = BufReader::new(tls);
            while let Ok(Some(req)) = read_http_request(&mut reader).await {
                let n = reqs.fetch_add(1, Ordering::SeqCst) + 1;
                let stream = reader.get_mut();
                match req.path.as_str() {
                    "/gzip" => {
                        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
                        let _ = enc.write_all(b"hello-gzip");
                        let gz = enc.finish().unwrap_or_default();
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                            gz.len()
                        );
                        let _ = stream.write_all(head.as_bytes()).await;
                        let _ = stream.write_all(&gz).await;
                    }
                    "/deflate" => {
                        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
                        let _ = enc.write_all(b"hello-deflate");
                        let df = enc.finish().unwrap_or_default();
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Encoding: deflate\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                            df.len()
                        );
                        let _ = stream.write_all(head.as_bytes()).await;
                        let _ = stream.write_all(&df).await;
                    }
                    "/br" => {
                        let mut out = Vec::new();
                        {
                            let mut enc = CompressorWriter::new(&mut out, 4096, 4, 22);
                            let _ = enc.write_all(b"hello-brotli");
                        }
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Encoding: br\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                            out.len()
                        );
                        let _ = stream.write_all(head.as_bytes()).await;
                        let _ = stream.write_all(&out).await;
                    }
                    "/redirect" => {
                        let _ = stream
                            .write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /gzip\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n")
                            .await;
                    }
                    _ => {
                        let body = format!("ok-{n}");
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(head.as_bytes()).await;
                    }
                }
            }
        }
    })
    .await?;

    let mut harness = BridgeHarness::start(BridgeConfig::default()).await?;

    // Two sequential pinned requests + gzip/deflate/br + redirect-not-followed all reuse 1 TLS handshake.
    for (path, expected_body) in [
        ("/one", b"ok-1".as_slice()),
        ("/gzip", b"hello-gzip".as_slice()),
        ("/deflate", b"hello-deflate".as_slice()),
        ("/br", b"hello-brotli".as_slice()),
    ] {
        let id = new_id();
        harness
            .send_json(json!({
                "v": PROTOCOL_VERSION,
                "kind": "open",
                "generation": 1,
                "senderId": 1,
                "requestId": id,
                "url": format!("https://{addr}{path}"),
                "method": "GET",
                "headers": {},
                "hasBody": false,
                "bodyBytes": 0,
                "certFingerprint": fp_a
            }))
            .await?;
        let (status, hdrs, body) = drive_download_to_end(&mut harness, &id).await?;
        assert_eq!(status, 200);
        assert_eq!(body, expected_body);
        if path != "/one" {
            assert!(
                !hdrs
                    .iter()
                    .any(|(k, _)| k == "content-encoding" || k == "content-length")
            );
        }
    }
    assert_eq!(handshakes.load(Ordering::SeqCst), 1);

    // Pinned requests must NOT follow redirects.
    let redir_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": redir_id,
            "url": format!("https://{addr}/redirect"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0,
            "certFingerprint": fp_a
        }))
        .await?;
    let (status, _, _) = drive_download_to_end(&mut harness, &redir_id).await?;
    assert_eq!(status, 307);

    // Force fresh handshake against swapped leaf cert -> must fail BEFORE sending HTTP bytes.
    if let Ok(mut guard) = active_acceptor.lock() {
        *guard = acceptor_b;
    }
    let before_reqs = requests.load(Ordering::SeqCst);
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "abort-all",
            "generation": 1
        }))
        .await?;
    tokio::time::sleep(Duration::from_millis(20)).await;

    let mismatch_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": mismatch_id,
            "url": format!("https://{addr}/swapped"),
            "method": "GET",
            "headers": { "authorization": "Bearer secret" },
            "hasBody": false,
            "bodyBytes": 0,
            "certFingerprint": fp_a
        }))
        .await?;
    let mut got_mismatch = false;
    let mut got_settled = false;
    while !(got_mismatch && got_settled) {
        match harness.next_frame().await? {
            OutboundFrame::Error {
                request_id, code, ..
            } if request_id == mismatch_id => {
                assert_eq!(code, "certificate_fingerprint_mismatch");
                got_mismatch = true;
            }
            OutboundFrame::Settled {
                request_id,
                outcome,
                ..
            } if request_id == mismatch_id => {
                assert_eq!(outcome, Outcome::Failed);
                got_settled = true;
            }
            _ => {}
        }
    }
    assert_eq!(requests.load(Ordering::SeqCst), before_reqs);

    harness.shutdown().await;
    let _ = stop_tx.send(());
    let _ = srv_handle.await;
    Ok(())
}

#[tokio::test]
async fn retries_stale_keep_alive_get_but_never_post() -> TestResult {
    let (acceptor, fp) = generate_test_cert_pair()?;
    let handshakes = Arc::new(AtomicUsize::new(0));
    let reused_drops = Arc::new(AtomicUsize::new(0));
    let responses = Arc::new(AtomicUsize::new(0));

    let hs_srv = Arc::clone(&handshakes);
    let drop_srv = Arc::clone(&reused_drops);
    let resp_srv = Arc::clone(&responses);
    let (addr, stop_tx, srv_handle) = spawn_raw_tcp_server(move |stream| {
        let acc = acceptor.clone();
        let hs = Arc::clone(&hs_srv);
        let drops = Arc::clone(&drop_srv);
        let resps = Arc::clone(&resp_srv);
        async move {
            let Ok(tls) = acc.accept(stream).await else {
                return;
            };
            hs.fetch_add(1, Ordering::SeqCst);
            let mut reader = BufReader::new(tls);
            if read_http_request(&mut reader)
                .await
                .ok()
                .flatten()
                .is_none()
            {
                return;
            }
            let n = resps.fetch_add(1, Ordering::SeqCst) + 1;
            let body = format!("ok-{n}");
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
                body.len()
            );
            let _ = reader.get_mut().write_all(head.as_bytes()).await;

            // Wait for second request on the same TLS socket, then drop immediately!
            let mut byte = [0u8; 1];
            if reader.read(&mut byte).await.unwrap_or(0) > 0 {
                drops.fetch_add(1, Ordering::SeqCst);
            }
        }
    })
    .await?;

    let mut harness = BridgeHarness::start(BridgeConfig::default()).await?;

    // 1. Prime keep-alive socket.
    let id1 = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": id1,
            "url": format!("https://{addr}/one"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0,
            "certFingerprint": fp
        }))
        .await?;
    let (_, _, b1) = drive_download_to_end(&mut harness, &id1).await?;
    assert_eq!(b1, b"ok-1");

    // 2. Safe GET hits dropped reused socket -> retries once on fresh socket and succeeds!
    let id2 = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": id2,
            "url": format!("https://{addr}/two"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0,
            "certFingerprint": fp
        }))
        .await?;
    let (_, _, b2) = drive_download_to_end(&mut harness, &id2).await?;
    assert_eq!(b2, b"ok-2");
    assert_eq!(reused_drops.load(Ordering::SeqCst), 1);
    assert_eq!(handshakes.load(Ordering::SeqCst), 2);

    // 3. Non-idempotent POST hits dropped reused socket -> must NOT retry!
    let id3 = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": id3,
            "url": format!("https://{addr}/post"),
            "method": "POST",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0,
            "certFingerprint": fp
        }))
        .await?;
    let mut got_err = false;
    let mut got_settled = false;
    while !(got_err && got_settled) {
        match harness.next_frame().await? {
            OutboundFrame::Error {
                request_id, code, ..
            } if request_id == id3 => {
                assert_eq!(code, "network");
                got_err = true;
            }
            OutboundFrame::Settled {
                request_id,
                outcome,
                ..
            } if request_id == id3 => {
                assert_eq!(outcome, Outcome::Failed);
                got_settled = true;
            }
            _ => {}
        }
    }
    assert_eq!(reused_drops.load(Ordering::SeqCst), 2);
    assert_eq!(handshakes.load(Ordering::SeqCst), 2);

    harness.shutdown().await;
    let _ = stop_tx.send(());
    let _ = srv_handle.await;
    Ok(())
}

#[tokio::test]
async fn cancels_aborts_window_and_times_out_stalled_requests() -> TestResult {
    let closed_count = Arc::new(AtomicUsize::new(0));
    let cc = Arc::clone(&closed_count);
    let (addr, stop_tx, srv_handle) = spawn_raw_tcp_server(move |stream| {
        let cc = Arc::clone(&cc);
        async move {
            let mut reader = BufReader::new(stream);
            if let Ok(Some(req)) = read_http_request(&mut reader).await {
                let mut stream = reader.into_inner();
                if req.path == "/stall-body" {
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nfirst")
                        .await;
                }
                let mut buf = [0u8; 16];
                while stream.read(&mut buf).await.unwrap_or(0) > 0 {}
                cc.fetch_add(1, Ordering::SeqCst);
            }
        }
    })
    .await?;

    // Cancel after head. The short limit below must not end this one first.
    let mut harness = BridgeHarness::start(BridgeConfig::default()).await?;
    let cancel_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 10,
            "requestId": cancel_id,
            "url": format!("http://{addr}/stall-body"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0
        }))
        .await?;
    loop {
        if matches!(
            harness.next_frame().await?,
            OutboundFrame::Head { ref request_id, .. } if request_id == &cancel_id
        ) {
            break;
        }
    }
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "cancel",
            "requestId": cancel_id
        }))
        .await?;
    loop {
        if matches!(
            harness.next_frame().await?,
            OutboundFrame::Settled { ref request_id, outcome: Outcome::Cancelled, .. } if request_id == &cancel_id
        ) {
            break;
        }
    }

    let stats = harness.query_stats(1, 3).await?;
    assert_eq!(stats.active_requests, 0);
    assert_eq!(stats.cancelled_requests, 1);
    assert_eq!(stats.timed_out_requests, 0);
    harness.shutdown().await;

    // Timeout before head.
    let mut harness = BridgeHarness::start(BridgeConfig {
        timeout_ms: 80,
        ..BridgeConfig::default()
    })
    .await?;
    let timeout_id = new_id();
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 11,
            "requestId": timeout_id,
            "url": format!("http://{addr}/stall-head"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0
        }))
        .await?;
    let mut got_timeout = false;
    let mut got_settled = false;
    while !(got_timeout && got_settled) {
        match harness.next_frame().await? {
            OutboundFrame::Error {
                request_id,
                code,
                message,
                ..
            } if request_id == timeout_id => {
                assert_eq!(code, "timeout");
                assert_eq!(message, "Remote request timed out after 80ms.");
                got_timeout = true;
            }
            OutboundFrame::Settled {
                request_id,
                outcome,
                ..
            } if request_id == timeout_id => {
                assert_eq!(outcome, Outcome::Failed);
                got_settled = true;
            }
            _ => {}
        }
    }

    let close_deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    while closed_count.load(Ordering::SeqCst) < 2 && tokio::time::Instant::now() < close_deadline {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(closed_count.load(Ordering::SeqCst), 2);
    let stats = harness.query_stats(1, 3).await?;
    assert_eq!(stats.active_requests, 0);
    assert_eq!(stats.cancelled_requests, 0);
    assert_eq!(stats.timed_out_requests, 1);

    harness.shutdown().await;
    let _ = stop_tx.send(());
    let _ = srv_handle.await;
    Ok(())
}

#[tokio::test]
async fn duplicate_request_id_and_invalid_descriptor_accounting() -> TestResult {
    let (addr, stop_tx, srv_handle) = spawn_raw_tcp_server(move |stream| async move {
        let mut reader = BufReader::new(stream);
        let _ = read_http_request(&mut reader).await;
        let mut buf = [0u8; 16];
        let mut stream = reader.into_inner();
        let _ = stream.read(&mut buf).await;
    })
    .await?;

    let mut harness = BridgeHarness::start(BridgeConfig::default()).await?;

    // Invalid descriptor (extra unknown field `body`).
    harness
        .send_json(json!({
            "v": PROTOCOL_VERSION,
            "kind": "open",
            "generation": 1,
            "senderId": 1,
            "requestId": new_id(),
            "url": format!("http://{addr}/x"),
            "method": "GET",
            "headers": {},
            "hasBody": false,
            "bodyBytes": 0,
            "body": "unexpected"
        }))
        .await?;

    let dup_id = new_id();
    for _ in 0..2 {
        harness
            .send_json(json!({
                "v": PROTOCOL_VERSION,
                "kind": "open",
                "generation": 1,
                "senderId": 1,
                "requestId": dup_id,
                "url": format!("http://{addr}/dup"),
                "method": "GET",
                "headers": {},
                "hasBody": false,
                "bodyBytes": 0
            }))
            .await?;
    }

    match harness.next_frame().await? {
        OutboundFrame::Error {
            request_id, code, ..
        } => {
            assert_eq!(request_id, dup_id);
            assert_eq!(code, "protocol");
        }
        other => {
            return Err(format!("expected protocol error for duplicate id, got {other:?}").into());
        }
    }

    // No `settled` may be emitted for duplicate id.
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert!(harness.out_rx.try_recv().is_err());

    let stats = harness.query_stats(1, 1).await?;
    assert_eq!(stats.protocol_violations, 1);
    assert_eq!(stats.rejected_requests, 1);
    assert_eq!(stats.active_requests, 1);

    harness.shutdown().await;
    let _ = stop_tx.send(());
    let _ = srv_handle.await;
    Ok(())
}
