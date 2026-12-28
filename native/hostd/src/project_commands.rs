//! Project commands shared by the remote API and the app-controls MCP tools.
//!
//! Every caller goes through the same path, name, clone URL and patch checks,
//! and every write uses the narrow database operations. A project row is never
//! round-tripped, so an edit cannot reset its order or replace a stored secret
//! with the marker that clients see instead of it.

use std::cell::Cell;

use poracode_hostdb_writer::writer::now_iso;
use serde_json::{Map, Value, json};

use crate::app_controls::{contains_mcp_redaction, restore_redacted_mcp_transport};
use crate::command::Outcome;
pub use crate::command::{CommandError as ProjectCommandError, SupervisorCall};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::native_supervisor::wsl::parse_wsl_unc_path;

mod patch;
pub(crate) use patch::{parse_mcp_server, reserved_mcp_name, valid_mcp_name};
#[cfg(test)]
mod tests;

const MAX_NAME_UNITS: usize = 255;
const EXPERIMENT_REMOVAL_ATTEMPTS: usize = 3;

/// The affected row as stored. Callers that answer a client must drop the MCP
/// definitions first, since those can contain credentials.
#[derive(Debug, Default)]
pub struct ProjectCommandResult {
    pub project: Option<Value>,
    pub created: Option<bool>,
}

pub struct ProjectCommands<'a> {
    db: &'a EmbeddedDb,
    events: &'a EventBus,
    supervisor: &'a SupervisorCall<'a>,
    windows: bool,
    effect_started: Cell<bool>,
}

impl<'a> ProjectCommands<'a> {
    pub fn new(
        db: &'a EmbeddedDb,
        events: &'a EventBus,
        supervisor: &'a SupervisorCall<'a>,
    ) -> Self {
        Self {
            db,
            events,
            supervisor,
            windows: cfg!(windows),
            effect_started: Cell::new(false),
        }
    }

    /// Whether a failed command may still have changed something, so repeating
    /// it blindly is unsafe.
    pub fn effect_started(&self) -> bool {
        self.effect_started.get()
    }

    pub fn run(&self, command: &Value) -> Outcome<ProjectCommandResult> {
        match command["kind"].as_str().unwrap_or("") {
            "add-existing" => self.add_existing(command),
            "create" => self.create(command),
            "clone" => self.clone_repo(command),
            "update" => {
                let project = self.project(required(command, "projectId")?)?;
                self.update(&project, &command["patch"], None)
            }
            "relocate" => self.relocate(command),
            "remove" => self.remove(command),
            "reorder" => {
                let status = self.catalog_intent(json!({
                    "kind": "reorder-project",
                    "projectId": required(command, "projectId")?,
                    "targetProjectId": required(command, "targetProjectId")?,
                    "placement": required(command, "placement")?,
                }))?;
                if status.ends_with("missing") {
                    return Err(not_found());
                }
                Ok(ProjectCommandResult::default())
            }
            "set-workspace" => self.set_column(command, "project-workspace", "workspaceId"),
            "set-draft-config" => {
                poracode_hostdb_writer::reader::validate_optional_thread_mode(
                    &command["lastDraftConfig"],
                    "lastDraftConfig.mode",
                )
                .map_err(invalid)?;
                self.set_column(command, "project-draft", "lastDraftConfig")
            }
            other => Err(invalid(format!("Unsupported project command: {other}"))),
        }
    }

    fn op(&self, name: &str, input: &Value) -> Outcome<Value> {
        self.db
            .execute_op(name, input)
            .map_err(|error| ProjectCommandError::database(error.message))
    }

    fn project(&self, id: &str) -> Outcome<Value> {
        let project = self.op("read_project", &json!({ "id": id }))?;
        if project.is_null() {
            return Err(not_found());
        }
        Ok(project)
    }

    fn supervisor(&self, method: &str, payload: Value) -> Outcome<Value> {
        (self.supervisor)(method, payload).unwrap_or_else(|| {
            Err(ProjectCommandError::new(
                503,
                "supervisor_unavailable",
                "This host cannot run that project command.",
            ))
        })
    }

    fn location(&self, path: &str) -> Value {
        derive_location(path, self.windows)
    }

    fn catalog_intent(&self, intent: Value) -> Outcome<String> {
        let result = self
            .db
            .execute_op("catalog_intent_v2", &intent)
            .map_err(|error| invalid(error.message))?;
        Ok(result["status"].as_str().unwrap_or("").to_owned())
    }

    fn set_column(
        &self,
        command: &Value,
        intent: &str,
        field: &str,
    ) -> Outcome<ProjectCommandResult> {
        let id = required(command, "projectId")?;
        let mut input = json!({ "kind": intent, "projectId": id });
        input[field] = command[field].clone();
        if self.catalog_intent(input)?.ends_with("missing") {
            return Err(not_found());
        }
        self.effect_started.set(true);
        Ok(ProjectCommandResult {
            project: Some(self.project(id)?),
            created: None,
        })
    }

    fn add_existing(&self, command: &Value) -> Outcome<ProjectCommandResult> {
        let path = required(command, "path")?;
        validate_path(path, self.windows)?;
        let name = optional(command, "name")?;
        if let Some(name) = name {
            validate_name(name)?;
        }
        self.register(
            self.location(path),
            &name.map_or_else(|| default_name(path, self.windows), str::to_owned),
            name.is_some(),
            optional(command, "workspaceId")?,
        )
    }

    fn create(&self, command: &Value) -> Outcome<ProjectCommandResult> {
        let (parent, name) = self.target(command)?;
        let path = target_path(parent, name, &self.location(parent));
        std::fs::create_dir(&path).map_err(|error| {
            ProjectCommandError::new(
                400,
                "project_directory_failed",
                format!("Cannot create the project folder: {error}"),
            )
        })?;
        self.effect_started.set(true);
        self.register(self.location(&path), name, true, None)
    }

    fn clone_repo(&self, command: &Value) -> Outcome<ProjectCommandResult> {
        let (parent, name) = self.target(command)?;
        let source = &command["source"];
        match source["kind"].as_str() {
            Some("url") => validate_clone_url(required(source, "url")?)?,
            Some("github") => {
                required(source, "nameWithOwner")?;
            }
            _ => return Err(invalid("A clone source is required.")),
        }
        // A failed clone can leave a partial checkout behind.
        self.effect_started.set(true);
        let cloned = self.supervisor(
            "cloneRepo",
            json!({
                "parentLocation": self.location(parent),
                "name": name,
                "source": source,
            }),
        )?;
        let path = required(&cloned, "path")?;
        self.register(self.location(path), name, true, None)
    }

    fn target<'c>(&self, command: &'c Value) -> Outcome<(&'c str, &'c str)> {
        let parent = required(command, "parentPath")?;
        let name = required(command, "name")?;
        validate_path(parent, self.windows)?;
        validate_name(name)?;
        Ok((parent, name))
    }

    /// Registers a folder, or returns the project that already owns it with
    /// only the values the caller asked for changed.
    fn register(
        &self,
        location: Value,
        name: &str,
        explicit_name: bool,
        workspace: Option<&str>,
    ) -> Outcome<ProjectCommandResult> {
        let mut project = json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "name": name,
            "location": location,
            "createdAt": now_iso(),
        });
        if let Some(workspace) = workspace {
            project["workspaceId"] = json!(workspace);
        }
        // New projects sort above the existing ones.
        let order = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
            .map_or(0, |ms| -ms);
        let existing = self.op(
            "register_project",
            &json!({ "project": project, "sortOrder": order }),
        )?;
        if existing.is_null() {
            return Ok(ProjectCommandResult {
                project: Some(project),
                created: Some(true),
            });
        }
        let mut next = existing.clone();
        if explicit_name {
            next["name"] = json!(name);
        }
        if let Some(workspace) = workspace {
            next["workspaceId"] = json!(workspace);
        }
        Ok(ProjectCommandResult {
            created: Some(false),
            ..self.save(&existing, &next)?
        })
    }

    /// `workspace` is a separate argument because the remote patch cannot move
    /// a project between workspaces; that has its own command.
    pub fn update(
        &self,
        project: &Value,
        patch: &Value,
        workspace: Option<Value>,
    ) -> Outcome<ProjectCommandResult> {
        let mut next = patch::apply(project, patch)?;
        if let Some(workspace) = workspace {
            next["workspaceId"] = workspace;
        }
        self.save(project, &next)
    }

    /// Writes only the fields that differ, and only while they still hold the
    /// values this command read.
    fn save(&self, previous: &Value, next: &Value) -> Outcome<ProjectCommandResult> {
        let mut changes = Map::new();
        let keys = [previous, next]
            .into_iter()
            .filter_map(Value::as_object)
            .flat_map(Map::keys);
        for key in keys {
            if previous[key] != next[key] {
                changes.insert(
                    key.clone(),
                    json!({ "before": previous[key], "after": next[key] }),
                );
            }
        }
        let project = if changes.is_empty() {
            previous.clone()
        } else {
            self.db
                .execute_op(
                    "patch_project",
                    &json!({
                        "id": previous["id"],
                        "createdAt": previous["createdAt"],
                        "changes": changes,
                    }),
                )
                .map_err(|error| ProjectCommandError::new(409, "project_conflict", error.message))?
        };
        Ok(ProjectCommandResult {
            project: Some(project),
            created: None,
        })
    }

    fn relocate(&self, command: &Value) -> Outcome<ProjectCommandResult> {
        let path = required(command, "path")?;
        validate_path(path, self.windows)?;
        let project = self.project(required(command, "projectId")?)?;
        let id = &project["id"];
        let location = self.location(path);
        let owner = self.op("read_project_by_location", &json!({ "location": location }))?;
        if !owner.is_null() && owner["id"] != *id {
            return Err(ProjectCommandError::new(
                409,
                "project_location_conflict",
                "Another project already uses this folder.",
            ));
        }
        let working = self.op(
            "read_project_thread_ids",
            &json!({ "projectId": id, "workingOnly": true }),
        )?;
        if working.as_array().is_none_or(|ids| !ids.is_empty()) {
            return Err(ProjectCommandError::new(
                409,
                "project_has_running_threads",
                "Stop the running threads in this project first.",
            ));
        }
        // Repairs the linked worktrees, which also proves that the folder is a
        // repository. Repeating it is harmless, so a refusal stays retryable.
        self.supervisor(
            "relocateProject",
            json!({ "projectId": id, "newLocation": location }),
        )?;
        let mut next = project.clone();
        next["location"] = location;
        self.save(&project, &next)
    }

    /// Agents stop before their worktrees and rows go away: a live process
    /// would keep editing files, and Windows cannot delete its folder.
    fn remove(&self, command: &Value) -> Outcome<ProjectCommandResult> {
        let project = self.project(required(command, "projectId")?)?;
        let id = &project["id"];
        // Held until the rows are gone: no thread starts and no experiment
        // worktree is prepared in the project meanwhile.
        let _removing = self
            .db
            .removals()
            .remove_project(id.as_str().unwrap_or_default());
        // Fail before touching anything when experiment ownership is unknown.
        self.project_experiments(id)?;
        let threads = self.op("read_project_thread_ids", &json!({ "projectId": id }))?;
        let threads: Vec<String> = threads
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|thread| thread.as_str().map(str::to_owned))
            .collect();
        self.effect_started.set(true);
        // Stopping agents and removing files can take minutes. Clients hide
        // the threads now, and show them again if the removal fails.
        let hidden = self.db.removals().hide_threads(&threads);
        self.publish_threads(&threads, false);
        let result = self.remove_contents(&project, &threads);
        drop(hidden);
        self.publish_threads(&threads, result.is_ok());
        result.map(|()| ProjectCommandResult::default())
    }

    fn remove_contents(&self, project: &Value, threads: &[String]) -> Outcome<()> {
        for thread in threads {
            self.close_thread(thread);
        }
        self.remove_experiments(project)?;
        self.op("delete_project", &json!({ "projectId": project["id"] }))?;
        // A project made from separate folders leaves its own small one behind.
        let _ = (self.supervisor)(
            crate::native_supervisor::REMOVE_PROJECT_FOLDER,
            json!({ "location": project["location"] }),
        );
        Ok(())
    }

    fn publish_threads(&self, thread_ids: &[String], deleted: bool) {
        if !thread_ids.is_empty() {
            crate::thread_commands::publish_threads_changed(self.events, thread_ids, deleted);
        }
    }

    /// One retry, then removal continues. A stuck agent must not make the
    /// project impossible to remove.
    fn close_thread(&self, thread_id: &str) {
        for _ in 0..2 {
            let request = json!({ "threadId": thread_id, "waitForStart": true });
            match (self.supervisor)("closeThreadConfirmed", request) {
                None => return,
                Some(Ok(reply)) if reply["confirmed"] == true => return,
                Some(_) => {}
            }
        }
        eprintln!("could not confirm that a thread stopped before its project was removed");
    }

    fn project_experiments(&self, project_id: &Value) -> Outcome<(Value, Vec<Value>)> {
        let snapshot = self.op("experiment_snapshot", &json!({}))?;
        if snapshot["status"] != "ok" {
            return Err(ProjectCommandError::new(
                503,
                "experiment_state_unavailable",
                "Experiment ownership could not be verified.",
            ));
        }
        let records = snapshot["records"]
            .as_object()
            .into_iter()
            .flat_map(Map::values)
            .filter(|record| record["projectId"] == *project_id)
            .cloned()
            .collect();
        Ok((snapshot["revision"].clone(), records))
    }

    fn remove_experiments(&self, project: &Value) -> Outcome<()> {
        for _ in 0..EXPERIMENT_REMOVAL_ATTEMPTS {
            let (revision, records) = self.project_experiments(&project["id"])?;
            if records.is_empty() {
                return Ok(());
            }
            for record in &records {
                self.remove_experiment_worktrees(project, record)?;
            }
            let ids: Vec<&Value> = records.iter().map(|record| &record["id"]).collect();
            let result = self.op(
                "experiment_intent",
                &json!({
                    "phase": "apply",
                    "baseline": revision,
                    "now": now_iso(),
                    "command": {
                        "kind": "remove-project",
                        "projectId": project["id"],
                        "recordIds": ids,
                    },
                }),
            )?;
            match result["status"].as_str() {
                Some("ok") => return Ok(()),
                // Another experiment command landed in between. Start over from
                // the new state; worktrees that are already gone stay gone.
                Some("revision_conflict") => {}
                _ => break,
            }
        }
        Err(ProjectCommandError::new(
            409,
            "experiment_conflict",
            "The project's experiments changed. Try again.",
        ))
    }

    fn remove_experiment_worktrees(&self, project: &Value, record: &Value) -> Outcome<()> {
        let candidates: Vec<Value> = record["candidates"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|candidate| candidate["worktreeState"] != "removed")
            .map(|candidate| {
                let mut item = json!({
                    "threadId": candidate["threadId"],
                    "branch": candidate["worktreeBranch"],
                    "ownerToken": candidate["worktreeOwnerToken"],
                });
                if let Some(path) = candidate["worktreePath"].as_str() {
                    item["worktreePath"] = json!(path);
                }
                item
            })
            .collect();
        if candidates.is_empty() {
            return Ok(());
        }
        let removed = self.supervisor(
            "removeExperimentWorktrees",
            json!({ "projectLocation": project["location"], "candidates": candidates }),
        )?;
        let failure = removed["candidates"]
            .as_array()
            .into_iter()
            .flatten()
            .find_map(|candidate| candidate["error"].as_str());
        match failure {
            Some(message) => Err(ProjectCommandError::new(
                409,
                "experiment_worktree_failed",
                message,
            )),
            None => Ok(()),
        }
    }
}

/// Announces the complete project list. An unreadable catalog is reported to
/// the caller and never announced: clients would drop every project.
pub fn publish_projects_changed(db: &EmbeddedDb, events: &EventBus) -> Result<Vec<Value>, String> {
    let projects = db
        .execute_op("read_projects", &json!({}))
        .map_err(|error| error.message)?;
    let Value::Array(mut projects) = projects else {
        return Err("The project catalog could not be read.".to_owned());
    };
    for project in &mut projects {
        crate::http_v3::session::sanitize_remote_project(project);
    }
    events.publish(json!({
        "type": "remote-projects-changed",
        "projects": projects,
    }));
    Ok(projects)
}

fn invalid(message: impl Into<String>) -> ProjectCommandError {
    ProjectCommandError::new(400, "invalid_project", message)
}

fn not_found() -> ProjectCommandError {
    ProjectCommandError::new(404, "project_not_found", "Project not found.")
}

fn required<'v>(input: &'v Value, key: &str) -> Outcome<&'v str> {
    optional(input, key)?.ok_or_else(|| invalid(format!("{key} is required.")))
}

fn optional<'v>(input: &'v Value, key: &str) -> Outcome<Option<&'v str>> {
    match &input[key] {
        Value::Null => Ok(None),
        Value::String(value) if !value.trim().is_empty() => Ok(Some(value)),
        _ => Err(invalid(format!("{key} must be a non-empty string."))),
    }
}

/// Mirrors `validateProjectName` in `src/shared/createProject.ts`.
fn name_is_valid(name: &str) -> bool {
    let name = name.trim();
    !matches!(name, "" | "." | "..")
        && !name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        && !name.contains(char::is_control)
        && name.encode_utf16().count() <= MAX_NAME_UNITS
}

pub(crate) fn validate_name(name: &str) -> Outcome<()> {
    if name_is_valid(name) {
        return Ok(());
    }
    Err(ProjectCommandError::new(
        400,
        "invalid_project_name",
        "That project name is not allowed.",
    ))
}

/// A paired client may name any folder on this host, but only by its absolute
/// path. A `..` segment would only disguise the real target.
fn validate_path(path: &str, windows: bool) -> Outcome<()> {
    let bytes = path.as_bytes();
    let absolute = parse_wsl_unc_path(path).is_some()
        || if windows {
            matches!(bytes, [b'/' | b'\\', ..])
                || matches!(bytes, [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
        } else {
            path.starts_with('/')
        };
    if absolute && !path.contains('\0') && !path.split(['/', '\\']).any(|part| part == "..") {
        return Ok(());
    }
    Err(ProjectCommandError::new(
        400,
        "invalid_project_path",
        "Use an absolute project path without \"..\" segments.",
    ))
}

/// Allows the ordinary network transports and `user@host:path`. Git runs an
/// external program for `helper::` URLs and reads a leading dash as an option.
fn validate_clone_url(raw: &str) -> Outcome<()> {
    let url = raw.trim();
    let safe = if url.starts_with('-') || url.contains(char::is_control) {
        false
    } else if let Some((scheme, _)) = url.split_once("://").filter(|(scheme, _)| {
        !scheme.is_empty()
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    }) {
        ["https", "http", "ssh", "git", "ftps", "ftp"]
            .iter()
            .any(|allowed| scheme.eq_ignore_ascii_case(allowed))
    } else {
        url.split_once(':').is_some_and(|(authority, path)| {
            !path.is_empty()
                && !path.starts_with(':')
                && !authority.contains(['/', '\\'])
                && authority
                    .split_once('@')
                    .is_some_and(|(user, host)| !user.is_empty() && !host.is_empty())
        })
    };
    if safe {
        return Ok(());
    }
    Err(ProjectCommandError::new(
        400,
        "invalid_clone_url",
        "That repository URL is not supported.",
    ))
}

/// A WSL UNC path always wins; otherwise the host platform decides.
pub(crate) fn derive_location(path: &str, windows: bool) -> Value {
    if let Some((distro, linux_path)) = parse_wsl_unc_path(path) {
        return json!({
            "kind": "wsl",
            "distro": distro,
            "linuxPath": linux_path,
            "uncPath": path,
        });
    }
    let kind = if windows { "windows" } else { "posix" };
    json!({ "kind": kind, "path": path })
}

fn default_name(path: &str, windows: bool) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    let name = if windows {
        trimmed.rsplit(['/', '\\']).next()
    } else {
        trimmed.rsplit('/').next()
    };
    name.filter(|name| name_is_valid(name))
        .unwrap_or("Project")
        .to_owned()
}

fn target_path(parent: &str, name: &str, parent_location: &Value) -> String {
    let separator = if parent_location["kind"] == "posix" {
        '/'
    } else {
        '\\'
    };
    format!("{}{separator}{name}", parent.trim_end_matches(['/', '\\']))
}

/// Puts stored secrets back in place of the markers a client echoes. A marker
/// without a stored value is refused.
fn restore_mcp_servers(incoming: &mut [Value], stored: &Value) -> Outcome<()> {
    let stored = stored.as_array().map_or(&[][..], Vec::as_slice);
    for server in incoming {
        if let Some(existing) = stored.iter().find(|known| known["id"] == server["id"]) {
            server["transport"] =
                restore_redacted_mcp_transport(&server["transport"], &existing["transport"]);
        }
        if contains_mcp_redaction(&server["transport"]) {
            return Err(ProjectCommandError::new(
                400,
                "mcp_redaction_without_existing_secret",
                "The MCP server change is invalid.",
            ));
        }
    }
    Ok(())
}
