//! The folder an experiment judge reads. It is made on the machine the project
//! lives on: the judge runs there, with that machine's agent and login.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::native_supervisor::{binary_exec, wsl};

const MAKE_TIMEOUT: Duration = Duration::from_secs(30);

/// Makes a private folder inside a distribution and returns its Linux path.
type MakeInDistro<'a> = &'a dyn Fn(&str) -> Result<String, String>;

pub(super) enum JudgeWorkspace {
    Host(tempfile::TempDir),
    /// A folder inside a distribution, as Windows reaches it.
    Distro(PathBuf),
}

impl JudgeWorkspace {
    pub(super) fn create(
        project: &Value,
        make_in_distro: MakeInDistro<'_>,
    ) -> Result<Self, String> {
        let failed = |error: String| format!("Failed to create judge workspace: {error}");
        if project["kind"] != "wsl" {
            return tempfile::tempdir()
                .map(Self::Host)
                .map_err(|error| failed(error.to_string()));
        }
        let distro = wsl::validate_distro_name(project["distro"].as_str().unwrap_or_default())?;
        let made = make_in_distro(distro).map_err(failed)?;
        let folder = made.trim_end();
        if !folder.starts_with('/') || folder.chars().any(char::is_control) {
            return Err(failed("the distribution named no folder".to_owned()));
        }
        Ok(Self::Distro(PathBuf::from(wsl::to_wsl_unc_path(
            distro, folder,
        )?)))
    }

    pub(super) fn path(&self) -> &Path {
        match self {
            Self::Host(folder) => folder.path(),
            Self::Distro(folder) => folder,
        }
    }
}

impl Drop for JudgeWorkspace {
    fn drop(&mut self) {
        if let Self::Distro(folder) = self
            && let Err(error) = std::fs::remove_dir_all(folder)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("poracode-hostd: could not remove a judge workspace: {error}");
        }
    }
}

pub(super) fn make_in_distro(distro: &str) -> Result<String, String> {
    let mut command = binary_exec::hidden_command("wsl.exe");
    command.args(wsl::exec_args(
        distro,
        None,
        ["mktemp", "-d", "/tmp/poracode-judge-XXXXXXXXXX"],
    ));
    let output = binary_exec::run_command_with_timeout(command, MAKE_TIMEOUT)?;
    if !output.status.success() {
        return Err(format!("WSL distro {distro} did not create a folder"));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_wsl_project_is_judged_inside_its_distribution() {
        // No such distribution, so dropping the workspace touches nothing.
        let project = json!({ "kind": "wsl", "distro": "poracode-test-absent",
            "linuxPath": "/repo" });
        let workspace =
            JudgeWorkspace::create(&project, &|_| Ok("/tmp/poracode-judge-x\n".to_owned()))
                .unwrap();
        assert_eq!(
            workspace.path(),
            Path::new(r"\\wsl.localhost\poracode-test-absent\tmp\poracode-judge-x")
        );
        assert!(JudgeWorkspace::create(&project, &|_| Ok(String::new())).is_err());
        assert!(JudgeWorkspace::create(&project, &|_| Err("stopped".to_owned())).is_err());
    }

    #[test]
    fn other_projects_are_judged_in_a_host_folder() {
        let project = json!({ "kind": "posix", "path": "/repo" });
        let workspace = JudgeWorkspace::create(&project, &|_| panic!("no distribution")).unwrap();
        assert!(workspace.path().is_dir());
    }
}
