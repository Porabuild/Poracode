//! The user's own messages in a thread transcript.

use super::*;

#[derive(Default)]
pub(super) struct UserMessageState {
    item_id: String,
    /// The user's reply to a question form, which this message carries.
    question_answer: Option<Value>,
    recorded: bool,
}

/// The id a client gave its message, or a new one.
pub(super) fn message_item_id(payload: &Value) -> String {
    payload["userMessageItemId"]
        .as_str()
        .map_or_else(|| format!("user-{}", Uuid::new_v4()), str::to_owned)
}

/// Whether a chat starts with something the user wrote.
pub(super) fn starts_with_message(payload: &Value) -> bool {
    payload["presentationMode"] == "gui"
        && (payload["prompt"]
            .as_str()
            .is_some_and(|prompt| !prompt.trim().is_empty())
            || payload["segments"]
                .as_array()
                .is_some_and(|segments| !segments.is_empty()))
}

impl ThreadSessionInner {
    /// Takes the message a client is sending and returns its id. A message that
    /// answers a question form keeps the answer, which closes the right form.
    pub(super) fn expect_message(&self, thread_id: &str, payload: &Value) -> String {
        let item_id = message_item_id(payload);
        lock_unpoisoned(&self.state).user_messages.insert(
            thread_id.to_owned(),
            UserMessageState {
                item_id: item_id.clone(),
                question_answer: payload
                    .get("questionAnswer")
                    .filter(|answer| answer.is_object())
                    .cloned(),
                recorded: false,
            },
        );
        item_id
    }

    /// Keeps the message of a chat whose start was refused before the message
    /// was recorded.
    pub(super) fn record_unsent_message(&self, thread_id: &str, payload: &Value) {
        let item_id = message_item_id(payload);
        if lock_unpoisoned(&self.state)
            .user_messages
            .get(thread_id)
            .is_some_and(|message| message.recorded && message.item_id == item_id)
        {
            return;
        }
        self.expect_model_switch(thread_id, payload);
        self.expect_message(thread_id, payload);
        let segments = payload.get("segments").filter(|value| value.is_array());
        self.emit_user_message(
            thread_id,
            &item_id,
            &format_prompt_from_segments(segments, payload["prompt"].as_str().unwrap_or("")),
            segments,
            payload["config"]["model"].as_str(),
            payload["automaticPrompt"] == true,
        );
    }

    /// Takes what a client knows about the model before its next message: the
    /// model of the previous turn, for threads this host has not run yet, and
    /// the id of the divider it already painted.
    pub(super) fn expect_model_switch(&self, thread_id: &str, payload: &Value) {
        let mut state = lock_unpoisoned(&self.state);
        if let Some(model) = payload["previousTurnModel"].as_str().map(str::trim)
            && !model.is_empty()
        {
            state
                .last_turn_model
                .entry(thread_id.to_owned())
                .or_insert_with(|| model.to_owned());
        }
        if let Some(item) = payload["modelSwitchItemId"].as_str() {
            state
                .model_switch_items
                .insert(thread_id.to_owned(), item.to_owned());
        }
    }

    /// Records where a thread changed provider in place. Model ids of two
    /// providers are not comparable, so the model baseline starts over.
    pub(super) fn emit_provider_handoff(&self, thread_id: &str, switch: &Value, to: &str) {
        {
            let mut state = lock_unpoisoned(&self.state);
            state.last_turn_model.remove(thread_id);
            state.model_switch_items.remove(thread_id);
        }
        self.emit_divider(
            thread_id,
            switch["handoffItemId"].as_str(),
            "provider_handoff",
            json!({ "fromAgentKind": switch["fromAgentKind"], "toAgentKind": to, "at": now_iso() }),
        );
    }

    /// Records a divider when `model` differs from the one that answered the
    /// previous turn. Callers paint the prompt next, so it lands above it.
    fn note_turn_model(&self, thread_id: &str, model: &str) {
        let (previous, item) = {
            let mut state = lock_unpoisoned(&self.state);
            (
                state
                    .last_turn_model
                    .insert(thread_id.to_owned(), model.to_owned()),
                state.model_switch_items.remove(thread_id),
            )
        };
        let Some(previous) = previous.filter(|previous| previous != model) else {
            return;
        };
        self.emit_divider(
            thread_id,
            item.as_deref(),
            "model_switch",
            json!({ "fromModel": previous, "toModel": model, "at": now_iso() }),
        );
    }

    fn emit_divider(&self, thread_id: &str, item_id: Option<&str>, kind: &str, payload: Value) {
        let item_id = item_id.map_or_else(|| format!("{kind}-{}", Uuid::new_v4()), str::to_owned);
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.started", "threadId": thread_id, "itemId": item_id,
                "itemType": kind, "payload": payload,
            }),
        );
        self.emit_runtime_event(
            thread_id,
            json!({ "type": "item.completed", "threadId": thread_id, "itemId": item_id }),
        );
    }

    /// Persists and publishes one user message. Repeating an `item_id` is a
    /// no-op for storage and clients, so a retried delivery keeps one row.
    pub(super) fn emit_user_message(
        &self,
        thread_id: &str,
        item_id: &str,
        prompt: &str,
        segments: Option<&Value>,
        model: Option<&str>,
        automatic: bool,
    ) {
        let mut payload = json!({"content": build_user_message_blocks(prompt, segments)});
        if let Some(model) = model.map(str::trim).filter(|model| !model.is_empty()) {
            payload["model"] = json!(model);
            self.note_turn_model(thread_id, model);
        }
        if automatic {
            payload["automatic"] = json!(true);
        }
        if let Some(message) = lock_unpoisoned(&self.state)
            .user_messages
            .get_mut(thread_id)
            .filter(|message| message.item_id == item_id)
        {
            message.recorded = true;
            if let Some(answer) = &message.question_answer {
                payload["questionAnswer"] = answer.clone();
            }
        }
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.started", "threadId": thread_id, "itemId": item_id,
                "itemType": "user_message", "payload": payload,
            }),
        );
        self.emit_runtime_event(
            thread_id,
            json!({
                "type": "item.completed", "threadId": thread_id, "itemId": item_id,
                "payload": payload,
            }),
        );
    }

    /// Delivers a message into the running turn when the provider can. The row
    /// is painted first so the reply lands below it, along with the rest of an
    /// unfinished message unless the provider tells the two apart. On `false` the caller
    /// stages the message; delivering it later reuses the same row.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn try_native_steer(
        &self,
        thread_id: &str,
        handle: &Arc<dyn ProviderSessionHandle>,
        turn_id: &str,
        prompt: &str,
        segments: Option<&Value>,
        config: &Value,
        client_context: Option<&Value>,
        item_id: &str,
    ) -> bool {
        if !handle.supports_native_steer() || handle.needs_relaunch(config) {
            return false;
        }
        self.emit_user_message(thread_id, item_id, prompt, segments, None, false);
        if !handle.steer_keeps_message() {
            lock_unpoisoned(&self.state)
                .message_boundaries
                .insert(thread_id.to_owned());
        }
        let mut input = turn_prep::prepare(prompt, segments, client_context);
        if let Some(context) = self.app_model_context(thread_id) {
            input.append_unless_command(&context);
        }
        let crew = self.owed_crew_brief(thread_id, handle, config);
        let before = input.prompt.len();
        if let Some(crew) = &crew {
            input.append_unless_command(&crew.text);
        }
        // A command goes out alone, so the crew text is still owed.
        let crew = crew.filter(|_| input.prompt.len() != before);
        let (prompt, segments) =
            self.with_inline_skills(thread_id, &input.prompt, input.segments.as_ref());
        match self
            .agent_input(thread_id, &prompt, segments.as_ref())
            .and_then(|(prompt, segments)| {
                handle.steer_segmented_turn(turn_id, &prompt, Some(config), segments.as_ref())
            }) {
            Ok(()) => {
                if let Some(crew) = crew {
                    self.crew_briefs.delivered(thread_id, crew);
                }
                true
            }
            Err(error) => {
                eprintln!("poracode-hostd: steer for {thread_id} was not accepted: {error}");
                false
            }
        }
    }
}
