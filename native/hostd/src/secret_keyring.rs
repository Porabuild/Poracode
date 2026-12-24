//! The host's secret-storage key, shared by everything that seals or opens a
//! stored credential.
//!
//! One keyring exists per data root. Values sealed under any other key can
//! never be read back, so no caller may invent a key of its own.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;

use crate::managed_secret;

const KEY_FILE: &str = "secret-key.headless";
const CREDENTIAL_STATE_FILE: &str = "host-credentials.json";

static KEYRINGS: LazyLock<Mutex<HashMap<PathBuf, Arc<SecretKeyring>>>> =
    LazyLock::new(Mutex::default);

#[derive(Default)]
struct KeyState {
    key: Option<[u8; 32]>,
    /// The desktop app owns the key and hands it over during `initialize`.
    supplied_by_desktop: bool,
}

pub struct SecretKeyring {
    root: PathBuf,
    state: Mutex<KeyState>,
}

impl SecretKeyring {
    pub fn for_root(root: &Path) -> Arc<Self> {
        let root = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
        let mut keyrings = KEYRINGS.lock().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(keyrings.entry(root.clone()).or_insert_with(|| {
            Arc::new(Self {
                root,
                state: Mutex::default(),
            })
        }))
    }

    /// Only the desktop app may provide the key for this root. Until it does,
    /// sealing and opening fail; a key file is neither read nor created.
    pub fn require_desktop_key(&self) {
        self.lock().supplied_by_desktop = true;
    }

    pub fn set_key_base64(&self, raw: &str) -> Result<(), String> {
        let key = managed_secret::decode_secret_storage_key(raw)?;
        self.lock().key = Some(key);
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, KeyState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn existing_key(&self, state: &mut KeyState) -> Result<Option<[u8; 32]>, String> {
        if state.key.is_some() {
            return Ok(state.key);
        }
        if let Some(key) = managed_secret::configured_storage_key()? {
            return Ok(Some(key));
        }
        if state.supplied_by_desktop {
            return Err("The desktop app has not supplied the secret storage key.".to_owned());
        }
        let raw = match std::fs::read_to_string(self.root.join(KEY_FILE)) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("Cannot read the secret storage key: {error}")),
        };
        let key = managed_secret::decode_secret_storage_key(&raw)
            .map_err(|error| format!("Headless secret key file invalid: {error}"))?;
        if let Some(expected) = self.credential_state()?["keyFingerprint"].as_str()
            && expected != fingerprint(&key)
        {
            return Err("The stored secret key does not belong to this host.".to_owned());
        }
        state.key = Some(key);
        Ok(Some(key))
    }

    fn credential_state(&self) -> Result<Value, String> {
        match std::fs::read(self.root.join(CREDENTIAL_STATE_FILE)) {
            Ok(raw) => serde_json::from_slice(&raw)
                .map_err(|_| "Host credential state is unreadable.".to_owned()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
            Err(error) => Err(format!("Cannot read host credential state: {error}")),
        }
    }

    /// Resolve the key for sealing. A standalone root that never had a key gets
    /// one; a root whose recorded key is missing or held elsewhere is refused.
    fn sealing_key(&self) -> Result<[u8; 32], String> {
        let mut state = self.lock();
        if let Some(key) = self.existing_key(&mut state)? {
            return Ok(key);
        }
        if !self.credential_state()?.is_null() {
            return Err(
                "This host's secret storage key is not available; no key was created.".to_owned(),
            );
        }
        let entries = std::fs::read_dir(&self.root)
            .map_err(|error| format!("Cannot read the host data folder: {error}"))?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            if entry
                .file_name()
                .to_string_lossy()
                .starts_with("secret-key.")
            {
                return Err("Another secret storage key exists; no key was created.".to_owned());
            }
        }
        let mut key = [0u8; 32];
        getrandom::fill(&mut key)
            .map_err(|error| format!("Failed to generate secret encryption key: {error}"))?;
        crate::private_file::replace(&self.root.join(KEY_FILE), &STANDARD.encode(key))
            .map_err(|error| format!("Failed to save the secret storage key: {error}"))?;
        state.key = Some(key);
        Ok(key)
    }

    /// A session-only host must not be handed a secret that would outlive it.
    pub(crate) fn assert_can_persist(&self) -> Result<(), String> {
        if self.credential_state()?["mode"] == "session-only" {
            return Err(
                "This host uses session-only credential custody and cannot persist secrets."
                    .to_owned(),
            );
        }
        Ok(())
    }

    pub fn seal(&self, plaintext: &str) -> Result<String, String> {
        if managed_secret::is_sealed_secret(plaintext) {
            return Ok(plaintext.to_owned());
        }
        managed_secret::seal_secret_with_key(&self.sealing_key()?, plaintext)
    }

    /// Open a sealed value. Values stored before sealing existed pass through.
    pub fn open(&self, value: &str) -> Result<String, String> {
        if !managed_secret::is_sealed_secret(value) {
            return Ok(value.to_owned());
        }
        let key = self
            .existing_key(&mut self.lock())?
            .ok_or_else(|| "Poracode secret storage key is not initialized.".to_owned())?;
        managed_secret::open_secret_with_key(&key, value)
    }

    /// Open every sealed value in place. The error names the first variable
    /// that cannot be opened, never its value.
    pub fn open_all(&self, values: &mut BTreeMap<String, String>) -> Result<(), String> {
        for (name, value) in values.iter_mut() {
            *value = self
                .open(value)
                .map_err(|error| format!("The saved value of {name} cannot be read. {error}"))?;
        }
        Ok(())
    }
}

fn fingerprint(key: &[u8; 32]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(key)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn key_file(root: &Path) -> PathBuf {
        root.join(KEY_FILE)
    }

    #[test]
    fn every_caller_of_a_root_shares_the_desktop_key_and_none_mints_one() {
        let dir = tempfile::tempdir().expect("root");
        let keyring = SecretKeyring::for_root(dir.path());
        keyring.require_desktop_key();
        assert!(keyring.seal("value").is_err());
        assert!(!key_file(dir.path()).exists());

        // A stray key file from an older build must not be picked up either.
        std::fs::write(key_file(dir.path()), STANDARD.encode([9u8; 32])).expect("stray");
        assert!(keyring.seal("value").is_err());

        keyring
            .set_key_base64(&STANDARD.encode([7u8; 32]))
            .expect("desktop key");
        let sealed = keyring.seal("value").expect("seal");
        assert_eq!(
            managed_secret::open_secret_with_key(&[7u8; 32], &sealed).as_deref(),
            Ok("value")
        );
        assert_eq!(
            SecretKeyring::for_root(dir.path()).open(&sealed).as_deref(),
            Ok("value")
        );
    }

    #[test]
    fn a_standalone_root_creates_its_key_once() {
        let dir = tempfile::tempdir().expect("root");
        let keyring = SecretKeyring::for_root(dir.path());
        assert!(keyring.open("lc-safe:v1:a:b:c").is_err());
        assert!(!key_file(dir.path()).exists());
        let sealed = keyring.seal("value").expect("seal");
        let stored = std::fs::read_to_string(key_file(dir.path())).expect("key file");
        let restarted = SecretKeyring {
            root: dir.path().to_path_buf(),
            state: Mutex::default(),
        };
        assert_eq!(restarted.open(&sealed).as_deref(), Ok("value"));
        restarted.seal("second").expect("seal");
        assert_eq!(
            std::fs::read_to_string(key_file(dir.path())).expect("key file"),
            stored
        );
    }

    #[test]
    fn a_missing_foreign_or_mismatched_key_is_never_replaced() {
        for (name, contents) in [
            (
                CREDENTIAL_STATE_FILE,
                json!({"mode": "os-sealed"}).to_string(),
            ),
            (
                CREDENTIAL_STATE_FILE,
                json!({"mode": "headless-file"}).to_string(),
            ),
            (CREDENTIAL_STATE_FILE, "damaged".to_owned()),
            ("secret-key.safe", "sealed by the desktop".to_owned()),
        ] {
            let dir = tempfile::tempdir().expect("root");
            std::fs::write(dir.path().join(name), contents).expect("fixture");
            assert!(SecretKeyring::for_root(dir.path()).seal("value").is_err());
            assert!(!key_file(dir.path()).exists());
        }

        let dir = tempfile::tempdir().expect("root");
        std::fs::write(key_file(dir.path()), STANDARD.encode([9u8; 32])).expect("key");
        std::fs::write(
            dir.path().join(CREDENTIAL_STATE_FILE),
            json!({"mode": "headless-file", "keyFingerprint": fingerprint(&[7u8; 32])}).to_string(),
        )
        .expect("state");
        assert!(SecretKeyring::for_root(dir.path()).seal("value").is_err());
    }
}
