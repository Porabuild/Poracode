//! Instructions a structured session owes its first turn: the history a fork
//! inherited, the client's launch instructions and the user's saved memory
//! notes. They reach the provider only, never the transcript.

use super::*;
use crate::host_memory::{self, MemorySettings};
use crate::native_supervisor::crossagent_crew::brief::CrewBrief;

#[derive(Clone)]
struct PendingMemory {
    project_id: Option<String>,
    repo_key: Option<String>,
    thread_saved: bool,
    session_token_budget: u64,
    suppress_native: bool,
}

#[derive(Clone)]
pub(super) struct LaunchInstructions {
    text: String,
    memory_ids: Vec<String>,
    pending_memory: Option<PendingMemory>,
    inherited_history: bool,
}

/// Prepare memory lookup metadata without rendering yet so the first user
/// prompt can rank memories by relevance. Incognito threads get none.
fn prepare_launch_memory(
    db: &EmbeddedDb,
    settings: &Value,
    thread_id: &str,
    location: &Value,
) -> Result<Option<PendingMemory>, String> {
    let settings = MemorySettings::from_shared(settings);
    if !settings.enabled {
        return Ok(None);
    }
    let op =
        |name: &str, params: &Value| db.execute_op(name, params).map_err(|error| error.message);
    let mode = op("read_memory_thread_mode", &json!({ "threadId": thread_id }))?;
    if mode == "incognito" {
        return Ok(None);
    }
    let thread = op("read_thread", &json!({ "id": thread_id }))?;
    let project_id = match thread["projectId"].as_str() {
        Some(id) => Some(id.to_owned()),
        None => db.projects()?.as_array().and_then(|projects| {
            projects
                .iter()
                .find(|project| project["location"] == *location)
                .and_then(|project| project["id"].as_str().map(str::to_owned))
        }),
    };
    let repo_key = match &project_id {
        Some(id) => host_memory::repo_key(db, id)?,
        None => None,
    };
    Ok(Some(PendingMemory {
        project_id,
        repo_key,
        thread_saved: !thread.is_null(),
        session_token_budget: settings.session_token_budget,
        suppress_native: settings.suppress_native,
    }))
}

fn render_pending_memory(
    db: &EmbeddedDb,
    thread_id: &str,
    pending: &PendingMemory,
    prompt: &str,
) -> Result<Option<(String, Vec<String>)>, String> {
    // Re-check thread mode right before rendering so toggling incognito after
    // launch (e.g. before the first non-command turn) always blocks injection
    // even if the `threads` row was not yet persisted at launch time.
    let mode = db
        .execute_op("read_memory_thread_mode", &json!({ "threadId": thread_id }))
        .map_err(|error| error.message)?;
    if mode == "incognito" {
        return Ok(None);
    }
    let mut request = json!({
        "sessionTokenBudget": pending.session_token_budget,
        "suppressNative": pending.suppress_native,
        "nowMs": now_ms(),
        "prompt": prompt,
    });
    if let Some(id) = &pending.project_id {
        request["projectId"] = json!(id);
        request["repoKey"] = json!(pending.repo_key);
    }
    if pending.thread_saved {
        request["threadId"] = json!(thread_id);
    }
    let rendered = db
        .execute_op("read_launch_memory", &request)
        .map_err(|error| error.message)?;
    Ok(rendered["prompt"].as_str().map(|text| {
        let ids = rendered["entryIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|id| id.as_str().map(str::to_owned))
            .collect();
        (text.to_owned(), ids)
    }))
}

impl LaunchInstructions {
    pub(super) fn prepare(
        db: &EmbeddedDb,
        settings: &Value,
        thread_id: &str,
        payload: &Value,
        repositories: Option<String>,
        include_memory: bool,
    ) -> Result<Option<Self>, String> {
        // A launch that cannot tell the agent what the chat shows must not run.
        let history = super::inherited_history::owed_history(db, thread_id)?;
        let inherited_history = history.is_some();
        let pending_memory = if include_memory {
            prepare_launch_memory(db, settings, thread_id, &payload["projectLocation"])
                .unwrap_or_else(|error| {
                    eprintln!("memory launch instructions skipped: {error}");
                    None
                })
        } else {
            None
        };
        let text = [
            history,
            payload["initialInstructions"].as_str().map(str::to_owned),
            repositories,
        ]
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
        Ok(
            (!text.is_empty() || pending_memory.is_some()).then(|| Self {
                text,
                memory_ids: Vec::new(),
                pending_memory,
                inherited_history,
            }),
        )
    }
}

/// An advertised provider command must reach the provider unprefixed.
fn invokes_command(prompt: &str, commands: Option<&Value>) -> bool {
    let Some(token) = prompt
        .trim_start()
        .strip_prefix('/')
        .and_then(|rest| rest.split_whitespace().next())
    else {
        return false;
    };
    commands
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|command| {
            command["section"] != "skills"
                && command["id"]
                    .as_str()
                    .is_some_and(|id| id.trim_start_matches('/') == token)
        })
}

/// Whether the host may put context in front of this turn's prompt. The session
/// is asked first and always, as it may keep the prompt as the user wrote it.
fn takes_context(
    handle: &dyn ProviderSessionHandle,
    turn_id: &str,
    prompt: &str,
    commands: Option<&Value>,
) -> bool {
    handle.accepts_turn_context(turn_id, prompt) && !invokes_command(prompt, commands)
}

/// Whether an event shows the agent at work on the prompt it was given. A
/// queued prompt can still be refused, for a missing sign-in say.
fn answers_prompt(event: &Value) -> bool {
    match event["type"].as_str() {
        Some("request.opened") => true,
        Some("item.started") => event["itemType"]
            .as_str()
            .is_some_and(|kind| !matches!(kind, "user_message" | "error" | "goal")),
        Some("turn.completed") => completes_prompt(event["state"].as_str()),
        _ => false,
    }
}

fn completes_prompt(state: Option<&str>) -> bool {
    !matches!(state, Some("failed" | "cancelled" | "interrupted"))
}

impl LiveThreadSession {
    /// The owed instructions, once `event` proves the agent has them.
    pub(super) fn instructions_delivered_by(
        &mut self,
        event: &Value,
    ) -> Option<LaunchInstructions> {
        let turn = self.launch_instructions_turn.as_deref()?;
        if event["turnId"].as_str().is_some_and(|id| id != turn) || !answers_prompt(event) {
            return None;
        }
        self.take_delivered_instructions()
    }

    /// The same for a turn's end that arrives without an event.
    pub(super) fn instructions_delivered_by_end(
        &mut self,
        turn_id: &str,
        state: Option<&str>,
    ) -> Option<LaunchInstructions> {
        if self.launch_instructions_turn.as_deref() != Some(turn_id) || !completes_prompt(state) {
            return None;
        }
        self.take_delivered_instructions()
    }

    fn take_delivered_instructions(&mut self) -> Option<LaunchInstructions> {
        self.launch_instructions_turn = None;
        self.launch_instructions.take()
    }
}

/// Whether a turn with `config` reaches the Crossagents tools.
pub(super) fn crossagents_attached(
    session: &LiveThreadSession,
    lane: RuntimeLane,
    config: &Value,
) -> bool {
    // These lanes attach MCP servers again for each turn.
    let per_turn = matches!(
        lane,
        RuntimeLane::OpenCodeHttpSse | RuntimeLane::ClaudeStreamJson | RuntimeLane::NodeSidecar
    );
    config["crossagentMcp"] == true
        && !session
            .disabled_built_in_mcp_servers
            .iter()
            .any(|id| id == "crossagents")
        && (per_turn || session.crossagent_access.is_some())
}

impl ThreadSessionInner {
    fn advertised_commands(&self, thread_id: &str) -> Option<Value> {
        lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .and_then(|session| session.slash_commands.clone())
    }

    /// Whether the host may add its own text to this prompt: not when it runs
    /// as a command, which would read it as arguments.
    pub(super) fn takes_host_text(
        &self,
        thread_id: &str,
        handle: &Arc<dyn ProviderSessionHandle>,
        turn_id: &str,
        prompt: &str,
    ) -> bool {
        let commands = self.advertised_commands(thread_id);
        takes_context(handle.as_ref(), turn_id, prompt, commands.as_ref())
    }

    /// The client context a turn keeps.
    pub(super) fn turn_client_context<'a>(
        &self,
        thread_id: &str,
        handle: &Arc<dyn ProviderSessionHandle>,
        turn_id: &str,
        prompt: &str,
        context: Option<&'a Value>,
    ) -> Option<&'a Value> {
        context.filter(|_| self.takes_host_text(thread_id, handle, turn_id, prompt))
    }

    /// The crew text this turn owes the lead.
    pub(super) fn owed_crew_brief(
        &self,
        thread_id: &str,
        handle: &Arc<dyn ProviderSessionHandle>,
        config: &Value,
    ) -> Option<CrewBrief> {
        let lane = handle.lane();
        let state = lock_unpoisoned(&self.state);
        let session = state.sessions.get(thread_id)?;
        let attached = crossagents_attached(session, lane, config);
        self.crew_briefs
            .owed(thread_id, &session.agent_kind, config, attached)
    }

    /// The reminder this prompt owes a lead that edited files itself.
    fn owed_edit_reminder(
        &self,
        thread_id: &str,
        handle: &Arc<dyn ProviderSessionHandle>,
        config: &Value,
    ) -> Option<super::crew_edits::Reminder> {
        let lane = handle.lane();
        let attached = lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .is_some_and(|session| crossagents_attached(session, lane, config));
        self.crew_edits.owed(thread_id, config, attached)
    }

    /// Submit a turn, carrying the session's owed instructions. They stay
    /// owed, and their notes unused, until the agent answers a prompt that
    /// carried them.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn start_structured_turn(
        &self,
        handle: &Arc<dyn ProviderSessionHandle>,
        thread_id: &str,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        let command = !self.takes_host_text(thread_id, handle, turn_id, prompt);
        // Resolve pending prompt-aware memory outside the session state lock,
        // verifying handle identity across both locks so a replacement session
        // or concurrent turn can never double-append memory context.
        let pending_memory = if command {
            None
        } else {
            lock_unpoisoned(&self.state)
                .sessions
                .get(thread_id)
                .filter(|session| {
                    session
                        .structured_handle
                        .as_ref()
                        .is_some_and(|current| Arc::ptr_eq(current, handle))
                })
                .and_then(|session| session.launch_instructions.as_ref())
                .and_then(|owed| owed.pending_memory.clone())
        };
        let rendered_memory = pending_memory.as_ref().and_then(|pending| {
            render_pending_memory(&self.db, thread_id, pending, prompt).unwrap_or_else(|error| {
                eprintln!("memory launch instructions skipped: {error}");
                None
            })
        });
        let owed = lock_unpoisoned(&self.state)
            .sessions
            .get_mut(thread_id)
            .filter(|session| {
                session
                    .structured_handle
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, handle))
            })
            .and_then(|session| {
                if command {
                    None
                } else {
                    if pending_memory.is_some()
                        && let Some(owed) = session.launch_instructions.as_mut()
                        && owed.pending_memory.take().is_some()
                    {
                        if let Some((memory_text, memory_ids)) = rendered_memory {
                            if !owed.text.is_empty() {
                                owed.text.push_str("\n\n");
                            }
                            owed.text.push_str(&memory_text);
                            owed.memory_ids = memory_ids;
                        }
                        if owed.text.is_empty() && !owed.inherited_history {
                            session.launch_instructions = None;
                        }
                    }
                    let owed = session.launch_instructions.clone();
                    // Before the submit: the agent may answer during it.
                    session.launch_instructions_turn = owed.is_some().then(|| turn_id.to_owned());
                    owed
                }
            });
        // Read for every turn, so the model sees the app's latest state.
        let app_context = (!command)
            .then(|| self.app_model_context(thread_id))
            .flatten();
        let crew = (!command)
            .then(|| self.owed_crew_brief(thread_id, handle, config))
            .flatten();
        let reminder = (!command)
            .then(|| self.owed_edit_reminder(thread_id, handle, config))
            .flatten();
        let blocks: Vec<&str> = owed
            .as_ref()
            .map(|owed| owed.text.as_str())
            .into_iter()
            .chain(app_context.as_deref())
            .chain(crew.as_ref().map(|crew| crew.text.as_str()))
            .chain(reminder.as_ref().and_then(|owed| owed.text.as_deref()))
            .collect();
        if blocks.is_empty() {
            self.submit_structured_turn(handle, thread_id, turn_id, prompt, config, segments)?;
        } else {
            let prefix = format!("{}\n\n", blocks.join("\n\n"));
            // Some providers rebuild the text from the segments.
            let segments = segments.cloned().map(|mut segments| {
                if let Some(list) = segments.as_array_mut() {
                    list.insert(0, json!({ "kind": "text", "content": prefix }));
                }
                segments
            });
            self.submit_structured_turn(
                handle,
                thread_id,
                turn_id,
                &format!("{prefix}{prompt}"),
                config,
                segments.as_ref(),
            )?;
        }
        if let Some(crew) = crew {
            self.crew_briefs.delivered(thread_id, crew);
        }
        if let Some(reminder) = reminder {
            self.crew_edits.delivered(thread_id, &reminder);
        }
        Ok(())
    }

    /// Record that the agent has the history and notes it was owed.
    pub(super) fn acknowledge_launch_instructions(
        &self,
        thread_id: &str,
        owed: &LaunchInstructions,
    ) {
        if owed.inherited_history
            && let Err(error) = self.db.execute_op(
                "acknowledge_thread_fork_initial_instructions",
                &json!({ "threadId": thread_id }),
            )
        {
            eprintln!(
                "inherited history was not marked delivered: {}",
                error.message
            );
        }
        if !owed.memory_ids.is_empty()
            && let Err(error) = self.db.execute_op(
                "touch_memory_entries",
                &json!({ "ids": owed.memory_ids, "at": now_iso() }),
            )
        {
            eprintln!("memory usage was not recorded: {}", error.message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A session with one command of its own, which keeps what it was asked.
    #[derive(Default)]
    struct OwnCommand {
        asked: std::sync::Mutex<Vec<String>>,
    }

    impl ProviderSessionHandle for OwnCommand {
        fn accepts_turn_context(&self, turn_id: &str, prompt: &str) -> bool {
            lock_unpoisoned(&self.asked).push(format!("{turn_id}:{prompt}"));
            prompt != "/mine"
        }
        fn provider_id(&self) -> &str {
            "test"
        }
        fn thread_id(&self) -> &str {
            "t"
        }
        fn session_id(&self) -> Option<String> {
            None
        }
        fn lane(&self) -> RuntimeLane {
            RuntimeLane::Acp
        }
        fn send_prompt(&self, _turn_id: &str, _prompt: &str) -> Result<(), String> {
            Ok(())
        }
        fn cancel(&self) -> Result<(), String> {
            Ok(())
        }
        fn respond_server_request(&self, _id: &str, _response: Value) -> Result<(), String> {
            Ok(())
        }
        fn close(&self) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn nothing_goes_before_a_command_of_the_session() {
        let session = OwnCommand::default();
        let advertised = json!([{"id":"listed"}, {"id":"skill", "section":"skills"}]);
        let takes = |prompt| takes_context(&session, "turn", prompt, Some(&advertised));
        assert!(!takes("/mine"));
        assert!(!takes("/listed now"));
        assert!(takes("/skill"));
        assert!(takes("hello"));
        // Asked about every prompt, an advertised command's included.
        assert_eq!(lock_unpoisoned(&session.asked).len(), 4);
    }
}
