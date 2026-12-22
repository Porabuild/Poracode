//! The user's own messages in a thread transcript.

use super::*;

impl ThreadSessionInner {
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
        if let Some(model) = model.filter(|model| !model.is_empty()) {
            payload["model"] = json!(model);
        }
        if automatic {
            payload["automatic"] = json!(true);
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
    /// is painted first so the reply lands below it. On `false` the caller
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
        if !handle.supports_native_steer() {
            return false;
        }
        self.emit_user_message(thread_id, item_id, prompt, segments, None, false);
        lock_unpoisoned(&self.state)
            .message_boundaries
            .insert(thread_id.to_owned());
        let input = turn_prep::prepare(prompt, segments, client_context);
        match handle.steer_segmented_turn(
            turn_id,
            &input.prompt,
            Some(config),
            input.segments.as_ref(),
        ) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("poracode-hostd: steer for {thread_id} was not accepted: {error}");
                false
            }
        }
    }
}
