//! Durable multi-PR links per thread (`thread_pull_requests`, schema 85).

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};

use super::{OpError, OpResult, failed, req_str, sql_failed};

pub const MAX_THREAD_PULL_REQUESTS: usize = 200;
const MAX_SNAPSHOT_BATCH: usize = 200;

fn optional_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn normalize_repository(repository: &str) -> String {
    repository.trim().to_ascii_lowercase()
}

fn valid_source(source: &str) -> bool {
    matches!(source, "manual" | "created" | "agent" | "branch" | "stack")
}

fn valid_pr_state(state: &str) -> bool {
    matches!(state, "open" | "draft" | "merged" | "closed")
}

/// Attach non-dismissed `thread_pull_requests` rows to a serialized thread object.
/// Leaves `"pullRequests"` absent when empty so lean payloads and older readers stay unchanged.
pub(crate) fn attach_for_thread(conn: &Connection, thread: &mut Value) -> OpResult<()> {
    let Some(thread_id) = thread.get("id").and_then(Value::as_str).map(str::to_owned) else {
        return Ok(());
    };
    let rows = read_for_thread(conn, &thread_id)?;
    if !rows.is_empty()
        && let Some(map) = thread.as_object_mut()
    {
        map.insert("pullRequests".into(), Value::Array(rows));
    }
    Ok(())
}

/// Batch-attach `thread_pull_requests` rows onto a slice of serialized thread objects.
pub(crate) fn attach_for_threads(conn: &Connection, threads: &mut [Value]) -> OpResult<()> {
    if threads.is_empty() {
        return Ok(());
    }
    // Most threads have no link, so ask once which ones do.
    let mut linked = HashSet::new();
    let mut stmt = conn
        .prepare_cached("SELECT DISTINCT thread_id FROM thread_pull_requests WHERE dismissed = 0")
        .map_err(sql_failed)?;
    let mut rows = stmt.query([]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        if let Ok(id) = row.get_ref(0).map_err(sql_failed)?.as_str() {
            linked.insert(id.to_owned());
        }
    }
    for thread in threads {
        if thread["id"].as_str().is_some_and(|id| linked.contains(id)) {
            attach_for_thread(conn, thread)?;
        }
    }
    Ok(())
}

/// The limit is part of the text. As a parameter it would make SQLite compile the
/// cached statement again for every thread of a list.
fn thread_links_sql() -> String {
    format!(
        "SELECT project_id, repository, pr_number, url, source, head_branch, base_branch, \
         title, state, is_draft, is_in_merge_queue, merge_queue_json, additions, deletions, \
         checks_status, review_decision, mergeable, merge_state_status, stack_json, \
         linked_at, updated_at \
         FROM thread_pull_requests \
         WHERE thread_id = ? AND dismissed = 0 \
         ORDER BY linked_at DESC, pr_number DESC \
         LIMIT {MAX_THREAD_PULL_REQUESTS}"
    )
}

pub(crate) fn read_for_thread(conn: &Connection, thread_id: &str) -> OpResult<Vec<Value>> {
    let mut stmt = conn
        .prepare_cached(&thread_links_sql())
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([thread_id], |row| {
            let mut obj = Map::new();
            obj.insert("projectId".into(), Value::String(row.get(0)?));
            obj.insert("repository".into(), Value::String(row.get(1)?));
            obj.insert("number".into(), Value::from(row.get::<_, i64>(2)?));
            obj.insert("url".into(), Value::String(row.get(3)?));
            obj.insert("source".into(), Value::String(row.get(4)?));
            if let Some(v) = row.get::<_, Option<String>>(5)?.filter(|s| !s.is_empty()) {
                obj.insert("headBranch".into(), Value::String(v));
            }
            if let Some(v) = row.get::<_, Option<String>>(6)?.filter(|s| !s.is_empty()) {
                obj.insert("baseBranch".into(), Value::String(v));
            }
            if let Some(v) = row.get::<_, Option<String>>(7)? {
                obj.insert("title".into(), Value::String(v));
            }
            if let Some(v) = row
                .get::<_, Option<String>>(8)?
                .filter(|s| valid_pr_state(s))
            {
                obj.insert("state".into(), Value::String(v));
            }
            obj.insert("isDraft".into(), Value::Bool(row.get::<_, i64>(9)? != 0));
            let in_queue = row.get::<_, i64>(10)? != 0;
            if in_queue {
                obj.insert("isInMergeQueue".into(), Value::Bool(true));
            }
            if let Some(raw) = row.get::<_, Option<String>>(11)?
                && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
                && parsed.is_object()
            {
                obj.insert("mergeQueue".into(), parsed);
            }
            if let Some(v) = row.get::<_, Option<i64>>(12)?.filter(|n| *n >= 0) {
                obj.insert("additions".into(), Value::from(v));
            }
            if let Some(v) = row.get::<_, Option<i64>>(13)?.filter(|n| *n >= 0) {
                obj.insert("deletions".into(), Value::from(v));
            }
            if let Some(v) = row.get::<_, Option<String>>(14)?.filter(|s| !s.is_empty()) {
                obj.insert("checksStatus".into(), Value::String(v));
            }
            if let Some(v) = row.get::<_, Option<String>>(15)?.filter(|s| !s.is_empty()) {
                obj.insert("reviewDecision".into(), Value::String(v));
            }
            if let Some(v) = row.get::<_, Option<String>>(16)?.filter(|s| !s.is_empty()) {
                obj.insert("mergeable".into(), Value::String(v));
            }
            if let Some(v) = row.get::<_, Option<String>>(17)?.filter(|s| !s.is_empty()) {
                obj.insert("mergeStateStatus".into(), Value::String(v));
            }
            if let Some(raw) = row.get::<_, Option<String>>(18)?
                && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
                && parsed.is_object()
            {
                obj.insert("stack".into(), parsed);
            }
            obj.insert("linkedAt".into(), Value::String(row.get(19)?));
            obj.insert("updatedAt".into(), Value::String(row.get(20)?));
            Ok(Value::Object(obj))
        })
        .map_err(sql_failed)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(sql_failed)?);
    }
    Ok(out)
}

pub fn execute(conn: &Connection, op: &str, params: &Value) -> Option<OpResult<Value>> {
    match op {
        "link_thread_pull_request" => Some(op_link_thread_pull_request(conn, params)),
        "unlink_thread_pull_request" => Some(op_unlink_thread_pull_request(conn, params)),
        "sync_thread_pull_request_snapshots" => {
            Some(op_sync_thread_pull_request_snapshots(conn, params))
        }
        _ => None,
    }
}

fn op_link_thread_pull_request(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let link = params
        .get("link")
        .filter(|v| v.is_object())
        .ok_or_else(|| failed("params.link must be an object"))?;
    let force = params
        .get("force")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let project_id = req_str(link, "projectId")?;
    let repository_raw = req_str(link, "repository")?;
    let repository = normalize_repository(&repository_raw);
    let pr_number = link
        .get("number")
        .and_then(Value::as_i64)
        .filter(|n| *n > 0)
        .ok_or_else(|| failed("link.number must be a positive integer"))?;
    let url = req_str(link, "url")?;
    let source = req_str(link, "source")?;
    if !valid_source(&source) {
        return Err(failed(format!("invalid thread PR link source: {source}")));
    }
    let linked_at = req_str(link, "linkedAt")?;
    let updated_at = req_str(link, "updatedAt")?;

    let exists: Option<i64> = conn
        .query_row("SELECT 1 FROM threads WHERE id = ?", [&thread_id], |row| {
            row.get(0)
        })
        .optional()
        .map_err(sql_failed)?;
    if exists.is_none() {
        return Err(OpError::new(
            "not-found",
            format!("thread not found: {thread_id}"),
        ));
    }

    let existing_dismissed: Option<i64> = conn
        .query_row(
            "SELECT dismissed FROM thread_pull_requests \
             WHERE thread_id = ? AND project_id = ? AND repository = ? AND pr_number = ?",
            params![thread_id, project_id, repository, pr_number],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;

    let user_initiated = force || matches!(source.as_str(), "manual" | "created");
    if existing_dismissed == Some(1) && !user_initiated {
        return Ok(json!({ "ok": true, "linked": false, "dismissed": true }));
    }

    let state = optional_str(link, "state").filter(|s| valid_pr_state(s));
    let head_branch = optional_str(link, "headBranch");
    let base_branch = optional_str(link, "baseBranch");
    let title = link.get("title").and_then(Value::as_str);
    let is_draft = link.get("isDraft").and_then(Value::as_bool).map(i64::from);
    let terminal_state = matches!(state, Some("merged" | "closed"));
    let explicit_in_queue = link.get("isInMergeQueue").and_then(Value::as_bool);
    let is_in_merge_queue = if terminal_state {
        Some(0)
    } else {
        explicit_in_queue.map(i64::from)
    };
    let merge_queue_present =
        terminal_state || explicit_in_queue == Some(false) || link.get("mergeQueue").is_some();
    let merge_queue_json = if terminal_state || explicit_in_queue == Some(false) {
        None
    } else {
        link.get("mergeQueue")
            .filter(|v| v.is_object())
            .map(|v| serde_json::to_string(v).map_err(failed_serde))
            .transpose()?
    };
    let additions = link
        .get("additions")
        .and_then(Value::as_i64)
        .filter(|n| *n >= 0);
    let deletions = link
        .get("deletions")
        .and_then(Value::as_i64)
        .filter(|n| *n >= 0);
    let checks_status = optional_str(link, "checksStatus");
    let review_decision = optional_str(link, "reviewDecision");
    let mergeable = optional_str(link, "mergeable");
    let merge_state_status = optional_str(link, "mergeStateStatus");
    let stack_json = link
        .get("stack")
        .filter(|v| v.is_object())
        .map(|v| serde_json::to_string(v).map_err(failed_serde))
        .transpose()?;

    conn.execute(
        "INSERT INTO thread_pull_requests (
           thread_id, project_id, repository, pr_number, url, source, head_branch, base_branch,
           title, state, is_draft, is_in_merge_queue, merge_queue_json, additions, deletions,
           checks_status, review_decision, mergeable, merge_state_status, stack_json,
           dismissed, linked_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, COALESCE(?11, 0), COALESCE(?12, 0), ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, 0, ?22, ?23)
         ON CONFLICT(thread_id, project_id, repository, pr_number) DO UPDATE SET
           url = excluded.url,
           source = CASE WHEN excluded.source IN ('manual', 'created') THEN excluded.source ELSE thread_pull_requests.source END,
           head_branch = COALESCE(excluded.head_branch, thread_pull_requests.head_branch),
           base_branch = COALESCE(excluded.base_branch, thread_pull_requests.base_branch),
           title = COALESCE(excluded.title, thread_pull_requests.title),
           state = COALESCE(excluded.state, thread_pull_requests.state),
           is_draft = COALESCE(?11, thread_pull_requests.is_draft),
           is_in_merge_queue = COALESCE(?12, thread_pull_requests.is_in_merge_queue),
           merge_queue_json = CASE WHEN ?13 THEN ?14 ELSE thread_pull_requests.merge_queue_json END,
           additions = COALESCE(excluded.additions, thread_pull_requests.additions),
           deletions = COALESCE(excluded.deletions, thread_pull_requests.deletions),
           checks_status = COALESCE(excluded.checks_status, thread_pull_requests.checks_status),
           review_decision = COALESCE(excluded.review_decision, thread_pull_requests.review_decision),
           mergeable = COALESCE(excluded.mergeable, thread_pull_requests.mergeable),
           merge_state_status = COALESCE(excluded.merge_state_status, thread_pull_requests.merge_state_status),
           stack_json = COALESCE(excluded.stack_json, thread_pull_requests.stack_json),
           dismissed = 0,
           linked_at = CASE WHEN thread_pull_requests.linked_at = '' OR thread_pull_requests.dismissed = 1 THEN excluded.linked_at ELSE thread_pull_requests.linked_at END,
           updated_at = excluded.updated_at",
        params![
            thread_id,
            project_id,
            repository,
            pr_number,
            url,
            source,
            head_branch,
            base_branch,
            title,
            state,
            is_draft,
            is_in_merge_queue,
            i64::from(merge_queue_present),
            merge_queue_json,
            additions,
            deletions,
            checks_status,
            review_decision,
            mergeable,
            merge_state_status,
            stack_json,
            linked_at,
            updated_at,
        ],
    )
    .map_err(sql_failed)?;

    // Keep legacy `threads.pr_number` populated with the latest active PR number.
    if state.is_none_or(|s| s == "open" || s == "draft") {
        conn.execute(
            "UPDATE threads SET pr_number = ? WHERE id = ?",
            params![pr_number, thread_id],
        )
        .map_err(sql_failed)?;
    }

    let links = read_for_thread(conn, &thread_id)?;
    Ok(json!({ "ok": true, "linked": true, "pullRequests": links }))
}

fn recompute_legacy_thread_pr_number(conn: &Connection, thread_id: &str) -> OpResult<()> {
    let next_pr: Option<i64> = conn
        .query_row(
            "SELECT pr_number FROM thread_pull_requests \
             WHERE thread_id = ? AND dismissed = 0 \
               AND (state IS NULL OR state IN ('open', 'draft')) \
             ORDER BY updated_at DESC, linked_at DESC, pr_number DESC \
             LIMIT 1",
            [thread_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    conn.execute(
        "UPDATE threads SET pr_number = ? WHERE id = ?",
        params![next_pr, thread_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn op_unlink_thread_pull_request(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let project_id = req_str(params, "projectId")?;
    let repository = normalize_repository(&req_str(params, "repository")?);
    let pr_number = params
        .get("prNumber")
        .and_then(Value::as_i64)
        .filter(|n| *n > 0)
        .ok_or_else(|| failed("params.prNumber must be a positive integer"))?;

    let exists: Option<i64> = conn
        .query_row("SELECT 1 FROM threads WHERE id = ?", [&thread_id], |row| {
            row.get(0)
        })
        .optional()
        .map_err(sql_failed)?;
    if exists.is_none() {
        return Err(OpError::new(
            "not-found",
            format!("thread not found: {thread_id}"),
        ));
    }

    let url = optional_str(params, "url").unwrap_or("");
    let now = optional_str(params, "updatedAt")
        .map(str::to_owned)
        .unwrap_or_default();

    conn.execute(
        "INSERT INTO thread_pull_requests (
           thread_id, project_id, repository, pr_number, url, source, dismissed, linked_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'manual', 1, ?6, ?6)
         ON CONFLICT(thread_id, project_id, repository, pr_number) DO UPDATE SET
           dismissed = 1,
           updated_at = CASE WHEN excluded.updated_at != '' THEN excluded.updated_at ELSE thread_pull_requests.updated_at END",
        params![thread_id, project_id, repository, pr_number, url, now],
    )
    .map_err(sql_failed)?;

    recompute_legacy_thread_pr_number(conn, &thread_id)?;

    let links = read_for_thread(conn, &thread_id)?;
    Ok(json!({ "ok": true, "pullRequests": links }))
}

fn op_sync_thread_pull_request_snapshots(conn: &Connection, params: &Value) -> OpResult<Value> {
    let snapshots = params
        .get("snapshots")
        .and_then(Value::as_array)
        .ok_or_else(|| failed("params.snapshots must be an array"))?;
    if snapshots.len() > MAX_SNAPSHOT_BATCH {
        return Err(failed("params.snapshots exceeds batch limit"));
    }

    let mut updated_threads = std::collections::BTreeSet::new();
    for snap in snapshots {
        let project_id = req_str(snap, "projectId")?;
        let pr_number = snap
            .get("prNumber")
            .and_then(Value::as_i64)
            .filter(|n| *n > 0)
            .ok_or_else(|| failed("snapshot.prNumber must be a positive integer"))?;
        let thread_id = optional_str(snap, "threadId");
        let repository = optional_str(snap, "repository").map(normalize_repository);
        let head_branch = optional_str(snap, "headBranch");
        let base_branch = optional_str(snap, "baseBranch");
        let title = snap.get("title").and_then(Value::as_str);
        let state = optional_str(snap, "state").filter(|s| valid_pr_state(s));
        let is_draft = snap.get("isDraft").and_then(Value::as_bool).map(i64::from);
        let terminal_state = matches!(state, Some("merged" | "closed"));
        let explicit_in_queue = snap.get("isInMergeQueue").and_then(Value::as_bool);
        let is_in_merge_queue = if terminal_state {
            Some(0)
        } else {
            explicit_in_queue.map(i64::from)
        };
        let merge_queue_present =
            terminal_state || explicit_in_queue == Some(false) || snap.get("mergeQueue").is_some();
        let merge_queue_json = if terminal_state || explicit_in_queue == Some(false) {
            None
        } else {
            snap.get("mergeQueue")
                .filter(|v| v.is_object())
                .map(|v| serde_json::to_string(v).map_err(failed_serde))
                .transpose()?
        };
        let additions = snap
            .get("additions")
            .and_then(Value::as_i64)
            .filter(|n| *n >= 0);
        let deletions = snap
            .get("deletions")
            .and_then(Value::as_i64)
            .filter(|n| *n >= 0);
        let checks_status = optional_str(snap, "checksStatus");
        let review_decision = optional_str(snap, "reviewDecision");
        let mergeable = optional_str(snap, "mergeable");
        let merge_state_status = optional_str(snap, "mergeStateStatus");
        let stack_present = snap.get("stack").is_some();
        let stack_json = snap
            .get("stack")
            .filter(|v| v.is_object())
            .map(|v| serde_json::to_string(v).map_err(failed_serde))
            .transpose()?;
        let updated_at = optional_str(snap, "updatedAt");

        let mut matching_ids = Vec::new();
        {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT DISTINCT thread_id FROM thread_pull_requests \
                     WHERE dismissed = 0 AND project_id = ?1 AND pr_number = ?2 \
                     AND (?3 IS NULL OR thread_id = ?3) \
                     AND (?4 IS NULL OR repository = ?4)",
                )
                .map_err(sql_failed)?;
            let rows = stmt
                .query_map(
                    params![project_id, pr_number, thread_id, repository],
                    |row| row.get::<_, String>(0),
                )
                .map_err(sql_failed)?;
            for row in rows {
                matching_ids.push(row.map_err(sql_failed)?);
            }
        }
        if matching_ids.is_empty() {
            continue;
        }
        conn.execute(
            "UPDATE thread_pull_requests SET
               head_branch = COALESCE(?1, head_branch),
               base_branch = COALESCE(?2, base_branch),
               title = COALESCE(?3, title),
               state = COALESCE(?4, state),
               is_draft = COALESCE(?5, is_draft),
               is_in_merge_queue = COALESCE(?6, is_in_merge_queue),
               merge_queue_json = CASE WHEN ?7 THEN ?8 ELSE merge_queue_json END,
               additions = COALESCE(?9, additions),
               deletions = COALESCE(?10, deletions),
               checks_status = COALESCE(?11, checks_status),
               review_decision = COALESCE(?12, review_decision),
               mergeable = COALESCE(?13, mergeable),
               merge_state_status = COALESCE(?14, merge_state_status),
               stack_json = CASE WHEN ?15 THEN ?16 ELSE stack_json END,
               updated_at = COALESCE(?17, updated_at)
             WHERE dismissed = 0 AND project_id = ?18 AND pr_number = ?19
               AND (?20 IS NULL OR thread_id = ?20)
               AND (?21 IS NULL OR repository = ?21)",
            params![
                head_branch,
                base_branch,
                title,
                state,
                is_draft,
                is_in_merge_queue,
                i64::from(merge_queue_present),
                merge_queue_json,
                additions,
                deletions,
                checks_status,
                review_decision,
                mergeable,
                merge_state_status,
                i64::from(stack_present),
                stack_json,
                updated_at,
                project_id,
                pr_number,
                thread_id,
                repository,
            ],
        )
        .map_err(sql_failed)?;
        for tid in matching_ids {
            updated_threads.insert(tid);
        }
    }

    Ok(json!({
        "ok": true,
        "threadIds": updated_threads.into_iter().collect::<Vec<_>>(),
    }))
}

fn failed_serde(error: serde_json::Error) -> OpError {
    failed(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::{read_stored_schema_version, run_database_migrations};

    fn seed_thread(conn: &Connection) -> Result<(), String> {
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('p1', 'Poracode', 'posix', '/repo', '2026-12-22T00:00:00Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, pr_number, created_at, updated_at) \
             VALUES ('t1', 'p1', 'Main thread', 'claude', '{}', 'idle', 'none', 10, '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[test]
    fn upgrades_from_schema_84_and_round_trips_links_tombstones_and_snapshots() -> Result<(), String>
    {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        // Simulate a pre-upgrade schema-84 database before verifying the new table works cleanly.
        conn.execute_batch("DROP TABLE thread_pull_requests;")
            .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE app_state SET value = '84' WHERE key = 'schema_version'",
            [],
        )
        .map_err(|e| e.to_string())?;
        seed_thread(&conn)?;
        run_database_migrations(&conn, 84)?;
        assert_eq!(read_stored_schema_version(&conn), 86);

        let existing =
            crate::reader::lookup::thread(&conn, &json!({ "id": "t1" })).map_err(|e| e.message)?;
        assert_eq!(existing["prNumber"], 10);
        assert!(existing.get("pullRequests").is_none());

        execute(
            &conn,
            "link_thread_pull_request",
            &json!({
                "threadId": "t1",
                "link": {
                    "projectId": "p1",
                    "repository": "Porabuild/Poracode",
                    "number": 100,
                    "url": "https://github.com/Porabuild/Poracode/pull/100",
                    "source": "created",
                    "title": "First PR",
                    "state": "open",
                    "isDraft": false,
                    "isInMergeQueue": true,
                    "mergeQueue": { "state": "awaiting-checks", "position": 1 },
                    "linkedAt": "2026-12-22T01:00:00Z",
                    "updatedAt": "2026-12-22T01:00:00Z"
                }
            }),
        )
        .ok_or("link_thread_pull_request should be handled")?
        .map_err(|e| e.message)?;

        let loaded =
            crate::reader::lookup::thread(&conn, &json!({ "id": "t1" })).map_err(|e| e.message)?;
        let pull_requests = loaded["pullRequests"]
            .as_array()
            .ok_or("pullRequests should be an array")?;
        assert_eq!(pull_requests.len(), 1);
        let mut listed = vec![json!({"id": "t1"}), json!({"id": "none"}), json!({})];
        attach_for_threads(&conn, &mut listed).map_err(|e| e.message)?;
        assert_eq!(listed[0]["pullRequests"], loaded["pullRequests"]);
        assert_eq!(listed[1..], [json!({"id": "none"}), json!({})]);
        let statement = conn
            .prepare_cached(&thread_links_sql())
            .map_err(|e| e.to_string())?;
        assert!(statement.get_status(rusqlite::StatementStatus::Run) > 1);
        assert_eq!(
            statement.get_status(rusqlite::StatementStatus::RePrepare),
            0,
            "a list must not compile its statement for every thread"
        );
        drop(statement);
        assert_eq!(
            loaded["pullRequests"][0]["repository"],
            "porabuild/poracode"
        );
        assert_eq!(loaded["pullRequests"][0]["isInMergeQueue"], true);
        assert_eq!(loaded["pullRequests"][0]["mergeQueue"]["position"], 1);

        // Unlink creates a tombstone that automatic branch discovery respects.
        execute(
            &conn,
            "unlink_thread_pull_request",
            &json!({
                "threadId": "t1",
                "projectId": "p1",
                "repository": "Porabuild/Poracode",
                "prNumber": 100
            }),
        )
        .ok_or("unlink_thread_pull_request should be handled")?
        .map_err(|e| e.message)?;
        let auto_relink = execute(
            &conn,
            "link_thread_pull_request",
            &json!({
                "threadId": "t1",
                "link": {
                    "projectId": "p1",
                    "repository": "Porabuild/Poracode",
                    "number": 100,
                    "url": "https://github.com/Porabuild/Poracode/pull/100",
                    "source": "branch",
                    "linkedAt": "2026-12-22T02:00:00Z",
                    "updatedAt": "2026-12-22T02:00:00Z"
                }
            }),
        )
        .ok_or("link_thread_pull_request should be handled")?
        .map_err(|e| e.message)?;
        assert_eq!(auto_relink["dismissed"], true);

        // Manual relink clears the tombstone.
        execute(
            &conn,
            "link_thread_pull_request",
            &json!({
                "threadId": "t1",
                "link": {
                    "projectId": "p1",
                    "repository": "Porabuild/Poracode",
                    "number": 100,
                    "url": "https://github.com/Porabuild/Poracode/pull/100",
                    "source": "manual",
                    "linkedAt": "2026-12-22T03:00:00Z",
                    "updatedAt": "2026-12-22T03:00:00Z"
                }
            }),
        )
        .ok_or("link_thread_pull_request should be handled")?
        .map_err(|e| e.message)?;

        // Snapshot sync updates title/state/queue cleanly.
        let sync = execute(
            &conn,
            "sync_thread_pull_request_snapshots",
            &json!({
                "snapshots": [{
                    "projectId": "p1",
                    "prNumber": 100,
                    "title": "Merged PR",
                    "state": "merged",
                    "isInMergeQueue": false,
                    "mergeQueue": null,
                    "additions": 42,
                    "deletions": 7,
                    "updatedAt": "2026-12-22T04:00:00Z"
                }]
            }),
        )
        .ok_or("sync_thread_pull_request_snapshots should be handled")?
        .map_err(|e| e.message)?;
        assert_eq!(sync["threadIds"], json!(["t1"]));

        let after =
            crate::reader::lookup::thread(&conn, &json!({ "id": "t1" })).map_err(|e| e.message)?;
        let pr = &after["pullRequests"][0];
        assert_eq!(pr["title"], "Merged PR");
        assert_eq!(pr["state"], "merged");
        assert_eq!(pr["additions"], 42);
        assert_eq!(pr["deletions"], 7);
        assert!(pr.get("mergeQueue").is_none());
        Ok(())
    }
}
