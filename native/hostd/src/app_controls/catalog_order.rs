//! Manual sidebar order and the remembered New Thread choices of a project.

use serde_json::{Value, json};

use super::host::{arg, object, text};
use super::*;
use crate::command_receipts::CommandReceipt;

const ORDER_ROUTE: &str = "app-controls:catalog-order";
const DRAFT_ROUTE: &str = "app-controls:project-draft-config";

impl AppControlsMcpServer {
    pub(super) fn catalog_order_tool(
        &self,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value) -> Result<Value, String> = match name {
            "reorder_project" => Self::reorder_project,
            "reorder_thread" => Self::reorder_thread,
            "set_project_draft_config" => Self::set_project_draft_config,
            _ => return None,
        };
        Some(run(self, args))
    }

    /// Applies one edit per `operationKey`: a retry gets the first answer
    /// instead of moving rows again.
    fn once(
        &self,
        route: &str,
        args: &Value,
        edit: impl FnOnce() -> Result<bool, String>,
    ) -> Result<Value, String> {
        let command = format!("{route}:{}", arg(args, "operationKey"));
        let receipt = match CommandReceipt::claim_as(
            Some((&self.db, &command)),
            route,
            Some("app-controls"),
            args,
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
        // The writer applies an edit whole or not at all, so a refusal leaves
        // the key usable.
        let changed = edit().inspect_err(|_| receipt.reset())?;
        let answer = json!({ "changed": changed });
        receipt.complete(&answer);
        Ok(answer)
    }

    fn reorder_project(&self, args: &Value) -> Result<Value, String> {
        self.once(ORDER_ROUTE, args, || self.move_project(args))
    }

    fn reorder_thread(&self, args: &Value) -> Result<Value, String> {
        self.once(ORDER_ROUTE, args, || self.move_threads(args))
    }

    fn set_project_draft_config(&self, args: &Value) -> Result<Value, String> {
        self.once(DRAFT_ROUTE, args, || self.save_draft_config(args))
    }

    fn move_project(&self, args: &Value) -> Result<bool, String> {
        let result = self.catalog_intent(json!({
            "kind": "reorder-project",
            "projectId": args["projectId"],
            "targetProjectId": args["targetProjectId"],
            "placement": args["placement"],
        }))?;
        let changed = reordered(&result)?;
        if changed {
            self.events
                .publish(json!({ "type": "remote-projects-changed" }));
        }
        Ok(changed)
    }

    fn move_threads(&self, args: &Value) -> Result<bool, String> {
        let thread = arg(args, "threadId");
        let flat = args["scope"] == "catalog";
        if flat && args.get("threadIds").is_some() {
            return Err("Flat catalog order moves a single thread. Omit threadIds.".to_owned());
        }
        let ids = args
            .get("threadIds")
            .cloned()
            .unwrap_or_else(|| json!([thread]));
        let result = self.catalog_intent(json!({
            "kind": "reorder-threads",
            "projectId": args["projectId"],
            "anchorThreadId": thread,
            "threadIds": ids,
            "targetThreadId": args["targetThreadId"],
            "placement": args["placement"],
            "scope": if flat { "catalog" } else { "project" },
        }))?;
        let changed = reordered(&result)?;
        if changed {
            let ids: Vec<&str> = ids
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            self.publish_threads_changed(&ids);
        }
        Ok(changed)
    }

    fn save_draft_config(&self, args: &Value) -> Result<bool, String> {
        let id = arg(args, "projectId");
        self.require_project(id)?;
        if args["lastDraftConfig"].get("importedFrom").is_some() {
            return Err("lastDraftConfig cannot carry imported transcript fields.".to_owned());
        }
        poracode_hostdb_writer::reader::validate_optional_thread_mode(
            &args["lastDraftConfig"],
            "lastDraftConfig.mode",
        )?;
        let changed = self.catalog_intent(json!({
            "kind": "project-draft",
            "projectId": id,
            "lastDraftConfig": args["lastDraftConfig"],
        }))?;
        if changed == true {
            self.events
                .publish(json!({ "type": "remote-projects-changed" }));
        }
        Ok(changed == true)
    }
}

/// Whether rows moved; a refused move is an error.
fn reordered(result: &Value) -> Result<bool, String> {
    let ids = || result["threadIds"].to_string();
    match result["status"].as_str() {
        Some("applied") => Ok(true),
        Some("noop") => Ok(false),
        Some("project_missing") => Err("Project not found.".to_owned()),
        Some("target_missing") => Err("The target of the move was not found.".to_owned()),
        Some("thread_missing") => Err(format!("Threads not found: {}", ids())),
        Some("project_mismatch") => Err(format!("Threads belong to another project: {}", ids())),
        Some("anchor_mismatch") => Err("threadIds must start with threadId.".to_owned()),
        Some("block_duplicate") => Err("threadIds must not repeat.".to_owned()),
        _ => Err("The order could not be changed.".to_owned()),
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let placement = || json!({ "type": "string", "enum": ["before", "after"] });
    let operation = || json!({ "type": "string", "minLength": 8, "maxLength": 128 });
    vec![
        tool(
            "reorder_project",
            "projects",
            "Move a project before or after another project in this host's manual sidebar order. Both project IDs must belong to this host. Use a unique operationKey per intended move and reuse the same key if the response is lost.",
            false,
            false,
            object(
                &["projectId", "targetProjectId", "placement", "operationKey"],
                json!({
                    "projectId": text(),
                    "targetProjectId": text(),
                    "placement": placement(),
                    "operationKey": operation(),
                }),
            ),
        ),
        tool(
            "reorder_thread",
            "threads",
            "Move a thread before or after another thread in this host's manual sidebar order. Pass the source projectId. Default scope:project keeps the move within that project. To drag a group or worktree block, provide its threadIds with threadId as the first entry; the host preserves their existing order. Scope:catalog moves a single thread across the flat list without changing its project. Use a unique operationKey for each intended move and reuse it after a lost response.",
            false,
            false,
            object(
                &[
                    "projectId",
                    "threadId",
                    "targetThreadId",
                    "placement",
                    "operationKey",
                ],
                json!({
                    "projectId": text(),
                    "threadId": text(),
                    "targetThreadId": text(),
                    "placement": placement(),
                    "threadIds": { "type": "array", "items": text(), "minItems": 1, "maxItems": 500 },
                    "scope": { "type": "string", "enum": ["project", "catalog"], "default": "project" },
                    "operationKey": operation(),
                }),
            ),
        ),
        tool(
            "set_project_draft_config",
            "projects",
            "Save or clear the project’s remembered New Thread composer choices. Read lastDraftConfig from get_project first. Pass the full replacement in lastDraftConfig, or null to clear it. This updates only the saved draft. Choose a unique operationKey for each edit and reuse it if the reply is lost.",
            false,
            false,
            object(
                &["projectId", "lastDraftConfig", "operationKey"],
                json!({
                    "projectId": text(),
                    "lastDraftConfig": { "type": ["object", "null"] },
                    "operationKey": operation(),
                }),
            ),
        ),
    ]
}
