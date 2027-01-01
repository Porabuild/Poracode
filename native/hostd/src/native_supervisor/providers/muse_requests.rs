//! Muse approvals and questions.
//!
//! The session reader opens them and each is answered from its own thread, so
//! events keep flowing while the user decides.

use poracode_supervisor::muse_client::{MUSE_ALREADY_RESOLVED, MUSE_REQUEST_PREFIX};

use super::*;

/// How long Muse has to acknowledge a decision.
const REPLY_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub(super) struct MuseRequests {
    broker: Arc<PendingRequestBroker>,
    writer: ExecdPipeWriter,
    waiters: OobResponseWaiters,
    session_id: String,
    thread_id: String,
    sink: Arc<dyn ProviderEventSink>,
    /// The thread's approval policy, which can change between turns.
    policy: Arc<Mutex<Option<String>>>,
    state: Arc<Mutex<MuseRequestState>>,
}

#[derive(Default)]
struct MuseRequestState {
    /// Requests Muse has not settled, by approval or user input id.
    open: HashMap<String, MuseRequest>,
    /// Approvals Muse has settled, so a late delivery cannot reopen one.
    resolved: VecDeque<String>,
}

struct MuseRequest {
    /// The approval stage asked about; null for a question.
    stage: Value,
    /// The host request while its card is open.
    card: Option<String>,
    questions: Vec<Value>,
}

impl MuseRequests {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        broker: Arc<PendingRequestBroker>,
        writer: ExecdPipeWriter,
        waiters: OobResponseWaiters,
        session_id: &str,
        thread_id: &str,
        sink: Arc<dyn ProviderEventSink>,
        policy: Option<String>,
    ) -> Self {
        Self {
            broker,
            writer,
            waiters,
            session_id: session_id.to_owned(),
            thread_id: thread_id.to_owned(),
            sink,
            policy: Arc::new(Mutex::new(policy)),
            state: Arc::default(),
        }
    }

    /// Dismisses the cards once no Muse process is left to answer.
    pub(super) fn cancel(&self) {
        self.broker.cancel_all();
    }

    pub(super) fn set_policy(&self, policy: Option<String>) {
        *lock_unpoisoned(&self.policy) = policy;
    }

    pub(super) fn policy(&self) -> Option<String> {
        lock_unpoisoned(&self.policy).clone()
    }

    /// Whether a notification is about this session, not a child's.
    pub(super) fn is_session(&self, params: &Value) -> bool {
        params["sessionId"].as_str() == Some(self.session_id.as_str())
    }

    /// A request, whether it arrived as a server request or a notification.
    pub(super) fn open(&self, method: &str, params: &Value) {
        if method.starts_with("approval/") {
            self.open_approval(params);
        } else if method.starts_with("userInput/") {
            self.open_question(params);
        }
    }

    /// Closes the card of a request Muse settled.
    pub(super) fn observe(&self, method: &str, params: &Value) {
        let (id_key, outcome_key) = match method {
            "approval/resolved" => ("approvalId", "decision"),
            "userInput/settled" => ("userInputId", "outcome"),
            _ => return,
        };
        let Some(id) = params[id_key].as_str() else {
            return;
        };
        let request = {
            let mut state = lock_unpoisoned(&self.state);
            if id_key == "approvalId" {
                if state.resolved.len() == 256 {
                    state.resolved.pop_front();
                }
                state.resolved.push_back(id.to_owned());
            }
            state.open.remove(id)
        };
        let Some(request) = request else {
            return;
        };
        let outcome = outcome(params[outcome_key].as_str().unwrap_or_default());
        if let Some(card) = &request.card {
            self.broker.settle(card, outcome);
        }
        if outcome == "answered" {
            self.record_answers(&request.questions, &params["answers"]);
        }
    }

    fn open_approval(&self, params: &Value) {
        let Some(id) = text(params, "approvalId") else {
            return;
        };
        let requirement = params["currentRequirementId"].clone();
        let choices: Vec<Value> = params["availableChoices"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|choice| choice.is_object())
            .cloned()
            .collect();
        if !requirement.is_object() || choices.is_empty() {
            return;
        }
        let stage = requirement["sourceIndex"].clone();
        let superseded = {
            let mut state = lock_unpoisoned(&self.state);
            if state.resolved.iter().any(|resolved| resolved == id)
                || state.open.get(id).is_some_and(|open| open.stage == stage)
            {
                return;
            }
            state.open.remove(id).and_then(|open| open.card)
        };
        if let Some(card) = superseded {
            self.broker.settle(&card, "accepted");
        }
        // Muse still asks under `allowAll` for commands it cannot parse, so a
        // policy of never asking is honoured here.
        let policy = lock_unpoisoned(&self.policy).clone();
        let bypass = acp_modes::Posture {
            policy: policy.as_deref(),
            ..acp_modes::Posture::default()
        }
        .is_full_bypass();
        if bypass && let Some(choice) = approving_choice(&choices) {
            self.remember(id, stage, None, Vec::new());
            let requests = self.clone();
            let id = id.to_owned();
            self.spawn(move || {
                if let Err(error) = requests.decide(&id, &requirement, &choice) {
                    requests.report(&error);
                }
            });
            return;
        }
        let subject = &params["subject"];
        let tool = text(params, "toolName")
            .or_else(|| text(subject, "toolName"))
            .unwrap_or("Tool");
        let request_type = match subject["kind"].as_str() {
            Some("shell") => "command_execution_approval",
            Some("fileAccess") if subject["access"] == "read" => "file_read_approval",
            Some("fileAccess") => "file_change_approval",
            _ => "tool_call_approval",
        };
        let summary = text(subject, "command")
            .or_else(|| text(subject, "path"))
            .unwrap_or(tool);
        let input = if subject.is_object() {
            subject
        } else {
            &params["rawArgs"]
        };
        let mut details = json!({"toolName": tool, "displayName": tool, "input": input});
        if let Some(call) = text(params, "toolCallId") {
            details["toolUseID"] = json!(call);
        }
        let options: Vec<Value> = choices
            .iter()
            .filter_map(|choice| {
                let id = text(choice, "choiceId")?;
                let label = text(choice, "label")?;
                let mut option = json!({"optionId": id, "label": label});
                if let Some(preview) = text(choice, "rulePreview") {
                    option["description"] = json!(preview);
                }
                Some(option)
            })
            .collect();
        let Some(pending) =
            self.broker
                .open(request_type, summary, Some(details), Some(json!(options)))
        else {
            return;
        };
        self.remember(id, stage, Some(pending.request_id.clone()), Vec::new());
        let requests = self.clone();
        let id = id.to_owned();
        let params = params.clone();
        self.spawn(move || {
            let Some(response) = requests
                .broker
                .wait(pending)
                .filter(|response| !response.is_null())
            else {
                return;
            };
            let Some(choice) = chosen_choice(&choices, &response) else {
                requests.report("Muse approval supplied no usable choice.");
                requests.reopen(&id, &params);
                return;
            };
            if let Err(error) = requests.decide(&id, &requirement, &choice) {
                requests.report(&error);
                requests.reopen(&id, &params);
            }
        });
    }

    fn open_question(&self, params: &Value) {
        let Some(id) = text(params, "userInputId") else {
            return;
        };
        let questions: Vec<Value> = params["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(question_form)
            .collect();
        let Some(summary) = questions.first().and_then(|q| q["question"].as_str()) else {
            return;
        };
        if lock_unpoisoned(&self.state).open.contains_key(id) {
            return;
        }
        let details = json!({"userInputForm": {"questions": questions}});
        let Some(pending) = self
            .broker
            .open("tool_user_input", summary, Some(details), None)
        else {
            return;
        };
        self.remember(
            id,
            Value::Null,
            Some(pending.request_id.clone()),
            questions.clone(),
        );
        let requests = self.clone();
        let id = id.to_owned();
        let params = params.clone();
        self.spawn(move || {
            let Some(response) = requests
                .broker
                .wait(pending)
                .filter(|response| !response.is_null())
            else {
                return;
            };
            let result = if dismissed(&response) {
                requests.call(
                    "userInput/cancel",
                    json!({"userInputId": id, "reason": "User cancelled the request."}),
                )
            } else {
                requests.call(
                    "userInput/answer",
                    json!({"userInputId": id, "answers": answers(&questions, &response)}),
                )
            };
            if let Err(error) = result {
                requests.report(&error);
                requests.reopen(&id, &params);
            }
        });
    }

    fn remember(&self, id: &str, stage: Value, card: Option<String>, questions: Vec<Value>) {
        lock_unpoisoned(&self.state).open.insert(
            id.to_owned(),
            MuseRequest {
                stage,
                card,
                questions,
            },
        );
    }

    /// Asks again after Muse refused an answer, unless it has since settled.
    fn reopen(&self, id: &str, params: &Value) {
        if lock_unpoisoned(&self.state).open.remove(id).is_none() {
            return;
        }
        if params.get("userInputId").is_some() {
            self.open_question(params);
        } else {
            self.open_approval(params);
        }
    }

    fn decide(&self, approval: &str, requirement: &Value, choice: &str) -> Result<(), String> {
        let result = self.call(
            "approval/decide",
            json!({"approvalId": approval, "requirementId": requirement, "choiceId": choice}),
        );
        // Another client or Muse's reviewer answered first; that answer stands.
        if let Err(error) = &result
            && let Some(decision) = error.strip_prefix(MUSE_ALREADY_RESOLVED)
        {
            self.observe(
                "approval/resolved",
                &json!({"approvalId": approval, "decision": decision}),
            );
            return Ok(());
        }
        result
    }

    /// A command whose reply the session reader hands back.
    fn call(&self, method: &str, mut params: Value) -> Result<(), String> {
        params["commandId"] = json!(poracode_supervisor::muse_client::mint_command_id());
        params["sessionId"] = json!(self.session_id);
        let id = format!("{MUSE_REQUEST_PREFIX}{}", Uuid::new_v4());
        let line = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params});
        let (tx, rx) = mpsc::channel();
        lock_unpoisoned(&self.waiters).insert(id.clone(), tx);
        if let Err(error) = self.writer.write_line(&line.to_string()) {
            lock_unpoisoned(&self.waiters).remove(&id);
            return Err(error);
        }
        // The waiter stays after a timeout: the reader rejects a reply with
        // no waiter.
        rx.recv_timeout(REPLY_TIMEOUT)
            .map_err(|_| format!("Muse did not acknowledge {method}."))?
            .map(|_| ())
    }

    fn spawn(&self, work: impl FnOnce() + Send + 'static) {
        if let Err(error) = thread::Builder::new()
            .name("muse-request".into())
            .spawn(work)
        {
            self.report(&format!("Could not wait for an answer: {error}"));
        }
    }

    fn report(&self, message: &str) {
        self.sink.on_runtime_event(json!({
            "type": "error", "threadId": self.thread_id, "message": message,
        }));
    }

    /// Keeps the questions and choices in the chat once the card is gone.
    fn record_answers(&self, questions: &[Value], answers: &Value) {
        let entries: Vec<Value> = questions
            .iter()
            .filter_map(|question| answered(question, answers))
            .collect();
        if entries.is_empty() {
            return;
        }
        let id = format!("muse-question-{}", Uuid::new_v4());
        self.sink.on_runtime_event(json!({
            "type":"item.started", "threadId":self.thread_id, "itemId":id,
            "itemType":"question_answer", "payload":{"questions":entries},
        }));
        self.sink.on_runtime_event(
            json!({"type":"item.completed", "threadId":self.thread_id, "itemId":id}),
        );
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|text| !text.is_empty())
}

fn outcome(settled: &str) -> &'static str {
    match settled {
        "answered" => "answered",
        "approved" | "approvedForSession" | "approvedPolicyAmendment" => "accepted",
        "cancelled" | "abort" | "interrupted" | "aborted" => "cancelled",
        _ => "declined",
    }
}

fn choice_for<'a>(choices: &'a [Value], decision: &str) -> Option<&'a str> {
    choices
        .iter()
        .find(|choice| choice["decision"] == decision)
        .and_then(|choice| text(choice, "choiceId"))
}

/// The choice to take for the user: for the session when offered, so Muse
/// stops asking about the same requirement.
fn approving_choice(choices: &[Value]) -> Option<String> {
    choice_for(choices, "approvedForSession")
        .or_else(|| choice_for(choices, "approved"))
        .map(str::to_owned)
}

/// The Muse choice for a card answer, which names a choice or a decision.
fn chosen_choice(choices: &[Value], response: &Value) -> Option<String> {
    if response["action"] == "decline" {
        return choice_for(choices, "denied").map(str::to_owned);
    }
    let requested = text(response, "optionId").or_else(|| text(response, "decision"));
    if response["cancelled"] == true
        || response["action"] == "cancel"
        || matches!(requested, Some("cancel" | "abort"))
    {
        return choice_for(choices, "abort")
            .or_else(|| choice_for(choices, "denied"))
            .map(str::to_owned);
    }
    let requested = requested?;
    if choices.iter().any(|choice| choice["choiceId"] == requested) {
        return Some(requested.to_owned());
    }
    // Never interpret a stale option, a malformed response or a cancellation
    // as permission to run a tool.
    let wanted = match requested {
        "acceptForSession" | "approvedForSession" | "allowForSession" => "approvedForSession",
        "decline" | "deny" | "denied" | "reject" => "denied",
        "accept" | "allow" | "approved" => "approved",
        _ => return None,
    };
    choice_for(choices, wanted).map(str::to_owned)
}

fn question_form(question: &Value) -> Option<Value> {
    let id = text(question, "id")?;
    let asked = text(question, "question")?;
    let options: Vec<Value> = question["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|option| {
            let label = text(option, "label")?;
            let mut form = json!({"optionId": label, "label": label});
            if let Some(description) = text(option, "description") {
                form["description"] = json!(description);
            }
            Some(form)
        })
        .collect();
    Some(json!({
        "id": id,
        "header": text(question, "header").unwrap_or(id),
        "question": asked,
        "multiSelect": question["selection"]["mode"] == "multiple",
        "options": options,
    }))
}

fn dismissed(response: &Value) -> bool {
    let action = response["action"].as_str().unwrap_or_default();
    ["cancel", "decline"]
        .iter()
        .any(|word| action.eq_ignore_ascii_case(word))
        || text(response, "optionId")
            .or_else(|| text(response, "decision"))
            .is_some_and(|option| option.eq_ignore_ascii_case("cancel"))
}

/// The ids named by one answer, in any of the shapes clients send.
fn chosen_ids(answer: &Value) -> Vec<&str> {
    let many: Option<&Vec<Value>> = answer
        .as_array()
        .or_else(|| answer["answers"].as_array())
        .or_else(|| answer["optionIds"].as_array());
    let ids: Vec<&str> = match many {
        Some(many) => many.iter().filter_map(Value::as_str).collect(),
        None => answer
            .as_str()
            .or_else(|| answer["optionId"].as_str())
            .into_iter()
            .collect(),
    };
    ids.into_iter().filter(|id| !id.is_empty()).collect()
}

fn answers(questions: &[Value], response: &Value) -> Vec<Value> {
    // A bare option answers the first question.
    let bare = text(response, "optionId").or_else(|| text(response, "decision"));
    questions
        .iter()
        .enumerate()
        .map(|(index, question)| {
            let id = question["id"].as_str().unwrap_or_default();
            let asked = question["question"].as_str().unwrap_or_default();
            let chosen = if let Some(all) = response["answers"].as_object() {
                all.get(id)
                    .or_else(|| all.get(asked))
                    .map(chosen_ids)
                    .unwrap_or_default()
            } else {
                bare.filter(|_| index == 0).into_iter().collect()
            };
            let (known, custom): (Vec<&str>, Vec<&str>) = chosen.into_iter().partition(|choice| {
                question["options"]
                    .as_array()
                    .is_some_and(|o| o.iter().any(|option| option["label"] == *choice))
            });
            let mut answer = json!({"questionId": id});
            match known.first() {
                Some(_) if question["multiSelect"] == true => {
                    answer["selectedLabels"] = json!(known);
                }
                Some(label) => answer["selectedLabel"] = json!(label),
                None => answer["freeText"] = json!(custom.join("\n")),
            }
            answer
        })
        .collect()
}

/// One question with what Muse says was answered, or `None` when it was not.
fn answered(question: &Value, settled: &Value) -> Option<Value> {
    let answer = settled
        .as_array()?
        .iter()
        .find(|answer| answer["questionId"] == question["id"])?;
    let chosen = match answer["selectedLabels"].as_array() {
        Some(labels) => labels.iter().filter_map(Value::as_str).collect(),
        None => ["selectedLabel", "freeText", "note"]
            .iter()
            .find_map(|key| text(answer, key))
            .into_iter()
            .collect::<Vec<_>>(),
    };
    let mut selected = Vec::new();
    let mut custom = Vec::new();
    for choice in chosen.into_iter().filter(|choice| !choice.is_empty()) {
        let option = question["options"]
            .as_array()
            .and_then(|options| options.iter().find(|option| option["label"] == choice));
        match option {
            Some(option) => {
                let mut picked = json!({"label": choice});
                if let Some(description) = text(option, "description") {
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
    let mut entry = json!({
        "header": question["header"], "question": question["question"], "selected": selected,
    });
    if !custom.is_empty() {
        entry["customAnswer"] = json!(custom.join("\n"));
    }
    Some(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_and_stale_answers_never_approve_a_tool() {
        let options = [
            json!({"choiceId":"ok", "decision":"approved"}),
            json!({"choiceId":"no", "decision":"denied"}),
        ];
        for answer in [json!({}), json!({"optionId":"stale"})] {
            assert_eq!(chosen_choice(&options, &answer), None);
        }
        let with_abort = [
            options[1].clone(),
            json!({"choiceId":"stop","decision":"abort"}),
        ];
        for field in ["optionId", "decision"] {
            for value in ["cancel", "abort"] {
                let answer = json!({(field): value});
                assert_eq!(chosen_choice(&options, &answer).as_deref(), Some("no"));
                assert_eq!(chosen_choice(&with_abort, &answer).as_deref(), Some("stop"));
            }
        }
        assert_eq!(
            chosen_choice(&with_abort, &json!({"action":"decline"})).as_deref(),
            Some("no")
        );
        let cancel = json!({"cancelled":true, "optionId":"ok"});
        assert_eq!(chosen_choice(&options, &cancel).as_deref(), Some("no"));
        assert_eq!(
            chosen_choice(&options, &json!({"decision":"accept"})).as_deref(),
            Some("ok")
        );
    }
}
