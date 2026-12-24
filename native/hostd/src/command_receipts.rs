//! Durable receipts that make remote commands safe to retry.
//!
//! A command is claimed before its first effect and settled once its outcome is
//! known. A settlement that cannot be saved never changes what the caller is
//! told: the result stays truthful, and the settlement is kept so the next
//! claim of the same command can save it first.

use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::auth::AuthenticatedSession;
use crate::db::EmbeddedDb;
use crate::http_v3::V3Response;

const MAX_UNSAVED: usize = 256;
/// A larger response is not kept in memory; its command becomes uncertain.
const MAX_UNSAVED_RESPONSE_BYTES: usize = 64 * 1024;

struct UnsavedSettlement {
    command_id: String,
    op: &'static str,
    params: Value,
}

/// Settlements the database refused, oldest first. Losing one is safe: host
/// startup turns every receipt that is still in progress into an uncertain one.
#[derive(Default)]
pub(crate) struct UnsavedSettlements(Mutex<VecDeque<UnsavedSettlement>>);

impl UnsavedSettlements {
    fn lock(&self) -> MutexGuard<'_, VecDeque<UnsavedSettlement>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn push(&self, settlement: UnsavedSettlement) {
        let mut entries = self.lock();
        entries.retain(|entry| entry.command_id != settlement.command_id);
        if entries.len() >= MAX_UNSAVED {
            entries.pop_front();
        }
        entries.push_back(settlement);
    }

    fn take(&self, command_id: &str) -> Option<UnsavedSettlement> {
        let mut entries = self.lock();
        let index = entries
            .iter()
            .position(|entry| entry.command_id == command_id)?;
        entries.remove(index)
    }
}

/// A claim for a caller that can find out what an interrupted attempt did.
pub(crate) enum Claim<'a> {
    New(CommandReceipt<'a>),
    /// An earlier identical attempt may have taken effect. The caller may look,
    /// and must not repeat it.
    Interrupted(CommandReceipt<'a>),
}

/// One claimed command. Every exit settles it: a handler that returns without
/// recording an outcome leaves the receipt uncertain instead of running.
pub(crate) struct CommandReceipt<'a> {
    target: Option<(&'a EmbeddedDb, &'a str)>,
    settled: Cell<bool>,
}

impl<'a> CommandReceipt<'a> {
    /// Claim the command, or return the response for an earlier attempt.
    /// Without a command id there is nothing to deduplicate or record.
    pub(crate) fn claim(
        target: Option<(&'a EmbeddedDb, &'a str)>,
        route: &str,
        session: Option<&AuthenticatedSession>,
        payload: &Value,
    ) -> Result<Self, V3Response> {
        let principal = session.map(|s| s.session_id.as_str());
        Self::claim_as(target, route, principal, payload)
    }

    /// `claim` for a caller that is not a client session. A receipt is bound to
    /// its request only when it has a principal.
    pub(crate) fn claim_as(
        target: Option<(&'a EmbeddedDb, &'a str)>,
        route: &str,
        principal: Option<&str>,
        payload: &Value,
    ) -> Result<Self, V3Response> {
        match Self::claim_reconcilable(target, route, principal, payload)? {
            Claim::New(receipt) => Ok(receipt),
            Claim::Interrupted(receipt) => {
                // Nothing looked, so the receipt stays as it is.
                receipt.settled.set(true);
                Err(uncertain_response())
            }
        }
    }

    pub(crate) fn claim_reconcilable(
        target: Option<(&'a EmbeddedDb, &'a str)>,
        route: &str,
        principal: Option<&str>,
        payload: &Value,
    ) -> Result<Claim<'a>, V3Response> {
        let receipt = Self {
            target,
            settled: Cell::new(false),
        };
        let Some((db, command_id)) = target else {
            return Ok(Claim::New(receipt));
        };
        // Only a successful claim makes this receipt ours to settle.
        receipt.settled.set(true);
        if let Some(unsaved) = db.unsaved_settlements().take(command_id)
            && let Err(error) = db.execute_op(unsaved.op, &unsaved.params)
        {
            report(command_id, unsaved.op, &error.message);
            db.unsaved_settlements().push(unsaved);
            return Err(uncertain_response());
        }
        let digest: String = Sha256::digest(canonical(payload).to_string().as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let claim = db
            .execute_op(
                "claim_remote_command",
                &json!({
                    "commandId": command_id,
                    "route": route,
                    "principalId": principal,
                    "requestDigest": digest,
                }),
            )
            .map_err(|error| {
                report(command_id, "claim_remote_command", &error.message);
                V3Response::error(
                    503,
                    "persistence_unavailable",
                    "Command receipt is unavailable.",
                )
            })?;
        Err(match claim["state"].as_str() {
            Some("claimed") => {
                receipt.settled.set(false);
                return Ok(Claim::New(receipt));
            }
            // Only a receipt bound to this very request says what it was.
            Some("uncertain") if claim["bound"] == true => {
                receipt.settled.set(false);
                return Ok(Claim::Interrupted(receipt));
            }
            Some("completed") => V3Response::json(
                200,
                claim
                    .get("response")
                    // A pre-upgrade send could have stored a null response.
                    .filter(|_| !route.ends_with("/send"))
                    .cloned()
                    .unwrap_or_else(|| json!({ "ok": true })),
            ),
            Some("in_progress") => V3Response::error(
                409,
                "command_in_progress",
                "This command is already running.",
            ),
            Some("conflict") => V3Response::error(
                409,
                "command_id_conflict",
                "Command ID already used for a different request.",
            ),
            Some("failed") => {
                V3Response::error(409, "command_failed", "Previous command execution failed.")
            }
            _ => uncertain_response(),
        })
    }

    /// The command finished. A retry replays `response`.
    pub(crate) fn complete(&self, response: &Value) {
        self.settle("complete_remote_command", Some(response));
    }

    /// The command was refused before it had any effect.
    pub(crate) fn fail(&self) {
        self.settle("fail_remote_command", None);
    }

    /// The command may have taken effect.
    pub(crate) fn uncertain(&self) {
        self.settle("mark_remote_command_uncertain", None);
    }

    /// Nothing happened, so the same command may run again.
    pub(crate) fn reset(&self) {
        self.settle("reset_remote_command", None);
    }

    fn settle(&self, op: &'static str, response: Option<&Value>) {
        if self.settled.replace(true) {
            return;
        }
        let Some((db, command_id)) = self.target else {
            return;
        };
        let mut params = json!({ "commandId": command_id });
        if let Some(response) = response {
            params["response"] = response.clone();
        }
        let Err(error) = db.execute_op(op, &params) else {
            return;
        };
        report(command_id, op, &error.message);
        let oversized =
            response.is_some_and(|value| value.to_string().len() > MAX_UNSAVED_RESPONSE_BYTES);
        db.unsaved_settlements().push(if oversized {
            UnsavedSettlement {
                command_id: command_id.to_owned(),
                op: "mark_remote_command_uncertain",
                params: json!({ "commandId": command_id }),
            }
        } else {
            UnsavedSettlement {
                command_id: command_id.to_owned(),
                op,
                params,
            }
        });
    }
}

impl Drop for CommandReceipt<'_> {
    fn drop(&mut self) {
        self.uncertain();
    }
}

fn uncertain_response() -> V3Response {
    V3Response::error(
        409,
        "command_outcome_uncertain",
        "Previous attempt outcome is uncertain.",
    )
}

/// The payload with sorted keys: a client may encode its retry in another order.
fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(items) => items.iter().map(canonical).collect(),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_unstable();
            keys.into_iter()
                .map(|key| (key.clone(), canonical(&fields[key])))
                .collect()
        }
        _ => value.clone(),
    }
}

fn report(command_id: &str, op: &str, error: &str) {
    eprintln!("poracode-hostd: could not record command {command_id} ({op}): {error}");
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]
    use super::*;

    fn open() -> (tempfile::TempDir, EmbeddedDb) {
        let dir = tempfile::tempdir().unwrap();
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
        (dir, db)
    }

    /// Refuse receipt updates from a second connection, as a full disk or a
    /// failing file would, while claims of new commands still work.
    fn refuse_settlements(dir: &tempfile::TempDir, refuse: bool) {
        let conn = rusqlite::Connection::open(dir.path().join("state.sqlite")).unwrap();
        conn.execute_batch(if refuse {
            "CREATE TRIGGER refuse_settle BEFORE UPDATE ON remote_command_receipts \
             BEGIN SELECT RAISE(ABORT, 'disk refused'); END;"
        } else {
            "DROP TRIGGER refuse_settle;"
        })
        .unwrap();
    }

    fn claim<'a>(
        db: &'a EmbeddedDb,
        id: &'a str,
        body: &Value,
    ) -> Result<CommandReceipt<'a>, (u16, Value)> {
        CommandReceipt::claim(Some((db, id)), "/api/test", None, body)
            .map_err(|resp| (resp.status, serde_json::from_slice(&resp.body).unwrap()))
    }

    #[test]
    fn a_retry_may_encode_its_fields_in_another_order() {
        let first: Value = serde_json::from_str(r#"{"b":[{"y":1,"x":2}],"a":3}"#).unwrap();
        let second: Value = serde_json::from_str(r#"{"a":3,"b":[{"x":2,"y":1}]}"#).unwrap();
        assert_ne!(first.to_string(), second.to_string());
        assert_eq!(
            canonical(&first).to_string(),
            r#"{"a":3,"b":[{"x":2,"y":1}]}"#
        );
        assert_eq!(
            canonical(&first).to_string(),
            canonical(&second).to_string()
        );
    }

    #[test]
    fn a_lost_completion_is_saved_and_replayed_by_the_next_attempt() {
        let (dir, db) = open();
        let body = json!({"a": 1});
        let receipt = claim(&db, "c1", &body).ok().unwrap();
        refuse_settlements(&dir, true);
        receipt.complete(&json!({"ok": true, "id": "made"}));
        drop(receipt);

        // While the database still refuses, the retry must not say "running".
        let (status, error) = claim(&db, "c1", &body).err().unwrap();
        assert_eq!(status, 409);
        assert_eq!(error["error"]["code"], "command_outcome_uncertain");

        refuse_settlements(&dir, false);
        assert_eq!(
            claim(&db, "c1", &body).err().unwrap(),
            (200, json!({"ok": true, "id": "made"}))
        );
    }

    #[test]
    fn a_lost_reset_lets_the_command_run_again() {
        let (dir, db) = open();
        let receipt = claim(&db, "c1", &json!({})).ok().unwrap();
        refuse_settlements(&dir, true);
        receipt.reset();
        refuse_settlements(&dir, false);
        assert!(claim(&db, "c1", &json!({})).is_ok());
    }

    #[test]
    fn an_oversized_lost_response_becomes_uncertain() {
        let (dir, db) = open();
        let receipt = claim(&db, "c1", &json!({})).ok().unwrap();
        refuse_settlements(&dir, true);
        receipt.complete(&json!("x".repeat(MAX_UNSAVED_RESPONSE_BYTES)));
        refuse_settlements(&dir, false);
        let (_, error) = claim(&db, "c1", &json!({})).err().unwrap();
        assert_eq!(error["error"]["code"], "command_outcome_uncertain");
    }

    #[test]
    fn an_abandoned_command_is_uncertain_and_a_refused_claim_changes_nothing() {
        let (_dir, db) = open();
        let receipt = claim(&db, "c1", &json!({})).ok().unwrap();
        let (_, running) = claim(&db, "c1", &json!({})).err().unwrap();
        assert_eq!(running["error"]["code"], "command_in_progress");
        receipt.complete(&json!({"ok": true}));
        drop(receipt);
        assert_eq!(claim(&db, "c1", &json!({})).err().unwrap().0, 200);

        drop(claim(&db, "c2", &json!({})).ok().unwrap());
        let (_, error) = claim(&db, "c2", &json!({})).err().unwrap();
        assert_eq!(error["error"]["code"], "command_outcome_uncertain");
    }

    #[test]
    fn unsaved_settlements_stay_bounded() {
        let unsaved = UnsavedSettlements::default();
        for index in 0..=MAX_UNSAVED {
            unsaved.push(UnsavedSettlement {
                command_id: format!("c{index}"),
                op: "fail_remote_command",
                params: Value::Null,
            });
        }
        assert_eq!(unsaved.lock().len(), MAX_UNSAVED);
        assert!(unsaved.take("c0").is_none());
        assert!(unsaved.take("c1").is_some());
    }
}
