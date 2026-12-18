//! Secret sealing (`lc-safe:v1:` AES-256-GCM), `provider-secrets.json` store,
//! and native OS credential vault access (Windows Credential Manager / macOS Keychain).

use std::collections::BTreeMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::Value;

pub const SECRET_PREFIX: &str = "lc-safe:v1:";
const PROVIDER_SECRETS_FILE: &str = "provider-secrets.json";

pub struct UsageSecretStore {
    base_dir: PathBuf,
    cache_dir: PathBuf,
    runtime_key: Mutex<Option<[u8; 32]>>,
    write_lock: Mutex<()>,
}

impl UsageSecretStore {
    pub fn new(base_dir: PathBuf) -> Self {
        let cache_dir = base_dir.join("cache");
        Self {
            base_dir,
            cache_dir,
            runtime_key: Mutex::new(None),
            write_lock: Mutex::new(()),
        }
    }

    pub fn cache_dir(&self) -> &PathBuf {
        &self.cache_dir
    }

    pub fn set_key_base64(&self, key_b64: &str) {
        let trimmed = key_b64.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(decoded) = STANDARD.decode(trimmed)
            && decoded.len() == 32
        {
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&decoded);
            if let Ok(mut guard) = self.runtime_key.lock() {
                *guard = Some(arr);
            }
        }
    }

    pub fn resolve_key(&self) -> Result<[u8; 32], String> {
        if let Ok(guard) = self.runtime_key.lock()
            && let Some(key) = *guard
        {
            return Ok(key);
        }
        if let Ok(env_b64) = env::var("PORACODE_SECRET_STORAGE_KEY") {
            let trimmed = env_b64.trim();
            if !trimmed.is_empty() {
                let decoded = STANDARD
                    .decode(trimmed)
                    .map_err(|_| "PORACODE_SECRET_STORAGE_KEY is not valid base64.".to_owned())?;
                if decoded.len() != 32 {
                    return Err("PORACODE_SECRET_STORAGE_KEY must decode to 32 bytes.".to_owned());
                }
                let mut key = [0u8; 32];
                key.copy_from_slice(&decoded);
                return Ok(key);
            }
        }
        let key_path = self.base_dir.join("secret-key.headless");
        if let Ok(raw) = fs::read_to_string(&key_path) {
            let decoded = STANDARD
                .decode(raw.trim())
                .map_err(|_| "Headless secret key file is corrupted.".to_owned())?;
            if decoded.len() != 32 {
                return Err("Headless secret key file must be 32 bytes.".to_owned());
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&decoded);
            return Ok(key);
        }
        Err("Poracode secret storage key is not initialized.".to_owned())
    }

    pub fn encrypt_value(&self, plaintext: &str) -> Result<String, String> {
        if plaintext.starts_with(SECRET_PREFIX) {
            return Ok(plaintext.to_owned());
        }
        let key_bytes = self.resolve_key()?;
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes)
            .map_err(|_| "Failed to initialize secret encryption key.".to_owned())?;
        let sealing_key = LessSafeKey::new(unbound);
        let mut iv = [0u8; 12];
        getrandom::fill(&mut iv)
            .map_err(|err| format!("Failed to generate secret nonce: {err}"))?;
        let mut buf = plaintext.as_bytes().to_vec();
        let tag = sealing_key
            .seal_in_place_separate_tag(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut buf)
            .map_err(|_| "Failed to encrypt secret value.".to_owned())?;
        Ok(format!(
            "{SECRET_PREFIX}{}:{}:{}",
            STANDARD.encode(iv),
            STANDARD.encode(tag.as_ref()),
            STANDARD.encode(&buf)
        ))
    }

    pub fn decrypt_value(&self, value: &str) -> Result<String, String> {
        let Some(rest) = value.strip_prefix(SECRET_PREFIX) else {
            return Ok(value.to_owned());
        };
        let parts: Vec<&str> = rest.split(':').collect();
        if parts.len() != 3 {
            return Err("Invalid encrypted secret".to_owned());
        }
        let iv_bytes = STANDARD
            .decode(parts[0])
            .map_err(|_| "Invalid encrypted secret IV".to_owned())?;
        let iv: [u8; 12] = iv_bytes
            .try_into()
            .map_err(|_| "Invalid encrypted secret IV length".to_owned())?;
        let tag_bytes = STANDARD
            .decode(parts[1])
            .map_err(|_| "Invalid encrypted secret auth tag".to_owned())?;
        let ct_bytes = STANDARD
            .decode(parts[2])
            .map_err(|_| "Invalid encrypted secret ciphertext".to_owned())?;

        let key_bytes = self.resolve_key()?;
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes)
            .map_err(|_| "Failed to initialize secret decryption key.".to_owned())?;
        let opening_key = LessSafeKey::new(unbound);
        let mut combined = Vec::with_capacity(ct_bytes.len() + tag_bytes.len());
        combined.extend_from_slice(&ct_bytes);
        combined.extend_from_slice(&tag_bytes);
        let decrypted = opening_key
            .open_in_place(
                Nonce::assume_unique_for_key(iv),
                Aad::empty(),
                &mut combined,
            )
            .map_err(|_| "Failed to decrypt secret value.".to_owned())?;
        String::from_utf8(decrypted.to_vec())
            .map_err(|_| "Decrypted secret is not valid UTF-8.".to_owned())
    }

    fn secrets_file_path(&self) -> PathBuf {
        self.cache_dir.join(PROVIDER_SECRETS_FILE)
    }

    fn read_all_secrets(&self) -> BTreeMap<String, BTreeMap<String, String>> {
        let path = self.secrets_file_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return BTreeMap::new();
        };
        let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&raw) else {
            return BTreeMap::new();
        };
        let mut out = BTreeMap::new();
        for (provider_id, bucket_val) in root {
            if let Some(bucket_obj) = bucket_val.as_object() {
                let mut inner = BTreeMap::new();
                for (k, v) in bucket_obj {
                    if let Some(s) = v.as_str() {
                        inner.insert(k.clone(), s.to_owned());
                    }
                }
                out.insert(provider_id, inner);
            }
        }
        out
    }

    pub fn get_usage_secret(&self, provider_id: &str, key: &str) -> Option<String> {
        let all = self.read_all_secrets();
        let sealed = all.get(provider_id)?.get(key)?;
        self.decrypt_value(sealed).ok()
    }

    pub fn has_usage_secret(&self, provider_id: &str) -> bool {
        self.read_all_secrets()
            .get(provider_id)
            .is_some_and(|b| !b.is_empty())
    }

    pub fn set_usage_secret(
        &self,
        provider_id: &str,
        key: &str,
        plaintext: &str,
    ) -> Result<(), String> {
        let sealed = self.encrypt_value(plaintext)?;
        let _write_guard = self
            .write_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut all = self.read_all_secrets();
        all.entry(provider_id.to_owned())
            .or_default()
            .insert(key.to_owned(), sealed);
        let path = self.secrets_file_path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let encoded = serde_json::to_string(&all).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("tmp");
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp).map_err(|e| e.to_string())?;
        file.write_all(encoded.as_bytes())
            .map_err(|e| e.to_string())?;
        file.flush().map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&tmp, &path).map_err(|e| e.to_string())
    }
}

/// Read a generic Windows Credential Manager target blob as UTF-8 (or UTF-16LE fallback).
#[cfg(windows)]
pub fn read_windows_credential_target(target_name: &str) -> Option<String> {
    use windows::Win32::Security::Credentials::{
        CRED_TYPE_GENERIC, CREDENTIALW, CredFree, CredReadW,
    };
    use windows::core::HSTRING;

    let target_w = HSTRING::from(target_name);
    let mut cred_ptr: *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: `target_w` is NUL-terminated and outlives the `CredReadW` call; `CredFree` releases `cred_ptr`.
    let res = unsafe { CredReadW(&target_w, CRED_TYPE_GENERIC, None, &mut cred_ptr) };
    if res.is_err() || cred_ptr.is_null() {
        return None;
    }
    struct Guard(*mut CREDENTIALW);
    impl Drop for Guard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was allocated by `CredReadW`.
                unsafe { CredFree(self.0.cast()) };
            }
        }
    }
    let _guard = Guard(cred_ptr);
    // SAFETY: `cred_ptr` is non-null and valid until `_guard` drops.
    let cred = unsafe { &*cred_ptr };
    if cred.CredentialBlobSize == 0 || cred.CredentialBlob.is_null() {
        return None;
    }
    // SAFETY: `CredentialBlob` points to `CredentialBlobSize` bytes for `_guard`'s lifetime.
    let bytes = unsafe {
        std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
    };
    decode_cred_blob(bytes)
}

#[cfg(not(windows))]
pub fn read_windows_credential_target(_target_name: &str) -> Option<String> {
    None
}

/// Enumerate generic Windows Credential Manager entries matching a provider predicate on `(target_name, decoded_secret)`.
#[cfg(windows)]
pub fn find_windows_credential_matching<F>(predicate: F) -> Option<String>
where
    F: Fn(&str, &str) -> bool,
{
    use windows::Win32::Security::Credentials::{
        CRED_ENUMERATE_ALL_CREDENTIALS, CREDENTIALW, CredEnumerateW, CredFree,
    };
    use windows::core::PCWSTR;

    let mut count = 0u32;
    let mut creds_ptr: *mut *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: Null filter with `CRED_ENUMERATE_ALL_CREDENTIALS` enumerates current user's stored credentials.
    let res = unsafe {
        CredEnumerateW(
            PCWSTR::null(),
            Some(CRED_ENUMERATE_ALL_CREDENTIALS),
            &mut count,
            &mut creds_ptr,
        )
    };
    if res.is_err() || creds_ptr.is_null() || count == 0 {
        return None;
    }
    struct EnumGuard(*mut *mut CREDENTIALW);
    impl Drop for EnumGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was allocated by `CredEnumerateW`.
                unsafe { CredFree(self.0.cast()) };
            }
        }
    }
    let _guard = EnumGuard(creds_ptr);
    // SAFETY: `creds_ptr` points to `count` credential pointers until `_guard` drops.
    let ptrs = unsafe { std::slice::from_raw_parts(creds_ptr, count as usize) };
    for &p in ptrs {
        if p.is_null() {
            continue;
        }
        // SAFETY: each non-null pointer in `ptrs` points to a valid `CREDENTIALW`.
        let cred = unsafe { &*p };
        if cred.CredentialBlobSize == 0 || cred.CredentialBlob.is_null() {
            continue;
        }
        // SAFETY: `CredentialBlob` is `CredentialBlobSize` bytes long.
        let bytes = unsafe {
            std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
        };
        let Some(secret) = decode_cred_blob(bytes) else {
            continue;
        };
        let target = if cred.TargetName.is_null() {
            String::new()
        } else {
            // SAFETY: `TargetName` is a valid NUL-terminated UTF-16 string.
            unsafe { cred.TargetName.to_string().unwrap_or_default() }
        };
        if predicate(&target, &secret) {
            return Some(secret);
        }
    }
    None
}

#[cfg(not(windows))]
pub fn find_windows_credential_matching<F>(_predicate: F) -> Option<String>
where
    F: Fn(&str, &str) -> bool,
{
    None
}

#[cfg(windows)]
fn decode_cred_blob(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    // Check UTF-16LE heuristic (common for Win32 Unicode creds) vs UTF-8.
    let utf8_ok = std::str::from_utf8(bytes)
        .ok()
        .map(|s| s.trim_matches('\0').trim().to_owned())
        .filter(|s| !s.is_empty() && !s.contains('\u{FFFD}') && !s.contains('\0'));
    if utf8_ok.is_some()
        && !bytes
            .as_chunks::<2>()
            .0
            .iter()
            .any(|c| c[1] == 0 && c[0] != 0)
    {
        return utf8_ok;
    }
    if bytes.len().is_multiple_of(2) {
        let units: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        let decoded = String::from_utf16_lossy(&units)
            .trim_matches('\0')
            .trim()
            .to_owned();
        if !decoded.is_empty() {
            return Some(decoded);
        }
    }
    utf8_ok
}

/// Read a password string from macOS Keychain via `security find-generic-password`.
#[cfg(target_os = "macos")]
pub fn read_mac_keychain_password(service: &str, account: Option<&str>) -> Option<String> {
    let mut args = vec!["find-generic-password", "-s", service, "-w"];
    if let Some(acct) = account {
        args.push("-a");
        args.push(acct);
    }
    let out = std::process::Command::new("/usr/bin/security")
        .args(args)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!val.is_empty()).then_some(val)
}

#[cfg(not(target_os = "macos"))]
pub fn read_mac_keychain_password(_service: &str, _account: Option<&str>) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    #[test]
    fn decodes_utf8_and_utf16le_json_credential_blobs() {
        use super::decode_cred_blob;

        let json = r#"{"claudeAiOauth":{"accessToken":"tok"}}"#;
        assert_eq!(decode_cred_blob(json.as_bytes()).as_deref(), Some(json));

        let utf16_bytes: Vec<u8> = json.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(decode_cred_blob(&utf16_bytes).as_deref(), Some(json));
    }
}
