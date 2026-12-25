//! Memory tools. Every call is scoped to the calling thread: an agent reads
//! global notes and those of its own project, and incognito threads see none.

use std::sync::Weak;

use serde_json::{Map, Value, json};

use super::arg_values::page;
use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, req_str, tool};
use crate::db::HOME_PROJECT_ID;
use crate::host_memory::{self, MemorySettings};

const SEARCH_RESULTS: usize = 8;
const PAGE_SIZE: u64 = 30;
const MAX_PAGE: u64 = 200;
const SCOPES: [&str; 2] = ["global", "project"];
const CATEGORIES: [&str; 4] = ["user", "feedback", "project", "reference"];
const POLARITIES: [&str; 3] = ["positive", "negative", "fact"];
const MODES: [&str; 3] = ["learn", "recall", "incognito"];

/// The verified thread a management call acts for.
struct Caller {
    thread_id: String,
    project_id: String,
}

impl AppControlsMcpServer {
    /// `None` when the operation is not a memory tool.
    pub(super) fn memory_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "search_memory" => self.search_memory(args, identity),
            "manage_memory" => self.manage_memory(args, identity),
            _ => return None,
        })
    }

    fn search_memory(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let needle = req_str(args, "query")?.trim().to_lowercase();
        if needle.is_empty() {
            return Err("query is required".to_owned());
        }
        let thread = self.caller_thread(identity)?;
        let project_id = thread.as_ref().and_then(|t| t["projectId"].as_str());
        if args["projectId"]
            .as_str()
            .is_some_and(|requested| Some(requested) != project_id)
        {
            return Err("Memory search is limited to the calling thread's project.".to_owned());
        }
        let empty = json!({ "entries": [] });
        if let Some(id) = identity.thread_id.as_deref().filter(|_| thread.is_some()) {
            if !identity.verified {
                return Err("Memory search could not verify the calling thread.".to_owned());
            }
            if self.thread_is_incognito(id)? {
                return Ok(empty);
            }
        }
        if !self.memory_settings()?.enabled {
            return Ok(empty);
        }
        // Without a known thread only global notes are visible.
        let rows = self.scoped_entries(project_id.unwrap_or(HOME_PROJECT_ID))?;
        const SEARCH_STOP_WORDS: &[&str] = &[
            "a", "an", "and", "are", "as", "at", "be", "by", "do", "for", "from", "how", "in",
            "is", "it", "of", "on", "or", "the", "to", "what", "when", "where", "why", "with",
        ];
        let mut all_terms: Vec<&str> = Vec::new();
        for term in needle.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-') {
            if term.chars().count() >= 2 && !all_terms.contains(&term) {
                all_terms.push(term);
            }
        }
        let non_stop: Vec<&str> = all_terms
            .iter()
            .copied()
            .filter(|term| !SEARCH_STOP_WORDS.contains(term))
            .collect();
        let terms = if non_stop.is_empty() {
            all_terms
        } else {
            non_stop
        };
        let mut scored: Vec<(usize, usize, &Value)> = rows
            .iter()
            .enumerate()
            .filter_map(|(idx, entry)| {
                let haystack = ["summary", "body", "quote"]
                    .map(|key| entry[key].as_str().unwrap_or(""))
                    .join("\n")
                    .to_lowercase();
                let exact = haystack.contains(&needle);
                let matched_terms = if terms.is_empty() {
                    usize::from(exact)
                } else {
                    let hay_words: std::collections::HashSet<&str> = haystack
                        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
                        .collect();
                    terms
                        .iter()
                        .filter(|term| {
                            if term.chars().count() <= 2 {
                                hay_words.contains(**term)
                            } else {
                                haystack.contains(**term)
                            }
                        })
                        .count()
                };
                if !exact && matched_terms == 0 {
                    return None;
                }
                let all_terms_matched = !terms.is_empty() && matched_terms == terms.len();
                let score = usize::from(exact) * 100
                    + usize::from(all_terms_matched) * 50
                    + matched_terms * 10;
                Some((score, idx, entry))
            })
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let found: Vec<&Value> = scored
            .into_iter()
            .take(SEARCH_RESULTS)
            .map(|(_, _, entry)| entry)
            .collect();
        if !found.is_empty() {
            let ids: Vec<&Value> = found.iter().map(|entry| &entry["id"]).collect();
            self.memory_op(
                "touch_memory_entries",
                &json!({ "ids": ids, "at": super::now_iso_utc() }),
            )?;
        }
        Ok(json!({
            "entries": found
                .iter()
                .map(|entry| pick(entry, &["id", "scope", "category", "summary", "confidence"]))
                .collect::<Vec<_>>()
        }))
    }

    fn manage_memory(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let action = req_str(args, "action")?;
        let caller = self.memory_caller(identity)?;
        let requested = match action {
            "save" => &args["entry"]["projectId"],
            _ => &args["projectId"],
        };
        if requested
            .as_str()
            .is_some_and(|requested| requested != caller.project_id)
        {
            return Err("Memory management is limited to the calling thread's project.".to_owned());
        }
        let result = match action {
            "status" => self.memory_status(&caller)?,
            "list" => return self.list_memory(args, &caller),
            "save" => self.save_memory(&args["entry"], &caller)?,
            "delete" => self.delete_memory(req_str(args, "id")?, &caller)?,
            "thread-mode" => self.set_thread_mode(args, &caller)?,
            "dream" => {
                let settings = self.memory_settings()?;
                if !settings.enabled {
                    return Err("Poracode memory is disabled.".to_owned());
                }
                match self.durable.as_ref().and_then(Weak::upgrade) {
                    Some(durable) => durable.run_memory_dream(true)?,
                    None => host_memory::dream(&self.db, &settings)?,
                }
            }
            "undo" => {
                let run = req_str(args, "runId")?;
                if self
                    .durable
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .is_some_and(|durable| durable.memory_dream_running())
                {
                    return Err(
                        "Wait for the current Dream run to finish before undoing.".to_owned()
                    );
                }
                if self.memory_op("read_memory_status", &json!({}))?["lastDreamRunId"] != run {
                    return Err(
                        "Pass the latest Dream run ID from manage_memory status.".to_owned()
                    );
                }
                self.memory_op(
                    "undo_memory_dream",
                    &json!({ "id": run, "now": super::now_iso_utc() }),
                )?
            }
            "sync" => self.sync_memory()?,
            "suggestions" => return self.list_suggestions(args, &caller),
            _ => self.decide_memory_suggestion(args, &caller)?,
        };
        Ok(json!({ "action": action, "result": result }))
    }

    /// The desktop client syncs, as only it holds the pairing grants.
    fn sync_memory(&self) -> Result<Value, String> {
        let desktop = self
            .desktop
            .as_ref()
            .ok_or("Memory sync requires the owning desktop client.")?;
        let settings = self.memory_settings()?;
        if !settings.enabled || !settings.sync_enabled {
            return Err("Cross-host memory sync is disabled.".to_owned());
        }
        let result = desktop.send("memory-sync", json!({ "version": 1 }))?;
        if result["type"] == "not-started" {
            return Err(result["message"]
                .as_str()
                .unwrap_or("The desktop did not start the sync.")
                .to_owned());
        }
        if !result["syncedHosts"].is_u64() || !result["changed"].is_boolean() {
            return Err("The desktop did not confirm the sync.".to_owned());
        }
        Ok(result)
    }

    fn memory_caller(&self, identity: &McpThreadIdentity) -> Result<Caller, String> {
        let unverified = "Memory management requires a verified calling thread.";
        if !identity.verified {
            return Err(unverified.to_owned());
        }
        let thread = self.caller_thread(identity)?.ok_or(unverified)?;
        let caller = Caller {
            thread_id: thread["id"].as_str().ok_or(unverified)?.to_owned(),
            project_id: thread["projectId"].as_str().ok_or(unverified)?.to_owned(),
        };
        if self.thread_is_incognito(&caller.thread_id)? {
            return Err("Memory management is unavailable in incognito threads.".to_owned());
        }
        Ok(caller)
    }

    fn memory_op(&self, name: &str, params: &Value) -> Result<Value, String> {
        self.db
            .execute_op(name, params)
            .map_err(|error| error.message)
    }

    fn thread_is_incognito(&self, thread_id: &str) -> Result<bool, String> {
        Ok(
            self.memory_op("read_memory_thread_mode", &json!({ "threadId": thread_id }))?
                == "incognito",
        )
    }

    fn memory_settings(&self) -> Result<MemorySettings, String> {
        let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
        Ok(MemorySettings::from_shared(&settings))
    }

    fn scoped_entries(&self, project_id: &str) -> Result<Vec<Value>, String> {
        let entries = self.memory_op(
            "read_memory_entries",
            &json!({
                "projectId": project_id,
                "repoKey": host_memory::repo_key(&self.db, project_id)?,
            }),
        )?;
        match entries {
            Value::Array(entries) => Ok(entries),
            _ => Err("The host database returned an unexpected result.".to_owned()),
        }
    }

    fn memory_status(&self, caller: &Caller) -> Result<Value, String> {
        host_memory::status(
            &self.db,
            &self.memory_settings()?,
            &json!({
                "threadId": caller.thread_id,
                "projectId": caller.project_id,
                "repoKey": host_memory::repo_key(&self.db, &caller.project_id)?,
            }),
        )
    }

    fn list_memory(&self, args: &Value, caller: &Caller) -> Result<Value, String> {
        let rows = self.scoped_entries(&caller.project_id)?;
        let rows = if args["includeBody"] == true {
            rows
        } else {
            rows.iter()
                .map(|entry| {
                    pick(
                        entry,
                        &[
                            "id",
                            "projectId",
                            "scope",
                            "category",
                            "summary",
                            "polarity",
                            "pinned",
                        ],
                    )
                })
                .collect()
        };
        Ok(memory_page(args, "list", &rows))
    }

    fn save_memory(&self, entry: &Value, caller: &Caller) -> Result<Value, String> {
        let mut input = entry.clone();
        input["action"] = json!("save");
        input["now"] = json!(super::now_iso_utc());
        if entry["scope"] == "project" {
            input["projectId"] = json!(caller.project_id);
            if entry["id"].is_null() {
                input["repoKey"] = json!(host_memory::repo_key(&self.db, &caller.project_id)?);
            }
        }
        let saved = self.edit_catalog(&input)?;
        self.events.publish(json!({
            "type": "memory-entry-upserted",
            "kind": "memory-entry-upserted",
            "entry": saved,
        }));
        Ok(saved)
    }

    fn delete_memory(&self, id: &str, caller: &Caller) -> Result<Value, String> {
        let result = self.edit_catalog(&json!({
            "action": "delete",
            "id": id,
            "projectId": caller.project_id,
            "repoKey": host_memory::repo_key(&self.db, &caller.project_id)?,
            "deletedAt": super::now_iso_utc(),
            "recordTombstone": true,
        }))?;
        self.events.publish(json!({
            "type": "memory-entry-deleted",
            "kind": "memory-entry-deleted",
            "entryId": id,
        }));
        Ok(result)
    }

    /// The writer checks the change against the row it will actually touch.
    fn edit_catalog(&self, input: &Value) -> Result<Value, String> {
        let result = self.memory_op("edit_memory_catalog", input)?;
        Err(match result["refusal"].as_str() {
            None => return Ok(result),
            Some("project_not_found") => "Project not found.",
            Some("memory_not_found") => "Memory not found.",
            Some("memory_scope_conflict") => "The memory scope has changed.",
            Some(_) => "Choose a valid memory scope.",
        }
        .to_owned())
    }

    fn set_thread_mode(&self, args: &Value, caller: &Caller) -> Result<Value, String> {
        if args["threadId"]
            .as_str()
            .is_some_and(|id| id != caller.thread_id)
        {
            return Err("Memory mode can only be changed for the calling thread.".to_owned());
        }
        let mode = &args["mode"];
        self.memory_op(
            "set_memory_thread_state",
            &json!({
                "threadId": caller.thread_id,
                "mode": mode,
                "updatedAt": super::now_iso_utc(),
            }),
        )?;
        Ok(json!({ "mode": mode }))
    }

    fn list_suggestions(&self, args: &Value, caller: &Caller) -> Result<Value, String> {
        let found = self.memory_op(
            "read_memory_suggestions",
            &json!({ "projectId": caller.project_id }),
        )?;
        let mut rows = found.as_array().cloned().unwrap_or_default();
        if args["includeBody"] != true {
            for row in &mut rows {
                row.as_object_mut().map(|row| row.remove("body"));
            }
        }
        Ok(memory_page(args, "suggestions", &rows))
    }

    fn decide_memory_suggestion(&self, args: &Value, caller: &Caller) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let found = self.memory_op("read_memory_suggestions", &json!({ "id": id }))?;
        let suggestion = &found[0];
        if suggestion.is_null()
            || suggestion["projectId"]
                .as_str()
                .is_some_and(|project| project != caller.project_id)
        {
            return Err("Pending skill suggestion not found in this memory scope.".to_owned());
        }
        let scope = args["scope"]
            .as_str()
            .or_else(|| suggestion["scope"].as_str())
            .unwrap_or("");
        let mut command = args.clone();
        command["scope"] = json!(scope);
        command["projectId"] = match scope {
            "project" => json!(caller.project_id),
            _ => Value::Null,
        };
        host_memory::decide_suggestion(&self.db, self.settings.data_root(), &command)
    }
}

fn pick(entry: &Value, keys: &[&str]) -> Value {
    keys.iter()
        .map(|key| ((*key).to_owned(), entry[*key].clone()))
        .collect::<Map<_, _>>()
        .into()
}

fn memory_page(args: &Value, action: &str, rows: &[Value]) -> Value {
    let mut reply = page(args, "entries", rows, Some(PAGE_SIZE), Value::clone);
    reply["action"] = json!(action);
    reply
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let action = |name: &str, required: &[&str], properties: Value| {
        let mut properties = properties.as_object().cloned().unwrap_or_default();
        properties.insert("action".to_owned(), json!({ "const": name }));
        let required = [&["action"], required].concat();
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let paged = json!({
        "projectId": text,
        "offset": { "type": "integer", "minimum": 0, "default": 0 },
        "limit": { "type": "integer", "minimum": 1, "maximum": MAX_PAGE, "default": PAGE_SIZE },
        "includeBody": { "type": "boolean", "default": false },
    });
    let entry = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["scope", "category", "summary", "body", "polarity", "pinned"],
        "properties": {
            "id": text,
            "scope": { "enum": SCOPES },
            "projectId": { "type": ["string", "null"] },
            "category": { "enum": CATEGORIES },
            "summary": text,
            "body": { "type": "string" },
            "polarity": { "enum": POLARITIES },
            "pinned": { "type": "boolean" },
            "quote": { "type": ["string", "null"] },
        },
    });
    vec![
        tool(
            "search_memory",
            "memory",
            "Search global memory and the calling thread's project memories across providers. Pass a short query. Returns at most eight matching summaries.",
            false,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["query"],
                "properties": { "query": text, "projectId": text },
            }),
        ),
        tool(
            "manage_memory",
            "memory",
            "Read or manage Poracode memory for a verified calling thread. status shows settings, thread mode and the latest Dream run ID. list and suggestions return global and current-project entries (30 per page, nextOffset continues; includeBody adds full text). save creates or edits an entry. delete uses the exact saved ID. thread-mode applies to the caller. dream consolidates memories across this host; undo takes the latest runId. suggestion approves or dismisses an exact pending ID. sync runs the desktop's Sync now across online paired hosts. Make changes only at the user's request and have them review a skill before approval.",
            false,
            false,
            json!({
                "type": "object",
                "oneOf": [
                    action("status", &[], json!({ "projectId": text })),
                    action("list", &[], paged.clone()),
                    action("save", &["entry"], json!({ "entry": entry })),
                    action("delete", &["id"], json!({ "id": text, "projectId": text })),
                    action("thread-mode", &["mode"], json!({ "threadId": text, "mode": { "enum": MODES } })),
                    action("dream", &[], json!({})),
                    action("undo", &["runId"], json!({ "runId": text })),
                    action("suggestions", &[], paged),
                    action("suggestion", &["id", "decision"], json!({
                        "id": text,
                        "decision": { "enum": ["approve", "dismiss"] },
                        "name": text,
                        "description": { "type": "string" },
                        "body": { "type": "string" },
                        "scope": { "enum": SCOPES },
                        "availability": { "enum": ["shared", "poracode"] },
                        "projectId": { "type": ["string", "null"] },
                    })),
                    action("sync", &[], json!({})),
                ],
            }),
        ),
    ]
}

#[cfg(test)]
mod tests;
