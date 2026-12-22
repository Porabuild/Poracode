//! `service status` for `poracode-cli`.
//!
//! The command reports which native service manager this platform uses and
//! the current owner state from [`crate::status`]. It never installs, starts,
//! or stops a service.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use crate::args::ServiceStatusOptions;
use crate::status::{self, OwnerStatus, default_host_root};

/// Platform service manager used for the desktop host service.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ServiceManager {
    /// macOS user agents.
    Launchd,
    /// Linux system units.
    Systemd,
    /// Windows Task Scheduler.
    WindowsTask,
    /// A platform without a known service manager.
    Unknown,
}

impl ServiceManager {
    /// Stable lowercase name used in JSON and text output.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Launchd => "launchd-agent",
            Self::Systemd => "systemd",
            Self::WindowsTask => "windows-task",
            Self::Unknown => "unknown",
        }
    }
}

/// Service manager for the current platform.
pub const fn platform_service_manager() -> ServiceManager {
    if cfg!(target_os = "macos") {
        ServiceManager::Launchd
    } else if cfg!(target_os = "linux") {
        ServiceManager::Systemd
    } else if cfg!(windows) {
        ServiceManager::WindowsTask
    } else {
        ServiceManager::Unknown
    }
}

/// Kind name for the current platform, for display and tests.
pub const fn service_manager_kind() -> &'static str {
    platform_service_manager().as_str()
}

/// `service status --json` payload: the platform manager plus owner state.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    /// Platform service manager kind.
    pub service_manager: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_registration: Option<String>,
    /// Owner lease state, flattened to keep `status` field names.
    #[serde(flatten)]
    pub owner: OwnerStatus,
}

/// Inspect the owner state for `root`.
pub fn inspect(root: &Path) -> ServiceStatus {
    ServiceStatus {
        service_manager: service_manager_kind(),
        native_registration: if crate::standalone::registration_present(
            &root.join(".native-service-v1.json"),
        )
        .unwrap_or(true)
        {
            Some(match crate::service_native::inspect_registration(root) {
                Ok(true) => "installed".to_owned(),
                Ok(false) => "absent".to_owned(),
                Err(_) => "unusable".to_owned(),
            })
        } else {
            None
        },
        owner: status::inspect(root),
    }
}

/// The host root of the service registered at an install prefix. Native
/// services save a profile marker there; the Node CLI, which the installers
/// still find, saved `service-registration.json`.
fn root_for_prefix(prefix: &Path) -> Result<PathBuf, String> {
    const UNUSABLE: &str = "The service registration at this prefix is unusable.";
    let prefix = crate::standalone::canonical_install_path(prefix)?;
    if crate::standalone::registration_present(&prefix.join(".native-service-profile-v1.json"))? {
        return crate::service_native::registered_root(&prefix);
    }
    let path = prefix.join("service-registration.json");
    let metadata = fs::symlink_metadata(&path)
        .map_err(|_| "No service is registered for this prefix.".to_owned())?;
    if !metadata.is_file() || metadata.len() > 16 * 1024 {
        return Err(UNUSABLE.to_owned());
    }
    let record: Value = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or(UNUSABLE)?;
    // A newer format may give these fields another meaning.
    if !matches!(record["formatVersion"].as_u64(), Some(1 | 2)) {
        return Err(UNUSABLE.to_owned());
    }
    record["profileNamespace"]
        .as_str()
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .ok_or_else(|| UNUSABLE.to_owned())
}

/// Run `service status` and print its report.
pub fn run(options: &ServiceStatusOptions) -> i32 {
    let root = match &options.prefix {
        Some(prefix) => match root_for_prefix(prefix) {
            Ok(root) => root,
            Err(error) => {
                eprintln!("poracode-cli: {error}");
                return 1;
            }
        },
        None => options.root.clone().unwrap_or_else(default_host_root),
    };
    let report = inspect(&root);
    if options.json {
        match serde_json::to_string_pretty(&report) {
            Ok(text) => println!("{text}"),
            Err(error) => {
                eprintln!("poracode-cli: could not serialize service status: {error}");
                return 1;
            }
        }
        return 0;
    }
    println!("serviceManager: {}", report.service_manager);
    if let Some(registration) = &report.native_registration {
        println!("nativeRegistration: {registration}");
    }
    print!("{}", status::render_text(&report.owner));
    0
}

/// Remove only a verified native service with a stopped owner.
pub fn uninstall(options: &ServiceStatusOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    match crate::service_native::uninstall(&root) {
        Ok(()) => {
            if options.json {
                println!("{}", serde_json::json!({"removed": true}));
            } else {
                println!("Native service removed.");
            }
            0
        }
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn manager_kind_matches_the_platform() {
        let expected = if cfg!(target_os = "macos") {
            "launchd-agent"
        } else if cfg!(target_os = "linux") {
            "systemd"
        } else if cfg!(windows) {
            "windows-task"
        } else {
            "unknown"
        };
        assert_eq!(service_manager_kind(), expected);
    }

    #[test]
    fn a_prefix_resolves_to_its_node_service_profile() {
        let prefix = tempfile::tempdir().expect("prefix");
        let profile = tempfile::tempdir().expect("profile");
        assert_eq!(
            root_for_prefix(prefix.path()).expect_err("unregistered"),
            "No service is registered for this prefix."
        );
        let path = prefix.path().join("service-registration.json");
        let record = serde_json::json!({ "formatVersion": 1, "profileNamespace": profile.path() });
        std::fs::write(&path, record.to_string()).expect("registration");
        assert_eq!(
            root_for_prefix(prefix.path()).expect("root"),
            profile.path()
        );
        std::fs::write(&path, r#"{"formatVersion":3,"profileNamespace":"/x"}"#).expect("newer");
        assert!(root_for_prefix(prefix.path()).is_err());
    }

    #[test]
    fn report_flattens_owner_state_beside_the_manager() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join(".host-fencing-epoch"), "5\n").expect("write epoch");
        let report = inspect(dir.path());
        assert_eq!(report.owner.owner, crate::status::OwnerState::Stopped);
        assert_eq!(report.owner.fencing_epoch, Some(5));
        let value = serde_json::to_value(&report).expect("serialize report");
        assert_eq!(value["serviceManager"], service_manager_kind());
        assert_eq!(value["owner"], "stopped");
        assert_eq!(
            value["hostRootId"],
            crate::status::host_root_id_hex(dir.path())
        );
        assert_eq!(value["fencingEpoch"].as_u64(), Some(5));
    }
}
