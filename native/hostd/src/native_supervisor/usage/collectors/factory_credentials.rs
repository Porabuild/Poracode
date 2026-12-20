//! Read-only access to the default Factory CLI credential store.

use std::fs;
use std::path::Path;

use aes_gcm::aead::{Aead, KeyInit, consts::U16};
use aes_gcm::{AesGcm, Nonce};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;

use super::CollectorContext;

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

fn read_from_dir(dir: &Path) -> Option<String> {
    #[cfg(target_os = "macos")]
    match fs::read_to_string(dir.join("auth.v2.loginkeychain")) {
        Ok(envelope) => {
            let key = super::super::secrets::read_mac_keychain_password(
                "Factory CLI",
                Some("auth-encryption-key-security-cli"),
            )?;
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
    read_from_dir(&ctx.home_dir()?.join(".factory"))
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
        let dir = tempfile::tempdir()?;
        fs::write(
            dir.path().join("auth.json"),
            br#"{"access_token":"legacy"}"#,
        )?;
        assert_eq!(read_from_dir(dir.path()).as_deref(), Some("legacy"));
        fs::write(dir.path().join("auth.v2.file"), "invalid")?;
        assert!(read_from_dir(dir.path()).is_none());
        Ok(())
    }
}
