//! Which clients receive a subagent's events.

use super::*;

#[derive(Default)]
pub(super) struct SubagentSubscriptionState {
    /// Legacy parent-level subscriptions: `(thread_id, parent_item_id)`
    pub(super) subscribed: HashSet<(String, String)>,
    /// Scoped viewer leases: `(thread_id, parent_item_id) -> viewer_id -> expires_at_ms`
    pub(super) viewers: HashMap<(String, String), HashMap<String, u64>>,
    /// Buffered child events: `(thread_id, parent_item_id) -> events`
    pub(super) buffers: HashMap<(String, String), SubagentEventBuffer>,
    pub(super) buffer_order: VecDeque<(String, String)>,
    pub(super) buffer_bytes: usize,
    pub(super) buffer_events: usize,
    /// `(thread_id, child_item_id) -> parent_item_id`
    pub(super) child_to_parent: HashMap<(String, String), String>,
    pub(super) child_order: VecDeque<(String, String)>,
}

#[derive(Default)]
pub(super) struct SubagentEventBuffer {
    pub(super) events: Vec<Value>,
    pub(super) bytes: usize,
}

impl SubagentSubscriptionState {
    pub(super) fn remove_buffer(&mut self, key: &(String, String)) -> Vec<Value> {
        let Some(buffer) = self.buffers.remove(key) else {
            return Vec::new();
        };
        self.buffer_bytes -= buffer.bytes;
        self.buffer_events -= buffer.events.len();
        if self.buffer_order.front() == Some(key) {
            self.buffer_order.pop_front();
        } else {
            self.buffer_order.retain(|entry| entry != key);
        }
        buffer.events
    }

    pub(super) fn drain_buffers(&mut self, thread_id: Option<&str>) -> Vec<(String, Vec<Value>)> {
        let keys: Vec<_> = self
            .buffer_order
            .iter()
            .filter(|(thread, _)| thread_id.is_none_or(|id| thread == id))
            .cloned()
            .collect();
        keys.into_iter()
            .map(|key| (key.0.clone(), self.remove_buffer(&key)))
            .collect()
    }

    pub(super) fn buffer_event(
        &mut self,
        thread_id: &str,
        parent_id: String,
        event: &mut Value,
        released: &mut Vec<(String, Vec<Value>)>,
    ) {
        let key = (thread_id.to_owned(), parent_id);
        let bytes = crate::events::serialized_json_len(event);
        if self.buffers.get(&key).is_some_and(|buffer| {
            buffer.events.len() >= MAX_BUFFERED_SUBAGENT_EVENTS_PER_PARENT
                || bytes > MAX_BUFFERED_SUBAGENT_BYTES_PER_PARENT.saturating_sub(buffer.bytes)
        }) {
            released.push((thread_id.to_owned(), self.remove_buffer(&key)));
        }
        if bytes > MAX_BUFFERED_SUBAGENT_BYTES_PER_PARENT {
            released.push((thread_id.to_owned(), vec![event.take()]));
            return;
        }
        while self.buffer_events >= MAX_BUFFERED_SUBAGENT_EVENTS_GLOBAL
            || bytes > MAX_BUFFERED_SUBAGENT_BYTES_GLOBAL.saturating_sub(self.buffer_bytes)
        {
            let Some(oldest) = self.buffer_order.front().cloned() else {
                break;
            };
            let events = self.remove_buffer(&oldest);
            released.push((oldest.0, events));
        }
        if !self.buffers.contains_key(&key) {
            self.buffer_order.push_back(key.clone());
        }
        let buffer = self.buffers.entry(key).or_default();
        buffer.bytes += bytes;
        buffer.events.push(event.take());
        self.buffer_bytes += bytes;
        self.buffer_events += 1;
    }

    pub(super) fn sweep_expired(&mut self, now: u64) {
        self.viewers.retain(|_, leases| {
            leases.retain(|_, expires| *expires > now);
            !leases.is_empty()
        });
    }

    pub(super) fn live_viewer_count(&self) -> usize {
        self.viewers.values().map(HashMap::len).sum()
    }

    pub(super) fn is_subscribed(
        &mut self,
        thread_id: &str,
        parent_item_id: &str,
        now: u64,
    ) -> bool {
        let key = (thread_id.to_owned(), parent_item_id.to_owned());
        if self.subscribed.contains(&key) {
            return true;
        }
        if let Some(leases) = self.viewers.get_mut(&key) {
            leases.retain(|_, expires| *expires > now);
            if leases.is_empty() {
                self.viewers.remove(&key);
                return false;
            }
            return true;
        }
        false
    }

    pub(super) fn subscribe(
        &mut self,
        thread_id: &str,
        parent_item_id: &str,
        viewer_id: Option<&str>,
        now: u64,
    ) -> Result<(Vec<Value>, Option<u64>), String> {
        let key = (thread_id.to_owned(), parent_item_id.to_owned());
        let lease_ms = if let Some(vid) = viewer_id {
            self.sweep_expired(now);
            let already_present = self
                .viewers
                .get(&key)
                .is_some_and(|leases| leases.contains_key(vid));
            if !already_present && self.live_viewer_count() >= MAX_LIVE_SUBAGENT_VIEWERS {
                return Err("Too many active subagent viewers.".to_owned());
            }
            let expires_at = now.saturating_add(SUBAGENT_VIEWER_LEASE_MS);
            self.viewers
                .entry(key.clone())
                .or_default()
                .insert(vid.to_owned(), expires_at);
            Some(SUBAGENT_VIEWER_LEASE_MS)
        } else {
            self.subscribed.insert(key.clone());
            None
        };
        let buffered = self.remove_buffer(&key);
        Ok((buffered, lease_ms))
    }

    pub(super) fn unsubscribe(
        &mut self,
        thread_id: &str,
        parent_item_id: &str,
        viewer_id: Option<&str>,
    ) {
        let key = (thread_id.to_owned(), parent_item_id.to_owned());
        if let Some(vid) = viewer_id {
            if let Some(leases) = self.viewers.get_mut(&key) {
                leases.remove(vid);
                if leases.is_empty() {
                    self.viewers.remove(&key);
                }
            }
        } else {
            self.subscribed.remove(&key);
        }
    }

    pub(super) fn route_event(
        &mut self,
        thread_id: &str,
        event: &mut Value,
        now: u64,
    ) -> SubagentRouteDecision {
        let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
        let mut released = Vec::new();
        if event_type == "item.started"
            && let Some(item_id) = event.get("itemId").and_then(Value::as_str)
            && let Some(parent_id) = event.get("parentItemId").and_then(Value::as_str)
        {
            let key = (thread_id.to_owned(), item_id.to_owned());
            if self.child_to_parent.get(&key).map(String::as_str) != Some(parent_id) {
                let displaced = if let Some(previous) = self.child_to_parent.remove(&key) {
                    self.child_order.retain(|entry| entry != &key);
                    Some((thread_id.to_owned(), previous))
                } else if self.child_to_parent.len() >= MAX_CHILD_TO_PARENT_ENTRIES {
                    self.child_order.pop_front().and_then(|oldest| {
                        self.child_to_parent
                            .remove(&oldest)
                            .map(|parent| (oldest.0, parent))
                    })
                } else {
                    None
                };
                // A later delta can arrive without a parent ID. Release its
                // buffered start before the mapping stops routing those deltas.
                if let Some(owner) = displaced {
                    let prefix = self.remove_buffer(&owner);
                    if !prefix.is_empty() {
                        released.push((owner.0, prefix));
                    }
                }
                self.child_order.push_back(key.clone());
                self.child_to_parent.insert(key, parent_id.to_owned());
            }
        }

        let parent_for_child = event
            .get("parentItemId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                event
                    .get("itemId")
                    .and_then(Value::as_str)
                    .and_then(|item_id| {
                        self.child_to_parent
                            .get(&(thread_id.to_owned(), item_id.to_owned()))
                            .cloned()
                    })
            });

        if let Some(parent_id) = parent_for_child {
            if !self.is_subscribed(thread_id, &parent_id, now) {
                self.buffer_event(thread_id, parent_id, event, &mut released);
            } else if released.is_empty() {
                return SubagentRouteDecision::EmitDirect;
            } else {
                released.push((thread_id.to_owned(), vec![event.take()]));
            }
            return SubagentRouteDecision::PublishBatches(released);
        }

        if event_type == "item.completed"
            && let Some(item_id) = event.get("itemId").and_then(Value::as_str)
        {
            let key = (thread_id.to_owned(), item_id.to_owned());
            let buffered = self.remove_buffer(&key);
            self.subscribed.remove(&key);
            self.viewers.remove(&key);
            self.child_to_parent
                .retain(|(t, _), p| !(t == thread_id && p == item_id));
            self.child_order
                .retain(|key| self.child_to_parent.contains_key(key));
            if !buffered.is_empty() {
                return SubagentRouteDecision::FlushPrefixThenEmit(buffered);
            }
        }
        SubagentRouteDecision::EmitDirect
    }

    pub(super) fn clear_thread(&mut self, thread_id: &str) {
        self.subscribed.retain(|(t, _)| t != thread_id);
        self.viewers.retain(|(t, _), _| t != thread_id);
        self.drain_buffers(Some(thread_id));
        self.child_to_parent.retain(|(t, _), _| t != thread_id);
        self.child_order.retain(|(t, _)| t != thread_id);
    }
}

pub(super) enum SubagentRouteDecision {
    PublishBatches(Vec<(String, Vec<Value>)>),
    EmitDirect,
    FlushPrefixThenEmit(Vec<Value>),
}

impl ThreadSessionService {
    pub(super) fn subagent_subscribe(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let parent_item_id = req_str(payload, "parentItemId")?;
        let viewer_id = payload
            .get("viewerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        let _routing = lock_unpoisoned(&self.inner.runtime_routing);
        let (buffered, lease_ms) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard
                .subagents
                .subscribe(thread_id, parent_item_id, viewer_id, now_ms())?
        };
        if !buffered.is_empty() {
            self.inner.emit_runtime_events_batch(thread_id, buffered);
        }
        let mut out = Map::new();
        out.insert("history".to_owned(), json!([]));
        if let Some(lease) = lease_ms {
            out.insert("leaseMs".to_owned(), json!(lease));
        }
        Ok(Value::Object(out))
    }

    pub(super) fn subagent_unsubscribe(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let parent_item_id = req_str(payload, "parentItemId")?;
        let viewer_id = payload
            .get("viewerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        let mut guard = lock_unpoisoned(&self.inner.state);
        guard
            .subagents
            .unsubscribe(thread_id, parent_item_id, viewer_id);
        Ok(())
    }
}
