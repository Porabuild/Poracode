//! Secret sealing (`lc-safe:v1:` AES-256-GCM), `provider-secrets.json` store,
//! and native OS credential vault access (Windows Credential Manager / macOS Keychain).

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
#[cfg(any(target_os = "macos", test))]
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::secret_keyring::SecretKeyring;

pub const SECRET_PREFIX: &str = "lc-safe:v1:";
const PROVIDER_SECRETS_FILE: &str = "provider-secrets.json";

pub struct UsageSecretStore {
    cache_dir: PathBuf,
    keyring: Arc<SecretKeyring>,
    write_lock: Mutex<()>,
}

impl UsageSecretStore {
    pub fn new(base_dir: PathBuf) -> Self {
        Self {
            cache_dir: base_dir.join("cache"),
            keyring: SecretKeyring::for_root(&base_dir),
            write_lock: Mutex::new(()),
        }
    }

    pub fn cache_dir(&self) -> &PathBuf {
        &self.cache_dir
    }

    pub fn set_key_base64(&self, key_b64: &str) -> Result<(), String> {
        self.keyring.set_key_base64(key_b64)
    }

    pub fn encrypt_value(&self, plaintext: &str) -> Result<String, String> {
        self.keyring.seal(plaintext)
    }

    pub fn decrypt_value(&self, value: &str) -> Result<String, String> {
        self.keyring.open(value)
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
        crate::private_file::rename(&tmp, &path).map_err(|e| e.to_string())
    }
}

/// Read a generic Windows Credential Manager target blob as UTF-8 (or UTF-16LE fallback).
#[cfg(windows)]
pub fn read_windows_credential_target(target_name: &str) -> Option<String> {
    with_windows_credential(target_name, |cred| {
        // SAFETY: `CredentialBlob` points to `CredentialBlobSize` bytes while the
        // entry is on loan, and an entry on loan has a blob.
        let bytes = unsafe {
            std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
        };
        decode_cred_blob(bytes)
    })
}

/// Whether a generic Windows Credential Manager target holds a secret. The
/// secret itself is not looked at.
#[cfg(windows)]
pub fn windows_credential_present(target_name: &str) -> bool {
    with_windows_credential(target_name, |_| Some(())).is_some()
}

/// Lends a generic Windows Credential Manager entry that holds a secret.
#[cfg(windows)]
fn with_windows_credential<R>(
    target_name: &str,
    read: impl FnOnce(&windows::Win32::Security::Credentials::CREDENTIALW) -> Option<R>,
) -> Option<R> {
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
    read(cred)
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

/// Pause after a transient Keychain failure (such as an unanswered prompt
/// timeout) before background polling retries.
#[cfg(any(target_os = "macos", test))]
const TRANSIENT_KEYCHAIN_COOLDOWN: Duration = Duration::from_secs(60 * 60);

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug)]
enum KeychainRefusal {
    /// User explicitly declined or authentication failed; wait for manual refresh.
    UntilManualRefresh,
    /// Prompt timed out or failed transiently; pause background reads temporarily.
    Until(Instant),
}

/// Items the user refused, or left unanswered. Asking again on every poll
/// would prompt every time.
#[cfg(any(target_os = "macos", test))]
static REFUSED_ITEMS: Mutex<BTreeMap<String, KeychainRefusal>> = Mutex::new(BTreeMap::new());

/// A refresh the user asked for may prompt again.
#[cfg(any(target_os = "macos", test))]
pub(super) fn forget_keychain_refusals() {
    REFUSED_ITEMS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
}

#[cfg(not(any(target_os = "macos", test)))]
pub(super) fn forget_keychain_refusals() {}

/// `read` answers the exit code and output of `security`, or nothing when it
/// did not finish.
#[cfg(any(target_os = "macos", test))]
fn unless_refused(
    item: String,
    read: impl FnOnce() -> Option<(Option<i32>, Vec<u8>)>,
) -> Option<String> {
    unless_refused_at(item, Instant::now(), read)
}

#[cfg(any(target_os = "macos", test))]
fn unless_refused_at(
    item: String,
    now: Instant,
    read: impl FnOnce() -> Option<(Option<i32>, Vec<u8>)>,
) -> Option<String> {
    /// `errSecInteractionNotAllowed` (-25308 mod 256): keychain locked / non-interactive;
    /// macOS did not show a prompt, so retry on the next scheduled poll.
    const INTERACTION_NOT_ALLOWED: i32 = 36;
    /// `errSecItemNotFound` (-25300 mod 256): nothing was asked of the user.
    const NOT_FOUND: i32 = 44;
    /// `errSecAuthFailed` (-25293 mod 256): explicit auth failure.
    const AUTH_FAILED: i32 = 51;
    /// `errSecUserCanceled` (-128 mod 256): user clicked Deny / Cancel.
    const USER_CANCELED: i32 = 128;

    let refused = || {
        REFUSED_ITEMS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    };
    {
        let mut map = refused();
        match map.get(&item).copied() {
            Some(KeychainRefusal::UntilManualRefresh) => return None,
            Some(KeychainRefusal::Until(until)) if now < until => return None,
            Some(KeychainRefusal::Until(_)) => {
                map.remove(&item);
            }
            None => {}
        }
    }
    match read() {
        Some((Some(0), printed)) => {
            let value = String::from_utf8_lossy(&printed).trim().to_owned();
            (!value.is_empty()).then_some(value)
        }
        Some((Some(NOT_FOUND | INTERACTION_NOT_ALLOWED), _)) => None,
        Some((Some(USER_CANCELED | AUTH_FAILED), _)) => {
            refused().insert(item, KeychainRefusal::UntilManualRefresh);
            None
        }
        _ => {
            let until = now
                .checked_add(TRANSIENT_KEYCHAIN_COOLDOWN)
                .map_or(KeychainRefusal::UntilManualRefresh, KeychainRefusal::Until);
            refused().insert(item, until);
            None
        }
    }
}

/// Read a password string from macOS Keychain via `security find-generic-password`.
#[cfg(target_os = "macos")]
pub fn read_mac_keychain_password(service: &str, account: Option<&str>) -> Option<String> {
    let mut args = vec!["find-generic-password", "-s", service, "-w"];
    if let Some(acct) = account {
        args.push("-a");
        args.push(acct);
    }
    unless_refused(
        format!("{service}\n{}", account.unwrap_or_default()),
        || {
            let mut command = std::process::Command::new("/usr/bin/security");
            command.args(args);
            // Long enough to answer the permission prompt.
            let out = crate::native_supervisor::binary_exec::run_command_with_timeout(
                command,
                std::time::Duration::from_secs(120),
            )
            .ok()?;
            Some((out.status.code(), out.stdout))
        },
    )
}

#[cfg(not(target_os = "macos"))]
pub fn read_mac_keychain_password(_service: &str, _account: Option<&str>) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_refused_keychain_item_is_not_asked_for_again() {
        use super::{
            TRANSIENT_KEYCHAIN_COOLDOWN, forget_keychain_refusals, unless_refused,
            unless_refused_at,
        };
        use std::time::{Duration, Instant};

        forget_keychain_refusals();
        let item = || "fixture-refused".to_owned();
        let found = || Some((Some(0), b"secret\n".to_vec()));
        let absent = || Some((Some(44), Vec::new()));
        let locked = || Some((Some(36), Vec::new()));
        assert_eq!(unless_refused(item(), absent), None);
        assert_eq!(unless_refused(item(), found).as_deref(), Some("secret"));

        // Locked keychain (errSecInteractionNotAllowed = 36) is transient and
        // never permanently latches background reads.
        assert_eq!(unless_refused(item(), locked), None);
        assert_eq!(unless_refused(item(), found).as_deref(), Some("secret"));

        // Explicit user denial (128) stays latched even after the cooldown until
        // a manual refresh clears refusals.
        let t0 = Instant::now();
        assert_eq!(
            unless_refused_at(item(), t0, || Some((Some(128), Vec::new()))),
            None
        );
        assert_eq!(
            unless_refused_at(
                item(),
                t0 + TRANSIENT_KEYCHAIN_COOLDOWN + Duration::from_secs(1),
                found
            ),
            None
        );
        forget_keychain_refusals();
        assert_eq!(
            unless_refused_at(item(), t0, found).as_deref(),
            Some("secret")
        );

        // Timeout (None) cools down temporarily and auto-recovers after the window.
        assert_eq!(unless_refused_at(item(), t0, || None), None);
        assert_eq!(
            unless_refused_at(item(), t0 + Duration::from_secs(60), found),
            None
        );
        assert_eq!(
            unless_refused_at(item(), t0 + TRANSIENT_KEYCHAIN_COOLDOWN, found).as_deref(),
            Some("secret")
        );
    }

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
