//! `thread_transfer`: the desktop client moves a thread with the pairing
//! grants it holds for both hosts. This host checks the source, makes the
//! move safe to retry and archives the source once the destination has it.

#[cfg(test)]
mod tests;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::arg_values::req_str;
use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, tool};
use crate::command_receipts::{Claim, CommandReceipt};
use crate::desktop_ipc::supervisor_launcher::ThreadProcedureLock;
use crate::http_v3::V3Response;

const ROUTE: &str = "app-controls:thread_transfer";
const PRINCIPAL: &str = "app-controls";
const NO_DESKTOP: &str =
    "Thread transfer requires the owning desktop client and its paired connections.";
const OTHER_ANSWER: &str = "The desktop answered for a different transfer.";

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let variant = |action: &str, required: &[&str], mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        properties["threadId"] = text.clone();
        let mut required = required.to_vec();
        required.extend(["action", "threadId"]);
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let agent = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["kind", "config"],
        "properties": {
            "kind": text,
            "config": {
                "type": "object",
                "required": ["model"],
                "properties": { "model": { "type": "string" } },
            },
        },
    });
    let schema = json!({ "type": "object", "oneOf": [
        variant("destinations", &[], json!({})),
        variant("preview", &["destinationProjectId"], json!({ "destinationProjectId": text })),
        variant("move", &["destinationProjectId", "operationKey"], json!({
            "destinationProjectId": text,
            "operationKey": { "type": "string", "minLength": 8, "maxLength": 128 },
            "continuePrompt": { "type": "string", "maxLength": 50_000 },
            "stopFirst": { "type": "boolean", "default": false },
            "agent": agent,
        })),
    ] });
    vec![tool(
        "thread_transfer",
        "threads",
        "Move a Chat thread and its checkout to another paired machine through the desktop client. Call destinations to list paired project IDs, then preview the selected destination and available Chat providers. Move uses the app's target agent/config, optional continuePrompt and stopFirst choices. Confirm the destination and any interruption with the user before moving a thread. Use a unique operationKey and reuse it after a lost response. The calling thread cannot move itself. Requires the source desktop's connected main client and an authorized online destination.",
        false,
        false,
        schema,
    )]
}

/// What the desktop is asked to move, and under which stable names.
struct Move {
    input: Value,
    thread_id: String,
    command_id: String,
    ids: Value,
}

impl Move {
    fn target_thread_id(&self) -> &str {
        self.ids["targetThreadId"].as_str().unwrap_or("")
    }

    /// An answer that leaves it unknown whether the destination has the thread.
    fn unknown(&self, detail: &str) -> String {
        format!(
            "{detail} Check for thread {} on the destination. The command may have taken effect and was not repeated.",
            self.target_thread_id()
        )
    }
}

impl AppControlsMcpServer {
    pub(super) fn transfer_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        (name == "thread_transfer").then(|| self.thread_transfer(args, identity))
    }

    fn thread_transfer(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let thread_id = req_str(args, "threadId")?;
        let moving = args["action"] == "move";
        if moving && identity.thread_id.as_deref() == Some(thread_id) {
            return Err("A thread cannot transfer itself.".to_owned());
        }
        if self.desktop.is_none() {
            return Err(NO_DESKTOP.to_owned());
        }
        if moving {
            return self.move_to_host(args, thread_id);
        }
        self.require_thread(thread_id)
            .map_err(|_| "The source thread does not exist.".to_owned())?;
        let result = self.ask_desktop(&json!({ "version": 1, "input": args }))?;
        if result["type"] == "not-started" {
            return Err(refusal(&result));
        }
        if result["action"] != args["action"] {
            return Err(OTHER_ANSWER.to_owned());
        }
        Ok(result)
    }

    fn ask_desktop(&self, request: &Value) -> Result<Value, String> {
        self.desktop
            .as_ref()
            .ok_or(NO_DESKTOP)?
            .send("thread-transfer", request.clone())
    }

    fn planned_move(&self, args: &Value, thread_id: &str) -> Result<Move, String> {
        let root = &self.host.as_ref().ok_or(NO_DESKTOP)?.base_dir;
        let source_host = crate::remote_profile::identity(root, "Poracode Desktop")?["desktopId"]
            .as_str()
            .ok_or("This host has no identity.")?
            .to_owned();
        // Stable names let the destination find its copy again even when the
        // desktop or this host restarts between its commit and the reply.
        let key = req_str(args, "operationKey")?;
        // The first 16 bytes of the digest, as hex.
        let token: String = Sha256::digest(json!([source_host, key]).to_string().as_bytes())
            .iter()
            .take(16)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let mut input = args.clone();
        if input.get("stopFirst").is_none() {
            input["stopFirst"] = json!(false);
        }
        Ok(Move {
            input,
            thread_id: thread_id.to_owned(),
            command_id: format!("app-controls:thread-transfer:{token}"),
            ids: json!({
                "transferId": format!("appctl-{token}"),
                "targetThreadId": format!("moved-{token}"),
                "sourceHostId": source_host,
            }),
        })
    }

    fn move_to_host(&self, args: &Value, thread_id: &str) -> Result<Value, String> {
        let planned = self.planned_move(args, thread_id)?;
        let claim = CommandReceipt::claim_reconcilable(
            Some((&self.db, &planned.command_id)),
            ROUTE,
            Some(PRINCIPAL),
            &planned.input,
        );
        match claim {
            Ok(Claim::New(receipt)) => self.start_move(&planned, &receipt),
            Ok(Claim::Interrupted(receipt)) => self.reconcile_move(&planned, &receipt),
            Err(response) => replay(&response),
        }
    }

    fn start_move(&self, planned: &Move, receipt: &CommandReceipt<'_>) -> Result<Value, String> {
        let source = match self.movable_source(&planned.thread_id) {
            Ok(source) => source,
            Err(error) => {
                receipt.fail();
                return Err(error);
            }
        };
        let request = json!({ "version": 1, "input": planned.input, "ids": planned.ids });
        // From here the destination may get the thread, whatever goes wrong.
        let result = self.ask_desktop(&request).and_then(|result| {
            if result["type"] == "not-started" {
                return Ok(result);
            }
            confirmed_move(planned, result, false)
        });
        let mut result = match result {
            Ok(result) => result,
            Err(error) => return Err(planned.unknown(&error)),
        };
        if result["type"] == "not-started" {
            receipt.reset();
            return Err(refusal(&result));
        }
        result["sourceArchived"] = json!(self.archive_moved_source(&source));
        receipt.complete(&result);
        Ok(result)
    }

    /// Asks where an interrupted move ended up. The desktop only looks.
    fn reconcile_move(
        &self,
        planned: &Move,
        receipt: &CommandReceipt<'_>,
    ) -> Result<Value, String> {
        let request = json!({
            "version": 1, "input": planned.input, "ids": planned.ids, "reconcile": true,
        });
        let result = self.ask_desktop(&request).and_then(|result| {
            if result["type"] == "not-started" {
                return Err(refusal(&result));
            }
            confirmed_move(planned, result, true)
        });
        let mut result = result.map_err(|error| planned.unknown(&error))?;
        let archived = self
            .read_op("read_thread", json!({ "id": planned.thread_id }))
            .is_ok_and(|thread| thread["archived"] == true);
        result["sourceArchived"] = json!(archived);
        receipt.complete(&result);
        Ok(result)
    }

    fn movable_source(&self, thread_id: &str) -> Result<Value, String> {
        let source = self.read_op("read_thread", json!({ "id": thread_id }))?;
        if source.is_null() || source["archived"] == true {
            return Err("Choose a saved, non-archived source thread.".to_owned());
        }
        crate::experiment_guard::refuse_candidates(&self.db, [thread_id])
            .map_err(|error| error.message)?;
        Ok(source)
    }

    /// Archives the source only while it is still the conversation that was
    /// moved. Whether it ended up archived is the answer either way.
    fn archive_moved_source(&self, source: &Value) -> bool {
        let id = source["id"].as_str().unwrap_or("");
        // Holds off a send or start for as long as this takes.
        let lock = ThreadProcedureLock::new("sendThreadInput", &json!({ "threadId": id }));
        let _guard = lock.as_ref().map(ThreadProcedureLock::guard);
        let current = || {
            self.read_op("read_thread", json!({ "id": id }))
                .unwrap_or(Value::Null)
        };
        if let Err(error) = self.try_archive(source, &current) {
            eprintln!(
                "[app-controls] transfer destination saved but source archive failed: {error}"
            );
        }
        let after = current();
        same_thread(source, &after) && after["archived"] == true
    }

    fn try_archive(&self, source: &Value, current: &dyn Fn() -> Value) -> Result<(), String> {
        let id = source["id"].as_str().unwrap_or("");
        let now = current();
        if !unchanged(source, &now) || !settled_chat(&now, now["status"].as_str()) {
            return Ok(());
        }
        crate::experiment_guard::refuse_candidates(&self.db, [id])
            .map_err(|error| error.message)?;
        self.with_thread_commands(|commands| commands.refuse_running_revert(&[id.to_owned()]))?;
        let snapshots = self.call_supervisor("getThreadSnapshots", json!({}))?;
        let live = snapshots
            .as_array()
            .and_then(|all| all.iter().find(|snapshot| snapshot["threadId"] == id));
        if live.is_some_and(|live| !settled_chat(&now, live["status"].as_str())) {
            return Ok(());
        }
        let closed = self.guarded("closeThreadConfirmed", json!({ "threadId": id }))?;
        if closed["confirmed"] != true || !unchanged(source, &current()) {
            return Ok(());
        }
        self.with_thread_commands(|commands| {
            commands.edit(id, json!({ "kind": "archive", "threadId": id }))
        })
    }
}

/// The same rule a fork follows: a settled chat conversation.
fn settled_chat(thread: &Value, status: Option<&str>) -> bool {
    thread["presentationMode"] == "gui" && matches!(status, Some("idle" | "inactive" | "error"))
}

fn same_thread(source: &Value, current: &Value) -> bool {
    !current.is_null()
        && ["createdAt", "projectId", "worktreePath"]
            .iter()
            .all(|field| source[field] == current[field])
}

fn unchanged(source: &Value, current: &Value) -> bool {
    same_thread(source, current)
        && ["agentKind", "agentInstanceId", "updatedAt", "sessionRef"]
            .iter()
            .all(|field| source[field] == current[field])
}

/// The desktop's answer, only if it is about the move that was asked for.
fn confirmed_move(planned: &Move, result: Value, reconciling: bool) -> Result<Value, String> {
    if result["action"] != "move"
        || result["threadId"] != planned.ids["targetThreadId"]
        || result["destinationProjectId"] != planned.input["destinationProjectId"]
        || (result["recovered"] == true) != reconciling
    {
        return Err(OTHER_ANSWER.to_owned());
    }
    Ok(result)
}

fn refusal(not_started: &Value) -> String {
    not_started["message"]
        .as_str()
        .unwrap_or("The desktop did not start the transfer.")
        .to_owned()
}

/// An earlier attempt under the same key: its saved result, or why not.
fn replay(response: &V3Response) -> Result<Value, String> {
    let mut body: Value = serde_json::from_slice(&response.body)
        .map_err(|_| "The earlier transfer attempt cannot be read.".to_owned())?;
    if response.status == 200 {
        return Ok(body);
    }
    Err(match body["error"]["message"].take() {
        Value::String(message) => message,
        _ => "The earlier transfer attempt cannot be read.".to_owned(),
    })
}
