//! Locating staged Rust helpers beside the CLI.
//!
//! The packaged CLI lives under `resources/cli/<target>/`, so the helper
//! trees it ships with are siblings under the same `resources/` directory.
//! An explicit `PORACODE_<HELPER>_BIN` always wins; otherwise the staged
//! target directories for this host are probed from the working directory
//! and from the executable's ancestors.

use std::env;
use std::path::{Path, PathBuf};

use crate::doctor::HelperSpec;

/// Staged target directory ids for the current host, most specific first.
pub fn target_ids() -> Vec<String> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    match std::env::consts::OS {
        "macos" => vec!["darwin-universal".to_owned(), format!("darwin-{arch}")],
        "windows" => vec![format!("win32-{arch}")],
        "linux" => vec![format!("linux-{arch}")],
        other => vec![format!("{other}-{arch}")],
    }
}

/// Staged binary filename for the current host.
pub fn binary_file_name(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    }
}

fn executable_directory() -> Option<PathBuf> {
    env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
}

/// Candidate `resources` roots, in probe order.
///
/// `explicit` (doctor's `--resources`) is authoritative. Otherwise the
/// working directory first keeps a checkout honest, then the executable's
/// parents cover the staged `resources/cli/<target>/` and packaged layouts.
pub fn resources_roots(explicit: Option<&Path>) -> Vec<PathBuf> {
    if let Some(root) = explicit {
        return vec![root.to_path_buf()];
    }
    let mut roots = Vec::new();
    if let Ok(current) = env::current_dir() {
        roots.push(current.join("resources"));
        roots.push(current);
    }
    if let Some(directory) = executable_directory() {
        for ancestor in directory.ancestors().take(5) {
            roots.push(ancestor.join("resources"));
            roots.push(ancestor.to_path_buf());
        }
    }
    let mut unique = Vec::new();
    for root in roots {
        if !unique.contains(&root) {
            unique.push(root);
        }
    }
    unique
}

/// Resolve one helper binary, honoring its explicit environment override.
pub fn resolve_helper(spec: &HelperSpec, roots: &[PathBuf]) -> Option<PathBuf> {
    if let Some(value) = env::var_os(spec.env)
        && !value.is_empty()
    {
        return Some(PathBuf::from(value));
    }
    let binary = binary_file_name(spec.name);
    let targets = target_ids();
    for root in roots {
        for target in &targets {
            let candidate = root.join(spec.resource).join(target).join(&binary);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn explicit_resources_root_is_authoritative() {
        let roots = resources_roots(Some(Path::new("/tmp/resources")));
        assert_eq!(roots, vec![PathBuf::from("/tmp/resources")]);
    }

    #[test]
    fn staged_layout_resolves_the_host_helper() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let spec = HelperSpec {
            name: "fixture-helper",
            resource: "fixtures",
            env: "PORACODE_FIXTURE_HELPER_BIN",
        };
        let target = target_ids().remove(0);
        let binary = root
            .join(spec.resource)
            .join(&target)
            .join(binary_file_name(spec.name));
        std::fs::create_dir_all(binary.parent().expect("parent")).expect("create staged dir");
        std::fs::write(&binary, b"fixture").expect("write fixture");
        assert_eq!(resolve_helper(&spec, &[root.to_path_buf()]), Some(binary));
    }
}
