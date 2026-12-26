//! One evaluation of one watch.

use crate::db::{PR_WATCH_SCOPE_MISSING, PR_WATCH_SCOPE_UNSUPPORTED};

use super::*;

// The renderer localizes these by their exact English text (`shared/messages.ts`).
pub(super) const WATCH_CHANGED: &str =
    "The watched pull request changed. Review the watch before continuing.";
pub(super) const AUTO_FIX_UNAVAILABLE: &str = "Automation requires a branch in this repository.";
pub(super) const AUTO_MERGE_UNAVAILABLE: &str =
    "This source host does not support safe automatic merge.";

/// The source-host request for one watch's branch and pull request.
pub(super) fn source_query(project: &Value, watch: &Value, scope: &Value) -> Value {
    json!({
        "projectLocation": project["location"],
        "forgeAccount": scope["account"],
        "forgeRepository": scope["repository"],
        "branch": watch["headBranch"],
        "prNumber": watch["prNumber"],
    })
}

/// The review scope a source host answered for.
pub(super) fn scope_of(answer: &Value) -> Value {
    let source = &answer["source"];
    if !source["account"].is_object() {
        return Value::Null;
    }
    json!({
        "version": 1,
        "forge": source["forge"],
        "host": source["host"],
        "repository": source["repository"],
        "account": source["account"],
    })
}

/// What a fix or an automatic merge is decided on.
pub(super) struct Observation {
    pub(super) pr: Value,
    pub(super) details: Value,
    pub(super) threads: Value,
    pub(super) signals: Value,
}

impl DurableServices {
    pub(super) fn check_watch(&self, watch: &Value) -> Result<(), String> {
        let key = watch_key(watch);
        if watch["blockedReason"] == "duplicate-project-watches" || self.fix_is_running(watch)? {
            return Ok(());
        }
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": key.0 }))
            .map_err(|error| error.message)?;
        if project.is_null() {
            return self.delete_watch(&key);
        }
        if watch["watchEnabled"] != true && watch["autoMerge"] != true {
            return Ok(());
        }
        if watch["reviewScopeUnsupported"] == true {
            return Err(PR_WATCH_SCOPE_UNSUPPORTED.to_owned());
        }
        let scope = &watch["reviewScope"];
        if scope.is_null() {
            return Err(PR_WATCH_SCOPE_MISSING.to_owned());
        }
        let query = source_query(&project, watch, scope);

        let pr = self.source_call("forgeGetPrForBranch", query.clone())?;
        if !self.is_unchanged(watch) {
            return Ok(());
        }
        if pr.is_null() {
            return self.delete_watch(&key);
        }
        if pr["number"] != watch["prNumber"] || !same_review_scope(scope, &scope_of(&pr)) {
            return Err(WATCH_CHANGED.to_owned());
        }
        if pr["state"] == "merged" {
            self.on_pr_merged(watch, pr["baseBranch"].as_str().unwrap_or_default());
        }
        if pr["state"] == "merged" || pr["state"] == "closed" {
            self.publish_pr_status(watch, &pr, None);
            return self.delete_watch(&key);
        }

        // A submitted head is left alone unless it now visibly needs repair.
        let needs_repair = watch["watchEnabled"] == true
            && (pr["mergeable"] == "CONFLICTING"
                || pr["mergeStateStatus"] == "DIRTY"
                || pr["checksStatus"] == "FAILURE"
                || pr["reviewDecision"] == "CHANGES_REQUESTED");
        let submitted = merge_receipt(&pr);
        let still_queued_or_no_queue =
            pr["isInMergeQueue"] == true || pr["isMergeQueueEnabled"] != true;
        if watch["lastCheckKey"] == submitted.as_str() && !needs_repair && still_queued_or_no_queue
        {
            self.publish_pr_status(watch, &pr, None);
            return Ok(());
        }
        // A blocker only the host's policy can lift was already inspected.
        let passive =
            crate::managed_pr_watch::evaluate(&json!({ "pr": pr }))?["passiveBlockerKey"].clone();
        if passive.is_string() && passive == watch["lastCheckKey"] {
            self.publish_pr_status(watch, &pr, None);
            return Ok(());
        }

        let details = self.source_call("forgeGetPrDetails", query.clone())?;
        let threads = if pr["source"]["capabilities"]["reviewThreads"] == false {
            json!([])
        } else {
            self.source_call("forgeGetPrReviewComments", query.clone())?["threads"].clone()
        };
        if !self.is_unchanged(watch) {
            return Ok(());
        }
        // Some adapters answer details without repeating the summary.
        let pr = if details["pr"].is_object() {
            details["pr"].clone()
        } else {
            pr
        };
        let body = &details["details"];
        if pr["number"] != watch["prNumber"]
            || body["headBranch"] != watch["headBranch"]
            || !same_review_scope(scope, &scope_of(&pr))
            || !same_review_scope(scope, &scope_of(body))
        {
            return Err(WATCH_CHANGED.to_owned());
        }
        self.publish_pr_status(watch, &pr, Some(body));
        let submitted = merge_receipt(&pr);
        // Another client may have queued this head already.
        if details["isInMergeQueue"] == true {
            if watch["autoMerge"] == true && pr["headSha"].as_str().is_some_and(|h| !h.is_empty()) {
                self.patch_pr_watch(&key, settled(json!(submitted)))?;
            }
            return Ok(());
        }
        let removal = details
            .get("mergeQueueRemoval")
            .or_else(|| body.get("mergeQueueRemoval"))
            .filter(|v| v.is_object())
            .cloned();
        let mut eval_input = json!({
            "pr": pr,
            "details": body,
            "reviewThreads": threads,
            "queueEnabled": details["isMergeQueueEnabled"] == true,
        });
        if let Some(ref removal_obj) = removal {
            eval_input["mergeQueueRemoval"] = removal_obj.clone();
        }
        let signals = crate::managed_pr_watch::evaluate(&eval_input)?;
        // Absent while checks run, null once nothing is wrong.
        let observed = match signals.get("issueKey") {
            None => watch["lastCheckKey"].clone(),
            Some(Value::Null) => passive,
            Some(issue) => issue.clone(),
        };
        let actionable =
            signals["issueKey"].is_string() && signals["issueKey"] != watch["lastCheckKey"];
        let seen = Observation {
            details: body.clone(),
            threads,
            signals,
            pr,
        };

        if watch["watchEnabled"] == true && actionable {
            if seen.details["source"]["capabilities"]["autoFix"] == false {
                return Err(AUTO_FIX_UNAVAILABLE.to_owned());
            }
            return self.launch_pr_fix(watch, &project, &seen, observed);
        }
        if watch["lastCheckKey"] == submitted.as_str() {
            if let Some(removal_obj) = removal {
                let reason = removal_obj["reason"].as_str().filter(|s| !s.is_empty());
                let msg = match reason {
                    Some(reason) => format!(
                        "Removed from the merge queue ({reason}). Inspect before re-queueing."
                    ),
                    None => "Removed from the merge queue. Inspect before re-queueing.".to_owned(),
                };
                if watch["lastError"].as_str() == Some(msg.as_str())
                    && watch["blockedReason"].is_null()
                {
                    return Ok(());
                }
                return self.patch_pr_watch(
                    &key,
                    json!({
                        "lastCheckKey": submitted,
                        "lastError": msg,
                        "blockedReason": Value::Null,
                    }),
                );
            }
            return Ok(());
        }
        if watch["autoMerge"] == true && seen.signals["autoMergeReady"] == true {
            return self.auto_merge(watch, query, &seen);
        }
        self.patch_pr_watch(&key, settled(observed))
    }

    /// Merge the inspected head, and nothing pushed after it.
    fn auto_merge(
        &self,
        watch: &Value,
        mut query: Value,
        seen: &Observation,
    ) -> Result<(), String> {
        let pr = &seen.pr;
        let preferred = self.host_setting("prMergeMethod");
        let preferred = preferred.as_str().unwrap_or("squash");
        let methods = pr["source"]["capabilities"]["mergeMethods"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        let method = methods
            .iter()
            .find(|method| *method == preferred)
            .or_else(|| methods.first())
            .cloned()
            .ok_or(AUTO_MERGE_UNAVAILABLE)?;
        query["method"] = method;
        query["expectedHeadSha"] = pr["headSha"].clone();
        query["admin"] = json!(false);
        self.source_call("forgeMergePrAtHead", query.clone())?;

        // The merge is submitted: a failed read must not submit it again.
        let after = match self.source_call("forgeGetPrDetails", query) {
            Ok(mut after) => after["pr"].take(),
            Err(error) => {
                eprintln!(
                    "poracode-hostd: could not read a merged pull request: {}",
                    redact_git_error(&error)
                );
                Value::Null
            }
        };
        let key = watch_key(watch);
        let Some(current) = self.db.pr_watch(&key.0, key.1) else {
            return Ok(());
        };
        if current["headBranch"] != watch["headBranch"]
            || !same_review_scope(&current["reviewScope"], &watch["reviewScope"])
        {
            return Ok(());
        }
        if after["state"] != "merged" {
            self.patch_pr_watch(&key, settled(json!(merge_receipt(pr))))?;
            if after.is_object() {
                self.publish_pr_status(&current, &after, Some(&seen.details));
            }
            return Ok(());
        }
        self.publish_pr_status(&current, &after, Some(&seen.details));
        self.events
            .publish(json!({ "type": "pr-watch-merged", "event": event_target(&current) }));
        self.on_pr_merged(&current, pr["baseBranch"].as_str().unwrap_or_default());
        self.delete_watch(&key)
    }

    /// Tell every client what this check saw. The desktop's own refresh stops
    /// reading a pull request once the checks settle, so a merge would otherwise
    /// not show; other clients read it from the git model.
    fn publish_pr_status(&self, watch: &Value, pr: &Value, details: Option<&Value>) {
        self.apply_observed_pull_request(&watch["projectId"], &watch["headBranch"], pr, details);
        let mut event = event_target(watch);
        event["headBranch"] = watch["headBranch"].clone();
        event["pr"] = pr.clone();
        if let Some(details) = details {
            event["details"] = details.clone();
        }
        self.events
            .publish(json!({ "type": "pr-watch-status", "event": event }));
    }

    /// Whether the user's choices are still the ones this check read.
    pub(super) fn is_unchanged(&self, watch: &Value) -> bool {
        let key = watch_key(watch);
        self.db
            .pr_watch(&key.0, key.1)
            .is_some_and(|current| watch_inputs(&current) == watch_inputs(watch))
    }

    fn delete_watch(&self, key: &WatchKey) -> Result<(), String> {
        self.db.delete_pr_watch(&key.0, key.1, &self.events)?;
        Ok(())
    }
}

/// What both desktop events name.
fn event_target(watch: &Value) -> Value {
    let mut target = json!({ "projectId": watch["projectId"], "prNumber": watch["prNumber"] });
    if watch["worktreePath"]
        .as_str()
        .is_some_and(|path| !path.is_empty())
    {
        target["worktreePath"] = watch["worktreePath"].clone();
    }
    target
}

/// Marks a head whose merge was submitted.
fn merge_receipt(pr: &Value) -> String {
    format!(
        "forge-merge-v1:{}",
        pr["headSha"].as_str().unwrap_or_default()
    )
}

/// A check that ended with nothing to report.
fn settled(last_check_key: Value) -> Value {
    json!({
        "lastCheckKey": last_check_key,
        "activeThreadId": null,
        "lastError": null,
        "blockedReason": null,
    })
}
