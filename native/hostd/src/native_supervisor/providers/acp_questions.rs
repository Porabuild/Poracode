//! Questions an ACP agent puts to the user, as a permission request or as an
//! elicitation, and the transcript row that records the answer.

use std::sync::LazyLock;

use regex::Regex;

use super::*;

fn pattern(source: &str) -> Regex {
    Regex::new(source).unwrap_or_else(|_| unreachable!("static pattern"))
}

static ASK_USER: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?i)^(?:ask[_ ]?user[_ ]?question|ask[_ ]?user\b|ask user \d+ questions?)(?::|\b)")
});
static QUESTION_LINE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?i)^(?:[0-9]+[.)]\s*)?\[question\]\s*(.+?)\s*(?:\((multi(?:ple)?(?:[-_ ]select)?)\))?$",
    )
});
static TOPIC_LINE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)^\[topic\]\s*(.+)$"));
static OPTION_LINE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i)^\[option\]\s*(.+)$"));
static APPROVAL_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?i)^(?:allow|approve|accept|continue|proceed|deny|decline|reject|cancel|abort)(?:\b|_)",
    )
});

pub(super) struct Question {
    id: String,
    header: String,
    text: String,
    /// `{optionId, label, description?}`
    options: Vec<Value>,
    multi_select: bool,
    /// The permission request's own options are the answers.
    answers_are_options: bool,
}

fn non_empty(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

fn option(id: &str, label: &str) -> Value {
    json!({ "optionId": id, "label": label })
}

/// Whether a tool call is the agent's ask-the-user tool.
pub(super) fn is_ask_user_tool(tool_call: &Value) -> bool {
    [
        &tool_call["_meta"]["toolName"],
        &tool_call["title"],
        &tool_call["name"],
    ]
    .iter()
    .filter_map(|name| name.as_str())
    .any(|name| ASK_USER.is_match(name.trim()))
}

fn content_text(content: &Value) -> Option<String> {
    let parts: Vec<&str> = content
        .as_array()?
        .iter()
        .filter(|entry| entry["type"] == "content" && entry["content"]["type"] == "text")
        .filter_map(|entry| non_empty(&entry["content"]["text"]))
        .collect();
    let text = parts.join("\n");
    (!text.trim().is_empty()).then(|| text.trim().to_owned())
}

/// The questions a `session/request_permission` carries, or none for a plain
/// approval. Agents send them as structured input, as a text questionnaire,
/// as content beside the options, or as bare options under a title.
pub(super) fn permission_questions(request: &Value) -> Vec<Question> {
    let input = &request["toolCall"]["rawInput"];
    if let Some(questions) = input["questions"].as_array() {
        return structured_questions(questions);
    }
    if let Some(questionnaire) = input["questionnaire"].as_str() {
        return questionnaire_questions(questionnaire);
    }
    let content = content_question(request);
    if content.is_empty() {
        bare_option_question(request)
    } else {
        content
    }
}

fn structured_questions(questions: &[Value]) -> Vec<Question> {
    questions
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            let text = non_empty(&entry["question"])?;
            let options = entry["options"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .filter(|(_, choice)| choice.is_object())
                .map(|(position, choice)| {
                    let fallback = format!("Option {}", position + 1);
                    let label = non_empty(&choice["label"])
                        .or_else(|| non_empty(&choice["optionId"]))
                        .unwrap_or(&fallback);
                    let mut entry = option(non_empty(&choice["optionId"]).unwrap_or(label), label);
                    if let Some(description) = non_empty(&choice["description"]) {
                        entry["description"] = json!(description);
                    }
                    entry
                })
                .collect();
            Some(Question {
                id: index.to_string(),
                header: non_empty(&entry["header"]).unwrap_or(text).to_owned(),
                text: text.to_owned(),
                options,
                multi_select: entry["multiSelect"] == true,
                answers_are_options: false,
            })
        })
        .collect()
}

/// `[question]`, `[topic]` and `[option]` lines; `(multi)` after a question
/// allows several answers.
fn questionnaire_questions(questionnaire: &str) -> Vec<Question> {
    let mut questions: Vec<Question> = Vec::new();
    for line in questionnaire.lines().map(str::trim) {
        if let Some(found) = QUESTION_LINE.captures(line) {
            questions.push(Question {
                id: questions.len().to_string(),
                header: String::new(),
                text: found[1].trim().to_owned(),
                options: Vec::new(),
                multi_select: found.get(2).is_some(),
                answers_are_options: false,
            });
        } else if let Some(question) = questions.last_mut() {
            if let Some(topic) = TOPIC_LINE.captures(line) {
                question.header = topic[1].trim().to_owned();
            } else if let Some(choice) = OPTION_LINE.captures(line) {
                let label = choice[1].trim();
                question.options.push(option(label, label));
            }
        }
    }
    for question in &mut questions {
        if question.header.is_empty() {
            question.header.clone_from(&question.text);
        }
    }
    questions
}

fn is_reject(choice: &Value) -> bool {
    choice["kind"]
        .as_str()
        .is_some_and(|kind| kind.starts_with("reject"))
}

fn request_options(request: &Value) -> &[Value] {
    request["options"].as_array().map_or(&[], Vec::as_slice)
}

fn answer_choices(request: &Value) -> Vec<Value> {
    request_options(request)
        .iter()
        .filter(|choice| !is_reject(choice))
        .filter_map(|choice| {
            let id = choice["optionId"].as_str()?;
            Some(option(id, non_empty(&choice["name"]).unwrap_or(id)))
        })
        .collect()
}

fn single_question(text: String, options: Vec<Value>) -> Vec<Question> {
    vec![Question {
        id: "0".to_owned(),
        header: text.clone(),
        text,
        options,
        multi_select: false,
        answers_are_options: true,
    }]
}

/// The question is the content of an ask-the-user call and the request's
/// options are its answers.
fn content_question(request: &Value) -> Vec<Question> {
    let tool_call = &request["toolCall"];
    let (true, Some(text)) = (
        is_ask_user_tool(tool_call),
        content_text(&tool_call["content"]),
    ) else {
        return Vec::new();
    };
    let options = answer_choices(request);
    if options.is_empty() {
        return Vec::new();
    }
    single_question(text, options)
}

/// A title over options that neither approve nor refuse anything.
fn bare_option_question(request: &Value) -> Vec<Question> {
    let tool_call = &request["toolCall"];
    let title = tool_call["title"].as_str().map(str::trim).unwrap_or("");
    let has_input = tool_call["rawInput"]
        .as_object()
        .is_some_and(|input| !input.is_empty());
    let options = request_options(request);
    let approves = options.iter().any(|choice| {
        is_reject(choice)
            || [&choice["name"], &choice["optionId"]]
                .iter()
                .filter_map(|value| value.as_str())
                .any(|value| APPROVAL_LABEL.is_match(value))
    });
    if title.is_empty()
        || content_text(&tool_call["content"]).is_some()
        || has_input
        || options.len() < 2
        || approves
    {
        return Vec::new();
    }
    single_question(title.to_owned(), answer_choices(request))
}

/// The option ids a reply names, in any of the shapes clients send.
fn chosen(value: &Value) -> Vec<&str> {
    match value {
        Value::String(_) => non_empty(value).into_iter().collect(),
        Value::Array(values) => values.iter().filter_map(non_empty).collect(),
        Value::Object(object) => match ["answers", "optionIds"]
            .iter()
            .find_map(|key| object.get(*key).and_then(Value::as_array))
        {
            Some(values) => values.iter().filter_map(non_empty).collect(),
            None => object
                .get("optionId")
                .and_then(non_empty)
                .into_iter()
                .collect(),
        },
        _ => Vec::new(),
    }
}

fn refuses(option_id: &str) -> bool {
    let id = option_id.to_ascii_lowercase();
    ["cancel", "decline", "deny", "reject", "abort"]
        .iter()
        .any(|word| id.contains(word))
}

fn dismissed(response: &Value) -> bool {
    !response.is_object()
        || response["action"] == "cancel"
        || response["action"] == "decline"
        || response["optionId"].as_str().is_some_and(refuses)
}

/// The permission option that carries the reply back to the agent.
fn reply_option<'a>(
    request: &'a Value,
    response: &'a Value,
    questions: &[Question],
) -> Option<&'a str> {
    let options = request_options(request);
    let offered = |id: &str| options.iter().any(|choice| choice["optionId"] == id);
    if let Some(id) = response["optionId"].as_str().filter(|id| offered(id)) {
        return Some(id);
    }
    let selectable = |id: &str| {
        options
            .iter()
            .any(|choice| !is_reject(choice) && choice["optionId"] == id)
    };
    let answered = response["answers"]
        .as_object()
        .into_iter()
        .flat_map(|answers| answers.values())
        .flat_map(chosen)
        .find(|id| selectable(id));
    if answered.is_some() {
        return answered;
    }
    let found = if questions
        .iter()
        .any(|question| question.answers_are_options)
    {
        // Free text cannot be sent as one of the answers; picking one would
        // invent the user's choice.
        options.iter().find(|choice| is_reject(choice))
    } else {
        options
            .iter()
            .find(|choice| choice["kind"] == "allow_once")
            .or_else(|| options.iter().find(|choice| !is_reject(choice)))
    };
    found.and_then(|choice| choice["optionId"].as_str())
}

struct Asked {
    keys: Vec<String>,
    header: String,
    text: String,
    options: Vec<Value>,
}

fn record_answers(broker: &PendingRequestBroker, asked: &[Asked], answers: &Value) {
    let entries: Vec<Value> = asked
        .iter()
        .filter_map(|question| {
            let raw = question.keys.iter().find_map(|key| answers.get(key))?;
            let mut selected = Vec::new();
            let mut custom = Vec::new();
            for id in chosen(raw) {
                match question
                    .options
                    .iter()
                    .find(|choice| choice["optionId"] == id)
                {
                    Some(choice) => {
                        let mut entry = json!({ "label": choice["label"] });
                        if let Some(description) = choice.get("description") {
                            entry["description"] = description.clone();
                        }
                        selected.push(entry);
                    }
                    None => custom.push(id),
                }
            }
            if selected.is_empty() && custom.is_empty() {
                return None;
            }
            let mut entry = json!({
                "header": question.header,
                "question": question.text,
                "selected": selected,
            });
            if !custom.is_empty() {
                entry["customAnswer"] = json!(custom.join("\n"));
            }
            Some(entry)
        })
        .collect();
    if entries.is_empty() {
        return;
    }
    let item_id = format!("acp-question-answer-{}", Uuid::new_v4());
    broker.sink.on_runtime_event(json!({
        "type": "item.started",
        "threadId": broker.thread_id,
        "itemId": item_id,
        "itemType": "question_answer",
        "payload": { "questions": entries },
    }));
    broker.sink.on_runtime_event(json!({
        "type": "item.completed",
        "threadId": broker.thread_id,
        "itemId": item_id,
    }));
}

/// Put a permission request's questions to the user and answer the agent.
pub(super) fn ask_permission_questions(
    broker: &PendingRequestBroker,
    request: &Value,
    questions: &[Question],
) -> Value {
    let cancelled = json!({ "outcome": { "outcome": "cancelled" } });
    let form: Vec<Value> = questions
        .iter()
        .map(|question| {
            json!({
                "id": question.id,
                "header": question.header,
                "question": question.text,
                "options": question.options,
                "multiSelect": question.multi_select,
            })
        })
        .collect();
    let Some(first) = questions.first() else {
        return cancelled;
    };
    let mut payload = json!({
        "summary": first.text,
        "details": { "userInputForm": { "questions": form } },
    });
    if questions.len() == 1 {
        payload["options"] = json!(first.options);
        payload["multiSelect"] = json!(first.multi_select);
    }
    let Some(response) = broker.ask_with("tool_user_input", payload) else {
        return cancelled;
    };
    if dismissed(&response) {
        return cancelled;
    }
    let asked: Vec<Asked> = questions
        .iter()
        .map(|question| Asked {
            keys: vec![
                question.id.clone(),
                question.text.clone(),
                question.header.clone(),
            ],
            header: question.header.clone(),
            text: question.text.clone(),
            options: question.options.clone(),
        })
        .collect();
    record_answers(broker, &asked, &response["answers"]);
    let Some(option_id) = reply_option(request, &response, questions) else {
        return cancelled;
    };
    let mut answers = serde_json::Map::new();
    for question in &asked {
        let Some(raw) = question
            .keys
            .iter()
            .find_map(|key| response["answers"].get(key))
        else {
            continue;
        };
        let labels: Vec<&str> = chosen(raw)
            .into_iter()
            .map(|id| {
                question
                    .options
                    .iter()
                    .find(|choice| choice["optionId"] == id)
                    .and_then(|choice| choice["label"].as_str())
                    .unwrap_or(id)
            })
            .collect();
        if !labels.is_empty() {
            answers.insert(question.keys[0].clone(), json!(labels.join(", ")));
        }
    }
    let mut reply = json!({ "outcome": { "outcome": "selected", "optionId": option_id } });
    if !answers.is_empty() {
        reply["answers"] = Value::Object(answers);
    }
    reply
}

/// `{const|enum}` choices of a form field, or of its array items.
fn schema_options(schema: &Value) -> Vec<Value> {
    fn listed(schema: &Value) -> Vec<Value> {
        for combinator in ["oneOf", "anyOf"] {
            let options: Vec<Value> = schema[combinator]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| {
                    let id = entry["const"].as_str()?;
                    let mut choice = option(id, entry["title"].as_str().unwrap_or(id));
                    if let Some(description) = non_empty(&entry["description"]) {
                        choice["description"] = json!(description);
                    }
                    Some(choice)
                })
                .collect();
            if !options.is_empty() {
                return options;
            }
        }
        schema["enum"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(index, value)| {
                let id = value.as_str()?;
                Some(option(
                    id,
                    schema["enumNames"][index].as_str().unwrap_or(id),
                ))
            })
            .collect()
    }
    let options = listed(schema);
    if options.is_empty() && schema["type"] == "array" {
        listed(&schema["items"])
    } else {
        options
    }
}

/// The values of an accepted form that match the requested fields' types.
fn typed_content(content: &Value, properties: &Value) -> Option<Value> {
    let content = content.as_object()?;
    let mut typed = serde_json::Map::new();
    for (key, schema) in properties.as_object().into_iter().flatten() {
        let Some(value) = content.get(key) else {
            continue;
        };
        let matches = match schema["type"].as_str() {
            Some("string") => value.is_string(),
            Some("integer" | "number") => value.is_number(),
            Some("boolean") => value.is_boolean(),
            Some("array") => value
                .as_array()
                .is_some_and(|values| values.iter().all(Value::is_string)),
            _ => false,
        };
        if matches {
            typed.insert(key.clone(), value.clone());
        }
    }
    Some(Value::Object(typed))
}

fn record_form_answers(broker: &PendingRequestBroker, properties: &Value, content: &Value) {
    let asked: Vec<Asked> = properties
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, schema)| Asked {
            keys: vec![key.clone()],
            header: non_empty(&schema["title"]).unwrap_or(key).to_owned(),
            text: non_empty(&schema["description"]).unwrap_or("").to_owned(),
            options: schema_options(schema),
        })
        .collect();
    let answers: serde_json::Map<String, Value> = content
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| {
            let value = match value {
                Value::String(_) | Value::Array(_) => value.clone(),
                Value::Bool(yes) => json!(if *yes { "Yes" } else { "No" }),
                Value::Number(number) => json!(number.to_string()),
                _ => return None,
            };
            Some((key.clone(), value))
        })
        .collect();
    record_answers(broker, &asked, &Value::Object(answers));
}

/// An agent's own form conventions: how a request is shown, and how the reply
/// to what was shown goes back to the request.
#[derive(Clone, Copy)]
pub(super) struct ElicitationShape {
    pub(super) present: fn(&Value) -> Value,
    pub(super) answer: fn(&Value, Value) -> Value,
}

/// Answer an `elicitation/create` with what the user submits.
pub(super) fn ask_elicitation(broker: &PendingRequestBroker, params: Value) -> Value {
    let payload = json!({
        "summary": params["message"].as_str().unwrap_or("Input requested"),
        "details": { "acpElicitation": params },
    });
    let Some(response) = broker.ask_with("tool_user_input", payload) else {
        return json!({ "action": "cancel" });
    };
    let action = response["action"]
        .as_str()
        .filter(|action| matches!(*action, "accept" | "decline"))
        .unwrap_or("cancel");
    let mut reply = json!({ "action": action });
    if let Some(meta) = response.get("_meta")
        && (meta.is_object() || meta.is_null())
    {
        reply["_meta"] = meta.clone();
    }
    if action == "accept" && params["mode"] == "form" {
        let properties = &params["requestedSchema"]["properties"];
        if let Some(content) = typed_content(&response["content"], properties) {
            reply["content"] = content;
        }
        record_form_answers(broker, properties, &response["content"]);
    }
    reply
}
