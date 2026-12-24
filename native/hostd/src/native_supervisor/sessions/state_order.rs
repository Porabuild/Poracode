//! Keeps thread states in the order they were taken. A state is taken under
//! the session lock and published after it, so two threads can arrive the
//! other way round. An old `idle` published over `working` would end the turn
//! in the database and in every client while the agent is still busy.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

/// Host-internal field, removed before the state is saved or announced.
pub(super) const SEQUENCE: &str = "stateSequence";

static NEXT: AtomicU64 = AtomicU64::new(1);

pub(super) fn next() -> Value {
    json!(NEXT.fetch_add(1, Ordering::Relaxed))
}

/// The newest state published for each thread.
#[derive(Default)]
pub(super) struct Published(HashMap<String, Newest>);

struct Newest {
    sequence: u64,
    status: Value,
    attention: Value,
}

impl Published {
    /// The event to publish now, or `None` when a newer one already went out.
    pub(super) fn admit(&mut self, event: &Value) -> Option<Value> {
        let mut event = event.clone();
        let sequence = event
            .as_object_mut()
            .and_then(|fields| fields.remove(SEQUENCE))
            .and_then(|value| value.as_u64())
            // A state made without a session describes this moment.
            .unwrap_or_else(|| NEXT.fetch_add(1, Ordering::Relaxed));
        let Some(thread_id) = event["threadId"].as_str() else {
            return Some(event);
        };
        if let Some(newest) = self.0.get(thread_id)
            && newest.sequence > sequence
        {
            // How the turn ended is said once, so it still has to arrive.
            if event["forceCloseActiveTurn"] != true && event.get("interruptedTurn").is_none() {
                return None;
            }
            event["status"] = newest.status.clone();
            event["attention"] = newest.attention.clone();
            return Some(event);
        }
        self.0.insert(
            thread_id.to_owned(),
            Newest {
                sequence,
                status: event["status"].clone(),
                attention: event["attention"].clone(),
            },
        );
        Some(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(sequence: &Value, status: &str) -> Value {
        json!({"type":"thread-state","threadId":"t","status":status,"attention":"none",
            SEQUENCE:sequence})
    }

    #[test]
    fn a_state_taken_earlier_never_replaces_a_later_one() {
        let mut published = Published::default();
        let (early, late) = (next(), next());
        let status = |event: Option<Value>| event.map(|event| event["status"].clone());
        let working = published.admit(&state(&late, "working"));
        assert!(
            working
                .as_ref()
                .is_some_and(|event| event.get(SEQUENCE).is_none())
        );
        assert_eq!(status(working), Some(json!("working")));
        assert_eq!(status(published.admit(&state(&early, "idle"))), None);
        assert_eq!(
            status(published.admit(&state(&next(), "idle"))),
            Some(json!("idle"))
        );
    }

    #[test]
    fn how_a_turn_ended_still_arrives_with_the_current_status() {
        let mut published = Published::default();
        let (early, late) = (next(), next());
        published.admit(&state(&late, "working"));
        let mut ended = state(&early, "idle");
        ended["interruptedTurn"] = json!("error");
        assert_eq!(
            published
                .admit(&ended)
                .map(|event| (event["interruptedTurn"].clone(), event["status"].clone())),
            Some((json!("error"), json!("working")))
        );
    }

    #[test]
    fn a_state_without_a_session_outranks_what_the_session_left_behind() {
        let mut published = Published::default();
        let left_behind = next();
        let gone =
            json!({"type":"thread-state","threadId":"t","status":"inactive","attention":"none"});
        assert!(published.admit(&gone).is_some());
        assert!(published.admit(&state(&left_behind, "working")).is_none());
    }
}
