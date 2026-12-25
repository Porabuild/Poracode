//! The one owner of schedule edits and manual runs, shared by desktop IPC, the
//! remote command route and app-controls MCP.

use super::recurrence::Recurrence;
use super::schedule_input::{Automation, ScheduleInput};
use super::*;

#[cfg(test)]
mod tests;

#[derive(Debug, PartialEq)]
pub(crate) enum ScheduleError {
    Invalid(String),
    /// The caller may not run shell commands on this host.
    ShellForbidden,
    NotFound,
    Failed(String),
}

impl std::fmt::Display for ScheduleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) | Self::Failed(message) => f.write_str(message),
            Self::NotFound => f.write_str("Scheduled task not found."),
            Self::ShellForbidden => {
                f.write_str("This device does not have terminal access to this host.")
            }
        }
    }
}

/// Who is asking. A paired device needs terminal access to save or start a
/// shell command, as it would to type one.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum ScheduleCaller {
    Host,
    Device { terminal: bool },
}

fn check_shell(caller: ScheduleCaller, automation: &Automation) -> Result<(), ScheduleError> {
    if automation.is_shell() && caller == (ScheduleCaller::Device { terminal: false }) {
        return Err(ScheduleError::ShellForbidden);
    }
    Ok(())
}

/// Whether settings that will be stored without validation could run a shell
/// command. Settings that do not parse count, because storing them rewrites
/// some spellings (`1.0` becomes `1`) into ones that do.
pub(crate) fn may_run_shell(automation: &Value) -> bool {
    !automation.is_null()
        && Automation::parse(automation).map_or(true, |automation| automation.is_shell())
}

fn automation_value(automation: &Automation) -> Result<Value, ScheduleError> {
    serde_json::to_value(automation).map_err(|e| ScheduleError::Failed(e.to_string()))
}

/// The next run to keep when an edit leaves a running interval's cadence alone.
fn kept_interval_run(current: &Value, recurrence: &Value, now: u64) -> Option<String> {
    let previous = &current["recurrence"];
    if current["enabled"] != true
        || recurrence["kind"] != "interval"
        || ["kind", "every", "unit"]
            .iter()
            .any(|key| previous[*key] != recurrence[*key])
    {
        return None;
    }
    let due = current["nextRunAt"].as_str()?;
    let due_ms = parse_iso_ms(due)?;
    if due_ms > now {
        return Some(due.to_owned());
    }
    let next = Recurrence::parse(recurrence)
        .ok()?
        .advance(i64::try_from(due_ms).ok()?, i64::try_from(now).ok()?)
        .ok()??;
    Some(format_iso_ms(u64::try_from(next).ok()?))
}

impl DurableServices {
    fn stored_schedule(&self, id: &str) -> Result<Value, ScheduleError> {
        self.db
            .schedule(id)
            .map_err(ScheduleError::Failed)?
            .ok_or(ScheduleError::NotFound)
    }

    fn write_schedule(&self, task: Map<String, Value>) -> Result<Value, ScheduleError> {
        self.db
            .upsert_schedule(&Value::Object(task), &self.events)
            .map_err(|message| {
                // A refusal wrote nothing; clients must not read it as a
                // failure that may have happened.
                if message == poracode_hostdb_writer::reader::UNSUPPORTED_SELECTION {
                    ScheduleError::Invalid(message)
                } else {
                    ScheduleError::Failed(message)
                }
            })
    }

    pub(crate) fn create_schedule(
        &self,
        input: &Value,
        caller: ScheduleCaller,
    ) -> Result<Value, ScheduleError> {
        let mut input = ScheduleInput::parse(input).map_err(ScheduleError::Invalid)?;
        let automation = input
            .settle_automation(None)
            .map_err(ScheduleError::Invalid)?;
        check_shell(caller, &automation)?;
        let _edit = lock_unpoisoned(&self.schedule_tick);
        let now = now_ms();
        let mut task = input.fields;
        let (enabled, next) = resolve_enablement(
            &task["recurrence"],
            task["enabled"] == true,
            automation.end_ms(),
            now,
        )
        .map_err(ScheduleError::Invalid)?;
        let now = format_iso_ms(now);
        let fresh = [
            ("id", json!(Uuid::new_v4().to_string())),
            ("automation", automation_value(&automation)?),
            ("enabled", json!(enabled)),
            ("nextRunAt", next),
            ("lastRunAt", Value::Null),
            ("lastCompletedAt", Value::Null),
            ("lastStatus", json!("never")),
            ("lastResult", Value::Null),
            ("lastError", Value::Null),
            ("iterationCount", json!(0)),
            ("createdAt", json!(now)),
            ("updatedAt", json!(now)),
        ];
        task.extend(fresh.map(|(key, value)| (key.to_owned(), value)));
        self.write_schedule(task)
    }

    pub(crate) fn update_schedule(
        &self,
        id: &str,
        input: &Value,
        caller: ScheduleCaller,
    ) -> Result<Value, ScheduleError> {
        let mut input = ScheduleInput::parse(input).map_err(ScheduleError::Invalid)?;
        let _edit = lock_unpoisoned(&self.schedule_tick);
        let previous = Automation::parse(&self.stored_schedule(id)?["automation"]).ok();
        let automation = input
            .settle_automation(previous.as_ref())
            .map_err(ScheduleError::Invalid)?;
        check_shell(caller, &automation)?;
        self.supersede_schedule_runs(id)?;
        let current = self.stored_schedule(id)?;
        let now = now_ms();
        let mut fields = input.fields;
        let wants_enabled = fields["enabled"] == true;
        let kept = wants_enabled
            .then(|| kept_interval_run(&current, &fields["recurrence"], now))
            .flatten();
        let end = automation.end_ms();
        let (enabled, next) = match kept {
            Some(next) if end.is_none_or(|end| parse_iso_ms(&next) <= Some(end)) => {
                (true, json!(next))
            }
            Some(_) => (false, Value::Null),
            None => resolve_enablement(&fields["recurrence"], wants_enabled, end, now)
                .map_err(ScheduleError::Invalid)?,
        };
        let restarts =
            (current["enabled"] != true && enabled) || previous.as_ref() != Some(&automation);

        let same_agent = fields["agentKind"] == current["agentKind"];
        let saved_variant = &current["config"]["runtimeVariant"];
        if same_agent
            && fields["config"].get("runtimeVariant").is_none()
            && saved_variant.is_string()
        {
            fields["config"]["runtimeVariant"] = saved_variant.clone();
        }

        let Value::Object(mut task) = current else {
            return Err(ScheduleError::Failed("Stored schedule is invalid.".into()));
        };
        // The ids belong to the project they were chosen in.
        if fields.contains_key("projectId") && fields["projectId"] != task["projectId"] {
            task.remove("repositories");
        }
        task.extend(fields);
        task.insert("automation".into(), automation_value(&automation)?);
        task.insert("enabled".into(), json!(enabled));
        task.insert("nextRunAt".into(), next);
        if restarts {
            task.insert("iterationCount".into(), json!(0));
        }
        task.insert("updatedAt".into(), json!(format_iso_ms(now)));
        self.write_schedule(task)
    }

    pub(crate) fn delete_schedule(&self, id: &str) -> Result<(), ScheduleError> {
        let _edit = lock_unpoisoned(&self.schedule_tick);
        // No settlement may be half written while the rows go away.
        let _settle = lock_unpoisoned(&self.schedule_settle);
        let running = {
            let mut state = lock_unpoisoned(&self.schedule_state);
            state.unsaved.retain(|entry| entry.schedule_id != id);
            state.retries.remove(id);
            state.in_flight.remove(id)
        };
        self.db
            .delete_schedule(id, &self.events)
            .map_err(ScheduleError::Failed)?;
        if let Some(run) = running {
            self.stop_schedule_run(&run);
        }
        Ok(())
    }

    /// An edit takes over from the runs of the earlier definition.
    fn supersede_schedule_runs(&self, id: &str) -> Result<(), ScheduleError> {
        let _settle = lock_unpoisoned(&self.schedule_settle);
        self.cancel_schedule_retry(id)
            .map_err(ScheduleError::Failed)?;
        if let Some(run) = lock_unpoisoned(&self.schedule_state).in_flight.get_mut(id) {
            run.edited = true;
        }
        Ok(())
    }

    /// Start a schedule immediately. Its next scheduled run is unchanged, and
    /// a schedule that is already running is left alone.
    pub(crate) fn run_schedule_now(
        &self,
        id: &str,
        caller: ScheduleCaller,
    ) -> Result<Value, ScheduleError> {
        let _tick = lock_unpoisoned(&self.schedule_tick);
        let mut task = self.stored_schedule(id)?;
        let automation = Automation::parse(&task["automation"]).ok();
        if let Some(automation) = &automation {
            check_shell(caller, automation)?;
        }
        if self.is_schedule_busy(id) {
            return Ok(task);
        }
        let spent = automation
            .and_then(|automation| automation.max_iterations)
            .is_some_and(|max| task["iterationCount"].as_u64() >= Some(u64::from(max)));
        if spent {
            self.db
                .execute_op(
                    "patch_schedule_runtime",
                    &json!({
                        "id": id,
                        "patch": { "iterationCount": 0, "updatedAt": format_iso_ms(now_ms()) },
                    }),
                )
                .map_err(|e| ScheduleError::Failed(e.message))?;
            task = self.stored_schedule(id)?;
        }
        let now = format_iso_ms(now_ms());
        let attempt = self
            .execute_schedule_attempt(&task, id, &now, &now, false)
            .map_err(ScheduleError::Failed)?;
        if attempt == Attempt::Skipped {
            return Err(ScheduleError::Failed(
                "The schedule could not be started.".to_owned(),
            ));
        }
        // A failed launch is recorded on the run and on the returned schedule.
        self.stored_schedule(id)
    }
}
