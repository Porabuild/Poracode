//! `create_thread`: a real app thread, started the way the composer starts one.

use std::path::Path;

use serde_json::{Map, Value, json};

use super::host::{arg, object, text};
use super::*;
use crate::db::HOME_PROJECT_ID;
use crate::durable::thread_titles::UntitledThread;
use crate::native_supervisor::thread_folders::ThreadFolder;

mod config;
mod worktree;

use config::{LaunchRequest, launch_defaults};
pub(crate) use worktree::{generate_worktree_branch, implicit_base};

const PROMPT_MAX: u64 = 50_000;
const TITLE_MAX: u64 = 200;

/// The checkout a new thread starts in.
#[derive(Default)]
pub(super) struct LaunchCheckout {
    path: Option<String>,
    branch: Option<String>,
    /// Set when this call made the worktree, with whether it made the branch.
    created: Option<bool>,
    changes_transferred: Option<bool>,
    /// Set when the worktree holds several repositories.
    folder: Option<ThreadFolder>,
}

impl AppControlsMcpServer {
    pub(super) fn thread_launch_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        (name == "create_thread").then(|| self.create_thread(args, identity))
    }

    fn create_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let prompt = arg(args, "prompt").trim();
        let segments = launch_segments(&args["segments"], prompt)?;
        if prompt.is_empty() && segments.is_empty() {
            return Err("Provide a prompt or sendable content in segments.".to_owned());
        }
        worktree::check_checkout_mode(args)?;
        let project_id = arg(args, "projectId");
        let home = project_id == HOME_PROJECT_ID;
        let uses_worktree = args.get("existingWorktreePath").is_some()
            || args.get("worktreeBranch").is_some()
            || args["worktreeIsNewBranch"] == true
            || args.get("repositories").is_some();
        if home && uses_worktree {
            return Err("The Home project has no worktrees. Choose a Git project.".to_owned());
        }
        if !home && args.get("workspaceId").is_some() {
            return Err(
                "workspaceId applies to Home threads. File a project with update_project."
                    .to_owned(),
            );
        }
        let workspace = match args["workspaceId"].as_str() {
            _ if !home => None,
            Some(requested) => Some(self.require_workspace(requested.trim())?),
            None => self.caller_workspace(identity)?,
        };

        let caller = self.caller_thread(identity)?.unwrap_or_default();
        let requested = &args["config"];
        let inherit =
            |key: &str, value: &Value| value.as_str().unwrap_or(arg(&caller, key)).to_owned();
        let agent_kind = inherit("agentKind", &args["agentKind"]);
        let model = requested["model"]
            .as_str()
            .or_else(|| caller["config"]["model"].as_str())
            .unwrap_or_default();
        if agent_kind.is_empty() || model.is_empty() {
            return Err(
                "Provide agentKind and config.model when they cannot be inherited from the calling thread."
                    .to_owned(),
            );
        }
        let mode = args["presentationMode"].as_str();
        let inherited_variant = (caller["agentKind"] == agent_kind.as_str()
            && mode.is_none_or(|mode| caller["presentationMode"] == mode))
        .then(|| caller["config"]["runtimeVariant"].as_str())
        .flatten();
        let mut selection = match requested.as_object() {
            Some(requested) => requested.clone(),
            None => ["effort", "fast"]
                .into_iter()
                .filter_map(|key| {
                    let value = caller["config"].get(key)?;
                    Some((key.to_owned(), value.clone()))
                })
                .collect(),
        };
        selection.insert("model".to_owned(), json!(model));
        if let Some(variant) = inherited_variant
            && !selection.contains_key("runtimeVariant")
        {
            selection.insert("runtimeVariant".to_owned(), json!(variant));
        }

        // A config, or a runtime variant carried over from the caller, is a
        // chosen setup. Without either nobody has chosen how approvals are
        // answered, so the turn must not stop to ask.
        let unattended = requested.is_null() && !selection.contains_key("runtimeVariant");
        let project = if home {
            self.db.ensure_home_project(&self.events)?
        } else {
            self.require_project(project_id)?
        };
        let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
        let request = LaunchRequest {
            agent_kind: &agent_kind,
            mode,
            unattended,
            selection,
        };
        let plugin_defaults = self.check_overrides(&project, &settings, requested)?;
        let parent = (caller["projectId"] == project["id"])
            .then(|| {
                caller["worktreePath"]
                    .as_str()
                    .filter(|path| !path.is_empty())
            })
            .flatten();
        let checkout = self.prepare_launch_checkout(&project, &settings, args, parent)?;
        let launched = self.launch_thread(&LaunchPlan {
            project: &project,
            settings: &settings,
            plugin_defaults,
            checkout: &checkout,
            request,
            args,
            prompt,
            segments: &segments,
            workspace,
        });
        match launched {
            Ok(mut result) => {
                let native = self.native_supervisor.as_ref().and_then(Weak::upgrade);
                if let (Some(folder), Some(native)) = (&checkout.folder, native) {
                    let kept = native.take_changes_from_sources(folder);
                    if !kept.is_empty() {
                        result["changesKeptIn"] = json!(kept);
                    }
                }
                Ok(result)
            }
            Err(LaunchFailure::Refused(error)) => {
                Err(self.remove_launch_worktree(&project, &checkout, error))
            }
            // The agent may be running there, so nothing is removed.
            Err(LaunchFailure::Uncertain(error)) => Err(error),
        }
    }

    /// Refuses unknown MCP servers and plugins, and returns the built-in tool
    /// switches that a chosen tool plugin stands for.
    fn check_overrides(
        &self,
        project: &Value,
        settings: &Value,
        config: &Value,
    ) -> Result<Vec<(String, bool)>, String> {
        let known = |id: &str| {
            [&settings["mcpServers"], &project["mcpServers"]]
                .into_iter()
                .filter_map(Value::as_array)
                .flatten()
                .any(|server| server["id"] == id)
        };
        for id in config["mcpServerOverrides"]
            .as_object()
            .into_iter()
            .flat_map(Map::keys)
        {
            if !known(id) {
                return Err(format!("Unknown MCP server id: {id}"));
            }
        }
        let Some(overrides) = config["pluginOverrides"].as_object() else {
            return Ok(Vec::new());
        };
        if overrides.is_empty() {
            return Ok(Vec::new());
        }
        let listed = self.call_supervisor(
            "listPlugins",
            json!({ "projectLocation": project["location"] }),
        )?;
        let mut defaults = Vec::new();
        for (name, enabled) in overrides {
            let plugin = listed["plugins"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|plugin| plugin["name"] == name.as_str());
            let Some(plugin) = plugin.filter(|plugin| {
                super::plugins::is_installed(plugin, &settings["installedPlugins"])
            }) else {
                return Err(format!("Plugin is not installed: {name}"));
            };
            if plugin["source"] == "bundled"
                && plugin["mcpServers"].as_array().is_none_or(Vec::is_empty)
            {
                let ids = plugin["poracode"]["builtInMcpServerIds"].as_array();
                for id in ids.into_iter().flatten().filter_map(Value::as_str) {
                    defaults.push((id.to_owned(), enabled == &json!(true)));
                }
            }
        }
        Ok(defaults)
    }

    fn launch_thread(&self, plan: &LaunchPlan<'_>) -> Result<Value, LaunchFailure> {
        let refused = LaunchFailure::Refused;
        let LaunchPlan {
            project,
            checkout,
            args,
            prompt,
            segments,
            request,
            ..
        } = plan;
        let location = crate::worktree_location::thread_location(
            &project["location"],
            &json!({ "worktreePath": checkout.path }),
        );
        let distros: Vec<&Value> = location.get("distro").into_iter().collect();
        // A status lookup that fails must not block a launch the UI would try.
        let statuses = self
            .call_supervisor("getAgentStatuses", json!({ "wslDistros": distros }))
            .unwrap_or_default();
        let (mode, config) = launch_defaults(
            &statuses,
            &location,
            plan.settings,
            &plan.plugin_defaults,
            request,
        )
        .map_err(refused)?;
        let custom = arg(args, "title").trim();
        let untitled = custom.is_empty();
        let title = if untitled {
            derived_title(&statuses, &location, request.agent_kind, prompt, segments)
        } else {
            custom.to_owned()
        };

        // The waits above leave time for the user to remove or move the project.
        let current = self.require_project(arg(project, "id")).map_err(refused)?;
        if current["location"] != project["location"] {
            return Err(refused(
                "The project moved while the thread was being prepared. Try again.".to_owned(),
            ));
        }

        let id = uuid::Uuid::new_v4().to_string();
        let now = poracode_hostdb_writer::writer::now_iso();
        let mut thread = json!({
            "id": id,
            "projectId": project["id"],
            "title": title,
            "agentKind": request.agent_kind,
            "config": config,
            "status": "launching",
            "attention": "none",
            "canResumeWithConfig": false,
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": mode,
            "threadStatusSource": "server",
            "createdAt": now,
            "updatedAt": now,
            "activeTurnStartedAt": now,
        });
        let optional = [
            ("workspaceId", json!(plan.workspace)),
            ("agentInstanceId", args["agentInstanceId"].clone()),
            ("worktreePath", json!(checkout.path)),
            ("worktreeBranch", json!(checkout.branch)),
            ("prNumber", args["prNumber"].clone()),
        ];
        for (key, value) in optional {
            if !value.is_null() {
                thread[key] = value;
            }
        }
        self.db
            .upsert_thread(
                &thread,
                super::thread_lifecycle::newest_sort_order(),
                &self.events,
            )
            .map_err(refused)?;
        self.publish_threads_changed(&[&id]);
        if untitled && let Some(durable) = self.durable.as_ref().and_then(Weak::upgrade) {
            durable.generate_thread_title(UntitledThread {
                id: &id,
                title: &title,
                agent_kind: request.agent_kind,
                location: &location,
                prompt,
                segments: &json!(segments),
            });
        }

        let mut launch = json!({
            "threadId": id,
            "projectId": project["id"],
            "projectLocation": location,
            "agentKind": request.agent_kind,
            "config": thread["config"],
            "prompt": prompt,
            "presentationMode": mode,
            "initialSize": args.get("initialSize").cloned()
                .unwrap_or_else(|| json!({ "cols": 120, "rows": 30 })),
        });
        if !segments.is_empty() {
            launch["segments"] = json!(segments);
        }
        if let Some(instance) = args.get("agentInstanceId") {
            launch["agentInstanceId"] = instance.clone();
        }
        if let Err(error) = self.call_supervisor("startThread", launch) {
            // Only a separate supervisor process can lose the reply to a launch
            // that went through.
            if self.supervisor_bridge.is_some() {
                return Err(LaunchFailure::Uncertain(format!(
                    "Launch outcome is uncertain for thread {id}. Check get_thread before retrying. {error}"
                )));
            }
            return Err(refused(self.discard_unstarted_thread(&id, error)));
        }

        let mut result = json!({ "threadId": id, "title": title, "projectId": project["id"] });
        if let Some(path) = &checkout.path {
            result["worktreePath"] = json!(path);
        }
        if let Some(branch) = &checkout.branch {
            result["branch"] = json!(branch);
        }
        if let Some(moved) = checkout.changes_transferred {
            result["changesTransferred"] = json!(moved);
        }
        if checkout.created.is_some()
            && let Err(error) = self.run_checkout_setup(project, checkout)
        {
            result["setupError"] = json!(error);
        }
        Ok(result)
    }

    /// Removes the row of a thread that never started. A session may have
    /// opened before the prompt was refused.
    pub(super) fn discard_unstarted_thread(&self, id: &str, error: String) -> String {
        let closed = self.call_supervisor("closeThread", json!({ "threadId": id }));
        match self.db.delete_thread(id, &self.events) {
            Ok(_) => {
                self.publish_threads_changed(&[id]);
                match closed {
                    Ok(_) => error,
                    Err(close) => format!("{error} Its session could not be closed: {close}"),
                }
            }
            Err(delete) => {
                format!("{error} The unstarted thread {id} could not be removed: {delete}")
            }
        }
    }
}

pub(super) struct LaunchPlan<'a> {
    project: &'a Value,
    settings: &'a Value,
    plugin_defaults: Vec<(String, bool)>,
    checkout: &'a LaunchCheckout,
    request: LaunchRequest<'a>,
    args: &'a Value,
    prompt: &'a str,
    segments: &'a [Value],
    workspace: Option<String>,
}

enum LaunchFailure {
    Refused(String),
    Uncertain(String),
}

/// Attachments must name files on this host. The runtime sends the segments as
/// the message, so the prompt follows them when they carry no text of their own.
pub(super) fn launch_segments(input: &Value, prompt: &str) -> Result<Vec<Value>, String> {
    let mut segments = Vec::new();
    for segment in input.as_array().into_iter().flatten() {
        let mut segment = segment.clone();
        if segment["kind"] == "attachment" {
            let path = Path::new(arg(&segment, "path"));
            if !path.is_absolute() || !path.is_file() {
                return Err(format!(
                    "Attachment must be an absolute path to a file on this host: {}",
                    path.display()
                ));
            }
            if segment.get("mimeType").is_none()
                && let Some(mime) = crate::local_image::mime_for_path(path)
            {
                segment["mimeType"] = json!(mime);
            }
        }
        segments.push(segment);
    }
    let has_text = segments
        .iter()
        .any(|segment| segment["kind"] == "text" && !arg(segment, "content").trim().is_empty());
    if !segments.is_empty() && !prompt.is_empty() && !has_text {
        segments.push(json!({ "kind": "text", "content": prompt }));
    }
    Ok(segments)
}

fn derived_title(
    statuses: &Value,
    location: &Value,
    agent_kind: &str,
    prompt: &str,
    segments: &[Value],
) -> String {
    use crate::thread_title::{make_thread_title, strip_title_command, title_prompt};
    let prompt = title_prompt(prompt, &json!(segments));
    let commands = crate::durable::agent_status(statuses, location, agent_kind)
        .map(|status| status["capabilities"]["threadTitleCommands"].clone())
        .unwrap_or_default();
    let title = make_thread_title(strip_title_command(&prompt, &commands));
    if title.is_empty() {
        "New thread".to_owned()
    } else {
        title
    }
}

/// JSON schema for the canonical thread mode enum (`agent | plan | autopilot`).
pub(super) fn thread_mode_schema() -> Value {
    json!({
        "type": "string",
        "enum": poracode_hostdb_writer::reader::VALID_THREAD_MODES,
    })
}

/// Minimal composer config schema for tools that accept an arbitrary thread
/// config object while still enforcing required `model` and canonical `mode`.
pub(super) fn minimal_thread_config_schema() -> Value {
    json!({
        "type": "object",
        "required": ["model"],
        "properties": {
            "model": { "type": "string" },
            "mode": thread_mode_schema(),
        },
    })
}

/// The composer's launch choices, as a tool argument.
pub(super) fn composer_config_schema() -> Value {
    let boolean = || json!({ "type": "boolean" });
    let strings = || json!({ "type": "object" });
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["model"],
        "properties": {
            "model": text(),
            "runtimeVariant": text(),
            "effort": { "type": "string" },
            "contextSize": { "type": "string" },
            "fast": boolean(),
            "thinking": boolean(),
            "workflows": boolean(),
            "selectionBinding": strings(),
            "crew": { "type": ["object", "null"] },
            "mode": thread_mode_schema(),
            "approvalPolicy": { "type": "string" },
            "approvalsReviewer": { "type": "string" },
            "sandboxMode": { "type": "string" },
            "browserMcp": boolean(),
            "crossagentMcp": boolean(),
            "computerUse": boolean(),
            "chromeMcp": boolean(),
            "mcpServerOverrides": { "type":"object", "additionalProperties": boolean() },
            "pluginOverrides": { "type":"object", "additionalProperties": boolean() },
            "executionEnvironment": strings(),
        },
        "description": "Composer launch config (model, effort, MCP/plugin overrides, etc.).",
    })
}

pub(super) fn initial_size_schema() -> Value {
    object(
        &["cols", "rows"],
        json!({
            "cols": { "type": "integer", "minimum": 20, "maximum": 400 },
            "rows": { "type": "integer", "minimum": 5, "maximum": 200 },
        }),
    )
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let boolean = || json!({ "type": "boolean" });
    let config = composer_config_schema();
    let schema = object(
        &["projectId", "prompt"],
        json!({
            "projectId": text(),
            "prompt": { "type": "string", "maxLength": PROMPT_MAX },
            "title": { "type": "string", "minLength": 1, "maxLength": TITLE_MAX },
            "agentKind": text(),
            "agentInstanceId": text(),
            "config": config,
            "presentationMode": { "type": "string", "enum": ["gui", "terminal"] },
            "initialSize": initial_size_schema(),
            "segments": { "type": "array", "items": { "type": "object" } },
            "workspaceId": text(),
            "prNumber": { "type": "integer", "minimum": 1 },
            "existingWorktreePath": text(),
            "worktreeBranch": text(),
            "worktreeBaseBranch": text(),
            "worktreeIsNewBranch": boolean(),
            "worktreeTransferUncommitted": boolean(),
            "repositories": super::thread_lifecycle::repositories_schema(),
        }),
    );
    vec![tool(
        "create_thread",
        "threads",
        "Create and launch a separate top-level Poracode thread in the sidebar when requested. For in-chat subagents or reviews, use Crossagents spawn_agent by default and do not fall back to create_thread if a Crossagents provider or model is unavailable. Pass config and presentationMode (gui or terminal), optional worktree fields (worktreeIsNewBranch or existingWorktreePath from list_worktrees), repositories for a new worktree of a project with several repositories (omitted, it gets the ones of the calling thread, else the project's last choice), and segments for attachments/mentions. Inherits caller agent/model when omitted.",
        false,
        true,
        schema,
    )]
}

#[cfg(test)]
mod tests;
