//! The host's side of the git read model. What clients declare interest in is
//! read from git and the forge, polled, re-read after agent turns and published.
//! One queue holds the pending work of each project, so a project is never read
//! twice at once and a slow remote delays only its own project.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;
use std::time::Instant;

use crate::events::{BusMessage, V3LiveSink};

use super::*;

mod merges;
mod prewarm;
mod pulls;
mod reconcile;
mod refresh;
mod summaries;
#[cfg(test)]
mod tests;
mod turns;

use turns::{Checkout, TurnRefresh};

const POLL_MS: u64 = 30_000;
const FETCH_MS: u64 = 3 * 60_000;
/// A finished turn wants fresher remote refs than the poll does.
const TURN_FETCH_MS: u64 = 30_000;
/// Bounds the git and forge processes the read model runs at once.
const READERS: usize = 2;
/// How long a stopping host waits for reads that are under way.
const STOP_GRACE: Duration = Duration::from_secs(2);
/// Changes this close together reach clients as one set of summaries.
const SUMMARY_DEBOUNCE_MS: u64 = 500;

#[derive(Default)]
struct TargetWork {
    branch: Option<String>,
    details: bool,
}

#[derive(Default)]
struct PullWork {
    branch: Option<String>,
    bundle: bool,
}

/// What is left to read in one project.
#[derive(Default)]
struct Work {
    /// Fetch when the last fetch is at least this old.
    fetch_older_than: Option<u64>,
    targets: BTreeMap<Option<String>, TargetWork>,
    /// The project's open pull requests.
    list: bool,
    pulls: BTreeMap<u64, PullWork>,
    /// Pull requests that have just merged, by model key.
    merged: BTreeSet<String>,
    /// Checkouts whose turn refresh this work answers.
    turns: BTreeSet<Option<String>>,
}

impl Work {
    fn fetch_within(&mut self, age: u64) {
        self.fetch_older_than = Some(self.fetch_older_than.map_or(age, |old| old.min(age)));
    }
}

#[derive(Default)]
struct State {
    queue: VecDeque<String>,
    pending: HashMap<String, Work>,
    running: HashSet<String>,
    next_poll: Option<u64>,
    fetched_at: HashMap<String, u64>,
    /// The last failure reported for a project's fetch.
    fetch_errors: HashMap<String, String>,
    turns: TurnRefresh,
    /// When each tracking-ref repair may be tried again.
    reconciled: HashMap<String, u64>,
    prewarm: prewarm::Prewarm,
    subscription: Option<String>,
    summaries_due: Option<u64>,
    /// The threads the summaries cover may have changed.
    threads_changed: bool,
    /// Counts what a waiting worker has to look at again.
    changes: u64,
    /// Workers that have not ended.
    workers: usize,
}

impl State {
    fn work(&mut self, project: &str) -> &mut Work {
        if !self.pending.contains_key(project) {
            self.queue.push_back(project.to_owned());
        }
        self.pending.entry(project.to_owned()).or_default()
    }

    fn add_interests(&mut self, interests: &[Value]) {
        for interest in interests {
            let Some(project) = interest["projectId"].as_str() else {
                continue;
            };
            let branch = interest["branch"].as_str().map(str::to_owned);
            match interest["kind"].as_str() {
                Some("target") => {
                    let path = interest["worktreePath"].as_str().map(str::to_owned);
                    let work = self.work(project);
                    // Only checkouts need the remote's refs.
                    work.fetch_within(FETCH_MS);
                    let target = work.targets.entry(path).or_default();
                    target.details |= interest["includePrDetails"] == true;
                    target.branch = branch.or(target.branch.take());
                }
                Some("project-pull-requests") => self.work(project).list = true,
                Some("pull-request") => {
                    let Some(number) = interest["prNumber"].as_u64() else {
                        continue;
                    };
                    let bundle = interest["includeReviewBundle"] == true;
                    if bundle || branch.is_some() {
                        let pull = self.work(project).pulls.entry(number).or_default();
                        pull.bundle |= bundle;
                        pull.branch = branch.or(pull.branch.take());
                    }
                }
                _ => {}
            }
        }
    }

    /// The next project nothing else is reading.
    fn take(&mut self) -> Option<(String, Work)> {
        let index = self
            .queue
            .iter()
            .position(|project| !self.running.contains(project))?;
        let project = self.queue.remove(index)?;
        let work = self.pending.remove(&project)?;
        self.running.insert(project.clone());
        Some((project, work))
    }
}

pub(super) struct GitRead {
    state: Mutex<State>,
    summaries: Mutex<summaries::Summaries>,
    wake: Condvar,
    host_id: OnceLock<String>,
    started: Instant,
}

impl Default for GitRead {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            summaries: Mutex::default(),
            wake: Condvar::new(),
            host_id: OnceLock::new(),
            started: Instant::now(),
        }
    }
}

impl GitRead {
    fn change(&self, apply: impl FnOnce(&mut State)) {
        let mut state = lock_unpoisoned(&self.state);
        apply(&mut state);
        state.changes = state.changes.wrapping_add(1);
        drop(state);
        self.wake.notify_all();
    }

    /// Milliseconds on a clock that never jumps.
    fn now(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Wake the workers after `shutdown` is set.
    pub(super) fn stop(&self, events: &EventBus) {
        let mut subscription = None;
        self.change(|state| subscription = state.subscription.take());
        if let Some(id) = subscription {
            events.unsubscribe(&id);
        }
    }

    /// Wait for the workers to end after `stop`. `shutdown` ends the
    /// fetches first. A worker that waits for anything else slow is
    /// left behind: its answer is dropped, and the process is about to exit.
    pub(super) fn wait_stopped(&self) {
        let state = lock_unpoisoned(&self.state);
        drop(
            self.wake
                .wait_timeout_while(state, STOP_GRACE, |state| state.workers > 0),
        );
    }
}

impl DurableServices {
    fn git_host_id(&self) -> &str {
        self.git_read.host_id.get_or_init(|| {
            crate::remote_profile::identity(&self.config.base_dir, "Poracode")
                .ok()
                .and_then(|identity| identity["desktopId"].as_str().map(str::to_owned))
                .unwrap_or_else(|| "local".to_owned())
        })
    }

    /// Follow what clients ask for, when agent turns end, what agents change
    /// on a forge and what changes the summaries.
    fn watch_git_read(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        self.events.on_git_interests(Box::new(move |interests| {
            if let Some(svc) = weak.upgrade() {
                svc.observe_git_interests(&interests);
            }
        }));
        let weak = Arc::downgrade(self);
        self.events.on_git_change(Box::new(move |immediate| {
            if let Some(svc) = weak.upgrade() {
                svc.summaries_changed(svc.git_read.now(), immediate);
            }
        }));
        let weak = Arc::downgrade(self);
        let sink: V3LiveSink = Arc::new(move |message, _| {
            let BusMessage::Shared(_, event) = message else {
                return;
            };
            let Some(svc) = weak.upgrade() else {
                return;
            };
            match event["type"].as_str() {
                Some("thread-state") => svc.observe_git_turn(event, svc.git_read.now()),
                Some("remote-forge-activity") => svc.observe_git_forge_activity(event),
                Some("remote-threads-changed" | "remote-projects-changed") => {
                    svc.observe_git_threads(svc.git_read.now());
                }
                _ => {}
            }
        });
        let subscription = self
            .events
            .subscribe_v3_sink_and_plan(false, None, None, None, sink)
            .connection_id;
        lock_unpoisoned(&self.git_read.state).subscription = Some(subscription);
    }

    fn observe_git_interests(&self, interests: &[Value]) {
        self.git_read.change(|state| state.add_interests(interests));
    }

    fn observe_git_turn(&self, event: &Value, now: u64) {
        let (Some(thread), Some(status)) = (event["threadId"].as_str(), event["status"].as_str())
        else {
            return;
        };
        let active = is_turn_status(status);
        self.git_read.change(|state| {
            state
                .turns
                .observe(thread, active, status == "launching", now);
        });
    }

    /// An agent pushed or changed a pull request: read its checkout and the
    /// project's list again, whoever is watching. The event names only the last
    /// action of a burst, so both are read for any of them.
    fn observe_git_forge_activity(&self, event: &Value) {
        let Some(project) = event["projectId"].as_str() else {
            return;
        };
        let path = event["worktreePath"].as_str().map(str::to_owned);
        self.git_read.change(|state| {
            let work = state.work(project);
            work.list = true;
            work.targets.entry(path).or_default().details = true;
        });
    }

    fn observe_git_threads(&self, now: u64) {
        self.git_read.change(|state| state.threads_changed = true);
        self.summaries_changed(now, false);
    }

    /// Publish the summaries soon; the first change sets the time.
    fn summaries_changed(&self, now: u64, immediate: bool) {
        let due = if immediate {
            now
        } else {
            now + SUMMARY_DEBOUNCE_MS
        };
        self.git_read.change(|state| {
            state.summaries_due = Some(state.summaries_due.map_or(due, |old| old.min(due)));
        });
    }

    /// Queue what `now` makes due, publish due summaries and return when to
    /// look again.
    fn advance_git_read(&self, now: u64) -> Option<u64> {
        self.publish_due_git_summaries(now);
        self.queue_observed_merges();
        let settled = lock_unpoisoned(&self.git_read.state).turns.settled(now);
        let checkouts: Vec<_> = settled
            .into_iter()
            .filter_map(|(thread, ended)| Some((self.turn_checkout(&thread)?, ended)))
            .collect();
        let interests = self.events.all_git_interests();
        self.release_review_bundles(&interests);
        let mut state = lock_unpoisoned(&self.git_read.state);
        for (checkout, ended) in checkouts {
            state.turns.request(checkout, Some(ended), now);
        }
        for (project, path) in state.turns.due(now) {
            let work = state.work(&project);
            work.fetch_within(TURN_FETCH_MS);
            work.targets.entry(path.clone()).or_default();
            work.turns.insert(path);
        }
        if interests.is_empty() {
            state.next_poll = None;
        } else if state.next_poll.is_none_or(|due| due <= now) {
            if state.next_poll.is_some() {
                state.add_interests(&interests);
            }
            state.next_poll = Some(now + POLL_MS);
        }
        [state.next_poll, state.turns.deadline(), state.summaries_due]
            .into_iter()
            .flatten()
            .min()
    }

    /// The checkout a finished turn may have changed, if this host owns it.
    fn turn_checkout(&self, thread_id: &str) -> Option<Checkout> {
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .ok()?;
        let project = thread["projectId"].as_str()?;
        let mirrored = |key: &str| thread[key].as_str().is_some_and(|id| !id.is_empty());
        if project == crate::db::HOME_PROJECT_ID
            || mirrored("remoteServerId")
            || mirrored("remoteId")
        {
            return None;
        }
        let path = thread["worktreePath"]
            .as_str()
            .filter(|path| !path.is_empty());
        Some((project.to_owned(), path.map(str::to_owned)))
    }

    /// Read one queued project. `false` when nothing can run now.
    fn run_git_work(&self, now: u64) -> bool {
        if self.run_due_prewarm() {
            return true;
        }
        let Some((project, mut work)) = lock_unpoisoned(&self.git_read.state).take() else {
            return false;
        };
        for key in &work.merged {
            self.finish_observed_merge(key);
        }
        if !work.merged.is_empty() {
            // The base checkout may have moved.
            work.targets.entry(None).or_default();
        }
        let turns: Vec<_> = work.turns.iter().cloned().collect();
        let failed = self.refresh_project_git(&project, work, now);
        self.git_read.change(|state| {
            state.running.remove(&project);
            for path in turns {
                let ok = !failed.contains(&path);
                state.turns.finished(&(project.clone(), path), ok, now);
            }
        });
        true
    }
}

fn is_turn_status(status: &str) -> bool {
    matches!(
        status,
        "launching" | "working" | "needs_approval" | "needs_reply"
    )
}

/// One thread keeps time, so a slow remote never delays a timer or a summary;
/// the readers run the queued work.
pub(super) fn spawn_git_read(svc: &Arc<DurableServices>) -> Result<(), String> {
    svc.watch_git_read();
    for index in 0..=READERS {
        let worker = Arc::clone(svc);
        svc.git_read.change(|state| state.workers += 1);
        thread::Builder::new()
            .name(format!("hostd-git-read-{index}"))
            .spawn(move || {
                run(&worker, index == 0);
                worker.git_read.change(|state| state.workers -= 1);
            })
            .map_err(|error| {
                svc.git_read.change(|state| state.workers -= 1);
                format!("failed to spawn hostd-git-read: {error}")
            })?;
    }
    Ok(())
}

fn run(svc: &DurableServices, keeps_time: bool) {
    let read = &svc.git_read;
    while !svc.shutdown.is_triggered() {
        let seen = lock_unpoisoned(&read.state).changes;
        let now = read.now();
        let deadline = if keeps_time {
            svc.advance_git_read(now)
        } else if svc.run_git_work(now) {
            continue;
        } else {
            None
        };
        let state = lock_unpoisoned(&read.state);
        // A change since `seen` was read must not be slept through.
        let unchanged = |state: &mut State| state.changes == seen && !svc.shutdown.is_triggered();
        match deadline {
            Some(due) => {
                let wait = Duration::from_millis(due.saturating_sub(read.now()));
                drop(read.wake.wait_timeout_while(state, wait, unchanged));
            }
            None => drop(read.wake.wait_while(state, unchanged)),
        }
    }
}
