//! Evidence belongs to one private writer session. EOF is not a clean close.
//! Only a drained host can explicitly retire its own epoch and touches.
use super::{OpResult, failed, sql_failed};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn now() -> OpResult<i64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .ok_or_else(|| failed("Runtime clock unavailable"))
}

#[derive(Default)]
pub(crate) enum RuntimeEpoch {
    #[default]
    New,
    Armed(i64),
    Closed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Gap {
    thread_id: String,
    reason: String,
    refused_events: i64,
    refused_bytes: i64,
    #[serde(default)]
    renew_episode: bool,
}

impl Gap {
    fn write(&self, tx: &Transaction<'_>, epoch: i64) -> OpResult<()> {
        if self.thread_id.is_empty()
            || self.reason.is_empty()
            || !(0..=MAX_SAFE).contains(&self.refused_events)
            || !(0..=MAX_SAFE).contains(&self.refused_bytes)
        {
            return Err(failed("Invalid gap evidence"));
        }
        let (events, bytes) = tx
            .query_row(
                "INSERT INTO thread_runtime_gaps
             (thread_id,reason,refused_events,refused_bytes,epoch,created_at,episode_id)
             VALUES (?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(thread_id) DO UPDATE SET
               reason=excluded.reason,
               refused_events=refused_events+excluded.refused_events,
               refused_bytes=refused_bytes+excluded.refused_bytes,
               episode_id=CASE WHEN ?8 THEN excluded.episode_id ELSE episode_id END,
               epoch=excluded.epoch
             RETURNING refused_events,refused_bytes",
                params![
                    self.thread_id,
                    self.reason,
                    self.refused_events,
                    self.refused_bytes,
                    epoch,
                    now()?,
                    Uuid::new_v4().to_string(),
                    self.renew_episode
                ],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .map_err(sql_failed)?;
        if !(0..=MAX_SAFE).contains(&events) || !(0..=MAX_SAFE).contains(&bytes) {
            return Err(failed("Runtime gap counters out of range"));
        }
        Ok(())
    }
}

pub(super) fn check_owner(tx: &Transaction<'_>, epoch: i64) -> OpResult<()> {
    let active = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM runtime_persistence_epoch
              WHERE id=1 AND epoch=? AND armed=1)",
            [epoch],
            |r| r.get::<_, bool>(0),
        )
        .map_err(sql_failed)?;
    if !active {
        return Err(failed("Runtime owner changed"));
    }
    Ok(())
}

impl RuntimeEpoch {
    pub(crate) fn arm(&mut self, conn: &Connection) -> OpResult<Value> {
        match self {
            Self::Armed(epoch) => return Ok(json!(*epoch)),
            Self::Closed => return Err(failed("Runtime epoch is closed")),
            Self::New => {}
        }
        let tx =
            Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
        let at = now()?;
        super::maintenance::prepare(&tx, at)?;
        let epoch = tx
            .query_row(
                "INSERT INTO runtime_persistence_epoch(id,epoch,armed,armed_at)
             VALUES (1,1,1,?)
             ON CONFLICT(id) DO UPDATE SET epoch=epoch+1,armed=1,armed_at=excluded.armed_at
             RETURNING epoch",
                [at],
                |r| r.get::<_, i64>(0),
            )
            .map_err(sql_failed)?;
        if !(1..=MAX_SAFE).contains(&epoch) {
            return Err(failed("Invalid runtime epoch"));
        }
        tx.commit().map_err(sql_failed)?;
        super::maintenance::reclaim_pages(conn)?;
        *self = Self::Armed(epoch);
        Ok(json!(epoch))
    }

    fn begin<'a>(&self, conn: &'a Connection, params: &Value) -> OpResult<(Transaction<'a>, i64)> {
        let Self::Armed(epoch) = *self else {
            return Err(failed("Runtime owner is not armed"));
        };
        if params["currentEpoch"].as_i64() != Some(epoch) {
            return Err(failed("Runtime epoch mismatch"));
        }
        let tx =
            Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
        check_owner(&tx, epoch)?;
        Ok((tx, epoch))
    }

    pub(crate) fn touch(&self, conn: &Connection, params: &Value) -> OpResult<Value> {
        let ids = params["threadIds"]
            .as_array()
            .ok_or_else(|| failed("Missing runtime thread ids"))?;
        let (tx, epoch) = self.begin(conn, params)?;
        let mut missing = Vec::new();
        let at = now()?;
        {
            let mut touch = tx
                .prepare_cached(
                    "INSERT INTO thread_runtime_epoch_touches(thread_id,epoch,touched_at)
                 SELECT id,?2,?3 FROM threads WHERE id=?1
                 ON CONFLICT(thread_id,epoch) DO NOTHING",
                )
                .map_err(sql_failed)?;
            let mut exists = tx
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM thread_runtime_epoch_touches
                 WHERE thread_id=? AND epoch=?)",
                )
                .map_err(sql_failed)?;
            for value in ids {
                let id = value
                    .as_str()
                    .ok_or_else(|| failed("Invalid runtime thread id"))?;
                if touch.execute(params![id, epoch, at]).map_err(sql_failed)? == 0
                    && !exists
                        .query_row(params![id, epoch], |r| r.get::<_, bool>(0))
                        .map_err(sql_failed)?
                {
                    missing.push(id);
                }
            }
        }
        tx.commit().map_err(sql_failed)?;
        Ok(json!(missing))
    }

    pub(crate) fn record(&self, conn: &Connection, params: &Value) -> OpResult<Value> {
        let gap: Gap =
            serde_json::from_value(params.clone()).map_err(|_| failed("Invalid runtime gap"))?;
        let (tx, epoch) = self.begin(conn, params)?;
        gap.write(&tx, epoch)?;
        tx.commit().map_err(sql_failed)?;
        Ok(json!(epoch))
    }

    pub(crate) fn close(&mut self, conn: &Connection, params: &Value) -> OpResult<Value> {
        let pending: Vec<Gap> = serde_json::from_value(params["pending"].clone())
            .map_err(|_| failed("Invalid pending gap evidence"))?;
        let (tx, epoch) = self.begin(conn, params)?;
        for gap in pending {
            gap.write(&tx, epoch)?;
        }
        tx.execute(
            "DELETE FROM thread_runtime_epoch_touches WHERE epoch=?",
            [epoch],
        )
        .map_err(sql_failed)?;
        let count = tx
            .execute(
                "UPDATE runtime_persistence_epoch SET armed=0,armed_at=NULL
             WHERE id=1 AND epoch=? AND armed=1",
                [epoch],
            )
            .map_err(sql_failed)?;
        if count != 1 {
            return Err(failed("Runtime disarm refused"));
        }
        tx.commit().map_err(sql_failed)?;
        *self = Self::Closed;
        Ok(json!(epoch))
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::thread_fixture;
    use super::*;

    fn state(conn: &Connection) -> Result<(i64, i64, i64, i64), String> {
        conn.query_row(
            "SELECT epoch,armed,(SELECT count(*) FROM thread_runtime_epoch_touches),
             (SELECT coalesce(sum(refused_events),0) FROM thread_runtime_gaps)
             FROM runtime_persistence_epoch WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|e| e.to_string())
    }

    #[test]
    fn reopens_after_crash_and_only_disarms_its_own_epoch() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut first = RuntimeEpoch::New;
        let touch = json!({"currentEpoch":1,"threadIds":["t1","missing","t1"]});
        assert!(first.touch(&db, &touch).is_err());
        for _ in 0..2 {
            assert_eq!(first.arm(&db).map_err(|e| e.message)?, 1);
            assert_eq!(
                first.touch(&db, &touch).map_err(|e| e.message)?,
                json!(["missing"])
            );
        }
        assert_eq!(state(&db)?, (1, 1, 1, 0));
        let mut next = RuntimeEpoch::New;
        assert_eq!(next.arm(&db).map_err(|e| e.message)?, 2);
        assert!(first.touch(&db, &touch).is_err());
        assert!(
            first
                .close(&db, &json!({"currentEpoch":1,"pending":[]}))
                .is_err()
        );
        next.touch(&db, &json!({"currentEpoch":2,"threadIds":["t1"]}))
            .map_err(|e| e.message)?;
        assert_eq!(state(&db)?, (2, 1, 2, 0));
        next.close(&db, &json!({"currentEpoch":2,"pending":[]}))
            .map_err(|e| e.message)?;
        assert_eq!(state(&db)?, (2, 0, 1, 0));
        assert!(next.arm(&db).is_err());
        Ok(())
    }

    #[test]
    fn close_retries_loss_and_disarms_atomically() -> Result<(), String> {
        let db = thread_fixture()?;
        let mut owner = RuntimeEpoch::New;
        owner.arm(&db).map_err(|e| e.message)?;
        owner
            .touch(&db, &json!({"currentEpoch":1,"threadIds":["t1"]}))
            .map_err(|e| e.message)?;
        let mut gap = json!({"currentEpoch":1,"threadId":"t1","reason":"age","refusedEvents":2,"refusedBytes":15});
        let episode = || {
            db.query_row("SELECT episode_id FROM thread_runtime_gaps", [], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())
        };
        owner.record(&db, &gap).map_err(|e| e.message)?;
        let initial = episode()?;
        owner.record(&db, &gap).map_err(|e| e.message)?;
        assert_eq!(initial, episode()?);
        let close = json!({"currentEpoch":1,"pending":[gap]});
        gap["renewEpisode"] = json!(true);
        gap["refusedEvents"] = json!(0);
        gap["refusedBytes"] = json!(0);
        owner.record(&db, &gap).map_err(|e| e.message)?;
        assert_ne!(initial, episode()?);
        db.execute_batch(
            "CREATE TRIGGER deny BEFORE UPDATE ON runtime_persistence_epoch
          BEGIN SELECT RAISE(ABORT,'late refusal'); END",
        )
        .map_err(|e| e.to_string())?;
        assert!(owner.close(&db, &close).is_err());
        assert_eq!(state(&db)?, (1, 1, 1, 4));
        db.execute_batch("DROP TRIGGER deny")
            .map_err(|e| e.to_string())?;
        owner.close(&db, &close).map_err(|e| e.message)?;
        assert_eq!(state(&db)?, (1, 0, 0, 6));
        assert!(owner.record(&db, &gap).is_err());
        Ok(())
    }
}
