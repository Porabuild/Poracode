//! Keeps a runtime event sent to WebSocket clients inside the outbound budget.
//!
//! A socket whose queue would exceed the budget is dropped, so one tool result
//! with an inline screenshot would disconnect every client, again on replay.
//! The full payload is persisted before publication and reaches clients with
//! the next history fetch.

use serde_json::{Value, json};

use crate::events::serialized_json_len;

/// Half the socket budget, leaving room for one other message in flight.
pub(crate) const MAX_CLIENT_EVENT_BYTES: usize =
    crate::ws_scoping::DEFAULT_MAX_WEBSOCKET_OUTBOUND_BUFFER_BYTES / 2;
/// No event this small holds an image worth a reference.
const MIN_PROJECTED_BYTES: usize = 8 * 1024;

/// What clients receive instead of an event.
pub(crate) enum ClientEvent {
    Projected {
        event: Value,
        bytes: usize,
        /// Fields were withheld, not just replaced by references.
        omitted: bool,
    },
    /// Still over budget; clients must fetch a fresh snapshot.
    Undeliverable,
}

/// `None` when clients can receive `event` (`bytes` long) unchanged.
pub(crate) fn for_clients(event: &Value, bytes: usize) -> Option<ClientEvent> {
    if bytes < MIN_PROJECTED_BYTES
        || !matches!(
            event["type"].as_str(),
            Some("thread-runtime-event" | "thread-runtime-events" | "thread-runtime-events-multi")
        )
    {
        return None;
    }
    let mut projected = event.clone();
    for_each_payload(&mut projected, &mut |thread_id, item_id, payload| {
        // `request.opened` has no persisted item a reference could address.
        if let Some(item_id) = item_id {
            poracode_hostdb_writer::reader::reference_inline_images(thread_id, item_id, payload);
        }
    });
    let mut size = serialized_json_len(&projected);
    let mut omitted = false;
    if size > MAX_CLIENT_EVENT_BYTES {
        omitted = omit_largest_fields(&mut projected, size);
        size = serialized_json_len(&projected);
    }
    if size > MAX_CLIENT_EVENT_BYTES {
        return Some(ClientEvent::Undeliverable);
    }
    (size != bytes).then_some(ClientEvent::Projected {
        event: projected,
        bytes: size,
        omitted,
    })
}

/// Visit `(thread id, item id, payload)` of every runtime event in the envelope.
fn for_each_payload(event: &mut Value, visit: &mut impl FnMut(&str, Option<&str>, &mut Value)) {
    fn runtime_event(
        thread_id: &str,
        event: &mut Value,
        visit: &mut impl FnMut(&str, Option<&str>, &mut Value),
    ) {
        let Some(event) = event.as_object_mut() else {
            return;
        };
        if !matches!(
            event.get("type").and_then(Value::as_str),
            Some("item.started" | "item.updated" | "item.completed" | "request.opened")
        ) {
            return;
        }
        let item_id = event
            .get("itemId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if let Some(payload) = event.get_mut("payload") {
            visit(thread_id, item_id.as_deref(), payload);
        }
    }
    fn batch(batch: &mut Value, visit: &mut impl FnMut(&str, Option<&str>, &mut Value)) {
        let thread_id = batch["threadId"].as_str().unwrap_or_default().to_owned();
        if let Some(events) = batch.get_mut("events").and_then(Value::as_array_mut) {
            for event in events {
                runtime_event(&thread_id, event, visit);
            }
        }
    }
    match event["type"].as_str() {
        Some("thread-runtime-event") => {
            let thread_id = event["threadId"].as_str().unwrap_or_default().to_owned();
            if let Some(inner) = event.get_mut("event") {
                runtime_event(&thread_id, inner, visit);
            }
        }
        Some("thread-runtime-events") => batch(event, visit),
        _ => {
            if let Some(batches) = event.get_mut("batches").and_then(Value::as_array_mut) {
                for entry in batches {
                    batch(entry, visit);
                }
            }
        }
    }
}

/// Withhold payload fields, largest first, only until the event fits.
fn omit_largest_fields(event: &mut Value, size: usize) -> bool {
    let mut fields: Vec<(usize, usize, String)> = Vec::new();
    let mut slot = 0;
    for_each_payload(event, &mut |_, _, payload| {
        for (name, value) in payload.as_object().into_iter().flatten() {
            fields.push((serialized_json_len(value), slot, name.clone()));
        }
        slot += 1;
    });
    fields.sort_by_key(|field| std::cmp::Reverse(field.0));
    let mut remaining = size;
    fields.retain(|(bytes, _, name)| {
        let marker = serialized_json_len(&omitted_field(*bytes)) + name.len() + 4;
        let withhold = remaining > MAX_CLIENT_EVENT_BYTES && *bytes > marker;
        if withhold {
            remaining -= bytes - marker;
        }
        withhold
    });
    let mut slot = 0;
    for_each_payload(event, &mut |_, _, payload| {
        for (bytes, _, name) in fields.iter().filter(|field| field.1 == slot) {
            payload[name.as_str()] = omitted_field(*bytes);
        }
        slot += 1;
    });
    !fields.is_empty()
}

fn omitted_field(bytes: usize) -> Value {
    json!({ "__poracodeOmitted": { "bytes": bytes } })
}
