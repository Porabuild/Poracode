//! Codex output with its own shape: images, context compaction, advisories and
//! the questions a message can end on.

use super::*;

/// A larger image gets no inline preview.
const MAX_INLINE_IMAGE_BYTES: u64 = 512 * 1024;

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
    /// The latest turn and the commands it ran.
    commands: (String, HashSet<String>),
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

/// Ends a turn. Questions it asked still need a reply once it is over; the chat
/// itself is idle, as nothing runs until the user answers.
pub(super) fn complete_codex_turn(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    turn_id: &str,
    state: &str,
) {
    mapper.emit_turn_result(sink, turn_id, state);
    if mapper.codex_items.reply_pending && state != "failed" {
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
    if !metadata.is_file() || metadata.len() > MAX_INLINE_IMAGE_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&host_path)
        .ok()?
        .take(MAX_INLINE_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (!bytes.is_empty() && bytes.len() as u64 <= MAX_INLINE_IMAGE_BYTES)
        .then(|| format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

fn is_attachment_path(path: &str) -> bool {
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
