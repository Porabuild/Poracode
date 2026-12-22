//! What the host does with the canonical runtime events a sidecar forwards.

use std::collections::VecDeque;

use poracode_supervisor::sidecar::{SidecarContextUsage, SidecarUsage};
use serde::Deserialize as _;

use super::*;

/// Open items remembered per session; the oldest is forgotten first.
const MAX_OPEN_ITEMS: usize = 4096;
const MAX_WARNING_BYTES: usize = 8192;

/// Stamp the host thread on a forwarded event, or refuse a malformed one.
pub(super) fn admit(thread_id: &str, mut event: Value) -> Option<Value> {
    let valid = match event["type"].as_str()? {
        "usage.spent" => valid_usage(&event["usage"]),
        "context.updated" => valid_context(&event["usage"]),
        "warning" => event["message"]
            .as_str()
            .is_some_and(|message| !message.is_empty() && message.len() <= MAX_WARNING_BYTES),
        _ => true,
    };
    if !valid {
        eprintln!("dropped a malformed sidecar {} event", event["type"]);
        return None;
    }
    event
        .as_object_mut()?
        .insert("threadId".to_owned(), json!(thread_id));
    Some(event)
}

fn valid_usage(usage: &Value) -> bool {
    SidecarUsage::deserialize(usage).is_ok_and(|usage| {
        matches!(usage.counter_kind.as_str(), "cumulative" | "per-call")
            && !usage.scope_id.is_empty()
            && !usage.sample_id.is_empty()
            && usage.counter <= 9_007_199_254_740_991
            && usage.cost.is_none_or(|cost| {
                cost.amount.as_f64().is_some_and(|amount| amount >= 0.0)
                    && cost.currency.len() == 3
                    && cost.currency.bytes().all(|b| b.is_ascii_uppercase())
            })
    })
}

fn valid_context(usage: &Value) -> bool {
    SidecarContextUsage::deserialize(usage).is_ok_and(|usage| {
        usage.max_tokens != Some(0)
            && usage.breakdown.is_none_or(|entries| {
                entries
                    .iter()
                    .all(|entry| !entry.id.is_empty() && !entry.label.is_empty())
            })
    })
}

/// Items the sidecar started and has not completed, so that losing the sidecar
/// does not leave them running for good.
#[derive(Default)]
pub(super) struct OpenItems(VecDeque<(String, bool)>);

impl OpenItems {
    pub(super) fn observe(&mut self, event: &Value) {
        let Some(id) = event["itemId"].as_str() else {
            return;
        };
        match event["type"].as_str() {
            Some("item.started") => {
                if self.0.len() >= MAX_OPEN_ITEMS {
                    self.0.pop_front();
                }
                self.0
                    .push_back((id.to_owned(), !event["payload"]["status"].is_null()));
            }
            Some("item.completed") => self.0.retain(|(open, _)| open != id),
            _ => {}
        }
    }

    /// Fail every open item, children before the parents that hold them.
    pub(super) fn fail(&mut self, thread_id: &str, sink: &dyn ProviderEventSink) {
        while let Some((id, has_status)) = self.0.pop_back() {
            let mut event = json!({"type":"item.completed","threadId":thread_id,"itemId":id});
            if has_status {
                event["payload"] = json!({"status":"error"});
            }
            sink.on_runtime_event(event);
        }
    }
}
