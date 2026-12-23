//! `manage_experiment`: reads, rename and manual crown selection are the
//! host's. Launch, judge, merge, publish and cleanup are workflows of the
//! desktop client, which the host admits and relays.

use serde_json::{Value, json};

use super::arg_values::page;
use super::host::{arg, object};
use super::*;

mod workflow;

const PAGE: u64 = 30;

impl AppControlsMcpServer {
    pub(super) fn experiment_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        (name == "manage_experiment").then(|| {
            if workflow::is_workflow(arg(args, "action")) {
                self.run_experiment_workflow(args, identity)
            } else {
                self.manage_experiment(args)
            }
        })
    }

    fn manage_experiment(&self, args: &Value) -> Result<Value, String> {
        let snapshot = self.read_op("experiment_snapshot", json!({}))?;
        let revision = &snapshot["revision"];
        let records = &snapshot["records"];
        let action = arg(args, "action");
        if action == "list" {
            return self.list_experiments(args, revision, records);
        }
        let id = arg(args, "experimentId");
        let record = records.get(id).ok_or("Experiment not found.")?;
        match action {
            "get" => {
                let mut record = record.clone();
                if args["includePrompt"] != true
                    && let Some(record) = record.as_object_mut()
                {
                    record.remove("prompt");
                    record.remove("segments");
                }
                // The owner token is what proves a worktree may be removed.
                for candidate in record["candidates"].as_array_mut().into_iter().flatten() {
                    if let Some(candidate) = candidate.as_object_mut() {
                        candidate.remove("worktreeOwnerToken");
                    }
                }
                Ok(json!({ "revision": revision, "experiment": record }))
            }
            "cancel_judge" => {
                self.call_supervisor("cancelJudgeExperiment", json!({ "experimentId": id }))?;
                Ok(json!({ "experimentId": id, "cancellationRequested": true }))
            }
            "candidate_stats" => {
                let thread = arg(args, "threadId");
                let path = record["candidates"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|candidate| candidate["threadId"] == thread)
                    .filter(|candidate| candidate["worktreeState"] == "owned")
                    .and_then(|candidate| candidate["worktreePath"].as_str())
                    .ok_or("This candidate has no owned worktree to compare.")?;
                let checkout = self.checkout_at(arg(record, "projectId"), Some(path.to_owned()))?;
                let stats = self.call_supervisor(
                    "getExperimentCandidateStats",
                    checkout.request(json!({ "baseRef": record["baseCommit"] })),
                )?;
                Ok(json!({ "experimentId": id, "threadId": thread, "stats": stats }))
            }
            _ => self.edit_experiment(args, revision, record.clone()),
        }
    }

    fn list_experiments(
        &self,
        args: &Value,
        revision: &Value,
        records: &Value,
    ) -> Result<Value, String> {
        let project = args["projectId"].as_str();
        if let Some(project) = project {
            self.require_project(project)?;
        }
        let mut matches: Vec<&Value> = records
            .as_object()
            .into_iter()
            .flatten()
            .map(|(_, record)| record)
            .filter(|record| project.is_none_or(|project| record["projectId"] == project))
            .collect();
        matches.sort_by(|left, right| {
            arg(right, "updatedAt")
                .cmp(arg(left, "updatedAt"))
                .then_with(|| arg(left, "id").cmp(arg(right, "id")))
        });
        let mut answer = page(args, "experiments", &matches, Some(PAGE), |record| {
            json!({
                "id": record["id"],
                "projectId": record["projectId"],
                "title": record["title"],
                "status": record["status"],
                "candidateCount": record["candidates"].as_array().map_or(0, Vec::len),
                "winnerThreadId": record["winnerThreadId"],
            })
        });
        answer["revision"] = json!(revision);
        Ok(answer)
    }

    /// Rename and crown selection replace the record at the revision the
    /// caller read, through the writer's own checks.
    fn edit_experiment(
        &self,
        args: &Value,
        revision: &Value,
        mut record: Value,
    ) -> Result<Value, String> {
        let id = arg(args, "experimentId").to_owned();
        let now = super::now_iso_utc();
        let candidates: Vec<String> = record["candidates"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|candidate| candidate["threadId"].as_str().map(str::to_owned))
            .collect();
        let mut rows = Vec::new();
        if args["action"] == "rename" {
            let title = arg(args, "title").trim().to_owned();
            if title.is_empty() {
                return Err("title must not be blank.".to_owned());
            }
            if record["title"] != title.as_str() {
                record["title"] = json!(title);
                record["updatedAt"] = json!(now);
            }
            rows = candidates
                .iter()
                .map(|thread| json!({ "threadId": thread, "groupName": title }))
                .collect();
        } else {
            let thread = arg(args, "threadId");
            if !candidates.iter().any(|candidate| candidate == thread) {
                return Err("Choose a candidate from this experiment.".to_owned());
            }
            if record["crown"]["source"] != "user" || record["crown"]["threadId"] != thread {
                record["crown"] = json!({ "source": "user", "threadId": thread, "createdAt": now });
                record["updatedAt"] = json!(now);
            }
        }
        let mut intent = json!({
            "phase": "preflight",
            "baseline": revision,
            "now": now,
            "command": {
                "kind": "replace",
                "experimentId": id,
                "revision": args["revision"],
                "record": record,
                "rows": rows,
            },
        });
        let plan = self.read_op("experiment_intent", intent.clone())?;
        refusal(&plan, "plan")?;
        intent["phase"] = json!("apply");
        intent["proof"] = plan["proof"].clone();
        let applied = self.read_op("experiment_intent", intent)?;
        refusal(&applied, "applied")?;
        let touched: Vec<&str> = candidates.iter().map(String::as_str).collect();
        self.publish_threads_changed(&touched);
        self.events.publish(json!({ "type": "catalog-changed" }));
        Ok(json!({ "ok": true, "experimentId": id, "revision": applied["revision"] }))
    }
}

fn refusal(outcome: &Value, expected: &str) -> Result<(), String> {
    match outcome["status"].as_str() {
        Some(status) if status == expected => Ok(()),
        Some("revision_conflict") => Err(
            "The experiments changed. Call manage_experiment get again and use the new revision."
                .to_owned(),
        ),
        status => Err(format!(
            "The experiment was not changed: {}.",
            status.unwrap_or("unknown outcome")
        )),
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let id = || json!({ "type": "string", "minLength": 1 });
    let variant = |action: &str, required: &[&str], mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        let mut required = required.to_vec();
        required.push("action");
        object(&required, properties)
    };
    let edit = |action: &str, field: &str| {
        let mut properties = json!({ "experimentId": id(), "revision": id() });
        properties[field] = id();
        variant(action, &["experimentId", "revision", field], properties)
    };
    vec![tool(
        "manage_experiment",
        "experiments",
        "Manage experiments on this host. list discovers experiments and get returns the revision, candidates and crown. Set includePrompt for the original prompt. candidate_stats compares a candidate worktree with its base commit. rename and select_winner (a manual crown) need the current revision. Use cancel_judge to stop judging. launch takes the composer prompt, base branch and candidate configurations. launch, judge, merge_winner, create_pr, retry_cleanup and discard run in the owning desktop app and take a fresh operationKey; all but launch also take the current revision. Reuse the key for a retry and check current state before retrying a failed workflow. Request user authorization before publishing, merging or discarding.",
        false,
        false,
        json!({ "type": "object", "oneOf": ([
            variant("list", &[], json!({
                "projectId": id(),
                "offset": { "type": "integer", "minimum": 0 },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": PAGE },
            })),
            variant("get", &["experimentId"], json!({ "experimentId": id(), "includePrompt": { "type": "boolean" } })),
            variant("candidate_stats", &["experimentId", "threadId"], json!({ "experimentId": id(), "threadId": id() })),
            variant("cancel_judge", &["experimentId"], json!({ "experimentId": id() })),
            edit("rename", "title"),
            edit("select_winner", "threadId"),
        ].into_iter().chain(workflow::variants()).collect::<Vec<_>>()) }),
    )]
}

#[cfg(test)]
mod tests;
