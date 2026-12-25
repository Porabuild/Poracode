//! Observation times for the usage statistics that the writer derives from a
//! thread's runtime events.
use serde_json::{Value, json};

/// The writer counts prompts, turns and tool use only in batches that carry
/// these times, so replayed history stays uncounted. Null for a batch without
/// a turn or item, which keeps streamed text free of statistics work.
pub(super) fn usage_times(events: &[Value], now: u64) -> Value {
    let counted = events.iter().any(|event| {
        matches!(
            event["type"].as_str(),
            Some(
                "turn.started"
                    | "turn.completed"
                    | "item.started"
                    | "item.updated"
                    | "item.completed"
            )
        )
    });
    if counted {
        json!([vec![now; events.len()]])
    } else {
        Value::Null
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use crate::db::EmbeddedDb;
    use crate::events::EventBus;

    fn counts(db: &EmbeddedDb) -> Vec<(String, i64)> {
        let conn = db.lock();
        let mut query = conn
            .prepare("SELECT kind, count(*) FROM usage_events GROUP BY kind ORDER BY kind")
            .expect("query");
        query
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("rows")
            .collect::<Result<_, _>>()
            .expect("counts")
    }

    fn turn() -> Vec<Value> {
        vec![
            json!({"type":"turn.started","turnId":"one"}),
            json!({"type":"item.started","itemId":"m","itemType":"user_message","payload":{}}),
            json!({"type":"item.started","itemId":"s","itemType":"tool_call",
                "payload":{"name":"Skill","args":{"skill":"review"}}}),
            json!({"type":"turn.completed","turnId":"one","state":"completed"}),
        ]
    }

    fn database(dir: &std::path::Path) -> EmbeddedDb {
        let db = EmbeddedDb::open(&dir.join("state.sqlite")).expect("open database");
        db.lock()
            .execute_batch(
                "INSERT INTO projects(id,name,location_kind,location_path,created_at)
                 VALUES('p','P','posix','/tmp','2026-01-01T00:00:00.000Z');
                 INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                 VALUES('t','p','T','test','{}','inactive','none','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');",
            )
            .expect("seed thread");
        db
    }

    #[test]
    fn a_live_turn_reaches_the_profile_statistics() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = database(dir.path());
        db.apply_thread_runtime_events("t", &turn(), &EventBus::new())
            .expect("apply live events");
        let expected = [("message", 1), ("skill", 1), ("turn", 1)];
        assert_eq!(
            counts(&db),
            expected.map(|(kind, count)| (kind.to_owned(), count))
        );
    }

    #[test]
    fn replayed_history_is_not_counted_again() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = database(dir.path());
        db.execute_op(
            "apply_thread_runtime_events",
            &json!({"threadId":"t","events":turn()}),
        )
        .expect("replay history");
        assert!(counts(&db).is_empty());
    }

    #[test]
    fn streamed_text_carries_no_observation_times() {
        let delta = json!({"type":"content.delta","itemId":"a","delta":"text"});
        assert!(usage_times(std::slice::from_ref(&delta), 5).is_null());
        let started = json!({"type":"item.started","itemId":"a"});
        assert_eq!(usage_times(&[delta, started], 5), json!([[5, 5]]));
    }
}
