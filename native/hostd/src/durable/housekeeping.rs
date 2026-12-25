//! The startup sweep: archive threads that have been done for longer than the
//! configured window, then delete threads archived for more than 30 days.
//! Purging destroys the user's data, so anything that cannot be read or
//! confirmed keeps the row.

use super::*;
use crate::command::{CommandError, SupervisorCall};
use crate::thread_commands::{
    ThreadCommands, WorktreeScript, publish_threads_changed, run_worktree_script,
};

const PURGE_AFTER_DAYS: u64 = 30;
const DEFAULT_ARCHIVE_AFTER_DAYS: u64 = 3;
const DAY_MS: u64 = 86_400_000;

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct HousekeepingReport {
    pub archived: Vec<String>,
    pub purged: Vec<String>,
}

fn id_list(rows: &Value) -> Vec<String> {
    rows.as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| id.as_str().map(str::to_owned))
        .collect()
}

fn contains_id(rows: &Value, target: &str) -> bool {
    rows.as_array()
        .into_iter()
        .flatten()
        .any(|id| id.as_str() == Some(target))
}

impl DurableServices {
    fn housekeeping_op(&self, name: &str, params: &Value) -> Result<Value, String> {
        self.db
            .execute_op(name, params)
            .map_err(|error| error.message)
    }

    /// `close` returns true only when no runtime of the thread can still act.
    pub(super) fn run_thread_housekeeping(
        &self,
        now_ms: u64,
        close: &dyn Fn(&str) -> Result<bool, String>,
    ) -> Result<HousekeepingReport, String> {
        let configured = self.native_supervisor.is_some() || self.supervisor_bridge.is_some();
        let supervisor = |method: &str, payload: Value| {
            configured.then(|| {
                self.supervisor_request(method, payload)
                    .map_err(|error| CommandError::new(500, "supervisor_error", error.to_string()))
            })
        };
        let run_script = |location: &Value, script: &str| {
            run_worktree_script(self.native_supervisor.as_deref(), location, script)
        };
        self.run_thread_housekeeping_with(now_ms, close, &supervisor, &run_script)
    }

    pub(super) fn run_thread_housekeeping_with(
        &self,
        now_ms: u64,
        close: &dyn Fn(&str) -> Result<bool, String>,
        supervisor: &SupervisorCall<'_>,
        run_script: &WorktreeScript<'_>,
    ) -> Result<HousekeepingReport, String> {
        let mut report = HousekeepingReport::default();
        let Some(epoch) = self.db.runtime_epoch() else {
            return Ok(report);
        };
        let (settings, _) = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            Some(&self.db),
        )?;
        let cutoff = |days: u64| format_iso_ms(now_ms.saturating_sub(days.saturating_mul(DAY_MS)));
        // Fails when experiment ownership cannot be read, which stops the sweep.
        let owners = self.housekeeping_op("inspect_thread_housekeeping", &json!({}))?;
        let archive_after = match settings.get("autoArchiveDoneAfterDays") {
            None => Some(DEFAULT_ARCHIVE_AFTER_DAYS),
            Some(days) => days.as_u64().filter(|days| *days > 0),
        };
        if let Some(days) = archive_after {
            report.archived = id_list(&self.housekeeping_op(
                "archive_done_threads",
                &json!({
                    "now": format_iso_ms(now_ms),
                    "cutoff": cutoff(days),
                    "currentEpoch": epoch,
                    "revision": owners["revision"],
                }),
            )?);
        }
        // Purging waits for every runtime to stop. Clients see this first.
        if !report.archived.is_empty() {
            publish_threads_changed(&self.events, &report.archived, false);
        }
        let purge_cutoff = cutoff(PURGE_AFTER_DAYS);
        let candidates = self.housekeeping_op(
            "select_purge_candidate_thread_ids",
            &json!({ "cutoff": purge_cutoff }),
        )?;
        for id in id_list(&candidates) {
            if self.shutdown.is_triggered() {
                break;
            }
            match self.purge_thread(&id, &purge_cutoff, epoch, close, supervisor, run_script) {
                Ok(true) => report.purged.push(id),
                Ok(false) => {}
                Err(error) => eprintln!("thread {id} was not purged: {error}"),
            }
        }
        if self.shutdown.is_triggered() {
            return Ok(report);
        }
        for id in &report.purged {
            self.events.publish(json!({
                "type": "thread-deleted",
                "kind": "thread-deleted",
                "threadId": id,
            }));
        }
        if !report.purged.is_empty() {
            publish_threads_changed(&self.events, &report.purged, true);
            if let Err(error) = self.housekeeping_op("reclaim_database_space", &json!({})) {
                eprintln!("database space was not reclaimed: {error}");
            }
        }
        Ok(report)
    }

    fn purge_thread(
        &self,
        thread_id: &str,
        cutoff: &str,
        epoch: i64,
        close: &dyn Fn(&str) -> Result<bool, String>,
        supervisor: &SupervisorCall<'_>,
        run_script: &WorktreeScript<'_>,
    ) -> Result<bool, String> {
        let Some(_removing) = self.db.removals().remove_threads(&[thread_id.to_owned()]) else {
            return Ok(false);
        };
        let seen = self.housekeeping_op(
            "inspect_thread_housekeeping",
            &json!({ "threadId": thread_id, "cutoff": cutoff }),
        )?;
        let owned = contains_id(&seen["protectedThreadIds"], thread_id);
        if seen["identity"].is_null() || owned || !close(thread_id)? || self.shutdown.is_triggered()
        {
            return Ok(false);
        }
        // Re-check eligibility after close before touching any worktree on disk:
        // the thread may have been unarchived or claimed by an experiment meanwhile.
        // Matching `revision` guarantees `protectedThreadIds` is unchanged.
        let recheck = self.housekeeping_op(
            "inspect_thread_housekeeping",
            &json!({ "threadId": thread_id, "cutoff": cutoff }),
        )?;
        if recheck["identity"] != seen["identity"]
            || recheck["revision"] != seen["revision"]
            || self.shutdown.is_triggered()
        {
            return Ok(false);
        }
        let commands = ThreadCommands {
            db: &self.db,
            events: &self.events,
            supervisor,
            run_script,
        };
        commands
            .remove_owned_worktree(thread_id)
            .map_err(|error| error.message)?;
        // The writer rechecks ownership, eligibility and that the row is still
        // the one seen before the close.
        let receipt = self.housekeeping_op(
            "delete_thread_reviewed",
            &json!({
                "threadId": thread_id,
                "housekeeping": {
                    "currentEpoch": epoch,
                    "revision": seen["revision"],
                    "identity": seen["identity"],
                    "cutoff": cutoff,
                },
            }),
        )?;
        Ok(!id_list(&receipt["deletedIds"]).is_empty())
    }
}

pub(super) fn spawn_housekeeping(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("thread-housekeeping".to_owned())
        .spawn(move || {
            let close = |thread_id: &str| {
                let reply = svc
                    .supervisor_request(
                        "closeThreadConfirmed",
                        json!({ "threadId": thread_id, "waitForStart": true }),
                    )
                    .map_err(|error| error.to_string())?;
                Ok(reply["confirmed"] == true)
            };
            if let Err(error) = svc.run_thread_housekeeping(now_ms(), &close) {
                eprintln!("thread housekeeping skipped: {error}");
            }
        })
        .map_err(|error| format!("could not start thread housekeeping: {error}"))
}
