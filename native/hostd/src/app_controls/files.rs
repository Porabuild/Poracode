//! Listing, reading, searching and editing the files of a project checkout.

use serde_json::{Value, json};

use super::checkout::Checkout;
use super::host::{arg, object, page_text, text};
use super::threads::page_bounds;
use super::*;

const READ_MAX_CHARS: u64 = 100_000;
const FIND_DEFAULT_LIMIT: u64 = 30;
const FIND_MAX_LIMIT: u64 = 100;

impl AppControlsMcpServer {
    pub(super) fn file_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        type Run = fn(&AppControlsMcpServer, &Value, &Checkout) -> Result<Value, String>;
        let run: Run = match name {
            "list_project_files" => Self::list_project_files,
            "read_project_file" => Self::read_project_file,
            "find_files" => Self::find_files,
            "manage_project_file" => Self::manage_project_file,
            _ => return None,
        };
        Some(self.check_args(name, args).and_then(|()| {
            let checkout = self.checkout(args, identity)?;
            run(self, args, &checkout)
        }))
    }

    fn list_project_files(&self, args: &Value, checkout: &Checkout) -> Result<Value, String> {
        let result = self.call_supervisor(
            "listProjectTree",
            checkout.request(json!({ "directoryPath": arg(args, "directoryPath") })),
        )?;
        let entries = result["entries"].as_array().map_or(&[][..], Vec::as_slice);
        let (start, end) = page_bounds(args, entries.len());
        let mut answer = json!({
            "projectId": checkout.project_id,
            "directoryPath": result["directoryPath"],
            "count": entries.len(),
            "entries": entries[start..end].iter().map(entry).collect::<Vec<_>>(),
        });
        if end < entries.len() {
            answer["nextOffset"] = json!(end);
        }
        Ok(answer)
    }

    fn find_files(&self, args: &Value, checkout: &Checkout) -> Result<Value, String> {
        let query = arg(args, "query").trim();
        if query.is_empty() {
            return Err("query must not be blank.".to_owned());
        }
        let limit = args["limit"].as_u64().unwrap_or(FIND_DEFAULT_LIMIT);
        let result = self.call_supervisor(
            "searchProjectTree",
            checkout.request(json!({ "query": query, "limit": limit })),
        )?;
        let entries: Vec<Value> = result["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .map(entry)
            .collect();
        Ok(json!({
            "projectId": checkout.project_id,
            "query": query,
            "count": entries.len(),
            "entries": entries,
        }))
    }

    fn read_project_file(&self, args: &Value, checkout: &Checkout) -> Result<Value, String> {
        let start = args["startLine"].as_u64();
        let end = args["endLine"].as_u64();
        if end.is_some_and(|end| end < start.unwrap_or(1)) {
            return Err("endLine must be at least startLine.".to_owned());
        }
        let result = self.call_supervisor(
            "readProjectFile",
            checkout.request(json!({ "path": args["path"] })),
        )?;
        if let Some(expected) = args["expectedModifiedAtMs"].as_f64()
            && result["modifiedAtMs"].as_f64() != Some(expected)
        {
            return Err(
                "The file modification time changed. Read the range again from the beginning."
                    .to_owned(),
            );
        }
        let mut answer = json!({
            "projectId": checkout.project_id,
            "path": args["path"],
            "status": result["status"],
        });
        let content = result["content"].as_str();
        let (Some("ready"), Some(content)) = (result["status"].as_str(), content) else {
            answer["note"] = json!(match result["status"].as_str() {
                Some("binary") => {
                    "This is a binary file, so its contents cannot be returned as text."
                }
                Some("too_large") => "This file is too large to read.",
                Some("unsupported") => "This file uses an unsupported text encoding.",
                _ => "The file could not be read as text.",
            });
            return Ok(answer);
        };
        answer["modifiedAtMs"] = result["modifiedAtMs"].clone();
        for key in ["startLine", "endLine"] {
            if let Some(value) = args.get(key) {
                answer[key] = value.clone();
            }
        }
        let page = page_text(
            select_lines(content, start.unwrap_or(1), end),
            args["offset"].as_u64().unwrap_or(0),
            args["maxChars"].as_u64().unwrap_or(READ_MAX_CHARS),
        );
        if let (Some(answer), Value::Object(page)) = (answer.as_object_mut(), page) {
            answer.extend(page);
        }
        Ok(answer)
    }

    fn manage_project_file(&self, args: &Value, checkout: &Checkout) -> Result<Value, String> {
        let action = arg(args, "action");
        let (method, extra, done): (&str, &[&str], &str) = match action {
            "write" => ("writeProjectFile", &["content", "baseModifiedAtMs"], ""),
            "create" => ("createProjectEntry", &["type"], "created"),
            "rename" => ("renameProjectEntry", &["nextName"], "renamed"),
            "move" => ("moveProjectEntry", &["nextParentPath"], "moved"),
            _ => ("deleteProjectEntry", &[], "deleted"),
        };
        let mut request = json!({ "path": args["path"] });
        for &key in extra {
            request[key] = args[key].clone();
        }
        if action == "move" {
            request["nextParentPath"] = json!(arg(args, "nextParentPath"));
        }
        let result = self.guarded(method, checkout.request(request.clone()))?;
        if action == "write" {
            return Ok(result);
        }
        if let Some(fields) = request.as_object_mut() {
            fields.insert("projectId".to_owned(), json!(checkout.project_id));
            fields.insert(done.to_owned(), json!(true));
        }
        Ok(request)
    }
}

fn entry(entry: &Value) -> Value {
    json!({ "path": entry["path"], "name": entry["name"], "type": entry["type"] })
}

/// Lines `start..=end`, counted from 1, with their line breaks.
fn select_lines(text: &str, start: u64, end: Option<u64>) -> &str {
    if start <= 1 && end.is_none() {
        return text;
    }
    let bytes = text.as_bytes();
    let mut line = 1;
    let mut from = 0;
    for (index, byte) in bytes.iter().enumerate() {
        // A CR before LF is part of that LF's break.
        let breaks = *byte == b'\n' || (*byte == b'\r' && bytes.get(index + 1) != Some(&b'\n'));
        if !breaks {
            continue;
        }
        if Some(line) == end {
            return &text[from..=index];
        }
        line += 1;
        if line == start {
            from = index + 1;
        }
    }
    if line < start { "" } else { &text[from..] }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let path = || json!({ "type": "string", "minLength": 1 });
    let number = || json!({ "type": "integer", "minimum": 0 });
    let line = || json!({ "type": "integer", "minimum": 1 });
    let scoped = |required: &[&str], mut properties: Value| {
        properties["projectId"] = path();
        properties["worktreePath"] = path();
        let mut required = required.to_vec();
        required.push("projectId");
        object(&required, properties)
    };
    let spec = |name, description, read_only, input| {
        tool(name, "files", description, read_only, false, input)
    };
    let change = |action: &str, required: &[&str], mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        properties["path"] = path();
        let mut required = required.to_vec();
        required.extend(["action", "path"]);
        scoped(&required, properties)
    };
    vec![
        spec(
            "list_project_files",
            "List one directory level, directories first. Omit directoryPath for the project root or pass a project-relative directory. Set limit to page large directories and pass nextOffset as offset with the same scope. count is the total number of entries.",
            true,
            scoped(
                &[],
                json!({
                    "directoryPath": text(),
                    "offset": number(),
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                }),
            ),
        ),
        spec(
            "read_project_file",
            "Read text from a project-relative path in the project root or a registered worktree. Optionally select a 1-based inclusive line range with startLine and endLine. Continue with nextOffset and the same line range. Offsets count UTF-16 code units within the selected text. Pass expectedModifiedAtMs from the first page to detect a changed file during continuation. Binary, oversized, or missing files return a status note.",
            true,
            scoped(
                &["path"],
                json!({
                    "path": path(),
                    "offset": number(),
                    "maxChars": { "type": "integer", "minimum": 2, "maximum": READ_MAX_CHARS, "default": READ_MAX_CHARS },
                    "startLine": line(),
                    "endLine": line(),
                    "expectedModifiedAtMs": { "type": "number", "minimum": 0 },
                }),
            ),
        ),
        spec(
            "find_files",
            "Fuzzy-search project file paths and names. Use limit to cap the number of matches.",
            true,
            scoped(
                &["query"],
                json!({
                    "query": { "type": "string", "minLength": 1, "maxLength": 500 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": FIND_MAX_LIMIT, "default": FIND_DEFAULT_LIMIT },
                }),
            ),
        ),
        spec(
            "manage_project_file",
            "Create, write, rename, move, or delete a file or directory within a Poracode project or registered worktree. Paths are relative to the selected checkout. Write requires baseModifiedAtMs from read_project_file so a concurrent editor change is protected. Delete requires the user's explicit authorization.",
            false,
            json!({ "type": "object", "oneOf": [
                change("write", &["content", "baseModifiedAtMs"], json!({
                    "content": text(),
                    "baseModifiedAtMs": { "type": "number", "minimum": 0 },
                })),
                change("create", &["type"], json!({
                    "type": { "type": "string", "enum": ["file", "directory"] },
                })),
                change("rename", &["nextName"], json!({ "nextName": path() })),
                change("move", &[], json!({ "nextParentPath": text() })),
                change("delete", &[], json!({})),
            ]}),
        ),
    ]
}

#[cfg(test)]
mod tests;
