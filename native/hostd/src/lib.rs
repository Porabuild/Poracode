//! Poracode host daemon (`poracode-hostd`): the Rust standalone host
//! control-plane foundation. One process owns a host data root at a time
//! (exclusive SQLite owner lease, `ownership`), verifies and records the
//! native helpers it was configured with (`helpers`), and serves loopback
//! operational HTTP endpoints (`http`).

// Before every module: this `eprintln!` stands in for the standard one in all
// of them, so each diagnostic also reaches the host's log file.
macro_rules! eprintln {
    ($($arg:tt)*) => {
        $crate::diagnostics::report(::std::format_args!($($arg)*))
    };
}

mod agent_profiles;
pub mod allocator;
pub mod app_controls;
pub mod attachments;
pub mod auth;
pub mod child_media;
pub mod command;
mod command_receipts;
pub mod computer_use;
mod cross_host;
pub mod db;
pub mod desktop_helpers;
pub mod desktop_ipc;
pub mod desktop_remote_access;
pub mod dev_servers;
pub mod device_hub;
pub mod device_launch;
pub mod device_preview;
pub mod diagnostics;
pub mod durable;
mod event_size;
pub mod events;
mod experiment_guard;
pub mod forward_auth;
pub mod forward_gateway;
pub mod forward_http;
pub mod forward_registry;
pub mod framed_ipc;
pub mod helper_backend;
pub mod helpers;
pub mod host_admin;
mod host_memory;
pub mod http;
#[cfg(test)]
mod http_fixture;
pub mod http_v3;
pub mod image_store;
pub mod import_database;
mod lan_address;
pub mod local_image;
pub mod local_image_thumb;
pub mod managed_audit;
pub mod managed_auth;
pub mod managed_listener;
pub mod managed_pr_watch;
pub mod managed_routes;
pub mod managed_secret;
pub mod managed_settings;
pub mod managed_ssh;
pub mod managed_static;
pub mod managed_supervisor;
pub mod managed_tls;
pub mod managed_upload;
mod mcp_app_sandbox;
pub mod mcp_private_temp;
pub mod mdns;
pub mod native_supervisor;
pub mod ownership;
mod packaged_assets;
mod portable_path;
pub mod profile_service;
pub mod project_commands;
mod project_icons;
pub mod promotion;
pub mod provider_registry;
pub mod provider_store;
pub mod push_coordinator;
pub mod push_gateway;
pub mod queue_spill;
pub mod relay_binding;
pub mod relay_client;
mod remote_audit;
pub mod remote_http_bridge;
pub mod remote_profile;
mod remote_trust;
mod removals;
pub(crate) mod repositories;
pub mod runtime_download;
pub mod scrollback;
mod secret_keyring;
pub mod settings_authority;
pub mod shutdown;
pub mod socket;
pub mod sqlite_ops;
pub mod standalone_ssh;
pub mod static_web;
pub mod supervisor_bridge;
pub mod thread_notifications;
pub mod upgrade_backup;
pub mod usage_http;
mod utility_generation;
pub mod web_app_launch;
#[cfg(windows)]
mod windows_file;
pub mod windows_path;
mod worktree_location;
pub mod ws;
pub mod ws_scoping;

/// The desktop app owns this root's secret key and supplies it on `initialize`.
pub fn require_desktop_secret_key(root: &std::path::Path) {
    secret_keyring::SecretKeyring::for_root(root).require_desktop_key();
}

use poracode_hello::Hello;
use serde_json::{Value, json};

/// The supervisor core crate embedded in the host (performance-plan Phase
/// 6.2, decision 1): admission, bounded runtime-event queues, the sub-agent
/// registry, and declarative Class 1 ACP manifests.
pub use poracode_supervisor as supervisor_core;

/// The supervisor admission guard bound to this owner incarnation's held
/// custody. The host composes its supervisor core through this value, so no
/// `execd` spawn request exists outside `poracode-supervisor`.
pub fn supervisor_admission_guard(
    custody: crate::ownership::CustodyGuard,
) -> supervisor_core::SupervisorAdmissionGuard {
    supervisor_core::SupervisorAdmissionGuard::new(supervisor_core::CustodyGuard::new(
        custody.host_root_id(),
        custody.fencing_epoch(),
    ))
}

/// Helper name reported on the wire.
pub const HELPER_NAME: &str = "poracode-hostd";

/// Helper version reported on the wire.
pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Wire protocol version reported on the wire.
pub const PROTOCOL_VERSION: u32 = 1;

/// Wire protocol version for the loopback `/v1/agent-event` hook ingress;
/// mirrors `PROTOCOL_VERSION` in `src/shared/contracts/agentEvent.ts`.
pub const AGENT_EVENT_PROTOCOL_VERSION: u64 = 1;

/// Oldest hook-envelope protocol version the ingress still accepts; mirrors
/// `MIN_PROTOCOL_VERSION` in `src/shared/contracts/agentEvent.ts`.
pub const MIN_AGENT_EVENT_PROTOCOL_VERSION: u64 = 1;

/// Remote-v3 environment descriptor protocol version
/// (`/.well-known/poracode/environment`); mirrors
/// `PORACODE_REMOTE_PROTOCOL_VERSION` in `src/shared/remote/protocol/core.ts`.
pub const REMOTE_PROTOCOL_VERSION: u64 = 17;

/// Capabilities reported in the `--hello` handshake, in wire order.
pub const CAPABILITIES: &[&str] = &[
    "owner-lease-v1",
    "data-fence-v1",
    "http-ops-v1",
    "helper-supervisor-v1",
    "embedded-hostdb-v1",
    "remote-http-v1",
    "remote-ws-v1",
    "static-web-v1",
    "remote-env-v1",
    "managed-stdio-v2",
    "remote-ws-replay-v1",
    "ssh-transport-v1",
    "provider-registry-v1",
    "supervisor-requests-v1",
    "forge-http-v1",
    "pr-watch-v1",
    "push-gateway-v1",
    "device-hub-v1",
    "windows-setup-v1",
    "runtime-download-v1",
    "device-preview-v1",
    "usage-http-v1",
    "acp-rpc-v1",
    "dev-servers-v1",
    "image-preview-store-v1",
    "muse-rpc-v1",
    "mdns-v1",
    "pi-rpc-v1",
    "plugin-artwork-v1",
    "image-variant-store-v1",
    "child-media-v1",
    "local-image-v1",
    "plugin-digest-v1",
    "loopback-proxy-v1",
    "wsl-staging-v1",
    "remote-http-bridge-v1",
    "local-image-thumb-v1",
    "ssh-environment-v1",
    "upgrade-admission-v1",
];

/// Node-style platform name (`darwin` | `linux` | `win32`).
pub fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// Node-style architecture name (`x64` | `arm64`).
pub fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// The shared hello contract for this host daemon.
pub fn hello_contract() -> Hello<'static> {
    Hello {
        helper_version: HELPER_VERSION,
        protocol_version: PROTOCOL_VERSION,
    }
}

/// The exact `--hello` handshake payload.
pub fn hello_json() -> Value {
    let hello = hello_contract();
    json!({
        "helper": HELPER_NAME,
        "helperVersion": hello.helper_version,
        "protocolVersion": hello.protocol_version,
        "remoteProtocolVersion": REMOTE_PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
        "capabilities": CAPABILITIES,
    })
}

/// The `--hello` handshake as a single JSON line.
pub fn hello_line() -> String {
    hello_json().to_string()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    #[test]
    fn hello_contract_matches_the_wire_handshake() {
        let hello = hello_contract();
        assert_eq!(hello.helper_version, HELPER_VERSION);
        assert!(hello.supports_protocol(PROTOCOL_VERSION));
        assert!(!hello.supports_protocol(PROTOCOL_VERSION + 1));
        let payload = hello_json();
        assert_eq!(
            payload["helperVersion"].as_str(),
            Some(HELPER_VERSION),
            "{payload}"
        );
        assert_eq!(
            payload["protocolVersion"].as_u64(),
            Some(u64::from(PROTOCOL_VERSION)),
            "{payload}"
        );
        assert_eq!(
            payload["remoteProtocolVersion"].as_u64(),
            Some(REMOTE_PROTOCOL_VERSION),
            "{payload}"
        );
        assert!(
            payload["capabilities"]
                .as_array()
                .is_some_and(|capabilities| {
                    capabilities.iter().any(|value| value == "ssh-transport-v1")
                }),
            "SSH transport capability missing from {payload}"
        );
    }

    #[test]
    fn supervisor_admission_guard_binds_to_the_held_custody() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lease = crate::ownership::OwnerLease::acquire(&dir.path().join("host-root"))
            .expect("owner lease");
        let guard = supervisor_admission_guard(lease.custody());
        assert_eq!(
            guard.custody().host_root_id(),
            lease.custody().host_root_id()
        );
        assert_eq!(
            guard.custody().fencing_epoch(),
            lease.custody().fencing_epoch()
        );
        let spec = guard
            .admit(supervisor_core::SpawnRequest::new("t1", "node", "/tmp"))
            .expect("admitted spawn");
        assert_eq!(spec.thread_id(), "t1");
        assert!(guard.is_current(spec.execution_generation()));
    }
}

mod private_file;
#[cfg(all(test, unix))]
mod test_script;

pub mod device_workspace;
pub mod environment_proxy;
pub mod managed_push;
pub mod thread_commands;
mod thread_title;
pub mod thread_transfer;
pub mod web_push;
