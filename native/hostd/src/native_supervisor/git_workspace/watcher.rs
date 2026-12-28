//! File and git watching.

use super::*;

// ---------------------------------------------------------------------------
// Group 4: Filesystem Watchers & Clean Shutdown
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum WatchScope {
    Git,
    Tree,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum WatchTargetKey {
    Project(String),
    Worktree {
        project_id: String,
        worktree_path: String,
    },
}

pub(super) struct WatchedTarget {
    pub(super) key: WatchTargetKey,
    pub(super) project_id: String,
    pub(super) worktree_path: Option<String>,
    pub(super) root: PathBuf,
    pub(super) search_prefix: String,
    pub(super) git_dirs: Vec<PathBuf>,
    pub(super) paths: HashSet<PathBuf>,
    pub(super) pending: HashMap<WatchScope, Instant>,
}

pub(super) enum WatcherCommand {
    WatchProject {
        project_id: String,
        location: ProjectLocation,
        ack: mpsc::SyncSender<()>,
    },
    WatchWorktrees {
        project_id: String,
        worktree_paths: Vec<String>,
        ack: mpsc::SyncSender<()>,
    },
    UnwatchProject {
        project_id: String,
    },
    UnwatchWorktree {
        path: String,
        ack: mpsc::SyncSender<()>,
    },
    Shutdown,
}

pub(super) enum WatcherInput {
    Event(notify::Result<Event>),
    Wake,
}

/// Windows `canonicalize` returns a `\\?\` path. Saved projects and most tools
/// use the plain form.
pub(crate) fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

pub(super) fn relative_watch_name(base: &Path, path: &Path) -> Option<String> {
    let base_clean = strip_windows_verbatim(base);
    let path_clean = strip_windows_verbatim(path);
    if let Ok(rel) = path_clean.strip_prefix(&base_clean) {
        let s = rel.to_string_lossy().replace('\\', "/");
        return (!s.is_empty()).then_some(s);
    }
    #[cfg(windows)]
    {
        let base_str = to_forward_slash(&base_clean.to_string_lossy());
        let path_str = to_forward_slash(&path_clean.to_string_lossy());
        let base_trim = base_str.trim_end_matches('/');
        if path_str.len() > base_trim.len()
            && path_str.as_bytes()[..base_trim.len()].eq_ignore_ascii_case(base_trim.as_bytes())
            && path_str.as_bytes()[base_trim.len()] == b'/'
        {
            let rest = &path_str[base_trim.len() + 1..];
            return (!rest.is_empty()).then(|| rest.to_owned());
        }
    }
    None
}

pub(super) fn path_starts_with_norm(path: &Path, parent: &Path) -> bool {
    #[cfg(not(windows))]
    {
        path.starts_with(parent)
            || strip_windows_verbatim(path).starts_with(strip_windows_verbatim(parent))
    }
    #[cfg(windows)]
    {
        if path.starts_with(parent) {
            return true;
        }
        let p_clean = strip_windows_verbatim(path);
        let par_clean = strip_windows_verbatim(parent);
        if p_clean.starts_with(&par_clean) {
            return true;
        }
        let p_str = to_forward_slash(&p_clean.to_string_lossy());
        let par_str = to_forward_slash(&par_clean.to_string_lossy());
        let par_trim = par_str.trim_end_matches('/');
        p_str.eq_ignore_ascii_case(par_trim)
            || (p_str.len() > par_trim.len()
                && p_str.as_bytes()[..par_trim.len()].eq_ignore_ascii_case(par_trim.as_bytes())
                && p_str.as_bytes()[par_trim.len()] == b'/')
    }
}

pub(super) fn resolve_git_dirs_for_watch(root: &Path) -> Vec<PathBuf> {
    let dot_git = root.join(".git");
    let Ok(meta) = fs::symlink_metadata(&dot_git) else {
        return Vec::new();
    };
    if meta.is_dir() {
        return fs::canonicalize(&dot_git)
            .map(|p| strip_windows_verbatim(&p))
            .into_iter()
            .collect();
    }
    if meta.is_file() {
        let Ok(content) = fs::read_to_string(&dot_git) else {
            return Vec::new();
        };
        let Some(raw) = content
            .lines()
            .next()
            .map(str::trim)
            .and_then(|l| l.strip_prefix("gitdir:"))
            .map(str::trim)
        else {
            return Vec::new();
        };
        let joined = if Path::new(raw).is_absolute() {
            PathBuf::from(raw)
        } else {
            root.join(raw)
        };
        let Ok(git_dir) = fs::canonicalize(&joined).map(|p| strip_windows_verbatim(&p)) else {
            return Vec::new();
        };
        let mut dirs = vec![git_dir.clone()];
        if let Ok(pointer) = fs::read_to_string(git_dir.join("commondir"))
            && let Ok(common_dir) =
                fs::canonicalize(git_dir.join(pointer.trim())).map(|p| strip_windows_verbatim(&p))
            && common_dir != git_dir
        {
            dirs.push(common_dir);
        }
        return dirs;
    }
    Vec::new()
}

pub(super) fn publish_notify_event(
    sender: &SyncSender<WatcherInput>,
    overflow: &AtomicU8,
    event: notify::Result<Event>,
) {
    if event
        .as_ref()
        .is_ok_and(|ev| matches!(ev.kind, EventKind::Access(_)) && !ev.need_rescan())
    {
        return;
    }
    let is_error = event.is_err();
    if let Err(TrySendError::Full(_)) = sender.try_send(WatcherInput::Event(event)) {
        overflow.fetch_or(if is_error { 2 } else { 1 }, Ordering::Relaxed);
        let _ = sender.try_send(WatcherInput::Wake);
    }
}

pub(super) fn watch_route(path: &Path) -> PathBuf {
    let path = strip_windows_verbatim(path);
    #[cfg(windows)]
    let path = PathBuf::from(path.as_os_str().to_ascii_lowercase());
    path
}

pub(super) struct WatcherActor {
    pub(super) events: Arc<EventBus>,
    pub(super) watcher: TreeWatcher,
    pub(super) targets: HashMap<WatchTargetKey, WatchedTarget>,
    pub(super) path_refs: HashMap<PathBuf, usize>,
    pub(super) routes: HashMap<PathBuf, Vec<WatchTargetKey>>,
    pub(super) pending_at: Option<Instant>,
    pub(super) pending_targets: HashSet<WatchTargetKey>,
    pub(super) paths_dirty: bool,
    pub(super) registered: HashSet<PathBuf>,
    pub(super) retry_at: Option<Instant>,
    pub(super) retry_delay: Duration,
    pub(super) rebuild: bool,
}

impl WatcherActor {
    pub(super) fn new(events: Arc<EventBus>, watcher: TreeWatcher) -> Self {
        Self {
            events,
            watcher,
            targets: HashMap::new(),
            path_refs: HashMap::new(),
            routes: HashMap::new(),
            pending_at: None,
            pending_targets: HashSet::new(),
            paths_dirty: false,
            registered: HashSet::new(),
            retry_at: None,
            retry_delay: Duration::from_millis(250),
            rebuild: false,
        }
    }

    pub(super) fn add_path(&mut self, path: &Path, key: &WatchTargetKey) {
        self.routes
            .entry(watch_route(path))
            .or_default()
            .push(key.clone());
        if let Some(count) = self.path_refs.get_mut(path) {
            *count += 1;
            return;
        }
        self.path_refs.insert(path.to_path_buf(), 1);
        self.paths_dirty = true;
    }

    pub(super) fn remove_path(&mut self, path: &Path, key: &WatchTargetKey) {
        let route = watch_route(path);
        if let Some(keys) = self.routes.get_mut(&route) {
            if let Some(index) = keys.iter().position(|k| k == key) {
                keys.swap_remove(index);
            }
            if keys.is_empty() {
                self.routes.remove(&route);
            }
        }
        let Some(count) = self.path_refs.get_mut(path) else {
            return;
        };
        *count -= 1;
        if *count == 0 {
            self.path_refs.remove(path);
            self.paths_dirty = true;
        }
    }

    pub(super) fn schedule_retry(&mut self) {
        if !self.path_refs.is_empty() {
            self.retry_at
                .get_or_insert_with(|| Instant::now() + self.retry_delay);
        }
    }

    pub(super) fn request_rebuild(&mut self) {
        self.rebuild = true;
        self.schedule_retry();
    }

    pub(super) fn retry_due(&mut self) {
        if !self.retry_at.is_some_and(|at| at <= Instant::now()) {
            return;
        }
        self.retry_at = None;
        self.retry_delay = (self.retry_delay * 2).min(Duration::from_secs(30));
        if self.rebuild {
            self.rebuild = false;
            for path in self.registered.drain() {
                let _ = self.watcher.unwatch(&path);
            }
        }
        if self.sync_paths() {
            self.mark_targets_dirty();
        }
    }

    pub(super) fn sync_paths(&mut self) -> bool {
        self.paths_dirty = false;
        // A worktree can sit in a folder its project ignores, so the watcher
        // needs every root, including the ones a registered parent covers.
        let roots = self.path_refs.keys().map(PathBuf::as_path);
        if self.watcher.set_roots(roots).is_err() {
            self.rebuild = true;
        }
        // Roots are canonical and stripped of Windows verbatim prefixes at insertion.
        #[cfg(windows)]
        let folded: HashSet<PathBuf> = self
            .path_refs
            .keys()
            .cloned()
            .map(|mut path| {
                path.as_mut_os_str().make_ascii_lowercase();
                path
            })
            .collect();
        let desired: HashSet<PathBuf> = self
            .path_refs
            .keys()
            .filter(|path| {
                #[cfg(windows)]
                {
                    let mut key = (*path).clone();
                    key.as_mut_os_str().make_ascii_lowercase();
                    !key.ancestors()
                        .skip(1)
                        .any(|parent| folded.contains(parent))
                }
                #[cfg(not(windows))]
                {
                    !path
                        .ancestors()
                        .skip(1)
                        .any(|parent| self.path_refs.contains_key(parent))
                }
            })
            .cloned()
            .collect();
        let removed: Vec<PathBuf> = self.registered.difference(&desired).cloned().collect();
        for path in &removed {
            let _ = self.watcher.unwatch(path);
            self.registered.remove(path);
        }
        let added: Vec<PathBuf> = desired.difference(&self.registered).cloned().collect();
        let mut registered_any = false;
        for path in added {
            if path.is_dir() && self.watcher.watch(&path).is_ok() {
                self.registered.insert(path);
                registered_any = true;
            } else {
                // A recursive watch can fail after registering some descendants.
                let _ = self.watcher.unwatch(&path);
            }
        }
        if desired.is_empty() {
            self.retry_at = None;
            self.rebuild = false;
            self.retry_delay = Duration::from_millis(250);
        } else if self.registered != desired || self.rebuild {
            self.schedule_retry();
        } else {
            self.retry_at = None;
            self.retry_delay = Duration::from_millis(250);
        }
        registered_any
    }

    pub(super) fn insert_target(
        &mut self,
        key: WatchTargetKey,
        project_id: String,
        worktree_path: Option<String>,
        fs_path: &Path,
    ) {
        let Ok(root) = fs::canonicalize(fs_path).map(|p| strip_windows_verbatim(&p)) else {
            self.remove_target(&key);
            return;
        };
        if !root.is_dir() {
            self.remove_target(&key);
            return;
        }
        if self
            .targets
            .get(&key)
            .is_some_and(|target| target.root == root)
        {
            if self.refresh_target_metadata(&key) {
                self.mark_target_dirty(key, WatchScope::Git, Instant::now() + WATCHER_DEBOUNCE);
            }
            return;
        }
        self.remove_target(&key);
        let git_dirs = resolve_git_dirs_for_watch(&root);
        let mut paths = HashSet::from([root.clone()]);
        paths.extend(
            git_dirs
                .iter()
                .filter(|dir| !path_starts_with_norm(dir, &root))
                .cloned(),
        );
        for p in &paths {
            self.add_path(p, &key);
        }
        self.targets.insert(
            key.clone(),
            WatchedTarget {
                key,
                project_id,
                worktree_path,
                root,
                search_prefix: if cfg!(windows) {
                    format!(
                        "windows:{}|",
                        to_forward_slash(&fs_path.to_string_lossy()).to_lowercase()
                    )
                } else {
                    format!("posix:{}|", fs_path.display())
                },
                git_dirs,
                paths,
                pending: HashMap::new(),
            },
        );
    }

    pub(super) fn remove_target(&mut self, key: &WatchTargetKey) {
        if let Some(target) = self.targets.remove(key) {
            self.pending_targets.remove(key);
            if self.targets.is_empty() {
                self.pending_at = None;
            }
            for p in &target.paths {
                self.remove_path(p, key);
            }
        }
    }

    pub(super) fn refresh_target_metadata(&mut self, key: &WatchTargetKey) -> bool {
        let Some(target) = self.targets.get(key) else {
            return false;
        };
        let dirs = resolve_git_dirs_for_watch(&target.root);
        if dirs == target.git_dirs {
            return false;
        }
        let mut desired = HashSet::from([target.root.clone()]);
        desired.extend(
            dirs.iter()
                .filter(|dir| !path_starts_with_norm(dir, &target.root))
                .cloned(),
        );
        let old = target.paths.clone();
        for p in desired.difference(&old) {
            self.add_path(p, key);
        }
        for p in old.difference(&desired) {
            self.remove_path(p, key);
        }
        if let Some(target) = self.targets.get_mut(key) {
            target.git_dirs = dirs;
            target.paths = desired;
        }
        true
    }

    pub(super) fn handle_command(&mut self, cmd: WatcherCommand) -> bool {
        let mut project_watch = None;
        let ack = match cmd {
            WatcherCommand::WatchProject {
                project_id,
                location,
                ack,
            } => {
                let key = WatchTargetKey::Project(project_id.clone());
                if location.is_wsl() {
                    self.remove_target(&key);
                } else {
                    let fs_path = PathBuf::from(location.fs_path());
                    self.insert_target(key.clone(), project_id, None, &fs_path);
                    if let Some(target) = self.targets.get_mut(&key) {
                        target.search_prefix = format!("{}|", location.identity());
                    }
                }
                project_watch = Some(key);
                Some(ack)
            }
            WatcherCommand::WatchWorktrees {
                project_id,
                worktree_paths,
                ack,
            } => {
                let desired: HashSet<String> = worktree_paths.iter().cloned().collect();
                let to_remove: Vec<WatchTargetKey> = self
                    .targets
                    .keys()
                    .filter(|k| match k {
                        WatchTargetKey::Worktree {
                            project_id: pid,
                            worktree_path,
                        } => pid == &project_id && !desired.contains(worktree_path),
                        WatchTargetKey::Project(_) => false,
                    })
                    .cloned()
                    .collect();
                for k in to_remove {
                    self.remove_target(&k);
                }
                for wt_path in worktree_paths {
                    let key = WatchTargetKey::Worktree {
                        project_id: project_id.clone(),
                        worktree_path: wt_path.clone(),
                    };
                    if !self.targets.contains_key(&key) {
                        self.insert_target(
                            key,
                            project_id.clone(),
                            Some(wt_path.clone()),
                            Path::new(&wt_path),
                        );
                    }
                }
                Some(ack)
            }
            WatcherCommand::UnwatchProject { project_id } => {
                let to_remove: Vec<WatchTargetKey> = self
                    .targets
                    .values()
                    .filter(|t| t.project_id == project_id)
                    .map(|t| t.key.clone())
                    .collect();
                for k in to_remove {
                    self.remove_target(&k);
                }
                None
            }
            WatcherCommand::UnwatchWorktree { path, ack } => {
                let target_norm = to_forward_slash(&path).to_lowercase();
                let to_remove: Vec<WatchTargetKey> = self
                    .targets
                    .values()
                    .filter_map(|t| {
                        t.worktree_path.as_deref().and_then(|wp| {
                            (to_forward_slash(wp).to_lowercase() == target_norm)
                                .then(|| t.key.clone())
                        })
                    })
                    .collect();
                for k in to_remove {
                    self.remove_target(&k);
                }
                Some(ack)
            }
            WatcherCommand::Shutdown => return true,
        };
        if self.paths_dirty {
            self.sync_paths();
        }
        // Acknowledge only after the checkout and any external Git dirs
        // are covered. A dropped ack keeps the caller's recovery path active.
        if let Some(ack) = ack
            && project_watch.is_none_or(|key| {
                self.targets.get(&key).is_some_and(|target| {
                    // Status can discover a parent repository. Watching only a
                    // subdirectory misses its index, refs and sibling changes.
                    if target.git_dirs.is_empty()
                        && target
                            .root
                            .ancestors()
                            .skip(1)
                            .any(|parent| parent.join(".git").exists())
                    {
                        return false;
                    }
                    target.paths.iter().all(|path| {
                        self.registered
                            .iter()
                            .any(|root| path_starts_with_norm(path, root))
                    })
                })
            })
        {
            // The caller stops waiting after a while and reads its baseline
            // without the watch. Report again so an edit in between is seen.
            if ack.send(()).is_err() {
                self.mark_targets_dirty();
            }
        }
        false
    }

    pub(super) fn handle_event(&mut self, event: Event) {
        if matches!(event.kind, EventKind::Access(_)) && !event.need_rescan() {
            return;
        }
        if event.need_rescan() || self.watcher.follow(&event).is_err() {
            self.mark_all_rescan();
            return;
        }
        let deadline = Instant::now() + WATCHER_DEBOUNCE;
        let mut refresh_keys: Vec<WatchTargetKey> = Vec::new();
        let mut dirty: Vec<(WatchTargetKey, WatchScope)> = Vec::new();
        let mut rebuild = false;
        let mut candidates: HashSet<&WatchTargetKey> = HashSet::new();
        for path in &event.paths {
            let route = watch_route(path);
            if matches!(
                event.kind,
                EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))
            ) && self.routes.contains_key(&route)
                && self
                    .registered
                    .iter()
                    .any(|root| watch_route(root) == route)
            {
                rebuild = true;
            }
            for ancestor in route.ancestors() {
                if let Some(keys) = self.routes.get(ancestor) {
                    candidates.extend(keys.iter());
                }
            }
            for key in candidates.drain() {
                let Some(target) = self.targets.get(key) else {
                    continue;
                };
                if let Some(name) = relative_watch_name(&target.root, path) {
                    if name == ".git" {
                        refresh_keys.push(target.key.clone());
                        if path.is_file()
                            || matches!(
                                event.kind,
                                EventKind::Create(_)
                                    | EventKind::Remove(_)
                                    | EventKind::Modify(notify::event::ModifyKind::Name(_))
                            )
                        {
                            dirty.push((target.key.clone(), WatchScope::Git));
                        }
                    } else if let Some(git_rel) = name.strip_prefix(".git/") {
                        if target.git_dirs.is_empty() || git_rel == "commondir" {
                            refresh_keys.push(target.key.clone());
                        }
                        if !git_event_noise(&event, git_rel) {
                            dirty.push((target.key.clone(), WatchScope::Git));
                        }
                    } else if !ignored_tree(&name) {
                        dirty.push((target.key.clone(), WatchScope::Tree));
                    }
                }
                for (index, git_dir) in target.git_dirs.iter().enumerate() {
                    if path_starts_with_norm(git_dir, &target.root) {
                        continue;
                    }
                    let Some(git_rel) = relative_watch_name(git_dir, path) else {
                        if route == watch_route(git_dir) {
                            refresh_keys.push(target.key.clone());
                            dirty.push((target.key.clone(), WatchScope::Git));
                        }
                        continue;
                    };
                    if index > 0 && git_rel.starts_with("worktrees/") {
                        continue;
                    }
                    if git_event_noise(&event, &git_rel) {
                        continue;
                    }
                    if git_rel == "commondir" {
                        refresh_keys.push(target.key.clone());
                    }
                    dirty.push((target.key.clone(), WatchScope::Git));
                }
            }
        }

        if rebuild {
            self.mark_all_rescan();
        }
        for key in refresh_keys {
            if self.refresh_target_metadata(&key) {
                dirty.push((key, WatchScope::Git));
            }
        }
        if self.paths_dirty {
            self.sync_paths();
        }
        for (key, scope) in dirty {
            self.mark_target_dirty(key, scope, deadline);
        }
    }

    pub(super) fn mark_target_dirty(
        &mut self,
        key: WatchTargetKey,
        scope: WatchScope,
        deadline: Instant,
    ) {
        if let Some(target) = self.targets.get_mut(&key) {
            target.pending.entry(scope).or_insert(deadline);
            self.pending_targets.insert(key);
            self.pending_at.get_or_insert(deadline);
        }
    }

    pub(super) fn mark_all_rescan(&mut self) {
        self.request_rebuild();
        self.mark_targets_dirty();
        for key in self.targets.keys().cloned().collect::<Vec<_>>() {
            self.refresh_target_metadata(&key);
        }
        if self.paths_dirty {
            self.sync_paths();
        }
    }

    pub(super) fn mark_targets_dirty(&mut self) {
        let deadline = Instant::now() + WATCHER_DEBOUNCE;
        for target in self.targets.values_mut() {
            self.pending_targets.insert(target.key.clone());
            target.pending.entry(WatchScope::Git).or_insert(deadline);
            target.pending.entry(WatchScope::Tree).or_insert(deadline);
            self.pending_at.get_or_insert(deadline);
        }
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.pending_at.into_iter().chain(self.retry_at).min()
    }

    pub(super) fn flush_due(&mut self, search: &SearchCaches) {
        let Some(deadline) = self.pending_at else {
            return;
        };
        let now = Instant::now();
        if deadline > now {
            return;
        }
        self.pending_at = None;
        let mut emit_events: Vec<Value> = Vec::new();
        for key in std::mem::take(&mut self.pending_targets) {
            let Some(target) = self.targets.get_mut(&key) else {
                continue;
            };
            let due: Vec<WatchScope> = target
                .pending
                .iter()
                .filter(|(_, ts)| **ts <= now)
                .map(|(scope, _)| *scope)
                .collect();
            if let Some(at) = target
                .pending
                .values()
                .copied()
                .filter(|&at| at > now)
                .min()
            {
                self.pending_targets.insert(key);
                self.pending_at = Some(self.pending_at.map_or(at, |previous| previous.min(at)));
            }
            // Both indexes use git ls-files. Staging an ignored file can change
            // search results without touching anything in the working tree.
            if !due.is_empty() {
                search.invalidate_prefix(&target.search_prefix);
            }
            for scope in due {
                target.pending.remove(&scope);
                let event_type = match scope {
                    WatchScope::Git => "git-changed",
                    WatchScope::Tree => "project-tree-changed",
                };
                let mut obj = Map::new();
                obj.insert("type".to_owned(), json!(event_type));
                obj.insert("projectId".to_owned(), json!(target.project_id));
                if let Some(ref wp) = target.worktree_path {
                    obj.insert("worktreePath".to_owned(), json!(wp));
                }
                emit_events.push(Value::Object(obj));
            }
        }
        for ev in emit_events {
            self.events.publish(ev);
        }
    }
}

// Select the guest architecture inside WSL and exec the helper on the same
// pipes. Its existing handshake deadline and cancellation cover staging too.
// The helper gets the original PATH back: it may run the user's Git.
pub(super) const WSL_HELPER_START: &str = r#"
set -eu
umask 077
mode=$1
shift
path=$PATH
PATH=/usr/bin:/bin
case "$(uname -m)" in
    x86_64) src=$1; hash=$2 ;;
    aarch64) src=$3; hash=$4 ;;
    *) exit 1 ;;
esac
[ -n "$hash" ]
case "$HOME" in /*) ;; *) exit 1 ;; esac
base=$HOME/.poracode/wsl-helpers
dir=$base/$hash
dst=$dir/poracode-wslexec
[ ! -L "$base" ] && [ ! -L "$dir" ] && [ ! -L "$dst" ] || exit 1
mkdir -p "$dir"
if [ -e "$dst" ]; then
    [ -f "$dst" ] || exit 1
    if [ -x "$dst" ] && [ -r "$dst" ]; then
        exec 3< "$dst"
        digest=$(sha256sum < /proc/self/fd/3)
        if [ "${digest%% *}" = "$hash" ]; then exec env PATH="$path" /proc/self/fd/3 "$mode"; fi
    fi
fi
tmp=$(mktemp "$dir/.wslexec.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
source_path=$(wslpath -a -u "$src")
cp -- "$source_path" "$tmp"
chmod 700 "$tmp"
exec 3< "$tmp"
digest=$(sha256sum < /proc/self/fd/3)
[ "${digest%% *}" = "$hash" ]
mv -fT -- "$tmp" "$dst"
exec env PATH="$path" /proc/self/fd/3 "$mode"
"#;

/// Starts the distribution's `poracode-wslexec` in `mode`, installing it first.
/// True when a selected program is among the candidates instead of the default.
pub(super) fn wsl_helper_command(distro: &str, mode: &str) -> Result<(Command, bool), String> {
    super::super::wsl::validate_distro_name(distro)?;
    let base = std::env::var_os("PORACODE_WSL_HELPERS_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::current_exe().ok().and_then(|p| {
                packaged_wsl_helpers(&p)
                    .or_else(|| p.parent().map(|d| d.join("resources/wsl-helpers")))
            })
        })
        .ok_or("WSL helpers unavailable")?;
    let mut command =
        super::super::wsl::command_from_wsl_spec(&super::super::wsl::WslCommandSpec {
            program: "wsl.exe".into(),
            args: Vec::new(),
        });
    let start = ["/bin/sh", "-c", WSL_HELPER_START, "poracode-helper", mode];
    command.args(super::super::wsl::exec_args(distro, None, start));
    let mut available = false;
    let mut selected = false;
    for target in ["linux-x64", "linux-arm64"] {
        let choice = crate::helper_backend::selected_wsl_path(distro, "wslexec", target);
        selected |= choice.is_some();
        let binary =
            choice.unwrap_or_else(|| base.join("wslexec").join(target).join("poracode-wslexec"));
        if binary.is_file() {
            let (_, hash) = super::super::wsl::sha256_file_hex(&binary)?;
            command.arg(binary).arg(hash);
            available = true;
        } else {
            command.args(["", ""]);
        }
    }
    if !available {
        return Err("WSL helper unavailable".into());
    }
    Ok((command, selected))
}

pub(super) struct WslProjectWatch {
    pub(super) distro: String,
    pub(super) stopped: Arc<AtomicBool>,
    pub(super) wakeup: Arc<(Mutex<()>, Condvar)>,
    pub(super) child: Arc<Mutex<Option<Child>>>,
    pub(super) worker: Option<JoinHandle<()>>,
}

impl WslProjectWatch {
    pub(super) fn start(
        search: Arc<SearchCaches>,
        events: Arc<EventBus>,
        project_id: String,
        distro: String,
        root: String,
        worktree_path: Option<String>,
    ) -> Self {
        let watch_distro = distro.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let wakeup = Arc::new((Mutex::new(()), Condvar::new()));
        let wait = Arc::clone(&wakeup);
        let child = Arc::new(Mutex::new(None));
        let stop = Arc::clone(&stopped);
        let process = Arc::clone(&child);
        let worker = thread::Builder::new().name("poracode-wsl-watch".into()).spawn(move || {
            let publish = |scope: &str, ready: bool| {
                let mut event = json!({
                    "type": if scope == "git" { "git-changed" } else { "project-tree-changed" },
                    "projectId": project_id,
                });
                if let Some(path) = &worktree_path {
                    event["worktreePath"] = json!(path);
                }
                search.invalidate_prefix(&format!("wsl:{distro}:{root}|"));
                if scope != "git" {
                    event["wslWatch"] = json!(if ready && !root.starts_with("/mnt/") { "native-v1" } else { "unavailable" });
                }
                events.publish(event);
            };
            let mut retry_delay = 1u64;
            while !stop.load(Ordering::Acquire) {
                let mut unproven = false;
                let _ = (|| -> Result<(), String> {
                    let (mut cmd, selected) = wsl_helper_command(&distro, "--watch-v1")?;
                    unproven = selected;
                    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
                    let mut proc = cmd.spawn().map_err(|e| e.to_string())?;
                    let mut stdin = proc.stdin.take().ok_or("missing WSL watch input")?;
                    let stdout = proc.stdout.take().ok_or("missing WSL watch output")?;
                    {
                        let mut guard = process.lock().unwrap_or_else(|p| p.into_inner());
                        if stop.load(Ordering::Acquire) { let _ = proc.kill(); let _ = proc.wait(); return Ok(()); }
                        *guard = Some(proc);
                    }
                    let (hello_tx, hello_rx) = mpsc::sync_channel(1);
                    thread::spawn(move || {
                        let mut reader = BufReader::new(stdout);
                        let mut line = String::new();
                        let result = reader.by_ref().take(4096).read_line(&mut line).map(|_| (reader, line));
                        let _ = hello_tx.send(result);
                    });
                    let (mut reader, hello) = hello_rx.recv_timeout(Duration::from_secs(10))
                        .map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
                    let hello: Value = serde_json::from_str(&hello).map_err(|e| e.to_string())?;
                    if hello.get("mode").and_then(Value::as_str) != Some("watch")
                        || hello.get("protocolVersion").and_then(Value::as_u64) != Some(1)
                    {
                        return Err("Invalid WSL watch helper handshake".into());
                    }
                    unproven = false;
                    // Older staged v1 helpers filter out Git index changes.
                    let git_index_events = hello["gitIndexEvents"] == true;
                    let subscription = json!({"id":"subscribe","op":"/v1/watch/subscribe","body":{
                        "subscriptionId":project_id,"projectRoot":root,
                        "paths":[{"path":root,"scope":"worktree"}]
                    }});
                    writeln!(stdin, "{subscription}").map_err(|e| e.to_string())?;
                    stdin.flush().map_err(|e| e.to_string())?;
                    let mut line = String::new();
                    loop {
                        line.clear();
                        let count = reader.by_ref().take(256 * 1024).read_line(&mut line).map_err(|e| e.to_string())?;
                        if count == 0 { break; }
                        if !line.ends_with('\n') { return Err("Invalid WSL watch frame".into()); }
                        let frame = serde_json::from_str::<Value>(&line).map_err(|e| e.to_string())?;
                        if frame.get("id").and_then(Value::as_str) == Some("subscribe")
                            && frame.get("ok").and_then(Value::as_bool) == Some(false)
                        {
                            return Err("WSL watch subscription failed".into());
                        }
                        if frame.get("type").and_then(Value::as_str) == Some("watch") {
                            retry_delay = 1;
                            publish(frame.get("scope").and_then(Value::as_str).unwrap_or("worktree"), git_index_events);
                        }
                    }
                    Ok(())
                })();
                if let Some(mut proc) = process.lock().unwrap_or_else(|p| p.into_inner()).take() {
                    let _ = proc.kill();
                    let _ = proc.wait();
                }
                if stop.load(Ordering::Acquire) { break; }
                if unproven { crate::helper_backend::abandon_wsl(&distro); }
                publish("git", false);
                publish("worktree", false);
                let guard = wait.0.lock().unwrap_or_else(|p| p.into_inner());
                let _ = wait.1.wait_timeout_while(guard, Duration::from_secs(retry_delay), |_| {
                    !stop.load(Ordering::Acquire)
                });
                retry_delay = (retry_delay * 2).min(30);
            }
        }).ok();
        Self {
            distro: watch_distro,
            stopped,
            wakeup,
            child,
            worker,
        }
    }
}

impl Drop for WslProjectWatch {
    fn drop(&mut self) {
        {
            let _guard = self.wakeup.0.lock().unwrap_or_else(|p| p.into_inner());
            self.stopped.store(true, Ordering::Release);
            self.wakeup.1.notify_all();
        }
        if let Some(mut child) = self.child.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub(super) struct WatcherCoordinator {
    pub(super) search: Arc<SearchCaches>,
    pub(super) wsl_watches: Mutex<HashMap<String, WslProjectWatch>>,
    pub(super) wsl_worktrees: Mutex<HashMap<(String, String), WslProjectWatch>>,
    pub(super) events: Arc<EventBus>,
    pub(super) stopped: AtomicBool,
    pub(super) commands: Mutex<VecDeque<WatcherCommand>>,
    pub(super) sender: Mutex<Option<SyncSender<WatcherInput>>>,
    pub(super) handle: Mutex<Option<JoinHandle<()>>>,
}

impl WatcherCoordinator {
    pub(super) fn new(events: Arc<EventBus>) -> Arc<Self> {
        Arc::new(Self {
            search: Arc::new(SearchCaches::new()),
            wsl_watches: Mutex::new(HashMap::new()),
            wsl_worktrees: Mutex::new(HashMap::new()),
            events,
            stopped: AtomicBool::new(false),
            commands: Mutex::new(VecDeque::new()),
            sender: Mutex::new(None),
            handle: Mutex::new(None),
        })
    }

    pub(super) fn ensure_started(self: &Arc<Self>) -> Option<SyncSender<WatcherInput>> {
        if self.stopped.load(Ordering::Acquire) {
            return None;
        }
        let mut sender_guard = self.sender.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = sender_guard.as_ref() {
            return Some(existing.clone());
        }
        let (tx, rx) = mpsc::sync_channel::<WatcherInput>(WATCHER_EVENT_QUEUE_CAPACITY);
        let event_tx = tx.clone();
        let overflow = Arc::new(AtomicU8::new(0));
        let event_overflow = Arc::clone(&overflow);
        let Ok(watcher) = TreeWatcher::start(move |event| {
            publish_notify_event(&event_tx, &event_overflow, event);
        }) else {
            return None;
        };

        let me = Arc::clone(self);
        let Ok(join) = thread::Builder::new()
            .name("poracode-git-watcher".to_owned())
            .spawn(move || me.run_loop(watcher, rx, overflow))
        else {
            return None;
        };
        *sender_guard = Some(tx.clone());
        *self.handle.lock().unwrap_or_else(|p| p.into_inner()) = Some(join);
        Some(tx)
    }

    pub(super) fn enqueue(&self, cmd: WatcherCommand) {
        self.commands
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push_back(cmd);
        if let Some(tx) = self
            .sender
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            let _ = tx.try_send(WatcherInput::Wake);
        }
    }

    pub(super) fn watch_project(
        self: &Arc<Self>,
        project_id: &str,
        location: ProjectLocation,
    ) -> bool {
        if let ProjectLocation::Wsl {
            distro, linux_path, ..
        } = location
        {
            if !cfg!(windows) {
                return false;
            }
            self.unwatch_project(project_id);
            let watch = WslProjectWatch::start(
                Arc::clone(&self.search),
                Arc::clone(&self.events),
                project_id.to_owned(),
                distro,
                linux_path,
                None,
            );
            self.wsl_watches
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(project_id.to_owned(), watch);
            return true;
        }
        if self.ensure_started().is_some() {
            let (ack_tx, ack_rx) = mpsc::sync_channel(1);
            self.enqueue(WatcherCommand::WatchProject {
                project_id: project_id.to_owned(),
                location,
                ack: ack_tx,
            });
            return ack_rx.recv_timeout(Duration::from_secs(2)).is_ok();
        }
        false
    }

    pub(super) fn watch_worktrees(self: &Arc<Self>, project_id: &str, worktree_paths: Vec<String>) {
        let distro = self
            .wsl_watches
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(project_id)
            .map(|watch| watch.distro.clone());
        if let Some(distro) = distro {
            let mut watches = self.wsl_worktrees.lock().unwrap_or_else(|p| p.into_inner());
            watches.retain(|(id, path), _| id != project_id || worktree_paths.contains(path));
            for path in worktree_paths {
                let key = (project_id.to_owned(), path.clone());
                if let std::collections::hash_map::Entry::Vacant(slot) = watches.entry(key) {
                    let forward = to_forward_slash(&path);
                    let unc_prefix = format!("//wsl.localhost/{distro}/");
                    let legacy_prefix = format!("//wsl$/{distro}/");
                    let linux = forward
                        .strip_prefix(&unc_prefix)
                        .or_else(|| forward.strip_prefix(&legacy_prefix))
                        .map(|p| format!("/{p}"))
                        .unwrap_or(forward);
                    if !linux.starts_with('/') {
                        continue;
                    }
                    slot.insert(WslProjectWatch::start(
                        Arc::clone(&self.search),
                        Arc::clone(&self.events),
                        project_id.to_owned(),
                        distro.clone(),
                        linux,
                        Some(path),
                    ));
                }
            }
            return;
        }
        if worktree_paths.is_empty()
            && self
                .sender
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_none()
        {
            return;
        }
        if self.ensure_started().is_some() {
            let (ack_tx, ack_rx) = mpsc::sync_channel(1);
            self.enqueue(WatcherCommand::WatchWorktrees {
                project_id: project_id.to_owned(),
                worktree_paths,
                ack: ack_tx,
            });
            let _ = ack_rx.recv_timeout(Duration::from_secs(2));
        }
    }

    pub(super) fn unwatch_project(&self, project_id: &str) {
        self.wsl_worktrees
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|(id, _), _| id != project_id);
        self.wsl_watches
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(project_id);
        if self
            .sender
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
        {
            self.enqueue(WatcherCommand::UnwatchProject {
                project_id: project_id.to_owned(),
            });
        }
    }

    pub(super) fn unwatch_worktree(&self, path: &str) {
        self.wsl_worktrees
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|(_, p), _| p != path);
        if self
            .sender
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
        {
            let (ack, done) = mpsc::sync_channel(1);
            self.enqueue(WatcherCommand::UnwatchWorktree {
                path: path.to_owned(),
                ack,
            });
            let _ = done.recv_timeout(Duration::from_secs(2));
        }
    }

    pub(super) fn shutdown(&self) {
        self.wsl_worktrees
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.wsl_watches
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.stopped.store(true, Ordering::Release);
        self.enqueue(WatcherCommand::Shutdown);
        if let Some(join) = self.handle.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = join.join();
        }
        *self.sender.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    pub(super) fn run_loop(
        self: Arc<Self>,
        watcher: TreeWatcher,
        rx: Receiver<WatcherInput>,
        overflow: Arc<AtomicU8>,
    ) {
        let mut actor = WatcherActor::new(Arc::clone(&self.events), watcher);
        loop {
            loop {
                let next_cmd = self
                    .commands
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .pop_front();
                let Some(cmd) = next_cmd else {
                    break;
                };
                if actor.handle_command(cmd) || self.stopped.load(Ordering::Acquire) {
                    return;
                }
            }
            if self.stopped.load(Ordering::Acquire) {
                return;
            }
            if overflow.swap(0, Ordering::Relaxed) != 0 {
                actor.mark_all_rescan();
            }
            actor.retry_due();
            actor.flush_due(&self.search);

            let msg = match actor.next_deadline() {
                Some(deadline) => {
                    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                }
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match msg {
                Ok(WatcherInput::Wake) | Err(RecvTimeoutError::Timeout) => {}
                Ok(WatcherInput::Event(Ok(event))) => actor.handle_event(event),
                Ok(WatcherInput::Event(Err(_))) => actor.mark_all_rescan(),
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }
}

impl GitWorkspaceService {
    pub(super) fn handle_git_watch_project(&self, payload: &Value) -> Result<Value, String> {
        let project_id = required_str(payload, "projectId")?;
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let mut watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        let watch = watches.local.entry(project_id.to_owned()).or_default();
        watch.location = Some(location);
        watch.roots.insert(watch_owner(payload));
        if !watches.apply(&self.watcher, project_id) {
            return Err("Git project watch unavailable".into());
        }
        drop(watches);
        self.watch_repositories(project_id);
        Ok(Value::Null)
    }

    pub(super) fn handle_git_watch_worktrees(&self, payload: &Value) -> Result<Value, String> {
        let project_id = required_str(payload, "projectId")?;
        let worktree_paths: Vec<String> = payload
            .get("worktreePaths")
            .and_then(Value::as_array)
            .ok_or_else(|| "worktreePaths is required".to_owned())?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let mut watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        let watch = watches.local.entry(project_id.to_owned()).or_default();
        watch.paths.insert(watch_owner(payload), worktree_paths);
        watches.apply_paths(&self.watcher, project_id);
        drop(watches);
        self.watch_repositories(project_id);
        Ok(Value::Null)
    }

    pub(super) fn handle_git_unwatch_project(&self, payload: &Value) -> Result<Value, String> {
        let project_id = required_str(payload, "projectId")?;
        let leaving = watch_owner(payload);
        self.watches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain_owners(&self.watcher, |id, owner| {
                id != project_id || owner != leaving
            });
        Ok(Value::Null)
    }

    /// Ends the watches of clients that are gone, such as a revoked session.
    pub(crate) fn retain_watch_owners(&self, alive: impl Fn(&str) -> bool) {
        self.watches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain_owners(&self.watcher, |_, owner| {
                owner == HOST_WATCH_OWNER || alive(owner)
            });
    }
}

/// The host sets this field from the authenticated session. Its own calls
/// leave it out.
fn watch_owner(payload: &Value) -> String {
    let owner = payload["watchOwner"].as_str();
    owner.unwrap_or(HOST_WATCH_OWNER).to_owned()
}

const HOST_WATCH_OWNER: &str = "host";
