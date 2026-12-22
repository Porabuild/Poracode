//! How far each terminal's output has reached a client that parsed it live.
//!
//! Programs ask their terminal questions (device attributes, cursor position,
//! colors) and wait for the answer. A question asked before any client watched
//! must still be answered by the first one that attaches, and one that was
//! already shown must not be answered twice. A baseline therefore names the
//! cursor from which its output is new.

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// An older question has been given up on.
const REPLY_WINDOW: Duration = Duration::from_secs(5);
/// A forgotten terminal only loses its late answers.
const MAX_TERMINALS: usize = 1024;

struct Delivery {
    generation: String,
    observed_through: u64,
    delivered_through: u64,
    first_unstreamed: Option<Instant>,
    last_used: u64,
}

impl Delivery {
    fn unanswered_from(&self, from: u64, to: u64, now: Instant) -> Option<u64> {
        let start = from.max(self.delivered_through);
        let stale = self
            .first_unstreamed
            .is_some_and(|since| now.saturating_duration_since(since) > REPLY_WINDOW);
        (start < to && !stale).then_some(start)
    }

    fn deliver(&mut self, through: u64) {
        self.delivered_through = self.delivered_through.max(through);
        if self.delivered_through >= self.observed_through {
            self.first_unstreamed = None;
        }
    }
}

#[derive(Default)]
struct Deliveries {
    terminals: HashMap<String, Delivery>,
    clock: u64,
}

/// The unanswered output one baseline was told to answer.
pub(super) struct ReplyClaim {
    pub(super) from: u64,
    id: String,
    generation: String,
    through: u64,
    delivered_before: u64,
    first_unstreamed: Option<Instant>,
}

#[derive(Default)]
pub(crate) struct TerminalDeliveries(Mutex<Deliveries>);

/// `(thread, generation, from, to)` of a `thread-output` event.
fn output_range(event: &Value) -> Option<(&str, &str, u64, u64)> {
    let to = event["outputLength"].as_u64()?;
    let from = event["fromCursor"].as_u64().unwrap_or_else(|| {
        let units = event["data"]
            .as_str()
            .map_or(0, |data| data.encode_utf16().count());
        to.saturating_sub(units as u64)
    });
    Some((
        event["threadId"].as_str()?,
        event["terminalInstanceId"].as_str()?,
        from,
        to,
    ))
}

impl TerminalDeliveries {
    fn lock(&self) -> MutexGuard<'_, Deliveries> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Records output as seen by nobody. [`Self::streamed`] follows for each
    /// client that parses it live.
    pub(crate) fn observe(&self, event: &Value) {
        self.observe_at(event, Instant::now());
    }

    fn observe_at(&self, event: &Value, now: Instant) {
        let Some((id, generation, from, to)) = output_range(event) else {
            return;
        };
        let mut state = self.lock();
        state.clock += 1;
        let clock = state.clock;
        if state
            .terminals
            .get(id)
            .is_none_or(|entry| entry.generation != generation)
        {
            if state.terminals.len() >= MAX_TERMINALS
                && !state.terminals.contains_key(id)
                && let Some(oldest) = state
                    .terminals
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_used)
                    .map(|(id, _)| id.clone())
            {
                state.terminals.remove(&oldest);
            }
            state.terminals.insert(
                id.to_owned(),
                Delivery {
                    generation: generation.to_owned(),
                    observed_through: from,
                    delivered_through: from,
                    first_unstreamed: None,
                    last_used: clock,
                },
            );
        }
        let Some(entry) = state.terminals.get_mut(id) else {
            return;
        };
        entry.last_used = clock;
        if from != entry.observed_through {
            // Nobody knows who saw the missing part, so it is never answered.
            entry.observed_through = entry.observed_through.max(to);
            entry.delivered_through = entry.observed_through;
            entry.first_unstreamed = None;
            return;
        }
        entry.observed_through = to;
        if to > entry.delivered_through {
            entry.first_unstreamed.get_or_insert(now);
        }
    }

    /// A client parses this output live.
    pub(crate) fn streamed(&self, event: &Value) {
        if let Some((id, generation, _, to)) = output_range(event) {
            self.delivered(id, generation, to);
        }
    }

    /// Output through `through` was handed to a client.
    pub(super) fn delivered(&self, id: &str, generation: &str, through: u64) {
        let mut state = self.lock();
        let Some(entry) = state
            .terminals
            .get_mut(id)
            .filter(|entry| entry.generation == generation)
        else {
            return;
        };
        entry.deliver(through);
    }

    /// Where the part of a baseline that no client has parsed yet starts.
    #[cfg(test)]
    pub(super) fn replies_from(
        &self,
        id: &str,
        generation: &str,
        from: u64,
        to: u64,
    ) -> Option<u64> {
        self.replies_from_at(id, generation, from, to, Instant::now())
    }

    #[cfg(test)]
    fn replies_from_at(
        &self,
        id: &str,
        generation: &str,
        from: u64,
        to: u64,
        now: Instant,
    ) -> Option<u64> {
        let state = self.lock();
        let entry = state
            .terminals
            .get(id)
            .filter(|entry| entry.generation == generation)?;
        entry.unanswered_from(from, to, now)
    }

    pub(super) fn claim_replies(
        &self,
        id: &str,
        generation: &str,
        from: u64,
        to: u64,
    ) -> Option<ReplyClaim> {
        let mut state = self.lock();
        let entry = state
            .terminals
            .get_mut(id)
            .filter(|entry| entry.generation == generation)?;
        let claim = ReplyClaim {
            from: entry.unanswered_from(from, to, Instant::now())?,
            id: id.to_owned(),
            generation: generation.to_owned(),
            through: to,
            delivered_before: entry.delivered_through,
            first_unstreamed: entry.first_unstreamed,
        };
        entry.deliver(to);
        Some(claim)
    }

    /// Gives back a claim whose baseline was not sent.
    pub(super) fn release(&self, claim: ReplyClaim) {
        let mut state = self.lock();
        // Output delivered since then stays delivered.
        if let Some(entry) = state.terminals.get_mut(&claim.id).filter(|entry| {
            entry.generation == claim.generation && entry.delivered_through == claim.through
        }) {
            entry.delivered_through = claim.delivered_before;
            entry.first_unstreamed = claim.first_unstreamed;
        }
    }

    pub(crate) fn forget(&self, id: &str) {
        self.lock().terminals.remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn output(from: u64, to: u64) -> Value {
        json!({"threadId":"t", "terminalInstanceId":"g", "fromCursor":from, "outputLength":to})
    }

    #[test]
    fn one_attaching_client_claims_an_unanswered_range() {
        let deliveries = TerminalDeliveries::default();
        deliveries.observe(&output(0, 5));
        let first = deliveries.claim_replies("t", "g", 0, 5);
        assert_eq!(first.as_ref().map(|claim| claim.from), Some(0));
        assert!(deliveries.claim_replies("t", "g", 0, 5).is_none());
        // A baseline that could not be sent leaves the questions to the next one.
        first
            .into_iter()
            .for_each(|claim| deliveries.release(claim));
        assert!(deliveries.claim_replies("t", "g", 0, 5).is_some());
    }

    #[test]
    fn only_fresh_output_that_nobody_parsed_is_answered() {
        let deliveries = TerminalDeliveries::default();
        let start = Instant::now();
        assert_eq!(deliveries.replies_from("t", "g", 0, 5), None);
        deliveries.observe_at(&output(0, 5), start);
        assert_eq!(deliveries.replies_from_at("t", "g", 0, 5, start), Some(0));
        assert_eq!(deliveries.replies_from_at("t", "old", 0, 5, start), None);
        assert_eq!(
            deliveries.replies_from_at("t", "g", 0, 5, start + REPLY_WINDOW * 2),
            None
        );
        deliveries.streamed(&output(0, 5));
        assert_eq!(deliveries.replies_from_at("t", "g", 0, 5, start), None);
        // Output that the snapshot holds but whose event is still on its way.
        assert_eq!(deliveries.replies_from_at("t", "g", 0, 8, start), Some(5));
        deliveries.delivered("t", "g", 8);
        deliveries.observe_at(&output(5, 8), start);
        assert_eq!(deliveries.replies_from_at("t", "g", 0, 8, start), None);
        // A gap: the lost part may have been shown.
        deliveries.observe_at(&output(20, 25), start);
        assert_eq!(deliveries.replies_from_at("t", "g", 0, 25, start), None);
    }

    #[test]
    fn tracked_terminals_are_bounded() {
        let deliveries = TerminalDeliveries::default();
        for index in 0..=MAX_TERMINALS {
            let mut event = output(0, 5);
            event["threadId"] = json!(format!("t{index}"));
            deliveries.observe(&event);
        }
        assert_eq!(deliveries.lock().terminals.len(), MAX_TERMINALS);
        assert_eq!(deliveries.replies_from("t0", "g", 0, 5), None);
        assert_eq!(deliveries.replies_from("t1", "g", 0, 5), Some(0));
    }
}
