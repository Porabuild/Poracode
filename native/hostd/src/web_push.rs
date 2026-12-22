//! Full WebPush VAPID key management, RFC 8292 ES256 JWT signing,
//! RFC 8291 / RFC 8188 `aes128gcm` payload encryption, HTTP push delivery with
//! `404`/`410` subscription pruning, and the [`PushCoordinator`] event pump.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_lc_rs::aead::{AES_128_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use aws_lc_rs::agreement::{ECDH_P256, EphemeralPrivateKey, UnparsedPublicKey, agree_ephemeral};
use aws_lc_rs::hkdf::{self, HKDF_SHA256};
use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::managed_push;
use crate::settings_authority::{SettingsAuthority, read_compat_shared_object};

const VAPID_FILE_NAME: &str = "web-push-vapid.json";
const VAPID_FORMAT_VERSION: u64 = 1;
const DEFAULT_VAPID_SUBJECT: &str = "mailto:push@poracode.com";
const DEFAULT_PUSH_GATEWAY_URL: &str = "https://poracode.com/api/push";
const DEFAULT_TTL_SECS: &str = "86400";
const VAPID_JWT_EXPIRY_SECS: u64 = 12 * 3600;
const GENERIC_ALERT_TITLE: &str = "Poracode";
const RECORD_SIZE_BYTES: u32 = 4096;

#[derive(Clone)]
struct HkdfOutputLen(usize);

impl hkdf::KeyType for HkdfOutputLen {
    fn len(&self) -> usize {
        self.0
    }
}

/// Persistent VAPID P-256 keypair stored under `<base_dir>/web-push-vapid.json`.
#[derive(Clone)]
pub struct VapidKeys {
    pkcs8_der: Vec<u8>,
    pub public_key_b64u: String,
    pub subject: String,
}

impl VapidKeys {
    pub fn load_or_create(base_dir: &Path) -> Result<Self, String> {
        let path = base_dir.join(VAPID_FILE_NAME);
        if let Ok(raw) = std::fs::read_to_string(&path)
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && val.get("formatVersion").and_then(Value::as_u64) == Some(VAPID_FORMAT_VERSION)
            && let Some(pkcs8_b64) = val.get("pkcs8DerBase64").and_then(Value::as_str)
            && let Ok(pkcs8_der) = STANDARD.decode(pkcs8_b64)
            && let Ok(pair) = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8_der)
        {
            let pub_bytes = pair.public_key().as_ref();
            let public_key_b64u = URL_SAFE_NO_PAD.encode(pub_bytes);
            let subject = val
                .get("subject")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(DEFAULT_VAPID_SUBJECT)
                .to_owned();
            return Ok(Self {
                pkcs8_der,
                public_key_b64u,
                subject,
            });
        }

        let rng = SystemRandom::new();
        let pkcs8_doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| "Failed generating P-256 VAPID keypair".to_owned())?;
        let pkcs8_der = pkcs8_doc.as_ref().to_vec();
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8_der)
            .map_err(|_| "Failed loading generated P-256 VAPID keypair".to_owned())?;
        let public_key_b64u = URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());

        let record = json!({
            "formatVersion": VAPID_FORMAT_VERSION,
            "subject": DEFAULT_VAPID_SUBJECT,
            "publicKeyBase64Url": public_key_b64u,
            "pkcs8DerBase64": STANDARD.encode(&pkcs8_der),
        });
        let text = serde_json::to_string_pretty(&record).map_err(|e| e.to_string())? + "\n";
        crate::private_file::replace(&path, &text).map_err(|e| e.to_string())?;

        Ok(Self {
            pkcs8_der,
            public_key_b64u,
            subject: DEFAULT_VAPID_SUBJECT.to_owned(),
        })
    }

    pub fn sign_vapid_jwt(&self, audience: &str, exp_unix_secs: u64) -> Result<String, String> {
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &self.pkcs8_der)
            .map_err(|_| "Invalid VAPID P-256 private key".to_owned())?;
        let header_json = serde_json::to_vec(&json!({ "typ": "JWT", "alg": "ES256" }))
            .map_err(|e| e.to_string())?;
        let claims_json = serde_json::to_vec(&json!({
            "aud": audience,
            "exp": exp_unix_secs,
            "sub": self.subject,
        }))
        .map_err(|e| e.to_string())?;
        let signing_input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(&header_json),
            URL_SAFE_NO_PAD.encode(&claims_json)
        );
        let rng = SystemRandom::new();
        let sig = pair
            .sign(&rng, signing_input.as_bytes())
            .map_err(|_| "Failed signing VAPID JWT".to_owned())?;
        Ok(format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(sig.as_ref())
        ))
    }
}

pub fn ensure_vapid_public_key(base_dir: &Path) -> Result<String, String> {
    Ok(VapidKeys::load_or_create(base_dir)?.public_key_b64u)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendOutcome {
    pub ok: bool,
    pub status: u16,
    pub unregistered: bool,
}

fn decode_b64_flexible(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim().trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| URL_SAFE.decode(trimmed))
        .or_else(|_| STANDARD.decode(raw.trim()))
        .map_err(|_| "Invalid base64url key material in WebPush subscription".to_owned())
}

fn hkdf_expand_fixed(prk: &hkdf::Prk, info: &[u8], out_len: usize) -> Result<Vec<u8>, String> {
    let info_slices = [info];
    let okm = prk
        .expand(&info_slices, HkdfOutputLen(out_len))
        .map_err(|_| "HKDF expand failed".to_owned())?;
    let mut out = vec![0u8; out_len];
    okm.fill(&mut out)
        .map_err(|_| "HKDF fill failed".to_owned())?;
    Ok(out)
}

/// Encrypt a WebPush payload per RFC 8291 + RFC 8188 (`aes128gcm`).
pub fn encrypt_web_push_aes128gcm(subscription: &Value, payload: &[u8]) -> Result<Vec<u8>, String> {
    let p256dh_b64 = subscription
        .pointer("/keys/p256dh")
        .and_then(Value::as_str)
        .ok_or_else(|| "WebPush subscription missing keys.p256dh".to_owned())?;
    let auth_b64 = subscription
        .pointer("/keys/auth")
        .and_then(Value::as_str)
        .ok_or_else(|| "WebPush subscription missing keys.auth".to_owned())?;

    let ua_pub = decode_b64_flexible(p256dh_b64)?;
    if ua_pub.len() != 65 || ua_pub.first() != Some(&0x04) {
        return Err(
            "WebPush subscription p256dh must be a 65-byte uncompressed P-256 point".into(),
        );
    }
    let auth_secret = decode_b64_flexible(auth_b64)?;
    if auth_secret.len() != 16 {
        return Err("WebPush subscription auth secret must be 16 bytes".to_owned());
    }

    let rng = SystemRandom::new();
    let as_priv = EphemeralPrivateKey::generate(&ECDH_P256, &rng)
        .map_err(|_| "Failed generating ephemeral P-256 ECDH key".to_owned())?;
    let as_pub = as_priv
        .compute_public_key()
        .map_err(|_| "Failed computing ephemeral P-256 public key".to_owned())?;
    let as_pub_bytes = as_pub.as_ref();
    if as_pub_bytes.len() != 65 {
        return Err("Unexpected ephemeral P-256 public key length".to_owned());
    }

    let ecdh_secret = agree_ephemeral(
        as_priv,
        UnparsedPublicKey::new(&ECDH_P256, &ua_pub),
        (),
        |shared| Ok(shared.to_vec()),
    )
    .map_err(|_| "P-256 ECDH agreement failed".to_owned())?;

    // RFC 8291 Section 3.3:
    // PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
    // key_info = "WebPush: info\0" || ua_public || as_public
    // IKM = HKDF-Expand(PRK_key, key_info, 32)
    let prk_key = hkdf::Salt::new(HKDF_SHA256, &auth_secret).extract(&ecdh_secret);
    let mut key_info = Vec::with_capacity(14 + ua_pub.len() + as_pub_bytes.len());
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(&ua_pub);
    key_info.extend_from_slice(as_pub_bytes);
    let ikm = hkdf_expand_fixed(&prk_key, &key_info, 32)?;

    // RFC 8291 Section 3.4: salt + CEK + Nonce
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|e| format!("Failed generating WebPush salt: {e}"))?;
    let prk = hkdf::Salt::new(HKDF_SHA256, &salt).extract(&ikm);
    let cek = hkdf_expand_fixed(&prk, b"Content-Encoding: aes128gcm\0", 16)?;
    let nonce_vec = hkdf_expand_fixed(&prk, b"Content-Encoding: nonce\0", 12)?;
    let nonce: [u8; 12] = nonce_vec
        .try_into()
        .map_err(|_| "Invalid WebPush nonce length".to_owned())?;

    // RFC 8188 single-record encryption with delimiter 0x02.
    let mut record_buf = Vec::with_capacity(payload.len() + 1 + 16);
    record_buf.extend_from_slice(payload);
    record_buf.push(0x02);
    let unbound = UnboundKey::new(&AES_128_GCM, &cek)
        .map_err(|_| "Failed initializing AES-128-GCM key".to_owned())?;
    let sealing_key = LessSafeKey::new(unbound);
    sealing_key
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::empty(),
            &mut record_buf,
        )
        .map_err(|_| "AES-128-GCM encryption failed".to_owned())?;

    // 86-byte aes128gcm header: salt(16) || rs(4) || idlen(1) || keyid(65)
    let mut out = Vec::with_capacity(86 + record_buf.len());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&RECORD_SIZE_BYTES.to_be_bytes());
    out.push(65);
    out.extend_from_slice(as_pub_bytes);
    out.extend_from_slice(&record_buf);
    Ok(out)
}

pub fn endpoint_audience(endpoint: &str) -> Result<String, String> {
    let url = Url::parse(endpoint).map_err(|_| "Invalid WebPush endpoint URL".to_owned())?;
    let host = url
        .host_str()
        .ok_or_else(|| "WebPush endpoint missing host".to_owned())?;
    let scheme = url.scheme();
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("Invalid WebPush endpoint authority".to_owned());
    }
    let private = match url.host() {
        Some(url::Host::Ipv4(ip)) => {
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_broadcast()
                || ip.is_multicast()
                || ip.octets()[0] == 0
                || ip.octets()[0] >= 240
                || (ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1]))
        }
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_multicast()
                || (ip.segments()[0] & 0xfe00) == 0xfc00
                || (ip.segments()[0] & 0xffc0) == 0xfe80
                || ip.to_ipv4_mapped().is_some()
        }
        Some(url::Host::Domain(domain)) => {
            domain == "localhost"
                || domain.ends_with(".localhost")
                || domain.ends_with(".local")
                || domain.ends_with(".internal")
        }
        None => true,
    };
    #[cfg(not(test))]
    if private {
        return Err("Private WebPush endpoint is not allowed".to_owned());
    }
    #[cfg(test)]
    if private && !(scheme == "http" && (host == "127.0.0.1" || host == "localhost")) {
        return Err("Private WebPush endpoint is not allowed".to_owned());
    }
    if scheme == "https" {
        if let Some(port) = url.port() {
            return Ok(format!("https://{host}:{port}"));
        }
        return Ok(format!("https://{host}"));
    }
    #[cfg(test)]
    if scheme == "http" && (host == "127.0.0.1" || host == "localhost") {
        if let Some(port) = url.port() {
            return Ok(format!("http://{host}:{port}"));
        }
        return Ok(format!("http://{host}"));
    }
    Err("WebPush endpoint must use https://".to_owned())
}

pub fn send_web_push_request(
    vapid: &VapidKeys,
    http_agent: &ureq::Agent,
    subscription: &Value,
    payload_bytes: &[u8],
    urgency: &str,
    topic: Option<&str>,
) -> SendOutcome {
    let Some(endpoint) = subscription.get("endpoint").and_then(Value::as_str) else {
        return SendOutcome {
            ok: false,
            status: 0,
            unregistered: false,
        };
    };
    let Ok(audience) = endpoint_audience(endpoint) else {
        return SendOutcome {
            ok: false,
            status: 0,
            unregistered: false,
        };
    };
    let exp = unix_secs_now().saturating_add(VAPID_JWT_EXPIRY_SECS);
    let Ok(jwt) = vapid.sign_vapid_jwt(&audience, exp) else {
        return SendOutcome {
            ok: false,
            status: 0,
            unregistered: false,
        };
    };
    let Ok(encrypted) = encrypt_web_push_aes128gcm(subscription, payload_bytes) else {
        return SendOutcome {
            ok: false,
            status: 0,
            unregistered: false,
        };
    };

    let auth_header = format!("vapid t={jwt}, k={}", vapid.public_key_b64u);
    let mut req = http_agent
        .post(endpoint)
        .header("Authorization", &auth_header)
        .header("Content-Type", "application/octet-stream")
        .header("Content-Encoding", "aes128gcm")
        .header("TTL", DEFAULT_TTL_SECS)
        .header("Urgency", urgency);
    if let Some(t) = topic
        && !t.is_empty()
        && t.len() <= 32
    {
        req = req.header("Topic", t);
    }

    match req.send(&encrypted[..]) {
        Ok(resp) => {
            let status = resp.status().as_u16();
            SendOutcome {
                ok: (200..300).contains(&status),
                status,
                unregistered: status == 404 || status == 410,
            }
        }
        Err(_) => SendOutcome {
            ok: false,
            status: 0,
            unregistered: false,
        },
    }
}

/// Deterministic length-prefixed SHA-256 collapse id matching `pushRouting.ts`.
pub fn push_collapse_id(registration: &Value, desktop_id: &str, thread_id: &str) -> String {
    let mut hasher = Sha256::new();
    let has_routing = registration.get("routing").is_some_and(Value::is_object);
    hash_len_prefixed(
        &mut hasher,
        if has_routing {
            "routed-v1"
        } else {
            "legacy-v1"
        },
    );
    let owner_id = registration
        .pointer("/routing/clientConnectionId")
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| {
            registration
                .get("deviceId")
                .and_then(Value::as_str)
                .unwrap_or("default")
                .to_owned()
        });
    hash_len_prefixed(&mut hasher, &owner_id);
    hash_len_prefixed(&mut hasher, desktop_id);
    hash_len_prefixed(&mut hasher, thread_id);
    let digest = hasher.finalize();
    format!("pc1.{}", URL_SAFE_NO_PAD.encode(&digest[..20]))
}

fn hash_len_prefixed(hasher: &mut Sha256, value: &str) {
    let bytes = value.as_bytes();
    hasher.update(bytes.len().to_string().as_bytes());
    hasher.update(b":");
    hasher.update(bytes);
    hasher.update(b";");
}

fn thread_attention_status<'a>(status: &'a str, attention: Option<&'a str>) -> &'a str {
    match (status, attention) {
        ("error" | "inactive" | "launching", _) => status,
        ("needs_approval", _) | (_, Some("needs_approval")) => "needs_approval",
        ("needs_reply", _) | (_, Some("needs_reply")) => "needs_reply",
        _ => status,
    }
}

fn alert_category(status: &str) -> Option<&'static str> {
    match status {
        "finished" => Some("done"),
        "needs_approval" | "needs_reply" => Some("needsAttention"),
        "error" => Some("error"),
        _ => None,
    }
}

fn alert_body_for_status(status: &str) -> Option<&'static str> {
    match status {
        "finished" => Some("Finished"),
        "error" => Some("Ended with an error"),
        "needs_approval" => Some("Needs your approval"),
        "needs_reply" => Some("Needs your input"),
        _ => None,
    }
}

fn build_http_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into()
}

// Resolve once inside the connector and pass only validated addresses to it.
// This keeps TLS hostname verification and SNI tied to the original URL.
#[derive(Debug)]
struct PublicPushResolver;

fn public_push_address(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ip) => {
            let octets = ip.octets();
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_broadcast()
                || ip.is_multicast()
                || octets[0] == 0
                || octets[0] >= 240
                || (octets[0] == 100 && (64..=127).contains(&octets[1]))
                || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
                || (octets[0] == 198 && (18..=19).contains(&octets[1])))
        }
        std::net::IpAddr::V6(ip) => {
            let first = ip.segments()[0];
            // Only global unicast addresses, excluding IPv4-mapped addresses.
            (first & 0xe000) == 0x2000 && ip.to_ipv4_mapped().is_none()
        }
    }
}

impl ureq::unversioned::resolver::Resolver for PublicPushResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        use ureq::unversioned::resolver::DefaultResolver;
        let addresses = DefaultResolver::default().resolve(uri, config, timeout)?;
        if addresses.iter().any(|addr| !public_push_address(addr.ip())) {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(addresses)
    }
}

fn build_push_http_agent() -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .build();
    ureq::Agent::with_parts(
        config,
        ureq::unversioned::transport::DefaultConnector::default(),
        PublicPushResolver,
    )
}

fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Asynchronous EventBus subscriber dispatching WebPush & gateway alerts for
/// supervisor `thread-state` transitions across both desktop and standalone hosts.
pub struct PushCoordinator {
    base_dir: PathBuf,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    events: Arc<EventBus>,
    desktop_id: String,
    http_agent: ureq::Agent,
    push_http_agent: ureq::Agent,
    last_state_by_thread: Mutex<HashMap<String, (String, String)>>,
    gateway_url: Option<String>,
}

impl PushCoordinator {
    pub fn new(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<SettingsAuthority>>,
        events: Arc<EventBus>,
        desktop_id: String,
    ) -> Arc<Self> {
        let env_gateway = std::env::var("PORACODE_PUSH_GATEWAY_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let gateway_url = if cfg!(test) {
            env_gateway
        } else {
            Some(env_gateway.unwrap_or_else(|| DEFAULT_PUSH_GATEWAY_URL.to_owned()))
        };
        Arc::new(Self {
            base_dir,
            db,
            settings,
            events,
            desktop_id,
            http_agent: build_http_agent(),
            push_http_agent: build_push_http_agent(),
            last_state_by_thread: Mutex::new(HashMap::new()),
            gateway_url,
        })
    }

    #[cfg(test)]
    pub fn with_gateway_url(mut self, gateway_url: Option<String>) -> Self {
        self.gateway_url = gateway_url;
        self
    }

    pub fn spawn(self: &Arc<Self>) -> PushCoordinatorHandle {
        let shutdown = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&shutdown);
        let svc = Arc::clone(self);
        let (sub_id, mut rx) = self.events.subscribe_thread_states();
        let join = thread::Builder::new()
            .name("hostd-push-coordinator".to_owned())
            .spawn(move || {
                use tokio::sync::broadcast::error::RecvError;
                while !stop_flag.load(Ordering::Acquire) {
                    match rx.blocking_recv() {
                        Ok(event) => svc.handle_thread_state(&event, &stop_flag),
                        Err(RecvError::Closed) => break,
                        Err(RecvError::Lagged(_)) => {
                            // A transition may have been skipped. Do not suppress a
                            // new alert based on a stale pre-overflow status.
                            svc.last_state_by_thread
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .clear();
                        }
                    }
                }
            })
            .ok();
        PushCoordinatorHandle {
            shutdown,
            events: Arc::clone(&self.events),
            sub_id,
            join,
        }
    }

    fn handle_thread_state(&self, event: &Value, shutdown: &AtomicBool) {
        let Some(thread_id) = event.get("threadId").and_then(Value::as_str) else {
            return;
        };
        if thread_id.is_empty() {
            return;
        }
        let raw_status = event.get("status").and_then(Value::as_str).unwrap_or("");
        let raw_attention = event.get("attention").and_then(Value::as_str);
        let effective = thread_attention_status(raw_status, raw_attention);

        let changed = {
            let mut prev_map = self
                .last_state_by_thread
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let prev = prev_map.get(thread_id).cloned();
            if prev.is_none()
                && prev_map.len() >= 4096
                && let Some(key) = prev_map.keys().next().cloned()
            {
                prev_map.remove(&key);
            }
            prev_map.insert(
                thread_id.to_owned(),
                (raw_status.to_owned(), effective.to_owned()),
            );
            match prev {
                Some((prev_raw, prev_eff)) => {
                    effective != prev_eff && (effective != "finished" || raw_status != prev_raw)
                }
                None => true,
            }
        };

        let suppress = event
            .get("forceCloseActiveTurn")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !changed || suppress {
            return;
        }

        let Some(body) = alert_body_for_status(effective) else {
            return;
        };

        let (enabled, redact) = self.read_notification_settings();
        if !enabled {
            return;
        }

        let Ok(rows_val) = managed_push::dispatch(&self.base_dir, "host.push.list", &json!({}))
        else {
            return;
        };
        let Some(rows) = rows_val.as_array() else {
            return;
        };
        if rows.is_empty() {
            return;
        }

        let title = if redact {
            GENERIC_ALERT_TITLE.to_owned()
        } else {
            self.resolve_thread_title(thread_id)
                .unwrap_or_else(|| GENERIC_ALERT_TITLE.to_owned())
        };

        let vapid = VapidKeys::load_or_create(&self.base_dir).ok();
        let category = alert_category(effective);

        for reg in rows {
            if shutdown.load(Ordering::Acquire) {
                break;
            }
            let platform = reg.get("platform").and_then(Value::as_str).unwrap_or("");
            if platform == "web" {
                let Some(ref vapid_keys) = vapid else {
                    continue;
                };
                let Some(sub) = reg.get("webPushSubscription") else {
                    continue;
                };
                let base_path = reg
                    .get("webAppBasePath")
                    .and_then(Value::as_str)
                    .unwrap_or("/");
                let prefix = if base_path == "/" {
                    String::new()
                } else {
                    base_path.trim_end_matches('/').to_owned()
                };
                let payload = json!({
                    "title": title,
                    "body": body,
                    "threadId": thread_id,
                    "url": format!("{prefix}/thread/{}", encode_uri_component(thread_id)),
                });
                let Ok(bytes) = serde_json::to_vec(&payload) else {
                    continue;
                };
                let collapse = push_collapse_id(reg, &self.desktop_id, thread_id);
                let outcome = send_web_push_request(
                    vapid_keys,
                    &self.push_http_agent,
                    sub,
                    &bytes,
                    "high",
                    Some(&collapse),
                );
                if outcome.unregistered {
                    let _ = managed_push::dispatch(
                        &self.base_dir,
                        "host.push.removeToken",
                        &json!({ "sent": reg, "ref": { "kind": "web" } }),
                    );
                }
                continue;
            }

            if let Some(cat) = category
                && reg
                    .pointer(&format!("/alertPreferences/statuses/{cat}"))
                    .and_then(Value::as_bool)
                    == Some(false)
            {
                continue;
            }

            if let Some(ref gw_url) = self.gateway_url
                && let Some(token) = reg.get("deviceToken").and_then(Value::as_str)
            {
                let mut req_body = Map::new();
                req_body.insert("token".to_owned(), json!(token));
                req_body.insert("platform".to_owned(), json!(platform));
                req_body.insert("pushType".to_owned(), json!("alert"));
                req_body.insert("priority".to_owned(), json!(10));
                let desktop = reg
                    .pointer("/routing/desktopId")
                    .and_then(Value::as_str)
                    .unwrap_or(&self.desktop_id);
                req_body.insert(
                    "collapseId".to_owned(),
                    json!(push_collapse_id(reg, desktop, thread_id)),
                );
                req_body.insert(
                    "payload".to_owned(),
                    json!({
                        "title": title,
                        "body": body,
                        "threadId": thread_id,
                    }),
                );
                if let Ok(encoded) = serde_json::to_vec(&Value::Object(req_body))
                    && let Ok(resp) = self
                        .http_agent
                        .post(gw_url)
                        .header("Content-Type", "application/json")
                        .send(&encoded[..])
                    && resp.status().as_u16() == 410
                {
                    let _ = managed_push::dispatch(
                        &self.base_dir,
                        "host.push.removeToken",
                        &json!({ "sent": reg, "ref": { "kind": "device" } }),
                    );
                }
            }
        }
    }

    /// Whether to send, and whether to hide thread titles. Settings that
    /// cannot be read must not send what the user may have turned off.
    fn read_notification_settings(&self) -> (bool, bool) {
        match read_compat_shared_object(self.settings.as_deref(), Some(&self.db)) {
            Ok((settings, _)) => notification_settings(&settings),
            Err(_) => (false, true),
        }
    }

    fn resolve_thread_title(&self, thread_id: &str) -> Option<String> {
        let val = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .ok()?;
        val.get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }
}

pub struct PushCoordinatorHandle {
    shutdown: Arc<AtomicBool>,
    events: Arc<EventBus>,
    sub_id: String,
    join: Option<JoinHandle<()>>,
}

impl PushCoordinatorHandle {
    pub fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        self.events.unsubscribe(&self.sub_id);
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for PushCoordinatorHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn unix_secs_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Defaults match `src/shared/settings.ts`.
fn notification_settings(settings: &Value) -> (bool, bool) {
    (
        settings["remotePushEnabled"].as_bool().unwrap_or(true),
        settings["remotePushRedactContent"]
            .as_bool()
            .unwrap_or(false),
    )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn push_honors_the_saved_privacy_settings() {
        assert_eq!(notification_settings(&json!({})), (true, false));
        assert_eq!(
            notification_settings(
                &json!({"remotePushEnabled":false,"remotePushRedactContent":true})
            ),
            (false, true)
        );
    }

    use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey as SigPublicKey};
    use std::collections::VecDeque;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};

    struct RecordedRequest {
        path: String,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    struct MockPushServer {
        addr: SocketAddr,
        stop: Arc<AtomicBool>,
        requests: Arc<Mutex<Vec<RecordedRequest>>>,
        received: std::sync::mpsc::Receiver<()>,
        handle: Option<JoinHandle<()>>,
    }

    impl MockPushServer {
        fn start(statuses: Vec<u16>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            let addr = listener.local_addr().expect("local_addr");
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);
            let requests = Arc::new(Mutex::new(Vec::new()));
            let reqs_clone = Arc::clone(&requests);
            let (signal, received) = std::sync::mpsc::channel();
            let queue = Arc::new(Mutex::new(VecDeque::from(statuses)));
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
                    let path = req_line.split_whitespace().nth(1).unwrap_or("/").to_owned();
                    let mut headers = HashMap::new();
                    let mut content_len = 0usize;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0
                            || line == "\r\n"
                            || line == "\n"
                        {
                            break;
                        }
                        if let Some((k, v)) = line.split_once(':') {
                            let kl = k.trim().to_ascii_lowercase();
                            let vt = v.trim().to_owned();
                            if kl == "content-length" {
                                content_len = vt.parse().unwrap_or(0);
                            }
                            headers.insert(kl, vt);
                        }
                    }
                    let mut body = vec![0u8; content_len];
                    if content_len > 0 {
                        let _ = reader.read_exact(&mut body);
                    }
                    reqs_clone.lock().expect("reqs lock").push(RecordedRequest {
                        path,
                        headers,
                        body,
                    });

                    let status = queue.lock().expect("queue lock").pop_front().unwrap_or(201);
                    let resp = format!(
                        "HTTP/1.1 {status} Push\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = signal.send(());
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            });
            Self {
                addr,
                stop,
                requests,
                received,
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{path}", self.addr)
        }
    }

    impl Drop for MockPushServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = TcpStream::connect(self.addr);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn decrypt_aes128gcm_for_test(
        ua_priv: EphemeralPrivateKey,
        ua_pub: &[u8],
        auth_secret: &[u8],
        encrypted: &[u8],
    ) -> Vec<u8> {
        assert!(encrypted.len() > 86 + 16);
        let salt = &encrypted[0..16];
        let rs = u32::from_be_bytes([encrypted[16], encrypted[17], encrypted[18], encrypted[19]]);
        assert_eq!(rs, 4096);
        assert_eq!(encrypted[20], 65);
        let as_pub = &encrypted[21..86];
        let mut ct = encrypted[86..].to_vec();

        let ecdh_secret = agree_ephemeral(
            ua_priv,
            UnparsedPublicKey::new(&ECDH_P256, as_pub),
            (),
            |s| Ok(s.to_vec()),
        )
        .expect("ecdh");

        let prk_key = hkdf::Salt::new(HKDF_SHA256, auth_secret).extract(&ecdh_secret);
        let mut key_info = Vec::new();
        key_info.extend_from_slice(b"WebPush: info\0");
        key_info.extend_from_slice(ua_pub);
        key_info.extend_from_slice(as_pub);
        let ikm = hkdf_expand_fixed(&prk_key, &key_info, 32).expect("ikm");
        let prk = hkdf::Salt::new(HKDF_SHA256, salt).extract(&ikm);
        let cek = hkdf_expand_fixed(&prk, b"Content-Encoding: aes128gcm\0", 16).expect("cek");
        let nonce_vec = hkdf_expand_fixed(&prk, b"Content-Encoding: nonce\0", 12).expect("nonce");
        let nonce: [u8; 12] = nonce_vec.try_into().expect("nonce 12B");

        let opening_key = LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &cek).expect("key"));
        let plaintext_padded = opening_key
            .open_in_place(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut ct)
            .expect("decrypt");
        assert_eq!(plaintext_padded.last(), Some(&0x02));
        plaintext_padded[..plaintext_padded.len() - 1].to_vec()
    }

    #[test]
    fn vapid_keypair_persistence_es256_jwt_and_rfc8291_decrypt_roundtrip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let keys1 = VapidKeys::load_or_create(dir.path()).expect("create vapid");
        let keys2 = VapidKeys::load_or_create(dir.path()).expect("reload vapid");
        assert_eq!(keys1.public_key_b64u, keys2.public_key_b64u);
        let pub_bytes = URL_SAFE_NO_PAD
            .decode(&keys1.public_key_b64u)
            .expect("decode pubkey");
        assert_eq!(pub_bytes.len(), 65);
        assert_eq!(pub_bytes[0], 0x04);

        let jwt = keys1
            .sign_vapid_jwt("https://push.example", 1_900_000_000)
            .expect("jwt");
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let signing_input = format!("{}.{}", parts[0], parts[1]);
        let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).expect("decode sig");
        assert_eq!(sig_bytes.len(), 64);
        SigPublicKey::new(&ECDSA_P256_SHA256_FIXED, &pub_bytes)
            .verify(signing_input.as_bytes(), &sig_bytes)
            .expect("ES256 signature must verify");

        // Receiver ECDH P-256 + 16-byte auth secret.
        let rng = SystemRandom::new();
        let ua_priv = EphemeralPrivateKey::generate(&ECDH_P256, &rng).expect("ua priv");
        let ua_pub = ua_priv.compute_public_key().expect("ua pub");
        let auth_secret = [0x42u8; 16];
        let sub = json!({
            "endpoint": "https://push.example/send/1",
            "keys": {
                "p256dh": URL_SAFE_NO_PAD.encode(ua_pub.as_ref()),
                "auth": URL_SAFE_NO_PAD.encode(auth_secret),
            }
        });
        let msg = br#"{"title":"Done","body":"Finished","threadId":"t1"}"#;
        let encrypted = encrypt_web_push_aes128gcm(&sub, msg).expect("encrypt");
        let recovered =
            decrypt_aes128gcm_for_test(ua_priv, ua_pub.as_ref(), &auth_secret, &encrypted);
        assert_eq!(recovered, msg);
    }

    #[test]
    fn send_web_push_delivers_vapid_and_prunes_410_registrations() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vapid = VapidKeys::load_or_create(dir.path()).expect("vapid");
        let server = MockPushServer::start(vec![201, 410]);

        let rng = SystemRandom::new();
        let ua_priv = EphemeralPrivateKey::generate(&ECDH_P256, &rng).expect("ua");
        let ua_pub = ua_priv.compute_public_key().expect("ua pub");
        let auth_secret = [0x11u8; 16];

        let sub = json!({
            "endpoint": server.url("/sub/abc"),
            "expirationTime": Value::Null,
            "keys": {
                "p256dh": URL_SAFE_NO_PAD.encode(ua_pub.as_ref()),
                "auth": URL_SAFE_NO_PAD.encode(auth_secret),
            }
        });

        // Upsert valid HTTPS registration into managed_push, then test delivery with mock URL.
        let reg = json!({
            "deviceId": "web-device-1234",
            "platform": "web",
            "webPushSubscription": {
                "endpoint": "https://push.example/sub/abc",
                "expirationTime": Value::Null,
                "keys": sub["keys"],
            },
            "webAppBasePath": "/",
        });
        managed_push::dispatch(
            dir.path(),
            "host.push.upsert",
            &json!({ "registration": reg }),
        )
        .expect("upsert");

        let agent = build_http_agent();
        let topic = push_collapse_id(&reg, "desk-1", "thread-1");
        assert!(topic.starts_with("pc1.") && topic.len() <= 32);

        let payload = br#"{"title":"Poracode","body":"Finished"}"#;
        let first = send_web_push_request(&vapid, &agent, &sub, payload, "high", Some(&topic));
        assert!(first.ok);
        assert_eq!(first.status, 201);
        assert!(!first.unregistered);

        let second = send_web_push_request(&vapid, &agent, &sub, payload, "high", Some(&topic));
        assert!(!second.ok);
        assert_eq!(second.status, 410);
        assert!(second.unregistered);

        let recorded = server.requests.lock().expect("reqs");
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].path, "/sub/abc");
        assert_eq!(
            recorded[0]
                .headers
                .get("content-encoding")
                .map(String::as_str),
            Some("aes128gcm")
        );
        assert!(
            recorded[0]
                .headers
                .get("authorization")
                .is_some_and(|v| v.starts_with("vapid t=") && v.contains(&vapid.public_key_b64u))
        );
        assert_eq!(
            recorded[0].headers.get("topic").map(String::as_str),
            Some(topic.as_str())
        );
        let decrypted =
            decrypt_aes128gcm_for_test(ua_priv, ua_pub.as_ref(), &auth_secret, &recorded[0].body);
        assert_eq!(decrypted, payload);

        // Simulate 410 prune as PushCoordinator does.
        let list_before =
            managed_push::dispatch(dir.path(), "host.push.list", &json!({})).expect("list");
        assert_eq!(list_before.as_array().expect("arr").len(), 1);
        let pruned = managed_push::dispatch(
            dir.path(),
            "host.push.removeToken",
            &json!({ "sent": list_before[0], "ref": { "kind": "web" } }),
        )
        .expect("prune");
        assert_eq!(pruned.as_array().expect("arr").len(), 0);
    }

    #[test]
    fn coordinator_dispatches_on_thread_state_and_prunes_via_gateway() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let events = Arc::new(EventBus::new());
        let server = MockPushServer::start(vec![200, 410]);

        managed_push::dispatch(
            dir.path(),
            "host.push.upsert",
            &json!({
                "registration": {
                    "deviceId": "ios-device-1234",
                    "platform": "ios",
                    "deviceToken": "apns-tok-1",
                    "activityTokens": {},
                }
            }),
        )
        .expect("upsert ios");

        let coord = PushCoordinator::new(
            dir.path().to_path_buf(),
            db,
            None,
            events,
            "desk-1".to_owned(),
        );
        let coord = Arc::new(
            Arc::try_unwrap(coord)
                .ok()
                .expect("unwrap")
                .with_gateway_url(Some(server.url("/api/push"))),
        );

        let mut worker = coord.spawn();
        // First transition -> finished delivers gateway push (200).
        coord.events.publish(json!({
            "type": "thread-state",
            "threadId": "t-1",
            "status": "finished",
        }));
        // Same state again is deduplicated.
        coord.events.publish(json!({
            "type": "thread-state",
            "threadId": "t-1",
            "status": "finished",
        }));
        // Next transition -> needs_approval gets 410 -> prunes token.
        coord.events.publish(json!({
            "type": "thread-state",
            "threadId": "t-1",
            "status": "working",
            "attention": "needs_approval",
        }));

        for _ in 0..2 {
            server
                .received
                .recv_timeout(Duration::from_secs(5))
                .expect("gateway request");
        }
        worker.shutdown();
        let reqs = server.requests.lock().expect("reqs");
        assert_eq!(reqs.len(), 2);
        let last: Value = serde_json::from_slice(&reqs[1].body).unwrap();
        assert_eq!(last["payload"]["body"], "Needs your approval");
        let after = managed_push::dispatch(dir.path(), "host.push.list", &json!({})).expect("list");
        assert_eq!(after.as_array().expect("arr").len(), 0);
    }

    #[test]
    fn rejects_private_and_credentialed_push_endpoints() {
        for endpoint in [
            "https://127.0.0.1/path",
            "https://10.0.0.1/path",
            "https://169.254.169.254/path",
            "https://[::1]/path",
            "https://[fc00::1]/path",
            "https://[::ffff:127.0.0.1]/path",
            "https://localhost/path",
            "https://user:secret@push.example/path",
            "https://push.example/path#fragment",
        ] {
            assert!(super::endpoint_audience(endpoint).is_err());
        }
        assert_eq!(
            super::endpoint_audience("https://push.example/path").unwrap(),
            "https://push.example"
        );
    }

    #[test]
    fn idle_worker_unsubscribes_and_joins() {
        let dir = tempfile::tempdir().unwrap();
        let db = std::sync::Arc::new(
            crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap(),
        );
        let events = std::sync::Arc::new(crate::events::EventBus::new());
        let coordinator = super::PushCoordinator::new(
            dir.path().to_owned(),
            db,
            None,
            events.clone(),
            "test".into(),
        );
        let mut handle = coordinator.spawn();
        assert_eq!(events.subscriber_count(), 1);
        handle.shutdown();
        assert_eq!(events.subscriber_count(), 0);
        handle.shutdown();
    }

    #[test]
    fn rejects_nonpublic_resolved_addresses() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "169.254.169.254",
            "100.64.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!super::public_push_address(ip.parse().unwrap()));
        }
        assert!(super::public_push_address("8.8.8.8".parse().unwrap()));
        assert!(super::public_push_address(
            "2606:4700:4700::1111".parse().unwrap()
        ));
    }
}
