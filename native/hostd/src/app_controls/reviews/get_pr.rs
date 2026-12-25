//! `gh_get_pr` / `review_get_pr`, including its bounded waits.

use super::*;

/// Longest a single wait for checks or the merge queue may run; the client's
/// tool deadline stays above it.
pub(super) const WAIT_MAX_SECONDS: u64 = 1_500;
const WAIT_DEFAULT_SECONDS: u64 = 600;
const POLL: Duration = if cfg!(test) {
    Duration::from_millis(1)
} else {
    Duration::from_secs(15)
};
/// How long a wait allows the forge to register the first check of a new head.
const CHECK_REGISTRATION_GRACE: Duration = Duration::from_secs(90);
const DIFF_MAX_CHARS: usize = 80_000;

/// The diff cut to the shared cap, saying so when it was.
pub(super) fn capped_diff(diff: &str) -> Value {
    match diff.char_indices().nth(DIFF_MAX_CHARS) {
        Some((end, _)) => json!({
            "diff": diff[..end],
            "truncated": true,
            "note": format!("Diff truncated to the first {DIFF_MAX_CHARS} characters."),
        }),
        None => json!({ "diff": diff }),
    }
}

fn summarize(checks: &[Value]) -> Value {
    let [
        mut passed,
        mut failed,
        mut pending,
        mut skipped,
        mut cancelled,
    ] = [0; 5];
    for check in checks {
        if check["state"] != "COMPLETED" {
            pending += 1;
            continue;
        }
        match check["conclusion"].as_str() {
            Some("SUCCESS") => passed += 1,
            Some("SKIPPED") => skipped += 1,
            Some("CANCELLED") => cancelled += 1,
            _ => failed += 1,
        }
    }
    json!({
        "total": checks.len(), "passed": passed, "failed": failed,
        "pending": pending, "skipped": skipped, "cancelled": cancelled,
    })
}

/// Why a wait on the merge queue ends, when it does.
fn queue_decision(
    current: &Value,
    observed: &Value,
    initially_queued: bool,
) -> Option<(bool, &'static str, Option<&'static str>)> {
    if current["pr"]["headSha"] != observed["pr"]["headSha"]
        || current["details"]["headBranch"] != observed["details"]["headBranch"]
    {
        return Some((
            false,
            "head_changed",
            Some(
                "PR head changed while waiting on the merge queue. Verify the new head before checking or re-queueing.",
            ),
        ));
    }
    match current["pr"]["state"].as_str() {
        Some("merged") => return Some((true, "merged", None)),
        Some("closed") => return Some((true, "closed", None)),
        _ => {}
    }
    if current["isMergeQueueEnabled"] == false {
        return Some((
            true,
            "not_enabled",
            Some("This pull request's base branch does not report an active merge queue."),
        ));
    }
    if current["isInMergeQueue"] == false {
        let reason = current["mergeQueueRemoval"]["reason"]
            .as_str()
            .or_else(|| current["details"]["mergeQueueRemoval"]["reason"].as_str())
            .filter(|s| !s.is_empty());
        let note = match reason {
            Some("merge-conflict") => {
                "PR was ejected from the merge queue due to a merge conflict. Resolve conflicts before re-queueing."
            }
            Some("checks-failed") => {
                "PR was ejected from the merge queue due to failed merge-group checks. Inspect runs before re-queueing."
            }
            Some("manual") => "PR was manually removed from the merge queue and remains open.",
            Some("stale") => {
                "PR was removed from the merge queue because it became stale. Update and re-queue."
            }
            _ => {
                "PR is no longer in the merge queue and remains open (ejected due to failed merge-group checks, a merge conflict, or manual removal). Inspect merge-group runs and PR mergeability before re-queueing."
            }
        };
        return Some((true, "removed", Some(note)));
    }
    if !initially_queued && current.get("isInMergeQueue").is_none() {
        return Some((
            true,
            "not_enabled",
            Some("This pull request does not report merge-queue membership on the current forge."),
        ));
    }
    None
}

impl ReviewCall<'_> {
    /// Sleep for `duration`; `false` when the host is shutting the server down.
    fn pause(&self, duration: Duration) -> bool {
        let until = Instant::now() + duration;
        loop {
            if self.server.stop.load(Ordering::SeqCst) {
                return false;
            }
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return true;
            }
            thread::sleep(remaining.min(Duration::from_millis(100)));
        }
    }

    fn observe(&self) -> Result<Value, String> {
        self.forge("forgeGetPrDetails", json!({ "prNumber": self.pr_number() }))
    }

    fn checks(&self, branch: &Value) -> Result<Vec<Value>, String> {
        let result = self.forge("forgeGetPrChecks", json!({ "branch": branch }))?;
        Ok(result["checks"].as_array().cloned().unwrap_or_default())
    }

    /// Re-read the checks until none is pending, one fails, or the budget ends.
    fn wait_for_checks(
        &self,
        branch: &Value,
        budget: Duration,
    ) -> Result<(Vec<Value>, Option<&'static str>), String> {
        let started = Instant::now();
        loop {
            let checks = self.checks(branch)?;
            let summary = summarize(&checks);
            if !checks.is_empty() && (summary["pending"] == 0 || summary["failed"] != 0) {
                return Ok((checks, None));
            }
            if checks.is_empty() && started.elapsed() >= CHECK_REGISTRATION_GRACE {
                return Ok((
                    checks,
                    Some(
                        "No checks were reported for this pull request head. The repository may not run checks on it.",
                    ),
                ));
            }
            let remaining = budget.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Ok((
                    checks,
                    Some(
                        "Checks are still running. Call gh_get_pr with waitForChecks again to keep waiting.",
                    ),
                ));
            }
            if !self.pause(POLL.min(remaining)) {
                return Ok((checks, Some("The wait was cancelled.")));
            }
        }
    }

    /// Poll until a queued PR merges, closes, leaves the queue, changes head,
    /// or the budget ends. Returns the last read and the outcome.
    fn wait_for_merge_queue(
        &self,
        observed: &Value,
        deadline: Instant,
    ) -> Result<(Value, Value), String> {
        let initially_queued = observed["isInMergeQueue"] == true;
        let mut current = observed.clone();
        let outcome = |settled: bool, outcome: &str, note: Option<&str>| {
            let mut value = json!({
                "mergeQueueSettled": settled, "mergeQueueOutcome": outcome,
            });
            if let Some(note) = note {
                value["mergeQueueNote"] = json!(note);
            }
            value
        };
        loop {
            if let Some((settled, reason, note)) =
                queue_decision(&current, observed, initially_queued)
            {
                return Ok((current, outcome(settled, reason, note)));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                let note = if current["isInMergeQueue"] == true {
                    "PR is still in the merge queue. Call gh_get_pr with waitForMergeQueue again to keep waiting."
                } else {
                    "Merge queue state could not be confirmed before the wait budget ended. Call gh_get_pr again to inspect the pull request."
                };
                return Ok((current, outcome(false, "timeout", Some(note))));
            }
            if !self.pause(POLL.min(remaining)) {
                let note = "The merge queue wait was cancelled.";
                return Ok((current, outcome(false, "cancelled", Some(note))));
            }
            current = self.observe()?;
        }
    }

    pub(super) fn get_pr(&self) -> Result<Value, String> {
        let includes = |part: &str| {
            self.args["include"]
                .as_array()
                .is_some_and(|parts| parts.iter().any(|value| value == part))
        };
        let wait_checks = self.args["waitForChecks"] == true;
        let wait_queue = self.args["waitForMergeQueue"] == true;
        let budget = Duration::from_secs(
            self.args["waitTimeoutSeconds"]
                .as_u64()
                .unwrap_or(WAIT_DEFAULT_SECONDS),
        );
        let deadline = Instant::now() + budget;

        let mut observed = self.observe()?;
        let first = observed.clone();
        let branch = first["details"]["headBranch"].clone();
        let checks = if wait_checks {
            Some(self.wait_for_checks(&branch, budget)?)
        } else if includes("checks") {
            Some((self.checks(&branch)?, None))
        } else {
            None
        };
        // The pull request read before a wait is stale once the checks settle.
        if wait_checks {
            observed = self.observe()?;
        }
        let summary = checks.as_ref().map(|(checks, _)| summarize(checks));
        let settled = summary
            .as_ref()
            .is_some_and(|summary| summary["total"] != 0 && summary["pending"] == 0);
        let same_head = |current: &Value| {
            current["pr"]["headSha"] == first["pr"]["headSha"]
                && current["details"]["headBranch"] == first["details"]["headBranch"]
        };
        let mut queue = None;
        if wait_queue
            && same_head(&observed)
            && (!wait_checks || (settled && summary.as_ref().is_some_and(|s| s["failed"] == 0)))
        {
            let (current, outcome) = self.wait_for_merge_queue(&observed, deadline)?;
            observed = current;
            queue = Some(outcome);
        }

        let mut out = json!({
            "projectId": self.project["id"],
            "prNumber": self.pr_number(),
            "details": observed["details"],
        });
        for key in [
            "pr",
            "isMergeQueueEnabled",
            "isInMergeQueue",
            "mergeQueue",
            "mergeQueueRemoval",
        ] {
            if let Some(value) = observed.get(key) {
                out[key] = value.clone();
            }
        }
        self.sync_pr_snapshot(&observed["pr"], observed.get("details"));
        if let Some(Value::Object(queue)) = queue {
            for (key, value) in queue {
                out[key] = value;
            }
        }
        if (wait_checks || wait_queue) && !same_head(&observed) {
            if wait_checks {
                out["checks"] = json!([]);
                out["checksSummary"] = summarize(&[]);
                out["checksSettled"] = json!(false);
                out["checksNote"] = json!(
                    "PR head changed during the wait. Verify the new head before checking CI again."
                );
            }
            return Ok(out);
        }
        if let (Some((checks, note)), Some(summary)) = (checks, summary) {
            out["checks"] = json!(checks);
            out["checksSummary"] = summary;
            if wait_checks {
                out["checksSettled"] = json!(settled);
                if let Some(note) = note {
                    out["checksNote"] = json!(note);
                }
            }
        }
        let number = json!({ "prNumber": self.pr_number() });
        if includes("files") {
            out["files"] = self.forge("forgeGetPrFiles", number.clone())?["files"].take();
        }
        if includes("diff") {
            let result = self.forge("forgeGetPrDiff", number.clone())?;
            let mut capped = capped_diff(result["diff"].as_str().unwrap_or_default());
            out["diff"] = capped["diff"].take();
            if capped["truncated"] == true {
                out["diffTruncated"] = json!(true);
                out["diffNote"] = capped["note"].take();
            }
        }
        if includes("stack") {
            let stack_result = self.forge("forgeGetPrStack", number)?;
            out["stack"] = stack_result["stack"].clone();
        }
        Ok(out)
    }
}
