//! Repositories that share a thread folder with a root repository but are not
//! its submodules. Git would show them as untracked and `git add -A` would
//! record them, so the thread's root worktree ignores them.
//!
//! `info/exclude` is shared by all worktrees and `.gitignore` is the user's.
//! That leaves `core.excludesFile` in the worktree's own config. It replaces the
//! user's global ignore file, so ours starts with a copy of that one.

use super::repository_set::{enable_worktree_config, linked_git_dirs};
use super::*;

const FILE_NAME: &str = "poracode-exclude";
const KEY: &str = "core.excludesFile";
const HEADING: &str = "# Repositories that Poracode keeps in this thread folder";

impl GitWorkspaceService {
    /// Makes the worktree at `root` ignore the folders `inside` it, relative to
    /// it, and takes over the user's current global ignore rules. Without
    /// folders the worktree goes back to its normal rules.
    pub(crate) fn exclude_from_root(
        &self,
        root: &ProjectLocation,
        inside: &[String],
    ) -> Result<(), StepError> {
        let Some((git_dir, common_dir)) = linked_git_dirs(root)? else {
            return Err("The main checkout keeps its own ignore rules."
                .to_owned()
                .into());
        };
        let lock = self.config_lock(root, &common_dir);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let own = format!("{}/{FILE_NAME}", git_dir.trim_end_matches('/'));
        let values = excludes_settings(root)?;
        let is_set = values.contains(&own);
        let file = root.host_path(&own);
        if inside.is_empty() {
            if is_set {
                let pattern = format!("^{}$", regex::escape(&own));
                exec_git(
                    root,
                    &["config", "--worktree", "--unset-all", KEY, &pattern],
                )?;
            }
            return match fs::remove_file(&file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    Err(error.to_string().into())
                }
                _ => Ok(()),
            };
        }

        let users = values.iter().rfind(|value| **value != own);
        let mut text = users_rules(root, users.map(String::as_str))?;
        if !text.is_empty() && !text.ends_with(b"\n") {
            text.push(b'\n');
        }
        text.extend(format!("{HEADING}\n").bytes());
        for path in inside {
            text.extend(format!("/{}/\n", escape_pattern(path)).bytes());
        }
        if fs::read(&file).ok().as_deref() != Some(text.as_slice()) {
            let temp = file.with_extension(Uuid::new_v4().to_string());
            fs::write(&temp, &text)
                .and_then(|()| fs::rename(&temp, &file))
                .map_err(|error| {
                    let _ = fs::remove_file(&temp);
                    error.to_string()
                })?;
        }
        if !is_set {
            enable_worktree_config(root, &common_dir)?;
            exec_git(root, &["config", "--worktree", "--add", KEY, &own])?;
        }
        // A `.gitignore` can bring a folder back. Then nothing keeps `git add`
        // from recording it.
        let folders: String = inside.iter().map(|path| format!("{path}/\0")).collect();
        let options = GitExecOptions {
            // Exit code 1: none of them.
            accepted_exit_codes: &[1],
            stdin_input: Some(&folders),
            ..GitExecOptions::default()
        };
        let args = ["check-ignore", "--no-index", "-z", "--stdin"];
        let ignored = exec_git_opts(root, &args, &options)?;
        let ignored: Vec<&str> = ignored
            .split_terminator('\0')
            .map(|path| path.trim_end_matches('/'))
            .collect();
        match inside.iter().find(|path| !ignored.contains(&path.as_str())) {
            None => Ok(()),
            Some(path) => Err(StepError::known(&format!(
                "the .gitignore of this repository does not allow {path} to be ignored"
            ))),
        }
    }
}

/// Every value of the setting that Git sees here, the effective one last.
fn excludes_settings(root: &ProjectLocation) -> Result<Vec<String>, String> {
    let args = ["config", "-z", "--path", "--get-all", KEY];
    let listed = exec_git_accepted(root, &args, &[1])?;
    Ok(listed.split_terminator('\0').map(str::to_owned).collect())
}

/// The rules in the user's global ignore file. Like Git, a file that is not
/// there has none; one that cannot be read is an error.
fn users_rules(root: &ProjectLocation, setting: Option<&str>) -> Result<Vec<u8>, String> {
    let path = match setting {
        Some("") => return Ok(Vec::new()),
        Some(path) => path.to_owned(),
        None => match std::env::var("XDG_CONFIG_HOME") {
            Ok(folder) if !folder.is_empty() && !root.is_wsl() => format!("{folder}/git/ignore"),
            // Git knows the home folder of the system it runs on.
            _ => {
                let args = ["-c", "poracode.ignore=~/.config/git/ignore"];
                let read = ["config", "--path", "--get", "poracode.ignore"];
                exec_git(root, &[&args[..], &read[..]].concat())?
                    .trim()
                    .to_owned()
            }
        },
    };
    let absolute = path.starts_with(['/', '\\']) || path.as_bytes().get(1) == Some(&b':');
    let path = if absolute {
        path
    } else {
        format!("{}/{path}", root.posix_path())
    };
    match fs::read(root.host_path(&path)) {
        Ok(text) => Ok(text),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(Vec::new())
        }
        Err(error) => Err(format!(
            "the global Git ignore file cannot be read: {error}"
        )),
    }
}

/// Matches the path itself, whatever characters it has.
fn escape_pattern(path: &str) -> String {
    let mut pattern = String::with_capacity(path.len());
    for character in path.chars() {
        if matches!(character, '\\' | '*' | '?' | '[' | ']') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern
}
