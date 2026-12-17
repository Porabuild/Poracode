//! `doctor` helper probes for `poracode-cli`.
//!
//! Each installed Rust helper answers `--hello` with a JSON handshake. Doctor
//! resolves the staged binary, runs that handshake, and reports availability,
//! helper version, and the protocol/config version it speaks.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;
use serde_json::Value;

use crate::args::DoctorOptions;
use crate::resolve::{
    binary_file_name, release_version, resolve_helper, resources_roots, target_ids,
};
use crate::status::{default_host_root, host_root_id_hex};

/// One installed helper the CLI knows how to probe.
#[derive(Clone, Copy, Debug)]
pub struct HelperSpec {
    /// Binary name and `--hello` helper id.
    pub name: &'static str,
    /// Resource directory relative to the `resources` root.
    pub resource: &'static str,
    /// Environment override for this binary.
    pub env: &'static str,
}

/// Helpers probed by `doctor`, in report order.
pub const HELPERS: [HelperSpec; 9] = [
    HelperSpec {
        name: "poracode-hostd",
        resource: "hostd",
        env: "PORACODE_HOSTD_BIN",
    },
    HelperSpec {
        name: "poracode-execd",
        resource: "execd",
        env: "PORACODE_EXECD_BIN",
    },
    HelperSpec {
        name: "poracode-hostdb-writer",
        resource: "hostdb-writer",
        env: "PORACODE_HOSTDB_WRITER_BIN",
    },
    HelperSpec {
        name: "poracode-git-helper",
        resource: "wsl-helpers/git-helper",
        env: "PORACODE_GIT_HELPER_BIN",
    },
    HelperSpec {
        name: "poracode-mcp-relay",
        resource: "wsl-helpers/mcp-relay",
        env: "PORACODE_MCP_RELAY_BIN",
    },
    HelperSpec {
        name: "poracode-hook",
        resource: "wsl-helpers/hook",
        env: "PORACODE_HOOK_BIN",
    },
    HelperSpec {
        name: "poracode-usage-scanner",
        resource: "wsl-helpers/usage-scanner",
        env: "PORACODE_USAGE_SCANNER_BIN",
    },
    HelperSpec {
        name: "poracode-chrome-native-host",
        resource: "chrome-native-host",
        env: "PORACODE_CHROME_NATIVE_HOST_BIN",
    },
    HelperSpec {
        name: "poracode-relay",
        resource: "relay",
        env: "PORACODE_RELAY_BIN",
    },
];

/// One helper's probe result.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperReport {
    /// Binary name.
    pub name: &'static str,
    /// Whether the handshake succeeded.
    pub available: bool,
    /// Resolved binary path, when one was found.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Reported helper version.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Reported protocol or config version.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u64>,
    /// Why the helper is unavailable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Availability of one host service capability.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostServiceStatus {
    /// Whether this capability is enabled.
    pub enabled: bool,
    /// Human-readable reason for the reported status.
    pub reason: String,
}

/// Host service capability availability reported in `doctor --json`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostServicesReport {
    /// SSH host runtime capability.
    pub ssh: HostServiceStatus,
    /// Computer-use helper capability.
    pub computer_use: HostServiceStatus,
}

/// Default remote-v3 protocol version reported in `doctor --json`,
/// matching `poracode_hostd::REMOTE_PROTOCOL_VERSION`.
pub const REMOTE_PROTOCOL_VERSION: u64 = 17;

/// Release versions reported in `doctor --json`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorVersions {
    /// Application or CLI helper version.
    pub app_version: String,
    /// Remote-v3 protocol version supported by the staged host daemon.
    pub remote_protocol_version: u64,
}

/// Profile namespace reported in `doctor --json`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorProfile {
    /// Profile namespace path corresponding to `root`.
    pub profile_namespace: String,
}

/// Full `doctor` report.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    /// Host root the report describes.
    pub root: String,
    /// Host-root identity derived from the root.
    pub host_root_id: String,
    /// Resources root that was searched for staged helpers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resources: Option<String>,
    /// Release version details.
    pub versions: DoctorVersions,
    /// Profile identity details.
    pub profile: DoctorProfile,
    /// Per-helper probe results.
    pub helpers: Vec<HelperReport>,
    /// Qualification check entries (empty when healthy).
    pub checks: Vec<Value>,
    /// Host service capability availability.
    pub host_services: HostServicesReport,
}

const COMPUTER_USE_HELPER: HelperSpec = HelperSpec {
    name: "poracode-computer-use",
    resource: "computer-use-helper",
    env: "PORACODE_COMPUTER_USE_HELPER_BIN",
};

struct Hello {
    helper: String,
    version: String,
    protocol_version: Option<u64>,
    remote_protocol_version: Option<u64>,
}

/// Inspect the host root and every installed helper.
pub fn inspect(root: &Path, resources: Option<&Path>) -> DoctorReport {
    let roots = resources_roots(resources);
    let discovered = roots.iter().find(|root| root.is_dir()).cloned();
    let selected = resources
        .map(Path::to_path_buf)
        .or(discovered)
        .map(|path| path.display().to_string());
    let host_services = HostServicesReport {
        ssh: HostServiceStatus {
            enabled: true,
            reason: "native SSH runtime is built into poracode-hostd".to_owned(),
        },
        computer_use: computer_use_status(&roots),
    };
    let root_string = root.display().to_string();
    let profile_namespace = root_string
        .strip_suffix(".host-v1")
        .unwrap_or(&root_string)
        .to_owned();
    let app_version = release_version().unwrap_or_else(|| crate::hello::HELPER_VERSION.to_owned());
    let mut remote_protocol_version = REMOTE_PROTOCOL_VERSION;
    let helpers: Vec<HelperReport> = HELPERS
        .iter()
        .map(|spec| {
            let (report, hello_remote) = probe(spec, &roots);
            if spec.name == "poracode-hostd"
                && let Some(version) = hello_remote
            {
                remote_protocol_version = version;
            }
            report
        })
        .collect();
    DoctorReport {
        root: root_string,
        host_root_id: host_root_id_hex(root),
        resources: selected,
        versions: DoctorVersions {
            app_version,
            remote_protocol_version,
        },
        profile: DoctorProfile { profile_namespace },
        helpers,
        checks: Vec::new(),
        host_services,
    }
}

fn computer_use_status(roots: &[PathBuf]) -> HostServiceStatus {
    let env_override = std::env::var("PORACODE_EXPECT_COMPUTER_USE")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase());
    if matches!(env_override.as_deref(), Some("false" | "0")) {
        return HostServiceStatus {
            enabled: false,
            reason: "disabled by PORACODE_EXPECT_COMPUTER_USE".to_owned(),
        };
    }
    if let Some(path) = resolve_computer_use_helper(roots) {
        return HostServiceStatus {
            enabled: true,
            reason: format!("computer-use helper staged at {}", path.display()),
        };
    }
    if matches!(env_override.as_deref(), Some("true" | "1")) {
        return HostServiceStatus {
            enabled: true,
            reason: "enabled by PORACODE_EXPECT_COMPUTER_USE".to_owned(),
        };
    }
    HostServiceStatus {
        enabled: false,
        reason: "computer-use helper is absent from resources/computer-use-helper".to_owned(),
    }
}

fn resolve_computer_use_helper(roots: &[PathBuf]) -> Option<PathBuf> {
    if let Some(root_override) = std::env::var_os("PORACODE_COMPUTER_USE_HELPER_ROOT")
        && !root_override.is_empty()
    {
        let root_path = PathBuf::from(root_override);
        let binary = binary_file_name(COMPUTER_USE_HELPER.name);
        for target in target_ids() {
            let candidate = root_path.join(&target).join(&binary);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        let direct = root_path.join(&binary);
        if direct.is_file() {
            return Some(direct);
        }
    }
    resolve_helper(&COMPUTER_USE_HELPER, roots)
}

fn probe(spec: &HelperSpec, roots: &[PathBuf]) -> (HelperReport, Option<u64>) {
    let Some(path) = resolve_helper(spec, roots) else {
        return (
            HelperReport {
                name: spec.name,
                available: false,
                path: None,
                version: None,
                protocol_version: None,
                error: Some(format!(
                    "not found; set {} or stage resources/{}",
                    spec.env, spec.resource
                )),
            },
            None,
        );
    };
    let displayed = path.display().to_string();
    match read_hello(&path) {
        Ok(hello) if hello.helper == spec.name => (
            HelperReport {
                name: spec.name,
                available: true,
                path: Some(displayed),
                version: Some(hello.version),
                protocol_version: hello.protocol_version,
                error: None,
            },
            hello.remote_protocol_version,
        ),
        Ok(hello) => (
            HelperReport {
                name: spec.name,
                available: false,
                path: Some(displayed),
                version: Some(hello.version),
                protocol_version: hello.protocol_version,
                error: Some(format!(
                    "handshake identified {} instead of {}",
                    hello.helper, spec.name
                )),
            },
            None,
        ),
        Err(error) => (
            HelperReport {
                name: spec.name,
                available: false,
                path: Some(displayed),
                version: None,
                protocol_version: None,
                error: Some(error),
            },
            None,
        ),
    }
}

fn read_hello(path: &Path) -> Result<Hello, String> {
    let output = Command::new(path)
        .arg("--hello")
        .output()
        .map_err(|error| format!("--hello failed to start: {error}"))?;
    if !output.status.success() {
        return Err(format!("--hello exited with {}", output.status));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .ok_or_else(|| "--hello printed no payload".to_owned())?;
    let value: Value = serde_json::from_str(line)
        .map_err(|error| format!("--hello returned invalid JSON: {error}"))?;
    let helper = value
        .get("helper")
        .and_then(Value::as_str)
        .ok_or_else(|| "--hello payload has no helper".to_owned())?
        .to_owned();
    let version = value
        .get("helperVersion")
        .and_then(Value::as_str)
        .ok_or_else(|| "--hello payload has no helperVersion".to_owned())?
        .to_owned();
    let protocol_version = value
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .or_else(|| value.get("relayConfigVersion").and_then(Value::as_u64));
    let remote_protocol_version = value.get("remoteProtocolVersion").and_then(Value::as_u64);
    Ok(Hello {
        helper,
        version,
        protocol_version,
        remote_protocol_version,
    })
}

/// Run `doctor` and print its report.
pub fn run(options: &DoctorOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let report = inspect(&root, options.resources.as_deref());
    if options.json {
        match serde_json::to_string(&report) {
            Ok(text) => println!("{text}"),
            Err(error) => {
                eprintln!("poracode-cli: could not serialize doctor report: {error}");
                return 1;
            }
        }
        return 0;
    }
    println!("root: {}", report.root);
    println!("hostRootId: {}", report.host_root_id);
    match &report.resources {
        Some(resources) => println!("resources: {resources}"),
        None => println!("resources: none discovered"),
    }
    for helper in &report.helpers {
        if helper.available {
            println!(
                "{}: available {} (protocol {}){}",
                helper.name,
                helper.version.as_deref().unwrap_or("unknown"),
                helper
                    .protocol_version
                    .map_or_else(|| "unknown".to_owned(), |version| version.to_string()),
                helper
                    .path
                    .as_deref()
                    .map_or_else(String::new, |path| format!(" {path}"))
            );
        } else {
            println!(
                "{}: unavailable{}",
                helper.name,
                helper
                    .error
                    .as_deref()
                    .map_or_else(String::new, |error| format!(" ({error})"))
            );
        }
    }
    0
}

#[cfg(all(test, unix))]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn protocol_version_accepts_relay_config_version() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("helper");
        std::fs::write(
            &path,
            "#!/bin/sh\nprintf '%s\\n' '{\"helper\":\"poracode-mcp-relay\",\"helperVersion\":\"1.2.3\",\"relayConfigVersion\":1}'\n",
        )
        .expect("write fake helper");
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&path).expect("metadata").permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&path, permissions).expect("chmod");
        }
        let hello = read_hello(&path).expect("hello");
        assert_eq!(hello.helper, "poracode-mcp-relay");
        assert_eq!(hello.version, "1.2.3");
        assert_eq!(hello.protocol_version, Some(1));
    }
}
