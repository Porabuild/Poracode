//! `github_actions`.

use super::*;

const RUN_LOG_DEFAULT_CHARS: u64 = 40_000;

impl ReviewCall<'_> {
    pub(super) fn github_actions(&self) -> Result<Value, String> {
        let action = self.args["action"].as_str().unwrap_or_default();
        let (method, fields): (&str, &[&str]) = match action {
            "list_workflows" => ("ghListWorkflows", &[]),
            "list_runs" => ("ghListWorkflowRuns", &["workflowId"]),
            "get_log" => (
                "ghGetWorkflowRunLog",
                &["runId", "jobId", "failedOnly", "maxChars"],
            ),
            "get_run" => ("ghGetWorkflowRun", &["runId"]),
            "get_definition" => ("ghGetWorkflowDefinition", &["workflowId", "ref"]),
            "dispatch" => ("ghDispatchWorkflow", &["workflowId", "inputs", "ref"]),
            "rerun" => ("ghRerunWorkflowRun", &["runId", "failedOnly"]),
            "cancel" => ("ghCancelWorkflowRun", &["runId"]),
            "delete" => ("ghDeleteWorkflowRun", &["runId"]),
            other => return Err(format!("Unsupported github_actions action: {other}")),
        };
        let mut payload = self.picked(fields);
        let account = self
            .args
            .get("ghAccount")
            .or_else(|| self.project.get("ghAccount"))
            .filter(|account| !account.is_null());
        if let Some(account) = account {
            payload["ghAccount"] = account.clone();
        }
        match action {
            "get_log" => {
                payload["failedOnly"] = json!(self.args["failedOnly"].as_bool().unwrap_or(true));
                payload["maxChars"] = json!(
                    self.args["maxChars"]
                        .as_u64()
                        .unwrap_or(RUN_LOG_DEFAULT_CHARS)
                );
            }
            "rerun" => {
                payload["failedOnly"] = json!(self.args["failedOnly"].as_bool().unwrap_or(false));
            }
            "dispatch" if payload.get("inputs").is_none() => payload["inputs"] = json!({}),
            _ => {}
        }
        let result = self.forge(method, payload)?;
        if matches!(action, "dispatch" | "rerun" | "cancel" | "delete") {
            return Ok(json!({ "projectId": self.project["id"], "action": action, "ok": true }));
        }
        Ok(result)
    }
}
