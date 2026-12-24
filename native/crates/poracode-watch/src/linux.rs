//! One kernel watch per folder that matters.
//!
//! notify's own recursive mode has no way to skip a folder, so the walk and the
//! upkeep for created, moved and removed folders happen here.

use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::ops::Bound;
use std::path::{Path, PathBuf};
use std::sync::PoisonError;

use notify::event::{EventKind, ModifyKind, RemoveKind, RenameMode};
use notify::{ErrorKind, Event, PathOp, RecursiveMode, WatchPathConfig, Watcher};

use crate::{Roots, TreeWatcher};

#[derive(Default)]
pub(crate) struct Folders {
    /// Roots passed to `watch`. Nothing outside them is watched.
    registered: HashSet<PathBuf>,
    /// Folders with a kernel watch. Path order keeps a subtree contiguous.
    watched: BTreeSet<PathBuf>,
}

impl Folders {
    fn is_registered(&self, folder: &Path) -> bool {
        folder
            .ancestors()
            .any(|ancestor| self.registered.contains(ancestor))
    }

    fn below(&self, folder: &Path) -> impl Iterator<Item = &PathBuf> {
        self.watched
            .range::<Path, _>((Bound::Included(folder), Bound::Unbounded))
            .take_while(move |path| path.starts_with(folder))
    }

    #[cfg(test)]
    pub(crate) fn watched_count(&self) -> usize {
        self.watched.len()
    }

    #[cfg(test)]
    pub(crate) fn watched_folders(&self) -> impl Iterator<Item = &PathBuf> {
        self.watched.iter()
    }
}

impl TreeWatcher {
    /// Set every folder somebody asked for, including those that a watched
    /// parent already covers. Each one decides for itself what it ignores.
    pub fn set_roots<'a>(
        &mut self,
        roots: impl IntoIterator<Item = &'a Path>,
    ) -> notify::Result<()> {
        let roots = Roots::new(roots);
        let (changed, added) = {
            let mut current = self.noise.0.write().unwrap_or_else(PoisonError::into_inner);
            let changed: BTreeSet<PathBuf> = current
                .kinds
                .keys()
                .chain(roots.kinds.keys())
                .filter(|root| current.kinds.get(*root) != roots.kinds.get(*root))
                .cloned()
                .collect();
            let mut added = changed.clone();
            added.retain(|root| roots.kinds.contains_key(root));
            *current = roots;
            (changed, added)
        };
        for root in &changed {
            self.release_unwanted(root);
        }
        for root in added {
            // Start at the highest folder on the way that is not watched yet.
            let mut start = root.clone();
            for parent in root.ancestors().skip(1) {
                if self.folders.watched.contains(parent) || !self.folders.is_registered(parent) {
                    break;
                }
                start = parent.to_path_buf();
            }
            if self.folders.is_registered(&start) && is_folder(&start) {
                self.cover(start)?;
            }
        }
        Ok(())
    }

    /// Watch `root` and everything below it that is not ignored.
    pub fn watch(&mut self, root: &Path) -> notify::Result<()> {
        self.folders.registered.insert(root.to_path_buf());
        self.cover(root.to_path_buf())?;
        if self.folders.watched.contains(root) {
            Ok(())
        } else {
            Err(notify::Error::path_not_found().add_path(root.to_path_buf()))
        }
    }

    pub fn unwatch(&mut self, root: &Path) -> notify::Result<()> {
        self.folders.registered.remove(root);
        self.release_unwanted(root);
        Ok(())
    }

    /// Keep up with created, moved and removed folders. Call it for each event,
    /// before acting on the event.
    pub fn follow(&mut self, event: &Event) -> notify::Result<()> {
        let removed = match event.kind {
            EventKind::Create(_) => false,
            // The two halves of this rename were reported before it.
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => return Ok(()),
            EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) => true,
            _ => return Ok(()),
        };
        for path in &event.paths {
            if removed {
                // The path can already name a new folder, while the watches
                // below it still belong to the old one.
                let stale = self.folders.below(path).cloned().collect();
                self.release(stale);
            }
            if !matches!(
                event.kind,
                EventKind::Create(notify::event::CreateKind::File)
                    | EventKind::Remove(RemoveKind::File)
            ) && !self.folders.watched.contains(path)
                && self.folders.is_registered(path)
                && is_folder(path)
            {
                self.cover(path.clone())?;
            }
        }
        Ok(())
    }

    /// Watch `start` and the wanted folders below it.
    fn cover(&mut self, start: PathBuf) -> notify::Result<()> {
        let mut level = vec![start];
        while !level.is_empty() {
            {
                let roots = self.noise.0.read().unwrap_or_else(PoisonError::into_inner);
                level.retain(|folder| !roots.ignores(folder, true));
            }
            // Watch a level before listing it: a folder created meanwhile is
            // then either in the listing or in an event.
            self.register(&level)?;
            let mut children = Vec::new();
            for folder in &level {
                add_child_folders(folder, &mut children)?;
            }
            level = children;
        }
        Ok(())
    }

    fn register(&mut self, folders: &[PathBuf]) -> notify::Result<()> {
        let config =
            WatchPathConfig::new(RecursiveMode::NonRecursive).with_dereference_symlinks(false);
        let mut ops: Vec<PathOp> = folders
            .iter()
            .filter(|folder| self.folders.watched.insert((*folder).clone()))
            .map(|folder| PathOp::Watch(folder.clone(), config.clone()))
            .collect();
        while !ops.is_empty() {
            let Err(error) = self.watcher.update_paths(ops) else {
                break;
            };
            if let Some(folder) = &error.origin
                && !matches!(error.source.kind, ErrorKind::MaxFilesWatch)
            {
                // It vanished or cannot be watched. The others still can.
                self.folders.watched.remove(folder.as_path());
                ops = error.remaining;
                continue;
            }
            for op in error.origin.iter().chain(&error.remaining) {
                self.folders.watched.remove(op.as_path());
            }
            return Err(error.source);
        }
        Ok(())
    }

    /// Drop the watches around `root` that no remaining root wants.
    fn release_unwanted(&mut self, root: &Path) {
        let unwanted = {
            let roots = self.noise.0.read().unwrap_or_else(PoisonError::into_inner);
            root.ancestors()
                .skip(1)
                .filter_map(|parent| self.folders.watched.get(parent))
                .chain(self.folders.below(root))
                .filter(|folder| !self.folders.is_registered(folder) || roots.ignores(folder, true))
                .cloned()
                .collect()
        };
        self.release(unwanted);
    }

    fn release(&mut self, folders: Vec<PathBuf>) {
        for folder in &folders {
            self.folders.watched.remove(folder);
        }
        let ops: Vec<PathOp> = folders.into_iter().map(PathOp::Unwatch).collect();
        // notify already forgot the folders that were deleted or moved away.
        // Each failed batch copies its rest, so go on one by one.
        if !ops.is_empty()
            && let Err(error) = self.watcher.update_paths(ops)
        {
            for op in error.remaining {
                let _ = self.watcher.unwatch(op.as_path());
            }
        }
    }
}

fn is_folder(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}

fn add_child_folders(folder: &Path, children: &mut Vec<PathBuf>) -> notify::Result<()> {
    const ENFILE: i32 = 23;
    const EMFILE: i32 = 24;
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        // Out of file handles, so a later attempt can succeed.
        Err(error) if matches!(error.raw_os_error(), Some(ENFILE | EMFILE)) => {
            return Err(error.into());
        }
        // A folder that cannot be listed has nothing to watch below it.
        Err(_) => return Ok(()),
    };
    children.extend(
        entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| entry.path()),
    );
    Ok(())
}
