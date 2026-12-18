//! Persistent, host-owned secret for forward-origin identity derivation.
//!
//! Provisioning uses an exclusive hard link from a private, synced temporary
//! file. Concurrent host generations therefore converge on the same winner,
//! and corrupt/future files are never silently rotated.

use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD},
};

pub(crate) const LC_SAFE_PREFIX: &str = "lc-safe:v1:";
pub(crate) const REDACTED_SECRET_VALUE: &str = "«redacted»";

pub(crate) fn is_sealed_secret(value: &str) -> bool {
    value.starts_with(LC_SAFE_PREFIX)
}

pub(crate) fn is_redacted_secret(value: &str) -> bool {
    value == REDACTED_SECRET_VALUE
}

pub(crate) fn decode_secret_storage_key(raw: &str) -> Result<[u8; 32], String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Secret storage key must not be empty.".to_owned());
    }
    let decoded = BASE64_STANDARD
        .decode(trimmed)
        .map_err(|_| "Secret storage key is not valid base64.".to_owned())?;
    if decoded.len() != 32 {
        return Err("Secret storage key must decode to 32 bytes.".to_owned());
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&decoded);
    Ok(key)
}

pub(crate) fn seal_secret_with_key(
    key_bytes: &[u8; 32],
    plaintext: &str,
) -> Result<String, String> {
    if is_sealed_secret(plaintext) {
        return Ok(plaintext.to_owned());
    }
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "Failed to initialize secret encryption key.".to_owned())?;
    let sealing_key = LessSafeKey::new(unbound);
    let mut iv = [0u8; 12];
    getrandom::fill(&mut iv).map_err(|err| format!("Failed to generate secret nonce: {err}"))?;
    let mut buf = plaintext.as_bytes().to_vec();
    let tag = sealing_key
        .seal_in_place_separate_tag(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut buf)
        .map_err(|_| "Failed to encrypt secret value.".to_owned())?;
    Ok(format!(
        "{LC_SAFE_PREFIX}{}:{}:{}",
        BASE64_STANDARD.encode(iv),
        BASE64_STANDARD.encode(tag.as_ref()),
        BASE64_STANDARD.encode(&buf)
    ))
}
use serde_json::{Value, json};
use std::io::Write;
use std::path::Path;

const FILE_NAME: &str = "forward-origin-secret.v1.json";
const VERSION: u64 = 1;

pub fn read_or_create(root: &Path) -> Result<String, String> {
    let path = root.join(FILE_NAME);
    if let Some(secret) = read_existing(&path)? {
        return Ok(secret);
    }

    std::fs::create_dir_all(root).map_err(|_| read_error(&path))?;
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|_| write_error(&path))?;
    let secret = URL_SAFE_NO_PAD.encode(key);
    let document = json!({"version": VERSION, "originSecret": secret});
    let contents = format!(
        "{}\n",
        serde_json::to_string_pretty(&document).map_err(|_| write_error(&path))?
    );
    let mut temp = tempfile::NamedTempFile::new_in(root).map_err(|_| write_error(&path))?;
    temp.write_all(contents.as_bytes())
        .map_err(|_| write_error(&path))?;
    temp.as_file().sync_all().map_err(|_| write_error(&path))?;

    match std::fs::hard_link(temp.path(), &path) {
        Ok(()) => Ok(secret),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            read_existing(&path)?.ok_or_else(|| read_error(&path))
        }
        Err(_) => Err(write_error(&path)),
    }
}

fn read_existing(path: &Path) -> Result<Option<String>, String> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(read_error(path)),
    };
    let meta = file.metadata().map_err(|_| read_error(path))?;
    if !meta.is_file() || meta.len() > 65536 {
        return Err(corrupt_error(path));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|_| read_error(path))?;
        }
    }
    let contents = std::io::read_to_string(file).map_err(|_| read_error(path))?;
    let document: Value = serde_json::from_str(&contents).map_err(|_| corrupt_error(path))?;
    if document.get("version").and_then(Value::as_u64) != Some(VERSION) {
        return Err(format!(
            "The forward origin secret file at {} has an unsupported format.",
            path.display()
        ));
    }
    let secret = document
        .get("originSecret")
        .and_then(Value::as_str)
        .ok_or_else(|| corrupt_error(path))?;
    if decode_canonical_secret(secret).is_none() {
        return Err(format!(
            "The forward origin secret file at {} does not hold a canonical 32-byte origin secret.",
            path.display()
        ));
    }
    Ok(Some(secret.to_owned()))
}

fn decode_canonical_secret(value: &str) -> Option<[u8; 32]> {
    if value.len() != 43 {
        return None;
    }
    URL_SAFE_NO_PAD.decode(value).ok()?.try_into().ok()
}

fn read_error(path: &Path) -> String {
    format!(
        "The forward origin secret file at {} could not be read.",
        path.display()
    )
}
fn write_error(path: &Path) -> String {
    format!(
        "The forward origin secret file at {} could not be created securely.",
        path.display()
    )
}
fn corrupt_error(path: &Path) -> String {
    format!(
        "The forward origin secret file at {} is corrupt.",
        path.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_and_reloads_canonical_secret() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_owned();
        let first = read_or_create(&root)?;
        assert_eq!(
            decode_canonical_secret(&first)
                .ok_or("missing canonical key")?
                .len(),
            32
        );
        assert_eq!(read_or_create(&root)?, first);
        let value: Value = serde_json::from_str(&std::fs::read_to_string(root.join(FILE_NAME))?)?;
        assert_eq!(value, json!({"version":1,"originSecret":first}));
        Ok(())
    }

    #[test]
    fn concurrent_provisioners_converge() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_owned();
        let threads: Vec<_> = (0..3)
            .map(|_| {
                let root = root.clone();
                std::thread::spawn(move || read_or_create(&root))
            })
            .collect();
        let values: Vec<_> = threads
            .into_iter()
            .map(|t| t.join().map_err(|_| "worker panicked")?)
            .collect::<Result<_, String>>()?;
        assert!(values.iter().all(|value| value == &values[0]));
        assert_eq!(read_or_create(&root)?, values[0]);
        Ok(())
    }

    #[test]
    fn corrupt_and_future_versions_are_never_replaced() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_owned();
        let path = root.join(FILE_NAME);
        for (text, expected) in [
            ("{bad", "corrupt"),
            (
                r#"{"version":99,"originSecret":"future"}"#,
                "unsupported format",
            ),
        ] {
            std::fs::write(&path, text)?;
            assert!(
                read_or_create(&root)
                    .err()
                    .ok_or("invalid key was accepted")?
                    .contains(expected)
            );
            assert_eq!(std::fs::read_to_string(&path)?, text);
        }
        Ok(())
    }

    #[test]
    fn rejects_noncanonical_secrets_without_rotating() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_owned();
        let path = root.join(FILE_NAME);
        let text = r#"{"version":1,"originSecret":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}"#;
        std::fs::write(&path, text)?;
        assert!(
            read_or_create(&root)
                .err()
                .ok_or("invalid key was accepted")?
                .contains("canonical 32-byte")
        );
        assert_eq!(std::fs::read_to_string(&path)?, text);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn created_file_is_private() -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_owned();
        read_or_create(&root)?;
        assert_eq!(
            std::fs::metadata(root.join(FILE_NAME))?
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        Ok(())
    }
}
