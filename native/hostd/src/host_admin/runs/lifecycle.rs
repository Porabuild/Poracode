//! Starting a run, following its thread until the turn settles and retiring it.
//! The start request is held open for all of it: its connection is the run's
//! lifetime.

use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::thread::ScopedJoinHandle;

use super::*;
use crate::native_supervisor::sessions::{
    CONTROLLED_THREAD_REQUEST_VERSION, THREAD_EXECUTION_CONTROL_VERSION,
    THREAD_EXECUTION_RESERVATION_VERSION,
};
use crate::native_supervisor::thread_folders::ThreadFolder;

const POLL: Duration = Duration::from_millis(100);
const CALLER_GONE: &str = "The CLI caller disconnected or cancelled this run.";
const RETIREMENT_UNCONFIRMED: &str =
    "CLI runtime retirement was not confirmed. Its owner and history were retained.";
const EVENTS_LOST: &str = "CLI output exceeded the bounded unread buffer. The run was stopped; retained history was not discarded.";

type LaunchCall<'scope> = ScopedJoinHandle<'scope, Result<Value, String>>;

impl HostAdminService {
    pub(in crate::host_admin) fn handle_run_start(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        self.open_runs()?;
        let run_id = req_nonempty_str(command, "runId", 64)?;
        let run = self
            .runs
            .get(run_id)
            .ok_or_else(|| UNKNOWN_RUN.to_owned())?;
        {
            let mut state = run.state();
            if state.started || state.stream.stopped() {
                return Err(
                    "This run was already submitted or cancelled. A provider was not launched again."
                        .to_owned(),
                );
            }
            state.started = true;
            state.last_read = Instant::now();
        }
        // Subscribed before the launch, so no event of the thread is missed.
        let (subscription, frames) = self.events.subscribe();
        let launched = self.launch_and_follow(&run, &frames, is_active);
        self.events.unsubscribe(&subscription);
        if let Err(error) = launched {
            let error = events::prefix(&redact_diagnostic_line(&error), 2_000);
            run.stop(Outcome::Failed, &error);
        }
        Ok(self.finish_run(&run))
    }

    fn launch_and_follow(
        &self,
        run: &Run,
        frames: &Receiver<(u64, String)>,
        is_active: ActiveGuard<'_>,
    ) -> Result<(), String> {
        // Checked again before every step with an effect.
        let admit = || {
            if is_active().is_err() {
                run.stop(Outcome::Cancelled, CALLER_GONE);
            }
            if run.state().stream.stopped() || self.runs.closed() {
                return Err("CLI run was cancelled before launch.".to_owned());
            }
            self.assert_run_selection(&run.selection)
        };
        admit()?;
        let operation = self.reserve_run_thread(run)?;
        admit()?;
        if run.state().stream.interactive {
            self.qualify_run_requests(run, &operation)?;
            admit()?;
        }
        let launch = self.prepare_run_launch(run, &admit)?;
        admit()?;
        run.state().stream.observing = true;
        self.publish_run_thread(&run.thread_id);
        let start = json!({
            "version": THREAD_EXECUTION_CONTROL_VERSION,
            "action": "start",
            "operationId": operation,
            "launch": launch,
        });
        std::thread::scope(|scope| {
            let call = std::thread::Builder::new()
                .name("cli-run-launch".to_owned())
                .spawn_scoped(scope, || self.call_bridge("controlThreadExecution", start))
                .map_err(|_| "CLI launch could not start.".to_owned())?;
            self.follow_run(run, frames, call, is_active)
        })
    }

    /// Apply the thread's events until something ends the run. The launch call
    /// may still be working while they arrive.
    fn follow_run(
        &self,
        run: &Run,
        frames: &Receiver<(u64, String)>,
        launch: LaunchCall<'_>,
        is_active: ActiveGuard<'_>,
    ) -> Result<(), String> {
        let mut launch = Some(launch);
        let mut ended_early = false;
        loop {
            match frames.recv_timeout(POLL) {
                Ok((_, frame)) => {
                    observe_frame(run, &frame);
                    while let Ok((_, frame)) = frames.try_recv() {
                        observe_frame(run, &frame);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                // The bus drops a subscriber that fell behind.
                Err(RecvTimeoutError::Disconnected) => {
                    run.stop(Outcome::Failed, EVENTS_LOST);
                    std::thread::sleep(POLL);
                }
            }
            if is_active().is_err() {
                run.stop(Outcome::Cancelled, CALLER_GONE);
            }
            if let Some(call) = launch.take_if(|call| call.is_finished()) {
                let reply = call.join().map_err(|_| "CLI launch failed.".to_owned())??;
                if reply["state"] != "started" && !run.state().stream.stopped() {
                    return Err("CLI launch did not confirm the selected run.".to_owned());
                }
            }
            if run.state().stream.stopped() {
                if launch.is_none() {
                    return Ok(());
                }
                // End a provider that is still starting, then wait for the call.
                if !ended_early {
                    ended_early = true;
                    let _ = self.retire_run(run);
                }
                continue;
            }
            // Bound first: the lock must not be held across the supervisor call.
            let settling = run.state().stream.settle_due();
            if let Some(revision) = settling {
                let idle = self
                    .call_bridge(
                        "readThreadBackgroundTasks",
                        json!({ "threadId": run.thread_id }),
                    )
                    .map(|tasks| tasks.as_array().is_some_and(Vec::is_empty));
                run.state().stream.settle(revision, idle);
            }
            run.changed.notify_all();
        }
    }

    /// Take the supervisor's custody of the thread. Resuming names the operation
    /// so that the saved session cannot be taken twice.
    fn reserve_run_thread(&self, run: &Run) -> Result<String, String> {
        let requested = run
            .selection
            .resume
            .is_some()
            .then(|| Uuid::new_v4().to_string());
        let mut payload = json!({
            "version": custody_version(run),
            "action": "prepare",
            "threadId": run.thread_id,
        });
        if let Some(operation) = &requested {
            payload["operationId"] = json!(operation);
        }
        run.state().reservation = Reservation::Requested;
        let reserved = self
            .call_bridge(custody_method(run), payload)
            .and_then(|reply| {
                reply["operationId"]
                    .as_str()
                    .filter(|operation| {
                        reply["state"] == "prepared"
                            && reply["threadId"] == run.thread_id.as_str()
                            && requested.as_deref().is_none_or(|id| id == *operation)
                    })
                    .map(str::to_owned)
                    .ok_or_else(|| {
                        "Supervisor returned a different run reservation. No launch was submitted."
                            .to_owned()
                    })
            });
        run.state().reservation = match &reserved {
            Ok(operation) => Reservation::Held(operation.clone()),
            Err(_) => Reservation::None,
        };
        run.changed.notify_all();
        reserved
    }

    fn qualify_run_requests(&self, run: &Run, operation: &str) -> Result<(), String> {
        let reply = self.call_bridge(
            "controlledThreadRequest",
            json!({
                "version": CONTROLLED_THREAD_REQUEST_VERSION,
                "action": "qualify",
                "operationId": operation,
                "threadId": run.thread_id,
            }),
        )?;
        if reply["state"] == "qualified" && reply["operationId"] == operation {
            Ok(())
        } else {
            Err("The supervisor did not qualify interactive request custody. No provider was launched.".to_owned())
        }
    }

    /// Save the thread of a new run, stage its files and describe the launch.
    fn prepare_run_launch(
        &self,
        run: &Run,
        admit: &dyn Fn() -> Result<(), String>,
    ) -> Result<Value, String> {
        let selection = &run.selection;
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": selection.project_id }))
            .map_err(|err| err.message)?;
        if project.is_null() {
            return Err("The run's project was removed. No provider was launched.".to_owned());
        }
        let thread = match &selection.resume {
            Some(saved) => saved.clone(),
            None => {
                let folder = self.make_run_folder(run)?;
                let thread = self
                    .create_run_thread(run, folder.as_ref())
                    .map_err(|error| self.remove_run_folder(run, folder.as_ref(), error))?;
                self.start_run_setups(&project, folder.as_ref());
                thread
            }
        };
        let mut launch = json!({
            "threadId": run.thread_id,
            "projectId": selection.project_id,
            "projectLocation":
                crate::worktree_location::thread_location(&project["location"], &thread),
            "agentKind": selection.agent_kind,
            "config": selection.config,
            "prompt": run.prompt,
            "initialSize": { "cols": 120, "rows": 30 },
            "presentationMode": "gui",
        });
        if let Some(id) = &selection.instance_id {
            launch["agentInstanceId"] = json!(id);
        }
        if let Some(saved) = &selection.resume {
            launch["sessionRef"] = saved["sessionRef"].clone();
        }
        if !run.files.is_empty() {
            admit()?;
            launch["segments"] = Value::Array(attachments::attach(
                &run.files,
                &self.config.base_dir.join("attachments"),
                &run.thread_id,
                &run.prompt,
                admit,
            )?);
        }
        Ok(launch)
    }

    fn create_run_thread(&self, run: &Run, folder: Option<&ThreadFolder>) -> Result<Value, String> {
        let selection = &run.selection;
        let words = run.prompt.split_whitespace().collect::<Vec<_>>().join(" ");
        let title = events::prefix(&words, 80);
        let now = current_iso_timestamp();
        let mut thread = json!({
            "id": run.thread_id,
            "projectId": selection.project_id,
            "title": if title.is_empty() { "CLI run" } else { &title },
            "agentKind": selection.agent_kind,
            "config": selection.config,
            "status": "launching",
            "attention": "none",
            "canResumeWithConfig": false,
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": "gui",
            "threadStatusSource": "server",
            "createdAt": now,
            "updatedAt": now,
            "activeTurnStartedAt": now,
        });
        if let Some(id) = &selection.instance_id {
            thread["agentInstanceId"] = json!(id);
        }
        if let Some(folder) = folder {
            thread["worktreePath"] = json!(folder.path);
            thread["worktreeBranch"] = json!(folder.branch);
        }
        let sort_order = -i64::try_from(current_unix_ms()).unwrap_or(0);
        self.db
            .execute_op(
                "catalog_save_thread",
                &json!({
                    "kind": "launch",
                    "thread": thread,
                    "expected": null,
                    "sortOrder": sort_order,
                }),
            )
            .map_err(|err| err.message)?;
        Ok(thread)
    }

    fn publish_run_thread(&self, thread_id: &str) {
        self.events.publish(json!({
            "type": "remote-threads-changed",
            "threadIds": [thread_id],
        }));
    }

    /// End the run's custody and prove that its runtime is gone.
    pub(super) fn retire_run(&self, run: &Run) -> Result<(), String> {
        let _one = lock_mutex(&run.retiring);
        let operation = {
            let mut state = run.state();
            while matches!(state.reservation, Reservation::Requested) {
                state = run
                    .changed
                    .wait_timeout(state, POLL)
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .0;
            }
            match &state.reservation {
                Reservation::Held(operation) => operation.clone(),
                _ => return Ok(()),
            }
        };
        let mut payload = json!({
            "version": custody_version(run),
            "action": "cancel",
            "operationId": operation,
        });
        if run.selection.resume.is_some() {
            payload["threadId"] = json!(run.thread_id);
        }
        let reply = self.call_bridge(custody_method(run), payload)?;
        if reply["state"] != "cancelled"
            || reply["confirmed"] != true
            || reply["operationId"] != operation.as_str()
            || reply["threadId"] != run.thread_id.as_str()
        {
            return Err(RETIREMENT_UNCONFIRMED.to_owned());
        }
        run.state().reservation = Reservation::Released;
        Ok(())
    }

    fn finish_run(&self, run: &Run) -> Value {
        let launched = run.state().stream.observing;
        let retired = self.retire_run(run).and_then(|()| {
            // A cancel that arrived while the provider was starting can leave a
            // session that registered afterwards.
            if !launched || self.retire_thread_runtime(&run.thread_id)? {
                Ok(())
            } else {
                Err(RETIREMENT_UNCONFIRMED.to_owned())
            }
        });
        let history = self.commit_run_history(&run.thread_id);
        let mut state = run.state();
        let (mut outcome, mut error) = match state.stream.reason() {
            _ if retired.is_err() => (
                Outcome::Blocked,
                Some(
                    "Execution custody is unresolved; runtime retirement was not confirmed."
                        .to_owned(),
                ),
            ),
            Some(reason) => reason,
            None => (
                Outcome::Failed,
                Some("CLI run ended without a completion event.".to_owned()),
            ),
        };
        if outcome == Outcome::Completed && !history {
            outcome = Outcome::Failed;
            error = Some("Persisted run history was not confirmed.".to_owned());
        }
        let mut result = json!({
            "type": "run.finished",
            "state": outcome.as_str(),
            "historyCommitted": history,
            "retirementConfirmed": retired.is_ok(),
        });
        if let Some(error) = error {
            result["error"] = json!(error);
        }
        state.stream.observing = false;
        state.stream.finish(result.clone());
        state.result = Some(result.clone());
        state.last_read = Instant::now();
        let mut reply = run.metadata(&state);
        drop(state);
        run.changed.notify_all();
        self.publish_run_thread(&run.thread_id);
        reply["result"] = result;
        reply
    }

    /// Whether everything the run produced is saved in its thread.
    fn commit_run_history(&self, thread_id: &str) -> bool {
        if let Some(native) = &self.native_supervisor {
            native.flush_runtime_events(thread_id);
        }
        self.db.thread_exists(thread_id)
            && self
                .db
                .read_runtime_gap_state(thread_id)
                .is_ok_and(|state| state.gap.is_none())
    }
}

/// A resumed session is reserved by name; a new thread is reserved and launched
/// through execution control. Cancelling follows the same split.
fn custody_method(run: &Run) -> &'static str {
    if run.selection.resume.is_some() {
        "reserveThreadExecution"
    } else {
        "controlThreadExecution"
    }
}

/// The two custody calls are versioned independently.
fn custody_version(run: &Run) -> u64 {
    if run.selection.resume.is_some() {
        THREAD_EXECUTION_RESERVATION_VERSION
    } else {
        THREAD_EXECUTION_CONTROL_VERSION
    }
}

fn observe_frame(run: &Run, frame: &str) {
    // Most frames belong to other threads; skip them before parsing.
    if !frame.contains(&run.thread_id) {
        return;
    }
    let Ok(frame) = serde_json::from_str::<Value>(frame) else {
        return;
    };
    let event = &frame["event"];
    if event["threadId"] == run.thread_id.as_str() {
        run.state().stream.observe(event);
    }
}
