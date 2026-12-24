//! The experiment workflows the owning desktop runs. The host checks the
//! request against its records, sends it once per `operationKey`, and reports
//! what the desktop confirmed.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::super::host::{AppReceipt, arg, object, text};
use super::super::thread_launch::{composer_config_schema, launch_segments};
use super::super::*;

const ROUTE: &str = "app-controls:manage_experiment";
const NO_DESKTOP: &str = "Experiment workflows require the owning desktop client.";
const ACTIONS: [&str; 6] = [
    "launch",
    "judge",
    "merge_winner",
    "create_pr",
    "retry_cleanup",
    "discard",
];
/// Workflows that remove candidate threads, so a candidate cannot run them.
const RETIRES_CANDIDATES: [&str; 3] = ["merge_winner", "discard", "retry_cleanup"];

pub(super) fn is_workflow(action: &str) -> bool {
    ACTIONS.contains(&action)
}

impl AppControlsMcpServer {
    pub(super) fn run_experiment_workflow(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let digest: String = Sha256::digest(arg(args, "operationKey").as_bytes())
            .iter()
            .take(16)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let command = format!("app-controls:experiment-workflow:{digest}");
        let receipt = match self.claim_app_command(&command, ROUTE, args)? {
            AppReceipt::Run(receipt) => receipt,
            AppReceipt::Replayed(answer) => return Ok(answer),
        };
        // A new experiment is named after the request, so a retry names the
        // same one. The desktop names its worktree branches after it.
        let id = if args["action"] == "launch" {
            digest.clone()
        } else {
            arg(args, "experimentId").to_owned()
        };
        let input = match self.admit_experiment_workflow(args, &id, identity) {
            Ok(input) => input,
            Err(error) => {
                receipt.reset();
                return Err(error);
            }
        };
        let Some(desktop) = &self.desktop else {
            receipt.reset();
            return Err(NO_DESKTOP.to_owned());
        };
        let reply = desktop.send(
            "experiment-workflow",
            json!({ "version": 1, "input": input, "experimentId": id }),
        );
        let uncertain = |detail: &str| {
            format!("{detail} Inspect experiment {id} and its Git state before retrying.")
        };
        match reply {
            Ok(reply) if reply["type"] == "not-started" => {
                receipt.reset();
                Err(reply["message"]
                    .as_str()
                    .unwrap_or("The desktop did not start the workflow.")
                    .to_owned())
            }
            Ok(reply) if reply["experimentId"] == id.as_str() && reply["ok"].is_boolean() => {
                let answer = json!({ "ok": reply["ok"], "experimentId": id });
                receipt.complete(&answer);
                Ok(answer)
            }
            Ok(_) => {
                receipt.uncertain();
                Err(uncertain("The desktop did not confirm the workflow."))
            }
            Err(error) => {
                receipt.uncertain();
                Err(uncertain(&error))
            }
        }
    }

    /// Returns the request to send once the records still allow it.
    fn admit_experiment_workflow(
        &self,
        args: &Value,
        id: &str,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        if self.desktop.is_none() {
            return Err(NO_DESKTOP.to_owned());
        }
        let snapshot = self.read_op("experiment_snapshot", json!({}))?;
        let record = snapshot["records"].get(id);
        let mut input = args.clone();
        if args["action"] == "launch" {
            if record.is_some() {
                return Err(format!(
                    "Experiment {id} already exists. Read it before launching again."
                ));
            }
            self.require_project(arg(args, "projectId"))?;
            if let Some(segments) = args.get("segments") {
                input["segments"] = json!(launch_segments(segments, arg(args, "prompt"))?);
            }
            return Ok(input);
        }
        let record = record.ok_or("Experiment not found.")?;
        if snapshot["revision"] != args["revision"] {
            return Err("Experiment revision changed. Read the experiment again.".to_owned());
        }
        let from_candidate = identity.thread_id.as_deref().is_some_and(|caller| {
            record["candidates"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|candidate| candidate["threadId"] == caller)
        });
        if from_candidate && RETIRES_CANDIDATES.contains(&arg(args, "action")) {
            return Err("Run this workflow from a thread outside the experiment.".to_owned());
        }
        Ok(input)
    }
}

/// The argument shapes of the workflow actions.
pub(super) fn variants() -> Vec<Value> {
    let key = || json!({ "type": "string", "minLength": 8, "maxLength": 128 });
    let boolean = || json!({ "type": "boolean" });
    let variant = |action: &str, required: &[&str], mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        properties["operationKey"] = key();
        let mut required = required.to_vec();
        required.extend(["action", "operationKey"]);
        object(&required, properties)
    };
    let target = |action: &str| {
        variant(
            action,
            &["experimentId", "revision"],
            json!({ "experimentId": text(), "revision": text() }),
        )
    };
    let candidate = object(
        &["agentKind", "config", "presentationMode"],
        json!({
            "agentKind": text(),
            "agentInstanceId": text(),
            "agentLabel": text(),
            "config": composer_config_schema(),
            "presentationMode": { "type": "string", "enum": ["gui", "terminal"] },
        }),
    );
    let selection = object(
        &["agentKind", "model", "fast"],
        json!({
            "agentKind": text(),
            "model": { "type": "string" },
            "effort": { "type": "string" },
            "fast": boolean(),
            "mode": { "type": "string", "enum": ["changes", "responses"] },
        }),
    );
    vec![
        variant(
            "launch",
            &["projectId", "prompt", "baseBranch", "candidates"],
            json!({
                "projectId": text(),
                "prompt": { "type": "string", "minLength": 1, "maxLength": 100_000 },
                "segments": { "type": "array", "items": { "type": "object" } },
                "baseBranch": text(),
                "candidates": { "type": "array", "minItems": 2, "maxItems": 8, "items": candidate },
            }),
        ),
        variant(
            "judge",
            &["experimentId", "revision"],
            json!({ "experimentId": text(), "revision": text(), "selection": selection }),
        ),
        target("merge_winner"),
        variant(
            "create_pr",
            &["experimentId", "revision", "threadId"],
            json!({ "experimentId": text(), "revision": text(), "threadId": text() }),
        ),
        target("retry_cleanup"),
        target("discard"),
    ]
}
