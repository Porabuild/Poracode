//! Whether an Azure DevOps pull request is ready to merge, from its reviewer
//! votes and checks.

use super::*;

/// The pull request payload alone only knows about conflicts and drafts.
pub(in crate::native_supervisor) fn merge_readiness(
    pr: &mut Value,
    reviewers: &Value,
    checks: &[Value],
) {
    let status = review::checks_status(checks);
    if let Some(status) = status {
        pr["checksStatus"] = json!(status);
    }
    let reviewers = review::rows(reviewers);
    let vote = |reviewer: &Value| reviewer["vote"].as_i64().unwrap_or(0);
    let changes = reviewers.iter().any(|r| vote(r) < 0);
    let required = reviewers
        .iter()
        .any(|r| r["isRequired"] == true && vote(r) < 5);
    if changes || required {
        pr["reviewDecision"] = json!(if changes {
            "CHANGES_REQUESTED"
        } else {
            "REVIEW_REQUIRED"
        });
        pr["mergeStateStatus"] = json!("BLOCKED");
    } else if pr["mergeable"] == "MERGEABLE" {
        pr["mergeStateStatus"] = json!(if matches!(status, Some("FAILURE" | "PENDING")) {
            "BLOCKED"
        } else {
            "CLEAN"
        });
    }
}
