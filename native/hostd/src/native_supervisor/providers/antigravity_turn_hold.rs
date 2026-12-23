//! When an `agy` reply is over while its `session/prompt` stays open.
//!
//! `agy` answers a prompt only once every background task has exited, which a
//! server never does, and at its default verbosity says nothing about it on the
//! wire or on stderr. Its transcript does: the latest step is a finished,
//! text-only planner reply while an earlier step is still running.

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use poracode_supervisor::acp_client::{SessionUpdate, SessionUpdateKind};
use serde_json::Value;

use super::ProviderSessionConfig;
use super::acp_profiles::ReplyWatch;

/// How often an open tool call prompts a look at the transcript.
const POLL: Duration = Duration::from_millis(500);
/// How long the waiting shape must last, so that a reply about to be answered
/// is not held.
const SETTLE: Duration = Duration::from_millis(1500);
const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;

pub(super) struct TurnHold {
    /// Where `agy` keeps its conversations.
    brain: PathBuf,
    session: String,
    open_calls: HashSet<String>,
    next_check: Instant,
    waiting_since: Option<Instant>,
    ended: bool,
    /// The reply the last hold ended, so a later prompt does not stop at it.
    held_step: Option<i64>,
    /// What a transcript of this length and time said.
    read: Option<(u64, SystemTime, Option<i64>)>,
}

/// The home folder the agent process sees.
fn agent_home(config: &ProviderSessionConfig) -> Option<PathBuf> {
    if let Some(target) = &config.wsl {
        let home = super::super::mcp::resolve_wsl_home(&target.distro)?;
        let home = home.replace('/', "\\");
        return Some(PathBuf::from(format!(
            r"\\wsl.localhost\{}{home}",
            target.distro
        )));
    }
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    config
        .env
        .get(key)
        .cloned()
        .or_else(|| std::env::var(key).ok())
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// A session id that names one folder and nothing else.
fn is_folder_name(id: &str) -> bool {
    !id.is_empty()
        && id != "."
        && id != ".."
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// A transcript of `session`, refused when a link leads it out of that
/// session's folder or it is too large to read.
fn open_transcript(brain: &Path, session: &str) -> Option<(std::fs::File, std::fs::Metadata)> {
    let folder = brain.join(session).canonicalize().ok()?;
    ["transcript_full.jsonl", "transcript.jsonl"]
        .iter()
        .find_map(|name| {
            let path = folder
                .join(".system_generated")
                .join("logs")
                .join(name)
                .canonicalize()
                .ok()
                .filter(|path| path.starts_with(&folder))?;
            let file = std::fs::File::open(path).ok()?;
            let metadata = file.metadata().ok()?;
            (metadata.is_file() && metadata.len() <= MAX_TRANSCRIPT_BYTES)
                .then_some((file, metadata))
        })
}

/// The step of the finished reply the transcript is waiting behind, if it is.
fn waiting_step(transcript: &str) -> Option<i64> {
    let steps: Vec<Value> = transcript
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .filter(|step| step["step_index"].is_i64() && step["type"].is_string())
        .collect();
    let (last, earlier) = steps.split_last()?;
    let replied = last["type"] == "PLANNER_RESPONSE"
        && last["status"] == "DONE"
        && last["tool_calls"].as_array().is_none_or(Vec::is_empty)
        && last["content"]
            .as_str()
            .is_some_and(|text| !text.trim().is_empty());
    (replied && earlier.iter().any(|step| step["status"] == "RUNNING"))
        .then(|| last["step_index"].as_i64())
        .flatten()
}

impl TurnHold {
    pub(super) fn new(config: &ProviderSessionConfig, session: &str) -> Option<Self> {
        if !is_folder_name(session) {
            return None;
        }
        let brain = agent_home(config)?
            .join(".gemini")
            .join("antigravity-acp")
            .join("brain");
        Some(Self {
            brain,
            session: session.to_owned(),
            open_calls: HashSet::new(),
            next_check: Instant::now(),
            waiting_since: None,
            ended: false,
            held_step: None,
            read: None,
        })
    }

    fn waiting(&mut self) -> Option<i64> {
        let (file, metadata) = open_transcript(&self.brain, &self.session)?;
        let stamp = (metadata.len(), metadata.modified().ok()?);
        if let Some((length, modified, step)) = self.read
            && (length, modified) == stamp
        {
            return step;
        }
        let mut bytes = Vec::new();
        file.take(MAX_TRANSCRIPT_BYTES)
            .read_to_end(&mut bytes)
            .ok()?;
        let step = waiting_step(&String::from_utf8_lossy(&bytes));
        self.read = Some((stamp.0, stamp.1, step));
        step
    }
}

impl ReplyWatch for TurnHold {
    fn start(&mut self) {
        self.open_calls.clear();
        self.waiting_since = None;
        self.ended = false;
    }

    fn observe(&mut self, update: &SessionUpdate) {
        let (SessionUpdateKind::ToolCall { tool_call_id }
        | SessionUpdateKind::ToolCallUpdate { tool_call_id }) = &update.kind
        else {
            return;
        };
        match update.payload["status"].as_str() {
            None | Some("pending" | "in_progress") => {
                self.open_calls.insert(tool_call_id.clone());
            }
            Some(_) => {
                self.open_calls.remove(tool_call_id);
                // The next tool must not inherit this one's settle clock.
                self.waiting_since = None;
            }
        }
    }

    fn ended(&mut self) -> bool {
        let now = Instant::now();
        if self.ended || self.open_calls.is_empty() || now < self.next_check {
            return self.ended;
        }
        self.next_check = now + POLL;
        match self.waiting().filter(|step| self.held_step != Some(*step)) {
            Some(step) => {
                let since = *self.waiting_since.get_or_insert(now);
                if now.duration_since(since) >= SETTLE {
                    self.held_step = Some(step);
                    self.ended = true;
                }
            }
            None => self.waiting_since = None,
        }
        self.ended
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn transcript(steps: &[(&str, &str, &str)]) -> String {
        steps
            .iter()
            .enumerate()
            .map(|(index, (kind, status, content))| {
                serde_json::json!({
                    "step_index": index, "type": kind, "status": status, "content": content,
                })
                .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn a_reply_waits_only_behind_a_finished_text_answer_with_work_running() {
        let running = ("RUN_COMMAND", "RUNNING", "");
        let answer = ("PLANNER_RESPONSE", "DONE", "Started.");
        assert_eq!(waiting_step(&transcript(&[running, answer])), Some(1));
        let finished = ("RUN_COMMAND", "DONE", "");
        assert_eq!(waiting_step(&transcript(&[finished, answer])), None);
        let report = ("SYSTEM_MESSAGE", "DONE", "Task finished");
        assert_eq!(waiting_step(&transcript(&[running, answer, report])), None);
        let thinking = ("PLANNER_RESPONSE", "DONE", " ");
        assert_eq!(waiting_step(&transcript(&[running, thinking])), None);
        let calling = serde_json::json!({
            "step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE",
            "content": "Running it.", "tool_calls": [{"name": "run_command"}],
        });
        let text = format!("{}\n{calling}", transcript(&[running]));
        assert_eq!(waiting_step(&text), None);
    }

    #[test]
    fn a_session_id_cannot_leave_the_conversation_folder() {
        assert!(is_folder_name("4f0c2a6e-1b7d-4c9a-9a57-0d8c0f3b2e11"));
        for id in ["", ".", "..", "../x", r"..\x", "a/b", "C:", "a b"] {
            assert!(!is_folder_name(id), "{id}");
        }
    }
}
