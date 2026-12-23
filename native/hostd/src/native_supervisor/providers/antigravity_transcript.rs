//! `agy`'s conversation transcripts, one JSON step per line under
//! `<home>/.gemini/antigravity-acp/brain/<conversation>/`.
//!
//! Only a conversation's own folder is read: an id that names anything else, or
//! a link leading out of it, is refused.

use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::ProviderSessionConfig;

/// What is ever read of one transcript.
pub(super) const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;
/// What one read of one transcript takes at most.
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
const FULL: &str = "transcript_full.jsonl";
/// Written beside the full one, with every argument as JSON text.
const SHORT: &str = "transcript.jsonl";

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

/// Where `agy` keeps its conversations.
pub(super) fn brain_dir(config: &ProviderSessionConfig) -> Option<PathBuf> {
    Some(
        agent_home(config)?
            .join(".gemini")
            .join("antigravity-acp")
            .join("brain"),
    )
}

/// An id that names one folder and nothing else.
pub(super) fn is_folder_name(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id != "."
        && !id.contains("..")
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Whether `agy` keeps a folder for `conversation`.
pub(super) fn has_conversation(brain: &Path, conversation: &str) -> bool {
    conversation_dir(brain, conversation).is_some()
}

/// The folder of `conversation`, refused when it is a link to somewhere else.
fn conversation_dir(brain: &Path, conversation: &str) -> Option<PathBuf> {
    if !is_folder_name(conversation) {
        return None;
    }
    let root = brain.canonicalize().ok()?;
    let folder = root.join(conversation).canonicalize().ok()?;
    let own = folder.parent() == Some(root.as_path())
        && folder
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(conversation));
    own.then_some(folder)
}

fn open_named(folder: &Path, name: &str) -> Option<(File, Metadata)> {
    let path = folder
        .join(".system_generated")
        .join("logs")
        .join(name)
        .canonicalize()
        .ok()
        .filter(|path| path.starts_with(folder))?;
    let file = File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    metadata.is_file().then_some((file, metadata))
}

/// A whole transcript of `conversation`, if it is small enough to read.
pub(super) fn open_transcript(brain: &Path, conversation: &str) -> Option<(File, Metadata)> {
    let folder = conversation_dir(brain, conversation)?;
    [FULL, SHORT].iter().find_map(|name| {
        open_named(&folder, name).filter(|(_, metadata)| metadata.len() <= MAX_TRANSCRIPT_BYTES)
    })
}

#[derive(Debug)]
pub(super) struct Call {
    pub(super) name: String,
    pub(super) args: Map<String, Value>,
}

impl Call {
    /// The first of `keys` with text in it.
    pub(super) fn text(&self, keys: &[&str]) -> Option<&str> {
        keys.iter().find_map(|key| {
            self.args
                .get(*key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
        })
    }
}

#[derive(Debug)]
pub(super) struct Step {
    pub(super) index: i64,
    pub(super) kind: String,
    pub(super) status: String,
    pub(super) content: String,
    pub(super) thinking: String,
    pub(super) calls: Vec<Call>,
    pub(super) tokens: u64,
    pub(super) exit_code: Option<i64>,
}

/// Structured values some transcripts write as JSON text.
fn decoded(value: Value, short: bool) -> Value {
    let Value::String(text) = &value else {
        return value;
    };
    let trimmed = text.trim();
    let wrapped = |open: char, close: char| trimmed.starts_with(open) && trimmed.ends_with(close);
    if !(wrapped('{', '}') || wrapped('[', ']') || wrapped('"', '"')) {
        return value;
    }
    match serde_json::from_str::<Value>(trimmed) {
        // A plain string is only quoted in the short transcript.
        Ok(parsed) if short || !parsed.is_string() => parsed,
        _ => value,
    }
}

/// One line, or nothing for a torn or foreign one.
fn parse_step(line: &str, short: bool) -> Option<Step> {
    let mut value: Value = serde_json::from_str(line.trim()).ok()?;
    let index = value["step_index"].as_i64()?;
    let kind = value["type"].as_str()?.to_owned();
    let mut take = |key: &str| match value[key].take() {
        Value::String(text) => text,
        _ => String::new(),
    };
    let status = take("status").to_ascii_uppercase();
    let content = take("content");
    let thinking = take("thinking");
    let calls = match value["tool_calls"].take() {
        Value::Array(calls) => calls,
        _ => Vec::new(),
    };
    let calls = calls
        .into_iter()
        .filter_map(|mut call| {
            let name = call["name"].as_str()?.to_owned();
            let args = match call["args"].take() {
                Value::Object(args) => args
                    .into_iter()
                    .map(|(key, value)| (key, decoded(value, short)))
                    .collect(),
                _ => Map::new(),
            };
            Some(Call { name, args })
        })
        .collect();
    let tokens = ["input_tokens", "cache_read_tokens", "output_tokens"]
        .iter()
        .filter_map(|key| value[*key].as_u64())
        .fold(0_u64, u64::saturating_add);
    Some(Step {
        index,
        kind,
        status,
        content,
        thinking,
        calls,
        tokens,
        exit_code: value["exit_code"].as_i64(),
    })
}

/// One transcript read as it is appended to.
#[derive(Debug)]
pub(super) struct Tail {
    conversation: String,
    offset: u64,
    /// The file settled on at the first read.
    name: Option<&'static str>,
}

impl Tail {
    pub(super) fn new(conversation: &str) -> Self {
        Self {
            conversation: conversation.to_owned(),
            offset: 0,
            name: None,
        }
    }

    fn open(&mut self, brain: &Path) -> Option<(File, Metadata)> {
        let folder = conversation_dir(brain, &self.conversation)?;
        if let Some(name) = self.name {
            return open_named(&folder, name);
        }
        [FULL, SHORT].into_iter().find_map(|name| {
            let opened = open_named(&folder, name)?;
            self.name = Some(name);
            Some(opened)
        })
    }

    /// Passes over what is there now, which belongs to earlier runs.
    pub(super) fn skip_existing(&mut self, brain: &Path) {
        if let Some((_, metadata)) = self.open(brain) {
            self.offset = metadata.len();
        }
    }

    /// The whole lines appended since the last read, within `budget` bytes. A
    /// half-written last line waits for the rest of it.
    pub(super) fn read(&mut self, brain: &Path, budget: &mut u64) -> Vec<Step> {
        let Some((mut file, metadata)) = self.open(brain) else {
            return Vec::new();
        };
        let length = metadata.len().min(MAX_TRANSCRIPT_BYTES);
        if metadata.len() < self.offset {
            self.offset = 0;
        }
        let take = length
            .saturating_sub(self.offset)
            .min(MAX_READ_BYTES)
            .min(*budget);
        if take == 0 || file.seek(SeekFrom::Start(self.offset)).is_err() {
            return Vec::new();
        }
        let mut chunk = Vec::new();
        if file.take(take).read_to_end(&mut chunk).is_err() {
            return Vec::new();
        }
        let end = match chunk.iter().rposition(|byte| *byte == b'\n') {
            Some(newline) => newline + 1,
            // A line longer than a whole read is passed over.
            None if chunk.len() as u64 == MAX_READ_BYTES => chunk.len(),
            None => return Vec::new(),
        };
        self.offset += end as u64;
        *budget = budget.saturating_sub(end as u64);
        let short = self.name == Some(SHORT);
        String::from_utf8_lossy(&chunk[..end])
            .lines()
            .filter_map(|line| parse_step(line, short))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_that_leave_the_conversation_folder_are_refused() {
        assert!(is_folder_name("4f0c2a6e-1b7d-4c9a-9a57-0d8c0f3b2e11"));
        for id in ["", ".", "..", "a..b", "../x", r"..\x", "a/b", "C:", "a b"] {
            assert!(!is_folder_name(id), "{id}");
        }
    }

    #[test]
    fn the_short_transcript_quotes_its_arguments() {
        let line = r#"{"step_index":1,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"ls\"","Wait":"5"}}]}"#;
        let short = parse_step(line, true).expect("step");
        assert_eq!(short.calls[0].text(&["CommandLine"]), Some("ls"));
        let full = parse_step(line, false).expect("step");
        assert_eq!(full.calls[0].text(&["CommandLine"]), Some("\"ls\""));
    }
}
