//! Pull request watches. One worker thread evaluates every watch, so two checks
//! can never launch two fixes for the same blocker.

use std::collections::HashSet;
use std::time::Instant;

use crate::db::{pr_watch_upserted, same_review_scope};
use crate::events::{BusMessage, V3LiveSink};
use crate::settings_authority::read_compat_shared_object;

use super::*;

mod check;
mod launch;
mod merged;
mod signals;
#[cfg(test)]
mod tests;

pub(super) type WatchKey = (String, i64);

#[derive(Default)]
pub(super) struct PrWatchState {
    requested: HashSet<WatchKey>,
    /// Threads whose turn ended, with the error that ended it.
    ended: Vec<(String, Option<String>)>,
    /// What each watch asked for when it was last checked.
    checked: HashMap<WatchKey, Value>,
    synced_bases: HashSet<WatchKey>,
    /// Threads to mark done once their turn ends.
    finishing: HashSet<String>,
}

fn watch_key(watch: &Value) -> WatchKey {
    (
        watch["projectId"].as_str().unwrap_or_default().to_owned(),
        watch["prNumber"].as_i64().unwrap_or_default(),
    )
}

/// The choices a watch acts on; what it has learned is not among them.
fn watch_inputs(watch: &Value) -> Value {
    [
        "headBranch",
        "worktreePath",
        "watchEnabled",
        "autoMerge",
        "agentKind",
        "config",
        "reviewScope",
    ]
    .iter()
    .map(|key| watch[*key].clone())
    .collect()
}

fn is_turn_active(status: &str) -> bool {
    matches!(
        status,
        "launching" | "working" | "needs_approval" | "needs_reply"
    )
}

/// The thread whose turn this event ends, and the error if it failed.
fn turn_end(event: &Value) -> Option<(String, Option<String>)> {
    let error = match event["type"].as_str()? {
        "thread-state" => {
            let status = event["status"].as_str()?;
            if is_turn_active(status) {
                return None;
            }
            (status == "error")
                .then(|| event["errorMessage"].as_str())
                .flatten()
        }
        "thread-exited" => None,
        _ => return None,
    };
    Some((
        event["threadId"].as_str()?.to_owned(),
        error.map(str::to_owned),
    ))
}

impl DurableServices {
    /// Ask the watcher to evaluate one watch now.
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
        if self.db.pr_watch(project_id, pr_number).is_none() {
            return Ok(false);
        }
        lock_unpoisoned(&self.pr_watch_state)
            .requested
            .insert((project_id.to_owned(), pr_number));
        self.db.wake_pr_watches();
        Ok(true)
    }

    /// Save a watch for the repository and account the user reviewed, after
    /// the source host confirms they still describe this pull request.
    pub(crate) fn save_forge_pr_watch(&self, input: &Value) -> Result<Value, String> {
        let scope = &input["reviewScope"];
        if scope["version"] != 1
            || !scope["account"].is_object()
            || scope["repository"].as_str().is_none_or(str::is_empty)
            || scope["forge"] != scope["account"]["forge"]
            || scope["host"] != scope["account"]["host"]
        {
            return Err(crate::db::PR_WATCH_SCOPE_MISSING.to_owned());
        }
        let read_project = || {
            self.db
                .execute_op("read_project", &json!({ "id": input["projectId"] }))
                .map_err(|error| error.message)
        };
        let project = read_project()?;
        if project.is_null() {
            return Err(check::WATCH_CHANGED.to_owned());
        }
        let pr = self.source_call(
            "forgeGetPrForBranch",
            check::source_query(&project, input, scope),
        )?;
        if read_project()?["location"] != project["location"]
            || pr["number"] != input["prNumber"]
            || !same_review_scope(scope, &check::scope_of(&pr))
        {
            return Err(check::WATCH_CHANGED.to_owned());
        }
        let capabilities = &pr["source"]["capabilities"];
        if input["watchEnabled"] == true && capabilities["autoFix"] == false {
            return Err(check::AUTO_FIX_UNAVAILABLE.to_owned());
        }
        if input["autoMerge"] == true
            && (pr["headSha"].as_str().is_none_or(str::is_empty)
                || capabilities["expectedHeadMerge"] != true
                || capabilities["autoMerge"] != true)
        {
            return Err(check::AUTO_MERGE_UNAVAILABLE.to_owned());
        }
        self.db.save_pr_watch(input, Some(scope), &self.events)
    }

    /// Evaluate every enabled watch once.
    pub fn tick_pr_watches_once(&self, _now_ms_val: u64) -> Result<PrWatchTickStats, String> {
        self.pr_watch_pass(true)
    }

    /// Evaluate the watches that need it: all of them on a `full` pass,
    /// otherwise the requested and the changed ones.
    fn pr_watch_pass(&self, full: bool) -> Result<PrWatchTickStats, String> {
        let mut stats = PrWatchTickStats::default();
        if self.shutdown.is_triggered() {
            return Ok(stats);
        }
        self.settle_ended_threads()?;
        let mut live = HashSet::new();
        for row in self.db.enabled_pr_watches()? {
            if self.shutdown.is_triggered() {
                break;
            }
            let key = watch_key(&row);
            let Some(watch) = self.db.pr_watch(&key.0, key.1) else {
                continue;
            };
            live.insert(key.clone());
            let inputs = watch_inputs(&watch);
            {
                let mut state = lock_unpoisoned(&self.pr_watch_state);
                let requested = state.requested.remove(&key);
                if !full && !requested && state.checked.get(&key) == Some(&inputs) {
                    continue;
                }
                state.checked.insert(key.clone(), inputs);
            }
            stats.evaluated += 1;
            match self.check_watch(&watch) {
                Ok(()) if self.db.pr_watch(&key.0, key.1).as_ref() != Some(&watch) => {
                    stats.updated += 1;
                }
                Ok(()) => {}
                Err(message) => {
                    stats.errors += 1;
                    self.patch_pr_watch(
                        &key,
                        json!({ "lastError": redact_git_error(&message), "blockedReason": null }),
                    )?;
                }
            }
        }
        lock_unpoisoned(&self.pr_watch_state)
            .checked
            .retain(|key, _| live.contains(key));
        Ok(stats)
    }

    /// Note a finished turn for the worker. Runs on the publishing thread.
    fn observe_pr_watch_event(&self, event: &Value) {
        if let Some(ended) = turn_end(event) {
            lock_unpoisoned(&self.pr_watch_state).ended.push(ended);
            self.db.wake_pr_watches();
        }
    }

    /// Free the watches and finish the threads whose turns ended.
    fn settle_ended_threads(&self) -> Result<(), String> {
        let ended = std::mem::take(&mut lock_unpoisoned(&self.pr_watch_state).ended);
        for (thread_id, error) in ended {
            for watch in self.all_pr_watches()? {
                if watch["activeThreadId"] != thread_id.as_str() {
                    continue;
                }
                let key = watch_key(&watch);
                self.patch_pr_watch(&key, json!({ "activeThreadId": null, "lastError": error }))?;
                if error.is_none() {
                    lock_unpoisoned(&self.pr_watch_state).requested.insert(key);
                }
            }
            if lock_unpoisoned(&self.pr_watch_state)
                .finishing
                .contains(&thread_id)
            {
                self.finish_merged_thread(&thread_id, true);
            }
        }
        Ok(())
    }

    /// Forget fix threads that did not survive a host restart.
    fn release_stale_fix_threads(&self) -> Result<(), String> {
        for watch in self.all_pr_watches()? {
            if watch["activeThreadId"].is_string() && !self.fix_is_running(&watch)? {
                self.patch_pr_watch(&watch_key(&watch), json!({ "activeThreadId": null }))?;
            }
        }
        Ok(())
    }

    fn all_pr_watches(&self) -> Result<Vec<Value>, String> {
        Ok(self.db.pr_watches()?["prWatches"]
            .as_array()
            .cloned()
            .unwrap_or_default())
    }

    fn fix_is_running(&self, watch: &Value) -> Result<bool, String> {
        let Some(thread_id) = watch["activeThreadId"].as_str() else {
            return Ok(false);
        };
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|error| error.message)?;
        Ok(thread["status"].as_str().is_some_and(is_turn_active))
    }

    /// Change what a watch has learned. Deleted watches stay deleted.
    fn patch_pr_watch(&self, key: &WatchKey, patch: Value) -> Result<(), String> {
        let Some(before) = self.db.pr_watch(&key.0, key.1) else {
            return Ok(());
        };
        let same = patch
            .as_object()
            .is_some_and(|fields| fields.iter().all(|(name, value)| before[name] == *value));
        if same {
            return Ok(());
        }
        self.db
            .execute_op(
                "patch_pr_watch_runtime",
                &json!({ "projectId": key.0, "prNumber": key.1, "patch": patch }),
            )
            .map_err(|error| error.message)?;
        if let Some(watch) = self.db.pr_watch(&key.0, key.1) {
            self.events.publish(pr_watch_upserted(&watch));
        }
        Ok(())
    }

    /// A source host or provider call, with the host's message on failure.
    pub(super) fn source_call(&self, method: &str, payload: Value) -> Result<Value, String> {
        self.supervisor_request(method, payload).map_err(|error| {
            let message = match error {
                crate::supervisor_bridge::SupervisorBridgeError::Reply(message) => message,
                other => other.to_string(),
            };
            // What git printed can name a remote with its credentials, and the
            // host's own reads only log or remember it.
            if method.starts_with("git") || method == "getGitStatus" {
                redact_git_error(&message)
            } else {
                message
            }
        })
    }

    fn host_setting(&self, key: &str) -> Value {
        match read_compat_shared_object(self.settings.as_deref(), Some(&self.db)) {
            Ok((settings, _)) => settings[key].clone(),
            Err(error) => {
                eprintln!("poracode-hostd: could not read the {key} setting: {error}");
                Value::Null
            }
        }
    }
}

pub(super) fn spawn_pr_watch_loop(svc: Arc<DurableServices>) -> Result<JoinHandle<()>, String> {
    let weak = Arc::downgrade(&svc);
    let sink: V3LiveSink = Arc::new(move |message, _| {
        let BusMessage::Shared(_, event) = message else {
            return;
        };
        if let Some(svc) = weak.upgrade() {
            svc.observe_pr_watch_event(event);
        }
    });
    let subscription = svc
        .events
        .subscribe_v3_sink_and_plan(false, None, None, None, sink)
        .connection_id;
    let events = Arc::clone(&svc.events);
    let worker_subscription = subscription.clone();
    thread::Builder::new()
        .name("hostd-pr-watches".to_owned())
        .spawn(move || {
            if let Err(error) = svc.release_stale_fix_threads() {
                eprintln!("poracode-hostd: could not recover PR watches: {error}");
            }
            let mut next_full = Instant::now();
            while !svc.shutdown.is_triggered() {
                let full = Instant::now() >= next_full;
                if full {
                    next_full = Instant::now() + PR_WATCH_TICK_INTERVAL;
                }
                let watching = match svc.pr_watch_pass(full) {
                    Ok(_) => !lock_unpoisoned(&svc.pr_watch_state).checked.is_empty(),
                    Err(error) => {
                        eprintln!(
                            "poracode-hostd: PR watch pass failed: {}",
                            redact_git_error(&error)
                        );
                        true
                    }
                };
                // Only remote changes and transient read failures need a timer.
                let interval =
                    watching.then(|| next_full.saturating_duration_since(Instant::now()));
                svc.db.wait_for_pr_watches(interval, svc.shutdown.flag());
            }
            svc.events.unsubscribe(&worker_subscription);
        })
        .map_err(|e| {
            events.unsubscribe(&subscription);
            format!("failed to spawn hostd-pr-watches: {e}")
        })
}
