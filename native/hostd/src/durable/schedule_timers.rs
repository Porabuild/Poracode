//! Scheduler work that falls due without a schedule being due: retries of
//! failed attempts and runs that exceed their time limit.

use super::schedule_input::RetryPolicy;
use super::schedule_policy::stops_schedule;
use super::schedule_turn::Outcome;
use super::*;

/// A failed attempt waiting to run again.
#[derive(Clone, Debug)]
pub(super) struct PendingRetry {
    pub(super) run: ActiveScheduleRun,
    pub(super) due_ms: u64,
}

impl DurableServices {
    /// When the next retry or time limit falls due.
    pub(super) fn next_schedule_timer(&self) -> Option<u64> {
        let state = lock_unpoisoned(&self.schedule_state);
        let retries = state.retries.values().map(|retry| retry.due_ms);
        let limits = state.in_flight.values().filter_map(|run| run.deadline_ms);
        retries.chain(limits).min()
    }

    /// Interrupt and fail the runs that reached their maximum runtime.
    pub(super) fn expire_schedule_runs(&self, now: u64) {
        let _settle = lock_unpoisoned(&self.schedule_settle);
        let expired: Vec<_> = {
            let mut state = lock_unpoisoned(&self.schedule_state);
            let ids: Vec<_> = state
                .in_flight
                .iter()
                .filter(|(_, run)| run.deadline_ms.is_some_and(|limit| limit <= now))
                .map(|(schedule_id, _)| schedule_id.clone())
                .collect();
            ids.iter()
                .filter_map(|id| state.in_flight.remove_entry(id))
                .collect()
        };
        for (schedule_id, mut run) in expired {
            if run.shell_exit.is_some() {
                // Closing the shell discards what it printed.
                run.evaluation = Some(self.schedule_shell_items(&run.thread_id));
            }
            if !self.interrupt_schedule_thread(&run.thread_id) {
                // Running it again could put a second agent beside the first.
                run.automation.retry_policy = RetryPolicy::None;
            }
            let timed_out = Outcome::new(
                "failed",
                Some("The automation exceeded its time limit."),
                Some("time-limit"),
            );
            self.finish_run(schedule_id, run, timed_out);
        }
    }

    /// Run the retries that are due. Callers hold `schedule_tick`.
    pub(super) fn start_due_retries(&self, now: u64, stats: &mut ScheduleTickStats) {
        let due: Vec<_> = {
            let mut state = lock_unpoisoned(&self.schedule_state);
            let ScheduleLoopState {
                retries, unsaved, ..
            } = &mut *state;
            // A retry is claimed on the stored failure, so that must be saved first.
            for retry in retries.values_mut().filter(|retry| retry.due_ms <= now) {
                if unsaved
                    .iter()
                    .any(|entry| entry.run.run_id == retry.run.run_id)
                {
                    retry.due_ms = now.saturating_add(SCHEDULE_RETRY_MS);
                }
            }
            let ids: Vec<_> = state
                .retries
                .iter()
                .filter(|(_, retry)| retry.due_ms <= now)
                .map(|(schedule_id, _)| schedule_id.clone())
                .collect();
            ids.iter()
                .filter_map(|id| state.retries.remove_entry(id))
                .collect()
        };
        for (schedule_id, retry) in due {
            match self.start_retry(&schedule_id, retry.run) {
                Ok(Attempt::Launched) => stats.launched += 1,
                Ok(Attempt::Skipped) => stats.skipped += 1,
                Ok(Attempt::Failed) => stats.failed += 1,
                Err(error) => {
                    eprintln!("poracode-hostd: could not retry schedule {schedule_id}: {error}");
                    stats.failed += 1;
                }
            }
        }
    }

    /// Drop the retry a schedule is waiting for. Callers hold `schedule_settle`.
    pub(super) fn cancel_schedule_retry(&self, schedule_id: &str) -> Result<bool, String> {
        let Some(retry) = lock_unpoisoned(&self.schedule_state)
            .retries
            .remove(schedule_id)
        else {
            return Ok(false);
        };
        self.end_retry(
            schedule_id,
            &retry.run,
            &Outcome::new("cancelled", None, None),
        )?;
        Ok(true)
    }

    /// Give a schedule its final state when the retry it waited for will not
    /// happen.
    pub(super) fn end_retry(
        &self,
        schedule_id: &str,
        run: &ActiveScheduleRun,
        outcome: &Outcome,
    ) -> Result<(), String> {
        let settled = self.db.execute_op(
            "transition_schedule_retry",
            &json!({ "id": run.run_id, "phase": "retry-cancelled" }),
        );
        let now = format_iso_ms(now_ms());
        let mut patch = json!({
            "lastStatus": outcome.status,
            "lastCompletedAt": now,
            "updatedAt": now,
        });
        if let Some(error) = &outcome.error {
            patch["lastError"] = json!(error);
        }
        if stops_schedule(&run.automation, run.iteration, outcome) {
            patch["enabled"] = json!(false);
            patch["nextRunAt"] = Value::Null;
        }
        self.db
            .execute_op(
                "patch_schedule_runtime",
                &json!({ "id": schedule_id, "patch": patch }),
            )
            .map_err(|e| e.message)?;
        self.events.publish(json!({
            "type": "schedule-run-updated",
            "kind": "schedule-run-updated",
            "scheduleId": schedule_id,
            "runId": run.run_id,
            "threadId": run.thread_id,
            "status": outcome.status,
        }));
        settled.map(drop).map_err(|e| e.message)
    }
}

#[cfg(test)]
mod tests;
