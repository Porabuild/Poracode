//! Dialogs that Pi extensions raise through `ui.select`, `confirm`, `input`
//! and `editor`. Pi waits for the response, so each is answered from its own
//! thread while the session keeps reading.

use std::sync::atomic::AtomicUsize;

use super::*;

#[derive(Clone)]
pub(super) struct PiDialogs {
    broker: Arc<PendingRequestBroker>,
    writer: ExecdPipeWriter,
    thread_id: String,
    sink: Arc<dyn ProviderEventSink>,
    open: Arc<AtomicUsize>,
}

impl PiDialogs {
    pub(super) fn new(
        broker: Arc<PendingRequestBroker>,
        writer: ExecdPipeWriter,
        thread_id: &str,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Self {
        Self {
            broker,
            writer,
            thread_id: thread_id.to_owned(),
            sink,
            open: Arc::default(),
        }
    }

    /// Dismisses the dialogs once no Pi process is left to answer.
    pub(super) fn cancel(&self) {
        self.broker.cancel_all();
    }

    /// Whether a dialog is waiting for the user.
    pub(super) fn open(&self) -> bool {
        self.open.load(Ordering::Acquire) > 0
    }

    /// One `extension_ui_request`. Widgets other than dialogs and
    /// notifications cannot be drawn by the host and are ignored.
    pub(super) fn handle(&self, event: &Value) {
        let method = event["method"].as_str().unwrap_or_default();
        let message = event["message"].as_str().filter(|text| !text.is_empty());
        if method == "notify" {
            let level = if event["notifyType"] == "error" {
                "error"
            } else {
                "warning"
            };
            self.sink.on_runtime_event(json!({
                "type":level, "threadId":self.thread_id, "message":message.unwrap_or_default(),
            }));
            return;
        }
        if !matches!(method, "select" | "confirm" | "input" | "editor") {
            return;
        }
        let Some(id) = event["id"].as_str().map(str::to_owned) else {
            return;
        };
        let title = event["title"].as_str().unwrap_or(method).to_owned();
        let question = message.unwrap_or(&title).to_owned();
        let confirm = method == "confirm";
        let choices: Vec<&str> = if confirm {
            vec!["yes", "no"]
        } else {
            event["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect()
        };
        let options: Vec<Value> = choices
            .iter()
            .map(|choice| json!({"optionId":choice, "label":choice}))
            .collect();
        let mut form = json!({"id":id, "header":title, "question":question});
        if !options.is_empty() {
            form["options"] = json!(options);
        }
        let Some(pending) = self.broker.open(
            "tool_user_input",
            &title,
            Some(json!({"userInputForm":{"questions":[form]}})),
            (!options.is_empty()).then(|| json!(options)),
        ) else {
            self.send(&id, "cancelled", json!(true));
            return;
        };
        self.open.fetch_add(1, Ordering::AcqRel);
        let dialogs = self.clone();
        let spawned = thread::Builder::new()
            .name("pi-dialog".into())
            .spawn(move || {
                let response = dialogs.broker.wait(pending);
                // Stop dismisses the dialog; anything else is the user's answer.
                let stopped = response.is_none();
                let answer = response.and_then(answer_value);
                if let Some(answer) = &answer {
                    dialogs.record(&title, &question, answer);
                }
                if confirm && !stopped {
                    let confirmed = answer.as_ref().is_some_and(|answer| {
                        answer == &json!(true)
                            || matches!(answer.as_str(), Some("yes" | "accept" | "allow"))
                    });
                    dialogs.send(&id, "confirmed", json!(confirmed));
                } else if let Some(answer) = answer {
                    let value = answer
                        .as_str()
                        .map_or_else(|| answer.to_string(), str::to_owned);
                    dialogs.send(&id, "value", json!(value));
                } else {
                    dialogs.send(&id, "cancelled", json!(true));
                }
                dialogs.open.fetch_sub(1, Ordering::AcqRel);
            });
        if let Err(error) = spawned {
            self.open.fetch_sub(1, Ordering::AcqRel);
            eprintln!("could not wait for a Pi dialog: {error}");
        }
    }

    fn send(&self, id: &str, key: &str, value: Value) {
        let mut response = json!({"type":"extension_ui_response", "id":id});
        response[key] = value;
        if let Err(error) = self.writer.write_line(&response.to_string()) {
            eprintln!("could not answer a Pi dialog: {error}");
        }
    }

    /// Keeps the question and answer in the chat once the card is gone.
    fn record(&self, title: &str, question: &str, answer: &Value) {
        let answer = answer
            .as_str()
            .map_or_else(|| answer.to_string(), str::to_owned);
        let id = format!("pi-question-{}", Uuid::new_v4());
        self.sink.on_runtime_event(json!({
            "type":"item.started", "threadId":self.thread_id, "itemId":id,
            "itemType":"question_answer",
            "payload":{"questions":[
                {"header":title, "question":question, "selected":[{"label":answer}]},
            ]},
        }));
        self.sink.on_runtime_event(
            json!({"type":"item.completed", "threadId":self.thread_id, "itemId":id}),
        );
    }
}

/// The single value in a card response, or `None` when it was dismissed.
fn answer_value(response: Value) -> Option<Value> {
    if !response.is_object() {
        return (!response.is_null()).then_some(response);
    }
    if response["cancelled"] == true || response["action"] == "cancel" {
        return None;
    }
    if response["optionId"].is_string() {
        return Some(response["optionId"].clone());
    }
    if let Some(ids) = response["optionIds"].as_array() {
        return ids.first().cloned();
    }
    match response["answers"].as_object() {
        Some(answers) => answers
            .values()
            .next()
            .map(|answer| match answer.as_array() {
                Some(many) => many.first().cloned().unwrap_or(Value::Null),
                None => answer.clone(),
            }),
        None => Some(response),
    }
}
