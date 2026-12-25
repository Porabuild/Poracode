//! What a stopped host leaves behind: unfinished runs and due times computed
//! by an earlier process.

use super::schedule_input::Automation;
use super::schedule_turn::Outcome;
use super::*;

impl DurableServices {
    /// Close the runs no process owns any more and bring due times up to date.
    /// A run that was missed stays due, for its misfire policy to decide.
    pub(super) fn recover_schedules(&self) -> Result<(), String> {
        let _tick = lock_unpoisoned(&self.schedule_tick);
        let _settle = lock_unpoisoned(&self.schedule_settle);
        let now = now_ms();
        let tasks = self.db.schedules()?;
        for task in tasks["schedules"].as_array().into_iter().flatten() {
            let Some(id) = task["id"].as_str() else {
                continue;
            };
            if lock_unpoisoned(&self.schedule_state)
                .in_flight
                .contains_key(id)
            {
                continue;
            }
            // One unreadable schedule must not keep the others from running.
            if let Err(error) = self.recover_schedule(task, id, now) {
                eprintln!("poracode-hostd: could not recover schedule {id}: {error}");
            }
        }
        Ok(())
    }

    fn recover_schedule(&self, task: &Value, id: &str, now: u64) -> Result<(), String> {
        let now_iso = format_iso_ms(now);
        self.db
            .execute_op(
                "interrupt_schedule_runs",
                &json!({ "scheduleId": id, "completedAt": now_iso }),
            )
            .map_err(|e| e.message)?;
        let mut patch = Map::new();
        if matches!(
            task["lastStatus"].as_str(),
            Some("running" | "waiting-for-approval")
        ) {
            patch.insert("lastStatus".into(), json!("interrupted"));
            patch.insert("lastCompletedAt".into(), json!(now_iso));
            patch.insert("lastError".into(), Value::Null);
        }
        let enabled = task["enabled"] == true;
        let due = task["nextRunAt"].as_str().and_then(parse_iso_ms);
        let missed = enabled && due.is_some_and(|due| due <= now);
        // A future interval run keeps the anchor it was scheduled from.
        let anchored = enabled && due.is_some() && task["recurrence"]["kind"] == "interval";
        if enabled && !missed && !anchored {
            let end = Automation::parse(&task["automation"])
                .ok()
                .and_then(|automation| automation.end_ms());
            match resolve_enablement(&task["recurrence"], true, end, now) {
                Ok((enabled, next)) => {
                    if next != task["nextRunAt"] {
                        patch.insert("enabled".into(), json!(enabled));
                        patch.insert("nextRunAt".into(), next);
                    }
                }
                Err(error) => {
                    patch.insert("enabled".into(), json!(false));
                    patch.insert("nextRunAt".into(), Value::Null);
                    patch.insert("lastError".into(), json!(error));
                }
            }
        }
        if patch.is_empty() {
            return Ok(());
        }
        patch.insert("updatedAt".into(), json!(now_iso));
        self.db
            .execute_op(
                "patch_schedule_runtime",
                &json!({ "id": id, "patch": patch }),
            )
            .map_err(|e| e.message)?;
        Ok(())
    }

    /// Record the runs a shutting down host cannot finish.
    pub(super) fn interrupt_active_schedule_runs(&self) {
        let _settle = lock_unpoisoned(&self.schedule_settle);
        let active = std::mem::take(&mut lock_unpoisoned(&self.schedule_state).in_flight);
        for (schedule_id, run) in active {
            if run.evaluation.is_some() {
                self.stop_schedule_run(&run);
            }
            let interrupted = Outcome::new(
                "interrupted",
                Some("Scheduled run interrupted because the host is shutting down."),
                Some("host-shutdown"),
            );
            self.finish_run(schedule_id, run, interrupted);
        }
    }
}
