//! Read-only access to the default Factory CLI credential store.

use std::fs;
use std::path::Path;

use aes_gcm::aead::{Aead, KeyInit, consts::U16};
use aes_gcm::{AesGcm, Nonce};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use serde_json::{Value, json};

use super::{CollectorContext, http_request};

fn parse_token(raw: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(raw).ok()?;
    [
        &value["access_token"],
        &value["accessToken"],
        &value["tokens"]["access_token"],
        &value["tokens"]["accessToken"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(str::trim)
    .find(|s| !s.is_empty())
    .map(str::to_owned)
}

fn decrypt_token(envelope: &str, key: &str) -> Option<String> {
    let mut parts = envelope.trim().split(':');
    let iv = STANDARD.decode(parts.next()?).ok()?;
    let tag = STANDARD.decode(parts.next()?).ok()?;
    let ciphertext = STANDARD.decode(parts.next()?).ok()?;
    let key = STANDARD.decode(key.trim()).ok()?;
    if parts.next().is_some() || iv.len() != 16 || tag.len() != 16 || key.len() != 32 {
        return None;
    }
    // RustCrypto supports the 16-byte nonce used by Factory's v2 store.
    type FactoryAesGcm = AesGcm<aes_gcm::aes::Aes256, U16>;
    let cipher = FactoryAesGcm::new_from_slice(&key).ok()?;
    let mut sealed = ciphertext;
    sealed.extend_from_slice(&tag);
    let plaintext = cipher
        .decrypt(Nonce::<U16>::from_slice(&iv), sealed.as_ref())
        .ok()?;
    parse_token(&plaintext)
}

fn read_from_dir(ctx: &CollectorContext, dir: &Path) -> Option<String> {
    #[cfg(not(target_os = "macos"))]
    let _ = ctx; // Only the macOS store has a keychain half.
    #[cfg(target_os = "macos")]
    match fs::read_to_string(dir.join("auth.v2.loginkeychain")) {
        Ok(envelope) => {
            let key = ctx.mac_keychain("Factory CLI", Some("auth-encryption-key-security-cli"))?;
            return decrypt_token(&envelope, &key);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    // Only a missing modern store permits the legacy account to be read.
    match fs::read_to_string(dir.join("auth.v2.file")) {
        Ok(envelope) => decrypt_token(
            &envelope,
            &fs::read_to_string(dir.join("auth.v2.key")).ok()?,
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            parse_token(&fs::read(dir.join("auth.json")).ok()?)
        }
        Err(_) => None,
    }
}

pub(super) fn read_factory_cli_token(ctx: &CollectorContext) -> Option<String> {
    if ctx.isolated_home || ctx.provider_id != "factory" || ctx.env_var("FACTORY_HOME").is_some() {
        return None;
    }
    read_from_dir(ctx, &ctx.home_dir()?.join(".factory"))
}

/// A stored token may arrive as the JSON value the sign-in page kept it in.
pub(super) fn unwrap_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with(['"', '{'])
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
    {
        let inner = parsed.as_str().or_else(|| {
            [
                "token",
                "value",
                "accessToken",
                "access_token",
                "refreshToken",
                "refresh_token",
            ]
            .iter()
            .find_map(|key| parsed[*key].as_str().filter(|s| !s.trim().is_empty()))
        });
        if let Some(inner) = inner {
            return Some(inner.trim().to_owned()).filter(|s| !s.is_empty());
        }
    }
    Some(trimmed.to_owned()).filter(|s| !s.is_empty())
}

/// Whether an access token is worth sending: a readable expiry must be a minute
/// or more away.
pub(super) fn likely_valid(token: &str, now_ms: u64) -> bool {
    let expiry = token.split('.').nth(1).and_then(|payload| {
        let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
        serde_json::from_slice::<Value>(&bytes).ok()?["exp"].as_u64()
    });
    expiry.is_none_or(|seconds| now_ms < seconds.saturating_mul(1000).saturating_sub(60_000))
}

pub(super) struct Tokens {
    pub(super) access: String,
    /// The rotated token; the one just used no longer works.
    pub(super) refresh: Option<String>,
}

pub(super) enum RefreshError {
    /// Sign in again.
    Invalid,
    /// A network or server failure.
    Transient,
}

/// The WorkOS applications Factory signs in with.
const CLIENT_IDS: [&str; 2] = [
    "client_01HNM792M5G5G1A2THWPXKFMXB",
    "client_01HXRMBQ9BJ3E7QSTQ9X2PHVB7",
];

pub(super) fn refresh(
    http: &ureq::Agent,
    endpoint: &str,
    refresh_token: &str,
) -> Result<Tokens, RefreshError> {
    let mut failure = RefreshError::Invalid;
    for client_id in CLIENT_IDS {
        let body = json!({
            "client_id": client_id,
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        })
        .to_string();
        let headers = [
            ("Accept", "application/json"),
            ("Content-Type", "application/json"),
        ];
        let Ok(reply) = http_request(http, "POST", endpoint, &headers, Some(&body)) else {
            failure = RefreshError::Transient;
            continue;
        };
        if reply.status == 200 {
            let parsed = serde_json::from_str::<Value>(&reply.body).unwrap_or_default();
            let text = |key: &str| {
                parsed[key]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            };
            if let Some(access) = text("access_token") {
                return Ok(Tokens {
                    access,
                    refresh: text("refresh_token"),
                });
            }
            failure = RefreshError::Transient;
        } else if reply.status >= 500 || reply.status == 429 {
            failure = RefreshError::Transient;
        }
    }
    Err(failure)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::Aead;

    #[test]
    fn reads_authenticated_v2_and_rejects_corruption() -> Result<(), Box<dyn std::error::Error>> {
        type FactoryAesGcm = AesGcm<aes_gcm::aes::Aes256, U16>;
        let key = [7u8; 32];
        let iv = [3u8; 16];
        let cipher = FactoryAesGcm::new_from_slice(&key).map_err(|_| "key")?;
        let sealed = cipher
            .encrypt(
                Nonce::<U16>::from_slice(&iv),
                br#"{"tokens":{"accessToken":"test-token"}}"#.as_slice(),
            )
            .map_err(|_| "encrypt")?;
        let split = sealed.len() - 16;
        let envelope = format!(
            "{}:{}:{}",
            STANDARD.encode(iv),
            STANDARD.encode(&sealed[split..]),
            STANDARD.encode(&sealed[..split])
        );
        let encoded_key = STANDARD.encode(key);
        assert_eq!(
            decrypt_token(&envelope, &encoded_key).as_deref(),
            Some("test-token")
        );
        assert!(decrypt_token(&envelope, &STANDARD.encode([8u8; 32])).is_none());
        assert!(decrypt_token("invalid:envelope", &encoded_key).is_none());
        Ok(())
    }

    #[test]
    fn supports_legacy_read_only_store() -> Result<(), Box<dyn std::error::Error>> {
        let elsewhere = tempfile::tempdir()?;
        let ctx = super::super::test_server::context("factory", elsewhere.path());
        let dir = tempfile::tempdir()?;
        fs::write(
            dir.path().join("auth.json"),
            br#"{"access_token":"legacy"}"#,
        )?;
        assert_eq!(read_from_dir(&ctx, dir.path()).as_deref(), Some("legacy"));
        fs::write(dir.path().join("auth.v2.file"), "invalid")?;
        assert!(read_from_dir(&ctx, dir.path()).is_none());
        Ok(())
    }
}
