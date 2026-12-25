//! Provider-isolated usage collectors registered behind a static table.
//!
//! Each provider's HTTP/CLI/credential logic lives in its own isolated function
//! under [`oauth_providers`] or [`cloud_and_cli`]; shared dispatchers only look
//! up entries by `CollectorSpec::id`.

mod claude_token;
pub mod cloud_and_cli;
mod codex_token;
mod factory_credentials;
mod grok_sdk;
mod grok_token;
mod grok_web;
mod kimi_token;
pub(super) mod local_activity;
mod muse_dashboard;
pub mod oauth_providers;
mod opencode_web;
mod qwen;
#[cfg(test)]
pub(in crate::native_supervisor) mod test_server;
mod token_file;
mod wsl_signins;
pub use wsl_signins::WslSignIns;

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Map, Value, json};

use crate::native_supervisor::binary_exec::user_home_dir;
use crate::native_supervisor::providers::{SidecarAccount, sidecar_account};

use super::secrets::UsageSecretStore;

const MAX_USAGE_HTTP_BYTES: usize = 2 * 1024 * 1024;
pub const USER_AGENT: &str = "Poracode";

pub struct CollectorContext {
    pub provider_id: String,
    pub secrets: Arc<UsageSecretStore>,
    pub http: ureq::Agent,
    pub env_overrides: BTreeMap<String, String>,
    pub now_ms: u64,
    pub isolated_home: bool,
    /// Stands in for the whole machine: with a folder here, no process
    /// environment, OS credential store or installed CLI is consulted.
    pub home: Option<PathBuf>,
    /// Distributions that may hold a sign-in Windows does not.
    pub wsl: Option<Arc<WslSignIns>>,
    /// Exact post-write file generation recorded when this collector renewed a
    /// profile credential file in place, so the host can adopt the new scope
    /// without accepting unrelated external credential swaps.
    pub renewed_generation: Mutex<Option<String>>,
}

/// Test builds never reach the user's home, environment or credential stores,
/// so no test can read a real sign-in or renew it in place.
const REAL_MACHINE: bool = !cfg!(test);

fn real_home() -> Option<PathBuf> {
    REAL_MACHINE.then(user_home_dir).flatten()
}

fn real_env(key: &str) -> Option<std::ffi::OsString> {
    REAL_MACHINE.then(|| env::var_os(key)).flatten()
}

impl CollectorContext {
    fn real_machine(&self) -> bool {
        REAL_MACHINE && self.home.is_none()
    }

    pub fn env_var(&self, key: &str) -> Option<String> {
        if let Some(val) = self.env_overrides.get(key) {
            let trimmed = val.trim();
            return (!trimmed.is_empty()).then(|| trimmed.to_owned());
        }
        self.process_env(key)
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    }

    /// The host process's own variable, which a profile never inherits.
    fn process_env(&self, key: &str) -> Option<String> {
        (!self.isolated_home && self.real_machine())
            .then(|| env::var(key).ok())
            .flatten()
    }

    /// A profile names its own account, so it never borrows a distribution's.
    fn wsl(&self) -> Option<&WslSignIns> {
        self.wsl.as_deref().filter(|_| !self.isolated_home)
    }

    pub fn home_dir(&self) -> Option<PathBuf> {
        self.home.clone().or_else(real_home)
    }

    fn windows_credential(&self, target: &str) -> Option<String> {
        self.real_machine()
            .then(|| super::secrets::read_windows_credential_target(target))
            .flatten()
    }

    fn find_windows_credential(&self, matches: impl Fn(&str, &str) -> bool) -> Option<String> {
        self.real_machine()
            .then(|| super::secrets::find_windows_credential_matching(matches))
            .flatten()
    }

    #[cfg(target_os = "macos")]
    fn mac_keychain(&self, service: &str, account: Option<&str>) -> Option<String> {
        self.real_machine()
            .then(|| super::secrets::read_mac_keychain_password(service, account))
            .flatten()
    }

    /// A provider CLI answers for the signed-in user.
    fn resolve_cli(&self, name: &str) -> Option<PathBuf> {
        self.real_machine()
            .then(|| crate::native_supervisor::binary_exec::resolve_binary(name))
            .flatten()
    }

    pub fn secret(&self, key: &str) -> Option<String> {
        self.secrets
            .get_usage_secret(&self.provider_id, key)
            .or_else(|| {
                let base = self.provider_id.split(':').next()?;
                if base != self.provider_id && !self.isolated_home {
                    self.secrets.get_usage_secret(base, key)
                } else {
                    None
                }
            })
    }

    pub fn set_secret(&self, key: &str, plaintext: &str) {
        let _ = self
            .secrets
            .set_usage_secret(&self.provider_id, key, plaintext);
    }

    pub fn with_provider_id(&self, snapshot: Value) -> Value {
        let mut obj = snapshot.as_object().cloned().unwrap_or_default();
        obj.insert("providerId".into(), json!(self.provider_id));
        Value::Object(obj)
    }
}

pub struct HttpReply {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
    /// The body as received, for answers that are not text.
    pub bytes: Vec<u8>,
}

pub type CollectorFn = fn(&CollectorContext) -> Value;

#[derive(Clone, Copy)]
pub struct CollectorSpec {
    pub id: &'static str,
    pub default_interval_minutes: u64,
    pub backoff_ms: &'static [u64],
    pub home_env_key: Option<&'static str>,
    /// Names the default account, from the shared settings. A cached reading is
    /// reused only while the answer stays the same. Only its hash is stored.
    pub account: Option<fn(&Value) -> Option<String>>,
    /// Carry forward the last known plan for the same account when a healthy
    /// reading reports windows without naming the tier (for example, a CLI
    /// whose zero-usage response omits the subscription label).
    pub retain_plan_when_omitted: bool,
    pub collect: CollectorFn,
}

const SLOW_BACKOFF_MS: &[u64] = &[15 * 60_000, 30 * 60_000, 60 * 60_000];

pub const BUILTIN_COLLECTORS: &[CollectorSpec] = &[
    CollectorSpec {
        id: "claude",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: Some("CLAUDE_CONFIG_DIR"),
        account: Some(claude_account),
        retain_plan_when_omitted: false,
        collect: oauth_providers::collect_claude,
    },
    CollectorSpec {
        id: "codex",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: Some("CODEX_HOME"),
        account: None,
        retain_plan_when_omitted: false,
        collect: oauth_providers::collect_codex,
    },
    CollectorSpec {
        id: "copilot",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: oauth_providers::collect_copilot,
    },
    CollectorSpec {
        id: "grok",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: Some("GROK_HOME"),
        account: Some(grok_account),
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_grok,
    },
    CollectorSpec {
        id: "gemini",
        default_interval_minutes: 30,
        backoff_ms: &[],
        home_env_key: Some("GEMINI_CLI_HOME"),
        account: Some(gemini_account),
        retain_plan_when_omitted: false,
        collect: oauth_providers::collect_gemini,
    },
    CollectorSpec {
        id: "commandcode",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: oauth_providers::collect_commandcode,
    },
    CollectorSpec {
        id: "muse",
        default_interval_minutes: 15,
        backoff_ms: SLOW_BACKOFF_MS,
        home_env_key: None,
        account: Some(default_muse_account),
        retain_plan_when_omitted: true,
        collect: cloud_and_cli::collect_muse,
    },
    CollectorSpec {
        id: "factory",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_factory,
    },
    CollectorSpec {
        id: "zai",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_zai,
    },
    CollectorSpec {
        id: "devin",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: Some("DEVIN_CONFIG_DIR"),
        account: None,
        retain_plan_when_omitted: false,
        collect: oauth_providers::collect_devin,
    },
    CollectorSpec {
        id: "kimi",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_kimi,
    },
    CollectorSpec {
        id: "qwen",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_qwen,
    },
    CollectorSpec {
        id: "qoder",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_qoder,
    },
    CollectorSpec {
        id: "antigravity",
        default_interval_minutes: 0,
        backoff_ms: SLOW_BACKOFF_MS,
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_antigravity,
    },
    CollectorSpec {
        id: "opencode",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_opencode,
    },
    CollectorSpec {
        id: "fx",
        default_interval_minutes: 0,
        backoff_ms: &[],
        home_env_key: None,
        account: None,
        retain_plan_when_omitted: false,
        collect: cloud_and_cli::collect_fx,
    },
];

/// The SDK whose API key can also read a provider's quota.
fn sdk_account(id: &str) -> Option<&'static SidecarAccount> {
    match id {
        "grok" => sidecar_account("cursor"),
        _ => None,
    }
}

/// What the default account's collector reads besides the host's environment:
/// the SDK key saved in Settings, opened. A profile never gets it.
pub(super) fn default_env_overrides(
    spec_id: &str,
    settings_doc: &Value,
    secrets: &UsageSecretStore,
) -> BTreeMap<String, String> {
    sdk_account(spec_id)
        .and_then(|account| {
            let key = secrets
                .decrypt_value(account.saved_key(settings_doc)?)
                .ok()?;
            Some((account.key_env.to_owned(), key))
        })
        .into_iter()
        .collect()
}

pub fn find_collector_spec(id: &str) -> Option<&'static CollectorSpec> {
    let base = id.split(':').next().unwrap_or(id);
    BUILTIN_COLLECTORS.iter().find(|c| c.id == base)
}

#[derive(Clone)]
pub struct ProfileUsageTarget {
    pub provider_id: String,
    pub spec: &'static CollectorSpec,
    pub env_overrides: BTreeMap<String, String>,
    pub isolated_home: bool,
}

pub fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if (trimmed.starts_with("~/") || trimmed.starts_with("~\\"))
        && let Some(home) = real_home()
    {
        return home.join(&trimmed[2..]).to_string_lossy().into_owned();
    }
    trimmed.to_owned()
}

pub(super) fn profile_credential_generation(id: &str, instance: &Value) -> Option<String> {
    let driver = id.split_once(':')?.0;
    let field = match driver {
        "claude" => "/config/configDir",
        "codex" | "gemini" => "/config/homeDir",
        _ => return None,
    };
    let home = instance.pointer(field)?.as_str()?.trim();
    let home = PathBuf::from(expand_tilde_path(home));
    let path = if driver == "claude" {
        home.join(".credentials.json")
    } else if driver == "codex" {
        home.join("auth.json")
    } else {
        return Some(gemini_credential_generation(&home));
    };
    Some(credential_file_generation(&path))
}

pub(super) fn gemini_credential_generation(home: &Path) -> String {
    let dir = if home.file_name().is_some_and(|name| name == ".gemini") {
        home.to_path_buf()
    } else {
        home.join(".gemini")
    };
    let path = dir.join("oauth_creds.json");
    format!("billing-v1:{path:?}:{}", credential_file_generation(&path))
}

fn default_gemini_credential_generation() -> Option<String> {
    let home = ["GEMINI_CLI_HOME", "GEMINI_HOME"]
        .iter()
        .find_map(|key| {
            real_env(key)
                .and_then(|value| value.into_string().ok())
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        })
        .map(PathBuf::from)
        .or_else(|| real_home().map(|home| home.join(".gemini")))?;
    Some(gemini_credential_generation(&home))
}

fn gemini_account(_settings: &Value) -> Option<String> {
    default_gemini_credential_generation().or_else(|| Some("unavailable".into()))
}

fn claude_account(_settings: &Value) -> Option<String> {
    env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .map(|dir| dir.trim().to_owned())
        .filter(|dir| !dir.is_empty())
}

/// A saved or inherited SDK key decides which account is read.
fn grok_account(settings: &Value) -> Option<String> {
    let account = sdk_account("grok")?;
    let saved = account.saved_key(settings).map(str::to_owned);
    saved.or_else(|| {
        std::iter::once(account.key_env)
            .chain(account.aliases.iter().copied())
            .find_map(|name| real_env(name)?.into_string().ok())
            .filter(|key| !key.trim().is_empty())
    })
}

/// Who the Muse CLI is signed in as, from the parts of its sign-in file that
/// are not secrets. A cached quota belongs to that account.
fn default_muse_account(_settings: &Value) -> Option<String> {
    let set = |key| {
        real_env(key)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    let path = set("MUSE_AUTH_PATH").or_else(|| {
        set("XDG_CONFIG_HOME")
            .or_else(|| real_home().map(|home| home.join(".config")))
            .map(|config| config.join("muse/auth.json"))
    })?;
    Some(muse_account(
        &std::fs::read_to_string(path).unwrap_or_default(),
    ))
}

fn muse_account(sign_in: &str) -> String {
    let parsed: Value = serde_json::from_str(sign_in).unwrap_or_default();
    let meta = &parsed["providers"]["meta"];
    ["user_email", "mechanism", "storage", "obtained_via"]
        .map(|key| meta[key].as_str().unwrap_or_default().trim().to_lowercase())
        .join("\n")
}

fn credential_file_generation(path: &Path) -> String {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => metadata,
        Ok(_) => return "not-file".into(),
        Err(error) => return format!("metadata-error:{:?}", error.kind()),
    };
    let mut generation = format!(
        "{}:{:?}:{:?}",
        metadata.len(),
        metadata.modified().ok(),
        metadata.created().ok()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        generation.push_str(&format!(
            ":{}:{}:{}:{}",
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec()
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let identity = std::fs::OpenOptions::new()
            .read(true)
            .access_mode(0)
            .open(path)
            .ok()
            .and_then(|file| crate::windows_file::from_file(&file).ok());
        generation.push_str(&format!(":{identity:?}"));
    }
    generation
}

fn devin_account_dir(base: &Path, owner: &str) -> Option<PathBuf> {
    if owner.is_empty() || owner.len() > 256 {
        return None;
    }
    let name: String = owner
        .encode_utf16()
        .take(48)
        .map(|c| match u8::try_from(c) {
            Ok(c) if c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-') => char::from(c),
            _ => '_',
        })
        .collect();
    let root = base.join(format!("{name}-{}", crate::auth::sha256_hex(owner)));
    let data = if cfg!(windows) {
        root.clone()
    } else {
        root.join("data")
    };
    let config = if cfg!(windows) {
        root.clone()
    } else {
        root.join("config")
    };
    let manifest = root.join("poracode-account.json");
    let dir = data.join("devin");
    for path in [
        &root,
        &data,
        &config,
        &dir,
        &manifest,
        &dir.join("credentials.toml"),
    ] {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_symlink() => return None,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    if !fs::symlink_metadata(&manifest).ok()?.is_file() {
        return None;
    }
    match fs::symlink_metadata(dir.join("credentials.toml")) {
        Ok(meta) if !meta.is_file() => return None,
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let file = fs::File::open(manifest).ok()?;
    let mut bytes = Vec::new();
    file.take(64 * 1024 + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 64 * 1024 {
        return None;
    }
    let record: Value = serde_json::from_slice(&bytes).ok()?;
    if record["format"] != 1 || record["kind"] != "devin-account-root" || record["ownerId"] != owner
    {
        return None;
    }
    Some(dir)
}

fn devin_profile_dir(owner: &str) -> Option<PathBuf> {
    let home = real_home()?;
    let base = if cfg!(windows) {
        real_env("APPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"))
    } else {
        real_env("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
    };
    if !base.is_absolute() {
        return None;
    }
    devin_account_dir(&base.join("Poracode/devin-accounts"), owner)
}

pub(super) fn profile_identity(
    map_key: &str,
    instance: &Value,
) -> Option<(String, &'static CollectorSpec)> {
    if instance.get("enabled").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let driver = instance
        .get("driver")
        .or_else(|| instance.get("kind"))?
        .as_str()?
        .trim();
    // A profile saved under a former name is still its provider's.
    let driver = crate::agent_profiles::profile_driver(driver).map_or(driver, |known| known.driver);
    let spec = find_collector_spec(driver)?;
    let home_field = match spec.id {
        "claude" => Some("/config/configDir"),
        "codex" | "gemini" => Some("/config/homeDir"),
        _ => None,
    };
    if let Some(field) = home_field
        && instance
            .pointer(field)
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
    {
        return None;
    }
    let raw_id = instance
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(map_key);
    if spec.id == "devin"
        && (instance
            .pointer("/config/auth/kind")
            .and_then(Value::as_str)
            != Some("isolated-owner")
            || instance
                .pointer("/config/format")
                .is_some_and(|v| v.as_u64().is_none_or(|n| !matches!(n, 1 | 2)))
            || raw_id.is_empty())
    {
        return None;
    }
    let provider_id = if raw_id.starts_with(&format!("{driver}:")) {
        raw_id.to_owned()
    } else {
        format!("{driver}:{raw_id}")
    };
    Some((provider_id, spec))
}

pub fn extract_profile_targets(
    settings_doc: &Value,
    secrets: &UsageSecretStore,
    data_root: &Path,
) -> Vec<ProfileUsageTarget> {
    let Some(instances) = settings_doc
        .get("agentInstances")
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut targets = Vec::new();
    for (map_key, instance) in instances {
        let Some((provider_id, spec)) = profile_identity(map_key, instance) else {
            continue;
        };
        let mut env_overrides = BTreeMap::new();
        let mut isolated_home = false;
        if let Some(vars) = instance.get("environment").and_then(Value::as_object) {
            for (k, entry) in vars {
                if let Some(v) = entry.get("value").and_then(Value::as_str)
                    && let Ok(unsealed) = secrets.decrypt_value(v)
                {
                    env_overrides.insert(k.clone(), unsealed);
                }
            }
        }
        if let Some(cfg_env) = instance.pointer("/config/env").and_then(Value::as_object) {
            for (k, val) in cfg_env {
                if let Some(s) = val.as_str()
                    && let Ok(unsealed) = secrets.decrypt_value(s)
                {
                    env_overrides.insert(k.clone(), unsealed);
                }
            }
        }
        if let Some(home_dir) = (if spec.id == "claude" {
            instance.pointer("/config/configDir")
        } else {
            instance
                .pointer("/config/homeDir")
                .or_else(|| instance.pointer("/config/configDir"))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
            && let Some(env_key) = spec.home_env_key
        {
            env_overrides.insert(env_key.to_owned(), expand_tilde_path(home_dir));
            isolated_home = true;
        }
        if let Some(env_key) = spec.home_env_key
            && env_overrides.get(env_key).is_some_and(|v| !v.is_empty())
        {
            isolated_home = true;
        }
        if spec.id == "devin" {
            let owner = instance
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(map_key);
            let Some(dir) = devin_profile_dir(owner) else {
                continue;
            };
            env_overrides.insert(
                "DEVIN_CONFIG_DIR".into(),
                dir.to_string_lossy().into_owned(),
            );
            env_overrides.insert("WINDSURF_API_KEY".into(), String::new());
            env_overrides.insert("DEVIN_API_KEY".into(), String::new());
            isolated_home = true;
        }
        // The profile's own SDK key, before its account folder blanks the
        // variables it could be inherited through.
        let sdk_key = sdk_account(spec.id).and_then(|account| {
            let key = account.profile_key(&env_overrides)?.to_owned();
            Some((account.key_env.to_owned(), key))
        });
        // An agent that keeps each profile's account in a folder of its own
        // launches there, whatever the saved environment says.
        if let Some(account) = crate::native_supervisor::providers::profile_probe_env(spec.id) {
            let id = provider_id.split_once(':').map_or("", |(_, id)| id);
            let Ok(env) = account(data_root, id) else {
                continue;
            };
            env_overrides.extend(env);
            isolated_home = true;
        }
        env_overrides.extend(sdk_key);
        targets.push(ProfileUsageTarget {
            provider_id,
            spec,
            env_overrides,
            isolated_home,
        });
    }
    targets
}

pub fn epoch_ms_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

pub fn http_request(
    agent: &ureq::Agent,
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Result<HttpReply, String> {
    let read_reply = |resp: ureq::http::Response<ureq::Body>| -> Result<HttpReply, String> {
        let status = resp.status().as_u16();
        let mut hdrs = HashMap::new();
        for (name, val) in resp.headers() {
            if let Ok(s) = val.to_str() {
                hdrs.insert(name.as_str().to_ascii_lowercase(), s.to_owned());
            }
        }
        let mut raw = Vec::new();
        resp.into_body()
            .as_reader()
            .take(MAX_USAGE_HTTP_BYTES as u64)
            .read_to_end(&mut raw)
            .map_err(|e| format!("Failed reading HTTP body: {e}"))?;
        let text = String::from_utf8_lossy(&raw).into_owned();
        Ok(HttpReply {
            status,
            headers: hdrs,
            body: text,
            bytes: raw,
        })
    };

    if method.eq_ignore_ascii_case("POST") {
        // Usage requests can carry credentials in their JSON bodies. Never
        // forward a POST body to a redirect destination.
        let mut req = agent.post(url).config().max_redirects(0).build();
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let resp = req
            .send(body.unwrap_or(""))
            .map_err(|e| format!("HTTP POST failed: {e}"))?;
        read_reply(resp)
    } else {
        let send = || {
            let mut req = agent.get(url);
            for (k, v) in headers {
                req = req.header(*k, *v);
            }
            req.call()
        };
        // A dropped connection, as right after wake, gets one more try.
        let resp = match send() {
            Err(ureq::Error::Io(_) | ureq::Error::ConnectionFailed) => send(),
            other => other,
        }
        .map_err(|e| format!("HTTP GET failed: {e}"))?;
        read_reply(resp)
    }
}

#[cfg(test)]
mod transport_tests {
    use super::http_request;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    #[test]
    fn a_dropped_get_is_tried_once_more() -> Result<(), Box<dyn std::error::Error>> {
        let socket = TcpListener::bind("127.0.0.1:0")?;
        let addr = socket.local_addr()?;
        std::thread::spawn(move || -> std::io::Result<()> {
            drop(socket.accept()?);
            let (mut stream, _) = socket.accept()?;
            let mut buf = [0; 1024];
            let _ = stream.read(&mut buf)?;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok"
            )
        });
        let agent = ureq::Agent::config_builder()
            .proxy(None)
            .timeout_global(Some(Duration::from_secs(3)))
            .build()
            .new_agent();
        let reply = http_request(&agent, "GET", &format!("http://{addr}/usage"), &[], None)?;
        assert_eq!(reply.body, "ok");
        Ok(())
    }

    #[test]
    fn usage_posts_do_not_follow_redirects() -> Result<(), Box<dyn std::error::Error>> {
        for status in [307, 308] {
            let socket = TcpListener::bind("127.0.0.1:0")?;
            let addr = socket.local_addr()?;
            let server = std::thread::spawn(move || -> std::io::Result<()> {
                let (mut stream, _) = socket.accept()?;
                stream.set_read_timeout(Some(Duration::from_secs(3)))?;
                let mut buf = [0; 1024];
                let mut data = Vec::new();
                while !data.ends_with(b"probe") {
                    let n = stream.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    data.extend_from_slice(&buf[..n]);
                }
                write!(
                    stream,
                    "HTTP/1.1 {status} Redirect\r\nLocation: http://{addr}/redirected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                )
            });
            let agent = ureq::Agent::config_builder()
                .proxy(None)
                .timeout_global(Some(Duration::from_secs(3)))
                .build()
                .new_agent();
            let result = http_request(
                &agent,
                "POST",
                &format!("http://{addr}/usage"),
                &[],
                Some("probe"),
            );
            server.join().map_err(|_| "server failed")??;
            assert_eq!(result?.status, status);
        }
        Ok(())
    }
}

pub(super) fn record_renewed_credential(slot: &Mutex<Option<String>>, path: &Path) {
    let generation = credential_file_generation(path);
    *slot
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(generation);
}

pub(super) fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn simple_snapshot(
    provider_id: &str,
    status: &str,
    now_ms: u64,
    error: Option<&str>,
    rate_limited_until: Option<u64>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("providerId".into(), json!(provider_id));
    obj.insert("status".into(), json!(status));
    obj.insert("windows".into(), json!([]));
    obj.insert("fetchedAt".into(), json!(now_ms));
    if let Some(err) = error.filter(|s| !s.is_empty()) {
        obj.insert("error".into(), json!(err));
    }
    if let Some(until) = rate_limited_until {
        obj.insert("rateLimitedUntil".into(), json!(until));
    }
    Value::Object(obj)
}

pub fn clamp_percent(v: f64) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    let rounded = (v * 10.0).round() / 10.0;
    rounded.clamp(0.0, 100.0)
}

pub(super) fn non_empty_str(val: &Value) -> Option<&str> {
    val.as_str().map(str::trim).filter(|s| !s.is_empty())
}

pub fn json_f64(val: &Value) -> Option<f64> {
    if let Some(n) = val.as_f64() {
        return n.is_finite().then_some(n);
    }
    val.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite())
}

pub fn to_epoch_ms(val: &Value) -> Option<u64> {
    if let Some(num) = json_f64(val) {
        if num <= 0.0 || !num.is_finite() {
            return None;
        }
        let ms = if num < 10_000_000_000.0 {
            num * 1000.0
        } else {
            num
        };
        return Some(ms.round() as u64);
    }
    let s = val.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    parse_iso8601_utc_ms(s)
}

/// Parse an ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS(.fff)?(Z|+HH:MM|-HH:MM)`) into epoch ms.
pub fn parse_iso8601_utc_ms(input: &str) -> Option<u64> {
    let s = input.trim();
    let date_part = s.get(0..10)?;
    let bytes = date_part.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i64 = date_part[0..4].parse().ok()?;
    let month: u32 = date_part[5..7].parse().ok()?;
    let day: u32 = date_part[8..10].parse().ok()?;

    let rest = s.get(10..)?;
    let (hour, min, sec, tz_rest) = if let Some(after_t) = rest.strip_prefix(['T', 't', ' ']) {
        let h: u64 = after_t.get(0..2)?.parse().ok()?;
        let m: u64 = after_t.get(3..5)?.parse().ok()?;
        let sec_val: u64 = after_t.get(6..8)?.parse().ok()?;
        let mut tail = after_t.get(8..).unwrap_or("");
        if let Some(frac_tail) = tail.strip_prefix('.') {
            let idx = frac_tail
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(frac_tail.len());
            tail = &frac_tail[idx..];
        }
        (h, m, sec_val, tail)
    } else {
        (0, 0, 0, "")
    };

    let days = days_from_civil(year, month, day)?;
    let mut total_secs = days
        .checked_mul(86_400)?
        .checked_add((hour * 3600 + min * 60 + sec) as i64)?;

    if !tz_rest.is_empty() && tz_rest != "Z" && tz_rest != "z" {
        let sign = if tz_rest.starts_with('+') {
            1i64
        } else if tz_rest.starts_with('-') {
            -1i64
        } else {
            return None;
        };
        let tz_digits = tz_rest.get(1..)?;
        let (off_h, off_m) = if let Some((h_str, m_str)) = tz_digits.split_once(':') {
            (h_str.parse::<i64>().ok()?, m_str.parse::<i64>().ok()?)
        } else if tz_digits.len() >= 4 {
            (
                tz_digits.get(0..2)?.parse::<i64>().ok()?,
                tz_digits.get(2..4)?.parse::<i64>().ok()?,
            )
        } else if tz_digits.len() == 2 {
            (tz_digits.get(0..2)?.parse::<i64>().ok()?, 0)
        } else {
            return None;
        };
        total_secs -= sign * (off_h * 3600 + off_m * 60);
    }

    u64::try_from(total_secs)
        .ok()
        .and_then(|sec_u| sec_u.checked_mul(1000))
}

fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

pub fn parse_retry_after(headers: &HashMap<String, String>, now_ms: u64) -> Option<u64> {
    let raw = headers.get("retry-after")?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(secs) = raw.parse::<f64>()
        && secs.is_finite()
        && secs > 0.0
    {
        return Some(now_ms + (secs * 1000.0).round() as u64);
    }
    None
}

#[cfg(test)]
mod devin_account_tests {
    use super::*;

    #[test]
    fn account_directory_requires_matching_regular_manifest_and_credentials() -> std::io::Result<()>
    {
        let fixture = tempfile::tempdir()?;
        let owner = "work";
        let root = fixture
            .path()
            .join(format!("{owner}-{}", crate::auth::sha256_hex(owner)));
        let dir = if cfg!(windows) {
            root.join("devin")
        } else {
            root.join("data/devin")
        };
        fs::create_dir_all(&dir)?;
        let manifest = root.join("poracode-account.json");
        assert!(devin_account_dir(fixture.path(), owner).is_none());
        fs::write(
            &manifest,
            br#"{"format":1,"kind":"devin-account-root","ownerId":"other"}"#,
        )?;
        assert!(devin_account_dir(fixture.path(), owner).is_none());
        fs::write(
            &manifest,
            br#"{"format":1,"kind":"devin-account-root","ownerId":"work"}"#,
        )?;
        assert_eq!(devin_account_dir(fixture.path(), owner), Some(dir.clone()));
        fs::create_dir(dir.join("credentials.toml"))?;
        assert!(devin_account_dir(fixture.path(), owner).is_none());
        Ok(())
    }

    #[test]
    fn shared_devin_profiles_are_not_usage_accounts() {
        for kind in ["native-default", "owner-reference"] {
            let instance =
                json!({"driver": "devin", "id": "work", "config": {"auth": {"kind": kind}}});
            assert!(profile_identity("work", &instance).is_none());
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod sealed_context_tests {
    use super::test_server::{context, server};
    use super::*;

    #[test]
    fn an_empty_test_home_holds_no_sign_in_for_any_collector() {
        let home = tempfile::tempdir().expect("home");
        let (proxy, seen) = server(|_| (500, "{}"));
        let mut ctx = context("", home.path());
        // Any request at all would arrive here instead of leaving.
        ctx.http = ureq::Agent::config_builder()
            .proxy(Some(ureq::Proxy::new(&proxy).expect("proxy")))
            .http_status_as_error(false)
            .build()
            .into();
        assert_eq!(ctx.home_dir().as_deref(), Some(home.path()));
        assert_eq!(ctx.env_var("PATH"), None);
        assert_eq!(ctx.resolve_cli("cargo"), None);

        for isolated_home in [false, true] {
            ctx.isolated_home = isolated_home;
            for spec in BUILTIN_COLLECTORS {
                ctx.provider_id = spec.id.to_owned();
                let status = (spec.collect)(&ctx)["status"].clone();
                assert!(
                    ["auth-missing", "unsupported", "error", "app-not-running"]
                        .iter()
                        .any(|expected| status == *expected),
                    "{}: {status}",
                    spec.id
                );
            }
        }
        assert_eq!(seen.lock().unwrap().len(), 0, "a collector made a request");

        ctx.home = None;
        assert_eq!(
            ctx.home_dir(),
            None,
            "tests have no real home to fall back to"
        );
    }
}

#[cfg(test)]
mod muse_account_tests {
    use super::*;

    #[test]
    fn the_account_changes_with_the_signed_in_user_and_holds_no_secret() {
        let sign_in = |email: &str, secret: &str| {
            json!({"providers":{"meta":{"user_email":email, "mechanism":"oauth",
                "access_token":secret}}})
            .to_string()
        };
        let first = muse_account(&sign_in("One@example.invalid", "secret-a"));
        assert_eq!(
            first,
            muse_account(&sign_in("one@example.invalid", "secret-b"))
        );
        assert_ne!(
            first,
            muse_account(&sign_in("two@example.invalid", "secret-a"))
        );
        assert!(!first.contains("secret"), "{first}");
    }
}
