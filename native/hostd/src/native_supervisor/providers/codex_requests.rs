//! Codex server requests: the approvals and forms a user answers.

use super::*;

/// The requests Codex is waiting on. The session reader opens them and each is
/// answered from its own thread, so notifications and replies keep flowing
/// while the user decides.
#[derive(Clone)]
pub(super) struct CodexRequests {
    broker: Arc<PendingRequestBroker>,
    writer: ExecdPipeWriter,
    /// Where the record of an answered form goes.
    transcript: (String, Arc<dyn ProviderEventSink>),
    /// Codex request id to host request id, while Codex still expects a reply.
    open: Arc<Mutex<HashMap<String, String>>>,
}

impl CodexRequests {
    pub(super) fn new(
        broker: Arc<PendingRequestBroker>,
        writer: ExecdPipeWriter,
        thread_id: &str,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Self {
        Self {
            broker,
            writer,
            transcript: (thread_id.to_owned(), sink),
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
                if let Some(response) = &response {
                    let (thread_id, sink) = &requests.transcript;
                    request.record_answers(response, thread_id, sink.as_ref());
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
    /// `None` for a method, or a form, this host cannot show.
    fn parse(method: &str, params: Value) -> Option<Self> {
        let text = |key: &str| params[key].as_str().filter(|value| !value.is_empty());
        let reason = text("reason");
        let (request_type, summary, details, options) = match method {
            "item/tool/requestUserInput" => {
                let questions = params["questions"].as_array().filter(|q| !q.is_empty())?;
                let questions: Vec<Value> = questions.iter().map(user_question).collect();
                (
                    "tool_user_input",
                    "Input requested".to_owned(),
                    json!({"codexUserInput": {"questions": questions}}),
                    None,
                )
            }
            "mcpServer/elicitation/request" => {
                let message = text("message")?;
                text("serverName")?;
                if !matches!(params["mode"].as_str(), Some("form" | "url")) {
                    return None;
                }
                (
                    "tool_user_input",
                    message.to_owned(),
                    json!({"mcpElicitation": params}),
                    None,
                )
            }
            "item/permissions/requestApproval" => (
                "command_execution_approval",
                reason.unwrap_or("Permissions requested").to_owned(),
                permission_details(
                    "permissions",
                    Some("Permissions"),
                    Some(picked(&params, &["permissions"])),
                ),
                Some(json!([
                    {"optionId":"turn", "label":"Allow this turn"},
                    {"optionId":"session", "label":"Allow for session"},
                    {"optionId":"deny", "label":"Deny"},
                ])),
            ),
            "item/commandExecution/requestApproval" => {
                let write_stdin = params["kind"] == "writeStdin";
                let mut input = picked(&params, &["cwd"]);
                input["command"] = json!(text("command").unwrap_or("command"));
                if write_stdin {
                    input["kind"] = json!("writeStdin");
                }
                let (summary, display) = if write_stdin {
                    ("Send terminal input", "Send terminal input")
                } else {
                    ("Run command", "Run")
                };
                (
                    "command_execution_approval",
                    reason.unwrap_or(summary).to_owned(),
                    permission_details("command_execution", Some(display), Some(input)),
                    Some(decision_options(&params["availableDecisions"])),
                )
            }
            "execCommandApproval" => {
                let command = params["command"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ");
                let mut input = picked(&params, &["cwd"]);
                input["command"] = json!(if command.is_empty() {
                    "command"
                } else {
                    &command
                });
                (
                    "command_execution_approval",
                    reason.unwrap_or("Run command").to_owned(),
                    permission_details("command_execution", Some("Run"), Some(input)),
                    Some(decision_options(&Value::Null)),
                )
            }
            "item/fileRead/requestApproval" => (
                "file_read_approval",
                reason.unwrap_or("Read file").to_owned(),
                permission_details(
                    "file_read",
                    Some("Read file"),
                    Some(picked(&params, &["path", "cwd"])),
                ),
                Some(decision_options(&json!(["accept", "decline", "cancel"]))),
            ),
            "item/fileChange/requestApproval" | "applyPatchApproval" => {
                let mut input = picked(&params, &["command", "cwd", "grantRoot"]);
                if let Some(changes) = params.get("fileChanges") {
                    input["fileChanges"] = changes.clone();
                }
                (
                    "file_change_approval",
                    reason.unwrap_or("File changes need approval").to_owned(),
                    permission_details("file_change", Some("Edit files"), Some(input)),
                    Some(decision_options(&params["availableDecisions"])),
                )
            }
            "item/tool/requestApproval" => {
                let name = text("name");
                let summary = match (reason, name) {
                    (Some(reason), _) => reason.to_owned(),
                    (None, Some(name)) => format!("{name} needs approval"),
                    (None, None) => "Tool requested".to_owned(),
                };
                (
                    "command_execution_approval",
                    summary,
                    permission_details(name.unwrap_or("tool"), name, params.get("input").cloned()),
                    Some(decision_options(&Value::Null)),
                )
            }
            _ => return None,
        };
        Some(Self {
            method: method.to_owned(),
            params,
            request_type,
            summary,
            details,
            options,
        })
    }

    /// Keeps the questions and choices in the chat once the card is gone.
    fn record_answers(&self, response: &Value, thread_id: &str, sink: &dyn ProviderEventSink) {
        if self.method != "item/tool/requestUserInput" {
            return;
        }
        let entries: Vec<Value> = self.params["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(index, question)| answered(question, index, &response["answers"]))
            .collect();
        if entries.is_empty() {
            return;
        }
        let id = format!("codex-question-answer-{}", Uuid::new_v4());
        sink.on_runtime_event(
            json!({"type":"item.started", "threadId":thread_id, "itemId":id,
            "itemType":"question_answer", "payload":{"questions":entries}}),
        );
        sink.on_runtime_event(json!({"type":"item.completed", "threadId":thread_id, "itemId":id}));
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

/// The non-empty string fields of `params` among `keys`.
fn picked(params: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|&key| {
                let value = params.get(key)?;
                (value.as_str() != Some("") && !value.is_null())
                    .then(|| (key.to_owned(), value.clone()))
            })
            .collect(),
    )
}

/// The shared approval card's description of what is being approved.
fn permission_details(tool: &str, display: Option<&str>, input: Option<Value>) -> Value {
    let mut details = json!({"toolName": tool});
    if let Some(display) = display {
        details["displayName"] = json!(display);
    }
    if let Some(input) = input {
        details["input"] = input;
    }
    details
}

/// The decisions Codex offers, or all of them when it names none. Amendment
/// decisions are objects, which the card cannot offer.
fn decision_options(available: &Value) -> Value {
    let all = ["accept", "acceptForSession", "decline", "cancel"];
    let offered: Vec<&str> = match available.as_array() {
        Some(offered) => offered
            .iter()
            .filter_map(Value::as_str)
            .filter(|decision| all.contains(decision))
            .collect(),
        None => all.to_vec(),
    };
    let declines = offered.contains(&"decline");
    offered
        .into_iter()
        .filter(|decision| *decision != "cancel" || !declines)
        .map(|decision| {
            let label = match decision {
                "accept" => "Allow",
                "acceptForSession" => "Allow always",
                _ => "Deny",
            };
            json!({"optionId": decision, "label": label})
        })
        .collect()
}

/// The form identifies each choice by its label.
fn user_question(question: &Value) -> Value {
    let mut question = question.clone();
    if let Some(options) = question["options"].as_array_mut() {
        for option in options {
            let label = ["label", "optionId"]
                .iter()
                .find_map(|key| option[*key].as_str().filter(|value| !value.is_empty()))
                .map(str::to_owned);
            if let Some(label) = label {
                option["optionId"] = json!(label);
                option["label"] = json!(label);
            }
        }
    }
    question
}

/// One question with what the user chose, or `None` when it was skipped.
fn answered(question: &Value, index: usize, answers: &Value) -> Option<Value> {
    let text = |value: &Value| value.as_str().filter(|v| !v.is_empty()).map(str::to_owned);
    let id = text(&question["id"]).unwrap_or_else(|| format!("q{index}"));
    let asked = text(&question["question"]).unwrap_or_default();
    let header = text(&question["header"])
        .or_else(|| text(&question["question"]))
        .unwrap_or_else(|| id.clone());
    let raw = [&id, &asked, &header]
        .into_iter()
        .find_map(|key| answers.get(key.as_str()))?;
    let chosen: Vec<&str> = match raw {
        Value::String(one) => vec![one.as_str()],
        Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
        _ => match raw["answers"]
            .as_array()
            .or_else(|| raw["optionIds"].as_array())
        {
            Some(many) => many.iter().filter_map(Value::as_str).collect(),
            None => raw["optionId"].as_str().into_iter().collect(),
        },
    };
    let mut selected = Vec::new();
    let mut custom = Vec::new();
    for choice in chosen.into_iter().filter(|choice| !choice.is_empty()) {
        let option = question["options"].as_array().and_then(|options| {
            options.iter().find(|option| {
                text(&option["label"])
                    .or_else(|| text(&option["optionId"]))
                    .as_deref()
                    == Some(choice)
            })
        });
        match option {
            Some(option) => {
                let mut picked = json!({"label":choice});
                if let Some(description) = text(&option["description"]) {
                    picked["description"] = json!(description);
                }
                selected.push(picked);
            }
            None => custom.push(choice),
        }
    }
    if selected.is_empty() && custom.is_empty() {
        return None;
    }
    let mut entry = json!({"header":header, "question":asked, "selected":selected});
    if !custom.is_empty() {
        entry["customAnswer"] = json!(custom.join("\n"));
    }
    Some(entry)
}
