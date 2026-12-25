//! Reconcile a retired supervisor generation before admitting the next one.
use super::{EXECUTION_CUSTODY_ERROR, OpResult, failed, sql_failed};
use rusqlite::{Connection, Transaction, TransactionBehavior, named_params, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Recovery<'a> {
    #[serde(borrow)]
    pending_stop_thread_ids: Vec<&'a str>,
    #[serde(borrow)]
    custody_blocked_thread_ids: Vec<&'a str>,
    #[serde(borrow)]
    only_thread_ids: Option<Vec<&'a str>>,
    #[serde(borrow, default)]
    admitted_states: Vec<AdmittedState<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AdmittedState<'a> {
    id: &'a str,
    agent_kind: &'a str,
    status: &'a str,
    can_resume_with_config: bool,
}

fn encode(ids: &[&str]) -> OpResult<String> {
    serde_json::to_string(ids).map_err(|e| failed(e.to_string()))
}

pub(super) fn mark_inactive(conn: &Connection, params: &Value) -> OpResult<Value> {
    if params.get("projection").is_some() {
        return project(conn, params);
    }
    let input = Recovery::deserialize(params)
        .map_err(|error| failed(format!("Invalid recovery scope: {error}")))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    apply(&tx, input)?;
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

fn apply(tx: &Transaction<'_>, input: Recovery<'_>) -> OpResult<()> {
    let stopped = encode(&input.pending_stop_thread_ids)?;
    let blocked = encode(&input.custody_blocked_thread_ids)?;
    let only = input.only_thread_ids.as_deref().map(encode).transpose()?;
    if !input.admitted_states.is_empty() {
        let mut update = tx
            .prepare(
                "UPDATE threads SET status = ?1, can_resume_with_config = ?2,
             active_turn_started_at = CASE
               WHEN ?1 IN ('launching', 'working', 'needs_approval', 'needs_reply')
               THEN active_turn_started_at ELSE NULL END
             WHERE id = ?3 AND agent_kind = ?4",
            )
            .map_err(sql_failed)?;
        for row in input.admitted_states {
            if !matches!(
                row.status,
                "inactive"
                    | "launching"
                    | "working"
                    | "idle"
                    | "finished"
                    | "needs_approval"
                    | "needs_reply"
                    | "error"
            ) {
                return Err(failed("Invalid recovery status"));
            }
            update
                .execute(params![
                    row.status,
                    row.can_resume_with_config,
                    row.id,
                    row.agent_kind
                ])
                .map_err(sql_failed)?;
        }
    }
    // The agent that asked is gone with the old supervisor, so nobody can take
    // the answer. Runs before the statuses below are reset, on the same threads,
    // plus those an older version cut off and left with an open request.
    tx.execute(
        "UPDATE thread_runtime_items SET state = 'completed'
         WHERE type = 'pending_request' AND state != 'completed' AND thread_id IN (
           SELECT id FROM threads
           WHERE (status NOT IN ('inactive', 'error') OR (status = 'error' AND error_message = :reason)
               OR (status = 'inactive' AND interrupted_turn = 'restart'))
             AND id NOT IN (SELECT value FROM json_each(:blocked))
             AND (:only IS NULL OR id IN (SELECT value FROM json_each(:only))))",
        named_params!{":reason":EXECUTION_CUSTODY_ERROR, ":blocked":blocked, ":only":only},
    ).map_err(sql_failed)?;
    // A private Stop must never appear as a resumable restart. A blocked
    // execution retains that intent until custody is resolved.
    tx.execute(
        "UPDATE threads
         SET status = 'inactive', attention = 'none', active_turn_started_at = NULL,
             error_message = CASE WHEN error_message = :reason THEN NULL ELSE error_message END,
             interrupted_turn = CASE
               WHEN interrupted_turn = 'stopped' OR id IN (SELECT value FROM json_each(:stopped)) THEN NULL
               WHEN status IN ('launching', 'working', 'needs_approval', 'needs_reply') THEN 'restart'
               WHEN status = 'error' AND error_message = :reason AND active_turn_started_at IS NOT NULL THEN 'restart'
               ELSE interrupted_turn END
         WHERE (status NOT IN ('inactive', 'error') OR (status = 'error' AND error_message = :reason))
           AND id NOT IN (SELECT value FROM json_each(:blocked))
           AND (:only IS NULL OR id IN (SELECT value FROM json_each(:only)))",
        named_params!{":reason":EXECUTION_CUSTODY_ERROR, ":stopped":stopped, ":blocked":blocked, ":only":only},
    ).map_err(sql_failed)?;
    if !input.custody_blocked_thread_ids.is_empty() {
        tx.execute(
            "UPDATE threads SET status = 'error', attention = 'error', error_message = :reason,
             interrupted_turn = CASE
               WHEN interrupted_turn = 'stopped' OR id IN (SELECT value FROM json_each(:stopped)) THEN 'stopped'
               WHEN status IN ('launching', 'working', 'needs_approval', 'needs_reply') THEN 'restart'
               ELSE interrupted_turn END
             WHERE id IN (SELECT value FROM json_each(:blocked))",
            named_params!{":reason":EXECUTION_CUSTODY_ERROR, ":stopped":stopped, ":blocked":blocked},
        ).map_err(sql_failed)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Projection {
    projection: Mode,
    scopes: Option<Vec<String>>,
    blocked: HashSet<String>,
    pending: HashMap<String, Pending>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Reset,
    Custody,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending {
    agent_kind: Option<String>,
    status: Option<String>,
    can_resume_with_config: Option<bool>,
    stopped_by: Option<String>,
}

struct Prior {
    id: String,
    agent: String,
    status: String,
    custody: bool,
    resumable: bool,
}

/// Snapshot admission and return just the rows needed for publication, on the
/// same transaction that fences the old supervisor. No thread config, title,
/// or session payload is decoded. Scope order follows the journal.
fn project(conn: &Connection, params: &Value) -> OpResult<Value> {
    let request = Projection::deserialize(params).map_err(|e| failed(e.to_string()))?;
    let reset = request.projection == Mode::Reset;
    if reset && request.scopes.is_some() {
        return Err(failed("Cannot scope a generation reset"));
    }
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let mut blocked = vec![];
    let mut released = vec![];
    let mut queue = vec![];
    let mut stopped = vec![];
    let mut admitted = vec![];
    let mut publish = vec![];
    let mut seen = HashSet::new();
    let rows = {
        let columns =
            "SELECT t.id,t.agent_kind,t.status,t.error_message,t.can_resume_with_config FROM ";
        let (source, scope) = match &request.scopes {
            Some(ids) => (
                "json_each(?1) s JOIN threads t ON t.id=s.value ORDER BY s.key",
                serde_json::to_string(ids).map_err(|e| failed(e.to_string()))?,
            ),
            None => (
                "threads t WHERE ?1 IS NULL ORDER BY t.sort_order,t.rowid",
                String::new(),
            ),
        };
        let mut stmt = tx
            .prepare_cached(&format!("{columns}{source}"))
            .map_err(sql_failed)?;
        stmt.query_map([request.scopes.as_ref().map(|_| scope)], |r| {
            let status: String = r.get(2)?;
            Ok(Prior {
                id: r.get(0)?,
                agent: r.get(1)?,
                custody: status == "error"
                    && r.get::<_, Option<String>>(3)?.as_deref() == Some(EXECUTION_CUSTODY_ERROR),
                status,
                resumable: r.get(4)?,
            })
        })
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?
    };
    for thread in &rows {
        let id = thread.id.as_str();
        let block = request.blocked.contains(id);
        if !seen.insert(id) || (!reset && block == thread.custody) {
            continue;
        }
        let pending = request.pending.get(id);
        if pending.and_then(|p| p.stopped_by.as_ref()) == Some(&thread.agent) {
            stopped.push(id);
        }
        if (block || !reset)
            && let Some(p) = pending
            && p.agent_kind
                .as_ref()
                .is_none_or(|agent| agent == &thread.agent)
            && let Some(status) = p.status.as_deref()
        {
            admitted.push(AdmittedState {
                id,
                agent_kind: &thread.agent,
                status,
                can_resume_with_config: p.can_resume_with_config.unwrap_or(thread.resumable),
            });
        }
        if block {
            blocked.push(id);
        } else if reset {
            queue.push(id);
        } else {
            released.push(id);
        }
        if !reset
            || block
            || thread.custody
            || matches!(
                thread.status.as_str(),
                "launching" | "working" | "needs_approval" | "needs_reply"
            )
        {
            publish.push(id);
        }
    }
    apply(
        &tx,
        Recovery {
            pending_stop_thread_ids: stopped,
            custody_blocked_thread_ids: blocked,
            only_thread_ids: (!reset).then_some(released),
            admitted_states: admitted,
        },
    )?;
    let mut updates = Vec::with_capacity(publish.len());
    {
        let mut stmt=tx.prepare_cached("SELECT agent_kind,status,attention,can_resume_with_config,error_message,updated_at,interrupted_turn FROM threads WHERE id=?").map_err(sql_failed)?;
        for id in publish {
            updates.push(stmt.query_row([id],|r|{
                let mut update=json!({"id":id,"agentKind":r.get::<_,String>(0)?,"status":r.get::<_,String>(1)?,"attention":r.get::<_,String>(2)?,"canResumeWithConfig":r.get::<_,bool>(3)?,"updatedAt":r.get::<_,String>(5)?});
                if update["status"]=="error"&&let Some(error)=r.get::<_,Option<String>>(4)?{update["errorMessage"]=Value::String(error);}
                if let Some(turn)=r.get::<_,Option<String>>(6)?&&matches!(turn.as_str(),"restart"|"error"){update["interruptedTurn"]=Value::String(turn);}
                Ok(update)
            }).map_err(sql_failed)?);
        }
    }
    let result = json!({"queue":queue,"updates":updates});
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn projected_recovery_returns_committed_delta_and_masks_private_stop() -> Result<(), String> {
        let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
        db.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY,agent_kind TEXT,status TEXT,attention TEXT,error_message TEXT,active_turn_started_at TEXT,updated_at TEXT,interrupted_turn TEXT,can_resume_with_config INTEGER,sort_order INTEGER);
        CREATE TABLE thread_runtime_items(thread_id TEXT,item_id TEXT,type TEXT,state TEXT);
        INSERT INTO threads VALUES ('live','codex','working','working',NULL,'now','now',NULL,1,2),('stop','claude','working','working',NULL,'now','now',NULL,1,1),('idle','codex','idle','none',NULL,NULL,'now',NULL,1,0);").map_err(|e|e.to_string())?;
        let reset = json!({"projection":"reset","blocked":["stop"],"pending":{"stop":{"stoppedBy":"claude"},"live":{"stoppedBy":"other"}}});
        let r = project(&db, &reset).map_err(|_| "reset")?;
        assert_eq!(r["queue"], json!(["idle", "live"]));
        assert_eq!(r["updates"][0]["status"], "error");
        assert!(r["updates"][0].get("interruptedTurn").is_none());
        assert_eq!(r["updates"][1]["interruptedTurn"], "restart");
        let release =
            json!({"projection":"custody","scopes":["stop","stop"],"blocked":[],"pending":{}});
        let r = project(&db, &release).map_err(|_| "release")?;
        assert_eq!(r["updates"].as_array().ok_or("missing updates")?.len(), 1);
        assert_eq!(r["updates"][0]["status"], "inactive");
        assert!(r["updates"][0].get("interruptedTurn").is_none());
        assert_eq!(
            project(&db, &release).map_err(|_| "replay")?["updates"],
            json!([])
        );
        Ok(())
    }

    #[test]
    fn invalid_scope_and_blocked_update_failure_never_partially_reset_a_generation()
    -> rusqlite::Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("
          CREATE TABLE threads(id TEXT PRIMARY KEY, status TEXT, agent_kind TEXT, attention TEXT,
            can_resume_with_config INTEGER, active_turn_started_at TEXT, error_message TEXT, interrupted_turn TEXT);
          CREATE TABLE thread_runtime_items(thread_id TEXT, item_id TEXT, type TEXT, state TEXT);
          INSERT INTO threads VALUES
            ('live','working','codex','working',0,'now',NULL,NULL),
            ('private','working','codex','working',0,'now',NULL,'stopped'),
            ('other','idle','claude','none',0,NULL,NULL,NULL);
          CREATE TRIGGER refuse BEFORE UPDATE ON threads WHEN NEW.status='error'
            BEGIN SELECT RAISE(ABORT,'blocked refused'); END;")?;
        let args = json!({"pendingStopThreadIds":[], "custodyBlockedThreadIds":["private"],
            "admittedStates":[{"id":"live","agentKind":"codex","status":"working","canResumeWithConfig":true},
             {"id":"other","agentKind":"codex","status":"working","canResumeWithConfig":true}]});
        let mut bad = args.clone();
        bad["onlyThreadIds"] = json!([false]);
        bad["custodyBlockedThreadIds"] = json!([]);
        assert!(mark_inactive(&conn, &bad).is_err());
        assert!(mark_inactive(&conn, &args).is_err());
        let count = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0));
        assert_eq!(
            count(
                "SELECT count(*) FROM threads WHERE status='working' AND can_resume_with_config=0"
            )?,
            2
        );
        conn.execute_batch("DROP TRIGGER refuse")?;
        assert!(mark_inactive(&conn, &args).is_ok());
        assert_eq!(
            count(
                "SELECT count(*) FROM threads WHERE id='live' AND status='inactive' AND interrupted_turn='restart' AND can_resume_with_config=1"
            )?,
            1
        );
        assert_eq!(
            count(
                "SELECT count(*) FROM threads WHERE id='private' AND status='error' AND interrupted_turn='stopped'"
            )?,
            1
        );
        assert_eq!(
            count(
                "SELECT count(*) FROM threads WHERE id='other' AND interrupted_turn IS NULL AND can_resume_with_config=0"
            )?,
            1
        );
        let release = json!({"pendingStopThreadIds":[], "custodyBlockedThreadIds":[], "onlyThreadIds":["private"]});
        assert!(mark_inactive(&conn, &release).is_ok());
        assert_eq!(
            count(
                "SELECT count(*) FROM threads WHERE id='private' AND status='inactive' AND error_message IS NULL AND interrupted_turn IS NULL"
            )?,
            1
        );
        Ok(())
    }
}
