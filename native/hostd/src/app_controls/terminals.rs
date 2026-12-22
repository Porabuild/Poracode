//! `manage_terminal`: the integrated shells of a project checkout.

use serde_json::{Value, json};

use super::host::{arg, text};
use super::threads::same_checkout;
use super::*;

impl AppControlsMcpServer {
    pub(super) fn terminal_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        (name == "manage_terminal").then(|| {
            self.check_args(name, args)
                .and_then(|()| self.manage_terminal(args, identity))
        })
    }

    fn manage_terminal(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let caller = if args.get("projectId").is_none() {
            self.caller_thread(identity)?
        } else {
            None
        };
        let project_id = args["projectId"]
            .as_str()
            .or_else(|| {
                caller
                    .as_ref()
                    .and_then(|thread| thread["projectId"].as_str())
            })
            .ok_or("Supply projectId when calling outside a Poracode thread.")?
            .to_owned();
        let location = self.require_project(&project_id)?["location"].take();
        let action = arg(args, "action");
        // An explicit null is the project root; omitted follows the caller.
        let explicit = args.get("worktreePath");
        let selected = match explicit {
            Some(path) => path.as_str(),
            None => caller
                .as_ref()
                .and_then(|thread| thread["worktreePath"].as_str()),
        }
        .filter(|path| !path.is_empty());
        let worktree = match selected {
            Some(path) if action == "start" || explicit.is_some() => {
                Some(arg(&self.registered_worktree(&location, path)?, "path").to_owned())
            }
            path => path.map(str::to_owned),
        };
        let project_location = crate::worktree_location::thread_location(
            &location,
            &json!({ "worktreePath": worktree }),
        );
        let mut scope = json!({ "projectLocation": project_location });
        if let Some(path) = &worktree {
            scope["worktreePath"] = json!(path);
        }
        match action {
            "list" => {
                let snapshots = self.call_supervisor("getTerminalShellSnapshots", json!({}))?;
                let path = scope["worktreePath"].clone();
                let terminals: Vec<Value> = snapshots
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|terminal| same_checkout(terminal, &scope["projectLocation"], &path))
                    .map(|terminal| {
                        json!({
                            "terminalId": terminal["terminalId"],
                            "outputLength": terminal["outputLength"],
                        })
                    })
                    .collect();
                Ok(json!({ "count": terminals.len(), "terminals": terminals }))
            }
            "start" => {
                let terminal_id = format!("shell:{}", uuid::Uuid::new_v4());
                scope["shellId"] = json!(terminal_id);
                if let Some(size) = args.get("initialSize") {
                    scope["initialSize"] = size.clone();
                }
                self.call_supervisor("startShell", scope)?;
                Ok(json!({
                    "terminalId": terminal_id,
                    "projectId": project_id,
                    "worktreePath": worktree,
                }))
            }
            _ => {
                let mut command = json!({ "action": action });
                for key in ["data", "cols", "rows"] {
                    if let Some(value) = args.get(key) {
                        command[key] = value.clone();
                    }
                }
                scope["version"] = json!(1);
                scope["terminalId"] = args["terminalId"].clone();
                scope["command"] = command;
                let result = self.call_supervisor("controlWorkspaceTerminal", scope)?;
                let mut answer = json!({ "terminalId": args["terminalId"] });
                if let (Some(answer), Value::Object(result)) = (answer.as_object_mut(), result) {
                    answer.extend(result);
                }
                Ok(answer)
            }
        }
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let id = || json!({ "type": "string", "minLength": 1 });
    let cols = json!({ "type": "integer", "minimum": 20, "maximum": 400 });
    let rows = json!({ "type": "integer", "minimum": 5, "maximum": 200 });
    let variant = |action: &str, required: &[&str], mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        properties["projectId"] = id();
        properties["worktreePath"] = json!({ "type": ["string", "null"], "minLength": 1 });
        let mut required = required.to_vec();
        required.push("action");
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let size = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["cols", "rows"],
        "properties": { "cols": cols.clone(), "rows": rows.clone() },
    });
    let mut data = text();
    data["minLength"] = json!(1);
    vec![tool(
        "manage_terminal",
        "terminals",
        "List, start, read, write, resize, or close integrated workspace shells on this host. Omit the target to use the calling thread's exact checkout. Supply projectId to select a project and worktreePath to select a registered worktree. Use worktreePath:null for the project root. The start action creates a live shell and returns its terminalId. Use list to find existing shell IDs. Write sends the exact supplied terminal input, including Enter as a carriage return only when provided. Read returns recent output and cursors. Close reports whether the PTY exited. Obtain the user's authorization before sending commands to or closing their shell.",
        false,
        false,
        json!({ "type": "object", "oneOf": [
            variant("list", &[], json!({})),
            variant("start", &[], json!({ "initialSize": size })),
            variant("read", &["terminalId"], json!({ "terminalId": id() })),
            variant("write", &["terminalId", "data"], json!({ "terminalId": id(), "data": data })),
            variant("resize", &["terminalId", "cols", "rows"], json!({ "terminalId": id(), "cols": cols, "rows": rows })),
            variant("close", &["terminalId"], json!({ "terminalId": id() })),
        ]}),
    )]
}
