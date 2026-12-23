//! Instructions a structured session owes its first turn: the history a fork
//! inherited, the client's launch instructions and the user's saved memory
//! notes. They reach the provider only, never the transcript.

use super::*;
use crate::host_memory::{self, MemorySettings};

#[derive(Clone)]
pub(super) struct LaunchInstructions {
    text: String,
    memory_ids: Vec<String>,
    inherited_history: bool,
}

/// Saved notes for this launch and their ids. Incognito threads get none.
fn launch_memory(
    db: &EmbeddedDb,
    settings: &Value,
    thread_id: &str,
    location: &Value,
) -> Result<Option<(String, Vec<String>)>, String> {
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
    let mut request = json!({
        "sessionTokenBudget": settings.session_token_budget,
        "suppressNative": settings.suppress_native,
        "nowMs": now_ms(),
    });
    if let Some(id) = &project_id {
        request["projectId"] = json!(id);
        request["repoKey"] = json!(host_memory::repo_key(db, id)?);
    }
    // The writer checks the project of a saved thread against the request.
    if !thread.is_null() {
        request["threadId"] = json!(thread_id);
    }
    let rendered = op("read_launch_memory", &request)?;
    Ok(rendered["prompt"].as_str().map(|prompt| {
        let ids = rendered["entryIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|id| id.as_str().map(str::to_owned))
            .collect();
        (prompt.to_owned(), ids)
    }))
}

impl LaunchInstructions {
    pub(super) fn prepare(
        db: &EmbeddedDb,
        settings: &Value,
        thread_id: &str,
        payload: &Value,
    ) -> Result<Option<Self>, String> {
        // A launch that cannot tell the agent what the chat shows must not run.
        let history = super::inherited_history::owed_history(db, thread_id)?;
        let inherited_history = history.is_some();
        let memory = launch_memory(db, settings, thread_id, &payload["projectLocation"])
            .unwrap_or_else(|error| {
                eprintln!("memory launch instructions skipped: {error}");
                None
            });
        let (memory_text, memory_ids) = memory.unzip();
        let text = [
            history,
            payload["initialInstructions"].as_str().map(str::to_owned),
            memory_text,
        ]
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
        Ok((!text.is_empty()).then(|| Self {
            text,
            memory_ids: memory_ids.unwrap_or_default(),
            inherited_history,
        }))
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

impl ThreadSessionInner {
    /// Submit a turn, carrying the session's owed instructions once. They stay
    /// owed, and their notes unused, until the provider accepts a prompt.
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
        let (owed, command) =
            lock_unpoisoned(&self.state)
                .sessions
                .get(thread_id)
                .map_or((None, false), |session| {
                    if invokes_command(prompt, session.slash_commands.as_ref()) {
                        (None, true)
                    } else {
                        (session.launch_instructions.clone(), false)
                    }
                });
        // Read for every turn, so the model sees the app's latest state.
        let app_context = (!command)
            .then(|| self.app_model_context(thread_id))
            .flatten();
        let blocks: Vec<&str> = owed
            .as_ref()
            .map(|owed| owed.text.as_str())
            .into_iter()
            .chain(app_context.as_deref())
            .collect();
        if blocks.is_empty() {
            return self
                .submit_structured_turn(handle, thread_id, turn_id, prompt, config, segments);
        }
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
        let Some(owed) = owed else {
            return Ok(());
        };
        if let Some(session) = lock_unpoisoned(&self.state).sessions.get_mut(thread_id) {
            session.launch_instructions = None;
        }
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
        Ok(())
    }
}
