//! Schedule timing, runs and settlement.

use super::*;

#[derive(Clone, Debug)]
pub(super) struct ActiveScheduleRun {
    pub(super) run_id: String,
    pub(super) thread_id: String,
}

#[derive(Default)]
pub(super) struct ScheduleLoopState {
    pub(super) in_flight: HashMap<String, ActiveScheduleRun>,
    /// Outcomes the database refused, oldest first. The timer retries them.
    pub(super) unsaved: Vec<ScheduleSettlement>,
}

/// The final state of one scheduled run and what its schedule shows for it.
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
    /// Immediately trigger a scheduled task by id (backing `runScheduleNow`).
    pub fn run_schedule_now(&self, schedule_id: &str) -> Result<Value, String> {
        let _tick = lock_unpoisoned(&self.schedule_tick);
        let task = self
            .db
            .schedule(schedule_id)?
            .ok_or_else(|| format!("Schedule not found: {schedule_id}"))?;
        let now_ms_val = now_ms();
        let now_iso = format_iso_ms(now_ms_val);
        let launched =
            self.execute_schedule_attempt(&task, schedule_id, &now_iso, &now_iso, false)?;
        let refreshed = self.db.schedule(schedule_id).ok().flatten().unwrap_or(task);
        Ok(json!({
            "schedule": refreshed,
            "launched": launched,
        }))
    }

    /// Cancel an in-flight scheduled task run and interrupt its thread if active.
    pub fn cancel_schedule_run(&self, run_id: &str) -> Result<bool, String> {
        let trimmed = run_id.trim();
        if trimmed.is_empty() {
            return Err("Schedule run id is required.".to_owned());
        }
        let run = self
            .db
            .execute_op("read_schedule_run", &json!({ "id": trimmed }))
            .map_err(|e| e.message)?;
        if run.is_null() {
            return Ok(false);
        }
        let status = run.get("status").and_then(Value::as_str).unwrap_or("");
        if matches!(status, "succeeded" | "failed" | "cancelled") {
            return Ok(false);
        }
        let now_iso = format_iso_ms(now_ms());
        let cancelled = json!({
            "id": trimmed,
            "patch": {
                "status": "cancelled",
                "completedAt": now_iso,
            }
        });
        self.db
            .execute_op("update_schedule_run", &cancelled)
            .map_err(|e| e.message)?;

        let schedule_id = run
            .get("scheduleId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let thread_id = run
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        if !schedule_id.is_empty() {
            {
                let mut st = lock_unpoisoned(&self.schedule_state);
                if st
                    .in_flight
                    .get(&schedule_id)
                    .is_some_and(|active| active.run_id == trimmed)
                {
                    st.in_flight.remove(&schedule_id);
                }
            }
        }

        if !thread_id.is_empty()
            && (self.native_supervisor.is_some() || self.supervisor_bridge.is_some())
        {
            let _ = crate::native_supervisor::dispatch_native_or_bridge(
                self.native_supervisor.as_deref(),
                self.supervisor_bridge.as_deref(),
                "interruptThread",
                json!({ "threadId": thread_id }),
            );
        }

        self.settle_schedule_run(ScheduleSettlement {
            schedule_update: (!schedule_id.is_empty()).then(|| {
                json!({
                    "id": schedule_id,
                    "patch": {
                        "lastStatus": "cancelled",
                        "lastCompletedAt": now_iso,
                        "updatedAt": now_iso,
                    }
                })
            }),
            schedule_id,
            run: ActiveScheduleRun {
                run_id: trimmed.to_owned(),
                thread_id,
            },
            status: "cancelled",
            run_update: cancelled,
        });
        Ok(true)
    }

    /// Observe runtime thread completion events and transition any matching
    /// active scheduled run to `"succeeded"` or `"failed"`.
    #[cfg(test)]
    pub(crate) fn handle_schedule_bus_event(&self, event: &Value) {
        let Some((thread_id, outcome, error_msg)) = extract_thread_completion(event) else {
            return;
        };
        let run_id = lock_unpoisoned(&self.schedule_state)
            .in_flight
            .values()
            .find(|run| run.thread_id == thread_id)
            .map(|run| run.run_id.clone());
        if let Some(run_id) = run_id {
            self.finish_scheduled_run(run_id, outcome, error_msg);
        }
    }

    pub(super) fn finish_scheduled_run(
        &self,
        run_id: String,
        outcome: bool,
        error_msg: Option<String>,
    ) {
        let matched = {
            let mut st = lock_unpoisoned(&self.schedule_state);
            let schedule_key = st
                .in_flight
                .iter()
                .find(|(_, active)| active.run_id == run_id)
                .map(|(k, _)| k.clone());
            schedule_key.and_then(|k| st.in_flight.remove(&k).map(|active| (k, active)))
        };
        let Some((schedule_id, active)) = matched else {
            return;
        };
        let finished_at = format_iso_ms(now_ms());
        let final_status = if outcome { "succeeded" } else { "failed" };
        self.settle_schedule_run(ScheduleSettlement {
            run_update: json!({
                "id": active.run_id,
                "patch": {
                    "status": final_status,
                    "completedAt": finished_at,
                    "error": error_msg,
                }
            }),
            schedule_update: Some(json!({
                "id": schedule_id,
                "patch": {
                    "lastStatus": final_status,
                    "lastCompletedAt": finished_at,
                    "lastError": error_msg,
                    "updatedAt": finished_at,
                }
            })),
            schedule_id,
            run: active,
            status: final_status,
        });
    }

    /// Save a run's outcome and announce it. A refused write keeps the outcome
    /// for the timer to retry, so a finished run cannot stay "running".
    pub(super) fn settle_schedule_run(&self, settlement: ScheduleSettlement) {
        if let Err(error) = self.save_schedule_settlement(&settlement) {
            eprintln!(
                "poracode-hostd: could not save scheduled run {}; will retry: {error}",
                settlement.run.run_id
            );
            {
                let mut state = lock_unpoisoned(&self.schedule_state);
                if state.unsaved.len() >= MAX_UNSAVED_SCHEDULE_RUNS {
                    state.unsaved.remove(0);
                }
                state.unsaved.push(settlement);
            }
            self.db.wake_schedules();
        }
    }

    pub(super) fn save_schedule_settlement(
        &self,
        settlement: &ScheduleSettlement,
    ) -> Result<(), String> {
        self.db
            .execute_op("update_schedule_run", &settlement.run_update)
            .map_err(|e| e.message)?;
        if let Some(update) = &settlement.schedule_update {
            self.db
                .execute_op("patch_schedule_runtime", update)
                .map_err(|e| e.message)?;
        }
        self.events.publish(json!({
            "type": "schedule-run-updated",
            "kind": "schedule-run-updated",
            "scheduleId": settlement.schedule_id,
            "runId": settlement.run.run_id,
            "threadId": settlement.run.thread_id,
            "status": settlement.status,
        }));
        Ok(())
    }

    pub(super) fn has_unsaved_schedule_runs(&self) -> bool {
        !lock_unpoisoned(&self.schedule_state).unsaved.is_empty()
    }

    /// Retry refused outcomes in order.
    pub(super) fn retry_unsaved_schedule_runs(&self) {
        // Do not wait for a launch in progress when there is nothing to save.
        if !self.has_unsaved_schedule_runs() {
            return;
        }
        // A run started meanwhile must not be overwritten by an older outcome.
        let _tick = lock_unpoisoned(&self.schedule_tick);
        let unsaved = std::mem::take(&mut lock_unpoisoned(&self.schedule_state).unsaved);
        let mut refused: Vec<_> = unsaved
            .into_iter()
            .filter(|settlement| self.save_schedule_settlement(settlement).is_err())
            .collect();
        let mut state = lock_unpoisoned(&self.schedule_state);
        refused.append(&mut state.unsaved);
        state.unsaved = refused;
    }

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
                Ok(true) => stats.launched += 1,
                Ok(false) => stats.skipped += 1,
                Err(_) => stats.failed += 1,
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
    ) -> Result<bool, String> {
        let mut admission_params = json!({ "task": task });
        if scheduled {
            admission_params["scheduledFor"] = json!(scheduled_for);
        }
        let admission = self
            .db
            .execute_op("admit_schedule_execution", &admission_params)
            .map_err(|e| e.message)?;
        if admission.as_str() != Some("accepted") {
            return Ok(false);
        }
        let run_id = Uuid::new_v4().to_string();
        let thread_id = task
            .pointer("/automation/mode/threadId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        // Step 1: Enforce durable run record BEFORE launching via supervisor.
        let insert_res = self.db.execute_op(
            "insert_schedule_run",
            &json!({
                "run": {
                    "id": run_id,
                    "scheduleId": schedule_id,
                    "threadId": thread_id,
                    "scheduledFor": scheduled_for,
                    "trigger": "scheduled",
                    "attempt": 1,
                    "iteration": task.get("iterationCount").and_then(Value::as_i64).unwrap_or(0) + 1,
                    "startedAt": started_at,
                    "status": "running",
                    "result": {
                        "version": 1,
                        "unread": true,
                        "archivedAt": null
                    }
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
        let next_run_at = compute_next_run_iso(task, advanced_ms);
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
                    "lastStatus": "running",
                    "lastError": null,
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
            let _ = self.db.execute_op(
                "update_schedule_run",
                &json!({
                    "id": run_id,
                    "patch": {
                        "status": status,
                        "completedAt": advanced_at,
                        "error": error,
                    }
                }),
            );
            self.events.publish(json!({
                "type":"schedule-run-updated","kind":"schedule-run-updated",
                "scheduleId":schedule_id,"runId":run_id,"status":status
            }));
            return match advance {
                Err(err) => Err(err.message),
                _ => Ok(false),
            };
        }

        {
            let mut state = lock_unpoisoned(&self.schedule_state);
            for older in &mut state.unsaved {
                if older.schedule_id == schedule_id {
                    older.schedule_update = None;
                }
            }
            state.in_flight.insert(
                schedule_id.to_owned(),
                ActiveScheduleRun {
                    run_id: run_id.clone(),
                    thread_id: thread_id.clone(),
                },
            );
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
            let active = {
                let mut state = lock_unpoisoned(&self.schedule_state);
                if state
                    .in_flight
                    .get(schedule_id)
                    .is_some_and(|run| run.run_id == run_id)
                {
                    state.in_flight.remove(schedule_id);
                    true
                } else {
                    false
                }
            };
            if active {
                let finished_at = format_iso_ms(now_ms());
                self.settle_schedule_run(ScheduleSettlement {
                    schedule_id: schedule_id.to_owned(),
                    run: ActiveScheduleRun {
                        run_id: run_id.clone(),
                        thread_id,
                    },
                    status: "failed",
                    run_update: json!({
                        "id": run_id,
                        "patch": {
                            "status": "failed",
                            "completedAt": finished_at,
                            "error": err,
                        }
                    }),
                    schedule_update: Some(json!({
                        "id": schedule_id,
                        "expected": {
                            "nextRunAt": next_run_at,
                            "enabled": task["enabled"],
                            "updatedAt": advanced_at,
                        },
                        "patch": {
                            "lastStatus": "failed",
                            "lastError": err,
                            "updatedAt": finished_at,
                        }
                    })),
                });
            }
        }
        match launch_result {
            Ok(_) => Ok(true),
            Err(err) => Err(err),
        }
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

pub(super) fn spawn_schedule_observer(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let pending = Arc::new(Mutex::new(std::collections::HashSet::new()));
    let pending_sink = Arc::clone(&pending);
    let weak_svc = Arc::downgrade(&svc);
    let sink: crate::events::V3LiveSink = Arc::new(move |message, _| {
        let crate::events::BusMessage::Shared(_, event) = message else {
            return;
        };
        let Some((thread_id, outcome, error)) = extract_thread_completion(event) else {
            return;
        };
        let Some(svc) = weak_svc.upgrade() else {
            return;
        };
        if svc.shutdown.is_triggered() {
            return;
        }
        let run_id = lock_unpoisoned(&svc.schedule_state)
            .in_flight
            .values()
            .find(|run| run.thread_id == thread_id)
            .map(|run| run.run_id.clone());
        let Some(run_id) = run_id else {
            return;
        };
        if lock_unpoisoned(&pending_sink).insert(run_id.clone()) {
            let _ = tx.send((run_id, outcome, error));
        }
    });
    let sub_id = {
        let mut subscription = lock_unpoisoned(&svc.schedule_observer_subscription);
        if svc.shutdown.is_triggered() {
            return Err("durable services are shutting down".to_owned());
        }
        let id = svc
            .events
            .subscribe_v3_sink_and_plan(false, None, None, None, sink)
            .connection_id;
        *subscription = Some(id.clone());
        id
    };
    let worker_svc = Arc::clone(&svc);
    let worker_id = sub_id.clone();
    let result = std::thread::Builder::new()
        .name("hostd-schedule-observer".to_owned())
        .spawn(move || {
            let svc = worker_svc;
            while let Ok((run_id, outcome, error)) = rx.recv() {
                if svc.shutdown.is_triggered() {
                    break;
                }
                svc.finish_scheduled_run(run_id.clone(), outcome, error);
                lock_unpoisoned(&pending).remove(&run_id);
            }
            svc.events.unsubscribe(&worker_id);
            let mut subscription = lock_unpoisoned(&svc.schedule_observer_subscription);
            if subscription.as_ref() == Some(&worker_id) {
                subscription.take();
            }
        });
    if result.is_err() {
        svc.events.unsubscribe(&sub_id);
        lock_unpoisoned(&svc.schedule_observer_subscription).take();
    }
    result.map_err(|e| format!("failed to start hostd-schedule-observer: {e}"))
}

pub(super) fn extract_thread_completion(event: &Value) -> Option<(String, bool, Option<String>)> {
    let ev_type = event.get("type").and_then(Value::as_str).unwrap_or("");
    let thread_id = event.get("threadId").and_then(Value::as_str)?;
    if thread_id.is_empty() {
        return None;
    }
    match ev_type {
        "thread-state" => match event.get("status").and_then(Value::as_str) {
            Some("idle" | "inactive" | "completed") => Some((thread_id.to_owned(), true, None)),
            Some("error" | "failed") => {
                let err = event
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Some((thread_id.to_owned(), false, err))
            }
            _ => None,
        },
        "thread-exited" => {
            let code = event.get("exitCode").and_then(Value::as_i64).unwrap_or(0);
            if code == 0 {
                Some((thread_id.to_owned(), true, None))
            } else {
                Some((
                    thread_id.to_owned(),
                    false,
                    Some(format!("Process exited with code {code}")),
                ))
            }
        }
        "thread-runtime-events" => {
            let items = event.get("events").and_then(Value::as_array)?;
            for item in items.iter().rev() {
                let sub_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                let sub_status = item.get("status").and_then(Value::as_str);
                if matches!(
                    sub_type,
                    "turn.completed"
                        | "turn/completed"
                        | "turn-completed"
                        | "thread.closed"
                        | "thread/closed"
                ) || matches!(sub_status, Some("idle" | "completed"))
                {
                    let is_err = item
                        .get("error")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    return Some((
                        thread_id.to_owned(),
                        is_err.is_none(),
                        is_err.map(str::to_owned),
                    ));
                }
                if sub_type == "error" || matches!(sub_status, Some("error" | "failed")) {
                    let err = item
                        .get("error")
                        .or_else(|| item.get("message"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    return Some((thread_id.to_owned(), false, err));
                }
            }
            None
        }
        _ => None,
    }
}

/// Compute the next scheduled execution timestamp in ISO-8601 UTC format.
pub(crate) fn compute_next_run_iso(task: &Value, now_ms_val: u64) -> Value {
    let enabled = task.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    if !enabled {
        return Value::Null;
    }
    let rec = &task["recurrence"];
    let target_ms: Option<u64> = match rec.get("kind").and_then(Value::as_str) {
        Some("once") => {
            return rec
                .get("runAt")
                .filter(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                .cloned()
                .unwrap_or(Value::Null);
        }
        Some("interval") => {
            let interval_ms = if let Some(mins) = rec.get("everyMinutes").and_then(Value::as_u64) {
                mins.max(1).saturating_mul(60_000)
            } else if let Some(every) = rec.get("every").and_then(Value::as_u64) {
                let unit_ms = match rec.get("unit").and_then(Value::as_str) {
                    Some("hours") => 3_600_000,
                    Some("days") => 86_400_000,
                    _ => 60_000,
                };
                every.max(1).saturating_mul(unit_ms)
            } else {
                60_000
            };
            Some(now_ms_val.saturating_add(interval_ms))
        }
        Some("hourly") => {
            let minute = rec
                .get("minute")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(59);
            let hour_start = (now_ms_val / 3_600_000).saturating_mul(3_600_000);
            let candidate = hour_start.saturating_add(minute.saturating_mul(60_000));
            Some(if candidate > now_ms_val {
                candidate
            } else {
                candidate.saturating_add(3_600_000)
            })
        }
        Some("daily") => {
            let hour = rec.get("hour").and_then(Value::as_u64).unwrap_or(9).min(23);
            let minute = rec
                .get("minute")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(59);
            let day_start = (now_ms_val / 86_400_000).saturating_mul(86_400_000);
            let candidate = day_start
                .saturating_add(hour.saturating_mul(3_600_000))
                .saturating_add(minute.saturating_mul(60_000));
            Some(if candidate > now_ms_val {
                candidate
            } else {
                candidate.saturating_add(86_400_000)
            })
        }
        Some("weekly") => {
            let hour = rec.get("hour").and_then(Value::as_u64).unwrap_or(9).min(23);
            let minute = rec
                .get("minute")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(59);
            let days: Vec<u64> = rec
                .get("daysOfWeek")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_u64().filter(|d| *d < 7))
                        .collect()
                })
                .unwrap_or_default();
            let day_num = now_ms_val / 86_400_000;
            let day_offset_ms = hour
                .saturating_mul(3_600_000)
                .saturating_add(minute.saturating_mul(60_000));
            let mut found = None;
            for delta in 0..=7_u64 {
                let d = day_num.saturating_add(delta);
                let weekday = (d + 4) % 7; // 1970-01-01 was Thursday (4); 0 = Sunday.
                if !days.is_empty() && !days.contains(&weekday) {
                    continue;
                }
                let candidate = d.saturating_mul(86_400_000).saturating_add(day_offset_ms);
                if candidate > now_ms_val {
                    found = Some(candidate);
                    break;
                }
            }
            Some(found.unwrap_or_else(|| now_ms_val.saturating_add(7 * 86_400_000)))
        }
        _ => Some(now_ms_val.saturating_add(3_600_000)),
    };
    match target_ms {
        Some(ms) => json!(format_iso_ms(ms)),
        None => Value::Null,
    }
}
