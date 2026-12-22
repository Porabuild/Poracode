//! The `search` tool. Message hits come from the conversation index, which
//! holds user text and final replies only, never tool or reasoning content.

use serde_json::{Value, json};

use super::AppControlsMcpServer;

const FILE_RESULTS: usize = 50;
const SCOPES: [&str; 5] = ["threads", "messages", "projects", "files", "all"];

impl AppControlsMcpServer {
    pub(super) fn search_tool(&self, args: &Value) -> Result<Value, String> {
        let object = args
            .as_object()
            .ok_or_else(|| "Expected an object.".to_owned())?;
        if let Some(key) = object.keys().find(|key| {
            !["query", "scope", "projectId", "cursor", "includeArchived"].contains(&key.as_str())
        }) {
            return Err(format!("Unrecognized key: {key}"));
        }
        let text = |key: &str| match &args[key] {
            Value::Null => Ok(None),
            value => value
                .as_str()
                .filter(|value| !value.is_empty())
                .map(Some)
                .ok_or_else(|| format!("{key} must be a non-empty string.")),
        };
        let query = text("query")?.map(str::trim).unwrap_or("");
        if query.is_empty() || query.encode_utf16().count() > 500 {
            return Err("query must be between 1 and 500 characters.".to_owned());
        }
        let scope = text("scope")?;
        if scope.is_some_and(|scope| !SCOPES.contains(&scope)) {
            return Err(format!("scope must be one of: {}", SCOPES.join(", ")));
        }
        let project_id = text("projectId")?;
        let cursor = text("cursor")?;
        if cursor.is_some() && !matches!(scope, None | Some("messages" | "all")) {
            return Err("Search cursors require scope 'messages' or 'all'.".to_owned());
        }
        let include_archived = match &args["includeArchived"] {
            Value::Null => true,
            value => value
                .as_bool()
                .ok_or_else(|| "includeArchived must be a boolean.".to_owned())?,
        };
        // A cursor continues the message page without repeating other results.
        let scope = if cursor.is_some() {
            "messages"
        } else {
            scope.unwrap_or("all")
        };
        if scope == "files" && project_id.is_none() {
            return Err("A projectId is required to search files.".to_owned());
        }
        let wants = |wanted: &str| scope == "all" || scope == wanted;
        let needle = query.to_lowercase();
        let matches = |value: &str| value.to_lowercase().contains(&needle);
        let mut result = json!({ "query": query, "scope": scope });

        if wants("messages") {
            let mut search = json!({
                "version": "1",
                "query": query,
                "includeArchived": include_archived.to_string(),
            });
            if let Some(project_id) = project_id {
                search["projectId"] = json!(project_id);
            }
            if let Some(cursor) = cursor {
                search["cursor"] = json!(cursor);
            }
            let read = |name: &str, params: &Value| {
                self.db
                    .execute_op(name, params)
                    .map_err(|error| error.message)
            };
            read("index_pending_conversations", &json!({}))?;
            let page = read("read_conversation_search", &json!({ "query": search }))?;
            if let Some(message) = page["$poracodeCursorError"].as_str() {
                return Err(message.to_owned());
            }
            result["messages"] = page;
        }
        if wants("threads") {
            let threads = self.db.threads(None)?;
            result["threads"] = threads
                .as_array()
                .into_iter()
                .flatten()
                .filter(|thread| thread["title"].as_str().is_some_and(matches))
                .map(|thread| {
                    json!({
                        "threadId": thread["id"],
                        "title": thread["title"],
                        "projectId": thread["projectId"],
                        "status": thread["status"],
                    })
                })
                .collect();
        }
        if wants("projects") {
            let projects = self.db.projects()?;
            result["projects"] = projects
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|project| {
                    let location = &project["location"];
                    let key = if location["kind"] == "wsl" {
                        "linuxPath"
                    } else {
                        "path"
                    };
                    let name = project["name"].as_str().unwrap_or("");
                    let path = location[key].as_str().unwrap_or("");
                    (matches(name) || matches(path))
                        .then(|| json!({ "id": project["id"], "name": name, "path": path }))
                })
                .collect();
        }
        if let Some(project_id) = project_id.filter(|_| wants("files")) {
            result["files"] = self.search_project_files(project_id, query)?;
        }
        Ok(result)
    }

    fn search_project_files(&self, project_id: &str, query: &str) -> Result<Value, String> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|error| error.message)?;
        if project.is_null() {
            return Err(format!("Project not found: {project_id}"));
        }
        let found = self.call_supervisor(
            "searchProjectFiles",
            json!({
                "projectLocation": project["location"],
                "query": query,
                "limit": FILE_RESULTS,
            }),
        )?;
        let entries: Vec<Value> = found["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|entry| {
                json!({ "path": entry["path"], "name": entry["name"], "type": entry["type"] })
            })
            .collect();
        let mut result = json!({
            "projectId": project_id,
            "totalIndexed": found["totalIndexed"],
            "count": entries.len(),
        });
        if entries.len() >= FILE_RESULTS {
            result["truncated"] = json!(true);
            result["note"] = json!(format!("Showing first {FILE_RESULTS} matches."));
        }
        result["entries"] = Value::Array(entries);
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
