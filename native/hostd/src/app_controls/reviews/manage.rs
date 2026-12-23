//! `review_manage`: the app's account-scoped review controls.

use super::get_pr::capped_diff;
use super::*;
use crate::command_receipts::CommandReceipt;

const ROUTE: &str = "app-controls:review-manage";

impl ReviewCall<'_> {
    pub(super) fn manage(&self) -> Result<Value, String> {
        let action = self.args["action"].as_str().unwrap_or_default();
        let number = ["prNumber"];
        let read = match action {
            "list_labels" => Some(("forgeListPrLabelCandidates", self.picked(&number))),
            "list_reviewers" => Some((
                "forgeListPrReviewerCandidates",
                self.picked(&["prNumber", "query"]),
            )),
            "viewed_files" => Some(("forgeGetPrViewedFiles", self.picked(&number))),
            "get_stack" => Some(("forgeGetPrStack", self.picked(&number))),
            "commit_diff" => {
                let result =
                    self.forge("forgeGetPrCommitDiff", self.picked(&["prNumber", "commit"]))?;
                return Ok(capped_diff(result["diff"].as_str().unwrap_or_default()));
            }
            _ => None,
        };
        if let Some((method, payload)) = read {
            return self.forge(method, payload);
        }

        // A retried operation key returns the first result instead of
        // publishing the change twice.
        let command_id = format!(
            "{ROUTE}:{}",
            self.args["operationKey"].as_str().unwrap_or_default()
        );
        let mut request = self.args.clone();
        if let Some(fields) = request.as_object_mut() {
            fields.remove("operationKey");
        }
        let receipt = match CommandReceipt::claim_as(
            Some((&self.server.db, &command_id)),
            ROUTE,
            Some("app-controls"),
            &request,
        ) {
            Ok(receipt) => receipt,
            Err(earlier) if earlier.status == 200 => {
                return serde_json::from_slice(&earlier.body).map_err(|error| error.to_string());
            }
            Err(earlier) => {
                return Err(earlier
                    .error_message()
                    .unwrap_or_else(|| "The operation could not be started.".to_owned()));
            }
        };
        // A failure from here on leaves the receipt uncertain: the change may
        // have reached the source host.
        let result = self.mutate(action)?;
        receipt.complete(&result);
        Ok(result)
    }

    fn mutate(&self, action: &str) -> Result<Value, String> {
        let (method, fields): (&str, &[&str]) = match action {
            "set_labels" => ("forgeSetPrLabels", &["add", "remove"]),
            "request_reviewers" => ("forgeRequestPrReviewers", &["add", "remove"]),
            "convert_to_draft" => ("forgeConvertPrToDraft", &[]),
            "set_file_viewed" => ("forgeSetPrFileViewed", &["path", "fingerprint"]),
            "edit_comment" => (
                "forgeEditPrComment",
                &["commentId", "threadId", "body", "expectedBody"],
            ),
            "set_reaction" => ("forgeSetPrReaction", &["subjectId", "content", "reacted"]),
            "submit_draft" => (
                "forgeSubmitPrReviewDraft",
                &["decision", "body", "expectedHeadSha", "comments"],
            ),
            "enqueue" => ("forgeEnqueuePr", &["expectedHeadSha"]),
            "dequeue" => ("forgeDequeuePr", &[]),
            "link_stack" => ("forgeLinkPrStack", &[]),
            "restack" => ("forgeRestackPr", &["expectedLayers", "targetBaseBranch"]),
            "merge_stack" => (
                "forgeMergePrStack",
                &["stackNumber", "expectedLayers", "method"],
            ),
            other => return Err(format!("Unsupported review action: {other}")),
        };
        let mut payload = self.picked(fields);
        payload["prNumber"] = self.pr_number();
        let done = self.forge(method, payload)?;
        if action == "set_file_viewed" {
            return Ok(json!({ "updated": true, "viewedFiles": done }));
        }
        if matches!(action, "link_stack" | "restack" | "merge_stack") {
            return Ok(done);
        }
        Ok(self.with_pull_request(&self.pr_number(), json!({ "updated": true })))
    }
}
