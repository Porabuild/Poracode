//! Ends scheduled runs from thread events or Cancel, and stores the outcome.

use poracode_hostdb_writer::reader::schedule_run_result;

use super::schedule_policy::{retry_delay, stops_schedule};
use super::schedule_shell::{is_shell_id, shell_outcome};
use super::schedule_timers::PendingRetry;
use super::schedule_turn::{Outcome, Signal, Step, Wait, thread_signals};
use super::*;
use crate::native_supervisor::terminal::utf16_tail;

impl DurableServices {
    /// Cancel an in-flight scheduled task run and interrupt its thread.
    pub fn cancel_schedule_run(&self, run_id: &str) -> Result<bool, String> {
        let run_id = run_id.trim();
        if run_id.is_empty() {
            return Err("Schedule run id is required.".to_owned());
        }
        let taken = {
            let _settle = lock_unpoisoned(&self.schedule_settle);
            let stored = self
                .db
                .execute_op("read_schedule_run", &json!({ "id": run_id }))
                .map_err(|e| e.message)?;
            if !matches!(
                stored["status"].as_str(),
                Some("running" | "waiting-for-approval")
            ) {
                // A failed attempt can still be waiting to run again.
                let schedule_id = stored["scheduleId"].as_str().unwrap_or_default();
                let awaited = lock_unpoisoned(&self.schedule_state)
                    .retries
                    .get(schedule_id)
                    .is_some_and(|retry| retry.run.run_id == run_id);
                return if awaited {
                    self.cancel_schedule_retry(schedule_id)
                } else {
                    Ok(false)
                };
            }
            let cancelled = Outcome::new("cancelled", None, Some("cancelled"));
            match self.take_schedule_run(run_id) {
                Some((schedule_id, run)) => {
                    self.finish_run(schedule_id, run.clone(), cancelled);
                    Some(run)
                }
                // A row no run owns: its schedule may have run again since.
                None => {
                    let run = ActiveScheduleRun {
                        run_id: run_id.to_owned(),
                        thread_id: stored["threadId"].as_str().unwrap_or_default().to_owned(),
                        ..ActiveScheduleRun::default()
                    };
                    let schedule_id = stored["scheduleId"].as_str().unwrap_or_default();
                    let mut stale =
                        ended_run(schedule_id.to_owned(), run, &cancelled, &Value::Null);
                    stale.schedule_update = None;
                    self.settle_schedule_run(stale);
                    None
                }
            }
        };
        if let Some(run) = taken {
            self.stop_schedule_run(&run);
        }
        Ok(true)
    }

    fn take_schedule_run(&self, run_id: &str) -> Option<(String, ActiveScheduleRun)> {
        let mut state = lock_unpoisoned(&self.schedule_state);
        let schedule_id = state
            .in_flight
            .iter()
            .find(|(_, run)| run.run_id == run_id)
            .map(|(schedule_id, _)| schedule_id.clone())?;
        state.in_flight.remove_entry(&schedule_id)
    }

    /// Returns false when the agent may still be working.
    pub(super) fn interrupt_schedule_thread(&self, thread_id: &str) -> bool {
        if is_shell_id(thread_id) {
            return self.stop_schedule_shell(thread_id);
        }
        if thread_id.is_empty()
            || (self.native_supervisor.is_none() && self.supervisor_bridge.is_none())
        {
            return true;
        }
        self.supervisor_request("interruptThread", json!({ "threadId": thread_id }))
            .inspect_err(|error| {
                eprintln!("poracode-hostd: could not interrupt scheduled run thread: {error}");
            })
            .is_ok()
    }

    #[cfg(test)]
    pub(crate) fn handle_schedule_bus_event(&self, event: &Value) {
        for (thread_id, signal) in thread_signals(event) {
            self.observe_schedule_signal(thread_id, signal);
        }
    }

    /// Move the run on `thread_id` forward by one thread signal.
    fn observe_schedule_signal(&self, thread_id: &str, signal: Signal) {
        let _settle = lock_unpoisoned(&self.schedule_settle);
        let (schedule_id, run, step) = {
            let mut state = lock_unpoisoned(&self.schedule_state);
            let Some((schedule_id, run)) = state
                .in_flight
                .iter_mut()
                .find(|(_, run)| run.thread_id == thread_id && run.evaluation.is_none())
            else {
                return;
            };
            if run.resuming && signal != Signal::Exited {
                return;
            }
            let step = match (&run.shell_exit, signal) {
                (Some(exit), Signal::Exited) => Step::Finished(shell_outcome(exit)),
                (Some(_), _) => return,
                (None, signal) => match run.turn.apply(signal) {
                    Some(step) => step,
                    None => return,
                },
            };
            let (schedule_id, run) = (schedule_id.clone(), run.clone());
            if matches!(step, Step::Finished(_)) {
                state.in_flight.remove(&schedule_id);
            }
            (schedule_id, run, step)
        };
        match step {
            Step::Finished(outcome) => self.finish_run(schedule_id, run, outcome),
            Step::Waiting(wait) => self.show_wait(schedule_id, run, Some(wait)),
            Step::Resumed => self.show_wait(schedule_id, run, None),
        }
    }

    /// Store the outcome of a run that just left `in_flight`, with what its
    /// thread produced. Callers hold `schedule_settle`.
    pub(super) fn finish_run(
        &self,
        schedule_id: String,
        mut run: ActiveScheduleRun,
        mut outcome: Outcome,
    ) {
        // A run under evaluation has its output already; newer items are not its.
        let items = run.evaluation.take().unwrap_or_else(|| {
            if run.shell_exit.is_some() {
                return self.schedule_shell_items(&run.thread_id);
            }
            if let Some(native) = &self.native_supervisor {
                native.flush_runtime_events(&run.thread_id);
            }
            self.db
                .execute_op(
                    "read_schedule_run_result_items",
                    &json!({ "threadId": run.thread_id, "cursor": run.cursor }),
                )
                .unwrap_or_else(|error| {
                    if outcome.status == "succeeded" {
                        let reason = Some("result-unavailable");
                        outcome = Outcome::new("failed", Some(&error.message), reason);
                    }
                    Value::Null
                })
        });
        if !self.defer_for_evaluation(&schedule_id, &run, &outcome, &items) {
            self.conclude_run(schedule_id, run, outcome, &items, Value::Null);
        }
    }

    /// Store how a run ended, then retry it or apply its schedule's stop rules.
    /// A non-null `expected` guards the schedule update. Callers hold
    /// `schedule_settle`.
    pub(super) fn conclude_run(
        &self,
        schedule_id: String,
        run: ActiveScheduleRun,
        outcome: Outcome,
        items: &Value,
        expected: Value,
    ) {
        let delay = if run.edited || self.shutdown.is_triggered() {
            None
        } else {
            retry_delay(&run.automation.retry_policy, run.attempt, &outcome)
        };
        let mut settlement = ended_run(schedule_id.clone(), run.clone(), &outcome, items);
        if delay.is_some() {
            // The schedule shows the outcome once no attempt is left.
            settlement.run_update["patch"]["result"]["stopReason"] = json!("retry-pending");
            settlement.run_update["patch"]["result"]["unread"] = json!(false);
            settlement.schedule_update = None;
        } else if let Some(update) = &mut settlement.schedule_update {
            if !expected.is_null() {
                update["expected"] = expected;
            }
            if !run.edited && stops_schedule(&run.automation, run.iteration, &outcome) {
                update["patch"]["enabled"] = json!(false);
                update["patch"]["nextRunAt"] = Value::Null;
            }
        }
        self.settle_schedule_run(settlement);
        if let Some(delay) = delay {
            let due_ms = now_ms().saturating_add(u64::from(delay) * 1_000);
            lock_unpoisoned(&self.schedule_state)
                .retries
                .insert(schedule_id, PendingRetry { run, due_ms });
            self.db.wake_schedules();
        }
    }

    fn show_wait(&self, schedule_id: String, run: ActiveScheduleRun, wait: Option<Wait>) {
        let status = if wait.is_some() {
            "waiting-for-approval"
        } else {
            "running"
        };
        let error = wait.map(Wait::message);
        let result =
            wait.map(|wait| schedule_run_result(status, None, &[], Some(wait.stop_reason()), None));
        self.settle_schedule_run(ScheduleSettlement {
            run_update: json!({
                "id": run.run_id,
                "patch": { "status": status, "error": error, "result": result }
            }),
            schedule_update: Some(json!({
                "id": schedule_id,
                "patch": {
                    "lastStatus": status,
                    "lastError": error,
                    "updatedAt": format_iso_ms(now_ms()),
                }
            })),
            schedule_id,
            run,
            status,
        });
    }

    /// Save a run's state and announce it. A refused write is kept for the timer
    /// to retry, so a finished run cannot stay "running".
    pub(super) fn settle_schedule_run(&self, settlement: ScheduleSettlement) {
        // A newer state of the same run replaces one still waiting to be saved.
        lock_unpoisoned(&self.schedule_state)
            .unsaved
            .retain(|older| older.run.run_id != settlement.run.run_id);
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

    fn save_schedule_settlement(&self, settlement: &ScheduleSettlement) -> Result<(), String> {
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
        let _settle = lock_unpoisoned(&self.schedule_settle);
        let unsaved = std::mem::take(&mut lock_unpoisoned(&self.schedule_state).unsaved);
        let mut refused: Vec<_> = unsaved
            .into_iter()
            .filter(|settlement| self.save_schedule_settlement(settlement).is_err())
            .collect();
        let mut state = lock_unpoisoned(&self.schedule_state);
        refused.append(&mut state.unsaved);
        state.unsaved = refused;
    }
}

/// The stored form of a run that ended with `outcome`. `items` is the
/// `read_schedule_run_result_items` projection, or null when there is none.
pub(super) fn ended_run(
    schedule_id: String,
    run: ActiveScheduleRun,
    outcome: &Outcome,
    items: &Value,
) -> ScheduleSettlement {
    let finished_at = format_iso_ms(now_ms());
    let summary = items["summary"].as_str();
    // The result keeps less text; a command's last lines say how it went.
    let brief = summary.map(|text| match run.shell_exit {
        Some(_) => utf16_tail(text, 2_000).trim_start_matches('\n'),
        None => text,
    });
    let mut result = schedule_run_result(
        outcome.status,
        brief,
        items["changedFiles"].as_array().map_or(&[], Vec::as_slice),
        outcome.stop_reason,
        Some(&finished_at),
    );
    if items["completionEvaluation"].is_object() {
        result["completionEvaluation"] = items["completionEvaluation"].clone();
    }
    ScheduleSettlement {
        run_update: json!({
            "id": run.run_id,
            "patch": {
                "status": outcome.status,
                "completedAt": finished_at,
                "summary": summary,
                "error": outcome.error,
                "result": result,
            }
        }),
        schedule_update: Some(json!({
            "id": schedule_id,
            "patch": {
                "lastStatus": outcome.status,
                "lastCompletedAt": finished_at,
                "lastResult": summary,
                "lastError": outcome.error,
                "updatedAt": finished_at,
            }
        })),
        status: outcome.status,
        schedule_id,
        run,
    }
}

pub(super) fn spawn_schedule_observer(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let weak_svc = Arc::downgrade(&svc);
    let sink: crate::events::V3LiveSink = Arc::new(move |message, _| {
        let crate::events::BusMessage::Shared(_, event) = message else {
            return;
        };
        let signals = thread_signals(event);
        if signals.is_empty() {
            return;
        }
        let Some(svc) = weak_svc.upgrade() else {
            return;
        };
        if svc.shutdown.is_triggered() {
            return;
        }
        let state = lock_unpoisoned(&svc.schedule_state);
        for (thread_id, signal) in signals {
            if state
                .in_flight
                .values()
                .any(|run| run.thread_id == thread_id)
            {
                let _ = tx.send((thread_id.to_owned(), signal));
            }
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
            while let Ok((thread_id, signal)) = rx.recv() {
                if svc.shutdown.is_triggered() {
                    break;
                }
                svc.observe_schedule_signal(&thread_id, signal);
                svc.spawn_schedule_evaluations();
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

#[cfg(test)]
mod tests;
