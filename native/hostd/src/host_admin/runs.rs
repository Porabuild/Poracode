//! Controlled CLI runs. A run is prepared, started by a request the caller holds
//! open until it ends, read in bounded pages and then retired. Its thread and
//! history stay like any other session.

use std::collections::VecDeque;
use std::sync::MutexGuard;

use super::*;
use crate::native_supervisor::sessions::CONTROLLED_THREAD_REQUEST_VERSION;

mod attachments;
mod events;
mod lifecycle;
mod repositories;
mod selection;
#[cfg(test)]
mod tests;

use events::{Outcome, Stream};
use selection::{Requested, Selection};

const MAX_RUNS: usize = 4;
const MAX_RETIRED: usize = 64;
/// How long an unused or finished run is kept for a caller that stopped asking.
const IDLE_LEASE: Duration = Duration::from_secs(120);

const SHUTTING_DOWN: &str = "CLI runs are shutting down.";
const UNKNOWN_RUN: &str = "Unknown or expired CLI run. No other session was changed.";
const UNKNOWN_INTERACTIVE: &str = "Unknown interactive CLI run. No other session was changed.";
const NOT_PENDING: &str = "This request is no longer pending. No answer was replayed.";

#[derive(Default)]
pub(super) struct Runs {
    registry: Mutex<Registry>,
}

#[derive(Default)]
struct Registry {
    jobs: HashMap<String, Arc<Run>>,
    /// Identities of cancelled runs, so that cancelling again still succeeds.
    retired: VecDeque<(String, Value)>,
    preparations: usize,
    closed: bool,
}

struct Run {
    id: String,
    thread_id: String,
    prompt: String,
    selection: Selection,
    files: Vec<attachments::Source>,
    state: Mutex<State>,
    changed: Condvar,
    /// Held for one retirement at a time.
    retiring: Mutex<()>,
}

struct State {
    stream: Stream,
    /// `[{ repositoryId, baseBranch? }]` for a run in its own thread folder.
    repositories: Option<Value>,
    started: bool,
    reservation: Reservation,
    result: Option<Value>,
    cursor: u64,
    last_read: Instant,
}

/// The supervisor's custody of the thread on behalf of this run.
#[derive(Clone)]
enum Reservation {
    None,
    Requested,
    Held(String),
    Released,
}

impl Run {
    fn state(&self) -> MutexGuard<'_, State> {
        lock_mutex(&self.state)
    }

    fn metadata(&self, state: &State) -> Value {
        let version = if state.stream.tool_events {
            HOST_RUN_TOOL_EVENT_FORMAT_VERSION
        } else {
            HOST_RUN_FORMAT_VERSION
        };
        json!({
            "formatVersion": version,
            "scope": "controlled-run",
            "runId": self.id,
            "threadId": self.thread_id,
        })
    }

    fn stop(&self, outcome: Outcome, error: &str) {
        let mut state = self.state();
        if state.result.is_none() {
            state.stream.stop(outcome, Some(error));
        }
        self.changed.notify_all();
    }
}

impl Runs {
    /// Stop every run. Their held start requests retire them.
    pub(super) fn close(&self) -> Vec<String> {
        let mut registry = lock_mutex(&self.registry);
        registry.closed = true;
        registry
            .jobs
            .values()
            .map(|run| {
                run.stop(Outcome::Cancelled, "The server is shutting down.");
                run.id.clone()
            })
            .collect()
    }

    fn get(&self, run_id: &str) -> Option<Arc<Run>> {
        lock_mutex(&self.registry).jobs.get(run_id).cloned()
    }

    fn closed(&self) -> bool {
        lock_mutex(&self.registry).closed
    }

    fn prune(&self) {
        lock_mutex(&self.registry).jobs.retain(|_, run| {
            let state = run.state();
            let settled = match &state.result {
                Some(result) => result["retirementConfirmed"] == true,
                None => !state.started,
            };
            !settled || state.last_read.elapsed() < IDLE_LEASE
        });
    }
}

/// One of the four places for a run, held while it is being prepared.
struct Preparation<'a>(&'a Runs);

impl Drop for Preparation<'_> {
    fn drop(&mut self) {
        lock_mutex(&self.0.registry).preparations -= 1;
    }
}

impl HostAdminService {
    pub(super) fn handle_run_options(&self, command: &Map<String, Value>) -> Result<Value, String> {
        self.open_runs()?;
        let project_id = req_nonempty_str(command, "projectId", 200)?;
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let variant = opt_str(command, "runtimeVariant");
        let target = self.run_target(
            project_id,
            agent_kind,
            opt_str(command, "wslDistro"),
            None,
            variant,
        )?;
        Ok(target.options_reply(project_id, agent_kind, variant.is_some()))
    }

    fn open_runs(&self) -> Result<(), String> {
        if self.runs.closed() {
            return Err(SHUTTING_DOWN.to_owned());
        }
        self.runs.prune();
        Ok(())
    }

    fn reserve_run_place(&self) -> Result<Preparation<'_>, String> {
        self.open_runs()?;
        let mut registry = lock_mutex(&self.runs.registry);
        if registry.jobs.len() + registry.preparations >= MAX_RUNS {
            return Err(
                "Four CLI runs are already reserved. Cancel an unused run or finish an active run."
                    .to_owned(),
            );
        }
        registry.preparations += 1;
        Ok(Preparation(&self.runs))
    }

    /// `run-prepare` and `run-files-prepare`.
    pub(super) fn handle_run_prepare(
        &self,
        command: &Map<String, Value>,
        with_files: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let project_id = req_nonempty_str(command, "projectId", 200)?;
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let model = req_nonempty_str(command, "model", 256)?;
        let prompt = req_run_prompt(command)?;
        let _place = self.reserve_run_place()?;
        let files = if with_files {
            attachments::inspect(command.get("files"))?
        } else {
            Vec::new()
        };
        let target = self.run_target(
            project_id,
            agent_kind,
            opt_str(command, "wslDistro"),
            None,
            opt_str(command, "runtimeVariant"),
        )?;
        let selection = self.run_selection(
            project_id,
            target,
            &Requested {
                model,
                effort: opt_str(command, "effort"),
                approval_policy: opt_str(command, "approvalPolicy"),
                sandbox_mode: opt_str(command, "sandboxMode"),
            },
        )?;
        is_active()?;
        self.register_run(Uuid::new_v4().to_string(), prompt, selection, files)
    }

    /// `run-resume-prepare` and `run-resume-files-prepare`.
    pub(super) fn handle_run_resume_prepare(
        &self,
        command: &Map<String, Value>,
        with_files: bool,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let prompt = req_run_prompt(command)?;
        let _place = self.reserve_run_place()?;
        let files = if with_files {
            attachments::inspect(command.get("files"))?
        } else {
            Vec::new()
        };
        let selection = self.resume_selection(thread_id)?;
        is_active()?;
        self.register_run(thread_id.to_owned(), prompt, selection, files)
    }

    fn register_run(
        &self,
        thread_id: String,
        prompt: String,
        selection: Selection,
        files: Vec<attachments::Source>,
    ) -> Result<Value, String> {
        let run = Arc::new(Run {
            id: Uuid::new_v4().to_string(),
            thread_id,
            prompt,
            selection,
            files,
            state: Mutex::new(State {
                stream: Stream::default(),
                repositories: None,
                started: false,
                reservation: Reservation::None,
                result: None,
                cursor: 0,
                last_read: Instant::now(),
            }),
            changed: Condvar::new(),
            retiring: Mutex::new(()),
        });
        let metadata = run.metadata(&run.state());
        let mut registry = lock_mutex(&self.runs.registry);
        if registry.closed {
            return Err(SHUTTING_DOWN.to_owned());
        }
        registry.jobs.insert(run.id.clone(), run);
        Ok(metadata)
    }

    /// `run-directory-options`, `run-directory-prepare` and its files form:
    /// register the directory, then do the same for that project.
    pub(super) fn handle_run_directory(
        &self,
        action: &str,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let directory = req_nonempty_str(command, "directory", 32_768)?;
        if derive_location_from_path(directory)["kind"] == "wsl" {
            return Err(
                "Controlled directory runs in WSL are not qualified for joined cancellation. Use the selected distro's supported terminal workflow; no project was registered or native fallback attempted."
                    .to_owned(),
            );
        }
        let added = self.register_run_directory(directory)?;
        let mut inner = command.clone();
        inner.remove("directory");
        inner.insert("projectId".to_owned(), added["project"]["id"].clone());
        let mut reply = json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-directory-run",
            "project": added["project"],
            "created": added["created"],
        });
        if action == "run-directory-options" {
            reply["options"] = self.handle_run_options(&inner)?;
        } else {
            let with_files = action == "run-directory-files-prepare";
            reply["run"] = self.handle_run_prepare(&inner, with_files, is_active)?;
        }
        Ok(reply)
    }

    fn register_run_directory(&self, directory: &str) -> Result<Value, String> {
        let mut add = Map::new();
        add.insert("action".to_owned(), json!("projects-add"));
        add.insert("path".to_owned(), json!(directory));
        let added = self.handle_projects_add(&add)?;
        if added["project"]["disabled"] == true {
            return Err(
                "The project at this directory is disabled. Enable it explicitly before running."
                    .to_owned(),
            );
        }
        Ok(added)
    }

    fn prepare_inner_run(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<(Value, bool), String> {
        let inner = command
            .get("command")
            .and_then(Value::as_object)
            .ok_or_else(|| "Missing run preparation command.".to_owned())?;
        let action = req_nonempty_str(inner, "action", 64)?;
        let directory = action.starts_with("run-directory-");
        let reply = match action {
            "run-interactive-prepare" => {
                return self
                    .handle_run_interactive_prepare(inner, is_active)
                    .map(|reply| {
                        let directory = !reply["run"].is_null();
                        (reply, directory)
                    });
            }
            "run-tool-events-prepare" => {
                return self
                    .handle_run_tool_events_prepare(inner, is_active)
                    .map(|reply| {
                        let directory = !reply["run"].is_null();
                        (reply, directory)
                    });
            }
            "run-prepare" => self.handle_run_prepare(inner, false, is_active)?,
            "run-files-prepare" => self.handle_run_prepare(inner, true, is_active)?,
            "run-resume-prepare" => self.handle_run_resume_prepare(inner, false, is_active)?,
            "run-resume-files-prepare" => self.handle_run_resume_prepare(inner, true, is_active)?,
            "run-directory-prepare" | "run-directory-files-prepare" => {
                self.handle_run_directory(action, inner, is_active)?
            }
            other => return Err(format!("Unsupported run preparation '{other}'.")),
        };
        Ok((reply, directory))
    }

    pub(super) fn handle_run_interactive_prepare(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let (reply, directory) = self.prepare_inner_run(command, is_active)?;
        let metadata = if directory { &reply["run"] } else { &reply };
        self.configure_run(
            metadata,
            "The prepared interactive run is no longer available. No run was started.",
            |state| state.stream.interactive = true,
        )?;
        Ok(reply)
    }

    pub(super) fn handle_run_tool_events_prepare(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let (mut reply, directory) = self.prepare_inner_run(command, is_active)?;
        let metadata = if directory {
            &mut reply["run"]
        } else {
            &mut reply
        };
        self.configure_run(
            metadata,
            "The prepared CLI run is no longer available. No run was started.",
            |state| state.stream.tool_events = true,
        )?;
        metadata["formatVersion"] = json!(HOST_RUN_TOOL_EVENT_FORMAT_VERSION);
        Ok(reply)
    }

    fn configure_run(
        &self,
        metadata: &Value,
        gone: &str,
        configure: impl FnOnce(&mut State),
    ) -> Result<(), String> {
        let run = self
            .runs
            .get(metadata["runId"].as_str().unwrap_or_default())
            .ok_or_else(|| gone.to_owned())?;
        let mut state = run.state();
        if state.started || state.stream.stopped() {
            return Err(gone.to_owned());
        }
        configure(&mut state);
        Ok(())
    }

    pub(super) fn handle_run_read(&self, command: &Map<String, Value>) -> Result<Value, String> {
        self.open_runs()?;
        let run_id = req_nonempty_str(command, "runId", 64)?;
        let cursor = command
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative run cursor.".to_owned())?;
        let run = self
            .runs
            .get(run_id)
            .ok_or_else(|| UNKNOWN_RUN.to_owned())?;
        let mut state = run.state();
        state.last_read = Instant::now();
        if cursor != state.cursor {
            return Err(
                "CLI output cursor mismatch. Output was not replayed or discarded.".to_owned(),
            );
        }
        let page = state.stream.take_page();
        state.cursor += page.len() as u64;
        let mut reply = run.metadata(&state);
        reply["cursor"] = json!(cursor);
        reply["nextCursor"] = json!(state.cursor);
        reply["events"] = Value::Array(page);
        reply["finished"] = json!(state.result.is_some() && state.stream.drained());
        Ok(reply)
    }

    pub(super) fn handle_run_cancel(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let run_id = req_nonempty_str(command, "runId", 64)?;
        let Some(run) = self.runs.get(run_id) else {
            let mut reply = lock_mutex(&self.runs.registry)
                .retired
                .iter()
                .find(|(id, _)| id == run_id)
                .map(|(_, metadata)| metadata.clone())
                .ok_or_else(|| UNKNOWN_RUN.to_owned())?;
            reply["retired"] = json!(true);
            return Ok(reply);
        };
        run.stop(Outcome::Cancelled, "The CLI caller cancelled this run.");
        self.retire_run(&run)?;
        // The held start request owns the last events and the history flush.
        let mut state = run.state();
        while state.started && state.result.is_none() {
            is_active()?;
            state = run
                .changed
                .wait_timeout(state, Duration::from_millis(100))
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        state.last_read = Instant::now();
        let mut reply = run.metadata(&state);
        let finished = !state.started || state.stream.drained();
        drop(state);
        if finished {
            let mut registry = lock_mutex(&self.runs.registry);
            registry.jobs.remove(run_id);
            registry
                .retired
                .push_back((run_id.to_owned(), reply.clone()));
            while registry.retired.len() > MAX_RETIRED {
                registry.retired.pop_front();
            }
        }
        reply["retired"] = json!(true);
        Ok(reply)
    }

    fn interactive_run(&self, run_id: &str) -> Result<Arc<Run>, String> {
        let run = self
            .runs
            .get(run_id)
            .filter(|_| !self.runs.closed())
            .filter(|run| run.state().stream.interactive)
            .ok_or_else(|| UNKNOWN_INTERACTIVE.to_owned())?;
        run.state().last_read = Instant::now();
        Ok(run)
    }

    pub(super) fn handle_run_request_read(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let run = self.interactive_run(req_nonempty_str(command, "runId", 64)?)?;
        let unread = {
            let state = run.state();
            match (&state.reservation, state.stream.requests.first()) {
                (Reservation::Held(operation), Some(pending))
                    if !state.stream.stopped() && pending.supervisor_token.is_none() =>
                {
                    Some((
                        operation.clone(),
                        pending.request_id.clone(),
                        pending.token.clone(),
                    ))
                }
                _ => None,
            }
        };
        if let Some((operation, request_id, token)) = unread {
            self.bind_pending_request(&run, &operation, &request_id, &token)?;
        }
        let state = run.state();
        let request = state
            .stream
            .requests
            .first()
            .filter(|pending| !state.stream.stopped() && pending.supervisor_token.is_some())
            .map_or(Value::Null, |pending| pending.public.clone());
        let mut reply = run.metadata(&state);
        reply["request"] = request;
        Ok(reply)
    }

    /// Read the request from the supervisor once and keep its token, so that a
    /// later read can never retarget an answer already on the screen.
    fn bind_pending_request(
        &self,
        run: &Run,
        operation: &str,
        request_id: &str,
        token: &str,
    ) -> Result<(), String> {
        let reply = self.call_bridge(
            "controlledThreadRequest",
            json!({
                "version": CONTROLLED_THREAD_REQUEST_VERSION,
                "action": "read",
                "operationId": operation,
                "threadId": run.thread_id,
                "requestId": request_id,
            }),
        )?;
        if reply["state"] != "read"
            || reply["operationId"] != operation
            || reply["threadId"] != run.thread_id.as_str()
        {
            return Err("The supervisor did not confirm this run's pending request.".to_owned());
        }
        let request = &reply["request"];
        if request.is_null() {
            return Ok(());
        }
        let request_type = request["requestType"].as_str().unwrap_or_default();
        let public = events::public_request(token, request_type, &request["payload"]);
        let mut state = run.state();
        if state.stream.stopped() {
            return Ok(());
        }
        let Some(public) = public else {
            state.stream.stop(
                Outcome::Blocked,
                Some(
                    "The current request requires review or authentication in a client. No answer was submitted.",
                ),
            );
            return Ok(());
        };
        if let Some(pending) = state
            .stream
            .requests
            .iter_mut()
            .find(|pending| pending.token == token && pending.supervisor_token.is_none())
        {
            pending.supervisor_token = request["requestToken"].as_str().map(str::to_owned);
            pending.public = public;
        }
        Ok(())
    }

    pub(super) fn handle_run_request_respond(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let run = self.interactive_run(req_nonempty_str(command, "runId", 64)?)?;
        let token = req_nonempty_str(command, "requestToken", 64)?;
        let response = command
            .get("response")
            .ok_or_else(|| "Missing run response payload.".to_owned())?;
        if response.to_string().len() > HOST_RUN_REQUEST_BYTES {
            return Err("The run response exceeds 24 KiB.".to_owned());
        }
        let (operation, request_id, supervisor_token) = {
            let mut state = run.state();
            let Reservation::Held(operation) = state.reservation.clone() else {
                return Err(NOT_PENDING.to_owned());
            };
            if !state.stream.observing || state.stream.stopped() {
                return Err(NOT_PENDING.to_owned());
            }
            let pending = state
                .stream
                .requests
                .iter_mut()
                .find(|pending| pending.token == token && !pending.responding)
                .ok_or_else(|| NOT_PENDING.to_owned())?;
            let supervisor_token = pending
                .supervisor_token
                .clone()
                .ok_or_else(|| NOT_PENDING.to_owned())?;
            is_active()?;
            pending.responding = true;
            (operation, pending.request_id.clone(), supervisor_token)
        };
        let answered = self
            .call_bridge(
                "controlledThreadRequest",
                json!({
                    "version": CONTROLLED_THREAD_REQUEST_VERSION,
                    "action": "respond",
                    "operationId": operation,
                    "threadId": run.thread_id,
                    "requestId": request_id,
                    "requestToken": supervisor_token,
                    "response": response,
                }),
            )
            .and_then(|reply| {
                if reply["state"] == "responded" && reply["operationId"] == operation.as_str() {
                    Ok(())
                } else {
                    Err("The supervisor did not confirm this run's request response.".to_owned())
                }
            });
        if let Err(error) = answered {
            run.stop(
                Outcome::Failed,
                "The request response was not confirmed; it was not replayed.",
            );
            return Err(error);
        }
        let mut state = run.state();
        if state
            .stream
            .reason()
            .is_some_and(|(outcome, _)| outcome != Outcome::Completed)
        {
            return Err(
                "The run was cancelled or finished while its response was pending. No completion was claimed."
                    .to_owned(),
            );
        }
        state.stream.answered(token);
        let mut reply = run.metadata(&state);
        reply["requestToken"] = json!(token);
        reply["responded"] = json!(true);
        Ok(reply)
    }
}

fn req_run_prompt(command: &Map<String, Value>) -> Result<String, String> {
    let prompt = command
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| prompt.encode_utf16().count() <= 16_384)
        .ok_or_else(|| "Run requires a prompt of at most 16384 characters.".to_owned())?;
    if prompt.trim().is_empty() || prompt.trim_start().starts_with('/') {
        return Err(
            "Run requires a plain prompt. Use an interactive client for slash commands.".to_owned(),
        );
    }
    Ok(prompt.to_owned())
}
