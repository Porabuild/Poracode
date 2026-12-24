//! Follows the files an agent keeps beside a session, for work it never
//! reports over the protocol.
//!
//! The thread exists only while there is something to follow. What it reads
//! waits in an [`Outbox`] that the session's worker empties. Reads are bounded
//! and stay inside a folder the provider names.

use std::collections::{BTreeMap, VecDeque};
use std::fs::File;
use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use poracode_supervisor::acp_client::Extension;
use serde_json::Value;

use super::acp_profiles::ExtensionReader;
use super::lock_unpoisoned;
use crate::native_supervisor::wsl_launch::WslTarget;

/// Updates waiting for the worker before the thread stops reading for a while.
const MAX_WAITING: usize = 1024;
/// The longest the thread sleeps while nothing changes.
const SLOWEST: Duration = Duration::from_secs(1);

/// How to wake the worker once something is waiting.
pub(super) type Wake = Box<dyn Fn() + Send + Sync>;

/// What has been read and not yet shown.
#[derive(Default)]
pub(super) struct Outbox {
    waiting: Mutex<VecDeque<Value>>,
    wake: OnceLock<Wake>,
}

impl Outbox {
    fn push(&self, updates: Vec<Value>) {
        if updates.is_empty() {
            return;
        }
        lock_unpoisoned(&self.waiting).extend(updates);
        if let Some(wake) = self.wake.get() {
            wake();
        }
    }

    fn take(&self) -> Vec<Value> {
        lock_unpoisoned(&self.waiting).drain(..).collect()
    }

    fn len(&self) -> usize {
        lock_unpoisoned(&self.waiting).len()
    }
}

impl ExtensionReader for Arc<Outbox> {
    fn notification(&mut self, _method: &str, _params: &Value) -> Extension {
        Extension::default()
    }

    fn response(&mut self, _method: &str, _outcome: Result<Value, String>) -> Extension {
        Extension::default()
    }

    fn ready(&mut self) -> Vec<Value> {
        self.take()
    }

    fn wake_with(&mut self, wake: Wake) {
        let _ = self.wake.set(wake);
    }
}

/// What one provider follows.
pub(super) trait Watch: Send + 'static {
    /// Reads what changed and returns the `session/update` parameters to show.
    fn poll(&mut self, now: Instant) -> Vec<Value>;
    /// Nothing is left to follow, so the thread can end.
    fn idle(&self) -> bool;
}

struct State<W> {
    watch: W,
    running: bool,
}

struct Shared<W> {
    state: Mutex<State<W>>,
    outbox: Arc<Outbox>,
    stopped: Mutex<bool>,
    stop: Condvar,
    every: Duration,
}

/// Runs a [`Watch`] on a thread of its own while it has work. Dropping it stops
/// and joins the thread.
pub(super) struct Follower<W: Watch> {
    shared: Arc<Shared<W>>,
    thread: Option<JoinHandle<()>>,
}

impl<W: Watch> Follower<W> {
    pub(super) fn new(watch: W, outbox: Arc<Outbox>, every: Duration) -> Self {
        Self {
            shared: Arc::new(Shared {
                state: Mutex::new(State {
                    watch,
                    running: false,
                }),
                outbox,
                stopped: Mutex::new(false),
                stop: Condvar::new(),
                every,
            }),
            thread: None,
        }
    }

    /// Changes what is followed, starting the thread when that leaves work.
    pub(super) fn change<T>(&mut self, change: impl FnOnce(&mut W) -> T) -> T {
        let mut state = lock_unpoisoned(&self.shared.state);
        let made = change(&mut state.watch);
        if state.running || state.watch.idle() {
            return made;
        }
        // A thread that found nothing to do has returned or is about to.
        if let Some(done) = self.thread.take() {
            drop(state);
            let _ = done.join();
            state = lock_unpoisoned(&self.shared.state);
        }
        let shared = Arc::clone(&self.shared);
        self.thread = thread::Builder::new()
            .name("provider-session-files".to_owned())
            .spawn(move || run(&shared))
            .ok();
        state.running = self.thread.is_some();
        made
    }

    /// Everything read so far followed by what `read` finds now, in the order
    /// it happened.
    pub(super) fn flush(&mut self, read: impl FnOnce(&mut W) -> Vec<Value>) -> Vec<Value> {
        let mut state = lock_unpoisoned(&self.shared.state);
        let mut updates = self.shared.outbox.take();
        updates.extend(read(&mut state.watch));
        updates
    }

    #[cfg(test)]
    pub(super) fn is_following(&self) -> bool {
        lock_unpoisoned(&self.shared.state).running
    }
}

impl<W: Watch> Drop for Follower<W> {
    fn drop(&mut self) {
        *lock_unpoisoned(&self.shared.stopped) = true;
        self.shared.stop.notify_all();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run<W: Watch>(shared: &Shared<W>) {
    let mut wait = shared.every;
    loop {
        let stopped = lock_unpoisoned(&shared.stopped);
        let (stopped, _) = shared
            .stop
            .wait_timeout_while(stopped, wait, |stopped| !*stopped)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *stopped {
            return;
        }
        drop(stopped);
        let mut state = lock_unpoisoned(&shared.state);
        if state.watch.idle() {
            state.running = false;
            return;
        }
        if shared.outbox.len() >= MAX_WAITING {
            continue;
        }
        let updates = state.watch.poll(Instant::now());
        wait = if updates.is_empty() {
            (wait * 2).min(SLOWEST.max(shared.every))
        } else {
            shared.every
        };
        // Still under the lock, so a flush cannot overtake what was just read.
        shared.outbox.push(updates);
        if state.watch.idle() {
            state.running = false;
            return;
        }
    }
}

/// The home folder the agent process sees, as the host reaches it.
pub(super) fn agent_home(
    wsl: Option<&WslTarget>,
    env: &BTreeMap<String, String>,
) -> Option<PathBuf> {
    if let Some(target) = wsl {
        let home = crate::native_supervisor::mcp::resolve_wsl_home(&target.distro)?;
        return Some(wsl_path(target, &home));
    }
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env.get(key)
        .cloned()
        .or_else(|| std::env::var(key).ok())
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// A path inside the distro, as the host reaches it.
pub(super) fn wsl_path(target: &WslTarget, linux_path: &str) -> PathBuf {
    PathBuf::from(crate::native_supervisor::wsl::location_unc_path(
        &target.distro,
        linux_path,
    ))
}

/// Whether a reported id is one plain file name, safe to look for in a folder.
pub(super) fn is_file_name(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && id != "."
        && !id.contains("..")
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `names` under `root`, resolved, and only if that is still inside `root`.
pub(super) fn inside(root: &Path, names: &[&str]) -> Option<PathBuf> {
    let root = root.canonicalize().ok()?;
    let mut path = root.clone();
    for name in names {
        let mut parts = Path::new(name).components();
        if !matches!(
            (parts.next(), parts.next()),
            (Some(Component::Normal(_)), None)
        ) {
            return None;
        }
        path.push(name);
    }
    path.canonicalize()
        .ok()
        .filter(|real| real.starts_with(&root))
}

/// The names of the folders in `folder`, up to a limit.
pub(super) fn folders(folder: &Path) -> impl Iterator<Item = String> {
    std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .take(4096)
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
}

/// A regular file opened for reading. Anything else could block the read.
fn open(path: &Path) -> Option<File> {
    std::fs::metadata(path)
        .ok()
        .filter(std::fs::Metadata::is_file)?;
    File::open(path).ok()
}

/// A whole file of at most `cap` bytes.
pub(super) fn read_whole(path: &Path, cap: u64) -> Option<String> {
    let mut bytes = Vec::new();
    open(path)?.take(cap + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= cap).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// The last `cap` bytes of a file.
pub(super) fn read_end(path: &Path, cap: u64) -> Option<String> {
    let mut file = open(path)?;
    let start = file.metadata().ok()?.len().saturating_sub(cap);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(cap).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Reads a file that grows, a whole line at a time.
#[derive(Default)]
pub(super) struct Tail {
    offset: u64,
    /// Inside a line that was too long to hold.
    skipping: bool,
}

impl Tail {
    /// Starts within the last `keep` bytes of what the file holds now.
    pub(super) fn near_end(path: &Path, keep: u64) -> Self {
        let offset = std::fs::metadata(path).map_or(0, |file| file.len().saturating_sub(keep));
        Self {
            offset,
            skipping: offset > 0,
        }
    }

    /// The lines added since the last read, from at most `cap` bytes. A line
    /// still being written waits, unless `last` says no more is coming and it
    /// already reads as JSON.
    pub(super) fn lines(&mut self, path: &Path, cap: u64, last: bool) -> Vec<String> {
        let Some((bytes, length)) = self.unread(path, cap) else {
            return Vec::new();
        };
        let mut end = bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |at| at + 1);
        if last
            && end < bytes.len()
            && self.offset + bytes.len() as u64 == length
            && serde_json::from_slice::<Value>(&bytes[end..]).is_ok()
        {
            end = bytes.len();
        }
        if end == 0 {
            if bytes.len() as u64 >= cap {
                self.offset += bytes.len() as u64;
                self.skipping = true;
            }
            return Vec::new();
        }
        self.offset += end as u64;
        let skipped = usize::from(std::mem::take(&mut self.skipping));
        bytes[..end]
            .split(|byte| *byte == b'\n')
            .skip(skipped)
            .filter(|line| !line.trim_ascii().is_empty())
            .map(|line| String::from_utf8_lossy(line.trim_ascii()).into_owned())
            .collect()
    }

    /// How far into the file the lines returned so far go.
    pub(super) fn offset(&self) -> u64 {
        self.offset
    }

    fn unread(&mut self, path: &Path, cap: u64) -> Option<(Vec<u8>, u64)> {
        let mut file = open(path)?;
        let length = file.metadata().ok()?.len();
        if length < self.offset {
            *self = Self::default();
        }
        if length == self.offset {
            return None;
        }
        file.seek(SeekFrom::Start(self.offset)).ok()?;
        let mut bytes = Vec::new();
        file.take(cap).read_to_end(&mut bytes).ok()?;
        Some((bytes, length))
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::io::Write as _;

    #[test]
    fn a_line_written_in_parts_is_read_once_it_is_whole() {
        let dir = tempfile::tempdir().expect("fixture");
        let path = dir.path().join("log.jsonl");
        let mut file = File::create(&path).expect("log");
        let mut tail = Tail::default();
        let mut write = |text: &str| file.write_all(text.as_bytes()).expect("write");
        write("{\"a\":1}\n{\"b\"");
        assert_eq!(tail.lines(&path, 1024, false), ["{\"a\":1}"]);
        assert!(tail.lines(&path, 1024, false).is_empty());
        assert!(tail.lines(&path, 1024, true).is_empty());
        write(":2}");
        assert!(tail.lines(&path, 1024, false).is_empty());
        assert_eq!(tail.lines(&path, 1024, true), ["{\"b\":2}"]);
    }

    #[test]
    fn a_line_longer_than_one_read_is_skipped() {
        let dir = tempfile::tempdir().expect("fixture");
        let path = dir.path().join("log.jsonl");
        std::fs::write(&path, format!("{}\nnext\n", "x".repeat(40))).expect("log");
        let mut tail = Tail::default();
        let lines: Vec<String> = (0..8).flat_map(|_| tail.lines(&path, 16, false)).collect();
        assert_eq!(lines, ["next"]);
    }

    #[test]
    fn ids_and_paths_cannot_leave_their_folder() {
        for id in ["..", ".", "a..b", "../x", "a/b", "a\\b", "", "C:", "a b"] {
            assert!(!is_file_name(id), "{id}");
        }
        assert!(is_file_name("session_1.a-b"));
        let dir = tempfile::tempdir().expect("fixture");
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("sub")).expect("folders");
        std::fs::write(dir.path().join("outside"), "secret").expect("outside");
        std::fs::write(root.join("sub").join("file"), "in").expect("inside");
        assert!(inside(&root, &["sub", "file"]).is_some());
        assert!(inside(&root, &["..", "outside"]).is_none());
        assert!(inside(&root, &["sub/../../outside"]).is_none());
        let outside = dir.path().join("outside");
        assert!(inside(&root, &[&outside.to_string_lossy()]).is_none());
        let away = dir.path().join("away");
        std::fs::create_dir_all(&away).expect("target");
        std::fs::write(away.join("file"), "secret").expect("away");
        link_folder(&away, &root.join("link"));
        assert!(root.join("link").join("file").is_file(), "the link works");
        assert!(inside(&root, &["link", "file"]).is_none());
    }

    #[cfg(unix)]
    fn link_folder(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).expect("link");
    }

    /// A junction needs no privilege, unlike a symlink.
    #[cfg(windows)]
    fn link_folder(target: &Path, link: &Path) {
        let made = crate::native_supervisor::binary_exec::hidden_command("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .args([link, target])
            .output()
            .expect("mklink");
        assert!(made.status.success(), "{made:?}");
    }

    struct Countdown(u32);

    impl Watch for Countdown {
        fn poll(&mut self, _now: Instant) -> Vec<Value> {
            self.0 = self.0.saturating_sub(1);
            vec![Value::from(self.0)]
        }

        fn idle(&self) -> bool {
            self.0 == 0
        }
    }

    #[test]
    fn the_thread_runs_only_while_there_is_work() {
        let outbox = Arc::new(Outbox::default());
        let every = Duration::from_millis(5);
        let mut follower = Follower::new(Countdown(0), Arc::clone(&outbox), every);
        follower.change(|_| {});
        assert!(!follower.is_following(), "nothing to follow");
        let (tx, rx) = std::sync::mpsc::channel();
        Arc::clone(&outbox).wake_with(Box::new(move || {
            let _ = tx.send(());
        }));
        for round in 0..2 {
            follower.change(|watch| watch.0 = 2);
            let mut seen = Vec::new();
            while seen.len() < 2 {
                rx.recv_timeout(Duration::from_secs(10)).expect("wake");
                seen.extend(outbox.take());
            }
            assert_eq!(seen, [Value::from(1), Value::from(0)], "round {round}");
            let deadline = Instant::now() + Duration::from_secs(10);
            while follower.is_following() {
                assert!(Instant::now() < deadline);
                thread::sleep(every);
            }
        }
    }
}
