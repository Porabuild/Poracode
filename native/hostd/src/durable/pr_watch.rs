//! Pull request watches.

use super::*;

impl DurableServices {
    /// Evaluate a single PR watch identified by `(project_id, pr_number)`.
    pub fn check_pr_watch(&self, project_id: &str, pr_number: i64) -> Result<(), String> {
        if !self.check_existing_pr_watch(project_id, pr_number)? {
            return Err(format!("PR watch not found for {project_id}#{pr_number}"));
        }
        Ok(())
    }

    pub(crate) fn check_existing_pr_watch(
        &self,
        project_id: &str,
        pr_number: i64,
    ) -> Result<bool, String> {
        if project_id.trim().is_empty() || pr_number <= 0 {
            return Err("PR watch check requires projectId and positive prNumber.".to_owned());
        }
        let doc = self.db.pr_watches()?;
        let Some(watch) = doc
            .get("prWatches")
            .and_then(Value::as_array)
            .and_then(|rows| {
                rows.iter().find(|row| {
                    row.get("projectId").and_then(Value::as_str) == Some(project_id)
                        && row.get("prNumber").and_then(Value::as_i64) == Some(pr_number)
                })
            })
        else {
            return Ok(false);
        };
        let _ = self.evaluate_one_pr_watch(watch, true)?;
        Ok(true)
    }

    pub(super) fn evaluate_one_pr_watch(&self, watch: &Value, force: bool) -> Result<bool, String> {
        let enabled = watch
            .get("watchEnabled")
            .and_then(|v| v.as_bool().or_else(|| v.as_i64().map(|n| n != 0)))
            .unwrap_or(false);
        if !force && !enabled {
            return Ok(false);
        }
        let Some(project_id) = watch.get("projectId").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(pr_number) = watch.get("prNumber").and_then(Value::as_i64) else {
            return Ok(false);
        };
        if self.native_supervisor.is_none() && self.supervisor_bridge.is_none() {
            return Ok(false);
        }
        let pr_details = crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
            self.supervisor_bridge.as_deref(),
            "forgeGetPrDetails",
            json!({
                "projectId": project_id,
                "prNumber": pr_number,
            }),
        )
        .map_err(|e| e.to_string())?;
        let Ok(eval) = crate::managed_pr_watch::evaluate(&pr_details) else {
            return Ok(false);
        };
        let next_key = eval
            .get("issueKey")
            .or_else(|| eval.get("passiveBlockerKey"))
            .and_then(Value::as_str);
        let prev_key = watch.get("lastCheckKey").and_then(Value::as_str);
        if next_key == prev_key && !force {
            return Ok(false);
        }
        if next_key != prev_key {
            self.db
                .execute_op(
                    "patch_pr_watch_runtime",
                    &json!({
                        "projectId": project_id,
                        "prNumber": pr_number,
                        "patch": {
                            "lastCheckKey": next_key,
                        }
                    }),
                )
                .map_err(|e| e.message)?;
            self.events.publish(json!({
                "type": "pr-watch-upserted",
                "kind": "pr-watch-upserted",
                "projectId": project_id,
                "prNumber": pr_number,
                "lastCheckKey": next_key,
            }));
        }
        self.events.publish(json!({
            "type": "pr-watch-status",
            "kind": "pr-watch-status",
            "event": {
                "projectId": project_id,
                "prNumber": pr_number,
                "lastCheckKey": next_key,
                "evaluation": eval,
            }
        }));
        Ok(next_key != prev_key)
    }

    /// Poll and reconcile enabled PR watches once, evaluating PR signals through
    /// `crate::managed_pr_watch::evaluate` and persisting status updates.
    pub fn tick_pr_watches_once(&self, _now_ms_val: u64) -> Result<PrWatchTickStats, String> {
        if self.shutdown.is_triggered() {
            return Ok(PrWatchTickStats::default());
        }
        let watches = self.db.enabled_pr_watches()?;
        let mut stats = PrWatchTickStats::default();
        for watch in &watches {
            if self.shutdown.is_triggered() {
                break;
            }
            stats.evaluated += 1;
            match self.evaluate_one_pr_watch(watch, false) {
                Ok(true) => stats.updated += 1,
                Ok(false) => {}
                Err(_) => stats.errors += 1,
            }
        }
        Ok(stats)
    }
}

pub(super) fn spawn_pr_watch_loop(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("hostd-pr-watches".to_owned())
        .spawn(move || {
            while !svc.shutdown.is_triggered() {
                // Only remote changes and transient read failures need a timer.
                let interval = match svc.tick_pr_watches_once(now_ms()) {
                    Ok(stats) if stats.evaluated == 0 => None,
                    _ => Some(PR_WATCH_TICK_INTERVAL),
                };
                svc.db.wait_for_pr_watches(interval, svc.shutdown.flag());
            }
        })
        .map_err(|e| format!("failed to spawn hostd-pr-watches: {e}"))
}
