//! Loads configured remote TLS files inside the managed host, computes the
//! leaf certificate fingerprint used by pairing and mDNS, and probes a TLS
//! endpoint's presented leaf certificate fingerprint for pinning.

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime, pem::PemObject};
use rustls::{ClientConfig, DigitallySignedStruct, Error as TlsError, SignatureScheme};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpStream, lookup_host};
use tokio::task::JoinSet;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use url::{Host, Url};
use webpki::EndEntityCert;

const CERT_ENV: &str = "PORACODE_REMOTE_TLS_CERT";
const KEY_ENV: &str = "PORACODE_REMOTE_TLS_KEY";
const MAX_TLS_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_STDIO_REQUEST_BYTES: u64 = 64 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS: u64 = 5_000;
const MAX_PROBE_TIMEOUT_MS: u64 = 30_000;

pub fn dispatch(_root: &Path, op: &str, params: &Value) -> Result<Value, String> {
    match op {
        "host.tls.load" => load(params),
        "host.tls.probe" => probe_dispatch(params),
        "host.tls.fingerprint" => fingerprint_dispatch(params),
        other => Err(format!("unsupported managed TLS operation: {other}")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProbeRequest {
    url: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FingerprintRequest {
    pem: String,
}

enum StdioTlsOp {
    Probe(ProbeRequest),
    Fingerprint(FingerprintRequest),
}

fn parse_stdio_request(input: &[u8]) -> Option<StdioTlsOp> {
    let mut map = serde_json::from_slice::<serde_json::Map<String, Value>>(input).ok()?;
    let op = match map.remove("op") {
        None => "probe".to_owned(),
        Some(Value::String(op)) => op,
        Some(_) => return None,
    };
    let rest = Value::Object(map);
    match op.as_str() {
        "probe" => serde_json::from_value::<ProbeRequest>(rest)
            .ok()
            .map(StdioTlsOp::Probe),
        "fingerprint" => serde_json::from_value::<FingerprintRequest>(rest)
            .ok()
            .map(StdioTlsOp::Fingerprint),
        _ => None,
    }
}

fn handle_stdio_request(input: &[u8]) -> Value {
    if input.len() as u64 > MAX_STDIO_REQUEST_BYTES {
        return json!({ "ok": false, "error": "invalid-request" });
    }
    match parse_stdio_request(input) {
        Some(StdioTlsOp::Probe(request)) => {
            let timeout_ms = request
                .timeout_ms
                .unwrap_or(DEFAULT_PROBE_TIMEOUT_MS)
                .clamp(1, MAX_PROBE_TIMEOUT_MS);
            let fingerprint = probe_certificate_fingerprint(&request.url, timeout_ms);
            json!({ "ok": true, "fingerprint": fingerprint })
        }
        Some(StdioTlsOp::Fingerprint(request)) => match fingerprint_certificate_pem(&request.pem) {
            Ok(fingerprint) => json!({ "ok": true, "fingerprint": fingerprint }),
            Err(_) => json!({ "ok": false, "error": "invalid-certificate" }),
        },
        None => json!({ "ok": false, "error": "invalid-request" }),
    }
}

/// Bounded one-shot stdio helper (`--tls-probe-stdio`) for observing a remote
/// HTTPS listener's leaf certificate SHA-256 fingerprint or hashing a PEM leaf
/// certificate without relying on Node TLS/crypto.
pub fn serve_probe() -> Result<(), String> {
    let mut input = Vec::with_capacity(512);
    io::stdin()
        .lock()
        .take(MAX_STDIO_REQUEST_BYTES + 1)
        .read_to_end(&mut input)
        .map_err(|_| "unable to read TLS probe request".to_owned())?;
    let reply = handle_stdio_request(&input);
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &reply)
        .map_err(|_| "unable to encode TLS probe response".to_owned())?;
    stdout
        .write_all(b"\n")
        .and_then(|()| stdout.flush())
        .map_err(|_| "unable to write TLS probe response".to_owned())
}

fn probe_dispatch(params: &Value) -> Result<Value, String> {
    let request: ProbeRequest =
        serde_json::from_value(params.clone()).map_err(|_| "invalid TLS probe request")?;
    let timeout_ms = request
        .timeout_ms
        .unwrap_or(DEFAULT_PROBE_TIMEOUT_MS)
        .clamp(1, MAX_PROBE_TIMEOUT_MS);
    Ok(json!({
        "fingerprint": probe_certificate_fingerprint(&request.url, timeout_ms)
    }))
}

fn fingerprint_dispatch(params: &Value) -> Result<Value, String> {
    let request: FingerprintRequest =
        serde_json::from_value(params.clone()).map_err(|_| "invalid TLS fingerprint request")?;
    let fingerprint = fingerprint_certificate_pem(&request.pem)?;
    Ok(json!({ "fingerprint": fingerprint }))
}

fn fingerprint_certificate_pem(pem: &str) -> Result<String, String> {
    let trimmed = pem.trim();
    if trimmed.is_empty() {
        return Err("missing PEM certificate".to_owned());
    }
    let certificate = CertificateDer::from_pem_slice(trimmed.as_bytes())
        .map_err(|_| "not a parsable PEM certificate".to_owned())?;
    EndEntityCert::try_from(&certificate)
        .map_err(|_| "not a parsable X.509 certificate".to_owned())?;
    Ok(certificate_fingerprint(certificate.as_ref()))
}

#[derive(Debug)]
struct LeafCertRecorder {
    leaf_fingerprint: Arc<Mutex<Option<String>>>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for LeafCertRecorder {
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
        let digest = certificate_fingerprint(end_entity.as_ref());
        *self
            .leaf_fingerprint
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(digest);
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

/// Observe the leaf certificate SHA-256 hex fingerprint presented by an HTTPS
/// endpoint. Returns `None` for non-HTTPS URLs, malformed endpoints, or
/// transport/handshake failures so outages never read as fingerprint mismatches.
pub fn probe_certificate_fingerprint(raw_url: &str, timeout_ms: u64) -> Option<String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    runtime.block_on(probe_certificate_fingerprint_async(raw_url, timeout_ms))
}

/// The relay bridge connects only to our own bound listener. Verify the
/// presented leaf against the in-memory listener fingerprint before allowing
/// any application bytes, including forwarded credentials, onto the stream.
pub fn pinned_local_stream(
    mut socket: std::net::TcpStream,
    expected: &str,
) -> io::Result<rustls::StreamOwned<rustls::ClientConnection, std::net::TcpStream>> {
    let observed = Arc::new(Mutex::new(None));
    let config = recording_client(Arc::clone(&observed)).map_err(io::Error::other)?;
    let server = ServerName::IpAddress(socket.peer_addr()?.ip().into());
    let mut session =
        rustls::ClientConnection::new(Arc::new(config), server).map_err(io::Error::other)?;
    while session.is_handshaking() {
        session.complete_io(&mut socket)?;
    }
    if observed
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_deref()
        != Some(expected)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local TLS certificate mismatch",
        ));
    }
    Ok(rustls::StreamOwned::new(session, socket))
}

fn recording_client(observed: Arc<Mutex<Option<String>>>) -> Result<ClientConfig, TlsError> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = Arc::new(LeafCertRecorder {
        leaf_fingerprint: observed,
        provider: Arc::clone(&provider),
    });
    Ok(ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth())
}

async fn probe_certificate_fingerprint_async(raw_url: &str, timeout_ms: u64) -> Option<String> {
    let url = Url::parse(raw_url).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let port = url.port_or_known_default().filter(|port| *port > 0)?;
    let host = url.host()?;

    let observed = Arc::new(Mutex::new(None));
    let config = recording_client(Arc::clone(&observed)).ok()?;
    let connector = TlsConnector::from(Arc::new(config));

    let server_name = match host {
        Host::Domain(domain) => ServerName::try_from(domain.to_owned()).ok()?,
        Host::Ipv4(ipv4) => ServerName::IpAddress(ipv4.into()),
        Host::Ipv6(ipv6) => ServerName::IpAddress(ipv6.into()),
    };

    let deadline = Duration::from_millis(timeout_ms.clamp(1, MAX_PROBE_TIMEOUT_MS));
    let handshake = async {
        let stream = match host {
            Host::Domain(domain) => connect_domain(domain, port).await?,
            Host::Ipv4(ipv4) => TcpStream::connect(SocketAddr::from((ipv4, port)))
                .await
                .ok()?,
            Host::Ipv6(ipv6) => TcpStream::connect(SocketAddr::from((ipv6, port)))
                .await
                .ok()?,
        };
        connector.connect(server_name, stream).await.ok()?;
        observed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    };

    timeout(deadline, handshake).await.ok().flatten()
}

async fn connect_domain(domain: &str, port: u16) -> Option<TcpStream> {
    let addrs: Vec<SocketAddr> = lookup_host((domain, port)).await.ok()?.take(8).collect();
    let mut set = JoinSet::new();
    for addr in addrs {
        set.spawn(TcpStream::connect(addr));
    }
    while let Some(joined) = set.join_next().await {
        if let Ok(Ok(stream)) = joined {
            set.abort_all();
            return Some(stream);
        }
    }
    None
}

fn load(params: &Value) -> Result<Value, String> {
    let cert_path = params
        .get("certPath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key_path = params
        .get("keyPath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if cert_path.is_empty() && key_path.is_empty() {
        return Ok(Value::Null);
    }
    if cert_path.is_empty() || key_path.is_empty() {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {CERT_ENV} and {KEY_ENV} must be set together. Refusing to start plaintext instead."
        ));
    }
    let cert_file = std::path::PathBuf::from(cert_path);
    let key_file = std::path::PathBuf::from(key_path);
    if !cert_file.is_file() {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {CERT_ENV} points to a missing file ({cert_path}). Refusing to start plaintext instead."
        ));
    }
    if !key_file.is_file() {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {KEY_ENV} points to a missing file ({key_path}). Refusing to start plaintext instead."
        ));
    }
    let cert = read_bounded_text(&cert_file, CERT_ENV, cert_path)?;
    read_bounded_text(&key_file, KEY_ENV, key_path)?;
    let certificate = CertificateDer::from_pem_slice(cert.as_bytes()).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {CERT_ENV} is not a parsable PEM certificate.")
    })?;
    EndEntityCert::try_from(&certificate).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {CERT_ENV} is not a parsable PEM certificate.")
    })?;
    let fingerprint = certificate_fingerprint(certificate.as_ref());
    Ok(json!({
        "fingerprint": fingerprint,
        "certPath": cert_path,
        "keyPath": key_path,
    }))
}

/// Build a `rustls::ServerConfig` from the same configured paths used by `load`.
/// `fingerprint` is mandatory and binds this read to the earlier managed
/// material projection, so certificate rotation between those operations fails
/// startup instead of publishing a stale fingerprint for a new leaf.
pub fn server_config(payload: &Value) -> Result<Arc<rustls::ServerConfig>, String> {
    let cert_path = payload
        .get("certPath")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| format!("{CERT_ENV} is required for TLS termination."))?;
    let key_path = payload
        .get("keyPath")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| format!("{KEY_ENV} is required for TLS termination."))?;
    let expected = payload
        .get("fingerprint")
        .and_then(Value::as_str)
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or_else(|| "A canonical TLS leaf fingerprint is required.".to_owned())?;

    let cert_path = Path::new(cert_path.trim());
    let key_path = Path::new(key_path.trim());
    let cert = read_bounded_text(cert_path, CERT_ENV, &cert_path.to_string_lossy())?;
    let key = read_bounded_text(key_path, KEY_ENV, &key_path.to_string_lossy())?;
    let certificates: Vec<CertificateDer<'static>> =
        CertificateDer::pem_slice_iter(cert.as_bytes())
            .collect::<Result<_, _>>()
            .map_err(|_| format!("{CERT_ENV} is not a parsable PEM certificate chain."))?;
    let leaf = certificates
        .first()
        .ok_or_else(|| format!("{CERT_ENV} contains no PEM certificates."))?;
    EndEntityCert::try_from(leaf)
        .map_err(|_| format!("{CERT_ENV} is not a parsable X.509 certificate."))?;
    if certificate_fingerprint(leaf.as_ref()) != expected {
        return Err("Remote TLS certificate changed after managed material loading; reload TLS material before listener startup.".to_owned());
    }
    let private_key = PrivateKeyDer::from_pem_slice(key.as_bytes())
        .map_err(|_| format!("{KEY_ENV} is not a parsable PEM private key."))?;

    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|_| "Unable to configure TLS protocol versions.".to_owned())?
        .with_no_client_auth()
        .with_single_cert(certificates, private_key)
        .map_err(|_| {
            "The configured TLS certificate and private key cannot be used together.".to_owned()
        })?;
    Ok(Arc::new(config))
}

/// Build the listener acceptor from the same configured paths used by `load`.
pub fn acceptor(payload: &Value) -> Result<tokio_rustls::TlsAcceptor, String> {
    server_config(payload).map(tokio_rustls::TlsAcceptor::from)
}

fn certificate_fingerprint(der: &[u8]) -> String {
    Sha256::digest(der)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn read_bounded_text(path: &Path, env_name: &str, display_path: &str) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {env_name} could not be read ({display_path}).")
    })?;
    let mut bytes = Vec::new();
    file.take(MAX_TLS_FILE_BYTES + 1).read_to_end(&mut bytes).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {env_name} could not be read ({display_path}).")
    })?;
    if bytes.len() as u64 > MAX_TLS_FILE_BYTES {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {env_name} exceeds the 4 MiB file limit ({display_path})."
        ));
    }
    String::from_utf8(bytes).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {env_name} is not valid UTF-8 ({display_path}).")
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
    use base64::Engine;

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

    fn generate_test_cert_pair() -> (String, String, String) {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
            .expect("generate pkcs8");
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref())
            .expect("parse pkcs8");

        // ECDSA with SHA-256 OID 1.2.840.10045.4.3.2 + NULL
        let sig_alg = der_seq(&[
            &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02],
            &[0x05, 0x00],
        ]);
        // CN=localhost
        let cn = der_seq(&[
            &[0x06, 0x03, 0x55, 0x04, 0x03],
            &der_tlv(0x0c, b"localhost"),
        ]);
        let name = der_seq(&[&der_tlv(0x31, &cn)]);
        // Validity 2020..2099
        let validity = der_seq(&[
            &der_tlv(0x17, b"200101000000Z"),
            &der_tlv(0x18, b"20990101000000Z"),
        ]);
        // SubjectPublicKeyInfo for uncompressed P-256 point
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
        let sig = pair.sign(&rng, &tbs).expect("sign tbs");
        let mut sig_bitstring = vec![0x00];
        sig_bitstring.extend_from_slice(sig.as_ref());
        let cert_der = der_seq(&[&tbs, &sig_alg, &der_tlv(0x03, &sig_bitstring)]);

        let fp = certificate_fingerprint(&cert_der);
        (
            pem_wrap("CERTIFICATE", &cert_der),
            pem_wrap("PRIVATE KEY", pkcs8.as_ref()),
            fp,
        )
    }

    #[test]
    fn no_configuration_is_plaintext_but_partial_configuration_fails_closed() {
        assert!(load(&json!({})).is_ok_and(|value| value.is_null()));
        assert!(load(&json!({"certPath":"cert.pem"})).is_err_and(|e| e.contains(KEY_ENV)));
        assert!(load(&json!({"keyPath":"key.pem"})).is_err_and(|e| e.contains(CERT_ENV)));
    }

    #[test]
    fn missing_files_and_malformed_certificates_are_reported_without_contents()
    -> std::io::Result<()> {
        assert!(
            load(&json!({"certPath":"/no/cert","keyPath":"/no/key"}))
                .is_err_and(|e| e.contains("missing file"))
        );
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let cert = dir.join("cert.pem");
        let key = dir.join("key.pem");
        assert!(
            std::fs::write(
                &cert,
                "-----BEGIN CERTIFICATE-----\nnot cert\n-----END CERTIFICATE-----"
            )
            .is_ok()
        );
        assert!(std::fs::write(&key, "private data").is_ok());
        assert!(
            load(&json!({"certPath":cert,"keyPath":key})).is_err_and(|error| {
                error.contains("not a parsable PEM certificate") && !error.contains("private data")
            })
        );
        Ok(())
    }

    #[test]
    fn probes_self_signed_tls_server_and_returns_none_on_non_tls_or_http() -> std::io::Result<()> {
        let temp = tempfile::tempdir()?;
        let cert_path = temp.path().join("cert.pem");
        let key_path = temp.path().join("key.pem");
        let (cert_pem, key_pem, expected_fp) = generate_test_cert_pair();
        std::fs::write(&cert_path, cert_pem)?;
        std::fs::write(&key_path, key_pem)?;

        let loaded = load(&json!({"certPath": cert_path, "keyPath": key_path}))
            .expect("load generated cert");
        assert_eq!(loaded["fingerprint"], expected_fp);
        let tls_acceptor = acceptor(&loaded).expect("build tls acceptor");

        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;

        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let server_handle = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("server runtime");
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(listener).expect("tokio listener");
                loop {
                    tokio::select! {
                        _ = &mut stop_rx => break,
                        accepted = listener.accept() => {
                            if let Ok((stream, _)) = accepted {
                                let acc = tls_acceptor.clone();
                                tokio::spawn(async move {
                                    let _ = acc.accept(stream).await;
                                });
                            }
                        }
                    }
                }
            });
        });

        let local = || -> io::Result<std::net::TcpStream> {
            let socket = std::net::TcpStream::connect(("127.0.0.1", port))?;
            socket.set_read_timeout(Some(Duration::from_secs(2)))?;
            socket.set_write_timeout(Some(Duration::from_secs(2)))?;
            Ok(socket)
        };
        let _ = pinned_local_stream(local()?, &expected_fp)?;
        assert!(
            pinned_local_stream(local()?, &"0".repeat(64))
                .is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied)
        );

        let ip_url = format!("https://127.0.0.1:{port}/");
        let host_url = format!("https://localhost:{port}/");
        assert_eq!(
            probe_certificate_fingerprint(&ip_url, 2_000).as_deref(),
            Some(expected_fp.as_str())
        );
        assert_eq!(
            probe_certificate_fingerprint(&host_url, 2_000).as_deref(),
            Some(expected_fp.as_str())
        );
        assert_eq!(
            probe_certificate_fingerprint(&format!("http://127.0.0.1:{port}/"), 2_000),
            None
        );
        assert_eq!(probe_certificate_fingerprint("not-a-url", 2_000), None);

        let _ = stop_tx.send(());
        let _ = server_handle.join();

        // Closed port returns None instead of throwing.
        assert_eq!(probe_certificate_fingerprint(&ip_url, 500), None);
        Ok(())
    }

    #[test]
    fn stdio_request_computes_pem_fingerprint_and_rejects_invalid_requests() {
        let (cert_pem, key_pem, expected_fp) = generate_test_cert_pair();

        let reply = handle_stdio_request(
            serde_json::to_vec(&json!({ "op": "fingerprint", "pem": cert_pem }))
                .expect("encode request")
                .as_slice(),
        );
        assert_eq!(reply, json!({ "ok": true, "fingerprint": expected_fp }));

        let dispatched = dispatch(
            Path::new("."),
            "host.tls.fingerprint",
            &json!({ "pem": cert_pem }),
        )
        .expect("dispatch fingerprint");
        assert_eq!(dispatched, json!({ "fingerprint": expected_fp }));

        assert_eq!(
            handle_stdio_request(br#"{"op":"fingerprint","pem":"not-a-cert"}"#),
            json!({ "ok": false, "error": "invalid-certificate" })
        );
        assert_eq!(
            handle_stdio_request(
                serde_json::to_vec(&json!({ "op": "fingerprint", "pem": key_pem }))
                    .expect("encode key request")
                    .as_slice(),
            ),
            json!({ "ok": false, "error": "invalid-certificate" })
        );
        assert_eq!(
            handle_stdio_request(br#"{"op":"fingerprint","pem":"x","extra":true}"#),
            json!({ "ok": false, "error": "invalid-request" })
        );
        assert_eq!(
            handle_stdio_request(br#"{"op":"unknown"}"#),
            json!({ "ok": false, "error": "invalid-request" })
        );
        assert_eq!(
            handle_stdio_request(&vec![b' '; (MAX_STDIO_REQUEST_BYTES + 1) as usize]),
            json!({ "ok": false, "error": "invalid-request" })
        );
        assert_eq!(
            handle_stdio_request(br#"{"url":"http://127.0.0.1:80/"}"#),
            json!({ "ok": true, "fingerprint": null })
        );
        assert_eq!(
            handle_stdio_request(br#"{"op":"probe","url":"http://127.0.0.1:80/"}"#),
            json!({ "ok": true, "fingerprint": null })
        );
    }
}
