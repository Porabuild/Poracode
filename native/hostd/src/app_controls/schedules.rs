//! Schedule tools. Edits and runs go through the host schedule service, so they
//! behave like the app's own commands.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, req_str, tool};
use crate::db::HOME_PROJECT_ID;
use crate::durable::{DurableServices, SHELL_AGENT_KIND, ScheduleCaller, ScheduleError};

#[cfg(test)]
mod tests;

/// The fields a client may set on a schedule.
const INPUT_FIELDS: [&str; 9] = [
    "name",
    "prompt",
    "agentKind",
    "config",
    "recurrence",
    "enabled",
    "projectId",
    "automation",
    "repositories",
];

impl AppControlsMcpServer {
    /// `None` when the operation is not a schedule tool.
    pub(super) fn schedule_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "list_schedules" => self.db.schedules(),
            "create_schedule" => self.create_schedule(args, identity),
            "update_schedule" => self.update_schedule(args),
            "run_schedule" => self.run_schedule(args),
            "delete_schedule" => self.delete_schedule(args),
            "list_schedule_runs" => req_str(args, "scheduleId").and_then(|id| {
                self.db
                    .execute_op("read_schedule_runs", &json!({ "scheduleId": id }))
                    .map_err(|e| e.message)
            }),
            "list_schedule_run_inbox" => self.schedule_inbox(args),
            "mark_schedule_run_read" => self.set_run_state(args, "unread", false),
            "mark_schedule_run_unread" => self.set_run_state(args, "unread", true),
            "archive_schedule_run" => self.set_run_state(args, "archived", true),
            "restore_schedule_run" => self.set_run_state(args, "archived", false),
            "cancel_schedule_run" => self.cancel_run(args, identity),
            _ => return None,
        })
    }

    fn schedule_service(&self) -> Result<Arc<DurableServices>, String> {
        self.durable
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
            .ok_or_else(|| "Scheduling is not available on this host.".to_owned())
    }

    fn require_schedule(&self, id: &str) -> Result<Value, String> {
        self.db
            .schedule(id)?
            .ok_or_else(|| ScheduleError::NotFound.to_string())
    }

    /// `None` and the Home scope both mean no project.
    fn schedule_project(&self, requested: &Value) -> Result<Value, String> {
        match requested {
            Value::Null => Ok(Value::Null),
            Value::String(id) if id.is_empty() || id == HOME_PROJECT_ID => Ok(Value::Null),
            Value::String(id) => {
                self.require_project(id)?;
                Ok(json!(id))
            }
            _ => Err("projectId must be a string or null.".to_owned()),
        }
    }

    fn create_schedule(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let mut input = args.as_object().cloned().unwrap_or_default();
        input.entry("enabled").or_insert(json!(true));
        let source = self.caller_thread(identity)?.unwrap_or(Value::Null);
        if !input.contains_key("agentKind") && source["agentKind"].is_string() {
            input.insert("agentKind".into(), source["agentKind"].clone());
        }
        let has_model = source["config"]["model"]
            .as_str()
            .is_some_and(|model| !model.is_empty());
        if !input.contains_key("config") && has_model {
            let same_agent = input.get("agentKind") == source.get("agentKind");
            let config: Map<String, Value> = ["model", "runtimeVariant", "effort", "fast"]
                .iter()
                .filter(|key| **key != "runtimeVariant" || same_agent)
                .filter_map(|key| {
                    let value = source["config"].get(*key).filter(|v| !v.is_null())?;
                    Some(((*key).to_owned(), value.clone()))
                })
                .collect();
            input.insert("config".into(), config.into());
        }
        if input
            .get("automation")
            .is_some_and(|automation| automation["action"] == "shell")
        {
            input.insert("agentKind".into(), json!(SHELL_AGENT_KIND));
            input.insert("config".into(), json!({ "model": SHELL_AGENT_KIND }));
        }
        if !input.contains_key("agentKind") || !input.contains_key("config") {
            return Err(
                "Provide agentKind and config when the calling thread has no defaults.".to_owned(),
            );
        }
        let project = match input.get("projectId") {
            Some(requested) => self.schedule_project(requested)?,
            None => self.schedule_project(&source["projectId"])?,
        };
        input.insert("projectId".into(), project);
        self.schedule_service()?
            .create_schedule(&input.into(), ScheduleCaller::Host)
            .map_err(|e| e.to_string())
    }

    fn update_schedule(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let mut patch = args.as_object().cloned().unwrap_or_default();
        patch.remove("id");
        let current = self.require_schedule(id)?;
        let mut input: Map<String, Value> = INPUT_FIELDS
            .iter()
            .filter_map(|key| {
                let value = current.get(*key)?;
                Some(((*key).to_owned(), value.clone()))
            })
            .collect();
        if patch
            .get("projectId")
            .is_some_and(|id| *id != current["projectId"])
        {
            input.remove("repositories");
        }
        input.extend(patch);
        if let Some(requested) = args.get("projectId") {
            input.insert("projectId".into(), self.schedule_project(requested)?);
        }
        self.schedule_service()?
            .update_schedule(id, &input.into(), ScheduleCaller::Host)
            .map_err(|e| e.to_string())
    }

    fn run_schedule(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        self.schedule_service()?
            .run_schedule_now(id, ScheduleCaller::Host)
            .map_err(|e| e.to_string())
    }

    fn delete_schedule(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        self.require_schedule(id)?;
        self.schedule_service()?
            .delete_schedule(id)
            .map_err(|e| e.to_string())?;
        Ok(json!({ "deleted": true, "id": id }))
    }

    fn schedule_inbox(&self, args: &Value) -> Result<Value, String> {
        let mut query = args.as_object().cloned().unwrap_or_default();
        query.entry("filter").or_insert(json!("unread"));
        self.db
            .execute_op("read_schedule_inbox", &query.into())
            .map_err(|e| e.message)
    }

    fn set_run_state(&self, args: &Value, field: &str, value: bool) -> Result<Value, String> {
        let mut payload = json!({ "id": req_str(args, "id")? });
        payload[field] = json!(value);
        self.db
            .update_schedule_run_state(&payload, &self.events)
            .map_err(|e| e.message)
    }

    fn cancel_run(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let run = self
            .db
            .execute_op("read_schedule_run", &json!({ "id": id }))
            .map_err(|e| e.message)?;
        if run["threadId"].as_str().is_some()
            && run["threadId"].as_str() == identity.thread_id.as_deref()
        {
            return Err("You cannot cancel your own thread.".to_owned());
        }
        let cancelled = self.schedule_service()?.cancel_schedule_run(id)?;
        Ok(json!({ "id": id, "cancelled": cancelled }))
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let object = |required: &[&str], properties: Value| {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let text = |max: u32| json!({ "type": "string", "minLength": 1, "maxLength": max });
    let zone = json!({ "type": "string", "description": "IANA time zone or UTC offset" });
    let integer = |min: u32, max: u32| json!({ "type": "integer", "minimum": min, "maximum": max });
    let kind = |name: &str| json!({ "const": name });
    let recurrence = json!({ "oneOf": [
        object(&["kind", "minute"], json!({ "kind": kind("hourly"), "minute": integer(0, 59) })),
        object(&["kind", "days", "time"], json!({
            "kind": kind("weekly"),
            "days": { "type": "array", "minItems": 1, "items": integer(0, 6),
                "description": "0 is Sunday" },
            "time": { "type": "string", "pattern": "^([01]\\d|2[0-3]):[0-5]\\d$" },
            "timeZone": zone,
        })),
        object(&["kind", "runAt"], json!({
            "kind": kind("once"), "runAt": { "type": "string", "format": "date-time" },
        })),
        object(&["kind", "every", "unit"], json!({
            "kind": kind("interval"), "every": integer(1, 999),
            "unit": { "enum": ["minutes", "hours", "days"] },
        })),
        object(&["kind", "expression", "timeZone"], json!({
            "kind": kind("cron"),
            "expression": { "type": "string", "maxLength": 120,
                "description": "Five numeric fields" },
            "timeZone": zone,
        })),
    ]});
    let config = object(
        &["model"],
        json!({
            "model": { "type": "string", "minLength": 1 },
            "runtimeVariant": { "type": "string", "minLength": 1 },
            "effort": { "type": "string" },
            "fast": { "type": "boolean" },
            "thinking": { "type": "boolean" },
            "contextSize": { "type": "string" },
            "selectionBinding": { "type": "object" },
        }),
    );
    let automation = json!({
        "type": "object",
        "description": "All of version (1), mode, maxRuntimeSeconds, maxIterations, stopOnError, misfirePolicy, retryPolicy and completionPolicy. action and endsAt are optional.",
        "required": ["version", "mode", "maxRuntimeSeconds", "maxIterations", "stopOnError",
            "misfirePolicy", "retryPolicy", "completionPolicy"],
        "properties": {
            "version": { "const": 1 },
            "mode": { "type": "object", "description":
                "{kind: new-thread} or {kind: heartbeat, targetThreadId}" },
            "maxRuntimeSeconds": integer(60, 86_400),
            "maxIterations": { "type": ["integer", "null"], "minimum": 1, "maximum": 100 },
            "stopOnError": { "type": "boolean" },
            "misfirePolicy": { "enum": ["skip", "coalesce", "run-latest"] },
            "retryPolicy": { "type": "object", "description":
                "{kind: none}, {kind: fixed, maxAttempts, delaySeconds} or {kind: exponential, maxAttempts, initialDelaySeconds, maxDelaySeconds}" },
            "completionPolicy": { "type": "object", "description":
                "{kind: none} or, for heartbeat only, {kind: ai-evaluated, stopWhen, confidenceThreshold}" },
            "action": { "enum": ["agent", "shell"], "default": "agent", "description":
                "shell runs prompt as a shell command in the project folder, without an agent; mode must be new-thread" },
            "endsAt": { "type": ["string", "null"], "format": "date-time", "description":
                "UTC time after which no scheduled run starts; null never ends" },
        },
    });
    let fields = json!({
        "name": text(120),
        "prompt": { "type": "string", "minLength": 1, "maxLength": 50_000, "description":
            "What the agent is asked, or the command when automation.action is shell (8000 characters)" },
        "agentKind": { "type": "string", "minLength": 1 },
        "config": config,
        "recurrence": recurrence,
        "enabled": { "type": "boolean" },
        "projectId": { "type": ["string", "null"], "description": "null is Home" },
        "automation": automation,
        "repositories": super::thread_lifecycle::repositories_schema(),
    });
    let mut update_fields = fields.clone();
    update_fields["repositories"]["type"] = json!(["array", "null"]);
    update_fields["id"] = json!({ "type": "string" });

    let spec = |name, description, read_only, schema| {
        tool(name, "schedules", description, read_only, false, schema)
    };
    let by_id = |name, description| {
        spec(
            name,
            description,
            false,
            object(&["id"], json!({ "id": { "type": "string" } })),
        )
    };
    vec![
        spec(
            "list_schedules",
            "List the user's Poracode schedules and their current status.",
            true,
            object(&[], json!({})),
        ),
        spec(
            "create_schedule",
            "Create a schedule. Omitted project, agent and model config inherit the calling thread's; projectId null is Home. In a project with several repositories each agent run gets its own worktree with repositories, or with the project's last choice when omitted. Set automation.action to shell to run a command in the project folder instead of an agent.",
            false,
            object(&["name", "prompt", "recurrence"], fields),
        ),
        spec(
            "update_schedule",
            "Update selected schedule fields; omitted fields keep their saved values.",
            false,
            object(&["id"], update_fields),
        ),
        by_id(
            "run_schedule",
            "Run a schedule now without changing its next scheduled run.",
        ),
        by_id("delete_schedule", "Permanently delete a schedule."),
        spec(
            "list_schedule_runs",
            "List the newest results for one schedule.",
            true,
            object(
                &["scheduleId"],
                json!({ "scheduleId": { "type": "string" } }),
            ),
        ),
        spec(
            "list_schedule_run_inbox",
            "List unread, current or archived run results. Pass the last run's startedAt|id as cursor for older ones.",
            true,
            object(
                &[],
                json!({
                    "filter": { "enum": ["unread", "all", "archived"], "default": "unread" },
                    "limit": integer(1, 100),
                    "cursor": { "type": "string" },
                    "search": { "type": "string", "maxLength": 200 },
                }),
            ),
        ),
        by_id("mark_schedule_run_read", "Mark a run result read."),
        by_id("mark_schedule_run_unread", "Mark a run result unread."),
        by_id(
            "archive_schedule_run",
            "Archive a run result and mark it read.",
        ),
        by_id("restore_schedule_run", "Restore an archived run result."),
        by_id(
            "cancel_schedule_run",
            "Cancel an active run. You cannot cancel your own run.",
        ),
    ]
}
