use super::ProviderEventSink;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const MAX_TEXT_BYTES: usize = 64 * 1024;
const MAX_SEGMENTS: usize = 64;
const MAX_ITEM_ID_BYTES: usize = 256;
const PREVIEW_INTERVAL: Duration = Duration::from_millis(50);

fn bounded_text(text: &str, limit: usize) -> &str {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[derive(Default)]
struct Progress {
    text: String,
    emitted_bytes: usize,
    emitted_at: Option<Instant>,
}

impl Progress {
    fn new(text: &str) -> Self {
        Self {
            text: bounded_text(text, MAX_TEXT_BYTES).to_owned(),
            ..Self::default()
        }
    }

    fn append(&mut self, delta: &str) -> bool {
        let delta = bounded_text(delta, MAX_TEXT_BYTES - self.text.len());
        self.text.push_str(delta);
        !delta.is_empty()
    }

    fn preview_due(&mut self) -> bool {
        let new_bytes = self.text.len().saturating_sub(self.emitted_bytes);
        let now = Instant::now();
        if self
            .emitted_at
            .is_none_or(|at| now.duration_since(at) >= PREVIEW_INTERVAL)
            || new_bytes >= (self.emitted_bytes / 2).max(256)
        {
            self.emitted_bytes = self.text.len();
            self.emitted_at = Some(now);
            true
        } else {
            false
        }
    }
}

struct Segment {
    id: String,
    role: String,
    text: Progress,
}

pub(super) struct CodexVoiceTranscript {
    thread_id: String,
    connection_id: String,
    flat_user: Progress,
    flat_assistant: Progress,
    segments: Vec<Segment>,
    timeline_seen: bool,
    sequence: u64,
}

impl CodexVoiceTranscript {
    pub(super) fn new(local_thread_id: &str, connection_id: &str) -> Self {
        Self {
            thread_id: local_thread_id.to_owned(),
            connection_id: connection_id.to_owned(),
            flat_user: Progress::default(),
            flat_assistant: Progress::default(),
            segments: Vec::new(),
            timeline_seen: false,
            sequence: 0,
        }
    }

    fn payload(text: &str) -> Value {
        json!({
            "content": [{"kind": "text", "text": text}],
            "displayAuthoritative": true,
            "turnIndependent": true
        })
    }

    fn started(&self, item_id: &str, role: &str, text: &str) -> Value {
        json!({
            "type": "item.started", "threadId": self.thread_id, "itemId": item_id,
            "itemType": if role == "user" { "user_message" } else { "assistant_message" },
            "payload": Self::payload(text)
        })
    }

    fn transcript(&self, role: &str, text: &str, final_: bool, sink: &dyn ProviderEventSink) {
        sink.on_voice_event(json!({
            "connectionId": self.connection_id, "type": "transcript",
            "role": role, "text": text, "final": final_
        }));
    }

    pub(super) fn handle(&mut self, method: &str, params: &Value, sink: &dyn ProviderEventSink) {
        if params["realtimeSessionId"]
            .as_str()
            .is_some_and(|id| id != self.connection_id)
        {
            return;
        }
        if method.starts_with("thread/realtime/item/") {
            if let Some(item) = params.get("item").filter(|item| item.is_object()) {
                if item["realtimeSessionId"]
                    .as_str()
                    .is_some_and(|id| id != self.connection_id)
                    || item["type"] != "transcriptSegment"
                {
                    return;
                }
                let (Some(id), Some(role @ ("user" | "assistant"))) =
                    (item["id"].as_str(), item["role"].as_str())
                else {
                    return;
                };
                if id.len() > MAX_ITEM_ID_BYTES {
                    return;
                }
                self.timeline_seen = true;
                let position = self.segments.iter().position(|segment| segment.id == id);
                let text = item["text"]
                    .as_str()
                    .filter(|text| !text.is_empty())
                    .map(|text| bounded_text(text, MAX_TEXT_BYTES).to_owned())
                    .or_else(|| position.map(|index| self.segments[index].text.text.clone()))
                    .unwrap_or_default();
                let item_id = format!("voice-{id}");
                if method.ends_with("/started") {
                    if position.is_none() && self.segments.len() >= MAX_SEGMENTS {
                        return;
                    }
                    let segment = Segment {
                        id: id.to_owned(),
                        role: role.to_owned(),
                        text: Progress::new(&text),
                    };
                    if let Some(index) = position {
                        self.segments[index] = segment;
                    } else {
                        self.segments.push(segment);
                    }
                    sink.on_runtime_event(self.started(&item_id, role, &text));
                    self.transcript(role, &text, false, sink);
                } else if method.ends_with("/completed") {
                    if let Some(index) = position {
                        self.segments.remove(index);
                    } else {
                        sink.on_runtime_event(self.started(&item_id, role, &text));
                    }
                    sink.on_runtime_event(json!({
                        "type": "item.completed", "threadId": self.thread_id,
                        "itemId": item_id, "payload": Self::payload(&text)
                    }));
                    self.transcript(role, &text, true, sink);
                }
            } else if let (Some(id), Some(delta)) =
                (params["itemId"].as_str(), params["delta"].as_str())
                && let Some(segment) = self.segments.iter_mut().find(|segment| segment.id == id)
            {
                if !segment.text.append(delta) || !segment.text.preview_due() {
                    return;
                }
                let text = segment.text.text.clone();
                let role = segment.role.clone();
                self.transcript(&role, &text, false, sink);
                sink.on_runtime_event(json!({
                    "type": "item.updated", "threadId": self.thread_id,
                    "itemId": format!("voice-{id}"), "payload": Self::payload(&text)
                }));
            }
            return;
        }
        if !method.starts_with("thread/realtime/transcript/") {
            return;
        }
        let Some(role @ ("user" | "assistant")) = params["role"].as_str() else {
            return;
        };
        let final_ = method.ends_with("/done");
        let buffer = if role == "user" {
            &mut self.flat_user
        } else {
            &mut self.flat_assistant
        };
        let text = if final_ {
            let text = params["text"]
                .as_str()
                .map(|text| bounded_text(text, MAX_TEXT_BYTES))
                .unwrap_or(&buffer.text)
                .to_owned();
            *buffer = Progress::default();
            text
        } else {
            if !buffer.append(params["delta"].as_str().unwrap_or_default()) || !buffer.preview_due()
            {
                return;
            }
            buffer.text.clone()
        };
        self.transcript(role, &text, final_, sink);
        if final_ && !self.timeline_seen && !text.trim().is_empty() {
            self.sequence += 1;
            let item_id = format!("voice-{}-{}", self.connection_id, self.sequence);
            sink.on_runtime_event(self.started(&item_id, role, &text));
            sink.on_runtime_event(json!({
                "type": "item.completed", "threadId": self.thread_id, "itemId": item_id
            }));
        }
    }

    pub(super) fn finish(&mut self, sink: &dyn ProviderEventSink) {
        for segment in self.segments.drain(..) {
            sink.on_runtime_event(json!({
                "type": "item.completed", "threadId": self.thread_id,
                "itemId": format!("voice-{}", segment.id), "payload": Self::payload(&segment.text.text)
            }));
        }
        self.flat_user = Progress::default();
        self.flat_assistant = Progress::default();
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Sink {
        runtime: Mutex<Vec<Value>>,
        voice: Mutex<Vec<Value>>,
    }

    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            self.runtime.lock().unwrap().push(event);
        }

        fn on_voice_event(&self, event: Value) {
            self.voice.lock().unwrap().push(event);
        }
    }

    fn item(id: &str, connection: &str, role: &str, text: &str) -> Value {
        json!({"item": {"id": id, "realtimeSessionId": connection,
            "type": "transcriptSegment", "role": role, "text": text}})
    }

    #[test]
    fn canonical_segments_preserve_deltas_and_settle_once() {
        let sink = Sink::default();
        let mut transcript = CodexVoiceTranscript::new("local", "current");
        let item = item("segment", "current", "assistant", "");
        transcript.handle("thread/realtime/item/started", &item, &sink);
        transcript.handle(
            "thread/realtime/item/transcript/delta",
            &json!({"itemId":"segment","delta":"Hello"}),
            &sink,
        );
        transcript.handle(
            "thread/realtime/transcript/done",
            &json!({"role":"assistant","text":"Hello"}),
            &sink,
        );
        transcript.handle("thread/realtime/item/completed", &item, &sink);
        transcript.finish(&sink);
        let runtime = sink.runtime.lock().unwrap();
        assert_eq!(runtime.len(), 3);
        assert_eq!(runtime[0]["type"], "item.started");
        assert_eq!(runtime[1]["type"], "item.updated");
        assert_eq!(runtime[2]["type"], "item.completed");
        assert_eq!(
            runtime[2]["payload"],
            CodexVoiceTranscript::payload("Hello")
        );
        assert_eq!(sink.voice.lock().unwrap()[1]["text"], "Hello");
    }

    #[test]
    fn finish_settles_partial_segments_and_ignores_stale_connections() {
        let sink = Sink::default();
        let mut transcript = CodexVoiceTranscript::new("local", "current");
        transcript.handle(
            "thread/realtime/item/started",
            &item("stale", "old", "user", "Old"),
            &sink,
        );
        transcript.handle(
            "thread/realtime/item/transcript/delta",
            &json!({"itemId":"stale","delta":" text"}),
            &sink,
        );
        assert!(sink.runtime.lock().unwrap().is_empty());
        transcript.handle(
            "thread/realtime/item/started",
            &item("partial", "current", "assistant", "Hello"),
            &sink,
        );
        transcript.handle(
            "thread/realtime/item/transcript/delta",
            &json!({"itemId":"partial","delta":" there"}),
            &sink,
        );
        transcript.finish(&sink);
        transcript.finish(&sink);
        let runtime = sink.runtime.lock().unwrap();
        assert_eq!(runtime.len(), 3);
        assert_eq!(runtime[2]["itemId"], "voice-partial");
        assert_eq!(
            runtime[2]["payload"],
            CodexVoiceTranscript::payload("Hello there")
        );
    }

    #[test]
    fn legacy_flat_transcripts_persist_only_completed_text() {
        let sink = Sink::default();
        let mut transcript = CodexVoiceTranscript::new("local", "connection");
        transcript.handle(
            "thread/realtime/item/started",
            &json!({"item":{"type":"realtimeSessionStarted"}}),
            &sink,
        );
        transcript.handle(
            "thread/realtime/transcript/delta",
            &json!({"role":"user","delta":"Hello"}),
            &sink,
        );
        assert!(sink.runtime.lock().unwrap().is_empty());
        transcript.handle(
            "thread/realtime/transcript/done",
            &json!({"role":"user","text":"Hello there."}),
            &sink,
        );
        let runtime = sink.runtime.lock().unwrap();
        assert_eq!(runtime.len(), 2);
        assert_eq!(runtime[0]["itemId"], "voice-connection-1");
        assert_eq!(runtime[0]["itemType"], "user_message");
        assert_eq!(
            runtime[0]["payload"],
            CodexVoiceTranscript::payload("Hello there.")
        );
        assert_eq!(runtime[1]["type"], "item.completed");
    }

    #[test]
    fn completed_without_start_creates_canonical_item() {
        let sink = Sink::default();
        let mut transcript = CodexVoiceTranscript::new("local", "connection");
        transcript.handle(
            "thread/realtime/item/completed",
            &item("segment", "connection", "user", "Hi"),
            &sink,
        );
        let runtime = sink.runtime.lock().unwrap();
        assert_eq!(runtime.len(), 2);
        assert_eq!(runtime[0]["itemType"], "user_message");
        assert_eq!(runtime[1]["itemId"], "voice-segment");
        assert_eq!(sink.voice.lock().unwrap()[0]["final"], true);
    }
    #[test]
    fn bounds_text_and_active_segments_and_ignores_stale_deltas() {
        let sink = Sink::default();
        let mut transcript = CodexVoiceTranscript::new("local", "current");
        for index in 0..=MAX_SEGMENTS {
            transcript.handle(
                "thread/realtime/item/started",
                &item(&index.to_string(), "current", "user", ""),
                &sink,
            );
        }
        assert_eq!(transcript.segments.len(), MAX_SEGMENTS);
        transcript.handle(
            "thread/realtime/item/transcript/delta",
            &json!({
                "realtimeSessionId": "old", "itemId": "0", "delta": "stale"
            }),
            &sink,
        );
        assert!(transcript.segments[0].text.text.is_empty());
        let delta = "\u{e9}".repeat(MAX_TEXT_BYTES);
        transcript.handle(
            "thread/realtime/item/transcript/delta",
            &json!({"itemId":"0", "delta":delta}),
            &sink,
        );
        assert_eq!(transcript.segments[0].text.text.len(), MAX_TEXT_BYTES);
        let count = sink.runtime.lock().unwrap().len();
        transcript.handle(
            "thread/realtime/item/transcript/delta",
            &json!({"itemId":"0", "delta":"more"}),
            &sink,
        );
        assert_eq!(sink.runtime.lock().unwrap().len(), count);
        transcript.handle(
            "thread/realtime/transcript/delta",
            &json!({"role":"user", "delta":delta}),
            &sink,
        );
        assert_eq!(transcript.flat_user.text.len(), MAX_TEXT_BYTES);
    }

    #[test]
    fn coalesces_small_deltas_and_keeps_final_text() {
        let sink = Sink::default();
        let mut transcript = CodexVoiceTranscript::new("local", "current");
        transcript.handle(
            "thread/realtime/item/started",
            &item("segment", "current", "assistant", ""),
            &sink,
        );
        for _ in 0..1000 {
            transcript.handle(
                "thread/realtime/item/transcript/delta",
                &json!({"itemId":"segment", "delta":"x"}),
                &sink,
            );
        }
        assert!(sink.runtime.lock().unwrap().len() < 30);
        transcript.finish(&sink);
        let runtime = sink.runtime.lock().unwrap();
        assert_eq!(
            runtime.last().unwrap()["payload"],
            CodexVoiceTranscript::payload(&"x".repeat(1000))
        );
    }
}
