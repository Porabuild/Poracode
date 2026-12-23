//! Codex server requests: the approvals and forms a user answers.

use super::*;

/// The requests Codex is waiting on. The session reader opens them and each is
/// answered from its own thread, so notifications and replies keep flowing
/// while the user decides.
#[derive(Clone)]
pub(super) struct CodexRequests {
    broker: Arc<PendingRequestBroker>,
    writer: ExecdPipeWriter,
    /// Codex request id to host request id, while Codex still expects a reply.
    open: Arc<Mutex<HashMap<String, String>>>,
}

impl CodexRequests {
    pub(super) fn new(broker: Arc<PendingRequestBroker>, writer: ExecdPipeWriter) -> Self {
        Self {
            broker,
            writer,
            open: Arc::default(),
        }
    }

    /// Closes the card of a request Codex settled without this host.
    pub(super) fn observe(&self, notification: &CodexNotification) {
        if let CodexNotification::Other { method, params } = notification
            && method == "serverRequest/resolved"
            && let Some(request_id) =
                lock_unpoisoned(&self.open).remove(&params["requestId"].to_string())
        {
            self.broker.dismiss(&request_id);
        }
    }

    /// Releases every waiting request once the session can no longer answer.
    pub(super) fn cancel_all(&self) {
        self.broker.cancel_all();
    }
}

impl CodexServerRequestHandler for CodexRequests {
    fn handle_or_defer(
        &mut self,
        id: &Value,
        method: &str,
        params: Value,
    ) -> Option<Result<Value, CodexServerRequestError>> {
        let Some(request) = CodexRequest::parse(method, params) else {
            return Some(Err(CodexServerRequestError::method_not_found(method)));
        };
        let Some(pending) = self.broker.open(
            request.request_type,
            &request.summary,
            Some(request.details.clone()),
            request.options.clone(),
        ) else {
            return Some(Ok(request.reply(None)));
        };
        let key = id.to_string();
        let request_id = pending.request_id.clone();
        let cancelled = request.reply(None);
        lock_unpoisoned(&self.open).insert(key.clone(), request_id.clone());
        let requests = self.clone();
        let id = id.clone();
        let spawned = thread::Builder::new()
            .name("codex-request".into())
            .spawn(move || {
                let response = requests.broker.wait(pending);
                if lock_unpoisoned(&requests.open).remove(&key).is_none() {
                    return;
                }
                let reply = server_reply(id, Ok(request.reply(response)));
                // A closed pipe means the session is gone with its request.
                let _ = requests.writer.write_line(&reply.to_string());
            });
        if spawned.is_ok() {
            return None;
        }
        self.broker.dismiss(&request_id);
        Some(Ok(cancelled))
    }
}

/// One server request as the card to show and the reply to send back.
struct CodexRequest {
    method: String,
    params: Value,
    request_type: &'static str,
    summary: String,
    details: Value,
    options: Option<Value>,
}

impl CodexRequest {
    fn parse(method: &str, params: Value) -> Option<Self> {
        let request = |request_type, summary: &str, details, options| {
            Some(Self {
                method: method.to_owned(),
                params: params.clone(),
                request_type,
                summary: summary.to_owned(),
                details,
                options,
            })
        };
        if method == "item/tool/requestUserInput" || method == "mcpServer/elicitation/request" {
            let summary = params["message"].as_str().unwrap_or("Input requested");
            let details = if method == "item/tool/requestUserInput" {
                let questions = params.get("questions").cloned();
                json!({"codexUserInput": {"questions": questions.unwrap_or_else(|| json!([]))}})
            } else {
                json!({ "mcpElicitation": params })
            };
            return request("tool_user_input", summary, details, None);
        }
        let request_type = match method {
            "item/fileRead/requestApproval" => "file_read_approval",
            "item/fileChange/requestApproval" | "applyPatchApproval" => "file_change_approval",
            "item/commandExecution/requestApproval"
            | "execCommandApproval"
            | "item/permissions/requestApproval"
            | "item/tool/requestApproval" => "command_execution_approval",
            _ => return None,
        };
        let summary = params["reason"].as_str().unwrap_or("Approval requested");
        let options = json!([
            { "optionId": "accept", "label": "Allow" },
            { "optionId": "acceptForSession", "label": "Allow always" },
            { "optionId": "decline", "label": "Deny" },
        ]);
        request(request_type, summary, params.clone(), Some(options))
    }

    /// The reply for the user's answer, or for a request cancelled before one.
    fn reply(&self, response: Option<Value>) -> Value {
        let permissions = self.method == "item/permissions/requestApproval";
        if self.request_type == "tool_user_input" {
            return response.unwrap_or_else(|| json!({ "action": "cancel", "answers": {} }));
        }
        let Some(response) = response else {
            return if permissions {
                json!({ "permissions": {}, "scope": "turn" })
            } else {
                json!({ "decision": "cancel" })
            };
        };
        if permissions {
            let option = response["optionId"].as_str().unwrap_or("deny");
            if option == "deny" || option == "decline" {
                return json!({ "permissions": {}, "scope": "turn" });
            }
            let session = option == "session" || option == "acceptForSession";
            return json!({
                "permissions": self.params.get("permissions").cloned().unwrap_or_else(|| json!({})),
                "scope": if session { "session" } else { "turn" },
            });
        }
        if response.get("decision").is_some() {
            return response;
        }
        json!({ "decision": response["optionId"].as_str().unwrap_or("decline") })
    }
}
