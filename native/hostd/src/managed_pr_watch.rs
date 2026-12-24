//! Compact native evaluation of PR-watch signals and auto-merge readiness.
use serde_json::{Value, json};
use std::cmp::Ordering;

const MAX_ROWS: usize = 100_000;
const MAX_FIELD_UNITS: usize = 32_768;
const MAX_ISSUE_KEY_BYTES: usize = 8 * 1024 * 1024;

/// Evaluate compact normalized inputs. Signal arrays are returned as indices
/// so callers can map them back to complete provider records locally.
pub fn evaluate(params: &Value) -> Result<Value, String> {
    let pr = required_object(params, "pr")?;
    let passive_blocker_key = passive_blocker_key(pr)?;
    let Some(details) = params.get("details") else {
        return Ok(json!({"passiveBlockerKey":passive_blocker_key}));
    };
    if !details.is_object() {
        return Err("invalid PR watch details".into());
    }
    let checks = required_rows(details, "checks")?;
    let reviews = required_rows(details, "reviews")?;
    let commits = required_rows(details, "commits")?;
    let threads = required_rows(params, "reviewThreads")?;

    let failed_check_indices = checks
        .iter()
        .enumerate()
        .map(|(index, check)| Ok((index, is_failed_check(check)?)))
        .collect::<Result<Vec<_>, String>>()?
        .into_iter()
        .filter_map(|(index, failed)| failed.then_some(index))
        .collect::<Vec<_>>();
    let checks_pending = optional_string(pr, "checksStatus") == Some("PENDING")
        || checks.iter().try_fold(false, |pending, check| {
            Ok::<_, String>(pending || is_pending_check(check)?)
        })?;
    let unresolved = threads
        .iter()
        .enumerate()
        .map(|(index, thread)| {
            validate_thread(thread)?;
            Ok((index, !required_bool(thread, "isResolved")?))
        })
        .collect::<Result<Vec<_>, String>>()?;
    let has_unresolved = unresolved.iter().any(|(_, value)| *value);
    let review_decision = optional_string(pr, "reviewDecision");
    let review_blocked = optional_string(pr, "mergeStateStatus") == Some("BLOCKED")
        && (has_unresolved || review_decision == Some("CHANGES_REQUESTED"));
    let unresolved_thread_indices = if review_blocked {
        unresolved
            .iter()
            .filter_map(|(index, value)| value.then_some(*index))
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let blocking_review_indices = if review_blocked && review_decision == Some("CHANGES_REQUESTED")
    {
        reviews
            .iter()
            .enumerate()
            .map(|(index, review)| {
                validate_review(review)?;
                Ok((
                    index,
                    optional_string(review, "state") == Some("CHANGES_REQUESTED"),
                ))
            })
            .collect::<Result<Vec<_>, String>>()?
            .into_iter()
            .filter_map(|(index, blocking)| blocking.then_some(index))
            .collect()
    } else {
        Vec::new()
    };
    let queue_enabled = params
        .get("queueEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let queue_removal = params
        .get("mergeQueueRemoval")
        .filter(|v| v.is_object())
        .filter(|v| optional_string(v, "id").is_some())
        .filter(|v| optional_string(v, "reason") != Some("manual"));
    let merge_issue = if optional_string(pr, "mergeable") == Some("CONFLICTING")
        || optional_string(pr, "mergeStateStatus") == Some("DIRTY")
    {
        Some("DIRTY")
    } else if optional_string(pr, "mergeStateStatus") == Some("BEHIND") && !queue_enabled {
        Some("BEHIND")
    } else if review_blocked {
        Some("REVIEW")
    } else if queue_removal.is_some() && failed_check_indices.is_empty() {
        Some("QUEUE_REMOVED")
    } else {
        None
    };

    let issue_key = if checks_pending {
        None
    } else if pr.get("isDraft").and_then(Value::as_bool) != Some(true)
        && (!failed_check_indices.is_empty() || merge_issue.is_some() || queue_removal.is_some())
    {
        let head_oid = commits
            .last()
            .and_then(|commit| optional_string(commit, "oid"))
            .unwrap_or("");
        let failed_tuples = sorted_failed_check_tuples(checks, &failed_check_indices)?;
        let thread_tuples = sorted_thread_tuples(threads, &unresolved_thread_indices)?;
        let mut review_ids = blocking_review_indices
            .iter()
            .map(|index| required_string(&reviews[*index], "id").map(str::to_owned))
            .collect::<Result<Vec<_>, _>>()?;
        sort_js_strings(&mut review_ids);
        let effective_issue = merge_issue.or_else(|| queue_removal.map(|_| "QUEUE_REMOVED"));
        let key_value = if let Some(removal) = queue_removal
            && merge_issue == Some("QUEUE_REMOVED")
            && failed_check_indices.is_empty()
        {
            json!([
                effective_issue,
                optional_string(removal, "id").unwrap_or(""),
                optional_string(removal, "reason").unwrap_or("")
            ])
        } else {
            json!([
                head_oid,
                effective_issue,
                failed_tuples,
                thread_tuples,
                review_ids
            ])
        };
        let key =
            serde_json::to_string(&key_value).map_err(|_| "Could not encode PR watch issue key")?;
        if key.len() > MAX_ISSUE_KEY_BYTES {
            return Err("PR watch issue key exceeded its byte limit".into());
        }
        Some(key)
    } else {
        Some(String::new())
    };

    let mut result = json!({
        "passiveBlockerKey":passive_blocker_key,
        "failedCheckIndices":failed_check_indices,
        "unresolvedThreadIndices":unresolved_thread_indices,
        "blockingReviewIndices":blocking_review_indices,
        "mergeIssue":merge_issue,
        "autoMergeReady":queue_removal.is_none() && is_ready_for_auto_merge(pr, checks, queue_enabled),
    });
    if let Some(issue_key) = issue_key {
        result["issueKey"] = if issue_key.is_empty() {
            Value::Null
        } else {
            Value::String(issue_key)
        };
    }
    Ok(result)
}

fn passive_blocker_key(pr: &Value) -> Result<Option<String>, String> {
    let review_decision = optional_string(pr, "reviewDecision").map(str::to_uppercase);
    if review_decision.as_deref() != Some("REVIEW_REQUIRED")
        && optional_string(pr, "mergeStateStatus") != Some("BLOCKED")
        && optional_string(pr, "mergeStateStatus") != Some("HAS_HOOKS")
    {
        return Ok(None);
    }
    let updated_at = required_string(pr, "updatedAt")?;
    let checks_status = optional_string(pr, "checksStatus").unwrap_or("");
    let mergeable = optional_string(pr, "mergeable").unwrap_or("");
    let merge_state = optional_string(pr, "mergeStateStatus").unwrap_or("");
    serde_json::to_string(&json!([
        "passive",
        updated_at,
        review_decision.unwrap_or_default(),
        checks_status,
        mergeable,
        merge_state
    ]))
    .map(Some)
    .map_err(|_| "Could not encode PR watch passive blocker key".into())
}

fn is_ready_for_auto_merge(pr: &Value, checks: &[Value], queue_enabled: bool) -> bool {
    let (Some(state), Some(is_draft), Some(mergeable), Some(merge_state)) = (
        optional_string(pr, "state"),
        pr.get("isDraft").and_then(Value::as_bool),
        optional_string(pr, "mergeable"),
        optional_string(pr, "mergeStateStatus"),
    ) else {
        return false;
    };
    let checks_status = match pr.get("checksStatus") {
        None => "",
        Some(Value::String(status)) => status.as_str(),
        _ => return false,
    };
    let review_decision = match pr.get("reviewDecision") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.as_str()),
        _ => return false,
    };
    let source_ready = match pr.get("source") {
        None => true,
        Some(source) => {
            let capabilities = source.get("capabilities");
            optional_string(pr, "headSha").is_some_and(|value| !value.is_empty())
                && capabilities
                    .and_then(|value| value.get("autoMerge"))
                    .and_then(Value::as_bool)
                    == Some(true)
                && capabilities
                    .and_then(|value| value.get("expectedHeadMerge"))
                    .and_then(Value::as_bool)
                    == Some(true)
        }
    };
    source_ready
        && state == "open"
        && !is_draft
        && mergeable == "MERGEABLE"
        && (merge_state == "CLEAN"
            || (merge_state == "BEHIND" && queue_enabled && checks_status == "SUCCESS"))
        && !review_decision.is_some_and(|status| {
            status.eq_ignore_ascii_case("CHANGES_REQUESTED")
                || status.eq_ignore_ascii_case("REVIEW_REQUIRED")
        })
        && checks_status != "PENDING"
        && checks_status != "FAILURE"
        && checks.iter().all(|check| {
            is_failed_check(check).is_ok_and(|failed| !failed)
                && is_pending_check(check).is_ok_and(|pending| !pending)
        })
}

fn is_failed_check(check: &Value) -> Result<bool, String> {
    let conclusion = required_string(check, "conclusion")?.to_uppercase();
    let state = required_string(check, "state")?.to_uppercase();
    Ok(matches!(
        conclusion.as_str(),
        "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
    ) || matches!(state.as_str(), "FAILURE" | "ERROR"))
}

fn is_pending_check(check: &Value) -> Result<bool, String> {
    if is_failed_check(check)? {
        return Ok(false);
    }
    if !required_string(check, "conclusion")?.is_empty() {
        return Ok(false);
    }
    let state = required_string(check, "state")?.to_uppercase();
    Ok(!matches!(
        state.as_str(),
        "COMPLETED" | "SUCCESS" | "NEUTRAL" | "SKIPPED"
    ))
}

fn sorted_failed_check_tuples(checks: &[Value], indices: &[usize]) -> Result<Vec<Value>, String> {
    let mut tuples = indices
        .iter()
        .map(|index| {
            let check = &checks[*index];
            let completed = match check.get("completedAt") {
                None | Some(Value::Null) => "",
                Some(Value::String(value)) => value.as_str(),
                _ => return Err("invalid PR check completedAt".to_owned()),
            };
            let values = [
                required_string(check, "name")?,
                required_string(check, "state")?,
                required_string(check, "conclusion")?,
                completed,
            ];
            Ok((js_array_string(&values), json!(values)))
        })
        .collect::<Result<Vec<_>, String>>()?;
    tuples.sort_by(|left, right| js_utf16_cmp(&left.0, &right.0));
    Ok(tuples.into_iter().map(|(_, value)| value).collect())
}

fn sorted_thread_tuples(threads: &[Value], indices: &[usize]) -> Result<Vec<Value>, String> {
    let mut tuples = indices
        .iter()
        .map(|index| {
            let thread = &threads[*index];
            let id = required_string(thread, "id")?;
            let outdated = required_bool(thread, "isOutdated")?;
            let comments = required_rows(thread, "comments")?;
            let mut comment_ids = comments
                .iter()
                .map(|comment| required_string(comment, "id").map(str::to_owned))
                .collect::<Result<Vec<_>, _>>()?;
            sort_js_strings(&mut comment_ids);
            let outdated_text = if outdated { "true" } else { "false" };
            let comments_text = comment_ids.join(",");
            let key = format!("{id},{outdated_text},{comments_text}");
            Ok((key, json!([id, outdated, comment_ids])))
        })
        .collect::<Result<Vec<_>, String>>()?;
    tuples.sort_by(|left, right| js_utf16_cmp(&left.0, &right.0));
    Ok(tuples.into_iter().map(|(_, value)| value).collect())
}

fn validate_thread(thread: &Value) -> Result<(), String> {
    required_string(thread, "id")?;
    required_bool(thread, "isOutdated")?;
    for comment in required_rows(thread, "comments")? {
        required_string(comment, "id")?;
    }
    Ok(())
}

fn validate_review(review: &Value) -> Result<(), String> {
    required_string(review, "id")?;
    required_string(review, "state")?;
    Ok(())
}

fn sort_js_strings(values: &mut [String]) {
    values.sort_by(|left, right| js_utf16_cmp(left, right));
}

fn js_array_string(values: &[&str]) -> String {
    values.join(",")
}

fn js_utf16_cmp(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn required_object<'a>(value: &'a Value, key: &str) -> Result<&'a Value, String> {
    value
        .get(key)
        .filter(|value| value.is_object())
        .ok_or_else(|| format!("invalid PR watch {key}"))
}

fn required_rows<'a>(value: &'a Value, key: &str) -> Result<&'a [Value], String> {
    let rows = value
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("invalid PR watch {key}"))?;
    if rows.len() > MAX_ROWS {
        return Err(format!("PR watch {key} exceeded its item limit"));
    }
    Ok(rows)
}

fn required_string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    let string = value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("invalid PR watch field {key}"))?;
    if string.encode_utf16().count() > MAX_FIELD_UNITS {
        return Err(format!("PR watch field {key} exceeded its length limit"));
    }
    Ok(string)
}

fn optional_string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn required_bool(value: &Value, key: &str) -> Result<bool, String> {
    value
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("invalid PR watch field {key}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(name: &str, state: &str, conclusion: &str) -> Value {
        json!({"name":name,"state":state,"conclusion":conclusion})
    }

    fn params() -> Value {
        json!({
            "pr":{
                "state":"open",
                "isDraft":false,
                "headSha":"head-1",
                "updatedAt":"2026-01-01T00:00:00Z",
                "reviewDecision":"APPROVED",
                "checksStatus":"SUCCESS",
                "mergeable":"MERGEABLE",
                "mergeStateStatus":"CLEAN",
                "source":{"capabilities":{"autoMerge":true,"expectedHeadMerge":true}}
            },
            "details":{
                "commits":[{"oid":"head-1"}],
                "checks":[check("unit","SUCCESS","SUCCESS")],
                "reviews":[]
            },
            "reviewThreads":[]
        })
    }

    #[test]
    fn summary_only_returns_the_passive_blocker_key() -> Result<(), String> {
        let mut pr = params()["pr"].clone();
        pr["reviewDecision"] = json!("review_required");
        let result = evaluate(&json!({"pr":pr}))?;
        assert_eq!(
            result["passiveBlockerKey"],
            json!(
                r#"["passive","2026-01-01T00:00:00Z","REVIEW_REQUIRED","SUCCESS","MERGEABLE","CLEAN"]"#
            )
        );
        assert!(result.is_object());
        Ok(())
    }

    #[test]
    fn reports_green_readiness_and_fails_closed_on_missing_required_fields() -> Result<(), String> {
        let result = evaluate(&params())?;
        assert_eq!(result["autoMergeReady"], true);
        assert_eq!(result["issueKey"], Value::Null);

        let mut incomplete = params();
        incomplete["pr"]
            .as_object_mut()
            .ok_or("missing pr")?
            .remove("checksStatus");
        // Some providers expose individual checks without an aggregate.
        assert_eq!(evaluate(&incomplete)?["autoMergeReady"], true);
        incomplete["pr"]["reviewDecision"] = json!("changes_requested");
        assert_eq!(evaluate(&incomplete)?["autoMergeReady"], false);
        incomplete["pr"]["reviewDecision"] = json!("APPROVED");
        incomplete["pr"]
            .as_object_mut()
            .ok_or("missing pr")?
            .remove("isDraft");
        assert_eq!(evaluate(&incomplete)?["autoMergeReady"], false);
        Ok(())
    }

    #[test]
    fn pending_checks_omit_issue_key_and_block_auto_merge() -> Result<(), String> {
        let mut input = params();
        input["details"]["checks"] = json!([check("unit", "IN_PROGRESS", "")]);
        let result = evaluate(&input)?;
        assert_eq!(result["autoMergeReady"], false);
        assert!(result.get("issueKey").is_none());
        Ok(())
    }

    #[test]
    fn returns_indices_and_issue_key_with_js_utf16_stable_sorting() -> Result<(), String> {
        let mut input = params();
        input["pr"]["mergeStateStatus"] = json!("BLOCKED");
        input["pr"]["reviewDecision"] = json!("CHANGES_REQUESTED");
        input["details"]["checks"] = json!([
            check("😀", "FAILURE", ""),
            check("\u{e000}", "ERROR", ""),
            check("ok", "SUCCESS", "SUCCESS")
        ]);
        input["details"]["reviews"] = json!([
            {"id":"review-1","state":"CHANGES_REQUESTED"},
            {"id":"review-2","state":"APPROVED"}
        ]);
        input["reviewThreads"] = json!([
            {"id":"thread-1","isResolved":false,"isOutdated":true,"comments":[{"id":"c2"},{"id":"c1"}]},
            {"id":"thread-2","isResolved":true,"isOutdated":false,"comments":[]}
        ]);

        let result = evaluate(&input)?;
        assert_eq!(result["failedCheckIndices"], json!([0, 1]));
        assert_eq!(result["unresolvedThreadIndices"], json!([0]));
        assert_eq!(result["blockingReviewIndices"], json!([0]));
        assert_eq!(result["mergeIssue"], "REVIEW");
        assert_eq!(result["autoMergeReady"], false);

        let issue_key = result["issueKey"].as_str().ok_or("missing issue key")?;
        assert_eq!(
            issue_key,
            r#"["head-1","REVIEW",[["😀","FAILURE","",""],["","ERROR","",""]],[["thread-1",true,["c1","c2"]]],["review-1"]]"#
        );
        let parsed: Value = serde_json::from_str(issue_key).map_err(|error| error.to_string())?;
        assert_eq!(parsed[0], "head-1");
        assert_eq!(parsed[1], "REVIEW");
        assert_eq!(parsed[2][0][0], "😀");
        assert_eq!(parsed[2][1][0], "\u{e000}");
        assert_eq!(parsed[3][0], json!(["thread-1", true, ["c1", "c2"]]));
        assert_eq!(parsed[4], json!(["review-1"]));
        Ok(())
    }

    #[test]
    fn behind_with_queue_enabled_omits_blocker_and_allows_auto_merge() -> Result<(), String> {
        let mut without_queue = params();
        without_queue["pr"]["mergeStateStatus"] = json!("BEHIND");
        let blocked = evaluate(&without_queue)?;
        assert_eq!(blocked["mergeIssue"].as_str(), Some("BEHIND"));
        assert_eq!(blocked["autoMergeReady"].as_bool(), Some(false));

        let mut with_queue = without_queue.clone();
        with_queue["queueEnabled"] = json!(true);
        let ready = evaluate(&with_queue)?;
        assert_eq!(ready["mergeIssue"], Value::Null);
        assert_eq!(ready["issueKey"], Value::Null);
        assert_eq!(ready["autoMergeReady"].as_bool(), Some(true));

        with_queue["pr"]["checksStatus"] = json!("PENDING");
        let pending = evaluate(&with_queue)?;
        assert_eq!(pending["mergeIssue"], Value::Null);
        assert_eq!(pending["autoMergeReady"].as_bool(), Some(false));
        Ok(())
    }

    #[test]
    fn queue_removal_ignores_manual_and_dedupes_across_head_pushes() -> Result<(), String> {
        let mut manual = params();
        manual["mergeQueueRemoval"] = json!({
            "id": "rem-manual",
            "removedAt": "2026-12-22T00:00:00Z",
            "reason": "manual"
        });
        let manual_result = evaluate(&manual)?;
        assert_eq!(manual_result["mergeIssue"], Value::Null);
        assert_eq!(manual_result["issueKey"], Value::Null);

        let mut failed_a = params();
        failed_a["mergeQueueRemoval"] = json!({
            "id": "rem-1",
            "removedAt": "2026-12-22T00:00:00Z",
            "reason": "checks-failed"
        });
        let result_a = evaluate(&failed_a)?;
        assert_eq!(result_a["mergeIssue"].as_str(), Some("QUEUE_REMOVED"));
        assert_eq!(result_a["autoMergeReady"].as_bool(), Some(false));

        let mut failed_b = failed_a.clone();
        failed_b["details"]["commits"] = json!([{ "oid": "head-2" }]);
        let result_b = evaluate(&failed_b)?;
        assert_eq!(result_a["issueKey"], result_b["issueKey"]);
        Ok(())
    }
}
