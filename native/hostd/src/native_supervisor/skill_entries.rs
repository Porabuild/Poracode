//! Changes to skill folders that never touch what a linked skill points at and
//! never lose an installed copy.

use std::fs;
use std::path::{Path, PathBuf};

use uuid::Uuid;

pub(super) const DISABLED_DIR: &str = ".disabled";

/// A skill folder, or a link to one, directly inside a skill root.
pub(super) struct SkillEntry {
    root: PathBuf,
    name: std::ffi::OsString,
    pub(super) disabled: bool,
}

impl SkillEntry {
    /// Finds `path` in `root`. Only the parent is resolved: resolving the entry
    /// itself would turn a linked skill into its source in another root.
    pub(super) fn find(path: &Path, root: &Path) -> Option<Self> {
        let parent = path.parent()?.canonicalize().ok()?;
        let name = path.file_name()?.to_owned();
        let root = root.canonicalize().ok()?;
        let disabled = parent == root.join(DISABLED_DIR);
        // `.disabled`, a provider's own `.system` and staging folders are not skills.
        let hidden = name.as_encoded_bytes().starts_with(b".");
        ((disabled || parent == root) && !hidden).then_some(Self {
            root,
            name,
            disabled,
        })
    }

    pub(super) fn path(&self) -> PathBuf {
        self.location(self.disabled)
    }

    pub(super) fn name(&self) -> &std::ffi::OsStr {
        &self.name
    }

    pub(super) fn location(&self, disabled: bool) -> PathBuf {
        if disabled {
            self.root.join(DISABLED_DIR).join(&self.name)
        } else {
            self.root.join(&self.name)
        }
    }

    pub(super) fn set_enabled(&self, enabled: bool) -> Result<(), String> {
        if enabled != self.disabled {
            return Ok(());
        }
        let target = self.location(!enabled);
        if occupied(&target) {
            return Err(format!(
                "A skill named {} already exists in the destination.",
                self.name.to_string_lossy()
            ));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating skill folder: {e}"))?;
        }
        self.relocate(!enabled)
            .map_err(|e| format!("Failed moving skill: {e}"))
    }

    /// Moves the entry into or out of `.disabled`. A relative link is written
    /// anew, because its target counts from the folder the link is in.
    pub(super) fn relocate(&self, disabled: bool) -> std::io::Result<()> {
        let (from, to) = (self.location(!disabled), self.location(disabled));
        let Some(target) = fs::read_link(&from)
            .ok()
            .filter(|target| target.is_relative())
        else {
            return fs::rename(from, to);
        };
        let target = if disabled {
            Path::new("..").join(target)
        } else {
            target
                .strip_prefix("..")
                .map_or_else(|_| Path::new(DISABLED_DIR).join(&target), Path::to_path_buf)
        };
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, &to)?;
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(target, &to)?;
        remove(&from).inspect_err(|_| {
            if let Err(error) = remove(&to) {
                eprintln!("[skills] could not remove {}: {error}", to.display());
            }
        })
    }

    pub(super) fn delete(&self) -> Result<(), String> {
        remove(&self.path()).map_err(|e| format!("Failed deleting skill: {e}"))
    }
}

/// Builds a skill beside its destination and swaps it in once it is complete.
/// An existing copy stays in place if building fails and returns if the swap
/// fails.
pub(super) fn install(
    root: &Path,
    name: &std::ffi::OsStr,
    replace: bool,
    build: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<PathBuf, String> {
    Ok(stage(root, name, replace, build)?.commit()?.keep())
}

/// A skill built beside its destination and not yet in place. Dropping it
/// removes what was built.
pub(super) struct Staged {
    destination: PathBuf,
    disabled: PathBuf,
    staged: PathBuf,
}

/// A skill now in place, with what it replaced kept aside until [`Self::keep`].
pub(super) struct Installed {
    destination: PathBuf,
    backups: Vec<(PathBuf, PathBuf)>,
}

pub(super) fn stage(
    root: &Path,
    name: &std::ffi::OsStr,
    replace: bool,
    build: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<Staged, String> {
    let destination = root.join(name);
    let disabled = root.join(DISABLED_DIR).join(name);
    if !replace && (occupied(&destination) || occupied(&disabled)) {
        return Err(format!(
            "Destination skill already exists: {}",
            destination.display()
        ));
    }
    fs::create_dir_all(root).map_err(|e| format!("Failed creating skill root: {e}"))?;
    let staged = Staged {
        destination,
        disabled,
        staged: root.join(format!(".poracode-import-{}", Uuid::new_v4())),
    };
    build(&staged.staged)?;
    Ok(staged)
}

impl Staged {
    pub(super) fn commit(self) -> Result<Installed, String> {
        let mut installed = Installed {
            destination: self.destination.clone(),
            backups: Vec::new(),
        };
        let swapped = [&self.destination, &self.disabled]
            .into_iter()
            .filter(|path| occupied(path))
            .try_for_each(|original| {
                let backup =
                    original.with_file_name(format!(".poracode-backup-{}", Uuid::new_v4()));
                fs::rename(original, &backup)
                    .map_err(|e| format!("Failed replacing existing skill: {e}"))?;
                installed.backups.push((original.clone(), backup));
                Ok(())
            })
            .and_then(|()| {
                fs::rename(&self.staged, &self.destination)
                    .map_err(|e| format!("Failed installing skill: {e}"))
            });
        match swapped {
            Ok(()) => Ok(installed),
            Err(error) => {
                installed.restore();
                Err(error)
            }
        }
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if occupied(&self.staged) {
            discard(&self.staged);
        }
    }
}

impl Installed {
    /// Removes what was installed and puts back what it replaced.
    pub(super) fn rollback(self) {
        discard(&self.destination);
        self.restore();
    }

    fn restore(self) {
        for (original, backup) in self.backups {
            if let Err(e) = fs::rename(&backup, &original) {
                eprintln!(
                    "[skills] could not restore {} from {}: {e}",
                    original.display(),
                    backup.display()
                );
            }
        }
    }

    pub(super) fn keep(self) -> PathBuf {
        for (_, backup) in &self.backups {
            discard(backup);
        }
        self.destination
    }
}

fn discard(path: &Path) {
    if let Err(e) = remove(path) {
        eprintln!("[skills] could not remove {}: {e}", path.display());
    }
}

/// True for a broken link too, which `Path::exists` reports as missing.
fn occupied(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// `remove_dir_all` removes a link itself and leaves its target alone.
fn remove(path: &Path) -> std::io::Result<()> {
    fs::remove_dir_all(path)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn skill(path: &Path, body: &str) {
        fs::create_dir_all(path).unwrap();
        fs::write(path.join("SKILL.md"), body).unwrap();
    }

    fn body(path: &Path) -> String {
        fs::read_to_string(path.join("SKILL.md")).unwrap()
    }

    /// Windows needs a privilege for symlinks but not for junctions.
    fn link(source: &Path, target: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(source, target).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(target)
                .arg(source)
                .output()
                .unwrap()
                .status
                .success()
        );
    }

    #[test]
    fn disabling_and_deleting_a_linked_skill_leaves_its_source() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("agents").join("x");
        let root = dir.path().join("claude");
        skill(&source, "source");
        fs::create_dir_all(&root).unwrap();
        link(&source, &root.join("x"));

        SkillEntry::find(&root.join("x"), &root)
            .unwrap()
            .set_enabled(false)
            .unwrap();
        assert_eq!(body(&source), "source");
        assert!(!occupied(&root.join("x")));

        let disabled = SkillEntry::find(&root.join(".disabled/x"), &root).unwrap();
        assert!(disabled.disabled);
        disabled.delete().unwrap();
        assert_eq!(body(&source), "source");
        assert!(!occupied(&root.join(".disabled/x")));
        // The link was never an entry of the root that holds its source.
        assert!(SkillEntry::find(&root.join("x"), &dir.path().join("agents")).is_none());
    }

    #[test]
    fn disabling_never_overwrites_an_older_disabled_copy() {
        let dir = tempfile::tempdir().unwrap();
        skill(&dir.path().join("x"), "new");
        skill(&dir.path().join(".disabled/x"), "old");
        let entry = SkillEntry::find(&dir.path().join("x"), dir.path()).unwrap();
        assert!(entry.set_enabled(false).is_err());
        assert_eq!(body(&dir.path().join("x")), "new");
        assert_eq!(body(&dir.path().join(".disabled/x")), "old");
    }

    #[test]
    fn a_failed_replacement_keeps_the_installed_skill() {
        let dir = tempfile::tempdir().unwrap();
        let name = std::ffi::OsStr::new("x");
        skill(&dir.path().join("x"), "old");
        skill(&dir.path().join(".disabled/x"), "disabled");
        assert!(install(dir.path(), name, false, |_| Ok(())).is_err());
        let failed = install(dir.path(), name, true, |staged| {
            skill(staged, "partial");
            Err("download failed".to_owned())
        });
        assert_eq!(failed.unwrap_err(), "download failed");
        assert_eq!(body(&dir.path().join("x")), "old");
        assert_eq!(body(&dir.path().join(".disabled/x")), "disabled");

        install(dir.path(), name, true, |staged| {
            skill(staged, "new");
            Ok(())
        })
        .unwrap();
        assert_eq!(body(&dir.path().join("x")), "new");
        assert!(!occupied(&dir.path().join(".disabled/x")));
        let left: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left.len(), 2, "{left:?}");
    }
}
