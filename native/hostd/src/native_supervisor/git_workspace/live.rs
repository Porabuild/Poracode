//! A single set of filesystem registrations serves desktop and WebSocket clients.
//! The watcher only records dirty checkouts. Git and database reads run off its thread.
use super::*;
use crate::events::GitObserver;
use crate::repositories::Repositories;

type Target = (String, Option<String>);
type Targets = HashMap<Target, ProjectLocation>;

const STATUS_RETRIES: u8 = 3;

#[derive(Default)]
pub(super) struct Watches {
    pub(super) local: HashMap<String, LocalWatch>,
    pub(super) remote: Targets,
    pub(super) registered: HashMap<String, String>,
    /// Folders of the repositories watched next to each project's own.
    repositories: HashMap<String, Vec<String>>,
}

/// More repositories than this are read again only when a client asks. Inside
/// a watched folder one costs no operating system watch on macOS and Windows,
/// but Linux watches every folder and WSL starts a process for each.
const MAX_WATCHED_REPOSITORIES: usize = 96;
const MAX_WATCHED_PER_PROJECT: usize = 32;
const MAX_WATCHED_PER_WSL_PROJECT: usize = 8;

/// What HTTP clients and the host itself watch in one project. Each owner
/// changes only its own share, so one client cannot silence another.
#[derive(Default)]
pub(super) struct LocalWatch {
    pub(super) location: Option<ProjectLocation>,
    pub(super) roots: HashSet<String>,
    pub(super) paths: HashMap<String, Vec<String>>,
}

impl Watches {
    /// Drops the shares of every owner that `keep` refuses.
    pub(super) fn retain_owners(
        &mut self,
        watcher: &Arc<WatcherCoordinator>,
        keep: impl Fn(&str, &str) -> bool,
    ) {
        let ids: Vec<String> = self.local.keys().cloned().collect();
        for id in ids {
            let Some(watch) = self.local.get_mut(&id) else {
                continue;
            };
            let held = watch.roots.len() + watch.paths.len();
            watch.roots.retain(|owner| keep(&id, owner));
            watch.paths.retain(|owner, _| keep(&id, owner));
            if held == watch.roots.len() + watch.paths.len() {
                continue;
            }
            if watch.roots.is_empty() && watch.paths.is_empty() {
                self.local.remove(&id);
            }
            self.apply(watcher, &id);
        }
    }

    pub(super) fn forget_path(&mut self, watcher: &Arc<WatcherCoordinator>, path: &str) {
        let mut changed = Vec::new();
        for (id, watch) in &mut self.local {
            if watch
                .paths
                .values()
                .flatten()
                .any(|watched| watched == path)
            {
                for paths in watch.paths.values_mut() {
                    paths.retain(|watched| watched != path);
                }
                changed.push(id.clone());
            }
        }
        for id in changed {
            self.apply_paths(watcher, &id);
        }
    }

    pub(super) fn apply(&mut self, watcher: &Arc<WatcherCoordinator>, id: &str) -> bool {
        let Some(location) = self
            .local
            .get(id)
            .filter(|watch| !watch.roots.is_empty())
            .and_then(|watch| watch.location.as_ref())
            .or_else(|| self.remote.get(&(id.into(), None)))
        else {
            self.registered.remove(id);
            self.repositories.remove(id);
            watcher.unwatch_project(id);
            return true;
        };
        let identity = location.identity();
        if self.registered.get(id) != Some(&identity) {
            self.registered.remove(id);
            if !watcher.watch_project(id, location.clone()) {
                return false;
            }
            self.registered.insert(id.to_owned(), identity);
        }
        self.apply_paths(watcher, id);
        true
    }

    /// The worktrees someone watches in a project, or `None` if nobody watches
    /// the project itself.
    fn watched_worktrees(&self, id: &str) -> Option<Vec<String>> {
        self.registered.contains_key(id).then(|| {
            let local = self.local.get(id).into_iter();
            let mut paths: Vec<String> = local
                .flat_map(|watch| watch.paths.values().flatten().cloned())
                .collect();
            paths.extend(
                self.remote
                    .keys()
                    .filter(|(project, _)| project == id)
                    .filter_map(|(_, path)| path.clone()),
            );
            paths
        })
    }

    /// Returns whether the set changed.
    fn set_repositories(&mut self, id: &str, mut paths: Vec<String>) -> bool {
        let others: usize = self
            .repositories
            .iter()
            .filter(|(project, _)| *project != id)
            .map(|(_, paths)| paths.len())
            .sum();
        let wsl = self
            .registered
            .get(id)
            .is_some_and(|identity| identity.starts_with("wsl:"));
        let limit = if wsl {
            MAX_WATCHED_PER_WSL_PROJECT
        } else {
            MAX_WATCHED_PER_PROJECT
        };
        paths.truncate(limit.min(MAX_WATCHED_REPOSITORIES.saturating_sub(others)));
        if self.repositories.get(id).map_or(&[][..], Vec::as_slice) == paths {
            return false;
        }
        self.repositories.insert(id.to_owned(), paths);
        true
    }

    pub(super) fn apply_paths(&self, watcher: &Arc<WatcherCoordinator>, id: &str) {
        let mut paths: Vec<String> = self
            .local
            .get(id)
            .into_iter()
            .flat_map(|watch| watch.paths.values().flatten().cloned())
            .collect();
        paths.extend(
            self.remote
                .keys()
                .filter(|(project, _)| project == id)
                .filter_map(|(_, path)| path.clone()),
        );
        paths.extend(self.repositories.get(id).into_iter().flatten().cloned());
        paths.sort();
        paths.dedup();
        watcher.watch_worktrees(id, paths);
    }
}

#[derive(Default)]
struct Pending {
    reconcile: bool,
    stopped: bool,
    targets: HashSet<Target>,
    dirty: HashSet<Target>,
    trees: HashSet<Target>,
    added: HashSet<Target>,
}

pub(super) struct LiveGit {
    pending: Arc<(Mutex<Pending>, Condvar)>,
    worker: Mutex<Option<JoinHandle<()>>>,
    service: Weak<GitWorkspaceService>,
    db: Arc<crate::db::EmbeddedDb>,
}

impl GitObserver for LiveGit {
    fn reconcile(&self, added: HashSet<Target>) {
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if worker.is_none() {
            let Some(service) = self.service.upgrade() else {
                return;
            };
            if service.shutdown.load(Ordering::Acquire)
                || service.watcher.events.git_targets().is_empty()
            {
                return;
            }
            let queue = Arc::clone(&self.pending);
            let db = Arc::clone(&self.db);
            let service = self.service.clone();
            *worker = thread::Builder::new()
                .name("poracode-git-live".into())
                .spawn(move || run(service, db, &queue))
                .ok();
        }
        let (pending, wake) = &*self.pending;
        let mut state = pending.lock().unwrap_or_else(|e| e.into_inner());
        state.added.extend(added);
        state.reconcile = true;
        wake.notify_one();
    }

    fn changed(&self, event: &Value) {
        let Some(id) = event["projectId"].as_str() else {
            return;
        };
        let (pending, wake) = &*self.pending;
        let mut state = pending.lock().unwrap_or_else(|e| e.into_inner());
        if state.targets.is_empty() {
            return;
        }
        let path = event["worktreePath"].as_str();
        if path.is_none() && event["type"] == "git-changed" {
            let Pending { dirty, targets, .. } = &mut *state;
            dirty.extend(targets.iter().filter(|(project, _)| project == id).cloned());
        } else {
            let key = (id.to_owned(), path.map(str::to_owned));
            if state.targets.contains(&key) {
                if event["type"] == "project-tree-changed" {
                    state.trees.insert(key.clone());
                }
                if event["gitChanged"] != false {
                    state.dirty.insert(key);
                }
            }
        }
        if !state.dirty.is_empty() || !state.trees.is_empty() {
            wake.notify_one();
        }
    }
}

impl LiveGit {
    pub(super) fn stop(&self) {
        let (pending, wake) = &*self.pending;
        pending.lock().unwrap_or_else(|e| e.into_inner()).stopped = true;
        wake.notify_one();
        let worker = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(worker) = worker
            && worker.thread().id() != thread::current().id()
        {
            let _ = worker.join();
        }
    }
}

impl Drop for LiveGit {
    fn drop(&mut self) {
        self.stop();
    }
}

impl GitWorkspaceService {
    pub(crate) fn enable_live_git(self: &Arc<Self>, db: Arc<crate::db::EmbeddedDb>) {
        let pending = Arc::new((Mutex::new(Pending::default()), Condvar::new()));
        let live = Arc::new(LiveGit {
            pending,
            worker: Mutex::new(None),
            db,
            service: Arc::downgrade(self),
        });
        let observer: Arc<dyn GitObserver> = live.clone();
        self.watcher.events.watch_git(Arc::downgrade(&observer));
        let _ = self.live.set(live);
    }

    pub(crate) fn use_repositories(&self, repositories: Arc<Repositories>) {
        let _ = self.repositories.set(repositories);
    }

    /// Watches the repositories of a watched project's threads, up to a limit.
    /// Their changes are announced like those of a worktree, with the
    /// repository's folder as `worktreePath`.
    pub(crate) fn watch_repositories(&self, project_id: &str) {
        let watches = || self.watches.lock().unwrap_or_else(|e| e.into_inner());
        let (Some(repositories), Some(worktrees)) = (
            self.repositories.get(),
            watches().watched_worktrees(project_id),
        ) else {
            return;
        };
        // May search the disk, so nothing is locked meanwhile.
        let paths = repositories.folders_to_watch(project_id, &worktrees);
        let mut watches = watches();
        if watches.registered.contains_key(project_id)
            && watches.set_repositories(project_id, paths)
        {
            watches.apply_paths(&self.watcher, project_id);
        }
    }
}

/// Status can fail for a moment while the machine is busy, and no later file
/// event may come to correct the client. A broken repository stops after a few
/// attempts, until its next change.
fn retry_status(failures: &mut HashMap<Target, u8>, key: &Target) -> bool {
    let failed = failures.entry(key.clone()).or_default();
    *failed += 1;
    if *failed <= STATUS_RETRIES {
        return true;
    }
    failures.remove(key);
    false
}

// Never use a peer-supplied location as a filesystem authority.
fn resolve(
    db: &crate::db::EmbeddedDb,
    repositories: Option<&Repositories>,
    requested: &HashSet<Target>,
) -> Targets {
    let mut result = Targets::new();
    if requested.is_empty() {
        return result;
    }
    let Ok(Value::Array(rows)) = db.projects() else {
        return result;
    };
    for row in rows {
        let Some(id) = row["id"].as_str() else {
            continue;
        };
        if row["disabled"] == 1
            || row["disabled"] == true
            || !requested.iter().any(|(project, _)| project == id)
        {
            continue;
        }
        let Ok(root) = serde_json::from_value::<ProjectLocation>(row["location"].clone()) else {
            continue;
        };
        if requested.contains(&(id.into(), None)) {
            result.insert((id.into(), None), root.clone());
        }
        for (project, path) in requested {
            if project != id {
                continue;
            }
            if let Some(path) = path
                && (db
                    .worktree_group_threads(id, path)
                    .is_ok_and(|rows| !rows.is_empty())
                    || repositories
                        .is_some_and(|repositories| repositories.owns_checkout(id, &root, path)))
            {
                // The coordinator needs the root registration for shared refs.
                result
                    .entry((id.into(), None))
                    .or_insert_with(|| root.clone());
                result.insert(
                    (project.clone(), Some(path.clone())),
                    root.with_worktree_path(path),
                );
            }
        }
    }
    result
}

fn run(
    service: Weak<GitWorkspaceService>,
    db: Arc<crate::db::EmbeddedDb>,
    queue: &(Mutex<Pending>, Condvar),
) {
    let (pending, wake) = queue;
    let mut targets = Targets::new();
    let mut registrations = Targets::new();
    let host_id = service
        .upgrade()
        .and_then(|svc| crate::remote_profile::identity(&svc.base_dir, "Poracode").ok())
        .and_then(|v| v["desktopId"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "local".to_owned());
    let mut sent = HashMap::new();
    let mut failures: HashMap<Target, u8> = HashMap::new();
    loop {
        let mut state = pending.lock().unwrap_or_else(|e| e.into_inner());
        while !state.stopped && !state.reconcile && state.dirty.is_empty() && state.trees.is_empty()
        {
            state = wake.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        if state.stopped {
            return;
        }
        let Some(service) = service.upgrade() else {
            return;
        };
        let events = &service.watcher.events;
        if std::mem::take(&mut state.reconcile) {
            let added = std::mem::take(&mut state.added);
            drop(state);
            let requested = events.git_targets();
            let mut next = resolve(&db, service.repositories.get().map(Arc::as_ref), &requested);
            let changed: HashSet<_> = next
                .keys()
                .chain(registrations.keys())
                .filter(|key| {
                    next.get(*key).map(ProjectLocation::identity)
                        != registrations.get(*key).map(ProjectLocation::identity)
                })
                .map(|(id, _)| id.clone())
                .collect();
            if !changed.is_empty() {
                let mut watches = service.watches.lock().unwrap_or_else(|e| e.into_inner());
                watches.remote = next.clone();
                for id in &changed {
                    watches.apply(&service.watcher, id);
                }
                drop(watches);
                for id in &changed {
                    service.watch_repositories(id);
                }
            }
            registrations = next.clone();
            next.retain(|key, _| requested.contains(key));
            let mut state = pending.lock().unwrap_or_else(|e| e.into_inner());
            state.targets = next.keys().cloned().collect();
            state.trees.retain(|key| next.contains_key(key));
            state.dirty.retain(|key| next.contains_key(key));
            // Close the gap between reading the client's baseline and arming the watch.
            state.dirty.extend(
                next.iter()
                    .filter(|(key, loc)| {
                        added.contains(*key)
                            || targets
                                .get(*key)
                                .is_none_or(|old| old.identity() != loc.identity())
                    })
                    .map(|(key, _)| key.clone()),
            );
            sent.retain(|key, _| {
                next.contains_key(key)
                    && !added.contains(key)
                    && next.get(key).map(ProjectLocation::identity)
                        == targets.get(key).map(ProjectLocation::identity)
            });
            targets = next;
            failures.retain(|key, _| targets.contains_key(key));
            continue;
        }
        // Fixed window from the first edit. Continuous writes cannot starve updates.
        let (mut state, _) = wake
            .wait_timeout_while(state, Duration::from_millis(250), |s| {
                !s.stopped && !s.reconcile
            })
            .unwrap_or_else(|e| e.into_inner());
        if state.reconcile || state.stopped {
            continue;
        }
        let dirty = std::mem::take(&mut state.dirty);
        let trees = std::mem::take(&mut state.trees);
        let batch = dirty.union(&trees).cloned();
        drop(state);
        for key in batch {
            let Some(location) = targets.get(&key) else {
                continue;
            };
            if service.shutdown.load(Ordering::Acquire) {
                return;
            }
            let tree = trees.contains(&key);
            let read = events.begin_git_read();
            let status = dirty
                .contains(&key)
                .then(|| service.get_status_internal(location, "full"));
            let mut state = pending.lock().unwrap_or_else(|e| e.into_inner());
            if state.stopped {
                return;
            }
            let status = match status {
                Some(Ok(status)) => {
                    failures.remove(&key);
                    Some(status)
                }
                Some(Err(_)) => {
                    if retry_status(&mut failures, &key) {
                        state.dirty.insert(key.clone());
                    }
                    None
                }
                None => None,
            };
            if state.reconcile {
                if tree {
                    state.trees.insert(key.clone());
                }
                if dirty.contains(&key) {
                    state.dirty.insert(key);
                }
                continue;
            }
            drop(state);
            // File contents can change without affecting Git status. Send just the
            // checkout reference in that case, even for an ignored file.
            let status = status.filter(|value| {
                let Ok(encoded) = serde_json::to_vec(value) else {
                    return false;
                };
                let digest = Sha256::digest(&encoded);
                if sent.get(&key) == Some(&digest) {
                    return false;
                }
                sent.insert(key.clone(), digest);
                true
            });
            if status.is_none() && !tree {
                continue;
            }
            let (id, path) = key;
            let mut reference = json!({"hostId":host_id,"projectId":id});
            if let Some(path) = &path {
                reference["worktreePath"] = json!(path);
            }
            let tree = tree.then(|| reference.clone());
            events.update_git(|model| {
                let at = crate::auth::iso(crate::auth::now_ms());
                let patch = status.and_then(|status| {
                    let status = serde_json::to_value(status).ok()?;
                    model.status_patch(&reference, &status, read, &at)
                });
                match tree {
                    Some(tree) => {
                        let mut patch = patch.unwrap_or_else(|| json!({}));
                        patch["treeChanged"] = tree;
                        Some(patch)
                    }
                    None => patch,
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::BusMessage;

    #[test]
    fn a_failed_status_is_retried_a_few_times_per_change() {
        let mut failures = HashMap::new();
        let key = ("p".to_owned(), None);
        for _change in 0..2 {
            for _ in 0..STATUS_RETRIES {
                assert!(retry_status(&mut failures, &key));
            }
            assert!(!retry_status(&mut failures, &key));
        }
    }

    #[test]
    fn watcher_accepts_only_host_registered_worktrees() -> Result<(), Box<dyn std::error::Error>> {
        let tmp = tempfile::tempdir()?;
        let db = crate::db::EmbeddedDb::open(&tmp.path().join("state.sqlite"))?;
        let events = crate::events::EventBus::new();
        let path = tmp.path().join("linked").to_string_lossy().into_owned();
        let now = "2026-01-01T00:00:00.000Z";
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        db.upsert_project(
            &json!({
                "id": "p", "name": "Project", "createdAt": now,
                "location": {"kind": kind, "path": tmp.path()}
            }),
            0,
            &events,
        )?;
        let requested = HashSet::from([("p".to_string(), Some(path.clone()))]);
        assert!(resolve(&db, None, &requested).is_empty());
        db.upsert_thread(
            &json!({
                "id": "t", "projectId": "p", "title": "Thread",
                "agentKind": "codex", "config": {}, "status": "inactive",
                "attention": "none", "worktreePath": path, "createdAt": now, "updatedAt": now
            }),
            0,
            &events,
        )?;
        let resolved = resolve(&db, None, &requested);
        assert_eq!(resolved.len(), 2);
        assert!(resolved.contains_key(&("p".into(), Some(path))));
        assert!(resolved.contains_key(&("p".into(), None)));
        Ok(())
    }

    struct Folder {
        dir: tempfile::TempDir,
        db: Arc<crate::db::EmbeddedDb>,
        service: GitWorkspaceService,
        paths: Vec<String>,
    }

    /// The repositories of a project whose folder is not one itself.
    fn folder_of_repositories(count: usize) -> Result<Folder, Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let project = dir.path().join("acme-workspace");
        let mut paths = Vec::new();
        for at in 0..count {
            let repository = project.join(format!("service-{at}"));
            crate::repositories::tests::make_repository(&repository);
            paths.push(repository.to_string_lossy().into_owned());
        }
        let db = Arc::new(crate::db::EmbeddedDb::open(
            &dir.path().join("state.sqlite"),
        )?);
        crate::repositories::tests::seed_project(&db, "p", &project);
        let events = Arc::new(crate::events::EventBus::new());
        let service =
            GitWorkspaceService::new(dir.path().join("data"), Arc::clone(&events), |_| Ok(()));
        service.use_repositories(Arc::new(Repositories::new(Arc::clone(&db), events)));
        Ok(Folder {
            dir,
            db,
            service,
            paths,
        })
    }

    fn watched(service: &GitWorkspaceService) -> Vec<String> {
        let watches = service.watches.lock().unwrap_or_else(|e| e.into_inner());
        watches.repositories.get("p").cloned().unwrap_or_default()
    }

    #[test]
    fn a_change_in_a_repository_is_announced_with_its_folder()
    -> Result<(), Box<dyn std::error::Error>> {
        let Folder {
            dir,
            service,
            paths,
            ..
        } = folder_of_repositories(2)?;
        let (_, changes) = service.watcher.events.subscribe_v3(true);
        let project = dir.path().join("acme-workspace");
        let watch = json!({ "projectId": "p", "projectLocation": { "kind": if cfg!(windows) { "windows" } else { "posix" }, "path": project } });
        service.watch_repositories("p");
        assert!(watched(&service).is_empty(), "nobody watches the project");
        service.dispatch("gitWatchProject", &watch)?;
        assert_eq!(watched(&service), paths);
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut at = 0;
        loop {
            assert!(Instant::now() < deadline, "no event for the repository");
            // The system may start to report a moment after the watch begins.
            at += 1;
            fs::write(project.join("service-1").join("file"), at.to_string())?;
            let Ok(BusMessage::Desktop(_, event)) =
                changes.recv_timeout(Duration::from_millis(500))
            else {
                continue;
            };
            if event["type"] == "project-tree-changed" && event["worktreePath"] == paths[1].as_str()
            {
                break;
            }
        }
        service.clean_shutdown();
        Ok(())
    }

    /// The folder of the thread itself is no repository, so only the watches of
    /// its repositories can report a change.
    #[test]
    fn a_change_in_a_thread_folder_is_announced_with_its_repository()
    -> Result<(), Box<dyn std::error::Error>> {
        let Folder {
            dir,
            db,
            service,
            paths,
        } = folder_of_repositories(2)?;
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        let tree = dir.path().join("trees").join("fix");
        let checkout = tree.join("service-1");
        crate::repositories::tests::make_repository(&checkout);
        let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
        let row = serde_json::from_value(json!({
            "worktreePath": text(&tree), "repositoryId": "service-1", "projectId": "p",
            "name": "service-1", "locationKind": kind, "sourcePath": paths[1],
            "checkoutPath": text(&checkout), "branch": "fix", "createdByUs": true,
            "state": "ready",
        }))?;
        db.save_worktree_repositories(&[row])
            .map_err(|error| error.message)?;
        let (_, changes) = service.watcher.events.subscribe_v3(true);
        let project = dir.path().join("acme-workspace");
        service.dispatch(
            "gitWatchProject",
            &json!({ "projectId": "p", "projectLocation": { "kind": kind, "path": project } }),
        )?;
        service.dispatch(
            "gitWatchWorktrees",
            &json!({ "projectId": "p", "worktreePaths": [text(&tree)] }),
        )?;
        assert!(watched(&service).contains(&text(&checkout)));
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut at = 0;
        loop {
            assert!(Instant::now() < deadline, "no event for the repository");
            at += 1;
            fs::write(checkout.join("file"), at.to_string())?;
            let Ok(BusMessage::Desktop(_, event)) =
                changes.recv_timeout(Duration::from_millis(500))
            else {
                continue;
            };
            if event["type"] == "project-tree-changed"
                && event["worktreePath"] == text(&checkout).as_str()
            {
                break;
            }
        }
        service.clean_shutdown();
        Ok(())
    }

    #[test]
    fn watched_repositories_are_limited_and_the_last_used_come_first()
    -> Result<(), Box<dyn std::error::Error>> {
        let Folder {
            dir: _dir,
            db,
            service,
            paths,
        } = folder_of_repositories(40)?;
        let mut watches = Watches::default();
        watches.registered.insert("p".into(), "posix:/p".into());
        watches
            .registered
            .insert("w".into(), "wsl:Ubuntu:/w".into());
        for id in ["p", "p2", "p3", "p4"] {
            watches.set_repositories(id, paths.clone());
        }
        let total: usize = watches.repositories.values().map(Vec::len).sum();
        assert_eq!(watches.repositories["p"].len(), MAX_WATCHED_PER_PROJECT);
        assert_eq!(total, MAX_WATCHED_REPOSITORIES);
        assert!(!watches.repositories.contains_key("p4"));
        watches.repositories.clear();
        watches.set_repositories("w", paths.clone());
        assert_eq!(watches.repositories["w"].len(), MAX_WATCHED_PER_WSL_PROJECT);
        assert!(!watches.set_repositories("w", paths.clone()), "unchanged");

        let Some(repositories) = service.repositories.get() else {
            return Err("no repositories".into());
        };
        db.set_project_repository_selection("p", &["service-39".to_owned()])
            .map_err(|error| error.message)?;
        assert_eq!(repositories.folders_to_watch("p", &[])[0], paths[39]);
        let project = repositories.location("p").map_err(|error| error.message)?;
        assert!(repositories.owns_checkout("p", &project, &paths[39]));
        let outside = format!("{}/../other", paths[0]);
        assert!(!repositories.owns_checkout("p", &project, &outside));
        Ok(())
    }
}
