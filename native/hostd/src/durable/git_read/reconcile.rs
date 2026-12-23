//! Repair a stale remote-tracking ref (the ahead count of a branch whose pull
//! request already holds its commits) from what a fresh forge poll reported,
//! without waiting for a fetch that may never succeed. Best effort.

use super::refresh::Project;
use super::*;

/// How long an attempt that may succeed later waits before it is repeated.
const RETRY_MS: u64 = 5 * 60_000;
/// How long a refusal that the same inputs will repeat waits. Not forever: it
/// can rest on repository state that the inputs do not capture.
const TERMINAL_RETRY_MS: u64 = 30 * 60_000;
/// Bounds the remembered attempts of a long-lived host.
const MAX_ATTEMPTS: usize = 256;

/// The call to make and the key its retry delay is remembered under. `None`
/// when nothing proves anything about the branch.
fn attempt(
    location: &Value,
    status: &Value,
    pr: &Value,
    fetch_failed: bool,
) -> Option<(String, Value)> {
    let branch = status["branch"].as_str()?;
    let tracking = status["tracking"].as_str()?;
    if status["ahead"].as_u64().unwrap_or_default() == 0 {
        return None;
    }
    let source = &pr["source"];
    let head = pr["headSha"].as_str().filter(|sha| !sha.is_empty());
    let mut payload = json!({ "projectLocation": location, "branch": branch });
    if let Some(remote) = source["remote"].as_str()
        && let Some(head) = head
        && pr["isCrossRepository"] == false
    {
        if tracking != format!("{remote}/{branch}") {
            return None;
        }
        payload["mode"] = json!("pull-request");
        payload["remote"] = json!(remote);
        payload["repository"] =
            json!({ "host": source["host"], "repository": source["repository"] });
        payload["pr"] =
            json!({ "state": pr["state"], "headSha": head, "isCrossRepository": false });
    } else {
        // The forge's own branch tip is the only evidence, and only worth
        // asking for when a fetch could not refresh the ref.
        if !fetch_failed || tracking != format!("origin/{branch}") {
            return None;
        }
        payload["mode"] = json!("branch-head");
        payload["remote"] = json!("origin");
    }
    let key = json!([payload, status["headSha"], status["ahead"], pr["number"]]).to_string();
    Some((key, payload))
}

/// The delay before the same inputs are tried again; `None` forgets them.
fn delay_after(mode: &Value, reply: &Value) -> Option<u64> {
    if reply["changed"] == true {
        return None;
    }
    let terminal = match reply["reason"].as_str().unwrap_or_default() {
        // These depend on the remote, which branch-head inputs do not capture.
        "up-to-date" | "remote-branch-missing" => mode != "branch-head",
        "cross-repository"
        | "upstream-mismatch"
        | "repository-mismatch"
        | "not-merged"
        | "not-fast-forward"
        | "local-not-in-merged-head"
        | "no-tracking-ref" => true,
        _ => false,
    };
    Some(if terminal {
        TERMINAL_RETRY_MS
    } else {
        RETRY_MS
    })
}

impl Project<'_> {
    /// Reconcile every checkout this poll is evidence about: all of them, or
    /// those on `branch`.
    pub(super) fn reconcile_tracking_refs(&self, prs: &Value, branch: Option<&str>) {
        let checkouts = self.svc.events.read_git(|model| {
            model
                .section("targets")
                .filter(|(_, target)| {
                    target["ref"]["projectId"] == self.id && target["ref"]["hostId"] == self.host
                })
                .filter_map(|(_, target)| {
                    let status = &target["status"];
                    let on = status["branch"].as_str()?;
                    if branch.is_some_and(|branch| branch != on) {
                        return None;
                    }
                    let polled = &prs[on];
                    // A newer reading than this poll may have been published.
                    let published = model
                        .entry("pullRequestKeyByBranch", &self.branch_key(on))
                        .and_then(Value::as_str)
                        .and_then(|key| model.entry("pullRequests", key));
                    let agrees = match published {
                        Some(published) if !polled.is_null() => ["number", "state", "headSha"]
                            .iter()
                            .all(|field| published["data"][field] == polled[field]),
                        published => published.is_none() && polled.is_null(),
                    };
                    agrees.then(|| {
                        let path = target["ref"]["worktreePath"].as_str().map(str::to_owned);
                        (path, status.clone(), polled.clone())
                    })
                })
                .collect::<Vec<_>>()
        });
        for (path, status, pr) in checkouts {
            if self.svc.shutdown.is_triggered() {
                return;
            }
            if path.as_deref().is_some_and(|path| !self.has_worktree(path)) {
                continue;
            }
            self.reconcile_checkout(path.as_deref(), &status, &pr);
        }
    }

    fn reconcile_checkout(&self, path: Option<&str>, status: &Value, pr: &Value) {
        let location = match path {
            Some(path) => self.worktree_location(path),
            None => self.location.clone(),
        };
        let (key, payload) = {
            let mut state = lock_unpoisoned(&self.svc.git_read.state);
            let fetch_failed = state.fetch_errors.contains_key(self.id);
            let Some((key, payload)) = attempt(&location, status, pr, fetch_failed) else {
                return;
            };
            if state
                .reconciled
                .get(&key)
                .is_some_and(|due| self.now < *due)
            {
                return;
            }
            if !state.reconciled.contains_key(&key) && state.reconciled.len() >= MAX_ATTEMPTS {
                state.reconciled.clear();
            }
            // Reserved before the call, so another reader does not repeat it.
            state.reconciled.insert(key.clone(), self.now + RETRY_MS);
            (key, payload)
        };
        let mode = payload["mode"].clone();
        let Ok(reply) = self.call("gitReconcileTrackingRef", payload) else {
            return;
        };
        {
            let mut state = lock_unpoisoned(&self.svc.git_read.state);
            match delay_after(&mode, &reply) {
                Some(delay) => state.reconciled.insert(key, self.now + delay),
                None => state.reconciled.remove(&key),
            };
        }
        if reply["changed"] != true {
            return;
        }
        let read = self.svc.events.begin_git_read();
        let Ok(status) = self.call("getGitStatus", json!({ "projectLocation": location })) else {
            return;
        };
        self.svc.events.update_git(|model| {
            model.status_patch(
                &self.reference(path),
                &status,
                read,
                &format_iso_ms(now_ms()),
            )
        });
    }
}
