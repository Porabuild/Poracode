//! Codex output with its own shape: images, context compaction, advisories and
//! the questions a message can end on.

use super::*;
use std::borrow::Cow;

/// A picture up to this size goes to the transcript as it is; about 4 MiB once
/// encoded.
const MAX_INLINE_IMAGE_BYTES: usize = 3 * 1024 * 1024;
/// Formats that are not forwarded past a small size.
const MAX_INLINE_OTHER_BYTES: usize = 512 * 1024;
/// A larger PNG or JPEG is scaled down, up to this size on disk.
const MAX_PREVIEW_SOURCE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Default)]
pub(super) struct CodexItemState {
    /// Set when the agent's paths are inside a distribution.
    pub(super) wsl_distro: Option<String>,
    /// Open compaction rows by item id. They are tracked apart from the turn's
    /// items because an automatic compaction can outlive the turn around it.
    compactions: HashMap<String, String>,
    /// Advisories already shown; Codex repeats some on every turn.
    advisories: HashSet<String>,
    /// A message asked questions the user has not replied to.
    pub(super) reply_pending: bool,
    /// Failures of the running turn already shown: Codex reports one both as an
    /// `error` notification and on the failed turn.
    pub(super) errors_shown: HashSet<String>,
    /// The latest turn and the commands it ran.
    commands: (String, HashSet<String>),
    /// Commands whose rows outlived a turn.
    background: HashSet<String>,
    /// Commands a failed turn closed, by item id, with the row that their own
    /// completion still updates.
    stopped: HashMap<String, String>,
    /// The last summary part streamed by each open reasoning item.
    summary_parts: HashMap<String, u64>,
    /// The explanation owed for a system error in the running turn, unless the
    /// turn gives its own.
    system_error: Option<String>,
}

impl CodexItemState {
    pub(super) fn track_command(&mut self, turn_id: &str, item_id: &str) {
        if self.commands.0 != turn_id {
            self.commands = (turn_id.to_owned(), HashSet::new());
        }
        self.commands.1.insert(item_id.to_owned());
    }

    pub(super) fn take_commands(&mut self, turn_id: &str) -> HashSet<String> {
        if self.commands.0 != turn_id {
            return HashSet::new();
        }
        std::mem::take(&mut self.commands.1)
    }

    /// The row of a command that a failed turn closed.
    pub(super) fn stopped_row(&self, item_id: &str) -> Option<&String> {
        self.stopped.get(item_id)
    }

    /// Forgets a finished item, returning the row of a command closed earlier.
    pub(super) fn finish(&mut self, item_id: &str) -> Option<String> {
        self.background.remove(item_id);
        self.summary_parts.remove(item_id);
        self.stopped.remove(item_id)
    }
}

impl CanonicalTurnMapper {
    /// Settles the typed rows a turn left open. A command can keep running after
    /// its turn, so it keeps its row: it stays open through a clean turn, and
    /// one a failed turn stops shows the failure until its completion arrives.
    pub(super) fn settle_codex_items(&mut self, sink: &dyn ProviderEventSink, failed: bool) {
        let state = &mut self.codex_items;
        let thread_id = &self.thread_id;
        let status = if failed { "error" } else { "success" };
        state.summary_parts.clear();
        self.codex_typed_items.retain(|item_id, (row, kind, _)| {
            if *kind == "command_execution" {
                if !failed || state.background.contains(item_id) {
                    state.background.insert(item_id.clone());
                    return true;
                }
                state.stopped.insert(item_id.clone(), row.clone());
            }
            let mut event = json!({"type":"item.completed", "threadId":thread_id, "itemId":row});
            // A thought has no outcome of its own.
            if *kind != "reasoning" {
                event["payload"] = json!({"status":status});
            }
            sink.on_runtime_event(event);
            false
        });
    }

    /// Closes what is still open when the session ends: nothing reports on a
    /// background command after that.
    pub(super) fn end_codex_session(&mut self, sink: &dyn ProviderEventSink) {
        self.codex_items.background.clear();
        self.close_open_items(sink, true);
        self.codex_items.stopped.clear();
    }
}

/// Reports how a command that a failed turn closed actually ended. Its late
/// output was not shown, so the whole output replaces what was streamed.
pub(super) fn finish_stopped_command(
    thread_id: &str,
    sink: &dyn ProviderEventSink,
    row: &str,
    source: &Value,
) {
    if let Some(output) = codex_command_output(source).filter(|output| !output.is_empty()) {
        sink.on_runtime_event(json!({"type":"content.delta", "threadId":thread_id,
            "itemId":row, "stream":"command_output", "delta":output, "replace":true}));
    }
    sink.on_runtime_event(
        json!({"type":"item.completed", "threadId":thread_id, "itemId":row,
        "payload":codex_item_payload("command_execution", source, true)}),
    );
}

/// The whole output a finished command reports.
pub(super) fn codex_command_output(source: &Value) -> Option<&str> {
    source["aggregatedOutput"]
        .as_str()
        .or_else(|| source["formattedOutput"].as_str())
}

/// The added and removed lines of a file change. An added file reports its
/// content instead of a patch, so each of its lines counts as added.
pub(super) fn codex_diff_summary(changes: &[Value]) -> Option<Value> {
    let (mut added, mut removed, mut counted) = (0_usize, 0_usize, false);
    for change in changes {
        let Some(diff) = change["diff"].as_str().filter(|diff| !diff.is_empty()) else {
            continue;
        };
        counted = true;
        if change["kind"]["type"] == "add" {
            added += diff.split_terminator('\n').count();
            continue;
        }
        for line in diff.lines() {
            if line.starts_with("+++") || line.starts_with("---") {
                continue;
            }
            added += usize::from(line.starts_with('+'));
            removed += usize::from(line.starts_with('-'));
        }
    }
    counted.then(|| json!({"added":added, "removed":removed}))
}

/// The questions on an agent message as the shared reply form, with the text to
/// show when the message has none of its own.
pub(super) fn codex_reply_form(item: &Value) -> Option<(Value, String)> {
    let mut questions = Vec::new();
    let mut lines = Vec::new();
    for (index, entry) in item["questions"].as_array()?.iter().enumerate() {
        let Some(title) = entry["title"].as_str().filter(|t| !t.trim().is_empty()) else {
            continue;
        };
        let mut labels: Vec<&str> = Vec::new();
        for option in entry["options"].as_array().into_iter().flatten() {
            if let Some(label) = option.as_str().filter(|l| !l.trim().is_empty())
                && !labels.contains(&label)
            {
                labels.push(label);
            }
        }
        let options: Vec<Value> = labels
            .iter()
            .map(|label| json!({"optionId":label, "label":label}))
            .collect();
        let text: Vec<String> = std::iter::once(title.to_owned())
            .chain(labels.iter().map(|label| format!("- {label}")))
            .collect();
        lines.push(text.join("\n"));
        questions.push(json!({"id":format!("q{index}"), "question":title,
            "options": if options.is_empty() { Value::Null } else { json!(options) }}));
    }
    (!questions.is_empty()).then(|| (json!({"questions":questions}), lines.join("\n\n")))
}

/// A question waits for the user from the moment it is asked, while the turn
/// carries on.
pub(super) fn note_reply_form(mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
    if !std::mem::replace(&mut mapper.codex_items.reply_pending, true) {
        sink.on_status_change(ThreadStatus::Working, ThreadAttention::NeedsReply);
    }
}

/// A message sent into the running turn answers what was asked.
pub(super) fn answer_reply_form(mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
    if std::mem::take(&mut mapper.codex_items.reply_pending) {
        sink.on_status_change(ThreadStatus::Working, ThreadAttention::None);
    }
}

/// Each reasoning item streams into its own row. A new summary part starts a
/// new paragraph.
pub(super) fn codex_reasoning_delta(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    method: &str,
    params: &Value,
) {
    let (Some(id), Some(delta)) = (params["itemId"].as_str(), params["delta"].as_str()) else {
        return;
    };
    if delta.is_empty() {
        return;
    }
    let new_part = method == "item/reasoning/summaryTextDelta"
        && params["summaryIndex"].as_u64().is_some_and(|part| {
            let previous = mapper.codex_items.summary_parts.insert(id.to_owned(), part);
            previous.is_some_and(|previous| previous != part)
        });
    let delta = if new_part {
        Cow::Owned(format!("\n\n{delta}"))
    } else {
        Cow::Borrowed(delta)
    };
    codex_typed_delta(mapper, sink, id, "reasoning", "reasoning_text", &delta);
}

/// What a running MCP tool says it is doing, shown on its row.
pub(super) fn codex_mcp_progress(
    mapper: &CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    params: &Value,
) {
    let row = params["itemId"]
        .as_str()
        .and_then(|id| mapper.codex_typed_items.get(id));
    let message = params["message"].as_str().filter(|text| !text.is_empty());
    if let (Some((row, _, _)), Some(message)) = (row, message) {
        sink.on_runtime_event(json!({"type":"item.updated", "threadId":mapper.thread_id,
            "itemId":row, "payload":{"status":"running", "progress":{"summary":message}}}));
    }
}

/// A system error in a turn marks the thread as failed at once. Its generic
/// explanation waits for the turn's end, so that a specific one replaces it.
pub(super) fn codex_system_error(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    status: &Value,
) {
    if mapper.codex_items.system_error.is_some() {
        return;
    }
    let message = ["message", "error", "reason", "detail"]
        .iter()
        .find_map(|key| status.get(*key).filter(|value| !value.is_null()))
        .or_else(|| status["details"].get("message"))
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty())
        .unwrap_or(
            "Codex reported a system error. The session may be out of usage or otherwise unable to continue.",
        );
    mapper.codex_items.system_error = Some(message.to_owned());
    sink.on_status_change(ThreadStatus::Error, ThreadAttention::Error);
}

/// Ends a turn. Questions it asked still need a reply once it is over; the chat
/// itself is idle, as nothing runs until the user answers.
pub(super) fn complete_codex_turn(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    turn_id: &str,
    state: &str,
) {
    let system_error = mapper.codex_items.system_error.take();
    if let Some(message) = &system_error
        && mapper.codex_items.errors_shown.is_empty()
    {
        mapper.emit_error(sink, message);
    }
    mapper.emit_turn_result(sink, turn_id, state);
    mapper.codex_items.errors_shown.clear();
    if mapper.codex_items.reply_pending && state != "failed" && system_error.is_none() {
        sink.on_status_change(ThreadStatus::Idle, ThreadAttention::NeedsReply);
    }
    // After the status, which a queued follow-up started here replaces.
    sink.on_turn_completed(turn_id, Some(state));
}

/// Shows guidance that is not a turn failure. `false` for any other method.
pub(super) fn codex_advisory(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    method: &str,
    params: &Value,
) -> bool {
    let text = |key: &str| {
        params[key]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let message = match method {
        "warning" | "guardianWarning" => text("message").map(str::to_owned),
        "configWarning" | "deprecationNotice" => text("summary").map(|summary| {
            [Some(summary), text("details"), text("path")]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("\n\n")
        }),
        "model/rerouted" => text("fromModel")
            .zip(text("toModel"))
            .map(|(from, to)| format!("Model rerouted from {from} to {to}.")),
        _ => return false,
    };
    let Some(message) = message else {
        return true;
    };
    if !mapper
        .codex_items
        .advisories
        .insert(format!("{method}|{message}"))
    {
        return true;
    }
    // Generic warnings and passed reviews stay out of the notices.
    let hidden = method == "warning"
        || method == "guardianWarning"
            && message.starts_with("Automatic approval review approved (");
    let mut event = json!({"type":"warning", "threadId":mapper.thread_id, "message":message});
    if !hidden {
        event["presentation"] = json!("notice");
    }
    sink.on_runtime_event(event);
    true
}

pub(super) fn codex_compaction(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    item_id: &str,
    completed: bool,
) {
    let open = mapper.codex_items.compactions.get(item_id).cloned();
    if !completed && open.is_some() {
        return;
    }
    let row = open
        .clone()
        .unwrap_or_else(|| format!("codex-item-{}", Uuid::new_v4()));
    let status = if completed { "success" } else { "running" };
    let payload = json!({"name":"ContextCompaction", "status":status});
    if open.is_none() {
        sink.on_runtime_event(json!({"type":"item.started", "threadId":mapper.thread_id,
            "itemId":row, "itemType":"tool_call", "payload":payload}));
    }
    if completed {
        mapper.codex_items.compactions.remove(item_id);
        sink.on_runtime_event(json!({"type":"item.completed", "threadId":mapper.thread_id,
            "itemId":row, "payload":payload}));
    } else {
        mapper
            .codex_items
            .compactions
            .insert(item_id.to_owned(), row);
    }
}

/// The `data:` preview of a viewed image, or of a generated one that was only
/// saved to disk.
pub(super) fn codex_image_preview(item: &Value, wsl_distro: Option<&str>) -> Option<String> {
    let path = match item["type"].as_str()? {
        "imageView" => item["path"]
            .as_str()
            // The user's own attachment is already in the transcript.
            .filter(|path| !is_attachment_path(path))?,
        "imageGeneration" if item["result"].as_str().unwrap_or_default().is_empty() => {
            item["savedPath"].as_str()?
        }
        _ => return None,
    };
    let extension = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    let host_path = match wsl_distro.filter(|_| path.starts_with('/')) {
        Some(distro) => format!(
            r"\\wsl.localhost\{distro}\{}",
            path.trim_start_matches('/').replace('/', r"\")
        ),
        None => path.to_owned(),
    };
    let metadata = std::fs::metadata(&host_path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_PREVIEW_SOURCE_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&host_path)
        .ok()?
        .take(MAX_PREVIEW_SOURCE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let limit = match mime {
        "image/bmp" | "image/svg+xml" => MAX_INLINE_OTHER_BYTES,
        _ => MAX_INLINE_IMAGE_BYTES,
    };
    if bytes.is_empty() || bytes.len() as u64 > MAX_PREVIEW_SOURCE_BYTES {
        return None;
    }
    if bytes.len() <= limit {
        return Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)));
    }
    let jpeg = scaled_preview(&bytes, MAX_INLINE_IMAGE_BYTES)?;
    Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
}

/// A PNG or JPEG as a JPEG of at most `limit` bytes, at the largest size that
/// fits.
fn scaled_preview(bytes: &[u8], limit: usize) -> Option<Vec<u8>> {
    let image = crate::local_image_thumb::decode_still(bytes).ok()?;
    let mut edge = image.width().max(image.height()).min(4096);
    for _ in 0..4 {
        let scaled = image.thumbnail(edge, edge).into_rgb8();
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 85)
            .encode_image(&scaled)
            .ok()?;
        if jpeg.len() <= limit {
            return Some(jpeg);
        }
        edge = edge * 2 / 3;
    }
    None
}

pub(super) fn is_attachment_path(path: &str) -> bool {
    let path = path.replace('\\', "/").to_ascii_lowercase();
    let segments: Vec<&str> = path.split('/').collect();
    segments.windows(3).any(|window| {
        window[0]
            .strip_prefix(".poracode")
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(['-', '.']))
            && window[1] == "attachments"
            && !window[2].is_empty()
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn a_larger_picture_still_gets_a_preview() {
        let dir = tempfile::tempdir().expect("fixture");
        let preview =
            |path: &Path| codex_image_preview(&json!({"type":"imageView", "path":path}), None);
        let small = dir.path().join("shot.png");
        std::fs::write(&small, vec![7; 1024 * 1024]).expect("picture");
        let kept = preview(&small).expect("kept as it is");
        assert!(kept.starts_with("data:image/png;base64,BwcH"));

        // Noise, so the PNG stays above the size that is forwarded.
        let mut seed = 1_u32;
        let noise = image::RgbImage::from_fn(1200, 1000, |_, _| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            image::Rgb([seed as u8, (seed >> 8) as u8, (seed >> 16) as u8])
        });
        let large = dir.path().join("large.png");
        noise.save(&large).expect("picture");
        assert!(std::fs::metadata(&large).expect("size").len() > 3 * 1024 * 1024);
        let scaled = preview(&large).expect("scaled down");
        let encoded = scaled
            .strip_prefix("data:image/jpeg;base64,")
            .expect("JPEG");
        assert!(STANDARD.decode(encoded).expect("base64").len() <= MAX_INLINE_IMAGE_BYTES);

        let huge = dir.path().join("huge.png");
        std::fs::File::create(&huge)
            .and_then(|file| file.set_len(MAX_PREVIEW_SOURCE_BYTES + 1))
            .expect("picture");
        assert_eq!(preview(&huge), None);
    }
}
