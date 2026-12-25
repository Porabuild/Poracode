//! Provider custody for explicitly delegated subagent runs.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use poracode_supervisor::{SubagentRegistry, SubagentRun, SubagentRunStatus};
use serde_json::Value;
use uuid::Uuid;

use super::crossagent_spawn::Target;
use super::detection_usage::find_detection_spec;
use super::providers::child_access::Access;
use super::providers::{ProviderEventSink, ProviderExecutor, ProviderSessionHandle};
use super::sessions::child_launch::ChildLaunch;
use super::subagent_tile::RunTile;

pub(crate) mod record;
#[cfg(test)]
mod session_tests;
mod steer;
pub(crate) use record::{Provenance, RoleRun, RunRecord, RunSpec};
pub(crate) use steer::Finished;

/// One agent to try, and the first message for it.
pub(crate) struct Attempt {
    pub(crate) launch: ChildLaunch,
    pub(crate) prompt: String,
    pub(crate) agent: Target,
}

type AdmitFn = dyn Fn(&str) -> Result<Box<dyn Send>, String> + Send;
/// Admits the child with this thread id, returning what holds its place.
pub(crate) type Admit = Box<AdmitFn>;

/// What the caller asked a run to do, and where its events go.
pub(crate) struct RunRequest {
    pub(crate) label: String,
    /// The agent asked for, then its fallbacks.
    pub(crate) attempts: Vec<Attempt>,
    /// Try a fallback after any failure, not only a failed start.
    pub(crate) retry_any: bool,
    /// The run continues an earlier one's session.
    pub(crate) resumed: bool,
    pub(crate) spec: RunSpec,
    /// Takes each attempt's place among the host's agent sessions.
    pub(crate) admit: Option<Admit>,
    /// Delivers an event to the parent thread.
    pub(crate) emit: Box<dyn Fn(Value) + Send>,
}

/// Text waiting for an interrupted turn to end.
struct FollowUp {
    prompt: String,
    deadline: Instant,
    drained: bool,
}

pub(super) fn wsl_distro(location: &Value, config: &Value) -> Option<String> {
    let mut selected: Option<&str> = None;
    for source in [location, &config["executionEnvironment"]] {
        if source["kind"] == "wsl" {
            let distro = super::wsl::validate_distro_name(source["distro"].as_str()?).ok()?;
            if selected.is_some_and(|prior| !prior.eq_ignore_ascii_case(distro)) {
                return None;
            }
            selected = Some(distro);
        }
    }
    selected.map(str::to_owned)
}

/// Between two attempts to close a session whose end is not confirmed.
const CLOSE_RETRY: Duration = Duration::from_secs(1);

const OTHER_SESSION: &str = "Subagent resumed a different session; follow-up was not sent";

struct RunState {
    outcome: Option<SubagentRunStatus>,
    start_gate: Arc<Mutex<()>>,
    retry_close: bool,
    revoked: Arc<AtomicBool>,
    parent: String,
    access: Access,
    /// Child events waiting for the worker to show them in the parent.
    outbox: Vec<Value>,
    /// Requests the child waits on.
    requests: BTreeSet<String>,
    handle: Option<Arc<dyn ProviderSessionHandle>>,
    /// Nothing more may run for this id.
    cancelled: bool,
    /// Which attempt the other fields describe.
    attempt: usize,
    /// The turn in flight, once dispatched.
    turn_id: Option<String>,
    turn: Value,
    follow_up: Option<FollowUp>,
    /// What this attempt's session is continued with.
    session: Option<String>,
    agent: Option<Target>,
    label: String,
    /// The finished run whose session this one took over.
    continues: Option<(String, Finished)>,
}

impl RunState {
    fn new(parent: &str, access: Access, revoked: Arc<AtomicBool>) -> Self {
        Self {
            outcome: None,
            start_gate: Arc::new(Mutex::new(())),
            retry_close: false,
            revoked,
            parent: parent.to_owned(),
            access,
            outbox: Vec::new(),
            requests: BTreeSet::new(),
            handle: None,
            cancelled: false,
            attempt: 0,
            turn_id: None,
            turn: Value::Null,
            follow_up: None,
            session: None,
            agent: None,
            label: String::new(),
            continues: None,
        }
    }

    /// Ready the run for its next fallback.
    fn next_attempt(&mut self) {
        self.outcome = None;
        self.retry_close = false;
        self.attempt += 1;
        self.outbox.clear();
        self.requests.clear();
        self.handle = None;
        self.turn_id = None;
        self.follow_up = None;
        self.session = None;
    }
}

struct Shared {
    registry: Arc<SubagentRegistry>,
    live: Mutex<HashMap<String, RunState>>,
    finished: Mutex<HashMap<String, Finished>>,
    /// Sessions taken from `finished` for a continuation that has no run yet.
    lent: Mutex<HashMap<String, Finished>>,
    /// Locked after `live` and `finished` when both are needed.
    records: Mutex<record::Records>,
    changed: Condvar,
    stopping: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The message and text of a final-display hook's rewrite of streamed text.
/// The text is empty when the hook suppressed the message.
fn rewritten_text(event: &Value) -> Option<(&str, String)> {
    let payload = &event["payload"];
    if event["type"] != "item.updated" || payload["displayAuthoritative"] != true {
        return None;
    }
    let texts: Vec<&str> = payload["content"]
        .as_array()?
        .iter()
        .filter(|block| block["kind"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect();
    if texts.is_empty() {
        return None;
    }
    let mut text = texts
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if text.trim().is_empty() {
        text.clear();
    }
    Some((event["itemId"].as_str()?, text))
}

struct RunSink {
    shared: Arc<Shared>,
    run_id: String,
    child_id: String,
    attempt: usize,
}

impl RunSink {
    fn finish(&self, status: SubagentRunStatus) {
        let mut live = lock(&self.shared.live);
        if let Some(run) = live
            .get_mut(&self.run_id)
            .filter(|run| run.attempt == self.attempt)
        {
            run.outcome.get_or_insert(status);
            self.shared.changed.notify_all();
        }
    }
}

impl ProviderEventSink for RunSink {
    fn on_runtime_event(&self, event: Value) {
        if event["threadId"] != self.child_id {
            return;
        }
        let mut live = lock(&self.shared.live);
        let Some(run) = live
            .get_mut(&self.run_id)
            .filter(|run| run.attempt == self.attempt && run.outcome.is_none())
        else {
            return;
        };
        let request = event["requestId"].as_str();
        match (event["type"].as_str(), request) {
            (Some("request.opened"), Some(request)) => {
                run.requests.insert(request.to_owned());
            }
            (Some("request.resolved"), Some(request)) => {
                run.requests.remove(request);
            }
            _ => {}
        }
        if event["type"] == "content.delta"
            && event["stream"] == "assistant_text"
            && let Some(delta) = event["delta"].as_str()
            && self
                .shared
                .registry
                .append_transcript(&self.run_id, delta)
                .is_ok()
            && let Some(record) = lock(&self.shared.records).get_mut(&self.run_id)
        {
            record.append(event["itemId"].as_str(), delta);
        }
        if let Some((item, text)) = rewritten_text(&event)
            && let Some(record) = lock(&self.shared.records).get_mut(&self.run_id)
        {
            let registry = &self.shared.registry;
            match record.rewrite(item, &text) {
                Some(edits) => {
                    for edit in edits {
                        let _ = registry.replace_transcript(
                            &self.run_id,
                            edit.from_end,
                            edit.len,
                            edit.text,
                        );
                    }
                }
                None => {
                    let _ = registry.append_transcript(&self.run_id, &text);
                }
            }
        }
        if event["type"] == "error"
            && let Some(message) = event["message"].as_str()
            && let Some(record) = lock(&self.shared.records).get_mut(&self.run_id)
        {
            record.failed_with(message);
        }
        if event["type"] == "turn.completed" {
            if let Some(follow_up) = run.follow_up.as_mut().filter(|f| !f.drained) {
                follow_up.drained = true;
            } else {
                run.outcome = Some(match event["state"].as_str() {
                    Some("completed") => SubagentRunStatus::Completed,
                    Some("interrupted" | "cancelled") => SubagentRunStatus::Cancelled,
                    _ => SubagentRunStatus::Failed,
                });
            }
        } else {
            run.outbox.push(event);
        }
        self.shared.changed.notify_all();
    }

    fn on_session_ref(&self, session_ref: &str) {
        if let Some(run) = lock(&self.shared.live)
            .get_mut(&self.run_id)
            .filter(|run| run.attempt == self.attempt)
        {
            run.session = Some(session_ref.to_owned());
        }
    }

    fn on_exit(&self, _: Option<i32>, _: Option<&str>) {
        self.finish(SubagentRunStatus::Failed);
    }
}

/// Owns provider sessions until their worker has closed them.
pub struct SubagentRuns {
    shared: Arc<Shared>,
    executor: Arc<ProviderExecutor>,
    /// Parents whose agent stops waiting for a tool call before the host does.
    blocking_call_caps: Mutex<HashMap<String, Duration>>,
    /// Runs ever started, by parent.
    started: Mutex<HashMap<String, u64>>,
}

impl SubagentRuns {
    pub fn new(registry: Arc<SubagentRegistry>, executor: Arc<ProviderExecutor>) -> Self {
        Self {
            shared: Arc::new(Shared {
                registry,
                live: Mutex::new(HashMap::new()),
                finished: Mutex::new(HashMap::new()),
                lent: Mutex::default(),
                records: Mutex::default(),
                changed: Condvar::new(),
                stopping: AtomicBool::new(false),
            }),
            executor,
            blocking_call_caps: Mutex::default(),
            started: Mutex::default(),
        }
    }

    /// Note the agent behind `parent`, for what it declares about tool calls.
    pub(crate) fn declare_parent(&self, parent: &str, provider_id: &str) {
        let kind = provider_id.split(':').next().unwrap_or(provider_id);
        let cap = find_detection_spec(kind).and_then(|spec| spec.mcp_max_blocking_call_ms);
        let mut caps = lock(&self.blocking_call_caps);
        match cap {
            Some(cap) => caps.insert(parent.to_owned(), Duration::from_millis(cap)),
            None => caps.remove(parent),
        };
    }

    /// The longest a tool call of `parent` may block, when its agent has a limit.
    pub(crate) fn blocking_call_cap(&self, parent: &str) -> Option<Duration> {
        lock(&self.blocking_call_caps).get(parent).copied()
    }

    /// The caller builds each attempt's launch from the parent's settings and
    /// project.
    pub(crate) fn spawn(
        &self,
        parent: &str,
        revoked: Arc<AtomicBool>,
        request: RunRequest,
    ) -> Result<String, String> {
        let RunRequest {
            label,
            attempts,
            retry_any,
            resumed,
            spec,
            admit,
            emit,
        } = request;
        let invalid = |attempt: &Attempt| {
            attempt.prompt.trim().is_empty() || attempt.prompt.len() > 256 * 1024
        };
        let Some(first) = attempts.first() else {
            return Err("Invalid delegation request.".into());
        };
        if label.len() > 1024 || attempts.iter().any(invalid) {
            return Err("Invalid delegation request.".into());
        }
        let run_id = Uuid::new_v4().to_string();
        let child_id = first.launch.config.thread_id.clone();
        let access = attempts
            .iter()
            .map(|attempt| attempt.launch.access)
            .max()
            .unwrap_or(first.launch.access);
        let mut state = RunState::new(parent, access, Arc::clone(&revoked));
        state.label = label.clone();
        let mut tile = RunTile::new(parent, &run_id, &label, &first.agent.provider)
            .resumed(resumed)
            .role(
                spec.role
                    .as_ref()
                    .map(|role| (role.label.clone(), role.title.clone())),
            );
        let mut live = lock(&self.shared.live);
        if self.shared.stopping.load(Ordering::Acquire) || revoked.load(Ordering::Acquire) {
            return Err("Delegation is revoked or at capacity.".into());
        }
        self.shared
            .registry
            .register(parent, &run_id, &child_id, &label)
            .map_err(|e| e.to_string())?;
        *lock(&self.started).entry(parent.to_owned()).or_default() += 1;
        lock(&self.shared.records).insert(
            &self.shared.registry,
            &run_id,
            RunRecord::new(
                parent,
                spec,
                attempts
                    .iter()
                    .map(|attempt| attempt.agent.clone())
                    .collect(),
                retry_any,
            ),
        );
        if resumed && let Some(session) = &first.launch.config.resume_session_id {
            let mut lent = lock(&self.shared.lent);
            let from = lent
                .iter()
                .find(|(_, run)| run.parent == parent && run.session == *session)
                .map(|(id, _)| id.clone());
            state.continues = from.and_then(|id| lent.remove_entry(&id));
        }
        live.insert(run_id.clone(), state);
        let shared = Arc::clone(&self.shared);
        let executor = Arc::clone(&self.executor);
        let worker_id = run_id.clone();
        let spawned = std::thread::Builder::new()
            .name("subagent-run".into())
            .spawn(move || {
                emit(tile.started());
                let mut attempts = attempts.into_iter().peekable();
                while let Some(attempt) = attempts.next() {
                    let next = attempts.peek().map(|next| next.agent.provider.clone());
                    let worker = Worker {
                        shared: &shared,
                        executor: &executor,
                        id: &worker_id,
                        revoked: &revoked,
                        admit: admit.as_deref(),
                        emit: &emit,
                    };
                    if !worker.run(attempt, &mut tile, next.as_deref(), retry_any) {
                        break;
                    }
                }
                finish_worker(&shared, &worker_id);
            });
        if spawned.is_err() {
            live.remove(&run_id);
            lock(&self.shared.records).remove(&run_id);
            let _ = self
                .shared
                .registry
                .settle(&run_id, SubagentRunStatus::Failed);
            self.shared.changed.notify_all();
            return Err("Could not start subagent worker.".into());
        }
        Ok(run_id)
    }

    /// Wait for all or any owned runs, returning snapshots on timeout.
    pub fn wait(
        &self,
        parent: &str,
        ids: &[String],
        timeout: Duration,
        any: bool,
    ) -> Result<Vec<SubagentRun>, String> {
        if ids.is_empty() || ids.len() > 128 || timeout > Duration::from_secs(480) {
            return Err("Invalid run count or wait timeout.".into());
        }
        let deadline = Instant::now()
            .checked_add(timeout)
            .ok_or("Invalid wait timeout.")?;
        let mut live = lock(&self.shared.live);
        loop {
            let summaries = self.shared.registry.summaries_for_parent(parent);
            let statuses: Vec<_> = ids
                .iter()
                .map(|id| {
                    summaries
                        .iter()
                        .find(|run| run.run_id == *id)
                        .map(|run| run.status)
                        .ok_or_else(|| "Unknown or unowned subagent run.".to_owned())
                })
                .collect::<Result<_, _>>()?;
            let settled = |status: &SubagentRunStatus| status.is_terminal();
            if (if any {
                statuses.iter().any(settled)
            } else {
                statuses.iter().all(settled)
            }) || ids
                .iter()
                .any(|id| live.get(id).is_some_and(|run| !run.requests.is_empty()))
                || Instant::now() >= deadline
            {
                return ids
                    .iter()
                    .map(|id| {
                        self.shared
                            .registry
                            .run_tail(id, 16_000.min(65_536 / ids.len()))
                            .ok_or_else(|| "Unknown or unowned subagent run.".to_owned())
                    })
                    .collect();
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            let (next, _) = self
                .shared
                .changed
                .wait_timeout(live, remaining)
                .unwrap_or_else(|e| e.into_inner());
            live = next;
        }
    }

    /// What is kept about an owned run.
    pub(crate) fn record(&self, parent: &str, id: &str) -> Option<RunRecord> {
        lock(&self.shared.records)
            .get(id)
            .filter(|record| record.parent == parent)
            .cloned()
    }

    /// The parent's runs of a crew role, oldest first, with their records.
    pub(crate) fn role_runs(
        &self,
        parent: &str,
        role: &str,
    ) -> Vec<(String, SubagentRunStatus, RunRecord)> {
        let records = lock(&self.shared.records);
        self.shared
            .registry
            .summaries_for_parent(parent)
            .into_iter()
            .filter_map(|run| {
                let record = records
                    .get(&run.run_id)
                    .filter(|record| record.spec.role.as_ref().is_some_and(|r| r.id == role))?;
                Some((run.run_id, run.status, record.clone()))
            })
            .collect()
    }

    pub(crate) fn registry(&self) -> &SubagentRegistry {
        &self.shared.registry
    }

    /// How many runs of `parent` are working, and how many it ever started.
    pub(crate) fn activity(&self, parent: &str) -> (usize, u64) {
        let started = lock(&self.started).get(parent).copied().unwrap_or(0);
        let active = self
            .shared
            .registry
            .summaries_for_parent(parent)
            .iter()
            .filter(|run| !run.status.is_terminal())
            .count();
        (active, started)
    }

    /// Where an owned run stands, with what is kept about it.
    pub(crate) fn state(&self, parent: &str, id: &str) -> Option<(SubagentRunStatus, RunRecord)> {
        let status = self
            .shared
            .registry
            .run_tail(id, 0)
            .filter(|run| run.parent_thread_id() == parent)?
            .status();
        Some((status, self.record(parent, id)?))
    }

    /// Block until a run changes, or for `timeout`.
    pub(crate) fn wait_change(&self, timeout: Duration) {
        let live = lock(&self.shared.live);
        drop(self.shared.changed.wait_timeout(live, timeout));
    }

    /// How many runs of a crew role are still working.
    pub(crate) fn role_running(&self, parent: &str, role: &str) -> usize {
        self.role_runs(parent, role)
            .iter()
            .filter(|(_, status, _)| !status.is_terminal())
            .count()
    }

    /// Note which run picked up an earlier one's session.
    pub(crate) fn mark_continued(&self, id: &str, next: &str) {
        let finished = lock(&self.shared.finished);
        // The follow-up already failed and gave the session back.
        if finished.contains_key(id) {
            return;
        }
        if let Some(record) = lock(&self.shared.records).get_mut(id) {
            record.continued_by = Some(next.to_owned());
        }
    }

    /// How many requests of an owned run wait for the user.
    pub(crate) fn pending_requests(&self, parent: &str, id: &str) -> usize {
        lock(&self.shared.live)
            .get(id)
            .filter(|run| run.parent == parent)
            .map_or(0, |run| run.requests.len())
    }

    /// Hand the user's answer to the child that asked.
    pub(crate) fn respond(
        &self,
        parent: &str,
        id: &str,
        request_id: &str,
        response: Value,
    ) -> Result<(), String> {
        let handle = lock(&self.shared.live)
            .get(id)
            .filter(|run| {
                run.parent == parent && run.outcome.is_none() && run.requests.contains(request_id)
            })
            .and_then(|run| run.handle.clone())
            .ok_or("This request is no longer pending.")?;
        handle.respond_server_request(request_id, response)?;
        if let Some(run) = lock(&self.shared.live).get_mut(id) {
            run.requests.remove(request_id);
        }
        Ok(())
    }

    /// Request cancellation of an owned run. Retirement remains with its worker.
    pub fn cancel(&self, parent: &str, id: &str) -> Result<(), String> {
        if !self
            .shared
            .registry
            .summaries_for_parent(parent)
            .iter()
            .any(|run| run.run_id == id)
        {
            return Err("Unknown or unowned subagent run.".into());
        }
        self.cancel_run(id);
        Ok(())
    }

    /// Stop the children that now hold more than their parent does.
    pub(crate) fn cap(&self, parent: &str, level: Access) {
        cap_runs(&self.shared, parent, level);
    }

    fn cancel_run(&self, id: &str) {
        cancel_run(&self.shared, id);
    }

    /// Cancel only runs admitted under this exact revoked grant generation.
    pub fn cancel_grant(&self, revoked: &Arc<AtomicBool>) {
        revoked.store(true, Ordering::Release);
        cancel_grant_runs(&self.shared, revoked);
    }

    /// Stop admission and wait at most five seconds for provider retirement.
    pub fn shutdown(&self) -> bool {
        let mut live = lock(&self.shared.live);
        self.shared.stopping.store(true, Ordering::Release);
        for run in live.values_mut() {
            run.outcome.get_or_insert(SubagentRunStatus::Cancelled);
            run.cancelled = true;
            run.retry_close = true;
        }
        self.shared.changed.notify_all();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !live.is_empty() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            (live, _) = self
                .shared
                .changed
                .wait_timeout(live, remaining)
                .unwrap_or_else(|e| e.into_inner());
        }
        true
    }
}

/// One run's thread, driving one attempt at a time.
struct Worker<'a> {
    shared: &'a Arc<Shared>,
    executor: &'a ProviderExecutor,
    id: &'a str,
    revoked: &'a AtomicBool,
    admit: Option<&'a AdmitFn>,
    emit: &'a dyn Fn(Value),
}

impl Worker<'_> {
    fn stopped(&self) -> bool {
        self.shared.stopping.load(Ordering::Acquire) || self.revoked.load(Ordering::Acquire)
    }

    /// Run one attempt to its end and close its session. True when the next
    /// fallback should be tried.
    fn run(
        &self,
        attempt: Attempt,
        tile: &mut RunTile,
        next: Option<&str>,
        retry_any: bool,
    ) -> bool {
        let Attempt {
            launch,
            prompt,
            agent,
        } = attempt;
        let ChildLaunch {
            config,
            turn,
            mcp: _grants,
            ..
        } = launch;
        tile.moved_to(&agent.provider);
        let (gate, sink) = {
            let mut live = lock(&self.shared.live);
            let Some(run) = live.get_mut(self.id) else {
                return false;
            };
            run.turn = turn.clone();
            run.agent = Some(agent);
            let sink = Arc::new(RunSink {
                shared: Arc::clone(self.shared),
                run_id: self.id.to_owned(),
                child_id: config.thread_id.clone(),
                attempt: run.attempt,
            });
            (Arc::clone(&run.start_gate), sink)
        };
        let wanted = || {
            !self.stopped()
                && lock(&self.shared.live)
                    .get(self.id)
                    .is_some_and(|run| run.outcome.is_none())
        };
        let resume = config.resume_session_id.clone();
        // Held until the child's session is closed.
        let mut slot = None;
        let opened = if wanted() {
            self.admit
                .map(|admit| admit(&config.thread_id))
                .transpose()
                .and_then(|admitted| {
                    slot = admitted;
                    self.executor.open_session(config, sink.clone())
                })
        } else {
            Err("Delegation revoked.".into())
        };
        let mut dispatched = false;
        let handle = match opened {
            Ok(handle) => {
                if let Some(run) = lock(&self.shared.live).get_mut(self.id) {
                    run.handle = Some(Arc::clone(&handle));
                }
                // A cancellation during startup is observed before dispatch.
                {
                    let _gate = lock(&gate);
                    if !wanted() {
                        sink.finish(SubagentRunStatus::Cancelled);
                    } else if self.lost_session(resume.as_deref()) {
                        self.fail(&sink, OTHER_SESSION);
                    } else {
                        match handle.start_turn(self.id, &prompt, Some(&turn)) {
                            Ok(()) => {
                                dispatched = true;
                                if let Some(run) = lock(&self.shared.live).get_mut(self.id) {
                                    run.turn_id = Some(self.id.to_owned());
                                }
                                if let Some(record) = lock(&self.shared.records).get_mut(self.id) {
                                    record.dispatched();
                                }
                            }
                            Err(error) => {
                                if let Some(record) = lock(&self.shared.records).get_mut(self.id) {
                                    record.failed_with(&error);
                                }
                                sink.finish(SubagentRunStatus::Failed);
                            }
                        }
                    }
                }
                follow_run(self.shared, self.id, tile, self.emit);
                Some(handle)
            }
            Err(error) => {
                if self.revoked.load(Ordering::Acquire) {
                    sink.finish(SubagentRunStatus::Cancelled);
                }
                self.fail(&sink, &error);
                None
            }
        };
        let retry = next.is_some()
            && !self.stopped()
            && lock(&self.shared.live).get(self.id).is_some_and(|run| {
                !run.cancelled
                    && run.outcome == Some(SubagentRunStatus::Failed)
                    && (retry_any || !dispatched)
            });
        if retry {
            tile.abandon().into_iter().for_each(self.emit);
        } else {
            finish_tile(self.shared, self.id, tile, self.emit);
        }
        if let Some(handle) = handle {
            self.close(&*handle, !retry);
        }
        drop(slot);
        let mut live = lock(&self.shared.live);
        let Some(run) = live.get_mut(self.id) else {
            return false;
        };
        if run.session.is_none() {
            run.session = run.handle.as_ref().and_then(|handle| handle.session_id());
        }
        if !retry || run.cancelled {
            return false;
        }
        run.next_attempt();
        if let Some(record) = lock(&self.shared.records).get_mut(self.id) {
            record.close_attempt();
        }
        drop(live);
        if let Some(next) = next {
            let note = format!("\n[The agent failed; trying {next}.]\n");
            let _ = self.shared.registry.append_transcript(self.id, &note);
            if let Some(record) = lock(&self.shared.records).get_mut(self.id) {
                record.note(&note);
            }
        }
        true
    }

    /// Whether the agent opened another session than the one to continue, so
    /// it does not know what came before.
    fn lost_session(&self, resume: Option<&str>) -> bool {
        resume.is_some_and(|resume| {
            lock(&self.shared.live)
                .get(self.id)
                .and_then(|run| run.session.as_deref())
                .is_some_and(|session| session != resume)
        })
    }

    /// End an attempt the agent never received.
    fn fail(&self, sink: &RunSink, error: &str) {
        let _ = self.shared.registry.append_transcript(self.id, error);
        if let Some(record) = lock(&self.shared.records).get_mut(self.id) {
            record.note(error);
            record.failed_with(error);
        }
        sink.finish(SubagentRunStatus::Failed);
    }

    /// Closing can join the provider event reader, so never close from a
    /// callback.
    fn close(&self, handle: &dyn ProviderSessionHandle, last: bool) {
        close_until_confirmed(self.shared, self.id, last, || handle.close());
    }
}

/// Ask until the child's process is confirmed gone, which an executor can take
/// longer to tell than one close waits. The session stays in custody meanwhile,
/// but its `last` attempt has an outcome that the parent need not wait for.
fn close_until_confirmed(
    shared: &Shared,
    id: &str,
    last: bool,
    mut close: impl FnMut() -> Result<(), String>,
) {
    while let Err(error) = close() {
        eprintln!("[hostd] closing a helper session again: {error}");
        let mut live = lock(&shared.live);
        let outcome = live
            .get_mut(id)
            .map(|run| *run.outcome.get_or_insert(SubagentRunStatus::Failed));
        if last && let Some(outcome) = outcome {
            let _ = shared.registry.settle(id, outcome);
            shared.changed.notify_all();
        }
        // A cancellation asks again at once.
        let (mut live, _) = shared
            .changed
            .wait_timeout_while(live, CLOSE_RETRY, |live| {
                live.get(id).is_none_or(|run| !run.retry_close)
            })
            .unwrap_or_else(|e| e.into_inner());
        if let Some(run) = live.get_mut(id) {
            run.retry_close = false;
        }
    }
}

/// When a run must be looked at again without being woken. Only a follow-up
/// waiting for the interrupted turn to end is timed; a working run has no
/// lifetime limit.
fn wake_deadline(run: &RunState) -> Option<Instant> {
    run.follow_up
        .as_ref()
        .filter(|follow_up| !follow_up.drained)
        .map(|follow_up| follow_up.deadline)
}

/// Show the child's events in the parent until the attempt has an outcome.
fn follow_run(shared: &Shared, id: &str, tile: &mut RunTile, emit: &dyn Fn(Value)) {
    loop {
        let (events, done, follow_up) = {
            let mut live = lock(&shared.live);
            loop {
                let Some(run) = live.get_mut(id) else {
                    return;
                };
                let until = wake_deadline(run);
                if until.is_some_and(|until| until <= Instant::now()) {
                    run.outcome.get_or_insert(SubagentRunStatus::Failed);
                }
                let drained = run.follow_up.as_ref().is_some_and(|f| f.drained);
                if run.outcome.is_some() || !run.outbox.is_empty() || drained {
                    let next = (drained && run.outcome.is_none())
                        .then(|| run.follow_up.take())
                        .flatten()
                        .and_then(|f| {
                            Some((f.prompt, run.handle.clone()?, Arc::clone(&run.start_gate)))
                        });
                    break (std::mem::take(&mut run.outbox), run.outcome.is_some(), next);
                }
                live = match until {
                    Some(until) => {
                        let remaining = until.saturating_duration_since(Instant::now());
                        shared
                            .changed
                            .wait_timeout(live, remaining)
                            .unwrap_or_else(|e| e.into_inner())
                            .0
                    }
                    None => shared.changed.wait(live).unwrap_or_else(|e| e.into_inner()),
                };
            }
        };
        // Delivered unlocked: the parent's session takes its own locks.
        for event in events {
            tile.forward(event).into_iter().for_each(emit);
        }
        if done {
            return;
        }
        if let Some((prompt, handle, gate)) = follow_up {
            let _gate = lock(&gate);
            let turn_id = Uuid::new_v4().to_string();
            let turn = {
                let live = lock(&shared.live);
                let Some(run) = live.get(id).filter(|run| run.outcome.is_none()) else {
                    continue;
                };
                run.turn.clone()
            };
            let started = handle.start_turn(&turn_id, &prompt, Some(&turn));
            if let Some(run) = lock(&shared.live).get_mut(id) {
                match started {
                    Ok(()) => run.turn_id = Some(turn_id),
                    Err(_) => {
                        run.outcome.get_or_insert(SubagentRunStatus::Failed);
                    }
                }
            }
        }
    }
}

fn finish_tile(shared: &Shared, id: &str, tile: &mut RunTile, emit: &dyn Fn(Value)) {
    let status = lock(&shared.live)
        .get_mut(id)
        .and_then(|run| {
            run.requests.clear();
            run.outcome
        })
        .unwrap_or(SubagentRunStatus::Failed);
    let result = shared
        .registry
        .run_tail(id, 16_000)
        .map(|run| run.transcript_tail().to_owned())
        .unwrap_or_default();
    tile.finished(status, &result).into_iter().for_each(emit);
}

fn cancel_run(shared: &Shared, id: &str) {
    let gate = lock(&shared.live)
        .get(id)
        .map(|run| Arc::clone(&run.start_gate));
    let Some(gate) = gate else {
        return;
    };
    let _gate = lock(&gate);
    let mut live = lock(&shared.live);
    if let Some(run) = live.get_mut(id) {
        run.outcome.get_or_insert(SubagentRunStatus::Cancelled);
        run.cancelled = true;
        run.retry_close = true;
        shared.changed.notify_all();
    }
}

fn cancel_grant_runs(shared: &Shared, revoked: &Arc<AtomicBool>) {
    let ids: Vec<_> = lock(&shared.live)
        .iter()
        .filter(|(_, run)| Arc::ptr_eq(&run.revoked, revoked))
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        cancel_run(shared, &id);
    }
}

fn cap_runs(shared: &Shared, parent: &str, level: Access) {
    let ids: Vec<_> = lock(&shared.live)
        .iter()
        .filter(|(_, run)| run.parent == parent && run.access > level)
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        cancel_run(shared, &id);
    }
}

fn finish_worker(shared: &Shared, id: &str) {
    let mut live = lock(&shared.live);
    let run = live.remove(id);
    let status = run
        .as_ref()
        .and_then(|run| run.outcome)
        .unwrap_or(SubagentRunStatus::Failed);
    let _ = shared.registry.settle(id, status);
    // A follow-up that never reached the agent leaves the session to try again.
    if status == SubagentRunStatus::Failed
        && let Some((from, earlier)) = run.as_ref().and_then(|run| run.continues.clone())
        && !lock(&shared.records)
            .get(id)
            .is_some_and(RunRecord::was_dispatched)
    {
        let mut finished = lock(&shared.finished);
        if let Some(record) = lock(&shared.records).get_mut(&from) {
            record.continued_by = None;
            finished.insert(from, earlier);
        }
    }
    if status == SubagentRunStatus::Completed
        && let Some(run) = run
        && let (Some(session), Some(agent)) = (run.session, run.agent)
    {
        let kept: BTreeSet<String> = shared
            .registry
            .summaries_for_parent(&run.parent)
            .into_iter()
            .map(|summary| summary.run_id)
            .collect();
        let spec = lock(&shared.records)
            .get(id)
            .map(|record| record.spec.clone())
            .unwrap_or_default();
        let mut finished = lock(&shared.finished);
        finished.retain(|id, other| other.parent != run.parent || kept.contains(id));
        finished.insert(
            id.to_owned(),
            Finished {
                parent: run.parent,
                agent,
                label: run.label,
                session,
                spec,
            },
        );
    }
    shared.changed.notify_all();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wsl_delegation_uses_only_the_matching_trusted_distribution() {
        let location = json!({"kind":"wsl", "distro":"Ubuntu"});
        assert_eq!(wsl_distro(&location, &json!({})).as_deref(), Some("Ubuntu"));
        assert_eq!(
            wsl_distro(
                &json!({}),
                &json!({"executionEnvironment":{"kind":"wsl","distro":"Ubuntu"}})
            )
            .as_deref(),
            Some("Ubuntu")
        );
        assert!(
            wsl_distro(
                &location,
                &json!({"executionEnvironment":{"kind":"wsl","distro":"Debian"}})
            )
            .is_none()
        );
        assert!(wsl_distro(&json!({"kind":"wsl","distro":"--invalid"}), &json!({})).is_none());
    }

    #[test]
    fn sink_rejects_foreign_and_late_events_and_settles_after_retirement() {
        let registry = Arc::new(SubagentRegistry::default());
        assert!(
            registry
                .register("parent", "run", "child", "review")
                .is_ok()
        );
        let shared = Arc::new(Shared {
            registry: Arc::clone(&registry),
            live: Mutex::new(HashMap::from([(
                "run".into(),
                RunState::new("parent", Access::Ask, Arc::new(AtomicBool::new(false))),
            )])),
            finished: Mutex::new(HashMap::new()),
            lent: Mutex::default(),
            records: Mutex::default(),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
        });
        let sink = RunSink {
            shared: Arc::clone(&shared),
            run_id: "run".into(),
            child_id: "child".into(),
            attempt: 0,
        };
        for (thread, delta) in [("other", "ignored"), ("child", "answer")] {
            sink.on_runtime_event(json!({"type":"content.delta", "threadId":thread, "stream":"assistant_text", "delta":delta}));
        }
        sink.on_runtime_event(
            json!({"type":"turn.completed", "threadId":"child", "state":"completed"}),
        );
        sink.on_runtime_event(json!({"type":"content.delta", "threadId":"child", "stream":"assistant_text", "delta":"late"}));
        let run = registry.run("run");
        assert_eq!(
            run.as_ref().map(|run| run.status()),
            Some(SubagentRunStatus::Running)
        );
        assert_eq!(
            run.as_ref().map(|run| run.transcript_tail()),
            Some("answer")
        );
        finish_worker(&shared, "run");
        assert_eq!(
            registry.run("run").map(|run| run.status()),
            Some(SubagentRunStatus::Completed)
        );
    }

    #[test]
    fn cancellation_only_targets_the_matching_grant_generation() {
        let grant = Arc::new(AtomicBool::new(false));
        let other = Arc::new(AtomicBool::new(false));
        let shared = Shared {
            registry: Arc::new(SubagentRegistry::default()),
            live: Mutex::new(HashMap::from([
                (
                    "a".into(),
                    RunState::new("parent", Access::Ask, Arc::clone(&grant)),
                ),
                (
                    "b".into(),
                    RunState::new("parent", Access::Ask, Arc::clone(&other)),
                ),
            ])),
            finished: Mutex::new(HashMap::new()),
            lent: Mutex::default(),
            records: Mutex::default(),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
        };
        cancel_grant_runs(&shared, &grant);
        assert!(!grant.load(Ordering::Acquire));
        let live = lock(&shared.live);
        assert_eq!(live["a"].outcome, Some(SubagentRunStatus::Cancelled));
        assert_eq!(live["b"].outcome, None);
        assert!(!live["b"].retry_close);
    }

    #[test]
    fn an_unconfirmed_close_is_asked_again_and_keeps_the_answer() {
        for last in [true, false] {
            let registry = Arc::new(SubagentRegistry::default());
            assert!(registry.register("parent", "run", "child", "task").is_ok());
            let mut run = RunState::new("parent", Access::Ask, Arc::default());
            run.outcome = Some(SubagentRunStatus::Completed);
            let shared = Shared {
                registry: Arc::clone(&registry),
                live: Mutex::new(HashMap::from([("run".into(), run)])),
                finished: Mutex::new(HashMap::new()),
                lent: Mutex::default(),
                records: Mutex::default(),
                changed: Condvar::new(),
                stopping: AtomicBool::new(false),
            };
            let mut shown = Vec::new();
            close_until_confirmed(&shared, "run", last, || {
                shown.push(registry.run("run").map(|run| run.status()));
                if shown.len() == 1 {
                    Err("Provider process retirement was not confirmed.".into())
                } else {
                    Ok(())
                }
            });
            assert_eq!(shown.len(), 2);
            // The parent has the answer before the process is gone, unless
            // another attempt follows.
            assert_eq!(shown[1] == Some(SubagentRunStatus::Completed), last);
            assert_eq!(
                lock(&shared.live)["run"].outcome,
                Some(SubagentRunStatus::Completed)
            );
        }
    }

    #[test]
    fn narrowing_the_parent_stops_only_its_children_that_now_exceed_it() {
        let registry = Arc::new(SubagentRegistry::default());
        let state =
            |parent: &str, access| RunState::new(parent, access, Arc::new(AtomicBool::new(false)));
        let shared = Arc::new(Shared {
            registry: Arc::clone(&registry),
            live: Mutex::new(HashMap::from([
                ("full".into(), state("a", Access::Full)),
                ("reader".into(), state("a", Access::ReadOnly)),
                ("other".into(), state("b", Access::Full)),
            ])),
            finished: Mutex::new(HashMap::new()),
            lent: Mutex::default(),
            records: Mutex::default(),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
        });
        cap_runs(&shared, "a", Access::Ask);
        let live = lock(&shared.live);
        assert_eq!(live["full"].outcome, Some(SubagentRunStatus::Cancelled));
        assert_eq!(live["reader"].outcome, None);
        assert_eq!(live["other"].outcome, None);
    }

    #[test]
    fn only_a_draining_follow_up_puts_a_deadline_on_a_run() {
        let mut run = RunState::new("parent", Access::Ask, Arc::new(AtomicBool::new(false)));
        assert_eq!(wake_deadline(&run), None);
        let deadline = Instant::now() + Duration::from_secs(30);
        run.follow_up = Some(FollowUp {
            prompt: "try again".into(),
            deadline,
            drained: false,
        });
        assert_eq!(wake_deadline(&run), Some(deadline));
        run.follow_up.iter_mut().for_each(|f| f.drained = true);
        assert_eq!(wake_deadline(&run), None);
    }

    #[test]
    fn an_interrupted_turns_end_is_not_the_end_of_a_corrected_run() {
        let registry = Arc::new(SubagentRegistry::default());
        assert!(
            registry
                .register("parent", "run", "child", "review")
                .is_ok()
        );
        let mut state = RunState::new("parent", Access::Ask, Arc::new(AtomicBool::new(false)));
        state.follow_up = Some(FollowUp {
            prompt: "try again".into(),
            deadline: Instant::now() + Duration::from_secs(30),
            drained: false,
        });
        let shared = Arc::new(Shared {
            registry,
            live: Mutex::new(HashMap::from([("run".into(), state)])),
            finished: Mutex::new(HashMap::new()),
            lent: Mutex::default(),
            records: Mutex::default(),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
        });
        let sink = RunSink {
            shared: Arc::clone(&shared),
            run_id: "run".into(),
            child_id: "child".into(),
            attempt: 0,
        };
        let ended = json!({"type":"turn.completed","threadId":"child","state":"interrupted"});
        sink.on_runtime_event(ended.clone());
        {
            let live = lock(&shared.live);
            assert_eq!(live["run"].outcome, None);
            assert!(live["run"].follow_up.as_ref().is_some_and(|f| f.drained));
        }
        sink.on_runtime_event(ended);
        assert_eq!(
            lock(&shared.live)["run"].outcome,
            Some(SubagentRunStatus::Cancelled)
        );
    }

    #[test]
    fn a_waiting_child_is_shown_to_its_parent_and_answered_only_by_it() {
        let registry = Arc::new(SubagentRegistry::default());
        assert!(
            registry
                .register("parent", "run", "child", "review")
                .is_ok()
        );
        let shared = Arc::new(Shared {
            registry,
            live: Mutex::new(HashMap::from([(
                "run".into(),
                RunState::new("parent", Access::Ask, Arc::new(AtomicBool::new(false))),
            )])),
            finished: Mutex::new(HashMap::new()),
            lent: Mutex::default(),
            records: Mutex::default(),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
        });
        let sink = RunSink {
            shared: Arc::clone(&shared),
            run_id: "run".into(),
            child_id: "child".into(),
            attempt: 0,
        };
        sink.on_runtime_event(json!({"type":"request.opened","threadId":"child","requestId":"r1"}));
        assert_eq!(lock(&shared.live)["run"].requests.len(), 1);
        sink.on_runtime_event(
            json!({"type":"turn.completed","threadId":"child","state":"completed"}),
        );
        let mut tile = RunTile::new("parent", "run", "review", "helper");
        let shown = Mutex::new(Vec::new());
        let emit = |event: Value| lock(&shown).push(event);
        follow_run(&shared, "run", &mut tile, &emit);
        finish_tile(&shared, "run", &mut tile, &emit);
        let shown = lock(&shown);
        assert_eq!(shown[0]["requestId"], "run::r1");
        assert_eq!(shown[1]["type"], "request.resolved");
        assert_eq!(shown[1]["outcome"], "cancelled");
        assert_eq!(shown[2]["payload"]["crossagentStatus"], "completed");
        assert!(lock(&shared.live)["run"].requests.is_empty());
    }
}
