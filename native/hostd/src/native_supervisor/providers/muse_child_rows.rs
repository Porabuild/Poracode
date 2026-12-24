//! The rows of one Muse child's transcript, under the launch that ran it.

use poracode_supervisor::muse_client::parse_item;

use super::muse_items::MuseItems;
use super::*;

/// What one launch row has shown of its child.
pub(super) struct ChildView {
    mapper: CanonicalTurnMapper,
    items: MuseItems,
    /// Each child item as last shown.
    shown: HashMap<String, Value>,
    /// Message rows that are still open.
    open_messages: BTreeSet<String>,
    started_messages: HashSet<String>,
}

/// Puts a child's new rows under the launch row.
struct ChildSink<'a> {
    inner: &'a dyn ProviderEventSink,
    parent: &'a str,
}

impl ProviderEventSink for ChildSink<'_> {
    fn on_runtime_event(&self, mut event: Value) {
        if event["type"] == "item.started" && event.get("parentItemId").is_none() {
            event["parentItemId"] = json!(self.parent);
        }
        self.inner.on_runtime_event(event);
    }
}

impl ChildView {
    pub(super) fn new(thread_id: &str) -> Self {
        Self {
            mapper: CanonicalTurnMapper::new(thread_id),
            items: MuseItems::default(),
            shown: HashMap::new(),
            open_messages: BTreeSet::new(),
            started_messages: HashSet::new(),
        }
    }

    /// Shows `item` as it is now. Ids stay the same over reads and restarts.
    pub(super) fn show(
        &mut self,
        sink: &dyn ProviderEventSink,
        parent: &str,
        session: &str,
        id: &str,
        item: &Value,
    ) {
        if self.shown.get(id) == Some(item) {
            return;
        }
        self.shown.insert(id.to_owned(), item.clone());
        let sink = ChildSink {
            inner: sink,
            parent,
        };
        let row = format!("{parent}/{session}/{id}");
        let running = item["status"] == "inProgress";
        let mut scoped = item.clone();
        scoped["itemId"] = json!(row);
        let phase = if running {
            MuseItemPhase::Updated
        } else {
            MuseItemPhase::Completed
        };
        let Ok((parsed, tool_call)) = parse_item(&scoped, phase) else {
            return;
        };
        let text = parsed.text.as_deref().unwrap_or_default();
        match parsed.kind.as_str() {
            "agentMessage" | "assistantMessage" | "message" => {
                self.message(
                    &sink,
                    row,
                    "assistant_message",
                    "assistant_text",
                    text,
                    running,
                );
            }
            "reasoning" => {
                self.message(&sink, row, "reasoning", "reasoning_text", text, running);
            }
            "userMessage" => {
                if !text.is_empty() && self.started_messages.insert(row.clone()) {
                    sink.on_runtime_event(json!({
                        "type":"item.started", "threadId":self.mapper.thread_id, "itemId":row,
                        "itemType":"user_message",
                        "payload":{"content":[{"type":"text","text":text}]},
                    }));
                    sink.on_runtime_event(json!({
                        "type":"item.completed", "threadId":self.mapper.thread_id, "itemId":row,
                    }));
                }
            }
            // A nested child's lifecycle belongs to its own launch row.
            "subagent" | "reminder" | "reminderChild" => {}
            _ => match tool_call {
                Some(call) => self.items.tool_call(&call, &mut self.mapper, &sink, None),
                None => self.items.item(&parsed, &mut self.mapper, &sink, None),
            },
        }
    }

    fn message(
        &mut self,
        sink: &ChildSink<'_>,
        row: String,
        item_type: &str,
        stream: &str,
        text: &str,
        running: bool,
    ) {
        if text.is_empty() {
            return;
        }
        let thread = &self.mapper.thread_id;
        if self.started_messages.insert(row.clone()) {
            sink.on_runtime_event(json!({
                "type":"item.started", "threadId":thread, "itemId":row, "itemType":item_type,
                "payload": if item_type == "reasoning" { json!({}) } else { json!({"content":[]}) },
            }));
            self.open_messages.insert(row.clone());
        }
        sink.on_runtime_event(json!({
            "type":"content.delta", "threadId":thread, "itemId":row, "stream":stream,
            "delta":text, "replace":true,
        }));
        if !running && self.open_messages.remove(&row) {
            sink.on_runtime_event(json!({
                "type":"item.completed", "threadId":thread, "itemId":row,
            }));
        }
    }

    /// Settles what is still open, for a child that will not be read again.
    pub(super) fn close(&mut self, sink: &dyn ProviderEventSink, parent: &str) {
        let sink = ChildSink {
            inner: sink,
            parent,
        };
        for row in std::mem::take(&mut self.open_messages) {
            sink.on_runtime_event(json!({
                "type":"item.completed", "threadId":self.mapper.thread_id, "itemId":row,
            }));
        }
        self.items.release_background(&mut self.mapper);
        self.mapper.close_open_items(&sink, true);
        self.shown.clear();
        self.started_messages.clear();
    }
}
