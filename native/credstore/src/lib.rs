//! OS-native credential custody helper (`poracode-credstore`).
//!
//! The helper custody-seals one opaque 32-byte secret-storage key per
//! `(service, recordId)` pair through the platform OS store: macOS Keychain,
//! Windows per-user DPAPI (blob file), or Linux Secret Service via
//! `secret-tool`. Secrets travel only on stdin/stdout as a single JSON line;
//! they are never accepted on the command line and never printed to stderr.
//!
//! A test-vault mode (`PORACODE_CREDSTORE_TEST_VAULT_DIR`, absolute path)
//! backs the store with `0o600` JSON files inside that directory so headless
//! CI can exercise the real compiled binary without a GUI keychain.
//! Production never sets that variable.

mod mac_keychain_write;

use base64::Engine;
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

/// Helper name reported on the wire.
pub const HELPER_NAME: &str = "poracode-credstore";
/// Helper version reported on the wire.
pub const HELPER_VERSION: &str = "0.1.0";
/// Wire protocol version reported on the wire.
pub const PROTOCOL_VERSION: u64 = 1;
/// Exact custody key length in bytes.
pub const KEY_LEN: usize = 32;
/// Environment variable selecting the isolated file-backed test vault.
pub const TEST_VAULT_ENV: &str = "PORACODE_CREDSTORE_TEST_VAULT_DIR";

const MAX_RECORD_FILE_BYTES: u64 = 65_536;
#[cfg(target_os = "macos")]
const MACOS_ITEM_NOT_FOUND: i32 = -25_300;

/// OS custody backend name for this platform.
pub fn backend_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos-keychain"
    }
    #[cfg(windows)]
    {
        "windows-dpapi"
    }
    #[cfg(target_os = "linux")]
    {
        "linux-secret-service"
    }
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    {
        "unsupported"
    }
}

/// Platform name for the hello handshake (`darwin` | `win32` | `linux`).
pub fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// Architecture name for the hello handshake (`arm64` | `x64`).
pub fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

/// `--hello` payload.
pub fn hello_json() -> Value {
    let capabilities: &[&str] = if cfg!(target_os = "macos") {
        &["macos-keychain-write-v1"]
    } else {
        &[]
    };
    json!({
        "helper": HELPER_NAME,
        "helperVersion": HELPER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
        "backend": backend_name(),
        "capabilities": capabilities,
    })
}

/// Windows DPAPI record filename for `record_id`.
///
/// The name deliberately does not start with `secret-key.` so legacy
/// `secret-key.*` scans never misclassify the native record.
pub fn windows_record_filename(record_id: &str) -> String {
    format!("os-credential-{record_id}.dpapi")
}

/// Typed custody failures. Messages are generic and contain no secret,
/// path, or fingerprint data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoreError {
    /// A different key already occupies `(service, recordId)`.
    Collision,
    /// No record exists for `(service, recordId)`.
    NotFound,
    /// The OS store is unavailable (locked, no session bus, wrong user…).
    Unavailable,
    /// The request or stored record is malformed.
    Invalid,
}

impl StoreError {
    /// Stable machine-readable error code.
    pub fn code(self) -> &'static str {
        match self {
            StoreError::Collision => "collision",
            StoreError::NotFound => "not_found",
            StoreError::Unavailable => "unavailable",
            StoreError::Invalid => "invalid",
        }
    }

    /// Generic, secret-free message for the response line.
    pub fn message(self) -> &'static str {
        match self {
            StoreError::Collision => "A different credential record already exists.",
            StoreError::NotFound => "No credential record exists.",
            StoreError::Unavailable => "The OS credential store is unavailable.",
            StoreError::Invalid => "The credential operation input is invalid.",
        }
    }

    fn response(self) -> String {
        json!({ "ok": false, "code": self.code(), "message": self.message() }).to_string()
    }
}

/// Validate a service or record identifier: bounded, no path separators or
/// control characters, never `.`/`..`.
pub fn validate_identifier(value: &str) -> Result<(), StoreError> {
    if value.is_empty() || value.len() > 256 || value == "." || value == ".." {
        return Err(StoreError::Invalid);
    }
    if value
        .chars()
        .any(|ch| ch.is_control() || ch == '/' || ch == '\\')
    {
        return Err(StoreError::Invalid);
    }
    Ok(())
}

/// Decode a canonical base64 key and require exactly [`KEY_LEN`] bytes.
pub fn decode_key(key_base64: &str) -> Result<Vec<u8>, StoreError> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(key_base64)
        .map_err(|_| StoreError::Invalid)?;
    if decoded.len() != KEY_LEN
        || base64::engine::general_purpose::STANDARD.encode(&decoded) != key_base64
    {
        return Err(StoreError::Invalid);
    }
    Ok(decoded)
}

/// Encode key bytes as canonical base64.
pub fn encode_key(key: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(key)
}

/// A custody backend. `create` is only called after the dispatcher has
/// confirmed no readable record exists; implementations must still refuse
/// to silently replace a record they cannot account for.
pub trait Backend {
    /// `(available, generic reason)` probe.
    fn status(&self) -> (bool, Option<&'static str>);
    /// Read the key bytes for `(service, record_id)`.
    fn get(&self, service: &str, record_id: &str) -> Result<Vec<u8>, StoreError>;
    /// Create the record with `key`.
    fn create(&self, service: &str, record_id: &str, key: &[u8]) -> Result<(), StoreError>;
    /// Delete the record; `false` when none existed.
    fn delete(&self, service: &str, record_id: &str) -> Result<bool, StoreError>;
}

/// Seal `key` with create-if-absent collision protection.
/// Returns `Ok(true)` when created, `Ok(false)` when the identical key was
/// already stored, and [`StoreError::Collision`] for a different key.
pub fn seal_with_backend(
    backend: &dyn Backend,
    service: &str,
    record_id: &str,
    key: &[u8],
) -> Result<bool, StoreError> {
    validate_identifier(service)?;
    validate_identifier(record_id)?;
    if key.len() != KEY_LEN {
        return Err(StoreError::Invalid);
    }
    match backend.get(service, record_id) {
        Ok(existing) => {
            if existing.len() != KEY_LEN {
                return Err(StoreError::Invalid);
            }
            if existing == key {
                Ok(false)
            } else {
                Err(StoreError::Collision)
            }
        }
        Err(StoreError::NotFound) => {
            backend.create(service, record_id, key)?;
            Ok(true)
        }
        Err(error) => Err(error),
    }
}

/// Unseal and return exactly [`KEY_LEN`] key bytes.
pub fn unseal_with_backend(
    backend: &dyn Backend,
    service: &str,
    record_id: &str,
) -> Result<Vec<u8>, StoreError> {
    validate_identifier(service)?;
    validate_identifier(record_id)?;
    let key = backend.get(service, record_id)?;
    if key.len() != KEY_LEN {
        return Err(StoreError::Invalid);
    }
    Ok(key)
}

/// Delete the record for `(service, record_id)`.
pub fn delete_with_backend(
    backend: &dyn Backend,
    service: &str,
    record_id: &str,
) -> Result<bool, StoreError> {
    validate_identifier(service)?;
    validate_identifier(record_id)?;
    backend.delete(service, record_id)
}

enum VaultSelection {
    Active(PathBuf),
    Invalid,
    None,
}

fn test_vault_selection() -> VaultSelection {
    match std::env::var(TEST_VAULT_ENV) {
        Err(_) => VaultSelection::None,
        Ok(value) if value.is_empty() => VaultSelection::None,
        Ok(value) => {
            let path = PathBuf::from(value);
            if path.is_absolute() {
                VaultSelection::Active(path)
            } else {
                VaultSelection::Invalid
            }
        }
    }
}

/// Write `bytes` to `final_path` through an exclusively created `0o600`
/// sibling temp file, refusing to replace an existing record file.
fn write_record_file(final_path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    let parent = final_path.parent().ok_or(StoreError::Invalid)?;
    fs::create_dir_all(parent).map_err(|_| StoreError::Unavailable)?;
    let file_name = final_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(StoreError::Invalid)?;
    let temp_path = parent.join(format!(".{file_name}.{}.tmp", std::process::id()));
    let write_outcome = (|| -> Result<(), StoreError> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp_path)
            .map_err(|_| StoreError::Unavailable)?;
        file.write_all(bytes).map_err(|_| StoreError::Unavailable)?;
        file.flush().map_err(|_| StoreError::Unavailable)?;
        file.sync_all().map_err(|_| StoreError::Unavailable)?;
        Ok(())
    })();
    if let Err(error) = write_outcome {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    if final_path.exists() {
        let _ = fs::remove_file(&temp_path);
        return Err(StoreError::Collision);
    }
    fs::rename(&temp_path, final_path).map_err(|_| StoreError::Unavailable)
}

fn read_bounded_file(path: &Path) -> Result<Vec<u8>, StoreError> {
    let metadata = fs::metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            StoreError::NotFound
        } else {
            StoreError::Unavailable
        }
    })?;
    if !metadata.is_file() || metadata.len() > MAX_RECORD_FILE_BYTES {
        return Err(StoreError::Invalid);
    }
    fs::read(path).map_err(|_| StoreError::Unavailable)
}

/// Isolated file-backed vault used only when [`TEST_VAULT_ENV`] names an
/// absolute directory. Files are `vault-<recordId>.json` with `0o600`.
pub struct VaultBackend {
    dir: PathBuf,
}

impl VaultBackend {
    fn record_path(&self, record_id: &str) -> PathBuf {
        self.dir.join(format!("vault-{record_id}.json"))
    }
}

impl Backend for VaultBackend {
    fn status(&self) -> (bool, Option<&'static str>) {
        (true, None)
    }

    fn get(&self, service: &str, record_id: &str) -> Result<Vec<u8>, StoreError> {
        let bytes = read_bounded_file(&self.record_path(record_id))?;
        let text = String::from_utf8(bytes).map_err(|_| StoreError::Invalid)?;
        let value: Value = serde_json::from_str(&text).map_err(|_| StoreError::Invalid)?;
        if value.get("service").and_then(Value::as_str) != Some(service)
            || value.get("recordId").and_then(Value::as_str) != Some(record_id)
        {
            return Err(StoreError::Invalid);
        }
        let key_base64 = value
            .get("keyBase64")
            .and_then(Value::as_str)
            .ok_or(StoreError::Invalid)?;
        decode_key(key_base64)
    }

    fn create(&self, service: &str, record_id: &str, key: &[u8]) -> Result<(), StoreError> {
        let record = json!({
            "service": service,
            "recordId": record_id,
            "keyBase64": encode_key(key),
        });
        write_record_file(&self.record_path(record_id), record.to_string().as_bytes())
    }

    fn delete(&self, service: &str, record_id: &str) -> Result<bool, StoreError> {
        // The vault is keyed by recordId alone; a service mismatch means
        // the named record was never stored under this service.
        match self.get(service, record_id) {
            Ok(_) => {
                fs::remove_file(self.record_path(record_id))
                    .map_err(|_| StoreError::Unavailable)?;
                Ok(true)
            }
            Err(StoreError::NotFound) => Ok(false),
            Err(error) => Err(error),
        }
    }
}

#[cfg(target_os = "macos")]
struct MacosBackend;

#[cfg(target_os = "macos")]
impl Backend for MacosBackend {
    fn status(&self) -> (bool, Option<&'static str>) {
        use security_framework::passwords::get_generic_password;
        match get_generic_password("poracode-credstore-probe", "__poracode_status_probe__") {
            Ok(_) => (true, None),
            Err(error) if error.code() == MACOS_ITEM_NOT_FOUND => (true, None),
            Err(_) => (false, Some("unavailable")),
        }
    }

    fn get(&self, service: &str, record_id: &str) -> Result<Vec<u8>, StoreError> {
        use security_framework::passwords::get_generic_password;
        match get_generic_password(service, record_id) {
            Ok(bytes) => Ok(bytes),
            Err(error) if error.code() == MACOS_ITEM_NOT_FOUND => Err(StoreError::NotFound),
            Err(_) => Err(StoreError::Unavailable),
        }
    }

    fn create(&self, service: &str, record_id: &str, key: &[u8]) -> Result<(), StoreError> {
        use security_framework::passwords::set_generic_password;
        set_generic_password(service, record_id, key).map_err(|_| StoreError::Unavailable)
    }

    fn delete(&self, service: &str, record_id: &str) -> Result<bool, StoreError> {
        use security_framework::passwords::delete_generic_password;
        match delete_generic_password(service, record_id) {
            Ok(()) => Ok(true),
            Err(error) if error.code() == MACOS_ITEM_NOT_FOUND => Ok(false),
            Err(_) => Err(StoreError::Unavailable),
        }
    }
}

#[cfg(windows)]
fn dpapi_protect(data: &[u8]) -> Result<Vec<u8>, StoreError> {
    use std::slice;
    use windows::Win32::Foundation::HLOCAL;
    use windows::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData,
    };
    use windows::core::PCWSTR;

    // Per-user scope only: flags carry no machine-wide bit.
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).map_err(|_| StoreError::Invalid)?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let result = unsafe {
        CryptProtectData(
            &input,
            PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    match result {
        Ok(()) => {
            if output.pbData.is_null() {
                return Err(StoreError::Unavailable);
            }
            let sealed =
                unsafe { slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
            if !output.pbData.is_null() {
                unsafe {
                    let _ = windows::Win32::Foundation::LocalFree(Some(HLOCAL(
                        output.pbData.cast::<std::ffi::c_void>(),
                    )));
                }
            }
            Ok(sealed)
        }
        Err(_) => Err(StoreError::Unavailable),
    }
}

#[cfg(windows)]
fn dpapi_unprotect(data: &[u8]) -> Result<Vec<u8>, StoreError> {
    use std::slice;
    use windows::Win32::Foundation::HLOCAL;
    use windows::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptUnprotectData,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).map_err(|_| StoreError::Invalid)?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let result = unsafe {
        CryptUnprotectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    match result {
        Ok(()) => {
            if output.pbData.is_null() {
                return Err(StoreError::Unavailable);
            }
            let plain =
                unsafe { slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
            if !output.pbData.is_null() {
                unsafe {
                    let _ = windows::Win32::Foundation::LocalFree(Some(HLOCAL(
                        output.pbData.cast::<std::ffi::c_void>(),
                    )));
                }
            }
            Ok(plain)
        }
        Err(_) => Err(StoreError::Unavailable),
    }
}

#[cfg(windows)]
struct WindowsBackend {
    root_dir: Option<PathBuf>,
}

#[cfg(windows)]
impl WindowsBackend {
    fn record_path(&self, record_id: &str) -> Result<PathBuf, StoreError> {
        let root = self.root_dir.as_ref().ok_or(StoreError::Unavailable)?;
        Ok(root.join(windows_record_filename(record_id)))
    }
}

#[cfg(windows)]
impl Backend for WindowsBackend {
    fn status(&self) -> (bool, Option<&'static str>) {
        match dpapi_protect(&[7u8; KEY_LEN]).and_then(|sealed| dpapi_unprotect(&sealed)) {
            Ok(probe) if probe == [7u8; KEY_LEN] => (true, None),
            _ => (false, Some("unavailable")),
        }
    }

    fn get(&self, service: &str, record_id: &str) -> Result<Vec<u8>, StoreError> {
        let _ = service;
        let sealed = read_bounded_file(&self.record_path(record_id)?)?;
        dpapi_unprotect(&sealed)
    }

    fn create(&self, service: &str, record_id: &str, key: &[u8]) -> Result<(), StoreError> {
        let _ = service;
        let sealed = dpapi_protect(key)?;
        write_record_file(&self.record_path(record_id)?, &sealed)
    }

    fn delete(&self, service: &str, record_id: &str) -> Result<bool, StoreError> {
        let _ = service;
        match fs::remove_file(self.record_path(record_id)?) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err(StoreError::Unavailable),
        }
    }
}

#[cfg(target_os = "linux")]
struct LinuxBackend;

#[cfg(target_os = "linux")]
impl LinuxBackend {
    fn run_secret_tool(
        args: &[&str],
        stdin_data: Option<&[u8]>,
    ) -> Result<std::process::Output, StoreError> {
        use std::io::Write;
        use std::process::{Command, Stdio};

        let mut child = Command::new("secret-tool")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| StoreError::Unavailable)?;
        if let Some(data) = stdin_data
            && let Some(mut stdin) = child.stdin.take()
        {
            stdin.write_all(data).map_err(|_| StoreError::Unavailable)?;
        }
        child
            .wait_with_output()
            .map_err(|_| StoreError::Unavailable)
    }
}

#[cfg(target_os = "linux")]
impl Backend for LinuxBackend {
    fn status(&self) -> (bool, Option<&'static str>) {
        let probe = Self::run_secret_tool(
            &[
                "lookup",
                "app",
                "poracode-credstore-probe",
                "record_id",
                "__status__",
            ],
            None,
        );
        match probe {
            Ok(output) if output.status.success() => (true, None),
            // `secret-tool lookup` exits quietly with no match when the
            // Secret Service answered; a diagnostic on stderr means the
            // session bus or collection is unavailable instead.
            Ok(output) if output.stderr.is_empty() => (true, None),
            _ => (false, Some("unavailable")),
        }
    }

    fn get(&self, service: &str, record_id: &str) -> Result<Vec<u8>, StoreError> {
        let output =
            Self::run_secret_tool(&["lookup", "app", service, "record_id", record_id], None)?;
        if !output.status.success() {
            return Err(if output.stderr.is_empty() {
                StoreError::NotFound
            } else {
                StoreError::Unavailable
            });
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let encoded = text.trim_end_matches(['\r', '\n']);
        decode_key(encoded)
    }

    fn create(&self, service: &str, record_id: &str, key: &[u8]) -> Result<(), StoreError> {
        let encoded = encode_key(key);
        let output = Self::run_secret_tool(
            &[
                "store",
                "--label=Poracode credential",
                "app",
                service,
                "record_id",
                record_id,
            ],
            Some(encoded.as_bytes()),
        )?;
        if output.status.success() {
            Ok(())
        } else {
            Err(StoreError::Unavailable)
        }
    }

    fn delete(&self, service: &str, record_id: &str) -> Result<bool, StoreError> {
        let output =
            Self::run_secret_tool(&["clear", "app", service, "record_id", record_id], None)?;
        if output.status.success() {
            Ok(true)
        } else if output.stderr.is_empty() {
            Ok(false)
        } else {
            Err(StoreError::Unavailable)
        }
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
struct UnsupportedBackend;

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
impl Backend for UnsupportedBackend {
    fn status(&self) -> (bool, Option<&'static str>) {
        (false, Some("unavailable"))
    }

    fn get(&self, _service: &str, _record_id: &str) -> Result<Vec<u8>, StoreError> {
        Err(StoreError::Unavailable)
    }

    fn create(&self, _service: &str, _record_id: &str, _key: &[u8]) -> Result<(), StoreError> {
        Err(StoreError::Unavailable)
    }

    fn delete(&self, _service: &str, _record_id: &str) -> Result<bool, StoreError> {
        Err(StoreError::Unavailable)
    }
}

/// Select the active backend: the test vault when configured, otherwise the
/// platform OS store. `None` means a test-vault variable was set but is not
/// an absolute path — fail closed rather than falling back.
fn select_backend(root_dir: Option<&str>) -> Option<Box<dyn Backend>> {
    match test_vault_selection() {
        VaultSelection::Active(dir) => Some(Box::new(VaultBackend { dir })),
        VaultSelection::Invalid => None,
        VaultSelection::None => {
            #[cfg(target_os = "macos")]
            {
                let _ = root_dir;
                Some(Box::new(MacosBackend))
            }
            #[cfg(windows)]
            {
                Some(Box::new(WindowsBackend {
                    root_dir: root_dir.map(PathBuf::from),
                }))
            }
            #[cfg(target_os = "linux")]
            {
                let _ = root_dir;
                Some(Box::new(LinuxBackend))
            }
            #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
            {
                let _ = root_dir;
                Some(Box::new(UnsupportedBackend))
            }
        }
    }
}

fn string_field<'a>(value: &'a Value, name: &str) -> Result<&'a str, StoreError> {
    value
        .get(name)
        .and_then(Value::as_str)
        .ok_or(StoreError::Invalid)
}

/// Handle one `--op` JSON line and return the single JSON response line.
/// Responses never include key material on failure paths; the only secret
/// ever emitted is the requested key on a successful `unseal` stdout line.
pub fn handle_op_line(line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return StoreError::Invalid.response();
    }
    let request: Value = match serde_json::from_str(trimmed) {
        Ok(value) => value,
        Err(_) => return StoreError::Invalid.response(),
    };
    let op = match request.get("op").and_then(Value::as_str) {
        Some(op) => op.to_string(),
        None => return StoreError::Invalid.response(),
    };
    let root_dir = request.get("rootDir").and_then(Value::as_str);
    if op == "write_generic_password" {
        // A configured test vault must never fall through to the OS Keychain.
        if !matches!(test_vault_selection(), VaultSelection::None) {
            return StoreError::Unavailable.response();
        }
        let (Ok(service), Ok(account), Ok(password)) = (
            string_field(&request, "service"),
            string_field(&request, "account"),
            string_field(&request, "password"),
        ) else {
            return StoreError::Invalid.response();
        };
        if request.as_object().is_none_or(|fields| fields.len() != 4)
            || !mac_keychain_write::valid_target(service, account)
            || password.is_empty()
        {
            return StoreError::Invalid.response();
        }
        return match mac_keychain_write::write_generic_password(
            service,
            account,
            password.as_bytes(),
        ) {
            Ok(()) => json!({"ok": true}).to_string(),
            Err(mac_keychain_write::GenericError::InvalidInput) => StoreError::Invalid.response(),
            Err(mac_keychain_write::GenericError::Unavailable) => {
                StoreError::Unavailable.response()
            }
        };
    }
    if op == "status" {
        return match select_backend(root_dir) {
            Some(backend) => {
                let (available, reason) = backend.status();
                let mut response = json!({
                    "ok": true,
                    "available": available,
                    "backend": backend_name(),
                });
                if let Some(reason) = reason {
                    response["reason"] = json!(reason);
                }
                response.to_string()
            }
            None => json!({
                "ok": true,
                "available": false,
                "backend": backend_name(),
                "reason": "unavailable",
            })
            .to_string(),
        };
    }
    let backend = match select_backend(root_dir) {
        Some(backend) => backend,
        None => return StoreError::Unavailable.response(),
    };
    let service = match string_field(&request, "service") {
        Ok(value) => value.to_string(),
        Err(error) => return error.response(),
    };
    let record_id = match string_field(&request, "recordId") {
        Ok(value) => value.to_string(),
        Err(error) => return error.response(),
    };
    match op.as_str() {
        "seal" => {
            let key_base64 = match string_field(&request, "keyBase64") {
                Ok(value) => value.to_string(),
                Err(error) => return error.response(),
            };
            if let Some(create_if_absent) = request.get("createIfAbsent")
                && !create_if_absent.is_boolean()
            {
                return StoreError::Invalid.response();
            }
            let key = match decode_key(&key_base64) {
                Ok(key) => key,
                Err(error) => return error.response(),
            };
            match seal_with_backend(backend.as_ref(), &service, &record_id, &key) {
                Ok(created) => json!({ "ok": true, "created": created }).to_string(),
                Err(error) => error.response(),
            }
        }
        "unseal" => match unseal_with_backend(backend.as_ref(), &service, &record_id) {
            Ok(key) => json!({ "ok": true, "keyBase64": encode_key(&key) }).to_string(),
            Err(error) => error.response(),
        },
        "delete" => match delete_with_backend(backend.as_ref(), &service, &record_id) {
            Ok(deleted) => json!({ "ok": true, "deleted": deleted }).to_string(),
            Err(error) => error.response(),
        },
        _ => StoreError::Invalid.response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key(fill: u8) -> Vec<u8> {
        vec![fill; KEY_LEN]
    }

    #[test]
    fn hello_reports_protocol_one_and_platform_backend() {
        let hello = hello_json();
        assert_eq!(
            hello.get("helper").and_then(Value::as_str),
            Some(HELPER_NAME)
        );
        assert_eq!(
            hello.get("helperVersion").and_then(Value::as_str),
            Some(HELPER_VERSION)
        );
        assert_eq!(
            hello.get("protocolVersion").and_then(Value::as_u64),
            Some(PROTOCOL_VERSION)
        );
        assert!(hello.get("platform").and_then(Value::as_str).is_some());
        assert!(hello.get("arch").and_then(Value::as_str).is_some());
        assert!(matches!(
            hello.get("backend").and_then(Value::as_str),
            Some("macos-keychain" | "windows-dpapi" | "linux-secret-service")
        ));
    }

    #[test]
    fn key_decoding_requires_exactly_32_canonical_bytes() {
        let good = encode_key(&test_key(3));
        assert_eq!(decode_key(&good), Ok(test_key(3)));
        assert_eq!(
            decode_key(&encode_key(&test_key(3)[..31])),
            Err(StoreError::Invalid)
        );
        let mut thirty_three = test_key(3);
        thirty_three.push(0);
        assert_eq!(
            decode_key(&encode_key(&thirty_three)),
            Err(StoreError::Invalid)
        );
        assert_eq!(decode_key("not base64!"), Err(StoreError::Invalid));
        assert_eq!(decode_key(""), Err(StoreError::Invalid));
    }

    #[test]
    fn vault_round_trip_covers_idempotent_seal_collision_and_delete()
    -> Result<(), Box<dyn std::error::Error>> {
        let kept = tempfile::tempdir()?;
        let backend = VaultBackend {
            dir: kept.path().to_path_buf(),
        };
        let key = test_key(9);
        assert_eq!(seal_with_backend(&backend, "svc", "rec-1", &key), Ok(true));
        assert_eq!(
            unseal_with_backend(&backend, "svc", "rec-1"),
            Ok(key.clone())
        );
        // Identical re-seal is idempotent, different key collides.
        assert_eq!(seal_with_backend(&backend, "svc", "rec-1", &key), Ok(false));
        assert_eq!(
            seal_with_backend(&backend, "svc", "rec-1", &test_key(10)),
            Err(StoreError::Collision)
        );
        assert_eq!(unseal_with_backend(&backend, "svc", "rec-1"), Ok(key));
        assert_eq!(delete_with_backend(&backend, "svc", "rec-1"), Ok(true));
        assert_eq!(
            unseal_with_backend(&backend, "svc", "rec-1"),
            Err(StoreError::NotFound)
        );
        assert_eq!(delete_with_backend(&backend, "svc", "rec-1"), Ok(false));
        Ok(())
    }

    #[test]
    fn vault_rejects_wrong_service_and_short_keys() -> Result<(), Box<dyn std::error::Error>> {
        let kept = tempfile::tempdir()?;
        let backend = VaultBackend {
            dir: kept.path().to_path_buf(),
        };
        assert_eq!(
            seal_with_backend(&backend, "svc", "rec-2", &test_key(1)[..31]),
            Err(StoreError::Invalid)
        );
        assert_eq!(
            seal_with_backend(&backend, "svc", "rec-2", &test_key(1)),
            Ok(true)
        );
        assert_eq!(
            unseal_with_backend(&backend, "other-svc", "rec-2"),
            Err(StoreError::Invalid)
        );
        Ok(())
    }

    #[test]
    fn windows_record_filename_never_uses_legacy_prefix() {
        let name = windows_record_filename("record-123");
        assert_eq!(name, "os-credential-record-123.dpapi");
        assert!(!name.starts_with("secret-key."));
    }

    #[test]
    fn identifiers_reject_path_separators() {
        assert_eq!(validate_identifier(""), Err(StoreError::Invalid));
        assert_eq!(validate_identifier("../escape"), Err(StoreError::Invalid));
        assert_eq!(validate_identifier("a/b"), Err(StoreError::Invalid));
        assert_eq!(validate_identifier("a\\b"), Err(StoreError::Invalid));
        assert_eq!(validate_identifier(".."), Err(StoreError::Invalid));
        assert_eq!(validate_identifier("poracode-host-credentials"), Ok(()));
    }

    #[test]
    fn malformed_op_lines_fail_closed_without_secrets() {
        assert!(handle_op_line("").contains("\"code\":\"invalid\""));
        let unknown = handle_op_line("{\"op\":\"bogus\"}");
        assert!(unknown.contains("\"code\":\"invalid\""));
        let bad_key = handle_op_line(
            "{\"op\":\"seal\",\"service\":\"svc\",\"recordId\":\"rec\",\"keyBase64\":\"AA==\"}",
        );
        assert!(bad_key.contains("\"code\":\"invalid\""));
        assert!(!bad_key.contains("AA=="));
    }
}
