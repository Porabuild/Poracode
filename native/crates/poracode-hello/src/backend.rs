//! All-or-nothing selection, shared by desktop preflight, hostd and the relay CLI.
//! Only known names under the installed resources directory are executable.
//! The manifests describe the bytes, never where to find a program.
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// No Blood desktop/Wasm launcher is shipped in this build.
pub const FRONTEND_AVAILABLE: bool = false;

const TIMEOUT: Duration = Duration::from_secs(3);
const HELLO_BYTES: u64 = 64 * 1024;
const MAX_BINARY: u64 = 64 * 1024 * 1024;
const MAX_SETTINGS: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy)]
struct Spec {
    slot: &'static str,
    dir: &'static str,
    version: &'static str,
    protocol: u64,
}

const SPECS: [Spec; 6] = [
    Spec {
        slot: "credstore",
        dir: "credstore",
        version: "0.1.0",
        protocol: 1,
    },
    Spec {
        slot: "usage-scanner",
        dir: "wsl-helpers/usage-scanner",
        version: "0.1.0",
        protocol: 2,
    },
    Spec {
        slot: "relay",
        dir: "relay",
        version: "0.1.0",
        protocol: 3,
    },
    Spec {
        slot: "git-helper",
        dir: "wsl-helpers/git-helper",
        version: "0.8.7",
        protocol: 6,
    },
    Spec {
        slot: "mcp-relay",
        dir: "wsl-helpers/mcp-relay",
        version: "0.4.0",
        protocol: 1,
    },
    Spec {
        slot: "execd",
        dir: "execd",
        version: "0.5.0",
        protocol: 5,
    },
];

fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    }
}

fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        cpu => cpu,
    }
}

fn supported() -> bool {
    if !matches!(arch(), "x64" | "arm64") {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        // Blood 0.0.23 emits LC_BUILD_VERSION minos 15.0 (Darwin 24).
        let mut name = std::mem::MaybeUninit::<libc::utsname>::uninit();
        // SAFETY: uname initializes the supplied struct and terminates release on success.
        unsafe {
            if libc::uname(name.as_mut_ptr()) != 0 {
                return false;
            }
            let name = name.assume_init();
            std::ffi::CStr::from_ptr(name.release.as_ptr())
                .to_str()
                .ok()
                .and_then(|v| v.split('.').next()?.parse::<u32>().ok())
                .is_some_and(|v| v >= 24)
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        cfg!(target_os = "linux") || cfg!(all(windows, target_arch = "x86_64"))
    }
}

fn bounded_file(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 == meta.len()).then_some(bytes)
}

pub fn saved_blood(root: &Path) -> bool {
    bounded_file(&root.join("settings.json"), MAX_SETTINGS)
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .is_some_and(|v| v["bloodHelpersBackend"] == "blood")
}

pub fn backend_override() -> Option<bool> {
    if crate::launch::pinned_service() {
        return Some(false);
    }
    match crate::launch::input("PORACODE_HELPER_BACKEND")
        .as_deref()
        .and_then(|v| v.to_str())
    {
        Some("blood") => Some(true),
        Some("rust") => Some(false),
        _ => None,
    }
}

impl Spec {
    fn target(self) -> String {
        if cfg!(target_os = "macos") && self.slot != "execd" {
            "darwin-universal".into()
        } else {
            format!("{}-{}", platform(), arch())
        }
    }

    fn filename(self) -> String {
        let stem = if self.slot == "execd" {
            "execd-v1".to_owned()
        } else {
            format!("poracode-{}", self.slot)
        };
        format!("{stem}{}", std::env::consts::EXE_SUFFIX)
    }

    fn path(self, root: &Path) -> PathBuf {
        root.join(self.dir)
            .join(self.target())
            .join(self.filename())
    }

    fn manifest(self, root: &Path) -> PathBuf {
        root.join(self.dir).join("manifest.json")
    }

    fn protocol_key(self) -> &'static str {
        if self.slot == "mcp-relay" {
            "relayConfigVersion"
        } else {
            "protocolVersion"
        }
    }

    fn complete(self, root: &Path) -> bool {
        for path in [self.manifest(root), self.path(root)] {
            if !path
                .symlink_metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
            {
                return false;
            }
            for parent in path
                .ancestors()
                .skip(1)
                .take_while(|dir| dir.starts_with(root))
            {
                if !parent.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                    return false;
                }
            }
        }
        true
    }

    fn valid_bytes(self, root: &Path) -> bool {
        let Some(manifest) = bounded_file(&self.manifest(root), HELLO_BYTES)
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        else {
            return false;
        };
        if manifest["helperVersion"] != self.version
            || manifest[self.protocol_key()] != self.protocol
        {
            return false;
        }
        let target = self.target();
        let limit = if self.slot == "execd" {
            8 * 1024 * 1024
        } else {
            MAX_BINARY
        };
        let record = if self.slot == "execd" {
            let record = &manifest["targets"][&target];
            if manifest["formatVersion"] != 1
                || record["relativePath"] != format!("{target}/{}", self.filename())
            {
                return false;
            }
            record
        } else {
            if manifest["helper"] != format!("poracode-{}", self.slot)
                || !manifest["targets"]
                    .as_array()
                    .is_some_and(|values| values.iter().any(|v| v == &target))
            {
                return false;
            }
            &manifest["artifacts"][&target]
        };
        let Some(length) = record["bytes"].as_u64().filter(|n| *n > 0 && *n <= limit) else {
            return false;
        };
        let Ok(file) = fs::File::open(self.path(root)) else {
            return false;
        };
        // Hash in chunks so a corrupt six-file bundle cannot allocate the
        // sum of all the per-file limits at startup.
        let mut reader = file.take(length + 1);
        let mut digest = Sha256::new();
        let mut buffer = [0; 64 * 1024];
        let mut total = 0;
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    total += n as u64;
                    digest.update(&buffer[..n]);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return false,
            }
        }
        total == length
            && record["sha256"]
                == digest
                    .finalize()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
    }

    fn validate(self, value: &Value, inventory: bool) -> bool {
        if value["helper"] != format!("poracode-{}", self.slot)
            || value["helperVersion"] != self.version
            || value["platform"] != platform()
            || value["arch"] != arch()
            || value[self.protocol_key()] != if inventory { 6 } else { self.protocol }
        {
            return false;
        }
        if value.get("capabilities").is_some_and(|caps| {
            !caps
                .as_array()
                .is_some_and(|items| items.iter().all(Value::is_string))
        }) {
            return false;
        }
        let has = |cap: &str| {
            value["capabilities"]
                .as_array()
                .is_some_and(|items| items.iter().any(|v| v == cap))
        };
        match self.slot {
            "credstore" => match platform() {
                "darwin" => value["backend"] == "macos-keychain" && has("macos-keychain-write-v1"),
                "linux" => value["backend"] == "linux-secret-service",
                "win32" => value["backend"] == "windows-dpapi",
                _ => false,
            },
            "mcp-relay" => {
                value.get("protocolVersion").is_none()
                    && ["probe", "httpRelay", "scopedLaunch"]
                        .iter()
                        .all(|&key| value[key] == true)
            }
            "execd" => {
                [
                    "executor-inventory-v2",
                    "epoch-barrier-v1",
                    "pipe-custody-v1",
                    "mutual-hmac-v1",
                    "lease-renewal-v1",
                    "execution-readoption-v1",
                    "stream-writeback-v1",
                    "pipe-stderr-merge-v1",
                    "pipe-stderr-tail-v1",
                ]
                .into_iter()
                .chain(if cfg!(windows) {
                    [
                        "windows-conpty-v2",
                        "named-job-custody-v1",
                        "named-pipe-custody-v1",
                    ]
                } else {
                    [
                        "posix-pty-v1",
                        "process-group-custody-v1",
                        "unix-socket-custody-v1",
                    ]
                })
                .all(has)
                    && (!inventory || has("executor-inventory-pages-v1"))
            }
            _ => true,
        }
    }

    fn probe(self, root: &Path, deadline: Instant, blood: bool) -> Result<Value, &'static str> {
        if blood && !self.valid_bytes(root) {
            return Err("invalid");
        }
        let path = self.path(root);
        let hello = |inventory: bool| -> Result<Value, &'static str> {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or("timeout")?;
            let flag = if inventory { "--hello-v6" } else { "--hello" };
            let output =
                super::run_probe(&path, flag, HELLO_BYTES, remaining, true).map_err(|e| {
                    if e.kind() == io::ErrorKind::TimedOut {
                        "timeout"
                    } else {
                        "invalid"
                    }
                })?;
            let value: Value = serde_json::from_slice(&output.stdout).map_err(|_| "invalid")?;
            if !output.status.success() || !self.validate(&value, inventory) {
                return Err("invalid");
            }
            Ok(value)
        };
        let mut result = hello(false)?;
        if self.slot == "execd" {
            hello(true)?;
            result["inventoryProtocolVersion"] = json!(6);
        }
        Ok(result)
    }
}

/// A plan is fixed for one host generation, including any startup fallback.
#[derive(Debug)]
pub struct Selection {
    resources: Option<PathBuf>,
    requested: bool,
    available: bool,
    failure: Option<(&'static str, Option<&'static str>)>,
    verified: BTreeMap<&'static str, Value>,
}

impl Selection {
    pub fn resolve(
        resources: Option<PathBuf>,
        requested: bool,
        forced: Option<&'static str>,
    ) -> Self {
        let mut result = Self {
            resources: resources.filter(|p| p.is_absolute()),
            requested,
            available: false,
            failure: None,
            verified: BTreeMap::new(),
        };
        let Some(root) = result
            .resources
            .as_ref()
            .map(|p| p.join("blood-helpers"))
            .filter(|_| supported())
        else {
            if requested {
                result.fallback("unavailable", None);
            }
            return result;
        };
        if let Some(spec) = SPECS.into_iter().find(|s| !s.complete(&root)) {
            if requested {
                result.fallback("missing", Some(spec.slot));
            }
            return result;
        }
        result.available = true;
        if !requested {
            return result;
        }
        if let Some(reason) = forced {
            result.fallback(reason, None);
            return result;
        }
        result.verify(&root, true);
        if !result.active() {
            result.verified.clear();
        }
        result
    }

    /// Only side-by-side builds need the active Rust inventory. Rust probe
    /// failures remain optional here: the normal required-slot checks still
    /// apply, and a missing optional tool cannot block startup.
    pub fn record_rust_identities(&mut self) {
        if !self.active()
            && (self.available || self.requested)
            && !crate::launch::pinned_service()
            && let Some(root) = self.resources.clone()
        {
            self.verify(&root, false);
        }
    }

    fn verify(&mut self, root: &Path, blood: bool) {
        // Six fixed workers share one deadline, including the second executor probe.
        // Join every child and worker before a credential or custody operation can start.
        let deadline = Instant::now() + TIMEOUT;
        std::thread::scope(|scope| {
            let workers = SPECS.map(|spec| {
                (
                    spec.slot,
                    std::thread::Builder::new()
                        .spawn_scoped(scope, move || spec.probe(root, deadline, blood)),
                )
            });
            for (slot, worker) in workers {
                match worker
                    .ok()
                    .and_then(|w| w.join().ok())
                    .unwrap_or(Err("invalid"))
                {
                    Ok(hello) => {
                        self.verified.insert(slot, hello);
                    }
                    Err(reason) if blood && self.failure.is_none() => {
                        self.fallback(reason, Some(slot))
                    }
                    Err(_) => {}
                }
            }
        });
    }

    pub fn fallback(&mut self, reason: &'static str, slot: Option<&'static str>) {
        self.verified.clear();
        self.failure = Some((reason, slot));
    }

    pub fn requested(&self) -> bool {
        self.requested
    }

    pub fn available(&self) -> bool {
        self.available
    }

    pub fn active(&self) -> bool {
        self.requested && self.failure.is_none()
    }

    pub fn path(&self, slot: &str) -> Option<PathBuf> {
        let spec = SPECS.iter().find(|s| s.slot == slot)?;
        let resources = self.resources.as_deref()?;
        Some(if self.active() {
            spec.path(&resources.join("blood-helpers"))
        } else {
            spec.path(resources)
        })
    }

    pub fn paths(&self) -> BTreeMap<&'static str, PathBuf> {
        SPECS
            .iter()
            .filter_map(|s| Some((s.slot, self.path(s.slot)?)))
            .collect()
    }

    pub fn verified(&self) -> &BTreeMap<&'static str, Value> {
        &self.verified
    }

    pub fn status(&self) -> Value {
        // Never expose filesystem paths, raw subprocess errors, or arbitrary probe fields.
        let helpers: Vec<_> = self
            .verified
            .iter()
            .map(|(slot, v)| {
                let protocol = if *slot == "mcp-relay" {
                    &v["relayConfigVersion"]
                } else {
                    &v["protocolVersion"]
                };
                json!({
                    "helper": v["helper"],
                    "helperVersion": v["helperVersion"],
                    "protocolVersion":protocol,
                    "platform":v["platform"],
                    "arch":v["arch"],
                })
            })
            .collect();
        let mut status = json!({
            "requestedBackend":if self.requested{"blood"}else{"rust"},
            "activeBackend":if self.active(){"blood"}else{"rust"},
            "available":self.available,
            "environmentOverride":backend_override().is_some(),
            "experimentalBuild":std::env::var("PORACODE_IS_DEV").is_ok_and(|v|v=="1")
                || std::env::var("PORACODE_CHANNEL").is_ok_and(|v|v=="nightly")
                || self.resources.as_ref().is_some_and(|p|p.join("blood-helpers").is_dir()),
            "frontendAvailable":FRONTEND_AVAILABLE,
            "helpers":helpers,
        });
        if let Some((reason, slot)) = self.failure {
            status["fallbackReason"] = json!(reason);
            if let Some(slot) = slot {
                status["failedHelper"] = json!(slot);
            }
        }
        status
    }
}

#[cfg(test)]
mod tests;
