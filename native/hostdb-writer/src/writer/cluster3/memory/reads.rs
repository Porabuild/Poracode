//! Bound capture before crossing the host bridge. Read one eligible thread at
//! a time, so inference cannot race a prefetched batch of now-private threads.
use super::{BUCKET_SOFT_LIMIT, SCHEDULED_LEARNED_THRESHOLD, parse, value};
use crate::migrations::transforms::is_home_project_id;
use crate::reader::{assemble_streams, assistant_display_text};
use crate::writer::{OpResult, sql_failed};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};

pub(in super::super) fn projects(db: &Connection) -> OpResult<Value> {
    let mut stmt = db
        .prepare_cached(
            "SELECT id FROM projects
      UNION SELECT project_id FROM memory_entries WHERE project_id IS NOT NULL
      UNION SELECT project_id FROM memory_tombstones WHERE project_id IS NOT NULL
      UNION SELECT project_id FROM memory_candidates WHERE project_id IS NOT NULL",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(sql_failed)?;
    value(rows.collect::<Result<Vec<_>, _>>().map_err(sql_failed)?)
}

pub(in super::super) fn spool(db: &Connection) -> OpResult<Value> {
    let mut stmt = db
        .prepare_cached(
            "SELECT id,thread_id,project_id,text FROM memory_capture_spool
      ORDER BY created_at,id LIMIT 25",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({"id":r.get::<_,String>(0)?,
       "threadId":r.get::<_,String>(1)?,"projectId":r.get::<_,Option<String>>(2)?,
       "text":r.get::<_,String>(3)?}))
        })
        .map_err(sql_failed)?;
    value(rows.collect::<Result<Vec<_>, _>>().map_err(sql_failed)?)
}

/// The tallies of a report that `dream` wrote.
fn dream_counts(report: Option<&str>) -> Value {
    match report.and_then(super::dream::parse_report_counts) {
        Some((promoted, suggested, retired)) => {
            json!({"promoted": promoted, "suggested": suggested, "retired": retired})
        }
        None => Value::Null,
    }
}

pub(in super::super) fn status(db: &Connection, input: &Value) -> OpResult<Value> {
    let project = input["projectId"].as_str();
    let scoped = project.filter(|id| !is_home_project_id(id));
    db.query_row("SELECT
       (SELECT COUNT(*) FROM memory_candidates WHERE status IN ('pending','conflict')),
       (SELECT COUNT(*) FROM memory_entries WHERE archived=0 AND
          (?1 IS NULL OR scope='global' OR (scope='project' AND (project_id=?2 OR repo_key=?3)))),
       (SELECT COUNT(*) FROM memory_skill_suggestions WHERE status='suggested'),
       CASE WHEN ?4 IS NOT NULL THEN COALESCE((SELECT mode FROM memory_thread_state WHERE thread_id=?4),'learn') END,
       d.id,d.finished_at,d.report_json FROM (SELECT 1)
       LEFT JOIN (SELECT id,finished_at,report_json FROM memory_dream_runs
         WHERE undone=0 ORDER BY started_at DESC LIMIT 1) d ON 1",
       (project,scoped,scoped.and(input["repoKey"].as_str()),input["threadId"].as_str()),
       |r| {
           let report = r.get::<_, Option<String>>(6)?;
           Ok(json!({"pendingCandidates":r.get::<_,i64>(0)?,"entryCount":r.get::<_,i64>(1)?,
             "suggestionCount":r.get::<_,i64>(2)?,"threadMode":r.get::<_,Option<String>>(3)?,
             "lastDreamRunId":r.get::<_,Option<String>>(4)?,"lastDreamAt":r.get::<_,Option<String>>(5)?,
             "lastDreamCounts":dream_counts(report.as_deref()),"lastDreamSummary":report}))
       }).map_err(sql_failed)
}

pub(in super::super) fn suggestions(db: &Connection, input: &Value) -> OpResult<Value> {
    let mut stmt=db.prepare_cached("SELECT id,project_id,name,description,body,scope,availability,why,status,created_at,updated_at
       FROM memory_skill_suggestions WHERE status='suggested'
       AND (?1 IS NULL OR project_id IS NULL OR project_id=?1) AND (?2 IS NULL OR id=?2)
       ORDER BY created_at DESC").map_err(sql_failed)?;
    let rows = stmt
        .query_map((input["projectId"].as_str(), input["id"].as_str()), |r| {
            let text = |i: usize| r.get::<_, String>(i);
            Ok(
                json!({"id":text(0)?,"projectId":r.get::<_,Option<String>>(1)?,"name":text(2)?,
         "description":text(3)?,"body":text(4)?,"scope":text(5)?,"availability":text(6)?,
         "why":text(7)?,"status":text(8)?,"createdAt":text(9)?,"updatedAt":text(10)?}),
            )
        })
        .map_err(sql_failed)?;
    value(rows.collect::<Result<Vec<_>, _>>().map_err(sql_failed)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Budget {
    after: String,
    now_ms: i64,
    settle_ms: Option<i64>,
    remaining_rows: u32,
    remaining_bytes: usize,
}

struct Pending {
    id: String,
    project: String,
    cursor: i64,
    before_opt_in: bool,
}

fn pending(db: &Connection, b: &Budget) -> OpResult<Option<Pending>> {
    // UTC timestamps can have offsets. Round subsecond SQLite times back to
    // integral milliseconds so the exact retry/settle boundary is inclusive.
    db.query_row("WITH pending AS (
        SELECT t.id,t.project_id,COALESCE(s.last_item_position,-1) AS cursor,
        COALESCE(unixepoch(COALESCE(t.last_turn_ended_at,t.updated_at),'subsec') <
          (SELECT unixepoch(value,'subsec') FROM memory_meta WHERE key='captureCutoffAt'),0) AS historical,
        t.done OR t.archived OR round(unixepoch(t.last_turn_ended_at,'subsec')*1000)<=?3 AS settled
        FROM threads t LEFT JOIN memory_thread_state s ON s.thread_id=t.id
        WHERE t.id>?1 AND t.parent_thread_id IS NULL AND COALESCE(s.mode,'learn')='learn'
          AND NOT EXISTS (SELECT 1 FROM scheduled_task_runs r WHERE r.thread_id=t.id)
          AND COALESCE(round(unixepoch(s.next_attempt_at,'subsec')*1000)>?2,0)=0
          AND (t.done OR t.archived OR t.status IN ('idle','finished','inactive')))
        SELECT id,project_id,cursor,historical FROM pending p
        WHERE (historical OR settled) AND EXISTS (
          SELECT 1 FROM thread_runtime_items i WHERE i.thread_id=p.id AND i.position>p.cursor
          AND i.parent_item_id IS NULL AND i.type IN ('user_message','assistant_message'))
        ORDER BY id LIMIT 1",
        (&b.after,b.now_ms,b.settle_ms.map(|ms|b.now_ms.saturating_sub(ms))),
        |r|Ok(Pending{id:r.get(0)?,project:r.get(1)?,cursor:r.get(2)?,before_opt_in:r.get(3)?}))
        .optional().map_err(sql_failed)
}

pub(in super::super) fn next_slice(db: &Connection, input: &Value) -> OpResult<Value> {
    let b: Budget = parse(input)?;
    if b.remaining_rows == 0 || b.remaining_bytes == 0 {
        return Ok(Value::Null);
    }
    let tx = db.unchecked_transaction().map_err(sql_failed)?;
    let Some(thread) = pending(&tx, &b)? else {
        return Ok(Value::Null);
    };
    let mut stmt = tx
        .prepare_cached(
            "SELECT position,item_id,type,state,
        CASE WHEN NOT ?4 THEN payload END,
        CASE WHEN NOT ?4 AND type='assistant_message' THEN streams END
        FROM thread_runtime_items WHERE thread_id=?1 AND position>?2
        AND parent_item_id IS NULL AND type IN ('user_message','assistant_message')
        ORDER BY position LIMIT ?3",
        )
        .map_err(sql_failed)?;
    let mut rows = stmt
        .query((
            &thread.id,
            thread.cursor,
            b.remaining_rows.min(500),
            thread.before_opt_in,
        ))
        .map_err(sql_failed)?;
    let mut bytes = 0;
    let mut transcript = super::transcript::Transcript::default();
    let mut cursor = thread.cursor;
    let mut count = 0;
    let limit = b.remaining_bytes.min(2 * 1024 * 1024);
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let position: i64 = row.get(0).map_err(sql_failed)?;
        if thread.before_opt_in {
            cursor = position;
            count += 1;
            continue;
        }
        let (kind, payload, stream) = message(&tx, &thread.id, row)?;
        let size =
            16 + payload.as_ref().map_or(0, String::len) + stream.as_ref().map_or(0, String::len);
        if bytes + size > limit && (count > 0 || limit < 2 * 1024 * 1024) {
            break;
        }
        cursor = position;
        count += 1;
        // Never send a fragment of a credential across a redaction boundary.
        // Advance over a single oversized record without exposing its body.
        if size > limit {
            bytes = limit;
            break;
        }
        bytes += size;
        transcript.push(&kind, payload.as_deref(), stream.as_deref());
    }
    if count == 0 {
        return Ok(Value::Null);
    }
    Ok(
        json!({"threadId":thread.id,"projectId":thread.project,"expectedCursor":thread.cursor,
        "cursor":cursor,"bytes":bytes,"rows":count,"text":transcript.finish()}),
    )
}

pub(in super::super) fn capture_hints(db: &Connection, input: &Value) -> OpResult<Value> {
    let entries = super::scoped(db, input["projectId"].as_str(), input["repoKey"].as_str())?;
    let mut lines = Vec::new();
    let mut used = 0usize;
    const MAX_HINTS: usize = 30;
    const MAX_CHARS: usize = 3_500;
    for entry in entries {
        if lines.len() >= MAX_HINTS {
            break;
        }
        let clean = super::transcript::sanitize_memory_summary(&entry.summary);
        if clean.is_empty() {
            continue;
        }
        let category = super::transcript::sanitize_memory_summary(&entry.category);
        let line = format!("- [{category}/{}] {clean}", entry.scope);
        let len = line.encode_utf16().count();
        if used + len + 1 > MAX_CHARS {
            break;
        }
        used += len + 1;
        lines.push(line);
    }
    Ok(Value::String(lines.join("\n")))
}

pub(in super::super) fn schedule(db: &Connection) -> OpResult<Value> {
    // Scheduled Dream runs when pending/conflict candidates wait, or when any
    // single scope bucket has accumulated enough unconsolidated `learned`
    // entries or exceeded the editable soft limit.
    db.query_row(
        "SELECT (SELECT value FROM memory_meta WHERE key='lastDreamAt')
      WHERE EXISTS (SELECT 1 FROM memory_candidates WHERE status IN ('pending','conflict'))
         OR EXISTS (
           SELECT 1 FROM memory_entries
           WHERE archived=0 AND locked_by_user=0 AND pinned=0
           GROUP BY scope, CASE WHEN scope='global' THEN '' ELSE COALESCE(NULLIF(TRIM(repo_key),''), project_id, '') END
           HAVING SUM(CASE WHEN source='learned' THEN 1 ELSE 0 END) >= ?1 OR COUNT(*) > ?2
         )",
        (
            SCHEDULED_LEARNED_THRESHOLD as i64,
            BUCKET_SOFT_LIMIT as i64,
        ),
        |r| r.get::<_, Option<String>>(0),
    )
    .optional()
    .map_err(sql_failed)
    .map(|last| last.map_or(Value::Bool(false), |date| json!(date)))
}

pub(super) fn message(
    db: &Connection,
    thread: &str,
    row: &rusqlite::Row<'_>,
) -> OpResult<(String, Option<String>, Option<String>)> {
    let kind: String = row.get(2).map_err(sql_failed)?;
    let mut payload: Option<String> = row.get(4).map_err(sql_failed)?;
    let mut stream = None;
    if kind == "assistant_message" {
        let id: String = row.get(1).map_err(sql_failed)?;
        let state: String = row.get(3).map_err(sql_failed)?;
        let seed: Option<String> = row.get(5).map_err(sql_failed)?;
        let streams = assemble_streams(db, thread, &id, seed.as_deref())?;
        let parsed = payload
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let displayed = assistant_display_text(parsed.as_ref(), &streams, state == "completed");
        // Legacy records can carry text directly on the payload. A
        // canonical empty text block, however, is deliberate suppression.
        let canonical = parsed
            .as_ref()
            .is_some_and(|p| p["displayAuthoritative"] == true);
        if canonical || !displayed.is_empty() {
            payload = None;
            stream = Some(displayed);
        }
    }
    Ok((kind, payload, stream))
}
