//! Raw recursive WSL filesystem watch subscriptions over the private NDJSON pipe.
use notify::{Event, EventKind};
use poracode_paths::watch::project_noise;
use poracode_watch::{TreeWatcher, git_event_noise};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, BufRead, Read, Write},
    path::{Component, Path, PathBuf},
    process::ExitCode,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
    },
    thread,
    time::{Duration, Instant},
};

const MAX_LINE_BYTES: usize = 64 * 1024;
const MAX_PATHS_PER_SUBSCRIPTION: usize = 16;
const MAX_IGNORE_ENTRIES: usize = 512;
const EVENT_QUEUE_CAPACITY: usize = 4096;
const PROTOCOL_VERSION: u32 = 1;
const WATCH_DEBOUNCE: Duration = Duration::from_millis(150);
const MAX_SAMPLE_PATHS: usize = 5;

#[derive(Default)]
struct PendingPaths {
    paths: Vec<String>,
    full: bool,
}

impl PendingPaths {
    fn merge(&mut self, paths: Vec<String>, full: bool) {
        self.full |= full;
        for path in paths {
            if !self.paths.contains(&path) {
                if self.paths.len() == MAX_SAMPLE_PATHS {
                    self.full = true;
                    break;
                }
                self.paths.push(path);
            }
        }
        if self.full {
            self.paths.clear();
        }
    }

    fn sample(&self, scope: &str) -> Vec<String> {
        if self.full {
            if scope == "git" {
                vec!["HEAD".into()]
            } else {
                Vec::new()
            }
        } else {
            self.paths.clone()
        }
    }
}

#[derive(Debug)]
struct WatchPath {
    path: PathBuf,
    scope: String,
    common_git_dir: bool,
}

#[derive(Debug)]
struct Subscription {
    paths: Vec<WatchPath>,
    discovery_roots: Vec<PathBuf>,
    discovered_git_paths: HashMap<PathBuf, bool>,
    ignore: HashSet<String>,
}

struct WatchService {
    watcher: TreeWatcher,
    subscriptions: HashMap<String, Subscription>,
    path_refs: HashMap<PathBuf, usize>,
    pending: HashMap<(String, String), PendingPaths>,
    deadline: Option<Instant>,
}

enum Input {
    Command(Value),
    InvalidFrame(String),
    Event(notify::Result<Event>),
    Wake,
    Eof,
}

fn publish_event(sender: &SyncSender<Input>, overflow: &AtomicBool, event: notify::Result<Event>) {
    if event
        .as_ref()
        .is_ok_and(|event| matches!(event.kind, EventKind::Access(_)) && !event.need_rescan())
    {
        return;
    }
    if let Err(TrySendError::Full(_)) = sender.try_send(Input::Event(event)) {
        overflow.store(true, Ordering::Release);
        // The receiver may have drained the queue before the flag was set.
        // If still full, a queued item already guarantees a wake.
        let _ = sender.try_send(Input::Wake);
    }
}

pub fn run() -> ExitCode {
    let (sender, receiver) = mpsc::sync_channel::<Input>(EVENT_QUEUE_CAPACITY);
    let overflow = Arc::new(AtomicBool::new(false));
    let event_sender = sender.clone();
    let event_overflow = Arc::clone(&overflow);
    let watcher = match TreeWatcher::start(move |event| {
        publish_event(&event_sender, &event_overflow, event);
    }) {
        Ok(watcher) => watcher,
        Err(error) => {
            let _ = writeln!(
                io::stderr(),
                "[poracode-wslexec] cannot create WSL watcher: {error}"
            );
            return ExitCode::from(2);
        }
    };

    let input_sender = sender.clone();
    if let Err(error) = thread::Builder::new()
        .name("wslexec-watch-stdin".into())
        .spawn(move || read_input(input_sender))
    {
        let _ = writeln!(
            io::stderr(),
            "[poracode-wslexec] cannot start watch input reader: {error}"
        );
        return ExitCode::from(2);
    }

    if let Err(error) = write_line(&json!({
        "helper": "poracode-wslexec",
        "protocolVersion": PROTOCOL_VERSION,
        "mode": "watch",
        "gitIndexEvents": true
    })) {
        let _ = writeln!(
            io::stderr(),
            "[poracode-wslexec] watch hello failed: {error}"
        );
        return ExitCode::from(1);
    }

    let mut service = WatchService {
        watcher,
        subscriptions: HashMap::new(),
        path_refs: HashMap::new(),
        pending: HashMap::new(),
        deadline: None,
    };
    match service.serve(&receiver, &overflow) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let _ = writeln!(
                io::stderr(),
                "[poracode-wslexec] watch service failed: {error}"
            );
            ExitCode::from(2)
        }
    }
}

fn read_input(sender: SyncSender<Input>) {
    let stdin = io::stdin();
    let mut input = stdin.lock();
    loop {
        match read_bounded_line(&mut input) {
            Ok(Some(line)) => {
                let message = match serde_json::from_slice(&line) {
                    Ok(message) => Input::Command(message),
                    Err(error) => Input::InvalidFrame(format!("invalid JSON: {error}")),
                };
                if sender.send(message).is_err() {
                    return;
                }
            }
            Ok(None) => {
                let _ = sender.send(Input::Eof);
                return;
            }
            Err(error) => {
                if sender.send(Input::InvalidFrame(error.to_string())).is_err() {
                    return;
                }
            }
        }
    }
}

/// Bounded line reader. Oversized lines are drained to LF before the next frame.
fn read_bounded_line<R: BufRead>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::with_capacity(512);
    let mut oversized = false;
    loop {
        let (consumed, has_newline, bytes, at_eof) = {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                (0, false, Vec::new(), true)
            } else {
                let consumed = available
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .map_or(available.len(), |index| index + 1);
                let has_newline = available.get(consumed - 1) == Some(&b'\n');
                let content_len = if has_newline { consumed - 1 } else { consumed };
                let remaining = MAX_LINE_BYTES.saturating_sub(line.len());
                let copy_len = content_len.min(remaining);
                (consumed, has_newline, available[..copy_len].to_vec(), false)
            }
        };
        if at_eof {
            if line.is_empty() && !oversized {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unterminated watch command",
            ));
        }
        let content_len = consumed - usize::from(has_newline);
        if bytes.len() < content_len {
            oversized = true;
        }
        line.extend_from_slice(&bytes);
        reader.consume(consumed);
        if has_newline {
            if oversized {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "watch command exceeds 64 KiB",
                ));
            }
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(line));
        }
    }
}

impl WatchService {
    fn serve(&mut self, receiver: &Receiver<Input>, overflow: &AtomicBool) -> io::Result<()> {
        loop {
            if overflow.swap(false, Ordering::Acquire) {
                self.refresh_everything()?;
            }
            self.flush_due()?;
            let input = match self.deadline {
                Some(deadline) => {
                    receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                }
                None => receiver
                    .recv()
                    .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
            };
            match input {
                Ok(Input::Wake) | Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Ok(Input::Command(command)) => self.handle_command(command)?,
                Ok(Input::InvalidFrame(message)) => {
                    self.respond_error("", "EINVAL", message)?;
                }
                Ok(Input::Event(Ok(event))) => self.handle_event(event)?,
                Ok(Input::Event(Err(error))) => {
                    return Err(io::Error::other(format!("notify backend failed: {error}")));
                }
                Ok(Input::Eof) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.close_all();
                    return Ok(());
                }
            }
        }
    }

    fn handle_command(&mut self, command: Value) -> io::Result<()> {
        let id = command
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let Some(op) = command.get("op").and_then(Value::as_str) else {
            return self.respond_error(&id, "EINVAL", "op is required".into());
        };
        let body = command.get("body").cloned().unwrap_or(Value::Null);
        match op {
            "/v1/watch/subscribe" => match self.subscribe(&body) {
                Ok(()) => {
                    self.respond_ok(&id, json!({ "ok": true }))?;
                    for event in self.initial_refreshes(
                        body.get("subscriptionId")
                            .and_then(Value::as_str)
                            .unwrap_or_default(),
                    ) {
                        write_line(&event)?;
                    }
                    Ok(())
                }
                Err((code, message)) => self.respond_error(&id, code, message),
            },
            "/v1/watch/unsubscribe" => match self.unsubscribe(&body) {
                Ok(noop) => self.respond_ok(&id, json!({ "ok": true, "noop": noop })),
                Err((code, message)) => self.respond_error(&id, code, message),
            },
            _ => self.respond_error(&id, "EINVAL", "unknown watch operation".into()),
        }
    }

    fn subscribe(&mut self, body: &Value) -> Result<(), (&'static str, String)> {
        let subscription_id = body
            .get("subscriptionId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 256)
            .ok_or(("EINVAL", "subscriptionId required".into()))?
            .to_owned();
        if self.subscriptions.contains_key(&subscription_id) {
            return Err(("EEXIST", "subscriptionId already active".into()));
        }

        let project_root = body
            .get("projectRoot")
            .and_then(Value::as_str)
            .ok_or(("EINVAL", "projectRoot must be absolute".into()))?;
        let project_root = normalize_absolute(project_root)
            .ok_or(("EINVAL", "projectRoot must be absolute".into()))?;
        let canonical_root: PathBuf = fs::canonicalize(&project_root)
            .map_err(|error| (io_code(&error), error.to_string()))?;
        if !canonical_root.is_dir() {
            return Err(("ENOTDIR", "projectRoot must be a directory".into()));
        }

        let entries = body
            .get("paths")
            .and_then(Value::as_array)
            .filter(|paths| !paths.is_empty() && paths.len() <= MAX_PATHS_PER_SUBSCRIPTION)
            .ok_or(("EINVAL", "paths[] required".into()))?;
        let ignore = body
            .get("ignore")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|value| !value.is_empty() && value.len() <= 256)
                    .take(MAX_IGNORE_ENTRIES)
                    .map(str::to_owned)
                    .collect::<HashSet<_>>()
            })
            .unwrap_or_default();

        let mut paths = Vec::with_capacity(entries.len() + 4);
        let mut discovery_roots = Vec::new();
        let mut unique = HashSet::new();
        for entry in entries {
            let raw_path = entry
                .get("path")
                .and_then(Value::as_str)
                .ok_or(("EINVAL", "paths[].path required".into()))?;
            let scope = entry
                .get("scope")
                .and_then(Value::as_str)
                .filter(|scope| *scope == "git" || *scope == "worktree")
                .ok_or(("EINVAL", "paths[].scope must be git or worktree".into()))?;
            let normalized = normalize_absolute(raw_path)
                .ok_or(("EINVAL", "watch path must be absolute".into()))?;
            if !normalized.starts_with(&project_root) {
                return Err(("ESCAPE", format!("{raw_path} escapes projectRoot")));
            }
            let canonical: PathBuf = fs::canonicalize(&normalized)
                .map_err(|error| (io_code(&error), error.to_string()))?;
            if !canonical.starts_with(&canonical_root) {
                return Err(("ESCAPE", format!("{raw_path} escapes projectRoot")));
            }
            if !canonical.is_dir() {
                return Err((
                    "ENOTDIR",
                    format!("watch target is not a directory: {raw_path}"),
                ));
            }
            let identity = (canonical.clone(), scope.to_owned());
            if unique.insert(identity) {
                if scope == "worktree" {
                    discovery_roots.push(canonical.clone());
                }
                paths.push(WatchPath {
                    path: canonical,
                    scope: scope.to_owned(),
                    common_git_dir: false,
                });
            }
        }

        // A linked worktree stores `.git` as a text pointer. The project-side
        // scope catches edits to that pointer, but Git changes happen under
        // its external per-worktree and common metadata directories.
        let discovered_git_paths = discover_git_paths(&discovery_roots);
        for (path, common_git_dir) in &discovered_git_paths {
            if unique.insert((path.clone(), "git".to_owned())) {
                paths.push(WatchPath {
                    path: path.clone(),
                    scope: "git".to_owned(),
                    common_git_dir: *common_git_dir,
                });
            }
        }

        let mut added: Vec<PathBuf> = Vec::new();
        for watch in &paths {
            if let Err(error) = self.add_path(&watch.path) {
                for path in added {
                    self.remove_path(&path);
                }
                return Err((notify_code(&error), error.to_string()));
            }
            added.push(watch.path.clone());
        }
        self.subscriptions.insert(
            subscription_id,
            Subscription {
                paths,
                discovery_roots,
                discovered_git_paths,
                ignore,
            },
        );
        Ok(())
    }

    fn unsubscribe(&mut self, body: &Value) -> Result<bool, (&'static str, String)> {
        let id = body
            .get("subscriptionId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 256)
            .ok_or(("EINVAL", "subscriptionId required".into()))?;
        self.pending
            .retain(|(subscription_id, _), _| subscription_id != id);
        if self.pending.is_empty() {
            self.deadline = None;
        }
        let Some(subscription) = self.subscriptions.remove(id) else {
            return Ok(true);
        };
        for watch in subscription.paths {
            self.remove_path(&watch.path);
        }
        Ok(false)
    }

    fn initial_refreshes(&self, subscription_id: &str) -> Vec<Value> {
        let Some(subscription) = self.subscriptions.get(subscription_id) else {
            return Vec::new();
        };
        initial_refreshes_for(subscription_id, &subscription.paths)
    }

    fn add_path(&mut self, path: &Path) -> notify::Result<()> {
        if let Some(count) = self.path_refs.get_mut(path) {
            *count += 1;
            return Ok(());
        }
        self.path_refs.insert(path.to_path_buf(), 1);
        let result = self
            .set_watch_roots()
            .and_then(|()| self.watcher.watch(path));
        if result.is_err() {
            self.remove_path(path);
        }
        result
    }

    fn set_watch_roots(&mut self) -> notify::Result<()> {
        self.watcher
            .set_roots(self.path_refs.keys().map(PathBuf::as_path))
    }

    /// A lost event can hide a new folder, so register every root again.
    fn rewatch(&mut self) -> io::Result<()> {
        for path in self.path_refs.keys() {
            let _ = self.watcher.unwatch(path);
        }
        for path in self.path_refs.keys() {
            self.watcher
                .watch(path)
                .map_err(|error| io::Error::other(error.to_string()))?;
        }
        Ok(())
    }

    fn remove_path(&mut self, path: &Path) {
        let Some(count) = self.path_refs.get_mut(path) else {
            return;
        };
        *count -= 1;
        if *count == 0 {
            self.path_refs.remove(path);
            let _ = self.set_watch_roots();
            let _ = self.watcher.unwatch(path);
        }
    }

    fn handle_event(&mut self, event: Event) -> io::Result<()> {
        if matches!(
            event.kind,
            EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))
        ) && event
            .paths
            .iter()
            .any(|path| self.path_refs.contains_key(path))
        {
            return Err(io::Error::other("watched root removed or renamed"));
        }
        if event.need_rescan() {
            return self.refresh_everything();
        }
        self.watcher
            .follow(&event)
            .map_err(|error| io::Error::other(format!("notify backend failed: {error}")))?;
        let mut outputs = Vec::new();
        let mut refresh_subscriptions = Vec::new();
        for (subscription_id, subscription) in &self.subscriptions {
            if event.paths.iter().any(|path| {
                subscription
                    .discovery_roots
                    .iter()
                    .any(|root| path == &root.join(".git"))
                    || subscription
                        .discovered_git_paths
                        .keys()
                        .any(|git| path == &git.join("commondir"))
            }) {
                refresh_subscriptions.push(subscription_id.clone());
            }
            for watch in &subscription.paths {
                let mut relative_paths = Vec::new();
                let mut seen = HashSet::new();
                for path in &event.paths {
                    let Ok(relative) = path.strip_prefix(&watch.path) else {
                        continue;
                    };
                    let value = relative.to_string_lossy().replace('\\', "/");
                    if value.is_empty()
                        || (watch.scope == "worktree"
                            && is_ignored_worktree(&value, &subscription.ignore))
                        || (watch.scope == "git" && git_event_noise(&event, &value))
                        || (watch.common_git_dir
                            && (value == "worktrees" || value.starts_with("worktrees/")))
                    {
                        continue;
                    }
                    if seen.insert(value.clone()) {
                        relative_paths.push(value);
                        if relative_paths.len() > MAX_SAMPLE_PATHS {
                            break;
                        }
                    }
                }
                if relative_paths.is_empty() && !event.paths.is_empty() {
                    continue;
                }
                let full = relative_paths.len() > MAX_SAMPLE_PATHS || relative_paths.is_empty();
                outputs.push((
                    subscription_id.clone(),
                    watch.scope.clone(),
                    relative_paths,
                    full,
                ));
            }
        }
        for (subscription_id, scope, paths, full) in outputs {
            self.queue_refresh(subscription_id, scope, paths, full);
        }
        for subscription_id in refresh_subscriptions {
            self.refresh_discovered_git_paths(&subscription_id)?;
        }
        Ok(())
    }

    fn refresh_discovered_git_paths(&mut self, subscription_id: &str) -> io::Result<()> {
        let Some(subscription) = self.subscriptions.get(subscription_id) else {
            return Ok(());
        };
        let discovery_roots = subscription.discovery_roots.clone();
        let old = subscription.discovered_git_paths.clone();
        let desired = discover_git_paths(&discovery_roots);
        if desired == old {
            return Ok(());
        }

        let mut added = Vec::<PathBuf>::new();
        for path in desired.keys().filter(|path| !old.contains_key(*path)) {
            if let Err(error) = self.add_path(path) {
                for path in added {
                    self.remove_path(&path);
                }
                return Err(io::Error::other(error.to_string()));
            }
            added.push(path.clone());
        }
        for path in old.keys().filter(|path| !desired.contains_key(*path)) {
            self.remove_path(path);
        }

        let Some(subscription) = self.subscriptions.get_mut(subscription_id) else {
            return Ok(());
        };
        subscription
            .paths
            .retain(|watch| !old.contains_key(&watch.path) || watch.scope != "git");
        for (path, common_git_dir) in &desired {
            if !subscription.paths.iter().any(|watch| {
                watch.path == *path
                    && watch.scope == "git"
                    && watch.common_git_dir == *common_git_dir
            }) {
                subscription.paths.push(WatchPath {
                    path: path.clone(),
                    scope: "git".to_owned(),
                    common_git_dir: *common_git_dir,
                });
            }
        }
        subscription.discovered_git_paths = desired;
        Ok(())
    }

    fn queue_refresh(
        &mut self,
        subscription_id: String,
        scope: String,
        paths: Vec<String>,
        full: bool,
    ) {
        self.deadline
            .get_or_insert_with(|| Instant::now() + WATCH_DEBOUNCE);
        self.pending
            .entry((subscription_id, scope))
            .or_default()
            .merge(paths, full);
    }

    fn flush_due(&mut self) -> io::Result<()> {
        if self
            .deadline
            .is_none_or(|deadline| Instant::now() < deadline)
        {
            return Ok(());
        }
        self.deadline = None;
        for ((subscription_id, scope), pending) in self.pending.drain() {
            write_line(&json!({
                "type": "watch", "subscriptionId": subscription_id,
                "scope": scope, "paths": pending.sample(&scope),
            }))?;
        }
        Ok(())
    }

    /// Recover from lost events.
    fn refresh_everything(&mut self) -> io::Result<()> {
        let ids = self.subscriptions.keys().cloned().collect::<Vec<_>>();
        // Drop Git directories that are gone before registering the rest.
        for id in &ids {
            self.refresh_discovered_git_paths(id)?;
        }
        self.rewatch()?;
        for id in ids {
            let scopes = self.subscriptions[&id]
                .paths
                .iter()
                .map(|watch| watch.scope.clone())
                .collect::<HashSet<_>>();
            for scope in scopes {
                self.queue_refresh(id.clone(), scope, Vec::new(), true);
            }
        }
        Ok(())
    }

    fn close_all(&mut self) {
        self.subscriptions.clear();
        self.pending.clear();
        self.deadline = None;
        let paths = self
            .path_refs
            .drain()
            .map(|(path, _)| path)
            .collect::<Vec<_>>();
        for path in paths {
            let _ = self.watcher.unwatch(&path);
        }
    }

    fn respond_ok(&self, id: &str, data: Value) -> io::Result<()> {
        write_line(&json!({ "id": id, "ok": true, "data": data }))
    }

    fn respond_error(&self, id: &str, code: &str, message: String) -> io::Result<()> {
        write_line(&json!({ "id": id, "ok": false, "code": code, "message": message }))
    }
}

fn normalize_absolute(value: &str) -> Option<PathBuf> {
    let raw = Path::new(value);
    if !raw.is_absolute() || value.contains('\0') {
        return None;
    }
    let mut normalized = PathBuf::from("/");
    for component in raw.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::ParentDir => {
                if !normalized.pop() {
                    return None;
                }
            }
            Component::Prefix(_) => return None,
        }
    }
    Some(normalized)
}

fn is_ignored(relative: &str, ignore: &HashSet<String>) -> bool {
    if ignore.is_empty() {
        return false;
    }
    let first = relative.split('/').next().unwrap_or_default();
    ignore.contains(first)
}

fn is_ignored_worktree(relative: &str, ignore: &HashSet<String>) -> bool {
    // Preserve root Git events while metadata discovery is catching up.
    let git = relative == ".git" || relative.starts_with(".git/");
    project_noise(relative) || (!git && is_ignored(relative, ignore))
}

fn discover_git_paths(roots: &[PathBuf]) -> HashMap<PathBuf, bool> {
    let mut paths = HashMap::new();
    for root in roots {
        let dot_git = root.join(".git");
        let Ok(dot_git_metadata) = fs::symlink_metadata(&dot_git) else {
            continue;
        };
        if dot_git_metadata.file_type().is_dir() {
            if let Ok(canonical) = fs::canonicalize(&dot_git)
                && canonical.is_dir()
                && canonical.starts_with(root)
            {
                paths.insert(canonical, false);
            }
            continue;
        }

        // `.git` is intentionally accepted only as a small regular pointer
        // file. Do not follow symlinks or block on special files here.
        if !dot_git_metadata.file_type().is_file() || dot_git_metadata.len() > 4096 {
            continue;
        }
        let Some(contents) = read_small_regular_file(&dot_git, 4096) else {
            continue;
        };
        let Some(target) = contents.trim().strip_prefix("gitdir:") else {
            continue;
        };
        let Ok(git_dir) = fs::canonicalize(root.join(target.trim())) else {
            continue;
        };
        if !git_dir.is_dir() {
            continue;
        }
        let common_file = git_dir.join("commondir");
        let Some(common_target) = read_small_regular_file(&common_file, 4096) else {
            continue;
        };
        let Ok(common_dir) = fs::canonicalize(git_dir.join(common_target.trim())) else {
            continue;
        };
        if !common_dir.is_dir() {
            continue;
        }

        // An external directory is eligible only when Git's own metadata
        // proves this is a linked worktree: canonical common-dir/worktrees/id
        // layout plus a backlink to this root's regular `.git` pointer.
        let worktrees = common_dir.join("worktrees");
        let Ok(worktrees_metadata) = fs::symlink_metadata(&worktrees) else {
            continue;
        };
        if !worktrees_metadata.file_type().is_dir()
            || fs::canonicalize(&worktrees).ok().as_deref() != Some(worktrees.as_path())
            || git_dir.parent() != Some(worktrees.as_path())
            || git_dir.file_name().is_none_or(|name| name.is_empty())
        {
            continue;
        }
        let Some(backlink) = read_small_regular_file(&git_dir.join("gitdir"), 4096) else {
            continue;
        };
        let Some(backlink_path) = normalize_absolute(&root.join(backlink.trim()).to_string_lossy())
        else {
            continue;
        };
        if backlink_path != dot_git {
            continue;
        }

        paths.insert(git_dir, false);
        paths.insert(common_dir, true);
    }
    paths
}

#[cfg(target_os = "linux")]
fn read_small_regular_file(path: &Path, max_bytes: usize) -> Option<String> {
    use std::os::unix::fs::OpenOptionsExt;

    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > max_bytes as u64 {
        return None;
    }
    let mut bytes = Vec::with_capacity(max_bytes.min(4096));
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > max_bytes {
        return None;
    }
    String::from_utf8(bytes).ok()
}

#[cfg(not(target_os = "linux"))]
fn read_small_regular_file(_path: &Path, _max_bytes: usize) -> Option<String> {
    None
}

fn initial_refreshes_for(subscription_id: &str, paths: &[WatchPath]) -> Vec<Value> {
    paths
        .iter()
        .map(|watch| {
            json!({
                "type": "watch",
                "subscriptionId": subscription_id,
                "scope": watch.scope,
                // Empty worktree refreshes and HEAD Git refreshes are the
                // consumer's existing full-refresh signals.
                "paths": if watch.scope == "git" { vec!["HEAD"] } else { Vec::<&str>::new() },
            })
        })
        .collect()
}

fn io_code(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData => "EINVAL",
        _ => "EIO",
    }
}

fn notify_code(error: &notify::Error) -> &'static str {
    match &error.kind {
        notify::ErrorKind::Io(error) => io_code(error),
        notify::ErrorKind::PathNotFound => "ENOENT",
        notify::ErrorKind::InvalidConfig(_) => "EINVAL",
        _ => "EIO",
    }
}

fn write_line(value: &Value) -> io::Result<()> {
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, value)?;
    output.write_all(b"\n")?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root(label: &str) -> io::Result<PathBuf> {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let root = std::env::temp_dir().join(format!(
            "poracode-wslexec-watch-{label}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root)?;
        Ok(root)
    }

    fn test_service() -> io::Result<WatchService> {
        let watcher =
            TreeWatcher::start(|_| {}).map_err(|error| io::Error::other(error.to_string()))?;
        Ok(WatchService {
            watcher,
            subscriptions: HashMap::new(),
            path_refs: HashMap::new(),
            pending: HashMap::new(),
            deadline: None,
        })
    }

    #[test]
    fn pending_samples_are_bounded_and_deadline_does_not_extend() -> io::Result<()> {
        let mut service = test_service()?;
        service.queue_refresh("sub".into(), "worktree".into(), vec!["a".into()], false);
        let deadline = service.deadline;
        service.queue_refresh(
            "sub".into(),
            "worktree".into(),
            vec!["a".into(), "b".into()],
            false,
        );
        assert_eq!(service.deadline, deadline);
        let key = ("sub".to_owned(), "worktree".to_owned());
        assert_eq!(service.pending[&key].sample("worktree"), vec!["a", "b"]);
        service.queue_refresh(
            "sub".into(),
            "worktree".into(),
            (0..5).map(|i| format!("path-{i}")).collect(),
            false,
        );
        assert!(service.pending[&key].full);
        assert!(service.pending[&key].sample("worktree").is_empty());
        assert_eq!(service.pending[&key].sample("git"), vec!["HEAD"]);
        assert_eq!(service.deadline, deadline);
        Ok(())
    }

    #[test]
    fn unsubscribe_discards_pending_refreshes() -> io::Result<()> {
        let mut service = test_service()?;
        service.queue_refresh("sub".into(), "git".into(), vec!["index".into()], false);
        assert!(
            service
                .unsubscribe(&json!({"subscriptionId":"sub"}))
                .map_err(|(_, e)| io::Error::other(e))?
        );
        assert!(service.pending.is_empty());
        assert!(service.deadline.is_none());
        Ok(())
    }

    #[test]
    fn root_removal_or_rename_loses_watch() -> io::Result<()> {
        let mut service = test_service()?;
        let root = PathBuf::from("/test-root");
        service.path_refs.insert(root.clone(), 1);
        let event = Event::new(EventKind::Remove(notify::event::RemoveKind::Folder)).add_path(root);
        assert!(service.handle_event(event).is_err());
        Ok(())
    }

    #[test]
    fn access_noise_does_not_consume_capacity_and_overflow_requests_a_rescan() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let overflow = AtomicBool::new(false);
        let access = Event::new(EventKind::Access(notify::event::AccessKind::Any));
        publish_event(&sender, &overflow, Ok(access));
        assert!(receiver.try_recv().is_err());
        publish_event(&sender, &overflow, Ok(Event::new(EventKind::Other)));
        assert!(!overflow.load(Ordering::Acquire));
        publish_event(&sender, &overflow, Ok(Event::new(EventKind::Other)));
        assert!(overflow.swap(false, Ordering::Acquire));
        assert!(matches!(receiver.try_recv(), Ok(Input::Event(_))));
    }

    #[test]
    fn lost_events_do_not_end_the_watch_when_a_git_directory_is_gone() -> io::Result<()> {
        let base = temp_root("lost-events")?;
        let root = base.join("worktree");
        let git_dir = base.join("metadata/worktrees/topic");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&git_dir)?;
        let mut service = test_service()?;
        for path in [&root, &git_dir] {
            service
                .add_path(path)
                .map_err(|error| io::Error::other(error.to_string()))?;
        }
        let watch = |path: &Path, scope: &str| WatchPath {
            path: path.to_path_buf(),
            scope: scope.to_owned(),
            common_git_dir: false,
        };
        service.subscriptions.insert(
            "sub".into(),
            Subscription {
                paths: vec![watch(&root, "worktree"), watch(&git_dir, "git")],
                discovery_roots: vec![root.clone()],
                discovered_git_paths: HashMap::from([(git_dir.clone(), false)]),
                ignore: HashSet::new(),
            },
        );
        fs::remove_dir_all(&git_dir)?;

        let rescan = Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan);
        service.handle_event(rescan)?;

        assert_eq!(service.path_refs, HashMap::from([(root, 1)]));
        assert!(service.pending[&("sub".to_owned(), "worktree".to_owned())].full);
        service.close_all();
        fs::remove_dir_all(base)?;
        Ok(())
    }

    #[test]
    fn normalizes_absolute_posix_paths_and_rejects_relative_paths() {
        assert_eq!(
            normalize_absolute("/home/demo/project/src/../src"),
            Some(PathBuf::from("/home/demo/project/src")),
        );
        assert_eq!(normalize_absolute("relative/path"), None);
    }

    #[test]
    fn ignores_only_matching_top_level_components() {
        let ignored = HashSet::from(["node_modules".to_owned(), "dist".to_owned()]);
        assert!(is_ignored("node_modules/pkg/index.js", &ignored));
        assert!(is_ignored("dist/bundle.js", &ignored));
        assert!(!is_ignored("src/node_modules/pkg/index.js", &ignored));
        assert!(!is_ignored("distribution/file.js", &ignored));
    }

    #[test]
    fn filters_nested_build_noise_before_event_path_caps() {
        let ignored = HashSet::from(["generated".to_owned()]);
        assert!(is_ignored_worktree(
            "src/node_modules/pkg/index.js",
            &ignored
        ));
        assert!(is_ignored_worktree(
            "target/x86_64-unknown-linux-musl/debug/app",
            &ignored
        ));
        assert!(!is_ignored_worktree("target/x86_64/debug/app", &ignored));
        assert!(is_ignored_worktree(".git/index.lock", &ignored));
        assert!(!is_ignored_worktree(".git/index", &ignored));
        assert!(!is_ignored_worktree(".git/HEAD", &ignored));
        assert!(is_ignored_worktree("generated/output.rs", &ignored));
        assert!(!is_ignored_worktree("src/target/config.toml", &ignored));
        // Keep the `.git` pointer event: the TS consumer uses it to recover
        // Git scope when metadata is first created after subscription.
        assert!(!is_ignored_worktree(".git", &ignored));
    }

    #[test]
    fn initial_refreshes_cover_worktree_and_git_scopes() {
        let paths = vec![
            WatchPath {
                path: PathBuf::from("/repo"),
                scope: "worktree".to_owned(),
                common_git_dir: false,
            },
            WatchPath {
                path: PathBuf::from("/repo/.git"),
                scope: "git".to_owned(),
                common_git_dir: false,
            },
        ];
        assert_eq!(
            initial_refreshes_for("sub-1", &paths),
            vec![
                json!({"type":"watch","subscriptionId":"sub-1","scope":"worktree","paths":[]}),
                json!({"type":"watch","subscriptionId":"sub-1","scope":"git","paths":["HEAD"]}),
            ],
        );
    }

    #[test]
    fn discovers_linked_worktree_and_common_git_directories() -> io::Result<()> {
        let base = temp_root("linked-git")?;
        let root = base.join("repo/worktree");
        let git_dir = base.join("repo/metadata/worktrees/topic");
        let common_dir = base.join("repo/metadata");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&git_dir)?;
        fs::write(root.join(".git"), "gitdir: ../metadata/worktrees/topic\n")?;
        fs::write(git_dir.join("commondir"), "../..\n")?;
        fs::write(
            git_dir.join("gitdir"),
            root.join(".git").to_string_lossy().as_bytes(),
        )?;

        let canonical_root = fs::canonicalize(&root)?;
        let found = discover_git_paths(&[canonical_root]);
        assert_eq!(found.get(&fs::canonicalize(&git_dir)?), Some(&false));
        assert_eq!(found.get(&fs::canonicalize(&common_dir)?), Some(&true));
        fs::remove_dir_all(base)?;
        Ok(())
    }

    #[test]
    fn rejects_arbitrary_external_gitdir_without_linked_worktree_backlink() -> io::Result<()> {
        let base = temp_root("unlinked-git")?;
        let root = base.join("repo/worktree");
        let external = base.join("external/metadata");
        let git_dir = external.join("worktrees/topic");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&git_dir)?;
        fs::write(
            root.join(".git"),
            "gitdir: ../../external/metadata/worktrees/topic\n",
        )?;
        fs::write(git_dir.join("commondir"), "../..\n")?;
        // The directory shape and commondir pointer alone must not authorize
        // recursive watches outside the requested project.
        assert!(discover_git_paths(&[fs::canonicalize(&root)?]).is_empty());
        fs::remove_dir_all(base)?;
        Ok(())
    }

    #[test]
    fn rejects_linked_layout_with_a_backlink_to_another_worktree() -> io::Result<()> {
        let base = temp_root("wrong-backlink")?;
        let root = base.join("repo/worktree");
        let git_dir = base.join("repo/metadata/worktrees/topic");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&git_dir)?;
        fs::write(root.join(".git"), "gitdir: ../metadata/worktrees/topic\n")?;
        fs::write(git_dir.join("commondir"), "../..\n")?;
        fs::write(git_dir.join("gitdir"), "/another/project/.git")?;

        assert!(discover_git_paths(&[fs::canonicalize(&root)?]).is_empty());
        fs::remove_dir_all(base)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_out_of_root_git_directory_symlinks() -> io::Result<()> {
        use std::os::unix::fs::symlink;

        let base = temp_root("git-symlink")?;
        let root = base.join("repo");
        let outside = base.join("outside-git");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&outside)?;
        symlink(&outside, root.join(".git"))?;

        assert!(discover_git_paths(&[fs::canonicalize(&root)?]).is_empty());
        fs::remove_dir_all(base)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_dot_git_and_commondir_pointer_files() -> io::Result<()> {
        use std::os::unix::fs::symlink;

        let base = temp_root("git-pointer-symlink")?;
        let root = base.join("repo/worktree");
        let git_dir = base.join("repo/metadata/worktrees/topic");
        fs::create_dir_all(&root)?;
        fs::create_dir_all(&git_dir)?;
        let pointer = base.join("pointer-target");
        fs::write(&pointer, "gitdir: ../metadata/worktrees/topic\n")?;
        symlink(&pointer, root.join(".git"))?;
        assert!(discover_git_paths(&[fs::canonicalize(&root)?]).is_empty());

        fs::remove_file(root.join(".git"))?;
        fs::write(root.join(".git"), "gitdir: ../metadata/worktrees/topic\n")?;
        let common_target = base.join("common-target");
        fs::write(&common_target, "../..\n")?;
        symlink(&common_target, git_dir.join("commondir"))?;
        fs::write(
            git_dir.join("gitdir"),
            root.join(".git").to_string_lossy().as_bytes(),
        )?;
        assert!(discover_git_paths(&[fs::canonicalize(&root)?]).is_empty());
        fs::remove_dir_all(base)?;
        Ok(())
    }
}
