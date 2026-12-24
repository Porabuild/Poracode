//! Notices files the lead changed through shell commands, which no
//! `file_change` item reports, by comparing the project's dirty set before and
//! after them. One watch serves one lead turn.

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::time::{Duration, Instant};

use super::Activity;

/// Snapshots start at most this often; commands finishing meanwhile share one.
pub(super) const SNAPSHOT_INTERVAL: Duration = Duration::from_secs(2);
/// A turn that ended waits at most this long for its last snapshot.
const DRAIN_CAP: Duration = Duration::from_secs(10);

/// Dirty paths, each with a fingerprint of its content.
pub(super) type Snapshot = HashMap<String, String>;

pub(super) trait Watched: Send {
    /// `None` when the project is not a git worktree or the read failed.
    fn snapshot(&mut self) -> Option<Snapshot>;
    /// Work besides the lead that could change the project.
    fn activity(&mut self) -> Activity;
    /// The project changed while only the lead could have changed it.
    fn lead_edit(&mut self);
}

enum Signal {
    CommandCompleted,
    Drain,
    Stop,
}

/// Dropping it lets a pending comparison finish.
pub(super) struct Watch(Sender<Signal>);

impl Watch {
    pub(super) fn command_completed(&self) {
        let _ = self.0.send(Signal::CommandCompleted);
    }

    /// The turn ended: finish what is pending, then stop.
    pub(super) fn drain(&self) {
        let _ = self.0.send(Signal::Drain);
    }

    pub(super) fn stop(&self) {
        let _ = self.0.send(Signal::Stop);
    }
}

/// Take the baseline, then compare after each of the lead's commands.
pub(super) fn watch(source: impl Watched + 'static, interval: Duration) -> Watch {
    let (signals, inbox) = mpsc::channel();
    std::thread::spawn(move || run(source, &inbox, interval));
    Watch(signals)
}

#[derive(Default)]
struct Pending {
    read: bool,
    drain_until: Option<Instant>,
    stopped: bool,
}

impl Pending {
    fn take(&mut self, signal: Option<Signal>) {
        match signal {
            Some(Signal::CommandCompleted) => self.read |= self.drain_until.is_none(),
            Some(Signal::Stop) => self.stopped = true,
            Some(Signal::Drain) | None => {
                self.drain_until
                    .get_or_insert_with(|| Instant::now() + DRAIN_CAP);
            }
        }
    }

    /// Apply the signals already sent.
    fn catch_up(&mut self, inbox: &Receiver<Signal>) {
        loop {
            match inbox.try_recv() {
                Ok(signal) => self.take(Some(signal)),
                Err(TryRecvError::Empty) => return,
                Err(TryRecvError::Disconnected) => return self.take(None),
            }
        }
    }
}

fn run(mut source: impl Watched, inbox: &Receiver<Signal>, interval: Duration) {
    let mut pending = Pending {
        read: true,
        ..Pending::default()
    };
    // The snapshot, and how much other work had started when it was read.
    let mut baseline: Option<(Snapshot, u64)> = None;
    let mut last_read: Option<Instant> = None;
    loop {
        pending.catch_up(inbox);
        if pending.stopped {
            return;
        }
        if !pending.read {
            if pending.drain_until.is_some() {
                return;
            }
            pending.take(inbox.recv().ok());
            continue;
        }
        let wait = last_read
            .and_then(|read| interval.checked_sub(read.elapsed()))
            .filter(|wait| !wait.is_zero());
        if let Some(wait) = wait {
            match inbox.recv_timeout(wait) {
                Ok(signal) => pending.take(Some(signal)),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    pending.take(None);
                    std::thread::sleep(wait);
                }
            }
            continue;
        }
        pending.read = false;
        last_read = Some(Instant::now());
        let before = source.activity();
        if before.active > 0 {
            // No interval that starts or ends here could count.
            baseline = None;
            continue;
        }
        let Some(snapshot) = source.snapshot() else {
            return;
        };
        pending.catch_up(inbox);
        if pending.stopped
            || pending
                .drain_until
                .is_some_and(|until| Instant::now() > until)
        {
            return;
        }
        let after = source.activity();
        let previous = baseline.replace((snapshot, before.started));
        // Idle at the previous read, still idle, and nothing started since.
        let changed = previous.is_some_and(|(previous, started)| {
            after.active == 0
                && after.started == started
                && baseline.as_ref().is_some_and(|(next, _)| {
                    // Removals (commits, stash, checkout) never count.
                    next.iter()
                        .any(|(path, print)| previous.get(path) != Some(print))
                })
        });
        if changed {
            return source.lead_edit();
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    const WAIT: Duration = Duration::from_secs(5);

    struct Scripted {
        reads: Receiver<Snapshot>,
        read: Sender<()>,
        activity: Arc<Mutex<Activity>>,
        edits: Sender<()>,
    }

    impl Watched for Scripted {
        fn snapshot(&mut self) -> Option<Snapshot> {
            let snapshot = self.reads.recv().ok()?;
            let _ = self.read.send(());
            Some(snapshot)
        }
        fn activity(&mut self) -> Activity {
            *self.activity.lock().expect("activity")
        }
        fn lead_edit(&mut self) {
            let _ = self.edits.send(());
        }
    }

    struct Script {
        watch: Watch,
        next: Sender<Snapshot>,
        read: Receiver<()>,
        activity: Arc<Mutex<Activity>>,
        edits: Receiver<()>,
    }

    impl Script {
        fn start() -> Self {
            let (next, reads) = mpsc::channel();
            let (read_sender, read) = mpsc::channel();
            let (edit_sender, edits) = mpsc::channel();
            let activity = Arc::new(Mutex::new(Activity::default()));
            let watch = watch(
                Scripted {
                    reads,
                    read: read_sender,
                    activity: Arc::clone(&activity),
                    edits: edit_sender,
                },
                Duration::ZERO,
            );
            Self {
                watch,
                next,
                read,
                activity,
                edits,
            }
        }

        fn read(&self, files: &[(&str, &str)]) {
            let snapshot = files
                .iter()
                .map(|(path, print)| ((*path).to_owned(), (*print).to_owned()))
                .collect();
            self.next.send(snapshot).expect("watching");
            self.read.recv_timeout(WAIT).expect("read");
        }
    }

    #[test]
    fn a_changed_file_after_a_command_is_the_leads_edit() {
        let script = Script::start();
        script.read(&[("a", "1"), ("b", "1")]);
        // A removal alone is not an edit.
        script.watch.command_completed();
        script.read(&[("a", "1")]);
        script.watch.command_completed();
        script.read(&[("a", "2")]);
        script.edits.recv_timeout(WAIT).expect("edit");
    }

    #[test]
    fn an_interval_with_other_work_never_counts() {
        let script = Script::start();
        script.read(&[]);
        script.activity.lock().expect("activity").started = 1;
        script.watch.command_completed();
        script.read(&[("member", "1")]);
        // The next quiet interval counts again, also after the turn ended.
        script.watch.command_completed();
        script.watch.drain();
        script.read(&[("member", "1"), ("lead", "1")]);
        script.edits.recv_timeout(WAIT).expect("edit");
    }

    #[test]
    fn a_stopped_watch_reports_nothing() {
        let script = Script::start();
        script.read(&[]);
        script.watch.stop();
        assert!(script.edits.recv_timeout(WAIT).is_err());
    }
}
