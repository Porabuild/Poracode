//! Project tools. Reads never include MCP definitions, which can contain
//! credentials, and writes go through the shared project commands.

use std::path::Path;

use serde_json::{Map, Value, json};

use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, req_str, tool};
use crate::db::HOME_PROJECT_ID;
use crate::project_commands::{ProjectCommandError, ProjectCommands, publish_projects_changed};

const MAX_PAGE: u64 = 200;

/// Settings an agent may read and edit. Plugin switches have their own input
/// and MCP definitions stay out of reach.
const PREFERENCES: [&str; 9] = [
    "name",
    "icon",
    "scripts",
    "searchSettings",
    "worktreeLocation",
    "ghAccount",
    "worktreeBaseBranch",
    "pinnedBranches",
    "disabled",
];

impl AppControlsMcpServer {
    /// `None` when the operation is not a project tool.
    pub(super) fn project_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "list_projects" => self.list_projects(args),
            "get_project" => self.get_project(args),
            "create_project" => self.create_project(args, identity),
            "create_project_directory" => self.create_checkout("create", args),
            "clone_project" => self.create_checkout("clone", args),
            "update_project" => self.update_project(args),
            "relocate_project" => self.relocate_project(args),
            "remove_project" => self.remove_project(args, identity),
            _ => return None,
        })
    }

    fn list_projects(&self, args: &Value) -> Result<Value, String> {
        let number = |key: &str| match &args[key] {
            Value::Null => Ok(None),
            value => value
                .as_u64()
                .map(Some)
                .ok_or_else(|| format!("{key} must be a non-negative integer.")),
        };
        let offset = number("offset")?.unwrap_or(0);
        let limit = number("limit")?;
        if limit.is_some_and(|limit| !(1..=MAX_PAGE).contains(&limit)) {
            return Err(format!("limit must be between 1 and {MAX_PAGE}."));
        }
        let projects = rows(self.db.execute_op("read_projects", &json!({})))?;
        let threads = array(self.db.threads(None)?)?;
        let start = usize::try_from(offset)
            .unwrap_or(usize::MAX)
            .min(projects.len());
        let end = limit
            .and_then(|limit| usize::try_from(limit).ok())
            .map_or(projects.len(), |limit| (start + limit).min(projects.len()));
        let page: Vec<Value> = projects[start..end]
            .iter()
            .map(|project| project_view(project, &threads))
            .collect();
        let mut result = json!({ "projects": page, "count": projects.len() });
        if end < projects.len() {
            result["nextOffset"] = json!(end);
        }
        Ok(result)
    }

    fn get_project(&self, args: &Value) -> Result<Value, String> {
        let project = self.require_project(req_str(args, "projectId")?)?;
        let id = project["id"].as_str().unwrap_or("");
        let threads = array(self.db.threads(Some(id))?)?;
        let mut view = project_view(&project, &threads);
        view["createdAt"] = project["createdAt"].clone();
        // What `set_project_draft_config` replaces; `importedFrom` stays private.
        let mut draft = project["lastDraftConfig"].clone();
        if let Some(draft) = draft.as_object_mut() {
            draft.remove("importedFrom");
        }
        view["lastDraftConfig"] = draft;
        if truthy(&project["disabled"]) {
            view["disabled"] = json!(true);
        }
        view["settings"] = PREFERENCES
            .iter()
            .filter(|key| !project[**key].is_null())
            .map(|key| ((*key).to_owned(), project[*key].clone()))
            .collect::<Map<_, _>>()
            .into();
        if !project["pluginOverrides"].is_null() {
            view["pluginOverrides"] = project["pluginOverrides"].clone();
        }
        view["threads"] = threads
            .iter()
            .map(|thread| {
                json!({
                    "threadId": thread["id"],
                    "title": thread["title"],
                    "status": thread["status"],
                    "agentKind": thread["agentKind"],
                    "archived": truthy(&thread["archived"]),
                    "done": truthy(&thread["done"]),
                })
            })
            .collect();
        view["notes"] = self.db.project_notes(id)?.map_or(Value::Null, |notes| {
            json!({
                "todoCount": notes["todos"].as_array().map_or(0, Vec::len),
                "hasDoc": !notes["doc"].is_null(),
                "updatedAt": notes["updatedAt"],
            })
        });
        Ok(view)
    }

    fn create_project(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let path = req_str(args, "path")?;
        require_directory(path)?;
        let workspace = match args["workspaceId"].as_str() {
            Some(requested) => Some(self.require_workspace(requested)?),
            None => self.caller_workspace(identity)?,
        };
        let mut command = json!({ "kind": "add-existing", "path": path });
        if !args["name"].is_null() {
            command["name"] = args["name"].clone();
        }
        if let Some(workspace) = workspace {
            command["workspaceId"] = json!(workspace);
        }
        self.run_project_command(&command)
    }

    fn create_checkout(&self, kind: &str, args: &Value) -> Result<Value, String> {
        self.run_project_command(&json!({
            "kind": kind,
            "parentPath": args["parentPath"],
            "name": args["name"],
            "source": args["source"],
        }))
    }

    fn relocate_project(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "projectId")?;
        let path = req_str(args, "path")?;
        if id == HOME_PROJECT_ID {
            return Err("The Home project cannot be relocated.".to_owned());
        }
        require_directory(path)?;
        let mut result = self
            .run_project_command(&json!({ "kind": "relocate", "projectId": id, "path": path }))?;
        Ok(json!({ "project": result["project"].take() }))
    }

    fn remove_project(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = req_str(args, "projectId")?;
        let confirmed_name = req_str(args, "confirmProjectName")?;
        if id == HOME_PROJECT_ID {
            return Err("The Home project cannot be removed.".to_owned());
        }
        if self
            .caller_thread(identity)?
            .is_some_and(|thread| thread["projectId"] == id)
        {
            return Err(
                "Remove this project from Home or another project to avoid closing the calling thread."
                    .to_owned(),
            );
        }
        if self.require_project(id)?["name"] != confirmed_name {
            return Err(
                "Project name does not match. Verify the target with get_project.".to_owned(),
            );
        }
        self.run_project_command(&json!({ "kind": "remove", "projectId": id }))?;
        Ok(json!({ "removed": true, "projectId": id }))
    }

    fn update_project(&self, args: &Value) -> Result<Value, String> {
        let project = self.require_project(req_str(args, "projectId")?)?;
        let home = project["id"] == HOME_PROJECT_ID;
        let mut patch = match &args["patch"] {
            Value::Null => Map::new(),
            Value::Object(patch) => patch.clone(),
            _ => return Err("patch must be an object.".to_owned()),
        };
        if let Some(key) = patch
            .keys()
            .find(|key| !PREFERENCES.contains(&key.as_str()))
        {
            return Err(format!("patch does not support \"{key}\"."));
        }
        if !args["name"].is_null() {
            if patch.contains_key("name") {
                return Err("Pass the project name as either name or patch.name.".to_owned());
            }
            patch.insert("name".to_owned(), args["name"].clone());
        }
        if !args["plugins"].is_null() {
            if home {
                return Err(
                    "The Home project has no plugin switches; use configure_plugin for the global state."
                        .to_owned(),
                );
            }
            patch.insert(
                "pluginOverrides".to_owned(),
                self.plugin_overrides(&project, &args["plugins"])?,
            );
        }
        // `null` unfiles the project, so an omitted value must stay distinct.
        let workspace = match args.get("workspaceId") {
            None => None,
            Some(_) if home => {
                return Err(
                    "The Home project belongs to every workspace. File Home threads with update_thread instead."
                        .to_owned(),
                );
            }
            Some(Value::Null) => Some(Value::Null),
            Some(Value::String(requested)) => Some(json!(self.require_workspace(requested)?)),
            Some(_) => return Err("workspaceId must be a string or null.".to_owned()),
        };
        if patch.is_empty() && workspace.is_none() {
            return Err(
                "Provide at least one field to update (name, workspaceId, plugins, or patch)."
                    .to_owned(),
            );
        }
        let saved = self.with_project_commands(|commands| {
            commands.update(&project, &Value::Object(patch), workspace)
        })?;
        let saved = saved.project.unwrap_or(Value::Null);
        let mut view = json!({ "id": saved["id"], "name": saved["name"] });
        for key in ["workspaceId", "pluginOverrides"] {
            if !saved[key].is_null() {
                view[key] = saved[key].clone();
            }
        }
        Ok(json!({ "updated": true, "project": view }))
    }

    /// Merges the requested switches. Clearing one is always allowed, so a
    /// switch for a plugin that is gone can still be removed.
    fn plugin_overrides(&self, project: &Value, changes: &Value) -> Result<Value, String> {
        let changes = changes
            .as_object()
            .ok_or_else(|| "plugins must be an object.".to_owned())?;
        let mut overrides = project["pluginOverrides"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        if changes.values().any(Value::is_boolean) {
            let listed = self.call_supervisor(
                "listPlugins",
                json!({ "projectLocation": project["location"] }),
            )?;
            let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
            for (name, _) in changes.iter().filter(|(_, value)| value.is_boolean()) {
                let plugin = listed["plugins"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|plugin| plugin["name"] == *name.as_str());
                let empty = |value: &Value| value.as_array().is_none_or(Vec::is_empty);
                if plugin.is_some_and(|plugin| {
                    plugin["source"] == "bundled"
                        && (plugin["poracode"]["alwaysEnabled"] == true
                            || (!empty(&plugin["poracode"]["builtInMcpServerIds"])
                                && empty(&plugin["mcpServers"])))
                }) {
                    return Err(format!(
                        "Plugin {name} is not switched per project: it is always on or a built-in tool chosen per thread."
                    ));
                }
                let installed = settings["installedPlugins"][name].is_object();
                if plugin.is_none() || !installed {
                    return Err(format!(
                        "Plugin is not installed: {name}. Call list_plugins for installed names."
                    ));
                }
            }
        }
        for (name, value) in changes {
            match value {
                Value::Null => {
                    overrides.remove(name);
                }
                Value::Bool(_) => {
                    overrides.insert(name.clone(), value.clone());
                }
                _ => return Err(format!("plugins.{name} must be true, false or null.")),
            }
        }
        Ok(if overrides.is_empty() {
            Value::Null
        } else {
            Value::Object(overrides)
        })
    }

    fn run_project_command(&self, command: &Value) -> Result<Value, String> {
        let result = self.with_project_commands(|commands| commands.run(command))?;
        let threads = match &result.project {
            Some(project) => array(self.db.threads(project["id"].as_str())?)?,
            None => Vec::new(),
        };
        Ok(json!({
            "created": result.created.unwrap_or(true),
            "project": result.project.map(|project| project_view(&project, &threads)),
        }))
    }

    pub(super) fn with_project_commands<T>(
        &self,
        run: impl FnOnce(&ProjectCommands<'_>) -> Result<T, ProjectCommandError>,
    ) -> Result<T, String> {
        let configured = self
            .native_supervisor
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
            .is_some()
            || self.supervisor_bridge.is_some();
        let supervisor = |method: &str, payload: Value| {
            configured.then(|| {
                self.call_supervisor(method, payload)
                    .map_err(|message| ProjectCommandError::new(400, "supervisor_error", message))
            })
        };
        let commands = ProjectCommands::new(&self.db, &supervisor);
        let result = run(&commands).map_err(|error| error.message)?;
        if let Err(message) = publish_projects_changed(&self.db, &self.events) {
            eprintln!("could not announce a project change: {message}");
        }
        Ok(result)
    }

    pub(super) fn require_project(&self, id: &str) -> Result<Value, String> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": id }))
            .map_err(|error| error.message)?;
        if project.is_null() {
            return Err(format!("Project not found: {id}"));
        }
        Ok(project)
    }

    pub(super) fn caller_thread(
        &self,
        identity: &McpThreadIdentity,
    ) -> Result<Option<Value>, String> {
        let Some(id) = identity.thread_id.as_deref() else {
            return Ok(None);
        };
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": id }))
            .map_err(|error| error.message)?;
        Ok((!thread.is_null()).then_some(thread))
    }

    pub(super) fn workspaces(&self) -> Result<Vec<Value>, String> {
        let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
        Ok(settings["workspaces"]
            .as_array()
            .cloned()
            .unwrap_or_default())
    }

    /// Resolves an id, or a name that only one workspace has.
    pub(super) fn require_workspace(&self, requested: &str) -> Result<String, String> {
        let workspaces = self.workspaces()?;
        let id = |workspace: &Value| workspace["id"].as_str().map(str::to_owned);
        if let Some(found) = workspaces.iter().find(|item| item["id"] == requested) {
            return id(found).ok_or_else(|| "Workspace id is missing.".to_owned());
        }
        let name = requested.trim().to_lowercase();
        let named: Vec<&Value> = workspaces
            .iter()
            .filter(|item| {
                item["name"]
                    .as_str()
                    .is_some_and(|n| n.to_lowercase() == name)
            })
            .collect();
        match named.as_slice() {
            [only] => id(only).ok_or_else(|| "Workspace id is missing.".to_owned()),
            [] => Err(format!(
                "Workspace not found: {requested}. Call get_settings with section \"workspaces\" for valid ids and names."
            )),
            _ => Err(format!(
                "Multiple workspaces are named \"{requested}\". Pass a workspace id."
            )),
        }
    }

    /// The workspace the calling thread lives in, while it still exists. Home
    /// threads carry their own; project threads use their project's.
    pub(super) fn caller_workspace(
        &self,
        identity: &McpThreadIdentity,
    ) -> Result<Option<String>, String> {
        let Some(thread) = self.caller_thread(identity)? else {
            return Ok(None);
        };
        let raw = match thread["projectId"].as_str() {
            Some(id) if id != HOME_PROJECT_ID => self.require_project(id)?["workspaceId"].take(),
            _ => thread["workspaceId"].clone(),
        };
        let known = self.workspaces()?.iter().any(|item| item["id"] == raw);
        Ok(raw.as_str().filter(|_| known).map(str::to_owned))
    }
}

fn require_directory(path: &str) -> Result<(), String> {
    if Path::new(path).is_dir() {
        return Ok(());
    }
    Err(format!("Directory does not exist on disk: {path}"))
}

fn rows(
    result: Result<Value, poracode_hostdb_writer::writer::OpError>,
) -> Result<Vec<Value>, String> {
    array(result.map_err(|error| error.message)?)
}

fn array(value: Value) -> Result<Vec<Value>, String> {
    match value {
        Value::Array(items) => Ok(items),
        _ => Err("The host database returned an unexpected result.".to_owned()),
    }
}

/// Raw thread rows store flags as integers.
fn truthy(value: &Value) -> bool {
    value.as_bool().unwrap_or(value.as_i64().unwrap_or(0) != 0)
}

fn project_view(project: &Value, threads: &[Value]) -> Value {
    let location = &project["location"];
    let wsl = location["kind"] == "wsl";
    let owned = || {
        threads
            .iter()
            .filter(|thread| thread["projectId"] == project["id"])
    };
    let mut view = json!({
        "id": project["id"],
        "name": project["name"],
        "path": location[if wsl { "linuxPath" } else { "path" }],
        "kind": location["kind"],
        "threadCount": owned().count(),
        "openThreadCount": owned()
            .filter(|thread| !truthy(&thread["archived"]) && !truthy(&thread["done"]))
            .count(),
    });
    if wsl {
        view["distro"] = location["distro"].clone();
    }
    if !project["workspaceId"].is_null() {
        view["workspaceId"] = project["workspaceId"].clone();
    }
    view
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let name = json!({ "type": "string", "minLength": 1, "maxLength": 120 });
    let object = |required: &[&str], properties: Value| {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let project_id = object(&["projectId"], json!({ "projectId": text }));
    let write = |id, description, schema| tool(id, "projects", description, false, false, schema);
    vec![
        tool(
            "list_projects",
            "projects",
            "List projects with ID, name, absolute path, runtime kind, workspace ID and thread counts. Set limit for a page and pass nextOffset as offset to continue. count is the total number of projects.",
            true,
            true,
            object(
                &[],
                json!({
                    "offset": { "type": "integer", "minimum": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_PAGE },
                }),
            ),
        ),
        tool(
            "get_project",
            "projects",
            "Full detail for one project: its settings, its per-project plugin switches (pluginOverrides; absent plugins follow the global state), a summary of its threads, and note counts. Use get_project_notes for the document and to-dos.",
            true,
            false,
            project_id,
        ),
        write(
            "create_project",
            "Register an existing folder on this device as a Poracode project. The directory must already exist; the path must be absolute. Optionally file it into a workspace (id or unique name); omitted projects inherit the calling thread's workspace when possible.",
            object(
                &["path"],
                json!({ "path": text, "name": name, "workspaceId": text }),
            ),
        ),
        write(
            "create_project_directory",
            "Create an empty directory with the given name under an existing absolute parentPath on the host, then register it as a project. Use create_project to register an existing directory.",
            object(
                &["parentPath", "name"],
                json!({ "parentPath": text, "name": name }),
            ),
        ),
        write(
            "clone_project",
            "Clone a Git repository into parentPath/name and register the checkout as a Poracode project. Pass a source using kind url with a url, or kind github with nameWithOwner and account.",
            object(
                &["parentPath", "name", "source"],
                json!({
                    "parentPath": text,
                    "name": name,
                    "source": {
                        "type": "object",
                        "required": ["kind"],
                        "properties": {
                            "kind": { "enum": ["url", "github"] },
                            "url": text,
                            "nameWithOwner": text,
                            "account": object(
                                &["host", "login"],
                                json!({ "host": text, "login": text }),
                            ),
                        },
                    },
                }),
            ),
        ),
        write(
            "update_project",
            "Update a project. patch edits icon, scripts, search settings, worktree preferences, GitHub account, pinned branches or disabled state; null clears an optional setting. workspaceId accepts an id or unique name, and null shows the project in every workspace. plugins maps installed plugin names to true or false for this project, or null to follow the global state; running threads apply the change on their next launch. Confirm plugin changes with the user first.",
            object(
                &["projectId"],
                json!({
                    "projectId": text,
                    "name": name,
                    "workspaceId": { "type": ["string", "null"], "minLength": 1 },
                    "patch": object(
                        &[],
                        PREFERENCES
                            .iter()
                            .map(|key| ((*key).to_owned(), json!({})))
                            .collect::<Map<_, _>>()
                            .into(),
                    ),
                    "plugins": {
                        "type": "object",
                        "additionalProperties": { "type": ["boolean", "null"] },
                    },
                }),
            ),
        ),
        write(
            "relocate_project",
            "Point an existing project at a folder that already exists at path. The host validates the replacement checkout and refuses relocation while project threads are running.",
            object(
                &["projectId", "path"],
                json!({ "projectId": text, "path": text }),
            ),
        ),
        write(
            "remove_project",
            "Remove a project and its saved threads, project notes and managed experiments. The main checkout stays on disk. Requires explicit user authorization and the current exact project name from get_project. Call from Home or a different project.",
            object(
                &["projectId", "confirmProjectName"],
                json!({ "projectId": text, "confirmProjectName": text }),
            ),
        ),
    ]
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn seeded() -> (tempfile::TempDir, AppControlsMcpServer) {
        let (dir, mcp) = super::super::tests::test_mcp();
        let path = dir.path().to_string_lossy();
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        let project = json!({
            "id": "p", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
            "location": { "kind": kind, "path": path }, "pluginOverrides": { "gone": true },
            "mcpServers": [{ "id": "s", "name": "s", "enabled": true,
                "transport": { "type": "stdio", "command": "run", "args": [],
                    "env": { "KEY": "stored-secret" } } }],
        });
        mcp.db
            .execute_op(
                "upsert_project",
                &json!({ "project": project, "sortOrder": 3 }),
            )
            .unwrap();
        (dir, mcp)
    }

    fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
        mcp.dispatch_tool(name, &args, &McpThreadIdentity::default())
    }

    #[test]
    fn project_reads_never_return_mcp_credentials() {
        let (_dir, mcp) = seeded();
        let listed = call(&mcp, "list_projects", json!({ "limit": 1 })).unwrap();
        assert_eq!(listed["count"], 1);
        assert_eq!(listed["projects"][0]["threadCount"], 0);
        let detail = call(&mcp, "get_project", json!({ "projectId": "p" })).unwrap();
        assert_eq!(detail["settings"]["name"], "P");
        for reply in [listed, detail] {
            assert!(!reply.to_string().contains("stored-secret"), "{reply}");
        }
    }

    #[test]
    fn update_changes_only_the_named_fields() {
        let (_dir, mcp) = seeded();
        let read = || {
            mcp.db
                .execute_op("read_project", &json!({ "id": "p" }))
                .unwrap()
        };
        let mut expected = read();
        call(
            &mcp,
            "update_project",
            json!({ "projectId": "p", "patch": { "worktreeBaseBranch": "origin/main" },
                "name": "Renamed", "plugins": { "gone": null } }),
        )
        .unwrap();
        expected["name"] = json!("Renamed");
        expected["worktreeBaseBranch"] = json!("origin/main");
        expected.as_object_mut().unwrap().remove("pluginOverrides");
        assert_eq!(read(), expected);
        for args in [
            json!({ "projectId": "p" }),
            json!({ "projectId": "p", "patch": { "mcpServers": [] } }),
            json!({ "projectId": "p", "patch": { "location": {} } }),
            json!({ "projectId": "p", "workspaceId": "missing" }),
            json!({ "projectId": "missing", "name": "x" }),
        ] {
            assert!(call(&mcp, "update_project", args).is_err());
        }
        assert_eq!(read(), expected);
    }

    #[test]
    fn remove_needs_the_exact_name_and_another_calling_project() {
        let (_dir, mcp) = seeded();
        let thread = json!({
            "id": "t", "projectId": "p", "title": "T", "agentKind": "sample", "config": {},
            "status": "inactive", "attention": "none",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
        });
        mcp.db
            .execute_op(
                "upsert_thread",
                &json!({ "thread": thread, "sortOrder": 0 }),
            )
            .unwrap();
        assert!(call(&mcp, "remove_project", json!({ "projectId": "p" })).is_err());
        let wrong = json!({ "projectId": "p", "confirmProjectName": "p" });
        assert!(call(&mcp, "remove_project", wrong).is_err());
        let exact = json!({ "projectId": "p", "confirmProjectName": "P" });
        let inside = McpThreadIdentity {
            thread_id: Some("t".to_owned()),
            ..McpThreadIdentity::default()
        };
        assert!(
            mcp.dispatch_tool("remove_project", &exact, &inside)
                .is_err()
        );
        call(&mcp, "remove_project", exact).unwrap();
        assert!(call(&mcp, "get_project", json!({ "projectId": "p" })).is_err());
    }
}
