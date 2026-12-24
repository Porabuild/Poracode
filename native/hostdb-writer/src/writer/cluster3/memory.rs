//! Memory operations run under the writer's immediate transaction. Provider
//! inference happens outside SQLite. Scope, locks and cursors are checked here.
mod observations;
pub(super) use observations::analyze;
mod launch;
mod reads;
mod transcript;
use launch::render_launch;
pub(super) use reads::{next_slice, projects, schedule, spool, status, suggestions};
pub(super) use transcript::spool_deletions;
mod dream;
mod learning;
mod sync;
pub(super) use dream::{context, dream, undo};
pub(super) use learning::capture;
pub(super) use sync::sync;

use super::{op_delete_entry, op_upsert_entry};
use crate::migrations::transforms::is_home_project_id;
use crate::writer::{OpResult, failed, sql_failed};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::HashMap;

type RepoKeys = HashMap<String, String>;

fn parse<T: DeserializeOwned>(input: &Value) -> OpResult<T> {
    T::deserialize(input).map_err(|_| failed("Invalid memory request"))
}
fn value<T: Serialize>(input: T) -> OpResult<Value> {
    serde_json::to_value(input).map_err(|_| failed("Invalid memory result"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    scope: String,
    project_id: Option<String>,
    repo_key: Option<String>,
    category: String,
    summary: String,
    body: String,
    confidence: f64,
    polarity: String,
    quote: Option<String>,
    locked_by_user: bool,
    pinned: bool,
    archived: bool,
    usage_count: i64,
    last_used_at: Option<String>,
    created_at: String,
    updated_at: String,
    source: String,
}

impl Entry {
    fn save(&self, db: &Connection) -> OpResult<()> {
        op_upsert_entry(db, &value(self)?)?;
        Ok(())
    }
    fn applies(&self, project: Option<&str>, repo: Option<&str>) -> bool {
        self.scope == "global"
            || (self.scope == "project"
                && (project.is_some() && self.project_id.as_deref() == project
                    || repo.is_some() && self.repo_key.as_deref() == repo))
    }
}

fn remove(db: &Connection, id: &str, now: &str) -> OpResult<()> {
    op_delete_entry(db, &json!({"id":id,"deletedAt":now}))?;
    Ok(())
}

const COLUMNS: &str = "SELECT id,scope,project_id,repo_key,category,summary,body,confidence,
 polarity,quote,locked_by_user,pinned,archived,usage_count,last_used_at,created_at,updated_at,source
 FROM memory_entries";

fn read_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<Entry> {
    Ok(Entry {
        id: r.get(0)?,
        scope: r.get(1)?,
        project_id: r.get(2)?,
        repo_key: r.get(3)?,
        category: r.get(4)?,
        summary: r.get(5)?,
        body: r.get(6)?,
        confidence: r.get(7)?,
        polarity: r.get(8)?,
        quote: r.get(9)?,
        locked_by_user: r.get(10)?,
        pinned: r.get(11)?,
        archived: r.get(12)?,
        usage_count: r.get(13)?,
        last_used_at: r.get(14)?,
        created_at: r.get(15)?,
        updated_at: r.get(16)?,
        source: r.get(17)?,
    })
}

fn select(db: &Connection, condition: &str, args: impl rusqlite::Params) -> OpResult<Vec<Entry>> {
    let mut stmt = db
        .prepare_cached(&format!(
            "{COLUMNS} WHERE {condition} ORDER BY pinned DESC,confidence DESC,updated_at DESC"
        ))
        .map_err(sql_failed)?;
    let rows = stmt.query_map(args, read_entry).map_err(sql_failed)?;
    rows.collect::<Result<_, _>>().map_err(sql_failed)
}

fn entries(db: &Connection, all: bool) -> OpResult<Vec<Entry>> {
    select(db, if all { "1" } else { "archived=0" }, [])
}

fn scoped(db: &Connection, project: Option<&str>, repo: Option<&str>) -> OpResult<Vec<Entry>> {
    let project = project.filter(|id| !is_home_project_id(id));
    select(
        db,
        "archived=0 AND (scope='global' OR
 (scope='project' AND (project_id=?1 OR repo_key=?2)))",
        (project, project.and(repo)),
    )
}

pub(super) fn list(db: &Connection, input: &Value) -> OpResult<Value> {
    if let Some(id) = input["projectId"].as_str() {
        value(scoped(db, Some(id), input["repoKey"].as_str())?)
    } else {
        value(entries(db, false)?)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserSave {
    id: Option<String>,
    scope: String,
    project_id: Option<String>,
    repo_key: Option<String>,
    /// The project's repository, for a note that has no binding yet.
    #[serde(default)]
    host_repo_key: Option<String>,
    category: String,
    summary: String,
    body: String,
    polarity: String,
    pinned: bool,
    quote: Option<String>,
    now: String,
}

fn find(db: &Connection, id: &str) -> OpResult<Option<Entry>> {
    db.prepare_cached(&format!("{COLUMNS} WHERE id=?"))
        .map_err(sql_failed)?
        .query_row([id], read_entry)
        .optional()
        .map_err(sql_failed)
}

/// A remote edit is never an upsert. Check scope against the row we will
/// actually change, so a stale peer cannot recreate a deletion or move a note.
pub(super) fn edit_catalog(db: &Connection, input: &Value) -> OpResult<Value> {
    let project = input["projectId"].as_str();
    if let Some(id) = project
        && !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(sql_failed)?
    {
        return Ok(json!({"refusal":"project_not_found"}));
    }
    let old = input["id"]
        .as_str()
        .map(|id| find(db, id))
        .transpose()?
        .flatten();
    match input["action"].as_str() {
        Some("save") => {
            let scope = input["scope"].as_str();
            if let Some(previous) = old {
                if Some(previous.scope.as_str()) != scope
                    || previous.project_id.as_deref() != project
                {
                    return Ok(json!({"refusal":"memory_scope_conflict"}));
                }
            } else if input["id"].is_string() {
                return Ok(json!({"refusal":"memory_not_found"}));
            } else if scope == Some("project") && project.is_none_or(is_home_project_id) {
                return Ok(json!({"refusal":"invalid_memory_scope"}));
            }
            if scope == Some("global") && (project.is_some() || input["category"] == "project") {
                return Ok(json!({"refusal":"invalid_memory_scope"}));
            }
            save_user(db, input)
        }
        Some("delete") => {
            if let Some(id) = project
                && let Some(previous) = old
            {
                let visible = Some(id).filter(|id| !is_home_project_id(id));
                if previous.archived
                    || !previous.applies(visible, visible.and(input["repoKey"].as_str()))
                {
                    return Ok(json!({"refusal":"memory_not_found"}));
                }
            }
            op_delete_entry(db, input)?;
            Ok(json!({"ok":true}))
        }
        _ => Err(failed("Invalid catalog action")),
    }
}

/// Preserve usage and creation metadata from the latest committed version.
/// Changing projects must not carry a previous repository binding with it.
pub(super) fn save_user(db: &Connection, input: &Value) -> OpResult<Value> {
    let mut user: UserSave = parse(input)?;
    let id = user.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let old = find(db, &id)?;
    // Saved notes reach model prompts and synced hosts, so secrets and memory
    // tags are removed before they are stored.
    let summary = transcript::sanitize_memory_summary(&user.summary);
    user.body = if user.body == user.summary {
        summary.clone()
    } else {
        transcript::sanitize_memory_summary(&user.body)
    };
    user.summary = summary;
    if user.summary.is_empty() {
        return Err(failed("Memory text is empty."));
    }
    match user.scope.as_str() {
        "global" => {
            if user.category == "project" {
                return Err(failed("Project memories require project scope."));
            }
            user.project_id = None;
            user.repo_key = None;
        }
        "project" => {
            if user.repo_key.is_none()
                && let Some(previous) = &old
                && previous.scope == "project"
                && previous.project_id == user.project_id
            {
                user.repo_key = previous.repo_key.clone();
            }
            if user.project_id.as_deref().is_none_or(is_home_project_id) && user.repo_key.is_none()
            {
                return Err(failed("Pick a project for a project memory."));
            }
            user.repo_key = user.repo_key.take().or(user.host_repo_key.take());
        }
        _ => return Err(failed("Invalid memory scope")),
    }
    let entry = Entry {
        id,
        scope: user.scope,
        project_id: user.project_id,
        repo_key: user.repo_key,
        category: user.category,
        summary: user.summary,
        body: user.body,
        confidence: 1.0,
        polarity: user.polarity,
        quote: user.quote,
        locked_by_user: true,
        pinned: user.pinned,
        archived: false,
        usage_count: old.as_ref().map_or(0, |e| e.usage_count),
        last_used_at: old.as_ref().and_then(|e| e.last_used_at.clone()),
        created_at: old
            .as_ref()
            .map_or_else(|| user.now.clone(), |e| e.created_at.clone()),
        updated_at: user.now,
        source: "user".into(),
    };
    entry.save(db)?;
    if entry.repo_key.is_none() && old.is_some_and(|e| e.repo_key.is_some()) {
        db.execute(
            "UPDATE memory_entries SET repo_key=NULL WHERE id=?",
            [&entry.id],
        )
        .map_err(sql_failed)?;
    }
    value(entry)
}

fn statement(s: &str) -> String {
    let mut key = String::with_capacity(s.len());
    let mut separator = false;
    for ch in s.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() {
            if separator && !key.is_empty() {
                key.push(' ');
            }
            key.push(ch);
            separator = false;
        } else {
            separator = true;
        }
    }
    key
}

pub(super) fn thread_mode(db: &Connection, input: &Value) -> OpResult<Value> {
    let thread = crate::writer::req_str(input, "threadId")?;
    let mode = db
        .query_row(
            "SELECT COALESCE((SELECT mode FROM memory_thread_state WHERE thread_id=?),'learn')",
            [thread],
            |r| r.get::<_, String>(0),
        )
        .map_err(sql_failed)?;
    Ok(Value::String(mode))
}

pub(super) fn launch(db: &Connection, input: &Value) -> OpResult<Value> {
    render_launch(db, input)
}
