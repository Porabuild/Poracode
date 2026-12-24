//! What a composer message asks OpenCode to do: the slash commands the server
//! offers, the attachments and skills a prompt carries, and which of the user
//! messages the server reports this host has sent itself.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeClientError};

use super::acp_content::{file_uri, is_windows_absolute, mime_for};
use super::*;

/// How long discovery waits for the server to activate its plugins.
const ACTIVATION_TIMEOUT: Duration = Duration::from_secs(60);
const CATALOG_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a slash message waits for a discovery that is still running.
const DISCOVERY_WAIT: Duration = Duration::from_secs(105);
const POLL: Duration = Duration::from_millis(100);

/// The extensions of source and text files the server can read as text.
const TEXT_EXTENSIONS: &[&str] = &[
    "bash", "c", "cc", "conf", "cpp", "cs", "css", "csv", "cxx", "diff", "env", "go", "graphql",
    "h", "hpp", "html", "java", "js", "jsx", "kt", "log", "lua", "markdown", "mjs", "patch", "php",
    "ps1", "py", "rb", "rs", "scss", "sh", "sql", "svelte", "swift", "toml", "ts", "tsx", "txt",
    "vue", "xml", "yaml", "yml", "zsh",
];

fn entries(response: Option<&Value>) -> impl Iterator<Item = &Value> {
    response
        .and_then(|response| response["data"].as_array())
        .into_iter()
        .flatten()
}

fn described(mut command: Value, entry: &Value) -> Value {
    if let Some(description) = entry["description"]
        .as_str()
        .filter(|text| !text.is_empty())
    {
        command["description"] = json!(description);
    }
    command
}

/// The slash commands of a directory, from the server's command, skill and
/// agent listings. `directory` tells project skills from global ones.
pub(crate) fn slash_commands(
    commands: Option<&Value>,
    skills: Option<&Value>,
    agents: Option<&Value>,
    directory: &str,
) -> Vec<Value> {
    let mut catalog: Vec<Value> = entries(commands)
        .filter_map(|entry| {
            let id = entry["name"].as_str()?.trim();
            (!id.is_empty()).then(|| described(json!({"id": id, "label": id}), entry))
        })
        .collect();
    if !catalog.iter().any(|command| command["id"] == "compact") {
        catalog.push(json!({"id": "compact", "label": "compact", "nativeAction": "compact"}));
    }
    let directory = directory.replace('\\', "/");
    let project = format!("{}/", directory.trim_end_matches('/'));
    catalog.extend(entries(skills).filter_map(|entry| {
        let id = entry["id"].as_str()?;
        let path = entry["path"]
            .as_str()
            .or_else(|| entry["location"].as_str())
            .unwrap_or_default()
            .replace('\\', "/");
        let scope = if !directory.is_empty() && path.starts_with(&project) {
            "project"
        } else {
            "global"
        };
        let command = json!({
            "id": format!("skill:{id}"),
            "label": entry["name"].as_str().unwrap_or(id),
            "section": "skills",
            "skillName": id,
            "skillInvocation": format!("/skill {id}"),
            "skillProvider": "opencode",
            "skillScope": scope,
        });
        Some(described(command, entry))
    }));
    catalog.extend(entries(agents).filter_map(|entry| {
        let id = entry["id"].as_str()?;
        if entry["hidden"] == true || entry["mode"] == "subagent" {
            return None;
        }
        let name = format!("{AGENT_NAMESPACE}{id}");
        let command = json!({"id": name, "nativeAction": "agent", "label": name});
        Some(described(command, entry))
    }));
    catalog
}

/// Listed agents are commands under this prefix, so their names hold a `/`.
pub(super) const AGENT_NAMESPACE: &str = "agent/";

/// The catalog of one chat's server, and the sends it has yet to report back.
#[derive(Default)]
pub(super) struct OpenCodeCommands {
    /// `None` until discovery ends; empty when it failed.
    catalog: Mutex<Option<Arc<Vec<Value>>>>,
    discovered: Condvar,
    stopped: AtomicBool,
    /// Prompts sent whose user message the server has not reported yet.
    unreported: AtomicUsize,
}

impl OpenCodeCommands {
    /// Reads the catalog on a thread of its own and publishes it. The thread
    /// ends soon after [`Self::stop`].
    pub(super) fn discover(
        self: &Arc<Self>,
        client: &OpenCodeClient,
        directory: &str,
        sink: &Arc<dyn ProviderEventSink>,
    ) -> Option<JoinHandle<()>> {
        let commands = Arc::clone(self);
        let client = client.clone().with_timeout(CATALOG_TIMEOUT);
        let directory = directory.to_owned();
        let sink = Arc::clone(sink);
        let worker = thread::Builder::new()
            .name("opencode-commands".to_owned())
            .spawn(move || commands.read(&client, &directory, sink.as_ref()));
        if let Err(error) = &worker {
            eprintln!("[opencode] command discovery did not start: {error}");
            self.finish(Vec::new());
        }
        worker.ok()
    }

    fn read(&self, client: &OpenCodeClient, directory: &str, sink: &dyn ProviderEventSink) {
        let stopped = || self.stopped.load(Ordering::Acquire);
        // The listings stay empty until the server's plugins are active.
        let deadline = Instant::now() + ACTIVATION_TIMEOUT;
        while !stopped()
            && !client.plugins_ready(directory).unwrap_or(false)
            && Instant::now() < deadline
        {
            thread::sleep(POLL);
        }
        if stopped() {
            return self.finish(Vec::new());
        }
        let listed = |result: Result<Value, OpenCodeClientError>| {
            result
                .inspect_err(|error| eprintln!("[opencode] command discovery failed: {error}"))
                .ok()
        };
        let commands = listed(client.list_commands(directory));
        let skills = listed(client.list_skills(directory));
        let agents = listed(client.list_agents(directory));
        if stopped() || (commands.is_none() && skills.is_none() && agents.is_none()) {
            return self.finish(Vec::new());
        }
        let catalog = slash_commands(
            commands.as_ref(),
            skills.as_ref(),
            agents.as_ref(),
            directory,
        );
        // Published first: the host must know a command before a turn runs it.
        sink.on_slash_commands(Value::Array(catalog.clone()));
        self.finish(catalog);
    }

    fn finish(&self, catalog: Vec<Value>) {
        *lock_unpoisoned(&self.catalog) = Some(Arc::new(catalog));
        self.discovered.notify_all();
    }

    /// The catalog, waiting up to `timeout` for discovery to end. Empty when it
    /// has not.
    pub(super) fn catalog(&self, timeout: Duration) -> Arc<Vec<Value>> {
        let deadline = Instant::now() + timeout;
        let mut catalog = lock_unpoisoned(&self.catalog);
        loop {
            if let Some(catalog) = catalog.as_ref() {
                return Arc::clone(catalog);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() || self.stopped.load(Ordering::Acquire) {
                return Arc::default();
            }
            catalog = self
                .discovered
                .wait_timeout(catalog, remaining.min(POLL))
                .unwrap_or_else(|error| error.into_inner())
                .0;
        }
    }

    /// The catalog a message is read against. Only a slash message can name a
    /// command, so nothing else waits for one.
    pub(super) fn catalog_for(&self, input: &OpenCodeInput) -> Arc<Vec<Value>> {
        let wait = if input.command_text.starts_with('/') {
            DISCOVERY_WAIT
        } else {
            Duration::ZERO
        };
        self.catalog(wait)
    }

    /// Whether `prompt`, past the files it mentions first, runs as a command.
    /// Text put ahead of it would turn it into a plain message. A skill is not
    /// one here: its message takes context like any other.
    pub(super) fn runs_as_command(&self, prompt: &str) -> bool {
        let mut text = prompt.trim_start();
        while text.starts_with('@') {
            text = text
                .split_once(char::is_whitespace)
                .map_or("", |(_, rest)| rest.trim_start());
        }
        slash(text).is_some_and(|(name, _)| {
            self.catalog(DISCOVERY_WAIT)
                .iter()
                .any(|command| command["id"] == name && command["section"] != "skills")
        })
    }

    pub(super) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.discovered.notify_all();
    }

    /// Sends what `request` asks for, to start a turn or to steer one.
    pub(super) fn send(
        &self,
        client: &OpenCodeClient,
        session_id: &str,
        request: &OpenCodeRequest<'_>,
        files: &[Value],
        steer: bool,
    ) -> Result<(), OpenCodeClientError> {
        // A compaction adds no user message.
        let reported = !matches!(request, OpenCodeRequest::Compact);
        if reported {
            // Counted before the request: the report can arrive first.
            self.unreported.fetch_add(1, Ordering::AcqRel);
        }
        let sent = match request {
            OpenCodeRequest::Compact => client.compact_session(session_id, steer),
            OpenCodeRequest::Command {
                name,
                arguments,
                skills,
            } => client
                .session_command_with_attachments(session_id, name, arguments, files, skills, steer)
                // Some commands answer only when their work ends, which can
                // outlast the request. The server has accepted them.
                .or_else(|error| match &error {
                    OpenCodeClientError::Io(io)
                        if matches!(
                            io.kind(),
                            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                        ) =>
                    {
                        Ok(())
                    }
                    _ => Err(error),
                }),
            OpenCodeRequest::Prompt { text, skills } => {
                client.send_prompt_with_attachments(session_id, text, files, skills, steer)
            }
        };
        // A refused request adds no message. Any other failure may have.
        if reported && matches!(sent, Err(OpenCodeClientError::HttpStatus { .. })) {
            self.consume_report();
        }
        sent
    }

    fn consume_report(&self) -> bool {
        self.unreported
            .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                count.checked_sub(1)
            })
            .is_ok()
    }

    /// Shows a user message the server queued that this host did not send, such
    /// as one a plugin injected. The host has already shown its own.
    pub(super) fn inbox_enqueued(
        &self,
        data: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let item = &data["item"];
        if item["type"] != "user" || self.consume_report() {
            return;
        }
        let text = item["payload"]["text"].as_str().unwrap_or_default();
        let content = if text.trim().is_empty() {
            json!([])
        } else {
            json!([{"kind": "text", "text": text}])
        };
        mapper.close_assistant(sink);
        mapper.close_reasoning(sink);
        let item_id = format!("user-{}", Uuid::new_v4());
        sink.on_runtime_event(json!({
            "type": "item.started", "threadId": mapper.thread_id, "itemId": item_id,
            "itemType": "user_message", "payload": {"content": content},
        }));
        sink.on_runtime_event(json!({
            "type": "item.completed", "threadId": mapper.thread_id, "itemId": item_id,
        }));
    }
}

/// The request a message turns into.
#[derive(Debug, PartialEq)]
pub(super) enum OpenCodeRequest<'a> {
    Compact,
    /// A command the server registered, which applies its own template.
    Command {
        name: &'a str,
        arguments: &'a str,
        skills: Vec<Value>,
    },
    Prompt {
        text: String,
        skills: Vec<Value>,
    },
}

/// One composer message as OpenCode takes it.
pub(super) struct OpenCodeInput {
    text: String,
    /// `text` without the leading mentions of files that travel as `files`,
    /// which is what a command and its arguments are read from.
    command_text: String,
    pub(super) files: Vec<Value>,
    skills: Vec<Value>,
}

/// `/name arguments`, split.
fn slash(text: &str) -> Option<(&str, &str)> {
    let rest = text.strip_prefix('/')?;
    let (name, arguments) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    (!name.is_empty()).then(|| (name, arguments.trim_start()))
}

/// The agent a `/agent/<id>` message switches to.
pub(super) fn agent_command<'a>(prompt: &'a str, catalog: &[Value]) -> Option<&'a str> {
    let agent = prompt
        .strip_prefix('/')?
        .strip_prefix(AGENT_NAMESPACE)?
        .trim_end();
    if agent.is_empty() || agent.contains(char::is_whitespace) {
        return None;
    }
    let id = format!("{AGENT_NAMESPACE}{agent}");
    catalog
        .iter()
        .any(|command| command["id"] == id.as_str() && command["nativeAction"] == "agent")
        .then_some(agent)
}

/// The attachments the server can read itself, each with the path its mention
/// in the prompt names. Anything it may not decode stays that mention.
pub(super) fn prompt_files(
    segments: Option<&Value>,
    cwd: &str,
    in_wsl: bool,
) -> Vec<(String, Value)> {
    segments
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|segment| matches!(segment["kind"].as_str(), Some("attachment" | "file")))
        .filter_map(|segment| {
            let path = segment["path"].as_str().filter(|path| !path.is_empty())?;
            // A server in a distribution cannot open a Windows path.
            if in_wsl && (is_windows_absolute(path) || path.starts_with('\\')) {
                return None;
            }
            let declared = segment["mimeType"]
                .as_str()
                .filter(|mime| !mime.is_empty() && *mime != "application/octet-stream");
            let mime = declared.unwrap_or_else(|| mime_for(path));
            let readable = ["image/", "audio/", "text/"]
                .iter()
                .any(|kind| mime.starts_with(kind))
                || matches!(mime, "application/json" | "application/pdf")
                || (declared.is_none() && is_text_path(path));
            if !readable {
                return None;
            }
            let absolute = if path.starts_with('/') || is_windows_absolute(path) {
                path.to_owned()
            } else {
                format!("{}/{path}", cwd.trim_end_matches(['/', '\\']))
            };
            let name = absolute.rsplit(['/', '\\']).next().unwrap_or_default();
            let file = json!({ "uri": file_uri(&absolute), "name": name });
            Some((path.to_owned(), file))
        })
        .collect()
}

fn is_text_path(path: &str) -> bool {
    let name = path.rsplit(['/', '\\']).next().unwrap_or_default();
    name.rsplit_once('.').is_some_and(|(_, extension)| {
        TEXT_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())
    })
}

impl OpenCodeInput {
    pub(super) fn new(prompt: &str, segments: Option<&Value>, cwd: &str, in_wsl: bool) -> Self {
        let (paths, files): (Vec<_>, Vec<_>) =
            prompt_files(segments, cwd, in_wsl).into_iter().unzip();
        let mut text = prompt.to_owned();
        let mut skills = Vec::new();
        let list = segments.and_then(Value::as_array);
        for (index, segment) in list.into_iter().flatten().enumerate() {
            if segment["kind"] != "skill" || segment["provider"] != "opencode" {
                continue;
            }
            let Some(name) = segment["name"].as_str().filter(|name| !name.is_empty()) else {
                continue;
            };
            skills.push(json!({"id": name}));
            let Some(invocation) = segment["invocation"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            // Text ahead of the chip may quote the same invocation.
            let quoted: usize = list
                .into_iter()
                .flatten()
                .take(index)
                .filter_map(|earlier| earlier["content"].as_str())
                .map(|content| content.matches(invocation).count())
                .sum();
            if let Some((start, _)) = text.match_indices(invocation).nth(quoted) {
                text.replace_range(start..start + invocation.len(), name);
            }
        }
        let mut command_text = text.trim();
        for path in &paths {
            if let Some(rest) = command_text
                .strip_prefix('@')
                .and_then(|rest| rest.strip_prefix(path.as_str()))
            {
                command_text = rest.trim_start();
            }
        }
        Self {
            command_text: command_text.to_owned(),
            text,
            files,
            skills,
        }
    }

    pub(super) fn request<'a>(&'a self, catalog: &[Value]) -> OpenCodeRequest<'a> {
        let prompt = || OpenCodeRequest::Prompt {
            text: self.text.clone(),
            skills: self.skills.clone(),
        };
        let Some((name, arguments)) = slash(&self.command_text) else {
            return prompt();
        };
        let named = |command: &&Value| command["id"] == name;
        if name == "compact"
            && arguments.is_empty()
            && catalog
                .iter()
                .filter(named)
                .any(|command| command["nativeAction"] == "compact")
        {
            return OpenCodeRequest::Compact;
        }
        if catalog
            .iter()
            .filter(named)
            .any(|command| command["section"] != "skills")
        {
            return OpenCodeRequest::Command {
                name,
                arguments,
                skills: self.skills.clone(),
            };
        }
        if name != "skill" {
            return prompt();
        }
        let (id, rest) = arguments
            .split_once(char::is_whitespace)
            .unwrap_or((arguments, ""));
        let Some(skill) = catalog.iter().find(|command| {
            command["section"] == "skills" && command["skillName"] == id && !id.is_empty()
        }) else {
            return prompt();
        };
        let rest = rest.trim_start();
        let mut skills = self.skills.clone();
        skills.push(json!({"id": id}));
        OpenCodeRequest::Prompt {
            text: if rest.is_empty() {
                skill["label"].as_str().unwrap_or(id)
            } else {
                rest
            }
            .to_owned(),
            skills,
        }
    }
}

#[cfg(test)]
#[path = "opencode_commands_tests.rs"]
mod tests;
