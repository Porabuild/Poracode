//! Watch project folders without paying for ignored ones such as `node_modules`.
//!
//! Linux needs one kernel watch per folder, so [`TreeWatcher`] registers only
//! folders that can report a change somebody wants. Windows and macOS watch a
//! whole tree at once. There it drops ignored changes in the
//! watch callback, before they can fill the owner's bounded queue.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError, RwLock};

use notify::event::{CreateKind, EventKind, RemoveKind};
use notify::{Config, Event, EventKindMask, RecommendedWatcher, Watcher};
use poracode_paths::watch::{git_noise, project_noise};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux::Folders;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RootKind {
    Project,
    GitDir,
}

impl RootKind {
    fn of(root: &Path) -> Self {
        // The same layout Git itself requires, plus linked worktree metadata.
        let git_dir = root.join("HEAD").is_file()
            && (root.join("commondir").is_file()
                || (root.join("objects").is_dir() && root.join("refs").is_dir()));
        if git_dir { Self::GitDir } else { Self::Project }
    }

    fn ignores(self, name: &str) -> bool {
        match self {
            Self::Project => project_noise(name),
            Self::GitDir => git_noise(name),
        }
    }
}

/// Windows paths differ only by ASCII case when they name the same folder.
fn folded(path: &Path) -> Cow<'_, Path> {
    #[cfg(windows)]
    return Cow::Owned(PathBuf::from(path.as_os_str().to_ascii_lowercase()));
    #[cfg(not(windows))]
    Cow::Borrowed(path)
}

#[derive(Debug, Default)]
struct Roots {
    kinds: HashMap<PathBuf, RootKind>,
    /// Folders above a root. One can sit inside an ignored folder of another
    /// root, for example a worktree below `.poracode/worktrees`.
    parents: HashSet<PathBuf>,
}

impl Roots {
    fn new<'a>(roots: impl IntoIterator<Item = &'a Path>) -> Self {
        let mut result = Self::default();
        for root in roots {
            let key = folded(root);
            result
                .parents
                .extend(key.ancestors().skip(1).map(Path::to_path_buf));
            result.kinds.insert(key.into_owned(), RootKind::of(root));
        }
        result
    }

    /// Whether every root that contains `path` ignores it. A path outside all
    /// roots is kept, so an unexpected spelling can never hide a change.
    fn ignores(&self, path: &Path, folder: bool) -> bool {
        let key = folded(path);
        if self.parents.contains(key.as_ref()) {
            return false;
        }
        let mut inside = false;
        for root in key.ancestors() {
            let Some(kind) = self.kinds.get(root) else {
                continue;
            };
            inside = true;
            let relative: PathBuf = path.components().skip(root.components().count()).collect();
            let mut name = relative.to_string_lossy().replace('\\', "/");
            if folder && !name.is_empty() {
                name.push('/');
            }
            if name.is_empty() || !kind.ignores(&name) {
                return false;
            }
        }
        inside
    }
}

fn adds_or_removes_folder(event: &Event) -> bool {
    matches!(
        event.kind,
        EventKind::Create(CreateKind::Folder) | EventKind::Remove(RemoveKind::Folder)
    )
}

/// Whether `event` changes nothing that matters at `name` in a Git directory.
///
/// Adding or removing a linked checkout does matter: the files Git wrote first
/// can be older than the watch on their folder. Later updates of that folder
/// itself stay noise.
pub fn git_event_noise(event: &Event, name: &str) -> bool {
    git_noise(name) && (!adds_or_removes_folder(event) || git_noise(&format!("{name}/")))
}

/// The current roots, shared with the notify callback.
#[derive(Clone, Debug, Default)]
struct NoiseFilter(Arc<RwLock<Roots>>);

impl NoiseFilter {
    /// Whether no root cares about `event`. Rescan requests are always kept.
    fn drops(&self, event: &Event) -> bool {
        if event.need_rescan() || event.paths.is_empty() {
            return false;
        }
        // A folder can matter although its own entry does not.
        let folder = adds_or_removes_folder(event);
        let roots = self.0.read().unwrap_or_else(PoisonError::into_inner);
        event
            .paths
            .iter()
            .all(|path| roots.ignores(path, false) && (!folder || roots.ignores(path, true)))
    }
}

/// A notify watcher that leaves out ignored folders where the platform allows it.
///
/// Call [`Self::set_roots`] before [`Self::watch`]. After an error, or when events
/// were lost, unwatch the watched roots and watch them again.
pub struct TreeWatcher {
    watcher: RecommendedWatcher,
    noise: NoiseFilter,
    #[cfg(target_os = "linux")]
    folders: Folders,
}

impl TreeWatcher {
    /// Start without roots. `handler` runs on notify's thread and must not block.
    pub fn start(
        mut handler: impl FnMut(notify::Result<Event>) + Send + 'static,
    ) -> notify::Result<Self> {
        let noise = NoiseFilter::default();
        let callback = noise.clone();
        // Child symlinks must not widen a project root. File opens and closes
        // are not changes, and asking for them wakes this process for every
        // file a build reads.
        let config = Config::default()
            .with_follow_symlinks(false)
            .with_event_kinds(EventKindMask::CORE);
        let watcher = RecommendedWatcher::new(
            move |event: notify::Result<Event>| {
                if !event.as_ref().is_ok_and(|event| callback.drops(event)) {
                    handler(event);
                }
            },
            config,
        )?;
        Ok(Self {
            watcher,
            noise,
            #[cfg(target_os = "linux")]
            folders: Folders::default(),
        })
    }
}

#[cfg(not(target_os = "linux"))]
impl TreeWatcher {
    /// Set every folder somebody asked for, including those that a watched
    /// parent already covers. Each one decides for itself what it ignores.
    pub fn set_roots<'a>(
        &mut self,
        roots: impl IntoIterator<Item = &'a Path>,
    ) -> notify::Result<()> {
        *self.noise.0.write().unwrap_or_else(PoisonError::into_inner) = Roots::new(roots);
        Ok(())
    }

    /// Watch `root` and everything below it.
    pub fn watch(&mut self, root: &Path) -> notify::Result<()> {
        self.watcher.watch(root, notify::RecursiveMode::Recursive)
    }

    pub fn unwatch(&mut self, root: &Path) -> notify::Result<()> {
        self.watcher.unwatch(root)
    }

    /// Keep up with created, moved and removed folders. Call it for each event,
    /// before acting on the event.
    pub fn follow(&mut self, _event: &Event) -> notify::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests;
