//! Locating staged Rust helpers beside the CLI.
//!
//! The packaged CLI lives under `resources/cli/<target>/`, so the helper
//! trees it ships with are siblings under the same `resources/` directory.
//! An explicit `PORACODE_<HELPER>_BIN` always wins; otherwise the staged
//! target directories are probed from the executable's ancestors.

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

/// Directory containing the running binary, following symlinks when possible.
pub fn executable_directory() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    let canonical = std::fs::canonicalize(&exe).unwrap_or(exe);
    #[cfg(windows)]
    let canonical = {
        let s = canonical.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{stripped}"))
        } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
            PathBuf::from(stripped)
        } else {
            canonical
        }
    };
    canonical.parent().map(Path::to_path_buf)
}

/// Resolve the release root when running from `<release>/bin/poracode`.
pub fn release_root() -> Option<PathBuf> {
    let exe_dir = executable_directory()?;
    release_root_from_exe_dir(&exe_dir)
}

pub(crate) fn release_root_from_exe_dir(exe_dir: &Path) -> Option<PathBuf> {
    let root = exe_dir.parent()?;
    let is_bin_dir = exe_dir.file_name().is_some_and(|name| name == "bin");
    if root.join("standalone.json").is_file() || (is_bin_dir && root.join("package.json").is_file())
    {
        Some(root.to_path_buf())
    } else {
        None
    }
}

/// Resolve the release version from `PORACODE_APP_VERSION` or `<release_root>/package.json`.
pub fn release_version() -> Option<String> {
    if let Ok(value) = env::var("PORACODE_APP_VERSION") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    let root = release_root()?;
    release_version_from_dir(&root)
}

pub(crate) fn release_version_from_dir(root: &Path) -> Option<String> {
    read_version_from_manifest(&root.join("package.json"))
        .or_else(|| read_version_from_manifest(&root.join("standalone.json")))
}

fn read_version_from_manifest(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let version = value.get("version").and_then(serde_json::Value::as_str)?;
    let trimmed = version.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// Candidate `resources` roots, in probe order.
///
/// `explicit` (doctor's `--resources`) is authoritative. Otherwise the
/// executable's parents cover the staged `resources/cli/<target>/` and packaged layouts.
pub fn resources_roots(explicit: Option<&Path>) -> Vec<PathBuf> {
    if let Some(root) = explicit {
        return vec![root.to_path_buf()];
    }
    let mut roots = Vec::new();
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
    let staged_execd = (spec.name == "poracode-execd").then(|| binary_file_name("execd-v1"));
    let targets = target_ids();
    for root in roots {
        for target in &targets {
            let directory = root.join(spec.resource).join(target);
            if let Some(filename) = &staged_execd {
                let staged = directory.join(filename);
                if staged.is_file() {
                    return Some(staged);
                }
            }
            let candidate = directory.join(&binary);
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
    fn implicit_roots_are_anchored_to_the_executable() {
        let roots = resources_roots(None);
        let directory = executable_directory().expect("executable directory");
        assert!(roots.iter().all(|root| {
            directory
                .ancestors()
                .take(5)
                .any(|ancestor| root == ancestor || root == &ancestor.join("resources"))
        }));
    }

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

    #[test]
    fn execd_prefers_the_packaged_filename_over_a_build_output() {
        let dir = tempfile::tempdir().expect("tempdir");
        let roots = [dir.path().to_path_buf()];
        let spec = HelperSpec {
            name: "poracode-execd",
            resource: "execd",
            env: "PORACODE_FIXTURE_EXECD_BIN",
        };
        let target = target_ids().pop().expect("architecture target");
        let directory = dir.path().join(spec.resource).join(target);
        std::fs::create_dir_all(&directory).expect("staged directory");
        let build = directory.join(binary_file_name(spec.name));
        std::fs::write(&build, b"build").expect("build output");
        assert_eq!(resolve_helper(&spec, &roots), Some(build));
        let staged = directory.join(binary_file_name("execd-v1"));
        std::fs::write(&staged, b"staged").expect("packaged executable");
        assert_eq!(resolve_helper(&spec, &roots), Some(staged));
    }

    #[test]
    fn release_root_requires_standalone_or_bin_package_manifest() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target_debug = dir.path().join("target").join("debug");
        std::fs::create_dir_all(&target_debug).expect("create target/debug");
        std::fs::write(
            dir.path().join("target").join("package.json"),
            r#"{"version":"0.0.0"}"#,
        )
        .expect("write non-bin package.json");
        assert_eq!(release_root_from_exe_dir(&target_debug), None);

        let release = dir.path().join("release");
        let bin = release.join("bin");
        std::fs::create_dir_all(&bin).expect("create release/bin");
        std::fs::write(
            release.join("package.json"),
            r#"{"version":"2.0.0-nightly.1"}"#,
        )
        .expect("write release package.json");
        assert_eq!(release_root_from_exe_dir(&bin), Some(release.clone()));
        assert_eq!(
            release_version_from_dir(&release).as_deref(),
            Some("2.0.0-nightly.1")
        );
    }
}
