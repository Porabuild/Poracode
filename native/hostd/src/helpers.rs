//! Supervised native-helper lifecycle.
//!
//! Before serving, `poracode-hostd` probes every configured helper binary
//! with `--hello` and records its verified identity (helper name, version,
//! protocol, platform, arch, capabilities) for the ready line and
//! `/metrics`. A helper that fails to run, exits non-zero, times out, or
//! reports an identity other than the one its slot requires fails the
//! probe, and hostd refuses to serve rather than supervising a helper it
//! could not verify.
//!
//! [`HelperSupervisor::spawn_supervised`] tracks longer-lived helper
//! children; [`HelperSupervisor::shutdown`] drains them within a deadline
//! (kill after the deadline) during hostd shutdown.

use std::collections::BTreeMap;
use std::fmt;
use std::path::Path;
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

/// The verified identity of one configured helper binary.
#[derive(Debug, Clone)]
pub struct HelperInfo {
    /// Configuration slot (`execd`, `hostdb-writer`, `mcp-relay`, `credstore`).
    pub slot: String,
    /// Path the probe ran.
    pub path: String,
    /// Verified `helper` name from the probe output.
    pub helper: String,
    /// Verified `helperVersion` from the probe output.
    pub helper_version: String,
    /// Verified `protocolVersion`, when the helper reports one.
    pub protocol_version: Option<u64>,
    /// Verified `platform`, when the helper reports one.
    pub platform: Option<String>,
    /// Verified `arch`, when the helper reports one.
    pub arch: Option<String>,
    /// Verified `capabilities`, when the helper reports them.
    pub capabilities: Vec<String>,
}

impl HelperInfo {
    /// The JSON record advertised in the ready line and `/metrics`.
    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("path".to_owned(), json!(self.path));
        object.insert("helper".to_owned(), json!(self.helper));
        object.insert("helperVersion".to_owned(), json!(self.helper_version));
        if let Some(protocol_version) = self.protocol_version {
            object.insert("protocolVersion".to_owned(), json!(protocol_version));
        }
        if let Some(platform) = &self.platform {
            object.insert("platform".to_owned(), json!(platform));
        }
        if let Some(arch) = &self.arch {
            object.insert("arch".to_owned(), json!(arch));
        }
        object.insert("capabilities".to_owned(), json!(self.capabilities));
        Value::Object(object)
    }
}

/// Why a helper probe or supervised spawn failed.
#[derive(Debug)]
pub enum HelperError {
    /// The helper binary could not be started or waited on.
    Io(std::io::Error),
    /// The helper did not answer `--hello` within [`poracode_hello::HELLO_TIMEOUT`].
    Timeout(String),
    /// The helper exited non-zero instead of answering `--hello`.
    Exit(String),
    /// The helper answered, but its identity is not the verified one.
    InvalidHello(String),
}

impl fmt::Display for HelperError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HelperError::Io(error) => write!(f, "helper process error: {error}"),
            HelperError::Timeout(message) => write!(f, "{message}"),
            HelperError::Exit(message) => write!(f, "{message}"),
            HelperError::InvalidHello(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for HelperError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            HelperError::Io(error) => Some(error),
            HelperError::Timeout(_) | HelperError::Exit(_) | HelperError::InvalidHello(_) => None,
        }
    }
}

impl From<std::io::Error> for HelperError {
    fn from(error: std::io::Error) -> Self {
        HelperError::Io(error)
    }
}

/// The helper name a configuration slot must report, when the slot is a
/// known Poracode helper.
pub fn expected_helper_name(slot: &str) -> Option<&'static str> {
    match slot {
        "execd" => Some("poracode-execd"),
        "hostdb-writer" => Some("poracode-hostdb-writer"),
        "mcp-relay" => Some("poracode-mcp-relay"),
        "credstore" => Some("poracode-credstore"),
        "git-helper" => Some("poracode-git-helper"),
        "usage-scanner" => Some("poracode-usage-scanner"),
        "relay" => Some("poracode-relay"),
        "hook" => Some("poracode-hook"),
        "chrome-native-host" => Some("poracode-chrome-native-host"),
        "wslfs" => Some("poracode-wslfs"),
        "wslexec" => Some("poracode-wslexec"),
        "service-launcher" => Some("poracode-service-launcher"),
        "pty-job-owner" => Some("poracode-pty-job-owner"),
        _ => None,
    }
}

fn run_hello(path: &Path) -> Result<Output, HelperError> {
    let output = poracode_hello::probe(path, 64 * 1024).map_err(|error| {
        let message = format!("{} --hello {error}", path.display());
        match error.kind() {
            std::io::ErrorKind::TimedOut => HelperError::Timeout(message),
            std::io::ErrorKind::InvalidData => HelperError::InvalidHello(message),
            _ => HelperError::Io(error),
        }
    })?;
    if !output.status.success() {
        return Err(HelperError::Exit(format!(
            "{} --hello exited with {}",
            path.display(),
            output.status
        )));
    }
    Ok(output)
}

fn optional_string(value: &Value, field: &str) -> Result<Option<String>, HelperError> {
    match value.get(field) {
        None => Ok(None),
        Some(Value::String(text)) if !text.is_empty() => Ok(Some(text.clone())),
        Some(_) => Err(HelperError::InvalidHello(format!(
            "helper --hello field {field} must be a non-empty string"
        ))),
    }
}

/// Probe one helper binary with `--hello` and verify its identity against
/// the expectations for `slot`.
pub fn probe_hello(slot: &str, path: &Path) -> Result<HelperInfo, HelperError> {
    let output = run_hello(path)?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next().unwrap_or("").trim();
    let parsed: Value = serde_json::from_str(line).map_err(|error| {
        HelperError::InvalidHello(format!(
            "{} --hello returned invalid JSON: {error}",
            path.display()
        ))
    })?;
    parse_hello(slot, path, &parsed)
}

fn parse_hello(slot: &str, path: &Path, parsed: &Value) -> Result<HelperInfo, HelperError> {
    if !parsed.is_object() {
        return Err(HelperError::InvalidHello(format!(
            "{} --hello must return a JSON object",
            path.display()
        )));
    }
    let helper = parsed
        .get("helper")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            HelperError::InvalidHello(format!(
                "{} --hello is missing a non-empty helper name",
                path.display()
            ))
        })?
        .to_owned();
    if let Some(expected) = expected_helper_name(slot)
        && helper != expected
    {
        return Err(HelperError::InvalidHello(format!(
            "helper {slot} at {} reported {helper}, expected {expected}",
            path.display()
        )));
    }
    let helper_version = parsed
        .get("helperVersion")
        .and_then(Value::as_str)
        .filter(|version| !version.is_empty())
        .ok_or_else(|| {
            HelperError::InvalidHello(format!(
                "{} --hello is missing a non-empty helperVersion",
                path.display()
            ))
        })?
        .to_owned();
    let protocol_version = match parsed.get("protocolVersion") {
        None => None,
        Some(value) => Some(value.as_u64().filter(|v| *v > 0).ok_or_else(|| {
            HelperError::InvalidHello(
                "helper --hello protocolVersion must be a positive integer".to_owned(),
            )
        })?),
    };
    let platform = optional_string(parsed, "platform")?;
    if let Some(platform) = &platform
        && !matches!(platform.as_str(), "darwin" | "win32" | "linux")
    {
        return Err(HelperError::InvalidHello(format!(
            "helper --hello reports unsupported platform {platform}"
        )));
    }
    let arch = optional_string(parsed, "arch")?;
    if let Some(arch) = &arch
        && !matches!(arch.as_str(), "x64" | "arm64")
    {
        return Err(HelperError::InvalidHello(format!(
            "helper --hello reports unsupported arch {arch}"
        )));
    }
    let capabilities = match parsed.get("capabilities") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            let mut capabilities = Vec::with_capacity(items.len());
            for item in items {
                match item.as_str() {
                    Some(capability) => capabilities.push(capability.to_owned()),
                    None => {
                        return Err(HelperError::InvalidHello(
                            "helper --hello capabilities must be strings".to_owned(),
                        ));
                    }
                }
            }
            capabilities
        }
        Some(_) => {
            return Err(HelperError::InvalidHello(
                "helper --hello capabilities must be an array".to_owned(),
            ));
        }
    };
    Ok(HelperInfo {
        slot: slot.to_owned(),
        path: path.display().to_string(),
        helper,
        helper_version,
        protocol_version,
        platform,
        arch,
        capabilities,
    })
}

/// Owns probed helper records and any supervised helper children.
#[derive(Default)]
pub struct HelperSupervisor {
    infos: BTreeMap<String, HelperInfo>,
    children: Vec<(String, Child)>,
}

impl HelperSupervisor {
    /// An empty supervisor: no helpers probed, no children running.
    pub fn new() -> Self {
        HelperSupervisor::default()
    }

    /// Probe the helper at `path` for `slot`, record its verified identity,
    /// and return the record.
    pub fn probe(&mut self, slot: &str, path: &Path) -> Result<HelperInfo, HelperError> {
        let info = probe_hello(slot, path)?;
        self.infos.insert(slot.to_owned(), info.clone());
        Ok(info)
    }

    /// Keep the exact startup probe results for /metrics. Do not start a
    /// second unbounded round of helper discovery after preflight.
    pub fn record_selection(
        &mut self,
        plan: &poracode_hello::backend::Selection,
    ) -> Result<(), HelperError> {
        // A program for WSL has no path on this host and no slot of its own.
        for (slot, frame) in plan.verified() {
            if let Some(path) = plan.path(slot)
                && (plan.active() || !self.infos.contains_key(slot))
            {
                self.infos
                    .insert(slot.clone(), parse_hello(slot, &path, frame)?);
            }
        }
        Ok(())
    }

    /// Spawn a supervised helper child with its I/O detached.
    pub fn spawn_supervised(
        &mut self,
        slot: &str,
        path: &Path,
        args: &[&str],
    ) -> Result<(), HelperError> {
        let child = Command::new(path)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        self.children.push((slot.to_owned(), child));
        Ok(())
    }

    /// Every probed helper, keyed by configuration slot.
    pub fn infos_json(&self) -> Value {
        let mut object = Map::new();
        for (slot, info) in &self.infos {
            object.insert(slot.clone(), info.to_json());
        }
        Value::Object(object)
    }

    /// Drain supervised children: wait up to `drain_ms` for them to exit,
    /// kill the survivors, and reap everyone. Probed helpers are short-lived
    /// `--hello` exchanges and have already exited.
    pub fn shutdown(&mut self, drain_ms: u64) {
        let deadline = Instant::now() + Duration::from_millis(drain_ms);
        loop {
            let any_running = self
                .children
                .iter_mut()
                .any(|(_, child)| matches!(child.try_wait(), Ok(None)));
            if !any_running || Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        for (_, child) in &mut self.children {
            if matches!(child.try_wait(), Ok(None)) {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
        self.children.clear();
    }
}
