//! One launch's inputs are private to the host. A terminal, provider or
//! nested CLI must never inherit the launching host's selected generation.
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const OVERRIDES: [(&str, &str); 7] = [
    ("PORACODE_CREDSTORE_BIN", "credstore"),
    ("PORACODE_USAGE_SCANNER_BIN", "usage-scanner"),
    ("PORACODE_RELAY_BIN", "relay"),
    ("PORACODE_GIT_HELPER_BIN", "git-helper"),
    ("PORACODE_MCP_RELAY_BIN", "mcp-relay"),
    ("PORACODE_EXECD_PATH", "execd"),
    ("PORACODE_EXECD_BIN", "execd"),
];

const CONTROLS: [&str; 7] = [
    "PORACODE_HELPER_BACKEND",
    "PORACODE_HELPER_RESOURCES",
    "PORACODE_DESKTOP_HELPER_BACKEND",
    "PORACODE_HELPER_FALLBACK",
    "PORACODE_PINNED_SERVICE_V2",
    "PORACODE_COMPUTER_USE_HELPER_ROOT",
    "PORACODE_COMPUTER_USE_HELPER_PATH",
];

static INPUTS: OnceLock<BTreeMap<&'static str, OsString>> = OnceLock::new();

// CLI discovery paths are not host helper slots. Adding them to OVERRIDES
// would also enable probes and pass them back to hostd on the next launch.
const DISCARD: &[&str] = &[
    "PORACODE_HOSTD_BIN",
    "PORACODE_HOSTDB_WRITER_BIN",
    "PORACODE_COMPUTER_USE_HELPER_BIN",
    "PORACODE_CLI_BIN",
    "PORACODE_HOOK_BIN",
    "PORACODE_CHROME_NATIVE_HOST_BIN",
    "PORACODE_SERVER_DELEGATED",
    "PORACODE_HOOK_SECRET",
    "PORACODE_ATTACH_URL",
    "PORACODE_PAIRING_URL",
    "PORACODE_PAIRING_TOKEN",
    "PORACODE_DEVICE_WORKSPACE_AGENT_KEY",
];

pub fn host_only(name: &str) -> bool {
    let Some((prefix, _)) = name.split_once('_') else {
        return false;
    };
    if !prefix.eq_ignore_ascii_case("PORACODE") {
        return false;
    }
    let suffix = |ending: &str| {
        name.get(name.len().saturating_sub(ending.len())..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case(ending))
    };
    suffix("_MCP_TOKEN")
        || suffix("_NONCE")
        || CONTROLS
            .into_iter()
            .chain(OVERRIDES.map(|(key, _)| key))
            .chain(DISCARD.iter().copied())
            .any(|key| name.eq_ignore_ascii_case(key))
}

/// Called at the same single-threaded entry point as the host's secret filter.
pub fn capture() {
    INPUTS.get_or_init(|| {
        CONTROLS
            .into_iter()
            .chain(OVERRIDES.map(|(key, _)| key))
            .filter_map(|key| Some((key, std::env::var_os(key)?)))
            .collect()
    });
}

pub fn input(key: &str) -> Option<OsString> {
    match INPUTS.get() {
        Some(inputs) => inputs.get(key).cloned(),
        None => std::env::var_os(key),
    }
}

/// The scheduled service launcher holds and authenticates a fixed list of
/// startup images. Never expand it with an optional inventory probe.
pub fn pinned_service() -> bool {
    input("PORACODE_PINNED_SERVICE_V2").is_some_and(|value| value == "1")
}

/// Resolve only the installed host layout, without searching arbitrary parents.
pub fn resources_dir(exe: &Path) -> Option<&Path> {
    if !exe.is_absolute() {
        return None;
    }
    let target = exe.parent()?;
    let hostd = target.parent()?;
    let resources = hostd.parent()?;
    if hostd.file_name()? != "hostd" {
        return None;
    }
    let name = resources.file_name()?;
    if name == "resources"
        || (cfg!(target_os = "macos")
            && name == "Resources"
            && resources.parent()?.file_name()? == "Contents")
    {
        Some(resources)
    } else {
        None
    }
}

/// The installed owner determines the resource tree, including when a CLI
/// or service has an unrelated working directory or a developer override.
pub fn resources(hostd: Option<&Path>) -> Option<PathBuf> {
    hostd
        .and_then(resources_dir)
        .map(Path::to_owned)
        .or_else(|| {
            input("PORACODE_HELPER_RESOURCES")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
        })
}

pub fn blood_path(path: &Path) -> bool {
    path.components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case("blood-helpers"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_private_launch_inputs_do_not_reach_descendants() {
        for key in [
            "PORACODE_HOSTD_BIN",
            "PORACODE_HOSTDB_WRITER_BIN",
            "PORACODE_COMPUTER_USE_HELPER_BIN",
            "PORACODE_COMPUTER_USE_HELPER_ROOT",
            "PORACODE_COMPUTER_USE_HELPER_PATH",
            "PORACODE_CLI_BIN",
            "PORACODE_HOOK_BIN",
            "PORACODE_CHROME_NATIVE_HOST_BIN",
            "PORACODE_HOOK_SECRET",
            "PORACODE_ATTACH_URL",
            "PORACODE_PAIRING_TOKEN",
            "PORACODE_PAIRING_URL",
            "PORACODE_DEVICE_WORKSPACE_AGENT_KEY",
            "PORACODE_NEW_MCP_TOKEN",
            "PORACODE_NONCE",
            "PORACODE_TEST_NONCE",
            "PORACODE_SERVER_DELEGATED",
        ]
        .into_iter()
        .chain(OVERRIDES.map(|(key, _)| key))
        {
            assert!(host_only(key), "{key}");
            assert!(host_only(&key.to_ascii_lowercase()), "{key}");
        }
        for key in [
            "GH_TOKEN",
            "OPENAI_API_KEY",
            "PORACODE_BASE_DIR",
            "PORACODE_REMOTE_RELAY_SECRET",
            "PORACODE_HOOK_SECRET_EXTRA",
        ] {
            assert!(!host_only(key), "{key}");
        }
    }

    #[test]
    fn only_a_packaged_owner_identifies_an_implicit_resources_root() {
        let root = std::env::temp_dir().join("resources");
        assert_eq!(
            resources_dir(&root.join("hostd/linux-x64/poracode-hostd")),
            Some(root.as_path())
        );
        assert!(resources_dir(&root.join("other/linux-x64/poracode-hostd")).is_none());
        assert!(resources_dir(Path::new("resources/hostd/linux-x64/poracode-hostd")).is_none());
        assert!(blood_path(
            &root.join("blood-helpers/execd/darwin-arm64/execd-v1")
        ));
        assert!(!blood_path(&root.join("execd/darwin-arm64/execd-v1")));
    }
}
