//! `service status` for `poracode-cli`.
//!
//! The command reports which native service manager this platform uses and
//! the current owner state from [`crate::status`]. It never installs, starts,
//! or stops a service.

use std::path::Path;

use serde::Serialize;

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

/// Run `service status` and print its report.
pub fn run(options: &ServiceStatusOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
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
