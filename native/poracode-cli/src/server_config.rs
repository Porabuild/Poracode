//! The standalone server configuration file that `configure` writes and `serve`
//! and `up` read: `<profile>/poracode-server.json` when it exists, otherwise
//! `<profile>.server.json`.
//!
//! Per field, a command-line flag wins over the environment, which wins over
//! this file, which wins over `remoteAccess` in the profile's `settings.json`.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

const CONFIG_FILE_NAME: &str = "poracode-server.json";
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;
const BIND_MODES: [&str; 3] = ["loopback", "tailnet", "lan"];
const LOG_LEVELS: [&str; 4] = ["debug", "info", "warn", "error"];
const FIELDS: [&str; 11] = [
    "host",
    "port",
    "bindMode",
    "relayUrl",
    "tlsCert",
    "tlsKey",
    "trustedProxies",
    "logLevel",
    "logMaxBytes",
    "logMaxFiles",
    "shutdownDrainDeadlineMs",
];
const MIN_DRAIN_MS: u64 = 500;
const MAX_DRAIN_MS: u64 = 120_000;

/// A validated configuration file. An absent file is an empty one.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ServerConfig {
    /// Every field as written, already validated.
    fields: Map<String, Value>,
}

impl ServerConfig {
    pub fn text(&self, field: &str) -> Option<&str> {
        self.fields
            .get(field)
            .and_then(Value::as_str)
            .map(str::trim)
    }

    pub fn number(&self, field: &str) -> Option<u64> {
        self.fields.get(field).and_then(Value::as_u64)
    }

    pub fn trusted_proxies(&self) -> Option<String> {
        let entries = self.fields.get("trustedProxies")?.as_array()?;
        Some(
            entries
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .collect::<Vec<_>>()
                .join(","),
        )
    }
}

/// Where the configuration of the profile that owns `root` lives.
pub fn default_config_path(root: &Path) -> PathBuf {
    let profile = profile_directory(root);
    let inside = profile.join(CONFIG_FILE_NAME);
    if inside.exists() {
        return inside;
    }
    let mut beside = profile.into_os_string();
    beside.push(".server.json");
    PathBuf::from(beside)
}

/// The profile namespace whose owned sibling is `root`.
pub fn profile_directory(root: &Path) -> PathBuf {
    match root.to_str().and_then(|text| {
        text.trim_end_matches(['/', '\\'])
            .strip_suffix(".host-v1")
            .filter(|profile| !profile.is_empty())
    }) {
        Some(profile) => PathBuf::from(profile),
        None => root.to_owned(),
    }
}

/// Read `path`. A missing file is no configuration; anything else that cannot
/// be read in full is refused, so a typo never falls back to defaults.
pub fn load(path: &Path) -> Result<Option<ServerConfig>, String> {
    let shown = path.display();
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("could not inspect {shown}: {error}")),
    };
    if !metadata.is_file() || metadata.len() > MAX_CONFIG_BYTES {
        return Err(format!("Server config file {shown} is not a regular file"));
    }
    let text = std::fs::read_to_string(path)
        .map_err(|error| format!("could not read {shown}: {error}"))?;
    // Parser messages can quote private input.
    let parsed: Value = serde_json::from_str(&text).map_err(|_| {
        format!("Server config file {shown} is not valid JSON. Check its JSON syntax.")
    })?;
    let invalid = |detail: String| format!("Server config file {shown} is invalid: {detail}");
    let Value::Object(fields) = parsed else {
        return Err(invalid("expected a JSON object".to_owned()));
    };
    for (name, value) in &fields {
        validate(name, value).map_err(invalid)?;
    }
    Ok(Some(ServerConfig { fields }))
}

fn validate(name: &str, value: &Value) -> Result<(), String> {
    let text = |value: &Value| value.as_str().is_some_and(|text| !text.trim().is_empty());
    let within = |min: u64, max: u64| value.as_u64().is_some_and(|n| (min..=max).contains(&n));
    let one_of = |allowed: &[&str]| value.as_str().is_some_and(|text| allowed.contains(&text));
    let (valid, expected) = match name {
        "host" | "relayUrl" | "tlsCert" | "tlsKey" => (text(value), "a non-empty string"),
        "port" => (within(0, u64::from(u16::MAX)), "a port number"),
        "bindMode" => (one_of(&BIND_MODES), "loopback, tailnet or lan"),
        "trustedProxies" => (
            value
                .as_array()
                .is_some_and(|list| !list.is_empty() && list.iter().all(text)),
            "a non-empty list of addresses",
        ),
        "logLevel" => (one_of(&LOG_LEVELS), "debug, info, warn or error"),
        "logMaxBytes" => (within(64 * 1024, 1 << 30), "65536 to 1073741824"),
        "logMaxFiles" => (within(1, 100), "1 to 100"),
        "shutdownDrainDeadlineMs" => (within(MIN_DRAIN_MS, MAX_DRAIN_MS), "500 to 120000"),
        _ => {
            return Err(format!(
                "unknown field {name:?} (known: {})",
                FIELDS.join(", ")
            ));
        }
    };
    if valid {
        Ok(())
    } else {
        Err(format!("{name} must be {expected}"))
    }
}

/// The bind mode an environment value names. Unknown values are reported and
/// ignored, which leaves the loopback default.
pub fn environment_bind_mode(raw: Option<String>) -> Option<String> {
    let raw = raw?;
    let mode = raw.to_ascii_lowercase();
    if BIND_MODES.contains(&mode.as_str()) {
        return Some(mode);
    }
    eprintln!(
        "poracode-cli: unknown PORACODE_REMOTE_BIND_MODE value {raw:?} (expected loopback, tailnet or lan); ignoring it"
    );
    None
}

/// Lay the configuration file and `PORACODE_REMOTE_BIND_MODE` over the
/// settings the profile saved.
pub fn apply(
    saved: &mut Map<String, Value>,
    config: &ServerConfig,
    env_host: bool,
    env_mode: Option<&str>,
) {
    // Whoever names a host or a mode decides the bind as a whole.
    let mode = env_mode.or_else(|| config.text("bindMode"));
    if env_host || mode.is_some() || config.text("host").is_some() {
        saved.remove("host");
        saved.remove("bindMode");
        if let Some(host) = config.text("host") {
            saved.insert("host".to_owned(), json!(host));
        }
        if let Some(mode) = mode {
            saved.insert("bindMode".to_owned(), json!(mode));
        }
    }
    if config.text("tlsCert").is_some() || config.text("tlsKey").is_some() {
        saved.remove("tlsCert");
        saved.remove("tlsKey");
    }
    for field in ["port", "relayUrl", "tlsCert", "tlsKey"] {
        if let Some(value) = config.fields.get(field) {
            saved.insert(field.to_owned(), value.clone());
        }
    }
}

/// The shutdown drain deadline: the environment, clamped, else the file.
pub fn drain_deadline_ms(environment: Option<String>, config: &ServerConfig) -> Option<u64> {
    if let Some(raw) = environment {
        match raw.parse::<u64>() {
            Ok(value) => return Some(value.clamp(MIN_DRAIN_MS, MAX_DRAIN_MS)),
            Err(_) => eprintln!(
                "poracode-cli: ignoring invalid PORACODE_SHUTDOWN_DRAIN_DEADLINE_MS value {raw:?}"
            ),
        }
    }
    config.number("shutdownDrainDeadlineMs")
}

/// This machine's Tailscale address, found from the route to MagicDNS without
/// sending anything.
pub fn tailnet_ipv4() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("100.100.100.100:53").ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if matches!(ip.octets(), [100, 64..=127, _, _]) => {
            Some(ip.to_string())
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn the_config_path_prefers_the_file_inside_the_profile() {
        let dir = tempfile::tempdir().expect("dir");
        let profile = dir.path().join("profile");
        let root = dir.path().join("profile.host-v1");
        assert_eq!(
            default_config_path(&root),
            dir.path().join("profile.server.json")
        );
        std::fs::create_dir(&profile).expect("profile");
        std::fs::write(profile.join(CONFIG_FILE_NAME), "{}").expect("config");
        assert_eq!(default_config_path(&root), profile.join(CONFIG_FILE_NAME));
    }

    #[test]
    fn bad_files_are_refused_without_quoting_them() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("server.json");
        assert_eq!(load(&path), Ok(None));
        for (text, expected) in [
            ("{\"relayUrl\": secret-token", "not valid JSON"),
            ("[]", "expected a JSON object"),
            (r#"{"prot": 1}"#, "unknown field \"prot\""),
            (r#"{"port": "secret-token"}"#, "port must be a port number"),
            (r#"{"port": 65536}"#, "port must be"),
            (r#"{"bindMode": "public"}"#, "bindMode must be"),
            (r#"{"trustedProxies": []}"#, "trustedProxies must be"),
            (r#"{"logMaxFiles": 0}"#, "logMaxFiles must be"),
            (r#"{"host": null}"#, "host must be"),
        ] {
            std::fs::write(&path, text).expect("config");
            let error = load(&path).expect_err(text);
            assert!(error.contains(expected), "{text}: {error}");
            assert!(!error.contains("secret-token"), "{error}");
        }
    }
}
