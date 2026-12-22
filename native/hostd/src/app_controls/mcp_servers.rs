//! Tools for the user's MCP servers: the global list in shared settings and
//! each project's own list. Replies carry redacted definitions only.

mod external;
mod oauth;
#[cfg(test)]
mod tests;

use serde_json::{Map, Value, json};
use uuid::Uuid;

pub(super) use self::oauth::OauthWaits;
use super::arg_values::{opt_bool, opt_choice, opt_str};
use super::{
    AppControlsMcpServer, McpThreadIdentity, ToolSpec, contains_mcp_redaction, redact_mcp_server,
    req_str, restore_redacted_mcp_transport, tool,
};
use crate::db::HOME_PROJECT_ID;
use crate::project_commands::{parse_mcp_server, reserved_mcp_name, valid_mcp_name};

const NEXT_LAUNCH_NOTE: &str = "Running threads keep their current MCP set and pick this change up \
on their next launch; pass reloadCallingThread: true to hot-reload the calling thread's provider \
sessions now (only providers that support live MCP reloads apply it immediately).";

#[derive(Clone, PartialEq)]
enum Scope {
    Global,
    Project { id: String, name: String },
}

impl Scope {
    fn label(&self) -> String {
        match self {
            Self::Global => "global settings".to_owned(),
            Self::Project { name, .. } => format!("project \"{name}\""),
        }
    }

    fn view(&self) -> Map<String, Value> {
        let view = match self {
            Self::Global => json!({ "scope": "global" }),
            Self::Project { id, name } => {
                json!({ "scope": "project", "projectId": id, "projectName": name })
            }
        };
        view.as_object().cloned().unwrap_or_default()
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let scope = json!({
        "type": "string",
        "enum": ["global", "project"],
        "description": "global = the user's shared settings (every project). project = one project's own servers, which override global servers with the same name there.",
    });
    let project_id = json!({
        "type": "string",
        "description": "Project for scope=project (implies it when scope is omitted). Defaults to the calling thread's project. The Home project has no project servers.",
    });
    let scoped = |required: &[&str], mut properties: Value| {
        properties["scope"] = scope.clone();
        properties["projectId"] = project_id.clone();
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let id = json!({ "type": "string" });
    let flag = json!({ "type": "boolean" });
    let spec = |name, description, read_only, schema| {
        tool(name, "mcp", description, read_only, false, schema)
    };
    let mut specs = vec![
        spec(
            "list_mcp_servers",
            "List the user's configured MCP servers: the global ones plus the project's own servers (projectId, defaulting to the calling thread's project). Each entry has id, name, description, enabled, scope (global/project), transport, and whether OAuth is authenticated; a project entry that overrides a global entry with the same name is flagged. Secret transport header/env values are redacted — only their key names are shown. Read-only.",
            true,
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": { "projectId": project_id },
            }),
        ),
        spec(
            "probe_mcp_server",
            "Connect to an MCP server and report its reachability, latency, and advertised tools. Pass `config` (full candidate: id, name, transport) to validate before saving, or `id` to probe a saved server with its stored credentials. Project scope runs the probe in the project's runtime (for example inside its WSL distro). Read-only — nothing is saved, and secret values are redacted from the echoed config.",
            false,
            scoped(&[], json!({ "config": { "type": "object" }, "id": id })),
        ),
        spec(
            "add_mcp_server",
            "Add a new MCP server, globally (default) or to one project (scope=project). CONSEQUENTIAL: a stdio server's command will run on the user's machine the next time a thread launches — explain what the server is and does, and confirm with the user (including the scope) before adding. Provide the full server config (name, transport, optional description/enabled/timeoutMs); an id is generated when omitted. Reserved built-in names and duplicate ids/names within the scope are rejected; a project server may reuse a global name to override it in that project. Returns the redacted server summary.",
            false,
            scoped(
                &["server"],
                json!({ "server": { "type": "object" }, "reloadCallingThread": flag }),
            ),
        ),
        spec(
            "update_mcp_server",
            "Update one configured MCP server by id, shallow-patching name/description/enabled/timeoutMs/disabledTools/transport. The server is found in the given scope, or else in global settings and then the calling thread's project. To toggle a server on or off, patch only `enabled`. When a transport value read from list_mcp_servers/get_settings is still redacted (the «redacted» marker), the existing stored secret is preserved instead of being overwritten, so you can safely echo back a redacted read. The merged result is validated before saving. Returns the redacted server summary.",
            false,
            scoped(
                &["id", "patch"],
                json!({ "id": id, "patch": { "type": "object" }, "reloadCallingThread": flag }),
            ),
        ),
        spec(
            "remove_mcp_server",
            "Remove one configured MCP server by id (found in the given scope, or else globally and then in the calling thread's project). DESTRUCTIVE: the server's entire configuration — including its stored credentials — is deleted and cannot be recovered. Confirm with the user before removing. Errors when the id is unknown.",
            false,
            scoped(&["id"], json!({ "id": id, "reloadCallingThread": flag })),
        ),
        spec(
            "move_mcp_server",
            "Move one configured MCP server between global settings and a project (or between projects), keeping its id and stored secrets. `scope`/`projectId` name the destination; the source is found by id (fromScope/fromProjectId narrow it). The destination is written before the source is removed, so an interruption can duplicate but never lose the server. Rejected when the destination already has a server with the same name. OAuth sign-ins are per runtime: moving between a Windows and a WSL scope needs a new sign-in. Confirm with the user before moving.",
            false,
            scoped(
                &["id", "scope"],
                json!({
                    "id": id,
                    "fromScope": { "type": "string", "enum": ["global", "project"] },
                    "fromProjectId": { "type": "string" },
                    "reloadCallingThread": flag,
                }),
            ),
        ),
    ];
    specs.push(oauth::spec(scoped(&[], oauth::properties())));
    specs.extend(external::specs());
    specs
}

fn same_name(left: &str, right: &str) -> bool {
    left.trim().eq_ignore_ascii_case(right.trim())
}

fn name_of(server: &Value) -> &str {
    server["name"].as_str().unwrap_or("")
}

fn check_name(name: &str) -> Result<(), String> {
    if valid_mcp_name(name) {
        Ok(())
    } else if reserved_mcp_name(name) {
        Err(format!(
            "MCP server name \"{name}\" is reserved by a built-in server. Choose a different name."
        ))
    } else {
        Err(format!(
            "Invalid MCP server name \"{name}\". Names must start with a letter or digit and contain only letters, digits, \".\", \"_\", or \"-\"."
        ))
    }
}

fn parse(value: &Value) -> Result<Value, String> {
    parse_mcp_server(value).ok_or_else(|| {
        "Invalid MCP server config: it needs an id, a valid name, a positive timeoutMs if given, \
         and a transport of type stdio (command), http or sse (an http(s) url without credentials)."
            .to_owned()
    })
}

/// A secret-free view of one server.
fn summary(server: &Value, scope: &Scope, authenticated: Option<&[Value]>) -> Value {
    let redacted = redact_mcp_server(server);
    let mut view = Map::new();
    for key in ["id", "name", "description", "enabled", "disabledTools"] {
        if let Some(value) = redacted.get(key) {
            view.insert(key.to_owned(), value.clone());
        }
    }
    view.extend(scope.view());
    view.insert("transport".to_owned(), redacted["transport"].clone());
    // Matched against the stored URL: redaction masks query values.
    let url = &server["transport"]["url"];
    if let Some(urls) = authenticated
        && url.is_string()
    {
        view.insert("authenticated".to_owned(), json!(urls.contains(url)));
    }
    Value::Object(view)
}

impl AppControlsMcpServer {
    /// `None` when the operation is not an MCP server tool.
    pub(super) fn mcp_server_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "list_mcp_servers" => self.list_mcp_servers(args, identity),
            "probe_mcp_server" => self.probe_mcp(args, identity),
            "add_mcp_server" => self.add_mcp_server(args, identity),
            "update_mcp_server" => self.update_mcp_server(args, identity),
            "remove_mcp_server" => self.remove_mcp_server(args, identity),
            "move_mcp_server" => self.move_mcp_server(args, identity),
            "authenticate_mcp_server" => self.authenticate_mcp_server(args, identity),
            "discover_mcp_servers" => self.discover_mcp_servers(args, identity),
            "import_mcp_server" => self.import_mcp_server(args, identity),
            _ => return None,
        })
    }

    fn project_scope(&self, id: &str) -> Result<Scope, String> {
        if id == HOME_PROJECT_ID {
            return Err(
                "The Home project has no project MCP servers; use scope=global or a project from list_projects."
                    .to_owned(),
            );
        }
        let project = self.require_project(id)?;
        Ok(Scope::Project {
            id: id.to_owned(),
            name: name_of(&project).to_owned(),
        })
    }

    fn calling_project(&self, identity: &McpThreadIdentity) -> Result<Option<Scope>, String> {
        let Some(thread) = self.caller_thread(identity)? else {
            return Ok(None);
        };
        match thread["projectId"].as_str() {
            Some(id) if id != HOME_PROJECT_ID => Ok(self.project_scope(id).ok()),
            _ => Ok(None),
        }
    }

    fn required_project(&self, identity: &McpThreadIdentity) -> Result<Scope, String> {
        self.calling_project(identity)?.ok_or_else(|| {
            "scope=project needs a projectId: the calling thread is not in a project. Call list_projects to find one."
                .to_owned()
        })
    }

    /// The scope the arguments name, if they name one.
    fn named_scope(
        &self,
        scope: Option<&str>,
        project_id: Option<&str>,
        identity: &McpThreadIdentity,
    ) -> Result<Option<Scope>, String> {
        match (scope, project_id) {
            (Some("global"), Some(_)) => Err(
                "projectId applies only to scope=project; omit it for global servers.".to_owned(),
            ),
            (Some("global"), None) => Ok(Some(Scope::Global)),
            (_, Some(id)) => self.project_scope(id).map(Some),
            (Some(_), None) => self.required_project(identity).map(Some),
            (None, None) => Ok(None),
        }
    }

    fn scope_arg(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Option<Scope>, String> {
        let scope = opt_choice(args, "scope", &["global", "project"])?;
        self.named_scope(scope, opt_str(args, "projectId")?, identity)
    }

    fn mcp_servers_in(&self, scope: &Scope) -> Result<Vec<Value>, String> {
        let servers = match scope {
            Scope::Global => self.settings.read_field("mcpServers")?,
            Scope::Project { id, .. } => self.require_project(id)?["mcpServers"].take(),
        };
        Ok(servers.as_array().cloned().unwrap_or_default())
    }

    /// Applies `edit` to the latest list of a scope and saves it.
    fn edit_mcp_servers(
        &self,
        scope: &Scope,
        edit: impl FnOnce(Vec<Value>) -> Result<Vec<Value>, String>,
    ) -> Result<(), String> {
        let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
        match scope {
            Scope::Global => self.settings.edit_field("mcpServers", |current| {
                edit(list(&current)).map(Value::Array)
            }),
            Scope::Project { id, .. } => {
                let project = self.require_project(id)?;
                let next = edit(list(&project["mcpServers"]))?;
                self.with_project_commands(|commands| {
                    commands.update(&project, &json!({ "mcpServers": next }), None)
                })?;
                Ok(())
            }
        }
    }

    /// Searches the given scope, or else global settings and then the calling
    /// thread's project.
    fn locate_mcp_server(
        &self,
        id: &str,
        explicit: Option<Scope>,
        identity: &McpThreadIdentity,
    ) -> Result<(Value, Scope), String> {
        let label = explicit.as_ref().map(Scope::label);
        let candidates = match explicit {
            Some(scope) => vec![scope],
            None => std::iter::once(Scope::Global)
                .chain(self.calling_project(identity)?)
                .collect(),
        };
        let mut matches = Vec::new();
        for scope in candidates {
            let servers = self.mcp_servers_in(&scope)?;
            if let Some(server) = servers.into_iter().find(|server| server["id"] == id) {
                matches.push((server, scope));
            }
        }
        if let Some((_, second)) = matches.get(1) {
            return Err(format!(
                "MCP server id {id} exists both globally and in {}; pass scope to choose one.",
                second.label()
            ));
        }
        matches.pop().ok_or_else(|| {
            let place = label.map_or_else(String::new, |label| format!(" in {label}"));
            format!(
                "Unknown MCP server id: {id}{place}. Call list_mcp_servers (with projectId for another project) to see valid ids."
            )
        })
    }

    /// The project location a probe or sign-in runs in; empty for global servers.
    fn scope_owner(&self, scope: &Scope) -> Result<Map<String, Value>, String> {
        let mut owner = Map::new();
        if let Scope::Project { id, .. } = scope {
            let location = self.require_project(id)?["location"].take();
            if !location.is_null() {
                owner.insert("projectLocation".to_owned(), location);
            }
        }
        Ok(owner)
    }

    fn authenticated_urls(&self) -> Result<Vec<Value>, String> {
        let status = self.call_supervisor("getMcpOauthStatus", json!({}))?;
        Ok(status["authenticatedUrls"]
            .as_array()
            .cloned()
            .unwrap_or_default())
    }

    /// Reloads the calling thread's provider sessions when asked. Providers
    /// without live reload ignore it.
    fn reload_calling_thread(&self, args: &Value, identity: &McpThreadIdentity) -> bool {
        if args["reloadCallingThread"] != true {
            return false;
        }
        let Ok(Some(thread)) = self.caller_thread(identity) else {
            return false;
        };
        let reloaded = self.call_supervisor(
            "reloadAgentMcpServers",
            json!({ "agentKind": thread["agentKind"] }),
        );
        if let Err(error) = &reloaded {
            eprintln!("[hostd] MCP reload failed: {error}");
        }
        reloaded.is_ok()
    }

    fn list_mcp_servers(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let project = match opt_str(args, "projectId")? {
            Some(id) => Some(self.project_scope(id)?),
            None => self.calling_project(identity)?,
        };
        let global = self.mcp_servers_in(&Scope::Global)?;
        let local = match &project {
            Some(scope) => self.mcp_servers_in(scope)?,
            None => Vec::new(),
        };
        let authenticated = self.authenticated_urls().ok();
        let named_in =
            |list: &[Value], name: &str| list.iter().any(|server| same_name(name_of(server), name));
        let mut servers = Vec::new();
        for server in &global {
            let mut view = summary(server, &Scope::Global, authenticated.as_deref());
            if named_in(&local, name_of(server)) {
                view["overriddenByProject"] = json!(true);
            }
            servers.push(view);
        }
        let mut result = json!({});
        if let Some(scope @ Scope::Project { id, name }) = &project {
            result["project"] = json!({ "id": id, "name": name });
            for server in &local {
                let mut view = summary(server, scope, authenticated.as_deref());
                if named_in(&global, name_of(server)) {
                    view["overridesGlobal"] = json!(true);
                }
                servers.push(view);
            }
        }
        result["count"] = json!(servers.len());
        result["servers"] = Value::Array(servers);
        Ok(result)
    }

    fn probe_mcp(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let config = &args["config"];
        let id = opt_str(args, "id")?;
        if config.is_null() == id.is_none() {
            return Err(
                "Provide exactly one of `config` (a candidate) or `id` (a saved server)."
                    .to_owned(),
            );
        }
        let explicit = self.scope_arg(args, identity)?;
        let (server, scope) = match id {
            Some(id) => self.locate_mcp_server(id, explicit, identity)?,
            None => (parse(config)?, explicit.unwrap_or(Scope::Global)),
        };
        let mut payload = self.scope_owner(&scope)?;
        payload.insert("server".to_owned(), server.clone());
        let result = self.call_supervisor("probeMcpServer", Value::Object(payload))?;
        Ok(json!({ "server": summary(&server, &scope, None), "result": result }))
    }

    fn add_mcp_server(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let scope = self.scope_arg(args, identity)?.unwrap_or(Scope::Global);
        opt_bool(args, "reloadCallingThread")?;
        let mut candidate = args["server"]
            .as_object()
            .cloned()
            .ok_or_else(|| "server must be an object.".to_owned())?;
        if candidate
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(|id| id.trim().is_empty())
        {
            candidate.insert("id".to_owned(), json!(Uuid::new_v4().to_string()));
        }
        if let Some(name) = candidate.get("name").and_then(Value::as_str) {
            check_name(name)?;
        }
        let server = parse(&Value::Object(candidate))?;
        if contains_mcp_redaction(&server["transport"]) {
            return Err(
                "A new MCP server cannot contain «redacted» values; provide the real values."
                    .to_owned(),
            );
        }
        self.insert_mcp_server(&scope, &server)?;
        Ok(json!({
            "added": true,
            "server": summary(&server, &scope, None),
            "reloadedCallingThread": self.reload_calling_thread(args, identity),
            "note": NEXT_LAUNCH_NOTE,
        }))
    }

    fn insert_mcp_server(&self, scope: &Scope, server: &Value) -> Result<(), String> {
        let global = match scope {
            Scope::Global => Vec::new(),
            Scope::Project { .. } => self.mcp_servers_in(&Scope::Global)?,
        };
        self.edit_mcp_servers(scope, |mut servers| {
            if servers
                .iter()
                .chain(&global)
                .any(|entry| entry["id"] == server["id"])
            {
                return Err(format!(
                    "An MCP server with id \"{}\" already exists.",
                    server["id"].as_str().unwrap_or("")
                ));
            }
            if servers
                .iter()
                .any(|entry| same_name(name_of(entry), name_of(server)))
            {
                return Err(format!(
                    "An MCP server named \"{}\" already exists in {}.",
                    name_of(server),
                    scope.label()
                ));
            }
            servers.push(server.clone());
            Ok(servers)
        })
    }

    fn update_mcp_server(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        opt_bool(args, "reloadCallingThread")?;
        let patch = args["patch"]
            .as_object()
            .ok_or_else(|| "patch must be an object.".to_owned())?;
        let explicit = self.scope_arg(args, identity)?;
        let (_, scope) = self.locate_mcp_server(id, explicit.clone(), identity)?;
        if let Some(name) = patch.get("name").and_then(Value::as_str) {
            check_name(name)?;
        }
        self.edit_mcp_servers(&scope, |mut servers| {
            let index = servers
                .iter()
                .position(|entry| entry["id"] == id)
                .ok_or_else(|| "The MCP server was removed. Check list_mcp_servers.".to_owned())?;
            let existing = &servers[index];
            let mut next = existing.clone();
            for field in [
                "name",
                "description",
                "enabled",
                "timeoutMs",
                "disabledTools",
            ] {
                if let Some(value) = patch.get(field) {
                    next[field] = value.clone();
                }
            }
            if let Some(transport) = patch.get("transport") {
                next["transport"] =
                    restore_redacted_mcp_transport(transport, &existing["transport"]);
            }
            let server = parse(&next)?;
            if contains_mcp_redaction(&server["transport"]) {
                return Err(
                    "The MCP transport contains a redacted value with no matching saved value."
                        .to_owned(),
                );
            }
            if servers
                .iter()
                .any(|entry| entry["id"] != id && same_name(name_of(entry), name_of(&server)))
            {
                return Err(format!(
                    "An MCP server named \"{}\" already exists in {}.",
                    name_of(&server),
                    scope.label()
                ));
            }
            servers[index] = server;
            Ok(servers)
        })?;
        let (server, _) = self.locate_mcp_server(id, Some(scope.clone()), identity)?;
        Ok(json!({
            "updated": true,
            "server": summary(&server, &scope, None),
            "reloadedCallingThread": self.reload_calling_thread(args, identity),
            "note": NEXT_LAUNCH_NOTE,
        }))
    }

    fn remove_mcp_server(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        opt_bool(args, "reloadCallingThread")?;
        let explicit = self.scope_arg(args, identity)?;
        let (_, scope) = self.locate_mcp_server(id, explicit, identity)?;
        self.edit_mcp_servers(&scope, |mut servers| {
            servers.retain(|entry| entry["id"] != id);
            Ok(servers)
        })?;
        let mut result = scope.view();
        result.remove("projectName");
        result.insert("removed".to_owned(), json!(true));
        result.insert("id".to_owned(), json!(id));
        result.insert(
            "reloadedCallingThread".to_owned(),
            json!(self.reload_calling_thread(args, identity)),
        );
        result.insert("note".to_owned(), json!(NEXT_LAUNCH_NOTE));
        Ok(Value::Object(result))
    }

    fn move_mcp_server(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        opt_bool(args, "reloadCallingThread")?;
        req_str(args, "scope")?;
        let destination = self
            .scope_arg(args, identity)?
            .ok_or_else(|| "scope is required".to_owned())?;
        let from = self.named_scope(
            opt_choice(args, "fromScope", &["global", "project"])?,
            opt_str(args, "fromProjectId")?,
            identity,
        )?;
        let (server, source) = self.locate_mcp_server(id, from, identity)?;
        if source == destination {
            return Err(format!(
                "The MCP server is already in {}.",
                destination.label()
            ));
        }
        // Stored definitions can differ only by defaults a write filled in.
        let unchanged = |entry: &Value| parse_mcp_server(entry) == parse_mcp_server(&server);
        // The destination first, so a failed source edit cannot lose the
        // definition. Retrying with fromScope removes a matching copy.
        self.edit_mcp_servers(&destination, |mut servers| {
            if let Some(same) = servers.iter().find(|entry| entry["id"] == id) {
                return if unchanged(same) {
                    Ok(servers)
                } else {
                    Err(format!(
                        "{} has a different MCP server with id \"{id}\".",
                        destination.label()
                    ))
                };
            }
            if servers
                .iter()
                .any(|entry| same_name(name_of(entry), name_of(&server)))
            {
                return Err(format!(
                    "{} already has an MCP server named \"{}\".",
                    destination.label(),
                    name_of(&server)
                ));
            }
            servers.push(server.clone());
            Ok(servers)
        })?;
        self.edit_mcp_servers(&source, |mut servers| {
            if servers
                .iter()
                .any(|entry| entry["id"] == id && !unchanged(entry))
            {
                return Err(
                    "The source changed during the move. Both definitions remain. Inspect them with list_mcp_servers."
                        .to_owned(),
                );
            }
            servers.retain(|entry| entry["id"] != id);
            Ok(servers)
        })?;
        let mut note = NEXT_LAUNCH_NOTE.to_owned();
        let mut in_wsl = false;
        for scope in [&source, &destination] {
            in_wsl |= self
                .scope_owner(scope)?
                .get("projectLocation")
                .is_some_and(|location| location["kind"] == "wsl");
        }
        if in_wsl && server["transport"]["type"] != "stdio" {
            note.push_str(
                " The source or destination is a WSL project, whose OAuth sign-ins are separate; re-authenticate if the server needs OAuth.",
            );
        }
        Ok(json!({
            "moved": true,
            "from": source.view(),
            "server": summary(&server, &destination, None),
            "reloadedCallingThread": self.reload_calling_thread(args, identity),
            "note": note,
        }))
    }
}
