//! Resolves the target and prepares what carries over, before the thread
//! changes hands.

use serde_json::{Value, json};

use super::super::host::arg;
use super::super::thread_launch::launch_segments;
use super::super::*;
use super::{Source, agent, launch_input};

/// Share of the target's context window a copied chat history may take; the
/// rest is left for the next task.
const CONTEXT_SHARE: f64 = 0.35;
const CHARS_PER_TOKEN: f64 = 4.0;
const DEFAULT_TRANSCRIPT_CHARS: u64 = 400_000;
/// Even UTF-8 text must fit the attachment upload's 20 MiB ceiling.
const MAX_TRANSCRIPT_CHARS: u64 = 4_000_000;

/// How the target learns the conversation so far.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Strategy {
    /// It reads the saved transcript with `read_thread`.
    Transcript,
    /// The context travels with the prompt.
    ContextFile,
}

impl Strategy {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Transcript => "thread-transcript",
            Self::ContextFile => "context-file",
        }
    }
}

/// What the answer reports was carried over.
#[derive(Clone, Copy)]
pub(super) enum Carried {
    Transcript,
    ContextFile,
    Nothing,
}

impl Carried {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Transcript => "thread-transcript",
            Self::ContextFile => "context-file",
            Self::Nothing => "none",
        }
    }
}

pub(super) struct Handoff {
    pub(super) in_place: bool,
    pub(super) config: Value,
    pub(super) context: Carried,
    pub(super) strategy: Strategy,
    /// The context to attach, shaped like `extractContext`'s result.
    pub(super) extracted: Option<Value>,
    pub(super) prompt: String,
    pub(super) segments: Option<Vec<Value>>,
    /// The prompt is the app's own wording, not something the user wrote.
    pub(super) automatic_prompt: bool,
}

impl AppControlsMcpServer {
    pub(super) fn prepare_handoff(&self, args: &Value, source: &Source) -> Result<Handoff, String> {
        let thread = &source.thread;
        let location = &source.project["location"];
        self.require_source_checkout(source)?;
        let mode = arg(args, "presentationMode");
        let target_distro = args["config"]["executionEnvironment"]["distro"].as_str();
        let mut distros: Vec<&str> = location["distro"].as_str().into_iter().collect();
        if let Some(distro) = target_distro
            && !distros.contains(&distro)
        {
            distros.push(distro);
        }
        let statuses =
            self.call_supervisor("getAgentStatuses", json!({ "wslDistros": distros }))?;
        let nearby = |kind: &str| crate::durable::agent_status(&statuses, location, kind);
        let source_agent = nearby(arg(thread, "agentKind"));
        let kind = arg(args, "agentKind");
        let target = match target_distro {
            Some(distro) => statuses["wsl"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|status| status["envDistro"] == distro && status["kind"] == kind),
            None => nearby(kind),
        }
        .filter(|status| status["installed"] == true && agent::supports_presentation(status, mode))
        .ok_or("The selected provider is unavailable in that presentation on this host.")?;

        let source_mode = thread["presentationMode"]
            .as_str()
            .or_else(|| {
                source_agent.and_then(|agent| agent["capabilities"]["presentationMode"].as_str())
            })
            .unwrap_or("terminal");
        let chat_to_chat = source_mode == "gui" && mode == "gui";
        let in_place = args["intent"] == "switch" && chat_to_chat;
        let config = if in_place {
            retain_tool_overrides(&args["config"], &thread["config"])
        } else {
            args["config"].clone()
        };

        let mut strategy = Strategy::ContextFile;
        let mut extracted = None;
        if args["withoutContext"] != true {
            if chat_to_chat && self.target_can_read(source, target, &config, mode)? {
                strategy = Strategy::Transcript;
            }
            self.admit_handoff(source)?;
            if strategy == Strategy::ContextFile && source_mode == "gui" {
                extracted = self.transcript_context(thread, source_agent, &config)?;
            }
            if strategy == Strategy::ContextFile
                && extracted.is_none()
                && thread["sessionRef"].is_object()
            {
                self.admit_handoff(source)?;
                extracted =
                    Some(self.extracted_context(args, source, source_agent, source_mode)?);
            }
        }
        let context = match (strategy, &extracted) {
            (Strategy::Transcript, _) => Carried::Transcript,
            (Strategy::ContextFile, Some(_)) => Carried::ContextFile,
            (Strategy::ContextFile, None) => Carried::Nothing,
        };

        let typed = arg(args, "prompt").trim();
        let segments = launch_segments(&args["segments"], typed)?;
        let has_attachment = segments
            .iter()
            .any(|segment| segment["kind"] == "attachment");
        let shown = launch_input::display_text(&segments);
        let automatic_prompt = typed.is_empty() && shown.is_empty() && !has_attachment;
        let prompt = if !typed.is_empty() {
            typed.to_owned()
        } else if !shown.is_empty() {
            shown
        } else {
            default_prompt(context).to_owned()
        };
        let segments = if segments.is_empty() {
            None
        } else {
            Some(launch_segments(&json!(segments), &prompt)?)
        };
        Ok(Handoff {
            in_place,
            config,
            context,
            strategy,
            extracted,
            prompt,
            segments,
            automatic_prompt,
        })
    }

    fn require_source_checkout(&self, source: &Source) -> Result<(), String> {
        let Some(path) = source.thread["worktreePath"]
            .as_str()
            .filter(|path| !path.is_empty())
        else {
            return Ok(());
        };
        let location = &source.project["location"];
        if self.registered_worktree(location, path)?["isMain"] == true {
            return Err("The source checkout is no longer registered with its project.".to_owned());
        }
        Ok(())
    }

    /// A chat keeps its rows, so the next provider can read them itself. That
    /// needs `read_thread` to stay on for the launch, to have worked for this
    /// session, and to be part of what the target always gets.
    fn target_can_read(
        &self,
        source: &Source,
        target: &Value,
        config: &Value,
        mode: &str,
    ) -> Result<bool, String> {
        let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
        let plugin = config["pluginOverrides"]["app-controls"]
            .as_bool()
            .or_else(|| source.project["pluginOverrides"]["app-controls"].as_bool());
        let enabled = settings["disabledBuiltInMcpServers"]["app-controls"] != true
            && !settings["disabledBuiltInMcpTools"]["app-controls"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|tool| tool == "read_thread"))
            && plugin != Some(false);
        let capabilities = agent::capabilities_for_presentation(&target["capabilities"], mode);
        // A provider that owns its MCP settings has nothing for the composer to
        // toggle and still gets the built-in servers.
        let guaranteed = capabilities["mcpConfigSource"] == "agentSettings"
            || capabilities["mcpScope"][mode]
                .as_str()
                .unwrap_or(if mode == "gui" { "launch" } else { "none" })
                != "none";
        if !enabled || !guaranteed {
            return Ok(false);
        }
        let snapshots = self.call_supervisor("getThreadSnapshots", json!({}))?;
        Ok(snapshots.as_array().into_iter().flatten().any(|state| {
            state["threadId"] == source.thread["id"]
                && state["agentKind"] == source.thread["agentKind"]
                && state["threadMentionToolsAvailable"] == true
        }))
    }

    /// The saved chat history, within the target's context window. `None` when
    /// the thread has no rows that fit.
    pub(in crate::app_controls) fn transcript_context(
        &self,
        thread: &Value,
        source_agent: Option<&Value>,
        config: &Value,
    ) -> Result<Option<Value>, String> {
        let id = arg(thread, "id");
        let label = source_agent
            .and_then(|agent| agent["label"].as_str())
            .unwrap_or_else(|| arg(thread, "agentKind"));
        let header = format!(
            "Chat history of this conversation from the {label} session, oldest turn first. Tool output is omitted; rerun commands if you need their results.\n\n"
        );
        let budget = transcript_budget(config["contextSize"].as_str().unwrap_or_default())
            .saturating_sub(header.encode_utf16().count() as u64);
        let (transcript, _) = self.with_history(id, || {
            self.read_op(
                "read_handoff_transcript",
                json!({ "threadId": id, "maxChars": budget }),
            )
        })?;
        let Some(transcript) = transcript.as_str().filter(|text| !text.trim().is_empty()) else {
            return Ok(None);
        };
        let mut context = json!({
            "summary": format!("{header}{transcript}"),
            "sourceProvider": thread["agentKind"],
            "sourceSessionId": thread["sessionRef"]["providerSessionId"]
                .as_str()
                .unwrap_or(id),
            "extractedAt": poracode_hostdb_writer::writer::now_iso(),
            "contentKind": "transcript",
        });
        if let Some(path) = thread["worktreePath"].as_str().filter(|p| !p.is_empty()) {
            context["worktreePath"] = json!(path);
        }
        Ok(Some(context))
    }

    /// Asks the source provider to summarize its own saved session.
    fn extracted_context(
        &self,
        args: &Value,
        source: &Source,
        source_agent: Option<&Value>,
        source_mode: &str,
    ) -> Result<Value, String> {
        let thread = &source.thread;
        let selection = match args.get("extractionSelection") {
            Some(selection) => selection.clone(),
            None => {
                let capabilities = source_agent.map_or(Value::Null, |status| {
                    agent::session_capabilities(status, source_mode, &thread["sessionRef"])
                });
                let model = arg(&thread["config"], "model");
                let effort = agent::extraction_effort(
                    &capabilities,
                    model,
                    arg(&thread["config"], "effort"),
                );
                json!({ "model": model, "effort": effort })
            }
        };
        let mut payload = json!({
            "threadId": thread["id"],
            "agentKind": thread["agentKind"],
            "sessionRef": thread["sessionRef"],
            "projectLocation": source.project["location"],
            "selection": selection,
        });
        if let Some(path) = thread["worktreePath"].as_str().filter(|p| !p.is_empty()) {
            payload["worktreePath"] = json!(path);
        }
        self.guarded("extractContext", payload)
    }
}

/// Older callers omit per-thread tool choices and crew; explicit empty maps and
/// `crew: null` clear them. The previous provider's runtime does not carry.
fn retain_tool_overrides(config: &Value, previous: &Value) -> Value {
    let mut config = config.clone();
    for key in crate::thread_commands::RETAINED_CONFIG {
        if config.get(key).is_none()
            && let Some(value) = previous.get(key)
        {
            config[key] = value.clone();
        }
    }
    config
}

fn default_prompt(context: Carried) -> &'static str {
    match context {
        Carried::Nothing => "Continue the task using the current checkout.",
        Carried::Transcript => "Continue where the previous provider left off.",
        Carried::ContextFile => {
            "Continue from the transferred context and pick up where the previous provider left off."
        }
    }
}

/// Character budget for a target context size such as `200k` or `1m`.
fn transcript_budget(context_size: &str) -> u64 {
    match context_window_tokens(context_size) {
        Some(tokens) => ((tokens as f64 * CHARS_PER_TOKEN * CONTEXT_SHARE).floor() as u64)
            .min(MAX_TRANSCRIPT_CHARS),
        None => DEFAULT_TRANSCRIPT_CHARS,
    }
}

/// A token count with an optional `k` or `m` suffix, from 1k to 10m.
fn context_window_tokens(raw: &str) -> Option<u64> {
    let trimmed = raw.trim().replace(',', "");
    let (number, scale) = match trimmed.chars().last()?.to_ascii_lowercase() {
        'k' => (&trimmed[..trimmed.len() - 1], 1_000.0),
        'm' => (&trimmed[..trimmed.len() - 1], 1_000_000.0),
        _ => (trimmed.as_str(), 1.0),
    };
    let number = number.trim_end();
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let shaped = match number.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(number),
    };
    if !shaped {
        return None;
    }
    let tokens = (number.parse::<f64>().ok()? * scale).round();
    (1_000.0..=10_000_000.0)
        .contains(&tokens)
        .then_some(tokens as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_transcript_budget_follows_the_target_window() {
        for (size, budget) in [
            ("200k", 280_000),
            (" 1.5 M ", 2_100_000),
            ("10m", MAX_TRANSCRIPT_CHARS),
            ("128,000", 179_200),
            ("", DEFAULT_TRANSCRIPT_CHARS),
            ("500", DEFAULT_TRANSCRIPT_CHARS),
            ("1e6", DEFAULT_TRANSCRIPT_CHARS),
            ("large", DEFAULT_TRANSCRIPT_CHARS),
        ] {
            assert_eq!(transcript_budget(size), budget, "{size:?}");
        }
    }
}
