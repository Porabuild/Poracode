//! `service status` for `poracode-cli`.
//!
//! The command reports which native service manager this platform uses and
//! the current owner state from [`crate::status`]. It never installs, starts,
//! stops, or contacts a service, so it is safe on a stopped profile.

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
    /// Windows service control manager.
    WindowsService,
    /// A platform without a known service manager.
    Unknown,
}

impl ServiceManager {
    /// Stable lowercase name used in JSON and text output.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Launchd => "launchd",
            Self::Systemd => "systemd",
            Self::WindowsService => "windows-service",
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
        ServiceManager::WindowsService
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
    /// Owner lease state, flattened to keep `status` field names.
    #[serde(flatten)]
    pub owner: OwnerStatus,
}

/// Inspect the owner state for `root`.
pub fn inspect(root: &Path) -> ServiceStatus {
    ServiceStatus {
        service_manager: service_manager_kind(),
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
    print!("{}", status::render_text(&report.owner));
    0
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn manager_kind_matches_the_platform() {
        let expected = if cfg!(target_os = "macos") {
            "launchd"
        } else if cfg!(target_os = "linux") {
            "systemd"
        } else if cfg!(windows) {
            "windows-service"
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
