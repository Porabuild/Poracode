//! Paged executor inventory staging and fenced publication.
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{
    MAX_SAFE_INTEGER, OpResult, failed, inventory_input, normalized_uuid, now_ms, sql_failed,
};

const PAGE_RECORDS: usize = 128;
const PAGE_BYTES: usize = 256 * 1024;
const BINDING_KEYS: &[&str] = &[
    "snapshotId",
    "rootId",
    "executorStoreId",
    "migrationId",
    "rootEpoch",
    "authorityInstanceId",
    "executorInstanceId",
    "incarnation",
    "revision",
    "recordCount",
    "highestAdmittedOperationSeq",
    "highestAcceptedEpoch",
];

pub(super) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE inventory_v6_revision(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0)) STRICT;
         INSERT INTO inventory_v6_revision VALUES(1,0);
         CREATE TABLE inventory_v6_migrations(root_id TEXT PRIMARY KEY NOT NULL, store_id TEXT NOT NULL, migration_id TEXT NOT NULL UNIQUE) STRICT;
         CREATE TABLE inventory_v6_receipts(snapshot_id TEXT PRIMARY KEY NOT NULL, binding TEXT NOT NULL,
           root_id TEXT NOT NULL, store_id TEXT NOT NULL, receipt_id TEXT UNIQUE, digest TEXT, claim_revision INTEGER NOT NULL,
           next_page INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0,
           row_count INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL CHECK(phase IN ('staging','prepared','fenced','active','abandoned'))) STRICT;
         CREATE TABLE inventory_v6_pages(snapshot_id TEXT NOT NULL REFERENCES inventory_v6_receipts(snapshot_id),
           ordinal INTEGER NOT NULL, after_seq INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(snapshot_id,ordinal)) STRICT;
         CREATE TABLE inventory_v6_rows(snapshot_id TEXT NOT NULL REFERENCES inventory_v6_receipts(snapshot_id),
           seq INTEGER NOT NULL, operation_id TEXT NOT NULL, generation_id TEXT NOT NULL, lease_id TEXT NOT NULL,
           job_name TEXT, pid INTEGER, scope_key TEXT NOT NULL, body TEXT NOT NULL, historical INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY(snapshot_id,seq), UNIQUE(snapshot_id,operation_id), UNIQUE(snapshot_id,generation_id),
           UNIQUE(snapshot_id,lease_id)) STRICT;
         CREATE INDEX inventory_v6_rows_job ON inventory_v6_rows(snapshot_id,job_name);
         CREATE INDEX inventory_v6_rows_scope ON inventory_v6_rows(snapshot_id,scope_key);
         CREATE INDEX inventory_v6_rows_pid ON inventory_v6_rows(snapshot_id,pid);
         CREATE TABLE inventory_v6_evidence(root_id TEXT NOT NULL, store_id TEXT NOT NULL, seq INTEGER NOT NULL,
           operation_id TEXT NOT NULL, generation_id TEXT NOT NULL, lease_id TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
           PRIMARY KEY(root_id,store_id,seq,digest)) STRICT;
         CREATE INDEX inventory_v6_evidence_operation ON inventory_v6_evidence(root_id,store_id,operation_id);
         CREATE INDEX inventory_v6_evidence_generation ON inventory_v6_evidence(root_id,store_id,generation_id);
         CREATE INDEX inventory_v6_evidence_lease ON inventory_v6_evidence(root_id,store_id,lease_id);
         CREATE TRIGGER inventory_v6_evidence_no_update BEFORE UPDATE ON inventory_v6_evidence BEGIN SELECT RAISE(ABORT,'immutable inventory evidence'); END;
         CREATE TRIGGER inventory_v6_evidence_no_delete BEFORE DELETE ON inventory_v6_evidence BEGIN SELECT RAISE(ABORT,'immutable inventory evidence'); END;
         CREATE TABLE inventory_v6_quarantine(scope_key TEXT NOT NULL, generation_id TEXT NOT NULL,
           snapshot_id TEXT NOT NULL REFERENCES inventory_v6_receipts(snapshot_id), PRIMARY KEY(scope_key,generation_id)) STRICT;
         CREATE TABLE inventory_v6_rejected(snapshot_id TEXT NOT NULL REFERENCES inventory_v6_receipts(snapshot_id),
           seq INTEGER NOT NULL, PRIMARY KEY(snapshot_id,seq)) STRICT;
         CREATE INDEX inventory_v6_receipts_binding ON inventory_v6_receipts(root_id,store_id,phase);
         CREATE INDEX inventory_v6_receipts_open ON inventory_v6_receipts(root_id,phase,
           json_extract(binding,'$.rootEpoch'),json_extract(binding,'$.authorityInstanceId'),
           json_extract(binding,'$.executorInstanceId'),json_extract(binding,'$.incarnation'));
         CREATE INDEX inventory_v6_rows_live_scope ON inventory_v6_rows(snapshot_id,historical,scope_key);
         CREATE INDEX execution_operations_generation_sequence ON execution_operations(execution_generation_id,operation_seq);
         CREATE INDEX execution_operations_lease ON execution_operations(lease_id,execution_generation_id);
         CREATE INDEX execution_operations_launch_witness ON execution_operations(operation_seq DESC)
           WHERE kind='launch' AND state<>'rejected';
         CREATE INDEX execution_claims_scope ON execution_claims(scope_key);
         CREATE INDEX execution_claims_lease ON execution_claims(lease_id);
         CREATE INDEX execution_claims_job ON execution_claims(job_name);
         CREATE INDEX execution_claims_pid ON execution_claims(os_pid,os_creation_time);"
    )?;
    for table in [
        "execution_claims",
        "execution_operations",
        "execution_sequence",
        "executor_instances",
        "executor_quarantined_scopes",
        "executor_rejected_constraints",
        "executor_contradictions",
        "executor_contradiction_scopes",
        "executor_inventory",
        "inventory_v6_quarantine",
    ] {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            conn.execute_batch(&format!(
                "CREATE TRIGGER inventory_v6_revision_{table}_{operation} AFTER {operation} ON {table}
                 BEGIN UPDATE inventory_v6_revision SET revision=revision+1 WHERE id=1; END;"
            ))?;
        }
    }
    Ok(())
}

fn number(value: &Value, key: &str, positive: bool) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|n| (i64::from(positive)..=MAX_SAFE_INTEGER).contains(n))
        .ok_or_else(|| failed("Invalid paged inventory number"))
}

fn uuid(value: &Value, key: &str) -> OpResult<String> {
    let text = value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Invalid paged inventory identity"))?;
    let id = normalized_uuid(text)?;
    if id != text {
        return Err(failed("Invalid paged inventory identity"));
    }
    Ok(id)
}

fn exact_keys(value: &Value, keys: &[&str]) -> OpResult<()> {
    if !value
        .as_object()
        .is_some_and(|o| o.len() == keys.len() && keys.iter().all(|k| o.contains_key(*k)))
    {
        return Err(failed("Invalid paged inventory fields"));
    }
    Ok(())
}

fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let sorted: std::collections::BTreeMap<_, _> = object.iter().collect();
            Value::Object(
                sorted
                    .into_iter()
                    .map(|(key, value)| (key.clone(), canonical(value)))
                    .collect(),
            )
        }
        Value::Array(values) => Value::Array(values.iter().map(canonical).collect()),
        _ => value.clone(),
    }
}

fn bytes(value: &Value) -> OpResult<Vec<u8>> {
    serde_json::to_vec(&canonical(value)).map_err(|_| failed("Invalid paged inventory"))
}

fn digest(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn revision(tx: &Transaction<'_>) -> OpResult<i64> {
    tx.query_row(
        "SELECT revision FROM inventory_v6_revision WHERE id=1",
        [],
        |r| r.get(0),
    )
    .map_err(sql_failed)
}

fn binding(params: &Value) -> OpResult<&Value> {
    let b = &params["binding"];
    exact_keys(b, BINDING_KEYS)?;
    for key in [
        "snapshotId",
        "rootId",
        "executorStoreId",
        "migrationId",
        "authorityInstanceId",
        "executorInstanceId",
    ] {
        uuid(b, key)?;
    }
    for key in ["rootEpoch", "incarnation"] {
        number(b, key, true)?;
    }
    for key in [
        "revision",
        "recordCount",
        "highestAdmittedOperationSeq",
        "highestAcceptedEpoch",
    ] {
        number(b, key, false)?;
    }
    if b["rootId"] != params["authority"]["rootId"]
        || b["rootEpoch"] != params["authority"]["rootEpoch"]
        || b["authorityInstanceId"] != params["authority"]["authorityInstanceId"]
        || number(b, "highestAcceptedEpoch", false)? > number(b, "rootEpoch", true)?
    {
        return Err(failed("Paged inventory authority mismatch"));
    }
    Ok(b)
}

type StoredSnapshot = (
    String,
    i64,
    i64,
    i64,
    i64,
    Option<String>,
    Option<String>,
    String,
);

fn stored(tx: &Transaction<'_>, b: &Value) -> OpResult<StoredSnapshot> {
    let row = tx.query_row(
        "SELECT binding,claim_revision,next_page,last_seq,row_count,receipt_id,digest,phase FROM inventory_v6_receipts WHERE snapshot_id=?1",
        [b["snapshotId"].as_str()], |r| Ok((r.get::<_, String>(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?))
    ).optional().map_err(sql_failed)?.ok_or_else(|| failed("Unknown paged inventory snapshot"))?;
    if row.0.as_bytes() != bytes(b)? {
        return Err(failed("Paged inventory binding changed"));
    }
    Ok(row)
}

fn current(tx: &Transaction<'_>, b: &Value, claim_revision: i64) -> OpResult<()> {
    if revision(tx)? != claim_revision {
        return Err(failed("Execution claims changed during inventory recovery"));
    }
    let valid: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM executor_instances WHERE executor_instance_id=?1 AND root_id=?2
          AND authority_instance_id=?3 AND root_epoch=?4 AND executor_store_id=?5
          AND highest_minted_controller_incarnation=?6 AND highest_accepted_epoch<=?8
          AND highest_admitted_operation_seq<=?7)",
        params![b["executorInstanceId"].as_str(),b["rootId"].as_str(),b["authorityInstanceId"].as_str(),
          b["rootEpoch"].as_i64(),b["executorStoreId"].as_str(),b["incarnation"].as_i64(),b["highestAdmittedOperationSeq"].as_i64(),
          b["highestAcceptedEpoch"].as_i64()],
        |r| r.get(0)).map_err(sql_failed)?;
    if !valid {
        return Err(failed("Executor inventory binding is not current"));
    }
    Ok(())
}

pub(super) fn require_open(
    tx: &Transaction<'_>,
    authority: &Value,
    executor: &str,
    incarnation: Option<i64>,
) -> OpResult<()> {
    let root = authority["rootId"]
        .as_str()
        .ok_or_else(|| failed("Invalid execution root"))?;
    let migrated: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM inventory_v6_migrations WHERE root_id=?1)",
            [root],
            |r| r.get(0),
        )
        .map_err(sql_failed)?;
    if !migrated {
        return Ok(());
    }
    let open: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM inventory_v6_receipts r JOIN inventory_v6_migrations m
         ON m.root_id=r.root_id AND m.store_id=r.store_id
         WHERE r.root_id=?1 AND r.phase='active'
         AND json_extract(r.binding,'$.rootEpoch')=?2
         AND json_extract(r.binding,'$.authorityInstanceId')=?3
         AND json_extract(r.binding,'$.executorInstanceId')=?4
         AND json_extract(r.binding,'$.incarnation')=?5)",
            params![
                root,
                authority["rootEpoch"].as_i64(),
                authority["authorityInstanceId"].as_str(),
                executor,
                incarnation
            ],
            |r| r.get(0),
        )
        .map_err(sql_failed)?;
    if !open {
        return Err(failed("Executor inventory recovery has not been activated"));
    }
    Ok(())
}

fn item(value: &Value, witness: i64) -> OpResult<Value> {
    let keys = [
        "executionGenerationId",
        "operationId",
        "operationSeq",
        "scopeKey",
        "leaseId",
        "state",
        "pid",
        "creationTicks",
        "jobName",
        "remainingLeaseMs",
        "proof",
        "exitCode",
        "finalFromByte",
        "finalToByte",
        "outputDisposition",
    ];
    exact_keys(value, &keys)?;
    if !value["proof"].is_null() {
        exact_keys(
            &value["proof"],
            &[
                "executorConfirmed",
                "kernelEmpty",
                "resourcesJoined",
                "launchEffectsFenced",
            ],
        )?;
    }
    let mut normalized = inventory_input::normalize_item(value, witness)?;
    if normalized["state"] == "retired" {
        if !super::has_retirement_proof(&normalized["proof"]) {
            return Err(failed("Missing executor retirement proof"));
        }
    } else if !normalized["proof"].is_null() {
        return Err(failed("Unexpected executor retirement proof"));
    }
    let from = value.get("finalFromByte").unwrap_or(&Value::Null);
    let to = value.get("finalToByte").unwrap_or(&Value::Null);
    let disposition = value
        .get("outputDisposition")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "unknown" | "pending" | "acknowledged" | "gap"))
        .ok_or_else(|| failed("Invalid executor output disposition"))?;
    if (disposition == "pending") == from.is_null()
        || from.is_null() != to.is_null()
        || (!from.is_null()
            && (number(value, "finalFromByte", false)? > number(value, "finalToByte", false)?))
    {
        return Err(failed("Invalid executor final output range"));
    }
    if let Some(exit) = value.get("exitCode")
        && !exit.is_null()
        && !exit
            .as_i64()
            .is_some_and(|n| (0..=i64::from(u32::MAX)).contains(&n))
    {
        return Err(failed("Invalid executor exit code"));
    }
    normalized["exitCode"] = value.get("exitCode").cloned().unwrap_or(Value::Null);
    normalized["finalFromByte"] = from.clone();
    normalized["finalToByte"] = to.clone();
    normalized["outputDisposition"] = json!(disposition);
    Ok(normalized)
}

fn retire_stale_staging(tx: &Transaction<'_>, b: &Value) -> OpResult<()> {
    // Preserve receipt and page hashes for replay detection. Published or referenced
    // evidence must remain available even if its binding belongs to an older epoch.
    let candidates = "SELECT r.snapshot_id FROM inventory_v6_receipts r
        WHERE r.root_id=?1 AND r.store_id=?2 AND r.phase IN ('staging','prepared','fenced')
        AND json_type(r.binding,'$.rootEpoch')='integer'
        AND json_extract(r.binding,'$.rootEpoch')<?3
        AND json_extract(r.binding,'$.authorityInstanceId')!=?4
        AND json_extract(r.binding,'$.migrationId')=?5
        AND NOT EXISTS(SELECT 1 FROM inventory_v6_quarantine q WHERE q.snapshot_id=r.snapshot_id)
        AND NOT EXISTS(SELECT 1 FROM inventory_v6_rejected e WHERE e.snapshot_id=r.snapshot_id)";
    let params = params![
        b["rootId"].as_str(),
        b["executorStoreId"].as_str(),
        b["rootEpoch"].as_i64(),
        b["authorityInstanceId"].as_str(),
        b["migrationId"].as_str()
    ];
    tx.execute(
        &format!("DELETE FROM inventory_v6_rows WHERE snapshot_id IN ({candidates})"),
        params,
    )
    .map_err(sql_failed)?;
    tx.execute(
        &format!(
            "UPDATE inventory_v6_receipts SET phase='abandoned' WHERE snapshot_id IN ({candidates})"
        ),
        params,
    )
    .map_err(sql_failed)?;
    Ok(())
}

pub(super) fn apply(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let b = binding(params)?;
    let snapshot = b["snapshotId"]
        .as_str()
        .ok_or_else(|| failed("Invalid snapshot"))?;
    let action = params["action"].as_str().unwrap_or_default();
    if action == "beginInventoryV6" {
        let rev = revision(tx)?;
        current(tx, b, rev)?;
        let migration: Option<(String, String)> = tx
            .query_row(
                "SELECT store_id,migration_id FROM inventory_v6_migrations WHERE root_id=?1",
                [b["rootId"].as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(sql_failed)?;
        if migration.as_ref().is_some_and(|(store, id)| {
            Some(store.as_str()) != b["executorStoreId"].as_str()
                || Some(id.as_str()) != b["migrationId"].as_str()
        }) {
            return Err(failed("Executor inventory migration identity changed"));
        }
        tx.execute(
            "INSERT OR IGNORE INTO inventory_v6_migrations VALUES(?1,?2,?3)",
            params![
                b["rootId"].as_str(),
                b["executorStoreId"].as_str(),
                b["migrationId"].as_str()
            ],
        )
        .map_err(sql_failed)?;
        let inserted = tx.execute("INSERT OR IGNORE INTO inventory_v6_receipts(snapshot_id,binding,root_id,store_id,claim_revision,phase)
            VALUES(?1,?2,?3,?4,?5,'staging')",
            params![snapshot,String::from_utf8(bytes(b)?).map_err(|_| failed("Invalid binding"))?,
              b["rootId"].as_str(),b["executorStoreId"].as_str(),rev]).map_err(sql_failed)?;
        let row = stored(tx, b)?;
        if row.1 != rev || row.7 == "abandoned" {
            return Err(failed("Stale inventory snapshot"));
        }
        if inserted == 1 {
            retire_stale_staging(tx, b)?;
        }
        return Ok(json!({"claimRevision":rev}));
    }
    let (_, claim_rev, next_page, last_seq, count, receipt_id, receipt_digest, phase) =
        stored(tx, b)?;
    if action == "abandonInventoryV6" {
        if phase != "active" {
            tx.execute(
                "UPDATE inventory_v6_receipts SET phase='abandoned' WHERE snapshot_id=?1",
                [snapshot],
            )
            .map_err(sql_failed)?;
            tx.execute(
                "DELETE FROM inventory_v6_pages WHERE snapshot_id=?1",
                [snapshot],
            )
            .map_err(sql_failed)?;
            tx.execute(
                "DELETE FROM inventory_v6_rows WHERE snapshot_id=?1",
                [snapshot],
            )
            .map_err(sql_failed)?;
        }
        return Ok(json!({}));
    }
    if phase == "active" && action == "activateInventoryV6" {
        let receipt = &params["receipt"];
        exact_keys(receipt, &["receiptId", "digest", "claimRevision"])?;
        if receipt["receiptId"].as_str() == receipt_id.as_deref()
            && receipt["digest"].as_str() == receipt_digest.as_deref()
            && receipt["claimRevision"].as_i64() == Some(claim_rev)
        {
            return Ok(receipt.clone());
        }
        return Err(failed("Inventory receipt mismatch"));
    }
    current(tx, b, claim_rev)?;
    if action == "stageInventoryPageV6" {
        if phase != "staging" {
            return Err(failed("Inventory snapshot is not staging"));
        }
        let page = &params["page"];
        exact_keys(page, &["ordinal", "afterSeq", "items"])?;
        let ordinal = number(page, "ordinal", false)?;
        let after = number(page, "afterSeq", false)?;
        let items = page["items"]
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= PAGE_RECORDS)
            .ok_or_else(|| failed("Invalid inventory page size"))?;
        let encoded = bytes(page)?;
        if encoded.len() > PAGE_BYTES {
            return Err(failed("Inventory page exceeds byte limit"));
        }
        let hash = digest(&encoded);
        if ordinal == next_page - 1 {
            let prior: Option<(i64,String)> = tx.query_row(
                "SELECT after_seq,digest FROM inventory_v6_pages WHERE snapshot_id=?1 AND ordinal=?2",
                params![snapshot,ordinal], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql_failed)?;
            if prior == Some((after, hash)) {
                return Ok(json!({"nextOrdinal":next_page,"lastSeq":last_seq}));
            }
            return Err(failed("Conflicting inventory page retransmission"));
        }
        if ordinal != next_page || after != last_seq {
            return Err(failed("Inventory page is out of order"));
        }
        let witness = number(b, "highestAdmittedOperationSeq", false)?;
        let mut cursor = last_seq;
        let control_keys = super::control_keys(tx)?;
        for value in items {
            let value = item(value, witness)?;
            let seq = number(&value, "operationSeq", true)?;
            if seq <= cursor {
                return Err(failed("Inventory sequence is out of order"));
            }
            let body =
                String::from_utf8(bytes(&value)?).map_err(|_| failed("Invalid inventory item"))?;
            if control_keys.iter().any(|key| body.contains(key)) {
                return Err(failed("Invalid executor inventory evidence"));
            }
            tx.execute("INSERT INTO inventory_v6_rows(snapshot_id,seq,operation_id,generation_id,lease_id,job_name,pid,scope_key,body) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![snapshot,seq,value["operationId"].as_str(),value["executionGenerationId"].as_str(),
                  value["leaseId"].as_str(),value["jobName"].as_str(),value["pid"].as_i64(),value["scopeKey"].as_str(),body])
                .map_err(sql_failed)?;
            cursor = seq;
        }
        let total = count
            .checked_add(items.len() as i64)
            .ok_or_else(|| failed("Inventory count overflow"))?;
        if total > number(b, "recordCount", false)? {
            return Err(failed("Inventory count exceeded"));
        }
        tx.execute(
            "INSERT INTO inventory_v6_pages VALUES(?1,?2,?3,?4)",
            params![snapshot, ordinal, after, hash],
        )
        .map_err(sql_failed)?;
        tx.execute("UPDATE inventory_v6_receipts SET next_page=next_page+1,last_seq=?1,row_count=?2 WHERE snapshot_id=?3",
            params![cursor,total,snapshot]).map_err(sql_failed)?;
        return Ok(json!({"nextOrdinal":next_page+1,"lastSeq":cursor}));
    }
    if action == "prepareInventoryV6" {
        let end = &params["end"];
        exact_keys(end, &["pageCount", "lastSeq"])?;
        if number(end, "pageCount", false)? != next_page
            || number(end, "lastSeq", false)? != last_seq
            || count != number(b, "recordCount", false)?
        {
            return Err(failed("Incomplete executor inventory"));
        }
        if phase == "prepared" || phase == "fenced" {
            return Ok(
                json!({"receiptId":receipt_id,"digest":receipt_digest,"claimRevision":claim_rev}),
            );
        }
        if phase != "staging" {
            return Err(failed("Inventory snapshot is not staging"));
        }
        validate(tx, b, snapshot)?;
        let hash = snapshot_digest(tx, snapshot)?;
        let id = uuid::Uuid::new_v4().to_string();
        tx.execute("UPDATE inventory_v6_receipts SET phase='prepared',receipt_id=?1,digest=?2 WHERE snapshot_id=?3",
            params![id,hash,snapshot]).map_err(sql_failed)?;
        return Ok(json!({"receiptId":id,"digest":hash,"claimRevision":claim_rev}));
    }
    let receipt = &params["receipt"];
    exact_keys(receipt, &["receiptId", "digest", "claimRevision"])?;
    if receipt["receiptId"].as_str() != receipt_id.as_deref()
        || receipt["digest"].as_str() != receipt_digest.as_deref()
        || receipt["claimRevision"].as_i64() != Some(claim_rev)
    {
        return Err(failed("Inventory receipt mismatch"));
    }
    match (action, phase.as_str()) {
        ("fenceInventoryV6", "prepared" | "fenced") => {
            tx.execute(
                "UPDATE inventory_v6_receipts SET phase='fenced' WHERE snapshot_id=?1",
                [snapshot],
            )
            .map_err(sql_failed)?;
        }
        ("activateInventoryV6", "fenced") => {
            if Some(snapshot_digest(tx, snapshot)?.as_str()) != receipt_digest.as_deref() {
                return Err(failed("Inventory receipt digest changed"));
            }
            publish(tx, b, snapshot)?;
            tx.execute(
                "UPDATE inventory_v6_receipts SET phase='active' WHERE snapshot_id=?1",
                [snapshot],
            )
            .map_err(sql_failed)?;
            tx.execute(
                "DELETE FROM inventory_v6_pages WHERE snapshot_id=?1",
                [snapshot],
            )
            .map_err(sql_failed)?;
            tx.execute(
                "DELETE FROM inventory_v6_rows WHERE snapshot_id=?1",
                [snapshot],
            )
            .map_err(sql_failed)?;
        }
        _ => return Err(failed("Invalid inventory receipt phase")),
    }
    Ok(receipt.clone())
}

fn snapshot_digest(tx: &Transaction<'_>, snapshot: &str) -> OpResult<String> {
    let mut hasher = Sha256::new();
    let mut stmt = tx
        .prepare("SELECT body FROM inventory_v6_rows WHERE snapshot_id=?1 ORDER BY seq")
        .map_err(sql_failed)?;
    let mut rows = stmt.query([snapshot]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let body: String = row.get(0).map_err(sql_failed)?;
        hasher.update((body.len() as u64).to_be_bytes());
        hasher.update(body.as_bytes());
    }
    Ok(hex::encode(hasher.finalize()))
}

pub(super) fn lease_forward(
    tx: &Transaction<'_>,
    generation: &str,
    old: &Value,
    new: &Value,
) -> OpResult<bool> {
    if old == new {
        return Ok(true);
    }
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM execution_operations a JOIN execution_operations b
         ON b.execution_generation_id=a.execution_generation_id
         WHERE a.execution_generation_id=?1 AND a.lease_id=?2 AND b.lease_id=?3
         AND a.operation_seq IS NOT NULL AND b.operation_seq>a.operation_seq
         AND (a.kind='launch' OR (a.kind='re-adopt' AND a.state IN ('dispatching','acknowledged','ambiguous','completed')))
         AND b.kind='re-adopt' AND b.state IN ('dispatching','acknowledged','ambiguous','completed'))",
        params![generation,old.as_str(),new.as_str()], |r| r.get(0)
    ).map_err(sql_failed)
}

fn lookup(tx: &Transaction<'_>, snapshot: &str, seq: i64) -> OpResult<Option<Value>> {
    let body: Option<String> = tx
        .query_row(
            "SELECT body FROM inventory_v6_rows WHERE snapshot_id=?1 AND seq=?2",
            params![snapshot, seq],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    body.map(|body| {
        serde_json::from_str(&body).map_err(|_| failed("Invalid stored inventory item"))
    })
    .transpose()
}

fn previous_matches(tx: &Transaction<'_>, snapshot: &str, old: &Value) -> OpResult<()> {
    let seq = number(old, "operationSeq", true)?;
    let current = lookup(tx, snapshot, seq)?
        .ok_or_else(|| failed("Executor inventory omitted previously witnessed rows"))?;
    let generation = old["executionGenerationId"]
        .as_str()
        .ok_or_else(|| failed("Invalid historical inventory"))?;
    let old_output = old["outputDisposition"].as_str();
    let new_output = current["outputDisposition"].as_str();
    if !lease_forward(tx, generation, &old["leaseId"], &current["leaseId"])?
        || super::inventory_identity_changed(old, &current)
        || matches!(old_output, Some("acknowledged" | "gap")) && old_output != new_output
        || old_output == Some("pending")
            && (new_output == Some("unknown")
                || new_output == Some("pending")
                    && (current["finalFromByte"].as_i64() < old["finalFromByte"].as_i64()
                        || old["finalToByte"] != current["finalToByte"]))
    {
        return Err(failed(
            "Executor inventory contradicts previously witnessed rows",
        ));
    }
    Ok(())
}

fn proven_absent(tx: &Transaction<'_>, b: &Value, seq: i64) -> OpResult<bool> {
    let legacy: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM executor_inventory i WHERE i.root_id=?1 AND i.executor_store_id=?2
         AND i.highest_admitted_operation_seq>=?3
         AND NOT EXISTS(SELECT 1 FROM json_each(i.evidence,'$.provenRejectedOperationSeqs') e WHERE e.value=?3))",
        params![b["rootId"].as_str(),b["executorStoreId"].as_str(),seq], |r| r.get(0)
    ).map_err(sql_failed)?;
    let paged: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM inventory_v6_receipts r WHERE r.root_id=?1 AND r.store_id=?2 AND r.phase='active'
         AND json_extract(r.binding,'$.highestAdmittedOperationSeq')>=?3
         AND NOT EXISTS(SELECT 1 FROM inventory_v6_rejected e WHERE e.snapshot_id=r.snapshot_id AND e.seq=?3))",
        params![b["rootId"].as_str(),b["executorStoreId"].as_str(),seq], |r| r.get(0)
    ).map_err(sql_failed)?;
    Ok(!legacy && !paged)
}

fn claim(tx: &Transaction<'_>, generation: &str) -> OpResult<Option<(Value, Value)>> {
    let row: Option<(String,String)> = tx.query_row(
        "SELECT json_object('executionGenerationId',c.execution_generation_id,'rootId',c.root_id,
         'rootEpoch',c.root_epoch,'scopeKey',c.scope_key,'executorInstanceId',c.executor_instance_id,
         'leaseId',c.lease_id,'pid',c.os_pid,'creationTicks',c.os_creation_time,'jobName',c.job_name,
         'state',c.state,'desiredState',c.desired_state),
         json_object('operationId',o.operation_id,'operationSeq',o.operation_seq,'state',o.state,'outcome',o.outcome)
         FROM execution_claims c JOIN execution_operations o ON o.execution_generation_id=c.execution_generation_id
         AND o.kind='launch' WHERE c.execution_generation_id=?1",
        [generation], |r| Ok((r.get(0)?,r.get(1)?))
    ).optional().map_err(sql_failed)?;
    row.map(|(c, o)| {
        let c = serde_json::from_str(&c).map_err(|_| failed("Invalid execution claim"))?;
        let o = serde_json::from_str(&o).map_err(|_| failed("Invalid launch operation"))?;
        Ok((c, o))
    })
    .transpose()
}

fn validate_item(tx: &Transaction<'_>, b: &Value, snapshot: &str, item: &Value) -> OpResult<()> {
    let generation = item["executionGenerationId"]
        .as_str()
        .ok_or_else(|| failed("Invalid inventory generation"))?;
    let root = b["rootId"]
        .as_str()
        .ok_or_else(|| failed("Invalid inventory root"))?;
    let seq = number(item, "operationSeq", true)?;
    if item["operationId"] != item["executionGenerationId"]
        || item["pid"].is_null() != item["creationTicks"].is_null()
        || (item["state"] == "not-admitted"
            && (!item["pid"].is_null() || !item["creationTicks"].is_null()))
        || !item["jobName"].as_str().is_some_and(|job| {
            super::expected_job_name(root, generation, job, item["pid"].as_i64())
        })
    {
        return Err(failed("Invalid executor inventory identity"));
    }

    // Every overlapping identity must refer to the same launch, even when the
    // overlap is with a different scope or an old lease.
    let mut stmt = tx.prepare(
        "SELECT execution_generation_id FROM execution_claims WHERE execution_generation_id=?1
         UNION SELECT execution_generation_id FROM execution_operations WHERE operation_seq=?2 OR operation_id=?1 OR lease_id=?3
         UNION SELECT execution_generation_id FROM execution_claims WHERE lease_id=?3
         UNION SELECT execution_generation_id FROM execution_claims WHERE job_name=?4
           AND (os_creation_time IS NULL OR ?6 IS NULL OR os_creation_time=?6)
         UNION SELECT execution_generation_id FROM execution_claims WHERE os_pid=?5
           AND (os_creation_time IS NULL OR ?6 IS NULL OR os_creation_time=?6)"
    ).map_err(sql_failed)?;
    let mut rows = stmt
        .query(params![
            generation,
            seq,
            item["leaseId"].as_str(),
            item["jobName"].as_str(),
            item["pid"].as_i64(),
            item["creationTicks"].as_str()
        ])
        .map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let other: String = row.get(0).map_err(sql_failed)?;
        if other != generation {
            return Err(failed("Executor inventory overlaps another claim"));
        }
    }
    let operation: Option<(String, String)> = tx
        .query_row(
            "SELECT execution_generation_id,kind FROM execution_operations WHERE operation_seq=?1",
            [seq],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    if operation
        .as_ref()
        .is_some_and(|(id, kind)| id != generation || kind != "launch")
    {
        return Err(failed("Executor inventory overlaps another operation"));
    }
    let historical = if let Some((c, o)) = claim(tx, generation)? {
        let same_store: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM executor_instances WHERE executor_instance_id=?1 AND root_id=?2 AND executor_store_id=?3)",
            params![c["executorInstanceId"].as_str(),root,b["executorStoreId"].as_str()], |r| r.get(0)
        ).map_err(sql_failed)?;
        if o["operationId"] != item["operationId"]
            || o["operationSeq"] != item["operationSeq"]
            || c["scopeKey"] != item["scopeKey"]
            || !same_store
            || !lease_forward(tx, generation, &c["leaseId"], &item["leaseId"])?
            || ["pid", "creationTicks", "jobName"]
                .iter()
                .any(|key| !c[key].is_null() && c[key] != item[key])
            || (item["state"] == "not-admitted"
                && !super::inventory::no_admission(
                    item,
                    &c,
                    &o,
                    number(b, "highestAcceptedEpoch", false)?,
                ))
            || (c["state"] == "retired"
                && item["state"] != "not-admitted"
                && (item["state"] != "retired" || !super::has_retirement_proof(&item["proof"])))
        {
            return Err(failed("Executor inventory contradicts launch identity"));
        }
        (c["state"] == "retired"
            && item["state"] == "not-admitted"
            && o["outcome"] == super::INVENTORY_NOT_ADMITTED_OUTCOME)
            || super::has_prior_executor_retirement(tx, item).map_err(sql_failed)?
    } else {
        if operation.is_some() {
            return Err(failed("Executor inventory has no matching claim"));
        }
        let live_scope: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM execution_claims INDEXED BY execution_claims_live_scope WHERE scope_key=?1 AND state<>'retired')",
            [item["scopeKey"].as_str()], |r| r.get(0)).map_err(sql_failed)?;
        !live_scope && item["state"] == "retired" && super::has_retirement_proof(&item["proof"])
    };
    tx.execute(
        "UPDATE inventory_v6_rows SET historical=?1 WHERE snapshot_id=?2 AND seq=?3",
        params![historical, snapshot, seq],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn validate(tx: &Transaction<'_>, b: &Value, snapshot: &str) -> OpResult<()> {
    let witness = number(b, "highestAdmittedOperationSeq", false)?;
    let root = b["rootId"]
        .as_str()
        .ok_or_else(|| failed("Invalid inventory root"))?;
    let store = b["executorStoreId"]
        .as_str()
        .ok_or_else(|| failed("Invalid inventory store"))?;
    let rolled_back: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM inventory_v6_receipts WHERE root_id=?1 AND store_id=?2 AND phase='active'
          AND (json_extract(binding,'$.highestAdmittedOperationSeq')>?3
            OR json_extract(binding,'$.highestAcceptedEpoch')>?4))",
        params![root,store,witness,b["highestAcceptedEpoch"].as_i64()], |r| r.get(0)
    ).map_err(sql_failed)?;
    if rolled_back {
        return Err(failed("Executor inventory witness rolled back"));
    }
    // Read one bounded item at a time. The old v5 snapshots remain authoritative.
    for sql in [
        "SELECT e.value FROM executor_inventory i, json_each(i.evidence,'$.items') e WHERE i.root_id=?1 AND i.executor_store_id=?2",
        "SELECT e.value FROM executor_contradictions i, json_each(i.evidence,'$.items') e
         WHERE json_extract(i.evidence,'$.rootId')=?1 AND json_extract(i.evidence,'$.executorStoreId')=?2",
        "SELECT body FROM inventory_v6_evidence WHERE root_id=?1 AND store_id=?2",
    ] {
        let mut stmt = tx.prepare(sql).map_err(sql_failed)?;
        let mut rows = stmt.query(params![root,store]).map_err(sql_failed)?;
        while let Some(row) = rows.next().map_err(sql_failed)? {
            let body: String = row.get(0).map_err(sql_failed)?;
            let old = serde_json::from_str(&body).map_err(|_| failed("Invalid historical inventory"))?;
            previous_matches(tx,snapshot,&old)?;
        }
    }
    {
        let mut stmt = tx
            .prepare("SELECT body FROM inventory_v6_rows WHERE snapshot_id=?1 ORDER BY seq")
            .map_err(sql_failed)?;
        let mut rows = stmt.query([snapshot]).map_err(sql_failed)?;
        while let Some(row) = rows.next().map_err(sql_failed)? {
            let body: String = row.get(0).map_err(sql_failed)?;
            let item =
                serde_json::from_str(&body).map_err(|_| failed("Invalid staged inventory"))?;
            validate_item(tx, b, snapshot, &item)?;
        }
    }
    let scope_collision: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM inventory_v6_rows WHERE snapshot_id=?1 AND historical=0
              GROUP BY scope_key HAVING COUNT(*)>1)",
            [snapshot],
            |r| r.get(0),
        )
        .map_err(sql_failed)?;
    if scope_collision {
        return Err(failed(
            "Executor inventory contains overlapping live scopes",
        ));
    }
    let process_collision: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM inventory_v6_rows WHERE snapshot_id=?1 AND pid IS NOT NULL
          GROUP BY pid HAVING COUNT(*)>1 AND
          (COUNT(json_extract(body,'$.creationTicks'))<COUNT(*)
           OR COUNT(DISTINCT json_extract(body,'$.creationTicks'))<COUNT(*)))",
            [snapshot],
            |r| r.get(0),
        )
        .map_err(sql_failed)?;
    if process_collision {
        return Err(failed("Executor inventory contains overlapping processes"));
    }
    let mut stmt = tx.prepare(
        "SELECT o.operation_id,o.execution_generation_id,o.operation_seq,o.kind,o.state,o.outcome,o.lease_id,
         c.executor_instance_id,c.lease_id,c.os_pid,c.os_creation_time,c.job_name,c.scope_key
         FROM execution_operations o JOIN execution_claims c USING(execution_generation_id)
         WHERE o.kind IN ('launch','re-adopt') AND o.operation_seq IS NOT NULL AND o.operation_seq<=?1
         ORDER BY o.operation_seq"
    ).map_err(sql_failed)?;
    let mut rows = stmt.query([witness]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let operation: String = row.get(0).map_err(sql_failed)?;
        let generation: String = row.get(1).map_err(sql_failed)?;
        let seq: i64 = row.get(2).map_err(sql_failed)?;
        let kind: String = row.get(3).map_err(sql_failed)?;
        let state: String = row.get(4).map_err(sql_failed)?;
        let outcome: Option<String> = row.get(5).map_err(sql_failed)?;
        let lease: Option<String> = row.get(6).map_err(sql_failed)?;
        let executor: Option<String> = row.get(7).map_err(sql_failed)?;
        let claim_lease: Option<String> = row.get(8).map_err(sql_failed)?;
        let pid: Option<i64> = row.get(9).map_err(sql_failed)?;
        let ticks: Option<String> = row.get(10).map_err(sql_failed)?;
        let job: Option<String> = row.get(11).map_err(sql_failed)?;
        let scope: String = row.get(12).map_err(sql_failed)?;
        let item = lookup(tx, snapshot, seq)?;
        if kind == "launch" {
            if executor.is_none() {
                if item.is_some() {
                    return Err(failed(
                        "Executor inventory contradicts a non-executor launch",
                    ));
                }
            } else if item.is_none()
                && (state != "rejected"
                    || outcome.as_deref() != Some(super::NOT_ATTEMPTED_OUTCOME)
                    || !proven_absent(tx, b, seq)?)
            {
                return Err(failed(
                    "Executor inventory does not cover its admission witness",
                ));
            }
        } else if !matches!(state.as_str(), "completed" | "failed") {
            let body: Option<String> = tx
                .query_row(
                    "SELECT body FROM inventory_v6_rows WHERE snapshot_id=?1 AND generation_id=?2",
                    params![snapshot, generation],
                    |r| r.get(0),
                )
                .optional()
                .map_err(sql_failed)?;
            let item: Value = body
                .and_then(|body| serde_json::from_str(&body).ok())
                .ok_or_else(|| failed("Executor inventory does not cover re-adoption"))?;
            if item["pid"].as_i64() != pid
                || item["creationTicks"].as_str() != ticks.as_deref()
                || item["jobName"].as_str() != job.as_deref()
                || item["scopeKey"] != scope
                || (item["leaseId"].as_str() != lease.as_deref()
                    && item["leaseId"].as_str() != claim_lease.as_deref())
            {
                return Err(failed("Executor inventory contradicts re-adoption"));
            }
        }
        if kind == "launch"
            && executor.is_some()
            && item.is_none()
            && state == "rejected"
            && outcome.as_deref() == Some(super::NOT_ATTEMPTED_OUTCOME)
        {
            tx.execute(
                "INSERT OR IGNORE INTO inventory_v6_rejected VALUES(?1,?2)",
                params![snapshot, seq],
            )
            .map_err(sql_failed)?;
        }
        let _ = operation;
    }
    Ok(())
}

fn publish(tx: &Transaction<'_>, b: &Value, snapshot: &str) -> OpResult<()> {
    let root = b["rootId"]
        .as_str()
        .ok_or_else(|| failed("Invalid inventory root"))?;
    let store = b["executorStoreId"]
        .as_str()
        .ok_or_else(|| failed("Invalid inventory store"))?;
    let highest = number(b, "highestAcceptedEpoch", false)?;
    let witness = number(b, "highestAdmittedOperationSeq", false)?;
    let mut stmt = tx
        .prepare("SELECT body,historical FROM inventory_v6_rows WHERE snapshot_id=?1 ORDER BY seq")
        .map_err(sql_failed)?;
    let mut rows = stmt.query([snapshot]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let body: String = row.get(0).map_err(sql_failed)?;
        let historical: bool = row.get(1).map_err(sql_failed)?;
        let item: Value =
            serde_json::from_str(&body).map_err(|_| failed("Invalid staged inventory"))?;
        let generation = item["executionGenerationId"]
            .as_str()
            .ok_or_else(|| failed("Invalid inventory generation"))?;
        let scope = item["scopeKey"]
            .as_str()
            .ok_or_else(|| failed("Invalid inventory scope"))?;
        tx.execute(
            "INSERT INTO inventory_v6_evidence(root_id,store_id,seq,operation_id,generation_id,lease_id,digest,body)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(root_id,store_id,seq,digest) DO NOTHING",
            params![root,store,number(&item,"operationSeq",true)?,item["operationId"].as_str(),generation,
                item["leaseId"].as_str(),digest(body.as_bytes()),body]
        ).map_err(sql_failed)?;
        let known = claim(tx, generation)?;
        if known.is_none() {
            if !historical && item["state"] != "not-admitted" {
                tx.execute(
                    "INSERT OR IGNORE INTO inventory_v6_quarantine(scope_key,generation_id,snapshot_id) VALUES(?1,?2,?3)",
                    params![scope,generation,snapshot]
                ).map_err(sql_failed)?;
            }
            continue;
        }
        let Some((c, o)) = known else {
            continue;
        };
        if c["state"] == "retired" || c["state"] == "prepared" {
            if !historical {
                tx.execute(
                    "INSERT OR IGNORE INTO inventory_v6_quarantine(scope_key,generation_id,snapshot_id) VALUES(?1,?2,?3)",
                    params![scope,generation,snapshot]
                ).map_err(sql_failed)?;
            }
            continue;
        }
        // An exact proof may clear only this generation's previous quarantine.
        // Other generations and global contradictions remain authoritative.
        let exact_retired = item["state"] == "retired"
            && super::has_retirement_proof(&item["proof"])
            && lease_forward(tx, generation, &c["leaseId"], &item["leaseId"])?
            && c["rootEpoch"]
                .as_i64()
                .is_some_and(|epoch| epoch <= highest);
        let no_admission = super::inventory::no_admission(&item, &c, &o, highest);
        tx.execute_batch("SAVEPOINT resolve_inventory_claim")
            .map_err(sql_failed)?;
        if exact_retired || no_admission {
            tx.execute(
                "DELETE FROM inventory_v6_quarantine WHERE generation_id=?1",
                [generation],
            )
            .map_err(sql_failed)?;
            tx.execute(
                "DELETE FROM executor_quarantined_scopes WHERE execution_generation_id=?1",
                [generation],
            )
            .map_err(sql_failed)?;
        }
        if exact_retired {
            tx.execute(
                "DELETE FROM executor_rejected_constraints WHERE execution_generation_id=?1",
                [generation],
            )
            .map_err(sql_failed)?;
        }
        let blocked =
            super::is_scope_quarantined(tx, scope, exact_retired.then_some(generation), true)?;
        if blocked {
            tx.execute_batch("ROLLBACK TO resolve_inventory_claim")
                .map_err(sql_failed)?;
        }
        tx.execute_batch("RELEASE resolve_inventory_claim")
            .map_err(sql_failed)?;
        let launch_id = o["operationId"]
            .as_str()
            .ok_or_else(|| failed("Invalid launch operation"))?;
        if !blocked && no_admission {
            tx.execute("UPDATE execution_operations SET state='rejected',outcome=?1,updated_at=?2 WHERE operation_id=?3",
                params![super::INVENTORY_NOT_ADMITTED_OUTCOME,now_ms(),launch_id]).map_err(sql_failed)?;
            tx.execute("UPDATE execution_operations SET state=CASE WHEN state='prepared' THEN 'rejected' ELSE 'completed' END,updated_at=?1
                WHERE execution_generation_id=?2 AND kind='retire' AND state IN ('prepared','dispatching','acknowledged','ambiguous')",
                params![now_ms(),generation]).map_err(sql_failed)?;
            tx.execute("UPDATE execution_claims SET state='retired',desired_state='retire',updated_at=?1 WHERE execution_generation_id=?2",
                params![now_ms(),generation]).map_err(sql_failed)?;
        } else if !blocked && exact_retired {
            let now = now_ms();
            tx.execute("UPDATE execution_claims SET os_pid=?1,os_creation_time=?2,job_name=?3,lease_id=?4,state='retired',desired_state='retire',updated_at=?5
                WHERE execution_generation_id=?6",
                params![item["pid"].as_i64(),item["creationTicks"].as_str(),item["jobName"].as_str(),item["leaseId"].as_str(),now,generation]).map_err(sql_failed)?;
            tx.execute("UPDATE execution_operations SET state=CASE WHEN state IN ('dispatching','acknowledged','ambiguous') THEN 'completed' ELSE state END,
                outcome=?1,updated_at=?2 WHERE operation_id=?3",
                params![super::INVENTORY_RETIREMENT_OUTCOME,now,launch_id]).map_err(sql_failed)?;
            tx.execute("UPDATE execution_operations SET state=CASE WHEN state='prepared' THEN 'rejected' ELSE 'completed' END,updated_at=?1
                WHERE execution_generation_id=?2 AND kind='retire' AND state IN ('prepared','dispatching','acknowledged','ambiguous')",
                params![now,generation]).map_err(sql_failed)?;
            tx.execute(
                "UPDATE execution_operations SET state=CASE WHEN state='prepared' THEN 'rejected' WHEN lease_id=?1 THEN 'completed' ELSE 'failed' END,updated_at=?2
                WHERE execution_generation_id=?3 AND kind='re-adopt' AND state IN ('prepared','dispatching','acknowledged','ambiguous')",
                params![item["leaseId"].as_str(),now,generation],
            )
            .map_err(sql_failed)?;
        } else {
            tx.execute(
                "UPDATE execution_operations SET state='ambiguous',updated_at=?1
                WHERE operation_id=?2 AND state IN ('dispatching','acknowledged')",
                params![now_ms(), launch_id],
            )
            .map_err(sql_failed)?;
            tx.execute("UPDATE execution_claims SET state='reconciling',updated_at=?1
                WHERE execution_generation_id=?2 AND state NOT IN ('retired','prepared','unresolved')",
                params![now_ms(),generation]).map_err(sql_failed)?;
        }
    }
    tx.execute("UPDATE executor_instances SET highest_accepted_epoch=?1,highest_admitted_operation_seq=?2,root_epoch=?3,updated_at=?4
        WHERE executor_instance_id=?5",
        params![highest,witness,b["rootEpoch"].as_i64(),now_ms(),b["executorInstanceId"].as_str()]).map_err(sql_failed)?;
    tx.execute(
        "UPDATE execution_sequence SET highest_assigned=MAX(highest_assigned,?1) WHERE id=1",
        [witness],
    )
    .map_err(sql_failed)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn id() -> String {
        Uuid::new_v4().to_string()
    }

    fn fixture() -> Result<(Connection, Value), Box<dyn std::error::Error>> {
        let db = Connection::open_in_memory()?;
        for migration in super::super::MIGRATIONS {
            migration(&db)?;
        }
        let root = id();
        let authority = id();
        let executor = id();
        let store = id();
        let owner = id();
        let writer = id();
        db.execute(
            "INSERT INTO execution_authority VALUES(1,?1,1,?2,?3,?4,1,1)",
            params![root, authority, owner, writer],
        )?;
        db.execute("INSERT INTO execution_epochs SELECT root_epoch,root_id,authority_instance_id,owner_generation,writer_generation,created_at FROM execution_authority",[])?;
        db.execute(
            "INSERT INTO executor_instances(executor_instance_id,root_id,authority_instance_id,root_epoch,
             highest_accepted_epoch,executor_store_id,highest_admitted_operation_seq,pid,boot_id,
             created_at,updated_at,highest_minted_controller_incarnation)
             VALUES(?1,?2,?3,1,1,?4,0,123,?5,1,1,1)",
            params![executor,root,authority,store,id()])?;
        let b = json!({"snapshotId":id(),"rootId":root,"executorStoreId":store,"migrationId":id(),
            "rootEpoch":1,"authorityInstanceId":authority,"executorInstanceId":executor,
            "incarnation":1,"revision":0,"recordCount":0,"highestAdmittedOperationSeq":0,"highestAcceptedEpoch":1});
        Ok((db, b))
    }

    fn call(db: &mut Connection, b: &Value, action: &str, extra: Value) -> OpResult<Value> {
        let tx = db.transaction().map_err(sql_failed)?;
        let mut input = json!({"action":action,"binding":b,"authority":b});
        if let Some(fields) = extra.as_object() {
            for (key, value) in fields {
                input[key] = value.clone();
            }
        }
        let result = apply(&tx, &input)?;
        tx.commit().map_err(sql_failed)?;
        Ok(result)
    }

    #[test]
    fn fresh_authority_retires_only_unreferenced_older_staging()
    -> Result<(), Box<dyn std::error::Error>> {
        let (mut db, b) = fixture()?;
        let mut snapshots = Vec::new();
        for phase in [
            "staging", "prepared", "fenced", "active", "staging", "staging", "staging", "staging",
            "staging", "staging", "staging",
        ] {
            let snapshot = id();
            let mut binding = b.clone();
            binding["snapshotId"] = json!(snapshot);
            match snapshots.len() {
                6 => binding["migrationId"] = json!(id()),
                7 => binding["rootEpoch"] = json!(2),
                8 => binding["rootEpoch"] = json!(3),
                9 => binding["rootId"] = json!(id()),
                10 => binding["executorStoreId"] = json!(id()),
                _ => {}
            }
            db.execute("INSERT INTO inventory_v6_receipts(snapshot_id,binding,root_id,store_id,claim_revision,phase,receipt_id,digest)
                VALUES(?1,?2,?3,?4,0,?5,?6,'digest')",
                params![snapshot, String::from_utf8(bytes(&binding).map_err(|e| e.message)?)?,
                  binding["rootId"].as_str(), binding["executorStoreId"].as_str(), phase, id()])?;
            db.execute("INSERT INTO inventory_v6_rows(snapshot_id,seq,operation_id,generation_id,lease_id,scope_key,body)
                VALUES(?1,1,'op','gen','lease','scope','body')", [&snapshot])?;
            db.execute(
                "INSERT INTO inventory_v6_pages VALUES(?1,0,0,'hash')",
                [&snapshot],
            )?;
            snapshots.push(snapshot);
        }
        db.execute(
            "INSERT INTO inventory_v6_quarantine VALUES('scope','generation',?1)",
            [&snapshots[4]],
        )?;
        db.execute(
            "INSERT INTO inventory_v6_rejected VALUES(?1,1)",
            [&snapshots[5]],
        )?;
        let mut fresh = b.clone();
        fresh["snapshotId"] = json!(id());
        fresh["authorityInstanceId"] = json!(id());
        fresh["rootEpoch"] = json!(2);
        db.execute(
            "UPDATE execution_authority SET root_epoch=2,authority_instance_id=?1 WHERE id=1",
            [fresh["authorityInstanceId"].as_str()],
        )?;
        db.execute("INSERT INTO execution_epochs SELECT root_epoch,root_id,authority_instance_id,owner_generation,writer_generation,created_at FROM execution_authority", [])?;
        db.execute("UPDATE executor_instances SET authority_instance_id=?1,root_epoch=2 WHERE executor_instance_id=?2",
            params![fresh["authorityInstanceId"].as_str(), fresh["executorInstanceId"].as_str()])?;
        call(&mut db, &fresh, "beginInventoryV6", Value::Null).map_err(|e| e.message)?;
        for (index, snapshot) in snapshots.iter().enumerate() {
            let (phase, rows, pages, receipt): (String, i64, i64, String) = db.query_row(
                "SELECT phase,(SELECT count(*) FROM inventory_v6_rows WHERE snapshot_id=?1),
                 (SELECT count(*) FROM inventory_v6_pages WHERE snapshot_id=?1),digest
                 FROM inventory_v6_receipts WHERE snapshot_id=?1",
                [snapshot],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            assert_eq!(
                phase,
                if index < 3 {
                    "abandoned"
                } else if index == 3 {
                    "active"
                } else {
                    "staging"
                }
            );
            assert_eq!(rows, if index < 3 { 0 } else { 1 });
            assert_eq!(pages, 1);
            assert_eq!(receipt, "digest");
        }
        call(&mut db, &fresh, "beginInventoryV6", Value::Null).map_err(|e| e.message)?;
        Ok(())
    }

    #[test]
    fn pages_are_ordered_idempotent_and_fenced_before_activation()
    -> Result<(), Box<dyn std::error::Error>> {
        let (mut db, mut b) = fixture()?;
        let generation = id();
        b["recordCount"] = json!(1);
        b["highestAdmittedOperationSeq"] = json!(1);
        let row = json!({"operationId":generation,"executionGenerationId":generation,"operationSeq":1,
            "scopeKey":"scope","leaseId":id(),"state":"retired","pid":null,"creationTicks":null,
            "jobName":format!("Local\\poracode-execd-{}-{}",b["rootId"].as_str().ok_or("root")?,generation),
            "remainingLeaseMs":null,"exitCode":null,"finalFromByte":null,"finalToByte":null,
            "outputDisposition":"acknowledged",
            "proof":{"executorConfirmed":true,"kernelEmpty":true,"resourcesJoined":true,"launchEffectsFenced":true}});
        call(&mut db, &b, "beginInventoryV6", Value::Null).map_err(|e| e.message)?;
        let page = json!({"page":{"ordinal":0,"afterSeq":0,"items":[row]}});
        let first =
            call(&mut db, &b, "stageInventoryPageV6", page.clone()).map_err(|e| e.message)?;
        assert_eq!(
            call(&mut db, &b, "stageInventoryPageV6", page.clone()).map_err(|e| e.message)?,
            first
        );
        let mut conflicting = page;
        conflicting["page"]["items"][0]["scopeKey"] = json!("changed");
        assert!(call(&mut db, &b, "stageInventoryPageV6", conflicting).is_err());
        assert!(
            call(
                &mut db,
                &b,
                "prepareInventoryV6",
                json!({"end":{"pageCount":0,"lastSeq":1}})
            )
            .is_err()
        );
        let receipt = call(
            &mut db,
            &b,
            "prepareInventoryV6",
            json!({"end":{"pageCount":1,"lastSeq":1}}),
        )
        .map_err(|e| e.message)?;
        assert!(
            call(
                &mut db,
                &b,
                "activateInventoryV6",
                json!({"receipt":receipt})
            )
            .is_err()
        );
        call(&mut db, &b, "fenceInventoryV6", json!({"receipt":receipt})).map_err(|e| e.message)?;
        call(
            &mut db,
            &b,
            "activateInventoryV6",
            json!({"receipt":receipt}),
        )
        .map_err(|e| e.message)?;
        call(
            &mut db,
            &b,
            "activateInventoryV6",
            json!({"receipt":receipt}),
        )
        .map_err(|e| e.message)?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM inventory_v6_evidence", [], |r| r
                .get::<_, i64>(0))?,
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM inventory_v6_rows", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn claim_changes_invalidate_prepared_receipt_and_missing_proof_is_rejected()
    -> Result<(), Box<dyn std::error::Error>> {
        let (mut db, mut b) = fixture()?;
        let generation = id();
        b["recordCount"] = json!(1);
        b["highestAdmittedOperationSeq"] = json!(1);
        let row = json!({"operationId":generation,"executionGenerationId":generation,"operationSeq":1,
            "scopeKey":"scope","leaseId":id(),"state":"retired","pid":null,"creationTicks":null,
            "jobName":format!("pgid:0:{generation}"),"remainingLeaseMs":null,"exitCode":null,
            "finalFromByte":null,"finalToByte":null,"outputDisposition":"unknown","proof":null});
        call(&mut db, &b, "beginInventoryV6", Value::Null).map_err(|e| e.message)?;
        assert!(
            call(
                &mut db,
                &b,
                "stageInventoryPageV6",
                json!({"page":{"ordinal":0,"afterSeq":0,"items":[row]}})
            )
            .is_err()
        );
        b["recordCount"] = json!(0);
        assert!(
            call(
                &mut db,
                &b,
                "prepareInventoryV6",
                json!({"end":{"pageCount":0,"lastSeq":0}})
            )
            .is_err()
        );
        b["recordCount"] = json!(1);
        b["snapshotId"] = json!(id());
        b["highestAdmittedOperationSeq"] = json!(0);
        b["recordCount"] = json!(0);
        call(&mut db, &b, "beginInventoryV6", Value::Null).map_err(|e| e.message)?;
        let receipt = call(
            &mut db,
            &b,
            "prepareInventoryV6",
            json!({"end":{"pageCount":0,"lastSeq":0}}),
        )
        .map_err(|e| e.message)?;
        db.execute(
            "UPDATE execution_sequence SET highest_assigned=1 WHERE id=1",
            [],
        )?;
        assert!(call(&mut db, &b, "fenceInventoryV6", json!({"receipt":receipt})).is_err());
        assert!(
            call(
                &mut db,
                &b,
                "activateInventoryV6",
                json!({"receipt":receipt})
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn migrated_launch_and_readoption_require_current_activated_receipt()
    -> Result<(), Box<dyn std::error::Error>> {
        let (mut db, b) = fixture()?;
        let executor = b["executorInstanceId"].as_str().ok_or("executor")?;
        let tx = db.transaction()?;
        require_open(&tx, &b, executor, Some(1)).map_err(|e| e.message)?;
        tx.commit()?;
        call(&mut db, &b, "beginInventoryV6", Value::Null).map_err(|e| e.message)?;
        let tx = db.transaction()?;
        assert!(require_open(&tx, &b, executor, Some(1)).is_err());
        let launch = json!({"authority":b,"operationId":id(),"scopeKey":"scope",
            "requestDigest":"a".repeat(64),"executorInstanceId":executor,"openedIncarnation":1});
        assert!(super::super::launch::admit(&tx, &launch).is_err());
        tx.commit()?;
        let receipt = call(
            &mut db,
            &b,
            "prepareInventoryV6",
            json!({"end":{"pageCount":0,"lastSeq":0}}),
        )
        .map_err(|e| e.message)?;
        call(&mut db, &b, "fenceInventoryV6", json!({"receipt":receipt})).map_err(|e| e.message)?;
        call(
            &mut db,
            &b,
            "activateInventoryV6",
            json!({"receipt":receipt}),
        )
        .map_err(|e| e.message)?;
        let tx = db.transaction()?;
        require_open(&tx, &b, executor, Some(1)).map_err(|e| e.message)?;
        assert!(require_open(&tx, &b, executor, Some(2)).is_err());
        assert!(require_open(&tx, &b, &id(), Some(1)).is_err());
        super::super::launch::admit(&tx, &launch).map_err(|e| e.message)?;
        tx.commit()?;
        Ok(())
    }

    #[test]
    fn publish_retires_claim_with_forward_rotated_readoption_lease()
    -> Result<(), Box<dyn std::error::Error>> {
        let (mut db, mut b) = fixture()?;
        let root = b["rootId"].as_str().ok_or("root")?.to_owned();
        let executor = b["executorInstanceId"]
            .as_str()
            .ok_or("executor")?
            .to_owned();
        let generation = id();
        let old_lease = id();
        let new_lease = id();
        let readopt_op = id();
        let job = format!("Local\\poracode-execd-{root}-{generation}");
        db.execute(
            "INSERT INTO execution_claims(execution_generation_id,root_id,scope_kind,scope_key,launch_digest,
             launch_schema_version,lease_id,executor_instance_id,os_pid,os_creation_time,job_name,root_epoch,
             state,desired_state,created_at,updated_at)
             VALUES(?1,?2,'controlled-windows-terminal','pi:worker',?3,1,?4,?5,42,'12345',?6,1,'reconciling','run',1,1)",
            params![generation, root, "a".repeat(64), old_lease, executor, job],
        )?;
        db.execute(
            "INSERT INTO execution_operations(operation_id,execution_generation_id,scope_kind,scope_key,kind,
             request_digest,lease_id,root_epoch,operation_seq,state,created_at,updated_at)
             VALUES(?1,?1,'controlled-windows-terminal','pi:worker','launch',?2,?3,1,1,'completed',1,1)",
            params![generation, "a".repeat(64), old_lease],
        )?;
        db.execute(
            "INSERT INTO execution_operations(operation_id,execution_generation_id,scope_kind,scope_key,kind,
             request_digest,lease_id,root_epoch,operation_seq,controller_incarnation,state,created_at,updated_at)
             VALUES(?1,?2,'controlled-windows-terminal','pi:worker','re-adopt',?3,?4,1,2,1,'ambiguous',1,1)",
            params![readopt_op, generation, "b".repeat(64), new_lease],
        )?;
        db.execute(
            "UPDATE execution_sequence SET highest_assigned=2 WHERE id=1",
            [],
        )?;
        b["recordCount"] = json!(1);
        b["highestAdmittedOperationSeq"] = json!(2);
        let row = json!({
            "operationId": generation,
            "executionGenerationId": generation,
            "operationSeq": 1,
            "scopeKey": "pi:worker",
            "leaseId": new_lease,
            "state": "retired",
            "pid": 42,
            "creationTicks": "12345",
            "jobName": job,
            "remainingLeaseMs": null,
            "exitCode": 0,
            "finalFromByte": null,
            "finalToByte": null,
            "outputDisposition": "acknowledged",
            "proof": {
                "executorConfirmed": true,
                "kernelEmpty": true,
                "resourcesJoined": true,
                "launchEffectsFenced": true
            }
        });
        call(&mut db, &b, "beginInventoryV6", Value::Null).map_err(|e| e.message)?;
        call(
            &mut db,
            &b,
            "stageInventoryPageV6",
            json!({"page":{"ordinal":0,"afterSeq":0,"items":[row]}}),
        )
        .map_err(|e| e.message)?;
        let receipt = call(
            &mut db,
            &b,
            "prepareInventoryV6",
            json!({"end":{"pageCount":1,"lastSeq":1}}),
        )
        .map_err(|e| e.message)?;
        call(&mut db, &b, "fenceInventoryV6", json!({"receipt":receipt})).map_err(|e| e.message)?;
        call(
            &mut db,
            &b,
            "activateInventoryV6",
            json!({"receipt":receipt}),
        )
        .map_err(|e| e.message)?;

        let (claim_state, claim_lease, readopt_state): (String, String, String) = db.query_row(
            "SELECT c.state,c.lease_id,o.state FROM execution_claims c
             JOIN execution_operations o ON o.operation_id=?2
             WHERE c.execution_generation_id=?1",
            params![generation, readopt_op],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(claim_state, "retired");
        assert_eq!(claim_lease, new_lease);
        assert_eq!(readopt_state, "completed");
        Ok(())
    }
}
