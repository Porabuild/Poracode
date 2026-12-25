//! Schedule timing and run records.

use super::recurrence::Recurrence;
use super::schedule_input::{Automation, ExecutionMode, MisfirePolicy, RetryPolicy};
use super::schedule_launch::LaunchError;
use super::schedule_policy::missed;
use super::schedule_settlement::ended_run;
use super::schedule_shell::shell_id;
use super::schedule_timers::PendingRetry;
use super::schedule_turn::{Outcome, TurnProgress};
use super::*;
use crate::native_supervisor::terminal::ShellExit;

#[cfg(test)]
mod tests;

#[derive(Clone, Debug, Default)]
pub(super) struct ActiveScheduleRun {
    pub(super) run_id: String,
    pub(super) thread_id: String,
    /// The thread's last runtime item before this run.
    pub(super) cursor: i64,
    pub(super) turn: TurnProgress,
    /// Its conversation is being reopened; nothing it reports is this run's.
    pub(super) resuming: bool,
    pub(super) attempt: u32,
    pub(super) iteration: i64,
    pub(super) scheduled_for: String,
    /// The settings the run started with.
    pub(super) automation: Automation,
    /// The schedule was edited since; this run no longer retries or stops it.
    pub(super) edited: bool,
    /// When the run exceeds its maximum runtime.
    pub(super) deadline_ms: Option<u64>,
    /// What the run produced, once read: while a completion condition is judged,
    /// or before a shell that ran out of time is closed.
    pub(super) evaluation: Option<Value>,
    /// The status of a shell command's run, once its shell has ended.
    pub(super) shell_exit: Option<ShellExit>,
}

#[derive(Default)]
pub(super) struct ScheduleLoopState {
    pub(super) in_flight: HashMap<String, ActiveScheduleRun>,
    /// Outcomes the database refused, oldest first. The timer retries them.
    pub(super) unsaved: Vec<ScheduleSettlement>,
    pub(super) retries: HashMap<String, PendingRetry>,
    /// Schedule and run ids whose evaluation has not started.
    pub(super) evaluations: Vec<(String, String)>,
    /// The last tick's start and end; its launches delayed other due runs.
    pub(super) busy: (u64, u64),
}

/// What one attempt to run a schedule did.
#[derive(Debug, PartialEq)]
pub(super) enum Attempt {
    Launched,
    /// The run is recorded as failed.
    Failed,
    Skipped,
}

/// The state of one scheduled run and what its schedule shows for it.
#[derive(Clone, Debug)]
pub(super) struct ScheduleSettlement {
    pub(super) schedule_id: String,
    pub(super) run: ActiveScheduleRun,
    pub(super) status: &'static str,
    /// `update_schedule_run` parameters.
    pub(super) run_update: Value,
    /// `patch_schedule_runtime` parameters; dropped once a newer run starts.
    pub(super) schedule_update: Option<Value>,
}

impl DurableServices {
    /// Evaluate due schedules once: creates a durable `scheduled_task_runs`
    /// attempt BEFORE dispatching to `SupervisorBridgeClient`, then records run
    /// outcome and publishes updates onto `EventBus`.
    pub fn tick_schedules_once(&self, now_ms_val: u64) -> Result<ScheduleTickStats, String> {
        // A manual run-now can race the timer after its committed wakeup.
        let _tick = lock_unpoisoned(&self.schedule_tick);
        if self.shutdown.is_triggered() {
            return Ok(ScheduleTickStats::default());
        }
        let mut stats = ScheduleTickStats::default();
        self.expire_schedule_runs(now_ms_val);
        self.start_due_retries(now_ms_val, &mut stats);
        let (evaluated, tasks) = self.db.due_schedules(|deadline| {
            parse_iso_ms(deadline).is_some_and(|due| due <= now_ms_val)
        })?;
        stats.evaluated = evaluated;
        let now_iso_str = format_iso_ms(now_ms_val);
        for task in &tasks {
            if self.shutdown.is_triggered() {
                break;
            }
            let Some(schedule_id) = task.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(next_run_at) = task.get("nextRunAt").and_then(Value::as_str) else {
                continue;
            };
            if self.is_schedule_busy(schedule_id) {
                stats.skipped += 1;
                continue;
            }
            match self.execute_schedule_attempt(task, schedule_id, next_run_at, &now_iso_str, true)
            {
                Ok(Attempt::Launched) => stats.launched += 1,
                Ok(Attempt::Skipped) => stats.skipped += 1,
                Ok(Attempt::Failed) | Err(_) => stats.failed += 1,
            }
        }
        lock_unpoisoned(&self.schedule_state).busy = (now_ms_val, now_ms());
        Ok(stats)
    }

    /// Whether a run of the schedule is under way or waiting to be retried.
    pub(super) fn is_schedule_busy(&self, schedule_id: &str) -> bool {
        let state = lock_unpoisoned(&self.schedule_state);
        state.in_flight.contains_key(schedule_id) || state.retries.contains_key(schedule_id)
    }

    pub(super) fn execute_schedule_attempt(
        &self,
        task: &Value,
        schedule_id: &str,
        scheduled_for: &str,
        started_at: &str,
        scheduled: bool,
    ) -> Result<Attempt, String> {
        let mut admission_params = json!({ "task": task });
        if scheduled {
            admission_params["scheduledFor"] = json!(scheduled_for);
        }
        let admission = self
            .db
            .execute_op("admit_schedule_execution", &admission_params)
            .map_err(|e| e.message)?;
        if admission.as_str() != Some("accepted") {
            return Ok(Attempt::Skipped);
        }
        let recurrence = match Recurrence::parse(&task["recurrence"]) {
            Ok(recurrence) => recurrence,
            Err(error) => {
                self.disable_schedule(task, schedule_id, Some(&error))?;
                return Err(error);
            }
        };
        let scheduled_ms = signed_ms(parse_iso_ms(scheduled_for).unwrap_or_default());
        let last_run_ms = task["lastRunAt"].as_str().and_then(parse_iso_ms);
        // Older hosts left a fired one-time schedule due; never run it again.
        if scheduled && recurrence.has_fired(last_run_ms.map(signed_ms)) {
            self.disable_schedule(task, schedule_id, None)?;
            return Ok(Attempt::Skipped);
        }
        let automation = match &task["automation"] {
            Value::Null => Automation::default(),
            stored => match Automation::parse(stored) {
                Ok(automation) => automation,
                Err(error) => {
                    self.disable_schedule(task, schedule_id, Some(&error))?;
                    return Err(error);
                }
            },
        };
        // A run that was due before the end but noticed after it is not made up.
        let ended = automation.end_ms().is_some_and(|end| {
            let due = parse_iso_ms(scheduled_for).unwrap_or_default();
            let now = parse_iso_ms(started_at).unwrap_or_default();
            let busy = lock_unpoisoned(&self.schedule_state).busy;
            due > end || (now > end && missed(due, now, busy))
        });
        if scheduled && ended {
            self.disable_schedule(task, schedule_id, None)?;
            return Ok(Attempt::Skipped);
        }
        let iteration = task["iterationCount"].as_i64().unwrap_or(0) + 1;
        let run = self.new_schedule_run(automation, scheduled_for, iteration, 1)?;
        if scheduled
            && run.automation.misfire_policy == MisfirePolicy::Skip
            && missed(
                parse_iso_ms(scheduled_for).unwrap_or_default(),
                parse_iso_ms(started_at).unwrap_or_default(),
                lock_unpoisoned(&self.schedule_state).busy,
            )
        {
            self.skip_missed_run(task, schedule_id, &recurrence, run, started_at)?;
            return Ok(Attempt::Skipped);
        }

        // Step 1: Enforce durable run record BEFORE launching via supervisor.
        let trigger = if scheduled { "scheduled" } else { "manual" };
        self.record_schedule_run(schedule_id, &run, trigger, started_at)?;

        // Advance the schedule before dispatch so a fast completion cannot
        // invalidate the edit guard and leave this occurrence due.
        let advanced_ms = now_ms();
        let advanced_at = format_iso_ms(advanced_ms);
        // A manual run leaves the next scheduled run where it is.
        let mut enabled = task["enabled"].clone();
        let mut next_run_at = task["nextRunAt"].clone();
        let mut next_error = None;
        if scheduled {
            // `run-latest` restarts a late interval from now.
            let reanchor = run.automation.misfire_policy == MisfirePolicy::RunLatest
                && missed(
                    parse_iso_ms(scheduled_for).unwrap_or_default(),
                    advanced_ms,
                    (0, 0),
                );
            let next = if reanchor {
                recurrence.next_after(signed_ms(advanced_ms))
            } else {
                recurrence.advance(scheduled_ms, signed_ms(advanced_ms))
            };
            let next = match next {
                Ok(next) => next,
                Err(error) => {
                    next_error = Some(error);
                    None
                }
            };
            let (has_next, next) = next_run_value(next, run.automation.end_ms());
            enabled = json!(has_next);
            next_run_at = next;
        }
        let advance = self.db.execute_op(
            "patch_schedule_runtime",
            &json!({
                "id": schedule_id,
                "expected": {
                    "nextRunAt": task["nextRunAt"],
                    "enabled": task["enabled"],
                    "updatedAt": task["updatedAt"],
                },
                "patch": {
                    "lastRunAt": started_at,
                    "lastCompletedAt": null,
                    "lastStatus": "running",
                    "lastResult": null,
                    "lastError": next_error,
                    "iterationCount": iteration,
                    "enabled": enabled,
                    "nextRunAt": next_run_at,
                    "updatedAt": advanced_at,
                }
            }),
        );

        if !matches!(advance, Ok(Value::Bool(true))) {
            let (status, error) = match &advance {
                Err(err) => ("failed", err.message.clone()),
                _ => ("cancelled", "Schedule changed before dispatch.".to_owned()),
            };
            let mut refused = ended_run(
                schedule_id.to_owned(),
                run,
                &Outcome::new(status, Some(&error), None),
                &Value::Null,
            );
            refused.schedule_update = None;
            self.settle_schedule_run(refused);
            return match advance {
                Err(err) => Err(err.message),
                _ => Ok(Attempt::Skipped),
            };
        }

        self.launch_run(
            task,
            schedule_id,
            run,
            json!({
                "nextRunAt": next_run_at,
                "enabled": enabled,
                "updatedAt": advanced_at,
            }),
        )
    }

    /// The identity of one attempt: its thread, and where its output begins.
    fn new_schedule_run(
        &self,
        automation: Automation,
        scheduled_for: &str,
        iteration: i64,
        attempt: u32,
    ) -> Result<ActiveScheduleRun, String> {
        let run_id = Uuid::new_v4().to_string();
        let thread_id = match &automation.mode {
            ExecutionMode::NewThread if automation.is_shell() => shell_id(&run_id),
            ExecutionMode::NewThread => Uuid::new_v4().to_string(),
            ExecutionMode::Heartbeat { target_thread_id } => target_thread_id.clone(),
        };
        let cursor = self
            .db
            .execute_op(
                "read_thread_runtime_cursor",
                &json!({ "threadId": thread_id }),
            )
            .map_err(|e| e.message)?
            .as_i64()
            .unwrap_or(-1);
        Ok(ActiveScheduleRun {
            run_id,
            shell_exit: automation.is_shell().then(ShellExit::default),
            thread_id,
            cursor,
            attempt,
            iteration,
            scheduled_for: scheduled_for.to_owned(),
            automation,
            ..ActiveScheduleRun::default()
        })
    }

    fn record_schedule_run(
        &self,
        schedule_id: &str,
        run: &ActiveScheduleRun,
        trigger: &str,
        started_at: &str,
    ) -> Result<(), String> {
        self.db
            .execute_op(
                "insert_schedule_run",
                &json!({
                    "run": {
                        "id": run.run_id,
                        "scheduleId": schedule_id,
                        "threadId": run.thread_id,
                        "scheduledFor": run.scheduled_for,
                        "trigger": trigger,
                        "attempt": run.attempt,
                        "iteration": run.iteration,
                        "startedAt": started_at,
                        "status": "running",
                        "automationSnapshot": run.automation,
                    }
                }),
            )
            .map_err(|e| e.message)?;
        Ok(())
    }

    /// The recorded next attempt, or `None` when the schedule may not run now.
    fn admit_retry(
        &self,
        task: &Value,
        schedule_id: &str,
        failed: &ActiveScheduleRun,
    ) -> Result<Option<ActiveScheduleRun>, String> {
        let admission = self
            .db
            .execute_op("admit_schedule_execution", &json!({ "task": task }))
            .map_err(|e| e.message)?;
        if admission.as_str() != Some("accepted") {
            return Ok(None);
        }
        let run = self.new_schedule_run(
            failed.automation.clone(),
            &failed.scheduled_for,
            failed.iteration,
            failed.attempt + 1,
        )?;
        self.db
            .execute_op(
                "transition_schedule_retry",
                &json!({ "id": failed.run_id, "phase": "retry-attempt" }),
            )
            .map_err(|e| e.message)?;
        self.record_schedule_run(schedule_id, &run, "retry", &format_iso_ms(now_ms()))?;
        Ok(Some(run))
    }

    /// Claim the run's conversation and launch it. A failed launch is settled
    /// on the run; `expected` keeps it off a schedule edited meanwhile.
    /// Callers hold `schedule_tick`.
    fn launch_run(
        &self,
        task: &Value,
        schedule_id: &str,
        mut run: ActiveScheduleRun,
        expected: Value,
    ) -> Result<Attempt, String> {
        let limit = u64::from(run.automation.max_runtime_seconds) * 1_000;
        run.deadline_ms = Some(now_ms().saturating_add(limit));
        let (run_id, thread_id) = (run.run_id.clone(), run.thread_id.clone());
        let target_busy = {
            let mut state = lock_unpoisoned(&self.schedule_state);
            for older in &mut state.unsaved {
                if older.schedule_id == schedule_id {
                    older.schedule_update = None;
                }
            }
            // One run at a time may own a conversation.
            let busy = state
                .in_flight
                .values()
                .any(|run| run.thread_id == thread_id);
            if !busy {
                state.in_flight.insert(schedule_id.to_owned(), run.clone());
            }
            busy
        };
        // The timer must learn of the new time limit.
        self.db.wake_schedules();

        self.events.publish(json!({
            "type": "schedule-run-updated",
            "kind": "schedule-run-updated",
            "scheduleId": schedule_id,
            "runId": run_id,
            "threadId": thread_id,
            "status": "running",
        }));

        let launched = if target_busy {
            Err(LaunchError {
                stop_reason: "target-busy",
                message: "Another automation is already using this conversation.".to_owned(),
                unanswered: false,
            })
        } else {
            self.launch_schedule_run(task, &run)
        };

        if let Err(error) = launched {
            let _settle = lock_unpoisoned(&self.schedule_settle);
            let still_ours = target_busy || {
                let mut state = lock_unpoisoned(&self.schedule_state);
                let live = state
                    .in_flight
                    .get(schedule_id)
                    .is_some_and(|run| run.run_id == run_id);
                if live {
                    state.in_flight.remove(schedule_id);
                }
                live
            };
            if still_ours {
                if error.unanswered {
                    // Running it again could put a second agent beside the first.
                    run.automation.retry_policy = RetryPolicy::None;
                }
                let outcome = Outcome::new("failed", Some(&error.message), Some(error.stop_reason));
                self.conclude_run(schedule_id.to_owned(), run, outcome, &Value::Null, expected);
            }
            return Ok(Attempt::Failed);
        }
        // A Cancel during the launch could not interrupt a thread not yet there.
        let stored = self
            .db
            .execute_op("read_schedule_run", &json!({ "id": run_id }))
            .map_err(|e| e.message)?;
        if stored["status"] == "cancelled" {
            self.interrupt_schedule_thread(&thread_id);
        }
        Ok(Attempt::Launched)
    }

    /// Run a failed attempt again. Callers hold `schedule_tick`.
    pub(super) fn start_retry(
        &self,
        schedule_id: &str,
        failed: ActiveScheduleRun,
    ) -> Result<Attempt, String> {
        let Some(task) = self.db.schedule(schedule_id)? else {
            return Ok(Attempt::Skipped);
        };
        let run = match self.admit_retry(&task, schedule_id, &failed) {
            Ok(Some(run)) => run,
            refused => {
                let error = Some("The automation could not be run again.");
                let outcome = Outcome::new("failed", error, None);
                self.end_retry(schedule_id, &failed, &outcome)?;
                return refused.map(|_| Attempt::Skipped);
            }
        };
        let now = format_iso_ms(now_ms());
        self.db
            .execute_op(
                "patch_schedule_runtime",
                &json!({
                    "id": schedule_id,
                    "patch": {
                        "lastRunAt": now,
                        "lastCompletedAt": null,
                        "lastStatus": "running",
                        "lastResult": null,
                        "lastError": null,
                        "updatedAt": now,
                    }
                }),
            )
            .map_err(|e| e.message)?;
        self.launch_run(&task, schedule_id, run, Value::Null)
    }

    /// Record a run the `skip` misfire policy drops, and move to the next one.
    fn skip_missed_run(
        &self,
        task: &Value,
        schedule_id: &str,
        recurrence: &Recurrence,
        mut run: ActiveScheduleRun,
        now: &str,
    ) -> Result<(), String> {
        if matches!(run.automation.mode, ExecutionMode::NewThread) {
            run.thread_id = format!("schedule:{schedule_id}");
        }
        self.record_schedule_run(schedule_id, &run, "scheduled", now)?;
        let next = recurrence.advance(
            signed_ms(parse_iso_ms(&run.scheduled_for).unwrap_or_default()),
            signed_ms(parse_iso_ms(now).unwrap_or_default()),
        )?;
        let (enabled, next) = next_run_value(next, run.automation.end_ms());
        let mut skipped = ended_run(
            schedule_id.to_owned(),
            run,
            &Outcome::new("skipped", None, Some("misfire-policy")),
            &Value::Null,
        );
        if let Some(update) = &mut skipped.schedule_update {
            update["expected"] = json!({
                "nextRunAt": task["nextRunAt"],
                "enabled": task["enabled"],
                "updatedAt": task["updatedAt"],
            });
            update["patch"]["lastRunAt"] = json!(now);
            update["patch"]["enabled"] = json!(enabled);
            update["patch"]["nextRunAt"] = next;
        }
        self.settle_schedule_run(skipped);
        Ok(())
    }

    /// Stop a schedule that must not run again, unless it was edited meanwhile.
    fn disable_schedule(
        &self,
        task: &Value,
        schedule_id: &str,
        error: Option<&str>,
    ) -> Result<(), String> {
        let mut patch = json!({
            "enabled": false,
            "nextRunAt": null,
            "updatedAt": format_iso_ms(now_ms()),
        });
        if let Some(error) = error {
            patch["lastError"] = json!(error);
        }
        self.db
            .execute_op(
                "patch_schedule_runtime",
                &json!({
                    "id": schedule_id,
                    "expected": {
                        "nextRunAt": task["nextRunAt"],
                        "enabled": task["enabled"],
                        "updatedAt": task["updatedAt"],
                    },
                    "patch": patch,
                }),
            )
            .map_err(|e| e.message)?;
        Ok(())
    }
}

pub(super) fn next_schedule_deadline(entries: &[Value], retry: Option<(u64, u64)>) -> Option<u64> {
    entries
        .iter()
        .filter_map(|entry| {
            let task = entry.get("task").unwrap_or(entry);
            let enabled = task
                .get("enabled")
                .and_then(|v| v.as_bool().or_else(|| v.as_i64().map(|n| n != 0)))
                .unwrap_or(false);
            if !enabled {
                return None;
            }
            task.get("nextRunAt")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
                .map(|due| match retry {
                    Some((tick_at, retry_at)) if due <= tick_at => retry_at,
                    _ => due,
                })
        })
        .min()
}

pub(super) fn spawn_schedule_timer(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("hostd-schedules".to_owned())
        .spawn(move || {
            while !svc.shutdown.is_triggered() {
                // Capture before the read so a commit racing the read cannot be lost.
                let mut revision = svc.db.schedule_revision();
                svc.retry_unsaved_schedule_runs();
                let read_deadline = |retry| {
                    svc.db
                        .schedule_deadlines()
                        .ok()
                        .map(|rows| next_schedule_deadline(&rows, retry))
                };
                // Retries and time limits fall due alongside the schedules.
                let with_timers =
                    |due: Option<u64>| due.into_iter().chain(svc.next_schedule_timer()).min();
                let deadline = match read_deadline(None) {
                    Some(due) if with_timers(due).is_some_and(|due| due <= now_ms()) => {
                        let tick_at = now_ms();
                        if let Err(error) = svc.tick_schedules_once(tick_at) {
                            eprintln!("poracode-hostd: could not check schedules: {error}");
                        }
                        // Consume our own runtime writes before reading the next deadline.
                        revision = svc.db.schedule_revision();
                        let retry_at = now_ms().saturating_add(SCHEDULE_RETRY_MS);
                        match read_deadline(Some((tick_at, retry_at))) {
                            Some(next) => with_timers(next),
                            None => Some(now_ms().saturating_add(SCHEDULE_RETRY_MS)),
                        }
                    }
                    Some(next) => with_timers(next),
                    None => Some(now_ms().saturating_add(SCHEDULE_RETRY_MS)),
                };
                let deadline = if svc.has_unsaved_schedule_runs() {
                    let retry_at = now_ms().saturating_add(SCHEDULE_RETRY_MS);
                    Some(deadline.map_or(retry_at, |due| due.min(retry_at)))
                } else {
                    deadline
                };
                svc.db
                    .wait_for_schedules(revision, deadline, svc.shutdown.flag());
            }
        })
        .map_err(|e| format!("failed to spawn hostd-schedules: {e}"))
}

/// `enabled` and `nextRunAt` for a schedule computed from `now`. A schedule with
/// nothing left to run before `end` is disabled.
pub(super) fn resolve_enablement(
    recurrence: &Value,
    enabled: bool,
    end: Option<u64>,
    now_ms_val: u64,
) -> Result<(bool, Value), String> {
    let recurrence = Recurrence::parse(recurrence)?;
    if !enabled {
        return Ok((false, Value::Null));
    }
    Ok(next_run_value(
        recurrence.next_after(signed_ms(now_ms_val))?,
        end,
    ))
}

fn signed_ms(ms: u64) -> i64 {
    i64::try_from(ms).unwrap_or(i64::MAX)
}

fn next_run_value(next: Option<i64>, end: Option<u64>) -> (bool, Value) {
    match next
        .and_then(|ms| u64::try_from(ms).ok())
        .filter(|ms| end.is_none_or(|end| *ms <= end))
    {
        Some(ms) => (true, json!(format_iso_ms(ms))),
        None => (false, Value::Null),
    }
}
