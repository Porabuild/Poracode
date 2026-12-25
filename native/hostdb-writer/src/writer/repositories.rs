//! Repositories of multi-repository projects (schema 86): the user's choices
//! per project, the checkouts Poracode put in a thread folder, and what a
//! checkpoint recorded per repository.
//!
//! Every write is one transaction, so a set of rows is saved whole or not at
//! all. Worktree rows have no owner in the database that could remove them:
//! they describe folders on disk and go only when the caller says so.

use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{
    OpError, OpResult, failed, json_string, now_iso, params_string_array, req_str, sql_failed,
};

/// What the user chose for one repository of a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectRepositoryRow {
    pub repository_id: String,
    /// `root`, `found` or `added`.
    pub source: String,
    /// Relative to the project for a found repository, absolute for an added one.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_script: Option<String>,
    /// JSON array of strings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy_patterns: Option<Value>,
}

/// The stored choices of a project.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepositoryChoices {
    pub repositories: Vec<ProjectRepositoryRow>,
    /// The repositories the last thread used. `None` before the first one.
    #[serde(default)]
    pub last_selection: Option<Vec<String>>,
}

/// One checkout in a thread folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorktreeRepositoryRow {
    pub worktree_path: String,
    pub repository_id: String,
    pub project_id: String,
    pub name: String,
    /// `posix`, `windows` or `wsl`; both paths belong to it.
    pub location_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location_distro: Option<String>,
    /// The checkout this worktree was made from. Cleanup runs there.
    pub source_path: String,
    pub checkout_path: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    /// Nothing without this may ever be deleted from disk.
    pub created_by_us: bool,
    /// `creating`, `ready` or `removing`.
    pub state: String,
    /// The request that made this checkout. A retry finds its result by it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_key: Option<String>,
    /// Loose files copied into a plain thread folder, by name with their
    /// SHA-256. Only one row of a folder has them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copied_files: Option<Value>,
}

/// What a checkpoint recorded for one repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckpointRepositoryRow {
    pub thread_id: String,
    pub checkpoint_item_id: String,
    pub repository_id: String,
    /// `posix`, `windows` or `wsl`; both paths belong to it.
    pub location_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location_distro: Option<String>,
    pub checkout_path: String,
    /// Holds the refs. Shared by all worktrees of the repository, so the refs
    /// can still be removed after the checkout is gone.
    pub git_dir: String,
    /// `None` for a repository without a commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_commit: Option<String>,
    /// `None` for a repository that had no changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_commit: Option<String>,
    pub captured_at: String,
    /// The checkpoint a finished turn started from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_item_id: Option<String>,
    /// What the turn changed here. `None` when it changed nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed_files: Option<Value>,
    /// A ref, or the commit itself when there was nothing to save.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_snapshot_ref: Option<String>,
    /// `none`, `prepared` (safety snapshot taken), `restoring`, `restored` or
    /// `rolling_back`.
    pub restore_phase: String,
}

pub(super) fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    Some(match op {
        "read_project_repositories" => read_choices(conn, params),
        "add_project_repository" => add_choice(conn, params),
        "patch_project_repository" => patch_choice(conn, params),
        "remove_project_repository" => remove_choice(conn, params),
        "set_project_repository_selection" => set_selection(conn, params),
        "read_worktree_repositories" => read_worktrees(conn, params),
        "save_worktree_repositories" => save_worktrees(conn, params),
        "delete_worktree_repositories" => delete_worktrees(conn, params),
        "read_checkpoint_repositories" => read_checkpoints(conn, params),
        "save_checkpoint_repositories" => save_checkpoints(conn, params),
        "set_checkpoint_repository_phase" => set_checkpoint_phase(conn, params),
        "delete_checkpoint_repositories" => delete_checkpoints(conn, params),
        "read_checkpoint_turns" => read_turns(conn, params),
        "read_checkpoint_ref_cleanup" => read_ref_cleanup(conn),
        "finish_checkpoint_ref_cleanup" => finish_ref_cleanup(conn, params),
        _ => return None,
    })
}

fn write(conn: &Connection) -> OpResult<Transaction<'_>> {
    Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)
}

fn rows<T: DeserializeOwned>(params: &Value) -> OpResult<Vec<T>> {
    Vec::<T>::deserialize(&params["repositories"])
        .map_err(|error| failed(format!("Invalid repository rows: {error}")))
}

fn reply<T: Serialize>(value: &T) -> OpResult<Value> {
    serde_json::to_value(value).map_err(|error| failed(error.to_string()))
}

fn optional(params: &Value, key: &str) -> OpResult<Option<String>> {
    match &params[key] {
        Value::Null => Ok(None),
        Value::String(value) => Ok(Some(value.clone())),
        _ => Err(failed(format!("{key} must be a string"))),
    }
}

fn require_project(tx: &Transaction<'_>, id: &str) -> OpResult<()> {
    let known: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
            [id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if known {
        Ok(())
    } else {
        Err(OpError::new("project_not_found", "Project not found."))
    }
}

/// Stored JSON that does not parse is an error: dropping it silently would
/// lose a setting or a turn's files without anyone noticing.
fn json_column(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<Value>> {
    row.get::<_, Option<String>>(index)?
        .map(|raw| {
            serde_json::from_str(&raw).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    index,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
        })
        .transpose()
}

fn read_choices(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project = req_str(params, "projectId")?;
    let repositories = conn
        .prepare_cached(
            "SELECT repository_id,source,path,description,base_branch,hidden,setup_script,
                    copy_patterns_json
             FROM project_repositories WHERE project_id=? ORDER BY created_at,rowid",
        )
        .map_err(sql_failed)?
        .query_map([&project], |row| {
            Ok(ProjectRepositoryRow {
                repository_id: row.get(0)?,
                source: row.get(1)?,
                path: row.get(2)?,
                description: row.get(3)?,
                base_branch: row.get(4)?,
                hidden: row.get(5)?,
                setup_script: row.get(6)?,
                copy_patterns: json_column(row, 7)?,
            })
        })
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    let selection: Option<String> = conn
        .query_row(
            "SELECT repository_ids_json FROM project_repository_selections WHERE project_id=?",
            [&project],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    let last_selection = selection
        .map(|raw| serde_json::from_str(&raw).map_err(|error| failed(error.to_string())))
        .transpose()?;
    reply(&ProjectRepositoryChoices {
        repositories,
        last_selection,
    })
}

fn add_choice(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project = req_str(params, "projectId")?;
    let id = req_str(params, "repositoryId")?;
    let path = req_str(params, "path")?;
    let tx = write(conn)?;
    require_project(&tx, &project)?;
    let taken: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM project_repositories
              WHERE project_id=? AND (repository_id=? OR (source='added' AND path=?)))",
            [&project, &id, &path],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if taken {
        return Err(OpError::new(
            "repository_already_added",
            "This repository is already in the project.",
        ));
    }
    let now = now_iso();
    tx.execute(
        "INSERT INTO project_repositories(project_id,repository_id,source,path,created_at,updated_at)
         VALUES (?1,?2,'added',?3,?4,?4)",
        params![project, id, path, now],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

/// Changes only the keys present in `patch`; `null` clears one. Two clients
/// editing different settings of a repository therefore keep both edits.
fn patch_choice(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project = req_str(params, "projectId")?;
    let id = req_str(params, "repositoryId")?;
    let source = req_str(params, "source")?;
    let path = optional(params, "path")?.unwrap_or_default();
    let patch = params["patch"]
        .as_object()
        .ok_or_else(|| failed("patch is required"))?;
    let columns = patch_columns(patch)?;
    let tx = write(conn)?;
    require_project(&tx, &project)?;
    let now = now_iso();
    // An added repository exists only as its row, so an edit that lost a race
    // with its removal must not bring it back.
    if source == "added" {
        let known: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM project_repositories
                  WHERE project_id=? AND repository_id=? AND source='added')",
                [&project, &id],
                |row| row.get(0),
            )
            .map_err(sql_failed)?;
        if !known {
            return Err(OpError::new(
                "repository_not_found",
                "This repository is not in the project.",
            ));
        }
    } else {
        tx.execute(
            "INSERT INTO project_repositories(project_id,repository_id,source,path,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?5) ON CONFLICT(project_id,repository_id) DO NOTHING",
            params![project, id, source, path, now],
        )
        .map_err(sql_failed)?;
    }
    for (column, value) in columns {
        tx.execute(
            &format!(
                "UPDATE project_repositories SET {column}=?,updated_at=?
                 WHERE project_id=? AND repository_id=?"
            ),
            params![value, now, project, id],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn patch_columns(
    patch: &Map<String, Value>,
) -> OpResult<Vec<(&'static str, rusqlite::types::Value)>> {
    use rusqlite::types::Value as Sql;
    let text = |value: &Value| match value {
        Value::Null => Ok(Sql::Null),
        Value::String(text) => Ok(Sql::Text(text.clone())),
        _ => Err(failed("Invalid repository setting")),
    };
    patch
        .iter()
        .map(|(key, value)| {
            Ok(match key.as_str() {
                "description" => ("description", text(value)?),
                "baseBranch" => ("base_branch", text(value)?),
                "setupScript" => ("setup_script", text(value)?),
                "hidden" => match value.as_bool() {
                    Some(hidden) => ("hidden", Sql::Integer(hidden.into())),
                    None => return Err(failed("hidden must be a boolean")),
                },
                "copyPatterns" => match value {
                    Value::Null => ("copy_patterns_json", Sql::Null),
                    Value::Array(items) if items.iter().all(Value::is_string) => {
                        ("copy_patterns_json", Sql::Text(json_string(value)))
                    }
                    _ => return Err(failed("copyPatterns must hold strings")),
                },
                other => return Err(failed(format!("Unknown repository setting: {other}"))),
            })
        })
        .collect()
}

/// Forgets an added repository; the folder is not touched. Whether there was one.
fn remove_choice(conn: &Connection, params: &Value) -> OpResult<Value> {
    let removed = conn
        .execute(
            "DELETE FROM project_repositories
             WHERE project_id=? AND repository_id=? AND source='added'",
            [
                req_str(params, "projectId")?,
                req_str(params, "repositoryId")?,
            ],
        )
        .map_err(sql_failed)?;
    Ok(json!(removed > 0))
}

fn set_selection(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project = req_str(params, "projectId")?;
    let ids = params_string_array(params, "repositoryIds")?;
    let tx = write(conn)?;
    require_project(&tx, &project)?;
    tx.execute(
        "INSERT INTO project_repository_selections(project_id,repository_ids_json,updated_at)
         VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET
           repository_ids_json=excluded.repository_ids_json,updated_at=excluded.updated_at",
        params![project, json_string(&json!(ids)), now_iso()],
    )
    .map_err(sql_failed)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

/// Rows of one thread folder, of one project, or all of them.
fn read_worktrees(conn: &Connection, params: &Value) -> OpResult<Value> {
    let found = conn
        .prepare_cached(
            "SELECT worktree_path,repository_id,project_id,name,location_kind,location_distro,
                    source_path,checkout_path,branch,base_ref,base_commit,created_by_us,state,
                    operation_key,copied_files_json
             FROM worktree_repositories
             WHERE (?1 IS NULL OR worktree_path=?1) AND (?2 IS NULL OR project_id=?2)
             ORDER BY worktree_path,repository_id<>'',created_at,rowid",
        )
        .map_err(sql_failed)?
        .query_map(
            params![
                optional(params, "worktreePath")?,
                optional(params, "projectId")?
            ],
            |row| {
                Ok(WorktreeRepositoryRow {
                    worktree_path: row.get(0)?,
                    repository_id: row.get(1)?,
                    project_id: row.get(2)?,
                    name: row.get(3)?,
                    location_kind: row.get(4)?,
                    location_distro: row.get(5)?,
                    source_path: row.get(6)?,
                    checkout_path: row.get(7)?,
                    branch: row.get(8)?,
                    base_ref: row.get(9)?,
                    base_commit: row.get(10)?,
                    created_by_us: row.get(11)?,
                    state: row.get(12)?,
                    operation_key: row.get(13)?,
                    copied_files: json_column(row, 14)?,
                })
            },
        )
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    reply(&found)
}

fn save_worktrees(conn: &Connection, params: &Value) -> OpResult<Value> {
    let rows: Vec<WorktreeRepositoryRow> = rows(params)?;
    let now = now_iso();
    let tx = write(conn)?;
    for row in &rows {
        tx.prepare_cached(
            "INSERT INTO worktree_repositories(worktree_path,repository_id,project_id,name,
                 location_kind,location_distro,source_path,checkout_path,branch,base_ref,
                 base_commit,created_by_us,state,operation_key,copied_files_json,
                 created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?16)
             ON CONFLICT(worktree_path,repository_id) DO UPDATE SET
               project_id=excluded.project_id,name=excluded.name,
               location_kind=excluded.location_kind,location_distro=excluded.location_distro,
               source_path=excluded.source_path,checkout_path=excluded.checkout_path,
               branch=excluded.branch,base_ref=excluded.base_ref,base_commit=excluded.base_commit,
               created_by_us=excluded.created_by_us,state=excluded.state,
               operation_key=excluded.operation_key,
               copied_files_json=excluded.copied_files_json,updated_at=excluded.updated_at",
        )
        .map_err(sql_failed)?
        .execute(params![
            row.worktree_path,
            row.repository_id,
            row.project_id,
            row.name,
            row.location_kind,
            row.location_distro,
            row.source_path,
            row.checkout_path,
            row.branch,
            row.base_ref,
            row.base_commit,
            row.created_by_us,
            row.state,
            row.operation_key,
            row.copied_files.as_ref().map(json_string),
            now
        ])
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(json!(rows.len()))
}

fn delete_worktrees(conn: &Connection, params: &Value) -> OpResult<Value> {
    let deleted = conn
        .execute(
            "DELETE FROM worktree_repositories
             WHERE worktree_path=?1 AND (?2 IS NULL OR repository_id=?2)",
            params![
                req_str(params, "worktreePath")?,
                optional(params, "repositoryId")?
            ],
        )
        .map_err(sql_failed)?;
    Ok(json!(deleted))
}

/// Rows of one checkpoint, of a thread, or (`unsettled`) every row a crash
/// left in the middle of a restore.
fn read_checkpoints(conn: &Connection, params: &Value) -> OpResult<Value> {
    let found = conn
        .prepare_cached(
            "SELECT thread_id,checkpoint_item_id,repository_id,location_kind,location_distro,
                    checkout_path,git_dir,head_commit,snapshot_ref,snapshot_commit,captured_at,
                    base_item_id,changed_files_json,safety_snapshot_ref,restore_phase
             FROM checkpoint_repositories
             WHERE (?1 IS NULL OR thread_id=?1) AND (?2 IS NULL OR checkpoint_item_id=?2)
               AND (?3=0 OR restore_phase<>'none')
             ORDER BY thread_id,created_at,checkpoint_item_id,rowid",
        )
        .map_err(sql_failed)?
        .query_map(
            params![
                optional(params, "threadId")?,
                optional(params, "checkpointItemId")?,
                params["unsettled"] == true
            ],
            |row| {
                Ok(CheckpointRepositoryRow {
                    thread_id: row.get(0)?,
                    checkpoint_item_id: row.get(1)?,
                    repository_id: row.get(2)?,
                    location_kind: row.get(3)?,
                    location_distro: row.get(4)?,
                    checkout_path: row.get(5)?,
                    git_dir: row.get(6)?,
                    head_commit: row.get(7)?,
                    snapshot_ref: row.get(8)?,
                    snapshot_commit: row.get(9)?,
                    captured_at: row.get(10)?,
                    base_item_id: row.get(11)?,
                    changed_files: json_column(row, 12)?,
                    safety_snapshot_ref: row.get(13)?,
                    restore_phase: row.get(14)?,
                })
            },
        )
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    reply(&found)
}

fn save_checkpoints(conn: &Connection, params: &Value) -> OpResult<Value> {
    let rows: Vec<CheckpointRepositoryRow> = rows(params)?;
    let now = now_iso();
    let tx = write(conn)?;
    for row in &rows {
        tx.prepare_cached(
            "INSERT INTO checkpoint_repositories(thread_id,checkpoint_item_id,repository_id,
                 location_kind,location_distro,checkout_path,git_dir,head_commit,snapshot_ref,
                 snapshot_commit,captured_at,base_item_id,changed_files_json,
                 safety_snapshot_ref,restore_phase,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?16)
             ON CONFLICT(thread_id,checkpoint_item_id,repository_id) DO UPDATE SET
               location_kind=excluded.location_kind,location_distro=excluded.location_distro,
               checkout_path=excluded.checkout_path,git_dir=excluded.git_dir,
               head_commit=excluded.head_commit,snapshot_ref=excluded.snapshot_ref,
               snapshot_commit=excluded.snapshot_commit,captured_at=excluded.captured_at,
               base_item_id=excluded.base_item_id,changed_files_json=excluded.changed_files_json,
               safety_snapshot_ref=excluded.safety_snapshot_ref,
               restore_phase=excluded.restore_phase,updated_at=excluded.updated_at",
        )
        .map_err(sql_failed)?
        .execute(params![
            row.thread_id,
            row.checkpoint_item_id,
            row.repository_id,
            row.location_kind,
            row.location_distro,
            row.checkout_path,
            row.git_dir,
            row.head_commit,
            row.snapshot_ref,
            row.snapshot_commit,
            row.captured_at,
            row.base_item_id,
            row.changed_files.as_ref().map(json_string),
            row.safety_snapshot_ref,
            row.restore_phase,
            now
        ])
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(json!(rows.len()))
}

/// Records restore progress. `safetySnapshotRef` is left alone when absent and
/// cleared by `null`.
fn set_checkpoint_phase(conn: &Connection, params: &Value) -> OpResult<Value> {
    let changed = conn
        .execute(
            "UPDATE checkpoint_repositories SET restore_phase=?1,updated_at=?2,
                 safety_snapshot_ref=CASE WHEN ?3 THEN ?4 ELSE safety_snapshot_ref END
             WHERE thread_id=?5 AND checkpoint_item_id=?6
               AND (?7 IS NULL OR repository_id=?7)",
            params![
                req_str(params, "restorePhase")?,
                now_iso(),
                params.get("safetySnapshotRef").is_some(),
                optional(params, "safetySnapshotRef")?,
                req_str(params, "threadId")?,
                req_str(params, "checkpointItemId")?,
                optional(params, "repositoryId")?
            ],
        )
        .map_err(sql_failed)?;
    Ok(json!(changed))
}

fn delete_checkpoints(conn: &Connection, params: &Value) -> OpResult<Value> {
    let deleted = conn
        .execute(
            "DELETE FROM checkpoint_repositories
             WHERE thread_id=?1 AND (?2 IS NULL OR checkpoint_item_id=?2)",
            params![
                req_str(params, "threadId")?,
                optional(params, "checkpointItemId")?
            ],
        )
        .map_err(sql_failed)?;
    Ok(json!(deleted))
}

/// Every checkpoint of a thread with the files its turn changed, without the
/// rows of the repositories nothing happened in.
fn read_turns(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread = req_str(params, "threadId")?;
    let mut turns = conn
        .prepare_cached(
            "SELECT checkpoint_item_id,MIN(captured_at),MAX(base_item_id),
                    COALESCE(MAX(CASE WHEN repository_id='' THEN COALESCE(snapshot_commit,head_commit) END),
                             MAX(COALESCE(snapshot_commit,head_commit))),
                    json_group_array(repository_id)
             FROM checkpoint_repositories WHERE thread_id=?
             GROUP BY checkpoint_item_id ORDER BY MIN(created_at),checkpoint_item_id",
        )
        .map_err(sql_failed)?
        .query_map([&thread], |row| {
            let mut repositories: Vec<String> =
                serde_json::from_str(&row.get::<_, String>(4)?).unwrap_or_default();
            repositories.sort_unstable();
            Ok(CheckpointTurn {
                checkpoint_item_id: row.get(0)?,
                captured_at: row.get(1)?,
                base_item_id: row.get(2)?,
                commit: row.get(3)?,
                repositories,
                changed: Vec::new(),
            })
        })
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    let positions: std::collections::HashMap<String, usize> = turns
        .iter()
        .enumerate()
        .map(|(index, turn)| (turn.checkpoint_item_id.clone(), index))
        .collect();
    let changed = conn
        .prepare_cached(
            "SELECT checkpoint_item_id,repository_id,changed_files_json
             FROM checkpoint_repositories WHERE thread_id=? AND changed_files_json IS NOT NULL
             ORDER BY checkpoint_item_id,rowid",
        )
        .map_err(sql_failed)?
        .query_map([&thread], |row| {
            let files = json_column(row, 2)?.unwrap_or_default();
            Ok((row.get::<_, String>(0)?, (row.get(1)?, files)))
        })
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    for (item, files) in changed {
        if let Some(turn) = positions.get(&item).and_then(|at| turns.get_mut(*at)) {
            turn.changed.push(files);
        }
    }
    reply(&turns)
}

/// One checkpoint of a thread as clients list it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointTurn {
    pub checkpoint_item_id: String,
    pub captured_at: String,
    pub base_item_id: Option<String>,
    /// Of the root, or of any repository when the root has none.
    pub commit: Option<String>,
    /// The sorted ids of all saved repositories.
    pub repositories: Vec<String>,
    /// Repository id and its changed files.
    pub changed: Vec<(String, Value)>,
}

/// A snapshot ref whose checkpoint is gone. A trigger adds these, so every way
/// of deleting a thread or cutting its history is covered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRefCleanup {
    pub location_kind: String,
    /// Empty outside WSL.
    pub location_distro: String,
    pub git_dir: String,
    pub ref_name: String,
}

const REF_CLEANUP_BATCH: i64 = 2_000;

fn read_ref_cleanup(conn: &Connection) -> OpResult<Value> {
    let refs = conn
        .prepare_cached(
            "SELECT location_kind,location_distro,git_dir,ref_name FROM checkpoint_ref_cleanup
             ORDER BY location_distro,git_dir,ref_name LIMIT ?",
        )
        .map_err(sql_failed)?
        .query_map([REF_CLEANUP_BATCH], |row| {
            Ok(CheckpointRefCleanup {
                location_kind: row.get(0)?,
                location_distro: row.get(1)?,
                git_dir: row.get(2)?,
                ref_name: row.get(3)?,
            })
        })
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    reply(&refs)
}

fn finish_ref_cleanup(conn: &Connection, params: &Value) -> OpResult<Value> {
    let refs = Vec::<CheckpointRefCleanup>::deserialize(&params["refs"])
        .map_err(|error| failed(format!("Invalid snapshot refs: {error}")))?;
    let tx = write(conn)?;
    for entry in &refs {
        tx.prepare_cached(
            "DELETE FROM checkpoint_ref_cleanup
             WHERE location_distro=? AND git_dir=? AND ref_name=?",
        )
        .map_err(sql_failed)?
        .execute([&entry.location_distro, &entry.git_dir, &entry.ref_name])
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(json!(refs.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::writer::{execute_op, tests::thread_fixture};

    fn run(conn: &Connection, op: &str, params: Value) -> Result<Value, String> {
        execute_op(conn, op, &params).map_err(|error| error.message)
    }

    fn worktree(repository: &str) -> Value {
        json!({"worktreePath":"/trees/fix","repositoryId":repository,"projectId":"p1",
            "name":"api","locationKind":"posix","sourcePath":"/repo/api",
            "checkoutPath":format!("/trees/fix/{repository}"),"branch":"fix","createdByUs":true,
            "state":"creating"})
    }

    fn checkpoint(repository: &str) -> Value {
        json!({"threadId":"t1","checkpointItemId":"i1","repositoryId":repository,
            "locationKind":"posix","checkoutPath":"/repo","gitDir":"/repo/.git",
            "headCommit":"abc","capturedAt":"2026-01-01T00:00:00Z","restorePhase":"none"})
    }

    #[test]
    fn patches_keep_other_settings_and_null_clears_one() -> Result<(), String> {
        let db = thread_fixture()?;
        for patch in [
            json!({"description":"HTTP API","setupScript":"make"}),
            json!({"hidden":true,"copyPatterns":[".env"]}),
            json!({"description":null}),
        ] {
            run(
                &db,
                "patch_project_repository",
                json!({"projectId":"p1","repositoryId":"api","source":"found","path":"api","patch":patch}),
            )?;
        }
        run(
            &db,
            "patch_project_repository",
            json!({"projectId":"p1","repositoryId":"","source":"root","path":"","patch":{"baseBranch":"main"}}),
        )?;
        run(
            &db,
            "set_project_repository_selection",
            json!({"projectId":"p1","repositoryIds":["","api"]}),
        )?;
        let choices: ProjectRepositoryChoices = serde_json::from_value(run(
            &db,
            "read_project_repositories",
            json!({"projectId":"p1"}),
        )?)
        .map_err(|e| e.to_string())?;
        assert_eq!(choices.last_selection, Some(vec!["".into(), "api".into()]));
        let api = choices
            .repositories
            .iter()
            .find(|row| row.repository_id == "api")
            .ok_or("missing row")?;
        assert_eq!(
            (
                api.description.as_deref(),
                api.hidden,
                api.setup_script.as_deref()
            ),
            (None, true, Some("make"))
        );
        assert_eq!(api.copy_patterns, Some(json!([".env"])));
        assert_eq!(choices.repositories.len(), 2);
        for patch in [
            json!({"hidden":null}),
            json!({"environment":{"A":"1"}}),
            json!({"path":"x"}),
        ] {
            assert!(
                run(&db, "patch_project_repository",
                    json!({"projectId":"p1","repositoryId":"api","source":"found","path":"api","patch":patch}))
                .is_err()
            );
        }
        Ok(())
    }

    #[test]
    fn an_added_repository_is_unique_and_an_edit_cannot_revive_it() -> Result<(), String> {
        let db = thread_fixture()?;
        let add = |id: &str| json!({"projectId":"p1","repositoryId":id,"path":"/work/uploads"});
        run(&db, "add_project_repository", add("added:1"))?;
        assert!(run(&db, "add_project_repository", add("added:2")).is_err());
        let edit = json!({"projectId":"p1","repositoryId":"added:1","source":"added","path":"/work/uploads","patch":{"hidden":true}});
        run(&db, "patch_project_repository", edit.clone())?;
        let remove = json!({"projectId":"p1","repositoryId":"added:1"});
        assert_eq!(
            run(&db, "remove_project_repository", remove.clone())?,
            json!(true)
        );
        assert_eq!(run(&db, "remove_project_repository", remove)?, json!(false));
        assert!(run(&db, "patch_project_repository", edit).is_err());
        assert!(
            run(
                &db,
                "add_project_repository",
                json!({"projectId":"gone","repositoryId":"added:1","path":"/x"})
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn rows_leave_with_their_owner_but_checkouts_outlive_the_project() -> Result<(), String> {
        let db = thread_fixture()?;
        run(
            &db,
            "add_project_repository",
            json!({"projectId":"p1","repositoryId":"added:1","path":"/x"}),
        )?;
        run(
            &db,
            "set_project_repository_selection",
            json!({"projectId":"p1","repositoryIds":["added:1"]}),
        )?;
        run(
            &db,
            "save_worktree_repositories",
            json!({"repositories":[worktree(""),worktree("api")]}),
        )?;
        run(
            &db,
            "save_checkpoint_repositories",
            json!({"repositories":[checkpoint(""),checkpoint("api")]}),
        )?;
        run(&db, "delete_project", json!({"projectId":"p1"}))?;
        for (table, left) in [
            ("project_repositories", 0),
            ("project_repository_selections", 0),
            ("checkpoint_repositories", 0),
            ("worktree_repositories", 2),
        ] {
            let count: i64 = db
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            assert_eq!(count, left, "{table}");
        }
        let one = json!({"worktreePath":"/trees/fix","repositoryId":""});
        assert_eq!(run(&db, "delete_worktree_repositories", one)?, json!(1));
        let rest = json!({"worktreePath":"/trees/fix"});
        assert_eq!(run(&db, "delete_worktree_repositories", rest)?, json!(1));
        Ok(())
    }

    #[test]
    fn worktree_rows_save_whole_or_not_at_all() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut bad = worktree("web-app");
        bad["state"] = json!("unknown");
        assert!(
            run(
                &db,
                "save_worktree_repositories",
                json!({"repositories":[worktree("api"),bad]})
            )
            .is_err()
        );
        let all = |db: &Connection| {
            run(db, "read_worktree_repositories", json!({})).and_then(|rows| {
                serde_json::from_value::<Vec<WorktreeRepositoryRow>>(rows)
                    .map_err(|e| e.to_string())
            })
        };
        assert_eq!(all(&db)?, vec![]);
        run(
            &db,
            "save_worktree_repositories",
            json!({"repositories":[worktree(""),worktree("api")]}),
        )?;
        let mut ready = worktree("");
        ready["state"] = json!("ready");
        run(
            &db,
            "save_worktree_repositories",
            json!({"repositories":[ready]}),
        )?;
        let states: Vec<_> = all(&db)?.into_iter().map(|row| row.state).collect();
        assert_eq!(states, ["ready", "creating"]);
        Ok(())
    }

    #[test]
    fn an_interrupted_restore_is_found_again() -> Result<(), String> {
        let db = thread_fixture()?;
        run(
            &db,
            "save_checkpoint_repositories",
            json!({"repositories":[checkpoint(""),checkpoint("api")]}),
        )?;
        let phase = |extra: Value| {
            let mut input = json!({"threadId":"t1","checkpointItemId":"i1","repositoryId":"api"});
            if let (Some(input), Some(extra)) = (input.as_object_mut(), extra.as_object()) {
                input.extend(extra.clone());
            }
            run(&db, "set_checkpoint_repository_phase", input)
        };
        phase(json!({"restorePhase":"prepared","safetySnapshotRef":"refs/safety"}))?;
        phase(json!({"restorePhase":"restoring"}))?;
        let left = run(
            &db,
            "read_checkpoint_repositories",
            json!({"unsettled":true}),
        )?;
        assert_eq!(left.as_array().map(Vec::len), Some(1));
        assert_eq!(left[0]["safetySnapshotRef"], "refs/safety");
        assert_eq!(left[0]["restorePhase"], "restoring");
        phase(json!({"restorePhase":"none","safetySnapshotRef":null}))?;
        let left = run(
            &db,
            "read_checkpoint_repositories",
            json!({"unsettled":true}),
        )?;
        assert_eq!(left, json!([]));
        assert!(phase(json!({"restorePhase":"elsewhere"})).is_err());
        Ok(())
    }

    #[test]
    fn deleting_a_thread_or_cutting_history_queues_its_snapshot_refs() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut root = checkpoint("");
        root["snapshotRef"] = json!("refs/a");
        root["snapshotCommit"] = json!("def");
        root["changedFiles"] = json!([{"path":"a","status":"M"}]);
        run(
            &db,
            "save_checkpoint_repositories",
            json!({"repositories":[root, checkpoint("api")]}),
        )?;
        let turns = run(&db, "read_checkpoint_turns", json!({"threadId":"t1"}))?;
        assert_eq!(turns[0]["commit"], "def");
        assert_eq!(
            turns[0]["changed"],
            json!([["", [{"path":"a","status":"M"}]]])
        );
        run(&db, "delete_thread", json!({"threadId":"t1","id":"t1"}))?;
        let queued = run(&db, "read_checkpoint_ref_cleanup", json!({}))?;
        assert_eq!(
            queued,
            json!([{"locationKind":"posix","locationDistro":"","gitDir":"/repo/.git","refName":"refs/a"}])
        );
        run(&db, "finish_checkpoint_ref_cleanup", json!({"refs":queued}))?;
        assert_eq!(
            run(&db, "read_checkpoint_ref_cleanup", json!({}))?,
            json!([])
        );
        Ok(())
    }

    #[test]
    fn merging_duplicate_projects_keeps_their_repositories() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch(
            "INSERT INTO projects(id,name,location_kind,location_path,created_at)
             VALUES ('p2','copy','posix','/copy','t')",
        )
        .map_err(|e| e.to_string())?;
        run(
            &db,
            "add_project_repository",
            json!({"projectId":"p2","repositoryId":"added:1","path":"/x"}),
        )?;
        let mut row = worktree("api");
        row["projectId"] = json!("p2");
        run(
            &db,
            "save_worktree_repositories",
            json!({"repositories":[row]}),
        )?;
        crate::migrations::transforms::rehome_project_references(
            &db,
            &[("p2".into(), "p1".into())],
        )?;
        run(&db, "delete_project", json!({"projectId":"p2"}))?;
        let kept = run(&db, "read_project_repositories", json!({"projectId":"p1"}))?;
        assert_eq!(kept["repositories"][0]["repositoryId"], "added:1");
        let trees = run(&db, "read_worktree_repositories", json!({"projectId":"p1"}))?;
        assert_eq!(trees.as_array().map(Vec::len), Some(1));
        Ok(())
    }
}
