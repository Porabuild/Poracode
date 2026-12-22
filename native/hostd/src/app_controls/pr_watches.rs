//! `pr_watch`, through the same commands the PR Watch panel uses.

use super::args::check_args;
use super::*;

const UNAVAILABLE: &str = "This host cannot manage PR watches.";

pub(super) fn specs() -> Vec<ToolSpec> {
    let id = json!({ "type": "string", "minLength": 1 });
    let number = json!({ "type": "integer", "minimum": 1 });
    let variant = |action: &str, required: &[&str], properties: Value| {
        let mut all_required = vec!["action"];
        all_required.extend(required);
        let mut all = json!({ "action": { "const": action } });
        if let (Some(all), Value::Object(properties)) = (all.as_object_mut(), properties) {
            all.extend(properties);
        }
        json!({
            "type": "object", "additionalProperties": false,
            "required": all_required, "properties": all,
        })
    };
    let by_number = |action: &str| {
        variant(
            action,
            &["projectId", "prNumber"],
            json!({ "projectId": id, "prNumber": number }),
        )
    };
    let schema = json!({
        "type": "object",
        "oneOf": [
            variant("list", &[], json!({ "projectId": id })),
            by_number("get"),
            by_number("check"),
            variant(
                "save",
                &["projectId", "prNumber", "headBranch", "watchEnabled", "autoMerge"],
                json!({
                    "projectId": id,
                    "prNumber": number,
                    "headBranch": id,
                    "worktreePath": id,
                    "watchEnabled": { "type": "boolean" },
                    "autoMerge": { "type": "boolean" },
                    "agentKind": id,
                    "config": { "type": "object" },
                    "reviewScope": {
                        "type": "object",
                        "description": "version (1), forge, host, repository and account, from review_repository."
                    },
                }),
            ),
            by_number("delete"),
            variant(
                "sync_agent",
                &["projectId", "agentKind", "config"],
                json!({ "projectId": id, "agentKind": id, "config": { "type": "object" } }),
            ),
        ],
    });
    vec![tool(
        "pr_watch",
        "schedules",
        "List, read, check, configure, or delete PR Watch entries and refresh their helper-agent configuration. Use the repository and account from review_repository to set reviewScope for a new watch. Enabling automated fixes or merging requires the user's explicit authorization.",
        false,
        false,
        schema,
    )]
}

impl AppControlsMcpServer {
    pub(super) fn pr_watch_tool(&self, name: &str, args: &Value) -> Option<Result<Value, String>> {
        let spec = &self.tools[*self.tools_by_name.get(name)?];
        (spec.name == "pr_watch").then(|| {
            check_args(&spec.input_schema, args)?;
            self.manage_pr_watch(args)
        })
    }

    fn pr_watch_host(&self) -> Result<Arc<crate::durable::DurableServices>, String> {
        self.durable
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or_else(|| UNAVAILABLE.to_owned())
    }

    fn manage_pr_watch(&self, args: &Value) -> Result<Value, String> {
        let action = args["action"].as_str().unwrap_or_default();
        let project_id = args["projectId"].as_str();
        let project = project_id.map(|id| self.require_project(id)).transpose()?;
        let project_id = project_id.unwrap_or_default();
        let number = args["prNumber"].as_i64().unwrap_or_default();
        match action {
            "list" => {
                let mut listed = self.db.pr_watches()?;
                let mut watches = listed["prWatches"].take();
                if let (Some(project), Some(watches)) = (&project, watches.as_array_mut()) {
                    watches.retain(|watch| watch["projectId"] == project["id"]);
                }
                return Ok(json!({ "watches": watches }));
            }
            "get" => return Ok(json!({ "watch": self.db.pr_watch(project_id, number) })),
            "check" => {
                if !self
                    .pr_watch_host()?
                    .check_existing_pr_watch(project_id, number)?
                {
                    return Err("PR watch not found.".to_owned());
                }
            }
            "save" => {
                if let (Some(project), Some(path)) = (&project, args["worktreePath"].as_str()) {
                    self.worktree_location(project, path)?;
                }
                let mut input = args.clone();
                if let Some(fields) = input.as_object_mut() {
                    fields.remove("action");
                }
                let watch = if input.get("reviewScope").is_some() {
                    self.pr_watch_host()?.save_forge_pr_watch(&input)?
                } else {
                    self.db.save_pr_watch(&input, None, &self.events)?
                };
                return Ok(json!({ "watch": watch }));
            }
            "delete" => {
                self.db.delete_pr_watch(project_id, number, &self.events)?;
            }
            "sync_agent" => {
                self.db.sync_pr_watch_agent(
                    project_id,
                    args["agentKind"].as_str().unwrap_or_default(),
                    &args["config"],
                    &self.events,
                )?;
            }
            other => return Err(format!("Unsupported pr_watch action: {other}")),
        }
        Ok(json!({ "action": action, "ok": true }))
    }
}
