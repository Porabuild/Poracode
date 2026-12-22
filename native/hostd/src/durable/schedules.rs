//! Schedule timing and launch.

use super::recurrence::Recurrence;
use super::schedule_settlement::ended_run;
use super::schedule_turn::{Outcome, TurnProgress};
use super::*;

#[cfg(test)]
mod tests;

#[derive(Clone, Debug, Default)]
pub(super) struct ActiveScheduleRun {
    pub(super) run_id: String,
    pub(super) thread_id: String,
    /// The thread's last runtime item before this run.
    pub(super) cursor: i64,
    pub(super) turn: TurnProgress,
}

#[derive(Default)]
pub(super) struct ScheduleLoopState {
    pub(super) in_flight: HashMap<String, ActiveScheduleRun>,
    /// Outcomes the database refused, oldest first. The timer retries them.
    pub(super) unsaved: Vec<ScheduleSettlement>,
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
        let (evaluated, tasks) = self.db.due_schedules(|deadline| {
            parse_iso_ms(deadline).is_some_and(|due| due <= now_ms_val)
        })?;
        let mut stats = ScheduleTickStats {
            evaluated,
            ..Default::default()
        };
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
            if lock_unpoisoned(&self.schedule_state)
                .in_flight
                .contains_key(schedule_id)
            {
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
        Ok(stats)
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
        let run_id = Uuid::new_v4().to_string();
        let thread_id = task
            .pointer("/automation/mode/threadId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let iteration = task["iterationCount"].as_i64().unwrap_or(0) + 1;
        let cursor = self
            .db
            .execute_op(
                "read_thread_runtime_cursor",
                &json!({ "threadId": thread_id }),
            )
            .map_err(|e| e.message)?
            .as_i64()
            .unwrap_or(-1);
        let run = ActiveScheduleRun {
            run_id: run_id.clone(),
            thread_id: thread_id.clone(),
            cursor,
            turn: TurnProgress::default(),
        };

        // Step 1: Enforce durable run record BEFORE launching via supervisor.
        let insert_res = self.db.execute_op(
            "insert_schedule_run",
            &json!({
                "run": {
                    "id": run_id,
                    "scheduleId": schedule_id,
                    "threadId": thread_id,
                    "scheduledFor": scheduled_for,
                    "trigger": if scheduled { "scheduled" } else { "manual" },
                    "attempt": 1,
                    "iteration": iteration,
                    "startedAt": started_at,
                    "status": "running",
                }
            }),
        );
        if let Err(err) = insert_res {
            return Err(err.message);
        }

        // Advance the schedule before dispatch so a fast completion cannot
        // invalidate the edit guard and leave this occurrence due.
        let advanced_ms = now_ms();
        let advanced_at = format_iso_ms(advanced_ms);
        // A manual run leaves the next scheduled run where it is.
        let mut enabled = task["enabled"].clone();
        let mut next_run_at = task["nextRunAt"].clone();
        let mut next_error = None;
        if scheduled {
            let next = match recurrence.advance(scheduled_ms, signed_ms(advanced_ms)) {
                Ok(next) => next,
                Err(error) => {
                    next_error = Some(error);
                    None
                }
            };
            let (has_next, next) = next_run_value(next);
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

        {
            let mut state = lock_unpoisoned(&self.schedule_state);
            for older in &mut state.unsaved {
                if older.schedule_id == schedule_id {
                    older.schedule_update = None;
                }
            }
            state.in_flight.insert(schedule_id.to_owned(), run.clone());
        }

        self.events.publish(json!({
            "type": "schedule-run-updated",
            "kind": "schedule-run-updated",
            "scheduleId": schedule_id,
            "runId": run_id,
            "threadId": thread_id,
            "status": "running",
        }));

        let project_id_val = task.get("projectId").cloned().unwrap_or(Value::Null);
        let project_location = project_id_val
            .as_str()
            .filter(|id| !id.is_empty())
            .and_then(|id| {
                self.db.projects().ok().and_then(|doc| {
                    doc.get("projects")
                        .and_then(Value::as_array)
                        .and_then(|rows| {
                            rows.iter()
                                .find(|row| row.get("id").and_then(Value::as_str) == Some(id))
                                .and_then(|row| row.get("location").cloned())
                        })
                })
            })
            .unwrap_or(Value::Null);

        let mut start_params = json!({
            "threadId": thread_id,
            "projectId": project_id_val,
            "agentKind": task.get("agentKind").cloned().unwrap_or(json!("codex")),
            "config": task.get("config").cloned().unwrap_or_else(|| json!({})),
            "prompt": task.get("prompt").cloned().unwrap_or_else(|| json!("")),
        });
        if !project_location.is_null() {
            start_params["projectLocation"] = project_location;
        }

        let launch_result = crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
            self.supervisor_bridge.as_deref(),
            "startThread",
            start_params,
        )
        .map_err(|e| e.to_string());

        if let Err(err) = &launch_result {
            let _settle = lock_unpoisoned(&self.schedule_settle);
            let active = {
                let mut state = lock_unpoisoned(&self.schedule_state);
                let active = state
                    .in_flight
                    .get(schedule_id)
                    .is_some_and(|run| run.run_id == run_id);
                if active {
                    state.in_flight.remove(schedule_id);
                }
                active
            };
            if active {
                let mut failed = ended_run(
                    schedule_id.to_owned(),
                    run,
                    &Outcome::new("failed", Some(err), Some("launch-error")),
                    &Value::Null,
                );
                if let Some(update) = &mut failed.schedule_update {
                    update["expected"] = json!({
                        "nextRunAt": next_run_at,
                        "enabled": enabled,
                        "updatedAt": advanced_at,
                    });
                }
                self.settle_schedule_run(failed);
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
                let deadline = match read_deadline(None) {
                    Some(Some(due)) if due <= now_ms() => {
                        let tick_at = now_ms();
                        if let Err(error) = svc.tick_schedules_once(tick_at) {
                            eprintln!("poracode-hostd: could not check schedules: {error}");
                        }
                        // Consume our own runtime writes before reading the next deadline.
                        revision = svc.db.schedule_revision();
                        let retry_at = now_ms().saturating_add(SCHEDULE_RETRY_MS);
                        match read_deadline(Some((tick_at, retry_at))) {
                            Some(next) => next,
                            None => Some(now_ms().saturating_add(SCHEDULE_RETRY_MS)),
                        }
                    }
                    Some(next) => next,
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
/// nothing left to run is disabled.
pub(super) fn resolve_enablement(
    recurrence: &Value,
    enabled: bool,
    now_ms_val: u64,
) -> Result<(bool, Value), String> {
    let recurrence = Recurrence::parse(recurrence)?;
    if !enabled {
        return Ok((false, Value::Null));
    }
    Ok(next_run_value(
        recurrence.next_after(signed_ms(now_ms_val))?,
    ))
}

fn signed_ms(ms: u64) -> i64 {
    i64::try_from(ms).unwrap_or(i64::MAX)
}

fn next_run_value(next: Option<i64>) -> (bool, Value) {
    match next.and_then(|ms| u64::try_from(ms).ok()) {
        Some(ms) => (true, json!(format_iso_ms(ms))),
        None => (false, Value::Null),
    }
}
