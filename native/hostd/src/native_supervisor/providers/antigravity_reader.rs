//! What `agy` says that the shared mapping cannot show as it stands: hidden goal
//! markers and background-task reports in the reply, and file reads that are
//! reported done only at the end of the reply.

use std::collections::{HashMap, HashSet};

use poracode_supervisor::acp_client::{ContentBlock, SessionUpdate, SessionUpdateKind};
use serde_json::{Value, json};

use super::ProviderEventSink;
use super::acp_meta_tools::{self, GOAL_META, PARENT_CALL_META};
use super::acp_profiles::UpdateReader;
use super::antigravity_background::Tasks;
use super::antigravity_task_reports::{Piece as Streamed, Scanner};
use super::canonical_mapper::CanonicalTurnMapper;

const COMPLETE: &str = "<!-- GOAL_COMPLETE -->";
const CANCELLED: &str = "<!-- GOAL_CANCELLED -->";

fn change_goal(goal: Value, mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
    acp_meta_tools::goal_marker(&json!({ "_meta": { GOAL_META: goal } }), mapper, sink);
}

/// Ends the goal being shown, if there is one.
fn end_goal(status: &str, mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
    if mapper.acp_goal.is_open() {
        let goal = json!({ "action": "updated", "status": status, "availableActions": [] });
        change_goal(goal, mapper, sink);
    }
}

/// The card changes a `/goal` prompt asks `agy` for. `agy` itself reports only
/// how the goal ended.
pub(super) fn goal_command(
    prompt: &str,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    let trimmed = prompt.trim();
    let Some(rest) = trimmed
        .get(..5)
        .filter(|head| head.eq_ignore_ascii_case("/goal"))
        .map(|head| &trimmed[head.len()..])
        .filter(|rest| rest.starts_with(char::is_whitespace))
    else {
        return;
    };
    let args = rest.trim();
    match args.to_lowercase().as_str() {
        "" => {}
        "clear" => {
            let goal = json!({ "action": "cleared", "availableActions": [] });
            change_goal(goal, mapper, sink);
        }
        "cancel" | "stop" => end_goal("cancelled", mapper, sink),
        "status" => {
            if mapper.acp_goal.is_open() {
                let status = mapper.acp_goal.status().unwrap_or("active").to_owned();
                let goal = json!({ "action": "viewed", "status": status, "availableActions": [] });
                change_goal(goal, mapper, sink);
            }
        }
        _ => {
            let goal = json!({
                "action": "set", "objective": args, "status": "active",
                "availableActions": [],
            });
            change_goal(goal, mapper, sink);
        }
    }
}

/// Takes the goal markers out of streamed text, outside code spans and fences.
#[derive(Default)]
struct Markers {
    /// The start of what may be a marker split across chunks.
    held: String,
    fence: Option<&'static str>,
    inline_code: bool,
    /// Set from the first character of a line.
    mid_line: bool,
    after_newline: bool,
}

/// A stretch of reply text, or how a marker found in it ends the goal.
#[derive(Debug, PartialEq)]
enum Piece {
    Text(String),
    Goal(&'static str),
}

/// The bytes a fence opening or closing at `rest` takes, if one does.
fn fence_at(rest: &str, open: Option<&'static str>) -> Option<(usize, Option<&'static str>)> {
    let indent = rest
        .bytes()
        .take(3)
        .take_while(|byte| *byte == b' ')
        .count();
    let line = &rest[indent..];
    let mark = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let run = line.chars().take_while(|c| *c == mark).count();
    let tail = line[run..].split('\n').next().unwrap_or("");
    let next = match open {
        Some(open) => {
            if !line.starts_with(open) || !tail.chars().all(|c| matches!(c, ' ' | '\t' | '\r')) {
                return None;
            }
            None
        }
        None => {
            if run < 3 || (mark == '`' && tail.contains('`')) {
                return None;
            }
            Some(if mark == '`' { "```" } else { "~~~" })
        }
    };
    Some((indent + run, next))
}

impl Markers {
    fn push(&mut self, chunk: &str) -> Vec<Piece> {
        let text = std::mem::take(&mut self.held) + chunk;
        let mut pieces = Vec::new();
        let mut out = String::new();
        let mut at = 0;
        while let Some(next) = text[at..].chars().next() {
            let rest = &text[at..];
            if next == '\r' {
                out.push(next);
                at += 1;
                continue;
            }
            if next == '\n' {
                if self.fence.is_none() && self.inline_code && self.after_newline {
                    self.inline_code = false;
                }
                self.mid_line = false;
                self.after_newline = true;
                out.push(next);
                at += 1;
                continue;
            }
            if !self.mid_line
                && (self.fence.is_some() || !self.inline_code)
                && let Some((length, fence)) = fence_at(rest, self.fence)
            {
                self.fence = fence;
                out.push_str(&rest[..length]);
                at += length;
                self.mid_line = true;
                self.after_newline = false;
                continue;
            }
            self.mid_line = true;
            self.after_newline = false;
            if self.fence.is_none() && next == '`' {
                let run = rest.bytes().take_while(|byte| *byte == b'`').count();
                self.inline_code = !self.inline_code;
                out.push_str(&rest[..run]);
                at += run;
                continue;
            }
            if self.fence.is_none() && !self.inline_code && next == '<' {
                let marker = [(COMPLETE, "complete"), (CANCELLED, "cancelled")]
                    .into_iter()
                    .find(|(marker, _)| rest.starts_with(marker));
                if let Some((marker, status)) = marker {
                    if !out.is_empty() {
                        pieces.push(Piece::Text(std::mem::take(&mut out)));
                    }
                    pieces.push(Piece::Goal(status));
                    at += marker.len();
                    continue;
                }
                if COMPLETE.starts_with(rest) || CANCELLED.starts_with(rest) {
                    rest.clone_into(&mut self.held);
                    break;
                }
            }
            out.push(next);
            at += next.len_utf8();
        }
        if !out.is_empty() {
            pieces.push(Piece::Text(out));
        }
        pieces
    }
}

#[derive(Default)]
pub(super) struct Reader {
    markers: Markers,
    /// Reads still shown as running.
    reads: Vec<String>,
    /// Reads finished here, whose own completion is still to come.
    finished: HashSet<String>,
    /// Sub-agent rows opened so far.
    launches: Vec<String>,
    /// The row each sub-agent conversation belongs to.
    children: HashMap<String, String>,
    reports: Scanner,
    tasks: Tasks,
}

impl Reader {
    /// The model goes on only once every pending result is in.
    fn finish_reads(&mut self, mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
        for id in self.reads.drain(..) {
            if mapper.finish_call(&id, sink) {
                self.finished.insert(id);
            }
        }
    }

    /// Shows reply text and applies the task reports taken out of it.
    fn show(
        &mut self,
        pieces: Vec<Streamed>,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        for piece in pieces {
            match piece {
                Streamed::Text(text) => {
                    for piece in self.markers.push(&text) {
                        match piece {
                            Piece::Text(text) => mapper.emit_text_delta(sink, &text),
                            Piece::Goal(status) => end_goal(status, mapper, sink),
                        }
                    }
                }
                Streamed::Report(report) => {
                    self.release(mapper, sink);
                    self.tasks.apply(&report, mapper, sink);
                }
            }
        }
    }

    fn release(&mut self, mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
        let held = std::mem::take(&mut self.markers.held);
        if !held.is_empty() {
            mapper.emit_text_delta(sink, &held);
        }
    }

    /// Returns true for the late completion of a read already finished.
    fn track(&mut self, id: &str, opening: bool, update: &Value) -> bool {
        let done = matches!(update["status"].as_str(), Some("completed" | "failed"));
        if !opening && self.finished.contains(id) {
            if done {
                self.finished.remove(id);
            }
            return true;
        }
        if done {
            self.reads.retain(|known| known != id);
            return false;
        }
        // `view_file` is sometimes announced as a generic call with no arguments.
        let generic = opening
            && update["kind"] == "other"
            && update["title"] != "Notify user"
            && update["rawInput"]
                .as_object()
                .is_none_or(serde_json::Map::is_empty);
        if (update["kind"] == "read" || generic) && !self.reads.iter().any(|known| known == id) {
            self.finished.remove(id);
            self.reads.push(id.to_owned());
        }
        false
    }
}

impl UpdateReader for Reader {
    /// `agy` forwards a sub-agent's calls on the parent session, told apart
    /// only by the conversation in their id (`<conversation>:<step>`). With
    /// more than one sub-agent row open the owner is unknown and the call
    /// stays at the top.
    fn parent_of(
        &mut self,
        update: &SessionUpdate,
        mapper: &CanonicalTurnMapper,
    ) -> Option<String> {
        let (SessionUpdateKind::ToolCall { tool_call_id }
        | SessionUpdateKind::ToolCallUpdate { tool_call_id }) = &update.kind
        else {
            return None;
        };
        if update.payload["rawInput"]["_toolName"] == "task" {
            if !self.launches.contains(tool_call_id) {
                self.launches.push(tool_call_id.clone());
            }
            return None;
        }
        let (conversation, _) = tool_call_id.split_once(':')?;
        if conversation == update.session_id || self.launches.contains(tool_call_id) {
            return None;
        }
        let open = |id: &&String| mapper.open_tools.contains_key(*id);
        if let Some(parent) = self.children.get(conversation) {
            return Some(parent).filter(open).cloned();
        }
        let mut running = self.launches.iter().filter(open);
        let parent = running.next().filter(|_| running.next().is_none())?.clone();
        self.children
            .insert(conversation.to_owned(), parent.clone());
        Some(parent)
    }

    fn read(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        // A sub-agent's output says nothing about this reply.
        if update.payload["_meta"][PARENT_CALL_META].is_string() {
            return false;
        }
        match &update.kind {
            SessionUpdateKind::AgentMessageChunk(ContentBlock::Text { text }) => {
                if !text.is_empty() {
                    self.finish_reads(mapper, sink);
                }
                let pieces = self.reports.push(text);
                self.show(pieces, mapper, sink);
                true
            }
            SessionUpdateKind::AgentThoughtChunk(_) => {
                self.finish_reads(mapper, sink);
                self.release(mapper, sink);
                false
            }
            SessionUpdateKind::ToolCall { tool_call_id } => {
                self.release(mapper, sink);
                self.tasks.observe(tool_call_id, &update.payload, mapper);
                self.track(tool_call_id, true, &update.payload)
            }
            SessionUpdateKind::ToolCallUpdate { tool_call_id } => {
                self.tasks.observe(tool_call_id, &update.payload, mapper);
                self.track(tool_call_id, false, &update.payload)
            }
            SessionUpdateKind::Other(kind) => {
                if kind == "plan" {
                    self.release(mapper, sink);
                }
                false
            }
            SessionUpdateKind::AgentMessageChunk(_) => {
                self.finish_reads(mapper, sink);
                false
            }
        }
    }

    /// A task can finish after a Stop; its report still ends its row.
    fn read_muted(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if let SessionUpdateKind::AgentMessageChunk(ContentBlock::Text { text }) = &update.kind {
            for piece in self.reports.push(text) {
                if let Streamed::Report(report) = piece {
                    self.tasks.apply(&report, mapper, sink);
                }
            }
        }
    }

    fn turn_ended(&mut self, mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
        let pieces = self.reports.flush();
        self.show(pieces, mapper, sink);
        self.release(mapper, sink);
        self.markers = Markers::default();
        // Whatever is still open is closed with the turn.
        self.reads.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip(chunks: &[&str]) -> (String, Vec<&'static str>) {
        let mut markers = Markers::default();
        let mut text = String::new();
        let mut goals = Vec::new();
        for piece in chunks.iter().flat_map(|chunk| markers.push(chunk)) {
            match piece {
                Piece::Text(piece) => text.push_str(&piece),
                Piece::Goal(status) => goals.push(status),
            }
        }
        (text + &markers.held, goals)
    }

    #[test]
    fn markers_are_hidden_except_inside_code() {
        assert_eq!(
            strip(&["é done <!", "-- GOAL_CANCELLED -->."]),
            ("é done .".to_owned(), vec!["cancelled"])
        );
        for code in [
            "`<!-- GOAL_COMPLETE -->`",
            "```html\n<!-- GOAL_COMPLETE -->\n```\n",
            "~~~\n<!-- GOAL_COMPLETE -->\n~~~",
        ] {
            assert_eq!(strip(&[code]), (code.to_owned(), Vec::new()));
        }
        assert_eq!(
            strip(&["```\nx\n```\n<!-- GOAL_COMPLETE -->"]),
            ("```\nx\n```\n".to_owned(), vec!["complete"])
        );
        assert_eq!(strip(&["a <", " b"]), ("a < b".to_owned(), Vec::new()));
    }
}
