//! Muse 1.4.6 records a child's session in the parent's log but sends no
//! `subagent` item for it. Only those control records are read; the child's
//! transcript still comes from Muse.
//!
//! The same log holds the images of tool results, which Muse leaves out of its
//! items.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use super::codex_items::is_attachment_path;
use super::muse_subagents::{ChildStatus, MAX_CHILDREN};
use super::*;

/// What one read of the log takes at most.
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
/// How far back from the end a tool result is looked for.
const MAX_TAIL_BYTES: u64 = 32 * 1024 * 1024;
const MAX_IMAGES: usize = 4;
/// Raw image bytes that one row's event may carry inline.
const MAX_IMAGE_BYTES: usize = 3 * 1024 * 1024;
/// The log can be written just after the item that the call completed with.
const IMAGE_ATTEMPTS: u32 = 3;
const IMAGE_RETRY: Duration = Duration::from_millis(250);
const MAX_QUEUED_IMAGES: usize = 32;

#[derive(Default)]
pub(super) struct FoundChild {
    pub(super) session: Option<String>,
    pub(super) status: Option<ChildStatus>,
    pub(super) result: Option<String>,
}

#[derive(Default)]
pub(super) struct LogDiscovery {
    path: Option<PathBuf>,
    offset: u64,
    children: BTreeMap<String, FoundChild>,
}

impl LogDiscovery {
    /// `path` as this host opens it.
    pub(super) fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            ..Self::default()
        }
    }

    pub(super) fn children(&self) -> impl Iterator<Item = (&String, &FoundChild)> {
        self.children.iter()
    }

    /// Takes what was appended since the last read. A log that cannot be read
    /// is tried again next time.
    pub(super) fn read(&mut self) {
        let Some(path) = &self.path else { return };
        let Ok(mut file) = File::open(path) else {
            return;
        };
        let Ok(length) = file.metadata().map(|metadata| metadata.len()) else {
            return;
        };
        if length < self.offset {
            self.offset = 0;
        }
        while self.offset < length {
            if file.seek(SeekFrom::Start(self.offset)).is_err() {
                return;
            }
            let mut chunk = Vec::new();
            if (&mut file)
                .take(MAX_READ_BYTES)
                .read_to_end(&mut chunk)
                .is_err()
            {
                return;
            }
            // A partial last line waits for the rest of it.
            let end = match chunk.iter().rposition(|byte| *byte == b'\n') {
                Some(newline) => newline + 1,
                // One line longer than a whole read carries no control record.
                None if chunk.len() as u64 == MAX_READ_BYTES => chunk.len(),
                None => return,
            };
            self.ingest(&String::from_utf8_lossy(&chunk[..end]));
            self.offset += end as u64;
        }
    }

    fn ingest(&mut self, text: &str) {
        for line in text.lines() {
            if !line.contains("\"subagent.control.") {
                continue;
            }
            let Ok(frame) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let record = &frame["payload"]["record"];
            let Some(id) = record["subagent_id"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            if !self.children.contains_key(id) && self.children.len() >= MAX_CHILDREN {
                continue;
            }
            let child = self.children.entry(id.to_owned()).or_default();
            match frame["payload_type"].as_str() {
                Some("subagent.control.child_session_bound") => {
                    let session = record["child_session_id"].as_str();
                    if let Some(session) = session.filter(|session| !session.is_empty())
                        && child.session.as_deref() != Some(session)
                    {
                        child.session = Some(session.to_owned());
                        child.status = Some(ChildStatus::InProgress);
                        child.result = None;
                    }
                }
                Some("subagent.control.status_updated")
                    if record["control_status"] == "running" =>
                {
                    child.status = Some(ChildStatus::InProgress);
                    child.result = None;
                }
                Some("subagent.control.result_ready") => {
                    child.status = Some(ChildStatus::of_error(record["error_kind"].as_str()));
                    if let Some(summary) =
                        record["summary"].as_str().filter(|text| !text.is_empty())
                    {
                        child.result = Some(summary.to_owned());
                    }
                }
                _ => {}
            }
        }
    }
}

struct ImageRequest {
    row: String,
    call_id: String,
    turn_id: String,
}

/// Adds the images of finished tool calls to their rows, off the session's
/// worker.
pub(super) struct ToolImages {
    requests: mpsc::SyncSender<ImageRequest>,
    closed: Arc<AtomicBool>,
}

impl ToolImages {
    /// `path` as this host opens it. Without the session log there are none.
    pub(super) fn start(
        path: Option<PathBuf>,
        session_id: &str,
        thread_id: &str,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Option<Self> {
        let path = path.filter(|path| path.to_string_lossy().ends_with("session.jsonl"))?;
        let (requests, queue) = mpsc::sync_channel::<ImageRequest>(MAX_QUEUED_IMAGES);
        let closed = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&closed);
        let session_id = session_id.to_owned();
        let thread_id = thread_id.to_owned();
        let read = move || {
            for request in queue {
                for attempt in 1..=IMAGE_ATTEMPTS {
                    if stopped.load(Ordering::Acquire) {
                        return;
                    }
                    if let Some(images) = logged_images(&path, &session_id, &request) {
                        if !images.is_empty() && !stopped.load(Ordering::Acquire) {
                            sink.on_runtime_event(json!({
                                "type":"item.updated", "threadId":thread_id,
                                "itemId":request.row, "payload":{"images":images},
                            }));
                        }
                        break;
                    }
                    if attempt < IMAGE_ATTEMPTS {
                        thread::sleep(IMAGE_RETRY);
                    }
                }
            }
        };
        thread::Builder::new()
            .name("muse-tool-images".into())
            .spawn(read)
            .ok()?;
        Some(Self { requests, closed })
    }

    /// Looks for images if the finished call `item` can have produced any.
    pub(super) fn observe(&self, row: &str, name: &str, args: Option<&Value>, item: &Value) {
        let (Some(call_id), Some(turn_id)) = (item["callId"].as_str(), item["turnId"].as_str())
        else {
            return;
        };
        let output = item["visibleOutput"].as_str().unwrap_or_default();
        let has_media = item["modelVisibleContent"].is_array()
            || name.to_ascii_lowercase().contains("image")
            || output.contains("[MCP image content:")
            || output.starts_with("Read image file ");
        if !has_media || reads_attachment(name, args) {
            return;
        }
        // A full queue keeps the text result alone.
        let _ = self.requests.try_send(ImageRequest {
            row: row.to_owned(),
            call_id: call_id.to_owned(),
            turn_id: turn_id.to_owned(),
        });
    }
}

impl Drop for ToolImages {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
    }
}

/// Reading back an image the user attached must not echo it into the chat.
fn reads_attachment(name: &str, args: Option<&Value>) -> bool {
    let name: String = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    let reads = matches!(
        name.as_str(),
        "read" | "readfile" | "view" | "viewfile" | "viewimage" | "readimage" | "openimage"
    );
    let path = args.and_then(|args| {
        ["path", "file_path", "filePath", "image_path", "imagePath"]
            .iter()
            .find_map(|key| args[*key].as_str())
    });
    reads && path.is_some_and(is_attachment_path)
}

/// The images the log holds for one call, or `None` while it has no record.
fn logged_images(path: &Path, session_id: &str, request: &ImageRequest) -> Option<Vec<String>> {
    let mut file = File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(MAX_TAIL_BYTES)))
        .ok()?;
    let mut tail = Vec::new();
    file.take(MAX_TAIL_BYTES).read_to_end(&mut tail).ok()?;
    tail.split(|byte| *byte == b'\n').rev().find_map(|line| {
        let line = std::str::from_utf8(line).ok()?;
        if !line.contains("\"tool_result_model_visible_content\"") {
            return None;
        }
        let frame = serde_json::from_str::<Value>(line).ok()?;
        let payload = &frame["payload"];
        let event = &payload["event"];
        let ours = frame["schema_version"] == 1
            && frame["payload_schema_version"] == 1
            && frame["payload_type"] == "runtime.session"
            && frame["stream"]["kind"] == "session"
            && frame["stream"]["id"] == session_id
            && payload["kind"] == "run"
            && payload["run_id"] == request.turn_id.as_str()
            && event["kind"] == "tool_result_model_visible_content"
            && event["call_id"] == request.call_id.as_str();
        ours.then(|| event["content"].as_array().map(|parts| images(parts)))?
    })
}

/// Raster parts as data URLs: an SVG is a document that can run script.
fn images(parts: &[Value]) -> Vec<String> {
    let mut room = MAX_IMAGE_BYTES;
    parts
        .iter()
        .filter(|part| part["kind"] == "image")
        .filter_map(|part| {
            let mime = part["media_type"].as_str().filter(|mime| {
                matches!(
                    *mime,
                    "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                )
            })?;
            let data = part["base64_data"].as_str().filter(|d| !d.is_empty())?;
            room = room.checked_sub(data.len() / 4 * 3)?;
            Some(format!("data:{mime};base64,{data}"))
        })
        .take(MAX_IMAGES)
        .collect()
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn record(kind: &str, fields: Value) -> String {
        format!(
            "{}\n",
            json!({"payload_type":format!("subagent.control.{kind}"), "payload":{"record":fields}})
        )
    }

    #[test]
    fn keeps_a_partial_line_and_follows_a_child_to_its_next_attempt() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("session.jsonl");
        let bound = record(
            "child_session_bound",
            json!({"subagent_id":"a1","child_session_id":"c1"}),
        );
        let ready = record(
            "result_ready",
            json!({"subagent_id":"a1","summary":"Failed","error_kind":"failed"}),
        );
        let ignored = record("unknown", json!({"subagent_id":"other"}));
        let whole = format!("{ignored}{{broken}}\n{bound}");
        std::fs::write(&path, &whole[..whole.len() - 5]).expect("log");
        let mut log = LogDiscovery::new(Some(path.clone()));
        log.read();
        assert!(!log.children.contains_key("a1"));

        std::fs::write(&path, &whole).expect("log");
        log.read();
        let child = &log.children["a1"];
        assert_eq!(child.session.as_deref(), Some("c1"));
        assert_eq!(child.status, Some(ChildStatus::InProgress));

        std::fs::write(&path, format!("{whole}{ready}")).expect("log");
        log.read();
        assert_eq!(log.children["a1"].status, Some(ChildStatus::Failed));
        assert_eq!(log.children["a1"].result.as_deref(), Some("Failed"));

        let again = record(
            "child_session_bound",
            json!({"subagent_id":"a1","child_session_id":"c2"}),
        );
        std::fs::write(&path, format!("{whole}{ready}{again}")).expect("log");
        log.read();
        assert_eq!(log.children["a1"].session.as_deref(), Some("c2"));
        assert_eq!(log.children["a1"].result, None);
    }
}
