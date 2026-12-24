use std::path::{Path, PathBuf};

use serde_json::json;

use crate::managed_ssh::ManagedSshService;

mod scripts {
    include!(concat!(env!("OUT_DIR"), "/ssh_remote_scripts.rs"));
}

fn installed_dir(path: PathBuf, root: &Path) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    (path.starts_with(root) && path.is_dir()).then_some(path)
}

fn installed_file(path: PathBuf, root: &Path) -> bool {
    path.canonicalize()
        .is_ok_and(|path| path.starts_with(root) && path.is_file())
}

/// The release this installation came from. Only published archives carry the
/// `standalone.json` marker.
fn published_version(root: &Path) -> Option<String> {
    let bytes = std::fs::read(root.join("standalone.json")).ok()?;
    let marker: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    marker["version"].as_str().map(str::to_owned)
}

fn configure_at(
    service: &ManagedSshService,
    base_dir: &Path,
    executable: &Path,
    target: &str,
    binary_name: &str,
) -> Option<Result<(), String>> {
    let executable = executable.canonicalize().ok()?;
    let target_dir = executable.parent()?;
    let hostd_dir = target_dir.parent()?;
    let resources = hostd_dir.parent()?;
    let root = resources.parent()?;
    if executable.file_name()? != binary_name
        || target_dir.file_name()? != target
        || hostd_dir.file_name()? != "hostd"
        || resources.file_name()? != "resources"
        || !installed_file(root.join("package.json"), root)
    {
        return None;
    }
    let bundle = installed_dir(root.join("lib"), root)?;
    if !installed_file(bundle.join("server.cjs"), root)
        || !installed_file(bundle.join("sidecarEntry.cjs"), root)
        || !installed_file(bundle.join("server.ssh-runtime-manifest.json"), root)
    {
        return None;
    }
    let wsl = installed_dir(resources.join("wsl-helpers"), root)?;
    let agents = installed_dir(resources.join("agent-plugins"), root)?;
    let skills = installed_dir(resources.join("skills"), root);
    let plugins = installed_dir(resources.join("plugins"), root);
    Some(service.configure_from_assets(
        base_dir,
        &bundle.join("sidecarEntry.cjs"),
        &wsl,
        skills.as_deref(),
        plugins.as_deref(),
        &json!({
            "agentPluginsDir": agents,
            "mainBundleDir": bundle,
            "releaseVersion": published_version(root),
            "scripts": {
                "probeScript": scripts::PROBE_REMOTE_RUNTIME_SCRIPT,
                "prepareScript": scripts::PREPARE_REMOTE_UPLOAD_SCRIPT,
                "releaseScript": scripts::RELEASE_REMOTE_RUNTIME_SCRIPT,
                "installScript": scripts::INSTALL_REMOTE_RUNTIME_SCRIPT,
                "launchScript": scripts::LAUNCH_REMOTE_SERVER_SCRIPT,
                "pairScript": scripts::PAIR_REMOTE_SERVER_SCRIPT,
            },
        }),
    ))
}

/// Configure only the installed standalone prefix layout beside the running binary.
pub fn configure(service: &ManagedSshService, base_dir: &Path) -> Result<bool, String> {
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        "linux" => "linux",
        _ => return Ok(false),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return Ok(false),
    };
    let Ok(executable) = std::env::current_exe() else {
        return Ok(false);
    };
    let binary = if cfg!(windows) {
        "poracode-hostd.exe"
    } else {
        "poracode-hostd"
    };
    let targets = if platform == "darwin" {
        vec!["darwin-universal".to_owned(), format!("{platform}-{arch}")]
    } else {
        vec![format!("{platform}-{arch}")]
    };
    for target in targets {
        if let Some(result) = configure_at(service, base_dir, &executable, &target, binary) {
            return result.map(|()| true);
        }
    }
    Ok(false)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn configures_only_complete_installed_prefix() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let target = root.join("resources/hostd/linux-x64");
        fs::create_dir_all(&target).unwrap();
        let binary = target.join("poracode-hostd");
        fs::write(&binary, "fixture").unwrap();
        let service = ManagedSshService::new();
        assert!(configure_at(&service, root, &binary, "linux-x64", "poracode-hostd").is_none());
        assert!(!service.is_configured());
        fs::write(root.join("package.json"), "{}").unwrap();
        fs::create_dir_all(root.join("lib")).unwrap();
        for file in [
            "server.cjs",
            "sidecarEntry.cjs",
            "server.ssh-runtime-manifest.json",
        ] {
            fs::write(root.join("lib").join(file), "fixture").unwrap();
        }
        fs::create_dir_all(root.join("resources/wsl-helpers")).unwrap();
        fs::create_dir_all(root.join("resources/agent-plugins")).unwrap();
        assert!(configure_at(&service, root, &binary, "other", "poracode-hostd").is_none());
        configure_at(&service, root, &binary, "linux-x64", "poracode-hostd")
            .unwrap()
            .unwrap();
        assert!(service.is_configured());
    }

    #[test]
    fn published_installs_use_their_own_release() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        assert_eq!(published_version(root), None);
        fs::write(
            root.join("standalone.json"),
            r#"{"formatVersion":2,"version":"2.0.0-nightly.202612221026"}"#,
        )
        .unwrap();
        assert_eq!(
            published_version(root).as_deref(),
            Some("2.0.0-nightly.202612221026")
        );
    }

    #[test]
    fn generated_scripts_include_expanded_shell_libraries() {
        assert!(scripts::PROBE_REMOTE_RUNTIME_SCRIPT.contains("poracode_resolve_native_hostd()"));
        assert!(scripts::LAUNCH_REMOTE_SERVER_SCRIPT.contains("poracode_identity_write"));
        assert!(scripts::INSTALL_REMOTE_RUNTIME_SCRIPT.contains("poracode_node_is_compatible"));
        assert!(scripts::PAIR_REMOTE_SERVER_SCRIPT.contains("poracode_resolve_native_hostd()"));
        assert!(scripts::PREPARE_REMOTE_UPLOAD_SCRIPT.starts_with("set -eu\n"));
        assert!(scripts::RELEASE_REMOTE_RUNTIME_SCRIPT.contains("poracode_release_target()"));
    }
}
