//! Persist a supervisor transition and the completed turn it closes together.
//! Only touch supervisor-owned columns. Catalog changes may race a queued event.
use rusqlite::{
    Connection, OptionalExtension, Transaction, TransactionBehavior, named_params, params,
};
use serde_json::{Value, json};

use super::{
    Cached, OpResult, blocked_stored_thread_runtime, bool_to_int, crew, failed, format_iso8601,
    json_string, mirror, normalize_thread_selection, now_iso, read_stored_thread, req_str,
    sql_failed, update_thread_interrupted_turn,
};
use crate::migrations::transforms::parse_date_ms;

fn active(status: &str) -> bool {
    matches!(
        status,
        "working" | "launching" | "needs_approval" | "needs_reply"
    )
}

struct Timing {
    status: String,
    updated: String,
    start: Option<String>,
    last_start: Option<String>,
    last_end: Option<String>,
}

impl Timing {
    fn transition(&mut self, status: &str, updated: Option<&str>, now: &str) -> bool {
        let closing = active(&self.status) && !active(status);
        let entering = status == "working" && self.status != "working";
        let start = self.start.as_deref().unwrap_or(&self.updated);
        let record = closing
            && (self.last_start.as_deref() != Some(start) || self.last_end.as_deref() != Some(now));
        if closing {
            self.last_start = Some(start.to_owned());
            self.last_end = Some(now.to_owned());
            self.start = None;
        } else if active(status) {
            self.start = Some(if active(&self.status) { start } else { now }.to_owned());
        }
        // Every state event is stamped, also when a session merely opens or closes.
        // Only work is activity; clients apply the same rule to live events.
        if let Some(stamp) =
            updated.filter(|stamp| status == "working" && *stamp > self.updated.as_str())
        {
            self.updated = stamp.to_owned();
        } else if entering && now > self.updated.as_str() {
            self.updated = now.to_owned();
        }
        record
    }
}

pub(super) fn persist(conn: &Connection, event: &Value) -> OpResult<Value> {
    // A queued batch of states supplies its own transaction.
    if !conn.is_autocommit() {
        return apply(conn, event);
    }
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let applied = apply(&tx, event)?;
    tx.commit().map_err(sql_failed)?;
    Ok(applied)
}

fn apply(tx: &Connection, event: &Value) -> OpResult<Value> {
    let id = req_str(event, "threadId")?;
    let status = req_str(event, "status")?;
    let attention = req_str(event, "attention")?;
    let Some(owner) = read_stored_thread(tx, &id)? else {
        return Ok(Value::Bool(false));
    };
    if event["agentKind"]
        .as_str()
        .is_some_and(|kind| kind != owner.agent_kind)
    {
        return Ok(Value::Bool(false));
    }
    let mut timing = tx
        .query_row_cached(
            "SELECT status, updated_at, active_turn_started_at, last_turn_started_at,
         last_turn_ended_at FROM threads WHERE id = ?",
            [&id],
            |row| {
                Ok(Timing {
                    status: row.get(0)?,
                    updated: row.get(1)?,
                    start: row.get(2)?,
                    last_start: row.get(3)?,
                    last_end: row.get(4)?,
                })
            },
        )
        .map_err(sql_failed)?;
    let now = event["now"].as_str().map_or_else(now_iso, str::to_owned);
    let record = timing.transition(&status, event["updatedAt"].as_str(), &now);
    mirror::guard_json(&owner.config)?;
    let mutable = blocked_stored_thread_runtime(Some(&owner)).is_none();
    let config = if mutable && event["config"].is_object() {
        let mut selection = normalize_thread_selection(&json!({
            "agentKind": owner.agent_kind, "config": event["config"]
        }));
        crew::pin(&mut selection);
        mirror::guard_incoming(selection.get("config"))?;
        Some(json_string(&selection["config"]))
    } else {
        None
    };
    let session = if mutable && event["sessionRef"].is_object() {
        let previous = owner
            .session_ref
            .as_deref()
            .map(serde_json::from_str::<Value>)
            .transpose()
            .map_err(|_| failed("Invalid saved session reference"))?;
        let next = &event["sessionRef"];
        previous
            .is_none_or(|prev| {
                prev["providerSessionId"] != next["providerSessionId"]
                    || prev["executionIdentity"] != next["executionIdentity"]
            })
            .then(|| json_string(next))
    } else {
        None
    };
    let can_resume = if mutable && event["canResumeWithConfig"].is_boolean() {
        bool_to_int(event.get("canResumeWithConfig"))
    } else {
        owner.can_resume_with_config
    };
    let error = event["errorMessage"].as_str();
    tx.execute_cached(
        "UPDATE threads SET status=:status, attention=:attention,
         error_message=CASE WHEN :status='error' THEN coalesce(:error,error_message) END,
         can_resume_with_config=:resume, config=coalesce(:config,config),
         session_ref=coalesce(:session,session_ref), thread_status_source=coalesce(:source,thread_status_source),
         updated_at=:updated, active_turn_started_at=:start, last_turn_started_at=:last_start,
         last_turn_ended_at=:last_end WHERE id=:id",
        named_params! {":id":id, ":status":status, ":attention":attention, ":error":error,
            ":resume":can_resume, ":config":config, ":session":session,
            ":source":event["threadStatusSource"].as_str(), ":updated":timing.updated,
            ":start":timing.start,":last_start":timing.last_start,":last_end":timing.last_end},
    ).map_err(sql_failed)?;
    if event["turnStopRequested"] == true {
        let stopped = Value::String("stopped".into());
        update_thread_interrupted_turn(tx, &id, active(&status).then_some(&stopped))?;
    } else if let Some(marker) = event.get("interruptedTurn") {
        update_thread_interrupted_turn(tx, &id, Some(marker))?;
    } else if status == "working" && timing.status != "working" {
        update_thread_interrupted_turn(tx, &id, None)?;
    }
    if record && let Some(begin) = timing.last_start.as_deref() {
        record_completion(tx, &id, begin, &now)?;
    }
    Ok(Value::Bool(true))
}

fn record_completion(conn: &Connection, id: &str, begin: &str, end: &str) -> OpResult<()> {
    let (Some(started), Some(ended)) = (parse_date_ms(begin), parse_date_ms(end)) else {
        return Ok(());
    };
    let anchor:Option<String> = conn.query_row_cached(
        "SELECT item_id FROM thread_runtime_items WHERE thread_id = ?
         AND type NOT IN ('user_message','plan','goal','error','provider_handoff','model_switch','pending_request')
         AND parent_item_id IS NULL ORDER BY position DESC LIMIT 1", [id], |row|row.get(0)
    ).optional().map_err(sql_failed)?;
    conn.execute_cached(
        "INSERT INTO thread_completed_turns (thread_id,idx,started_at,ended_at,anchor_item_id)
         SELECT ?1, (SELECT coalesce(max(idx),-1)+1 FROM thread_completed_turns WHERE thread_id=?1), ?2, ?3, ?4
         WHERE NOT EXISTS (SELECT 1 FROM thread_completed_turns WHERE thread_id=?1
           AND ((started_at=?2 AND ended_at=?3) OR anchor_item_id=?4))",
        params![id,format_iso8601(started as i64),format_iso8601(ended as i64),anchor]
    ).map_err(sql_failed)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_provider_can_close_a_turn_and_anchor_failure_rolls_back()
    -> Result<(), String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        crate::migrations::run_database_migrations(&conn, 0)?;
        conn.execute_batch("
          INSERT INTO projects (id,name,location_kind,location_path,created_at)
          VALUES ('p','P','posix','/tmp','2026-01-01');
          INSERT INTO threads (id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
          VALUES ('t','p','T','claude','{}','idle','none','2026-01-01','2026-01-01');
          INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload,streams) VALUES
          ('t','answer',1,'assistant_message','completed','{}','{}'),
          ('t','goal',2,'goal','completed','{}','{}');
          CREATE TRIGGER fail_anchor BEFORE INSERT ON thread_completed_turns BEGIN
            SELECT RAISE(ABORT,'anchor refused');
          END;").map_err(|e|e.to_string())?;
        let change = |kind: &str, status: &str, now: &str| {
            persist(&conn,&json!({
          "threadId":"t","agentKind":kind,"status":status,"attention":"none","now":now,
          "canResumeWithConfig":true,"sessionRef":{"providerSessionId":"session-1","discoveredAt":now}
        })).map_err(|e|format!("{e:?}"))
        };
        let first = "2026-10-01T10:00:00.000Z";
        let last = "2026-10-01T10:00:05.000Z";
        assert_eq!(change("codex", "working", first)?, false);
        assert_eq!(change("claude", "working", first)?, true);
        change("claude", "needs_reply", last)?;
        assert!(change("claude", "idle", last).is_err());
        let status: String = conn
            .query_row("SELECT status FROM threads", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        assert_eq!(status, "needs_reply");
        conn.execute_batch("DROP TRIGGER fail_anchor;")
            .map_err(|e| e.to_string())?;
        change("claude", "idle", last)?;
        change("claude", "working", last)?;
        change("claude", "idle", "2026-10-01T10:00:09.000Z")?;
        let turn:(i64,String,String,String,String)=conn.query_row(
            "SELECT count(*),started_at,ended_at,anchor_item_id,json_extract(session_ref,'$.discoveredAt')
             FROM thread_completed_turns JOIN threads ON thread_id=id",[],
             |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).map_err(|e|e.to_string())?;
        assert_eq!(
            turn,
            (1, first.into(), last.into(), "answer".into(), first.into())
        );
        Ok(())
    }

    #[test]
    fn only_a_working_state_moves_the_activity_time() {
        let stored = "2026-10-01T10:00:00.000Z";
        let later = "2026-10-01T10:00:05.000Z";
        let after = |from: &str, to: &str, stamp: Option<&str>| {
            let mut timing = Timing {
                status: from.into(),
                updated: stored.into(),
                start: None,
                last_start: None,
                last_end: None,
            };
            timing.transition(to, stamp, later);
            timing.updated
        };
        for (from, to) in [
            ("inactive", "launching"),
            ("launching", "idle"),
            ("inactive", "idle"),
            ("idle", "inactive"),
            ("working", "idle"),
            ("working", "needs_reply"),
            ("idle", "error"),
        ] {
            assert_eq!(after(from, to, Some(later)), stored, "{from} -> {to}");
        }
        assert_eq!(after("idle", "working", Some(later)), later);
        assert_eq!(after("idle", "working", None), later);
        assert_eq!(after("working", "working", Some(later)), later);
        assert_eq!(after("working", "working", None), stored);
    }
}
