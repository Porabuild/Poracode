//! Native bootstrap and forward migration for the separate execution-custody journal.
//! The journal remains a separate SQLite file so its durability contract does
//! not depend on the larger application database's retention or backup policy.

use std::path::Path;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};

use super::{OpResult, failed, sql_failed};

mod adoption_complete;
mod adoption_prepare;
mod evidence;
mod instance;
mod inventory;
mod inventory_finish;
mod inventory_history;
mod inventory_input;
mod inventory_v6;
mod launch;
mod lifecycle;
mod managed_session;
mod outcome;
mod projection;
mod provision;
mod records;
mod retirement;
mod validation;
mod wsl;
mod wsl_adoption;
mod wsl_inventory;

pub use managed_session::ManagedCustodySession;

const VERSION: i64 = 7;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const LEGACY_UNVERIFIED_PREDISPATCH: &str = "legacy-unverified-predispatch-v2";
const RETIREMENT_OUTCOME: &str = "retirement-proof-v1";

/// Validate an offline execution-custody snapshot without migrating or
/// otherwise mutating it. This is shared with hostd's offline import helper;
/// keep the same schema, integrity, foreign-key and historical-record checks
/// used before the live journal can be admitted.
pub fn validate_offline_snapshot(conn: &Connection) -> Result<i64, String> {
    let version = schema_version(conn).map_err(|error| error.message)?;
    if !(0..=VERSION).contains(&version) {
        return Err(format!(
            "Unsupported execution custody schema version: {version}"
        ));
    }
    let integrity: String = conn
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if integrity != "ok" {
        return Err("Execution custody database integrity check failed".to_owned());
    }
    validate_schema(conn, version).map_err(|error| error.message)?;
    validation::records(conn, version).map_err(|error| error.message)?;
    Ok(version)
}

pub(crate) fn open(owner: &Connection, params: &Value) -> OpResult<Value> {
    let path_text = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Execution custody path is required"))?;
    let path = journal_path(Path::new(path_text), owner)?;
    let owner_generation = normalized_uuid(
        params
            .get("ownerGeneration")
            .and_then(Value::as_str)
            .ok_or_else(|| failed("Execution custody owner generation is required"))?,
    )?;
    let writer_generation = normalized_uuid(
        params
            .get("writerGeneration")
            .and_then(Value::as_str)
            .ok_or_else(|| failed("Execution custody writer generation is required"))?,
    )?;
    let mut conn = open_private(&path)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(sql_failed)?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(sql_failed)?;
    // Refuse unsupported/corrupt files before changing journal mode or schema.
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(sql_failed)?;
    if !(0..=VERSION).contains(&version) {
        return Err(failed(format!(
            "Unsupported execution custody schema version: {version}"
        )));
    }
    let integrity: String = conn
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(sql_failed)?;
    if integrity != "ok" {
        return Err(failed("Execution custody database integrity check failed"));
    }
    let original_schema = validate_schema(&conn, version)?;
    let journal: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(sql_failed)?;
    if !journal.eq_ignore_ascii_case("wal") {
        validation::records(&conn, version)?;
        let journal: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(sql_failed)?;
        if !journal.eq_ignore_ascii_case("wal") {
            return Err(failed("Execution custody requires WAL"));
        }
    }
    conn.pragma_update(None, "synchronous", "FULL")
        .map_err(sql_failed)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    // No other connection may change the schema between admission and BEGIN.
    if schema_cookie(&tx)? != original_schema || schema_version(&tx)? != version {
        return Err(failed("Execution custody schema changed during admission"));
    }
    validation::records(&tx, version)?;
    for migration in MIGRATIONS.iter().skip(version as usize) {
        migration(&tx).map_err(sql_failed)?;
    }
    if version != VERSION {
        validate_schema(&tx, VERSION)?;
    }
    let existing = tx
        .query_row(
            "SELECT root_id,root_epoch FROM execution_authority WHERE id=1",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let now = now_ms();
    let root_id = existing
        .as_ref()
        .map(|row| row.0.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let root_epoch = existing.as_ref().map_or(1, |row| row.1.saturating_add(1));
    if root_epoch <= 0 || root_epoch > 9_007_199_254_740_991 {
        return Err(failed("Execution custody epoch exhausted"));
    }
    let authority_instance_id = uuid::Uuid::new_v4().to_string();
    if existing.is_some() {
        tx.execute("UPDATE execution_authority SET root_epoch=?1,authority_instance_id=?2,owner_generation=?3,writer_generation=?4,updated_at=?5 WHERE id=1",
            params![root_epoch,authority_instance_id,owner_generation,writer_generation,now]).map_err(sql_failed)?;
    } else {
        tx.execute(
            "INSERT INTO execution_authority VALUES (1,?1,?2,?3,?4,?5,?6,?6)",
            params![
                root_id,
                root_epoch,
                authority_instance_id,
                owner_generation,
                writer_generation,
                now
            ],
        )
        .map_err(sql_failed)?;
    }
    tx.execute(
        "INSERT INTO execution_epochs VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            root_epoch,
            root_id,
            authority_instance_id,
            owner_generation,
            writer_generation,
            now
        ],
    )
    .map_err(sql_failed)?;
    tx.execute("UPDATE execution_claims SET state='retired',desired_state='retire',updated_at=?1 WHERE execution_generation_id IN
        (SELECT execution_generation_id FROM execution_operations WHERE kind='launch' AND state='prepared')", [now]).map_err(sql_failed)?;
    tx.execute("UPDATE execution_operations SET state='rejected',updated_at=?1 WHERE state='prepared' AND execution_generation_id IN
        (SELECT execution_generation_id FROM execution_claims WHERE state='retired')", [now]).map_err(sql_failed)?;
    tx.execute("UPDATE execution_operations SET state=CASE WHEN state='prepared' THEN 'rejected' ELSE 'ambiguous' END,updated_at=?1
        WHERE kind='re-adopt' AND state IN ('prepared','dispatching','acknowledged')", [now]).map_err(sql_failed)?;
    tx.execute("UPDATE execution_claims SET state='reconciling',updated_at=?1 WHERE state IN ('running','exit_observed')", [now]).map_err(sql_failed)?;
    quarantine_conflicting_inventory(&tx, now).map_err(sql_failed)?;
    if version == 3 {
        migrate_rejected_inventory_constraints(&tx, &root_id).map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(
        json!({"rootId":root_id,"rootEpoch":root_epoch,"authorityInstanceId":authority_instance_id,
        "ownerGeneration":owner_generation,"writerGeneration":writer_generation,"schemaVersion":VERSION}),
    )
}

const NOT_ADMITTED_OUTCOME: &str = "executor-not-admitted-v1";
const INVENTORY_NOT_ADMITTED_OUTCOME: &str = "executor-inventory-not-admitted-v1";
const NOT_ATTEMPTED_OUTCOME: &str = "supervisor-not-attempted-v1";
const EXECUTOR_RETIREMENT_OUTCOME: &str = "executor-retirement-proof-v1";
const INVENTORY_RETIREMENT_OUTCOME: &str = "executor-inventory-retired-v1";
const WSL_INVENTORY_RETIREMENT_OUTCOME: &str = "wslexec-inventory-retired-v1";

fn sha256_canonical(value: &Value) -> OpResult<String> {
    // This request has only ASCII keys and scalar string/integer values.
    // Explicit ordering keeps the digest stable with preserve_order enabled.
    let fields: std::collections::BTreeMap<_, _> = value
        .as_object()
        .ok_or_else(|| failed("Expected a request object"))?
        .iter()
        .collect();
    let canonical = serde_json::to_vec(&fields).map_err(|error| failed(error.to_string()))?;
    Ok(crate::migrations::transforms::sha256_hex(&canonical))
}

// Shared by single-scope admission and the batched startup/reset projection.
const UNPROVEN_RETIREMENT:&str="c.state='retired' AND NOT (
             (o.state='rejected' AND o.operation_seq IS NULL AND c.executor_instance_id IS NULL
               AND COALESCE(o.outcome,'')<>?1) OR
             (o.state='rejected' AND COALESCE(o.outcome,'') IN (?2,?3) AND c.executor_instance_id IS NOT NULL
               AND o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL
               AND EXISTS(SELECT 1 FROM execution_operations r WHERE r.execution_generation_id=c.execution_generation_id
                 AND r.kind='retire' AND r.state='completed')) OR
             (o.state='rejected' AND COALESCE(o.outcome,'')=?4 AND c.executor_instance_id IS NOT NULL
               AND o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL) OR
             (o.state='completed' AND COALESCE(o.outcome,'')=?5 AND c.executor_instance_id IS NOT NULL
               AND o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL) OR
             (o.state='completed' AND COALESCE(o.outcome,'')=?6 AND c.executor_kind='wslexec-v2') OR
             (o.state<>'rejected' AND EXISTS(SELECT 1 FROM execution_operations r
               WHERE r.execution_generation_id=c.execution_generation_id AND r.kind='retire'
                 AND r.state='completed' AND r.outcome=CASE WHEN c.executor_instance_id IS NULL THEN ?7 ELSE ?8 END)
               AND (c.executor_instance_id IS NULL OR (o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL)))
           )";
const RETIREMENT_MARKERS: [&str; 8] = [
    LEGACY_UNVERIFIED_PREDISPATCH,
    NOT_ADMITTED_OUTCOME,
    NOT_ATTEMPTED_OUTCOME,
    INVENTORY_NOT_ADMITTED_OUTCOME,
    INVENTORY_RETIREMENT_OUTCOME,
    WSL_INVENTORY_RETIREMENT_OUTCOME,
    RETIREMENT_OUTCOME,
    EXECUTOR_RETIREMENT_OUTCOME,
];

fn is_scope_quarantined(
    tx: &Transaction<'_>,
    scope_key: &str,
    excluded_rejected_generation: Option<&str>,
    include_global: bool,
) -> OpResult<bool> {
    let managed: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_temp_schema WHERE type='table' AND name='managed_unproven_retirements')",
            [],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    let retired = if managed {
        "EXISTS(SELECT 1 FROM temp.managed_unproven_retirements WHERE scope_key=?9)".to_owned()
    } else {
        format!(
            "EXISTS(SELECT 1 FROM execution_claims c JOIN execution_operations o
           ON o.execution_generation_id=c.execution_generation_id AND o.kind='launch'
           WHERE c.scope_key=?9 AND {UNPROVEN_RETIREMENT})"
        )
    };
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM executor_quarantined_scopes WHERE scope_key=?9)
         OR EXISTS(SELECT 1 FROM inventory_v6_quarantine WHERE scope_key=?9)
         OR EXISTS(SELECT 1 FROM executor_rejected_constraints WHERE scope_key=?9
           AND (?10 IS NULL OR execution_generation_id<>?10))
         OR EXISTS(SELECT 1 FROM executor_contradictions c WHERE (?11=1 AND c.global=1)
           OR EXISTS(SELECT 1 FROM executor_contradiction_scopes s
             WHERE s.contradiction_id=c.id AND s.scope_key=?9))
         OR {retired}"
    );
    tx.prepare_cached(&sql)
        .map_err(sql_failed)?
        .query_row(
            params![
                LEGACY_UNVERIFIED_PREDISPATCH,
                NOT_ADMITTED_OUTCOME,
                NOT_ATTEMPTED_OUTCOME,
                INVENTORY_NOT_ADMITTED_OUTCOME,
                INVENTORY_RETIREMENT_OUTCOME,
                WSL_INVENTORY_RETIREMENT_OUTCOME,
                RETIREMENT_OUTCOME,
                EXECUTOR_RETIREMENT_OUTCOME,
                scope_key,
                excluded_rejected_generation,
                include_global
            ],
            |row| row.get(0),
        )
        .map_err(sql_failed)
}

fn recovery_blocked_scopes(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let scopes = params["recoveryScopes"]
        .as_array()
        .filter(|ids| ids.iter().all(Value::is_string))
        .ok_or_else(|| failed("Invalid recovery scopes"))?;
    let local = serde_json::to_string(scopes).map_err(|_| failed("Invalid recovery scopes"))?;
    let sql = format!(
        "SELECT scope_key FROM execution_claims WHERE state IN ('reconciling','unresolved')
         OR (state<>'retired' AND scope_key IN (SELECT value FROM json_each(?9)))
         UNION SELECT scope_key FROM executor_quarantined_scopes
         UNION SELECT scope_key FROM inventory_v6_quarantine
         UNION SELECT scope_key FROM executor_rejected_constraints
         UNION SELECT scope_key FROM executor_contradiction_scopes
         UNION SELECT c.scope_key FROM execution_claims c JOIN execution_operations o
           ON o.execution_generation_id=c.execution_generation_id AND o.kind='launch'
           WHERE {UNPROVEN_RETIREMENT} ORDER BY 1"
    );
    let result = tx
        .prepare(&sql)
        .map_err(sql_failed)?
        .query_map(
            rusqlite::params_from_iter(RETIREMENT_MARKERS.into_iter().chain([local.as_str()])),
            |row| row.get::<_, String>(0),
        )
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    Ok(json!(result))
}

fn journal_connection(owner: &Connection, params: &Value, writable: bool) -> OpResult<Connection> {
    let path_text = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Execution custody path is required"))?;
    let path = journal_path(Path::new(path_text), owner)?;
    use rusqlite::OpenFlags;
    if !std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file()) {
        return Err(failed("Execution custody requires a regular database file"));
    }
    let access = if writable {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let conn = Connection::open_with_flags(
        path,
        access | OpenFlags::SQLITE_OPEN_NOFOLLOW | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(sql_failed)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(sql_failed)?;
    if writable {
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(sql_failed)?;
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(sql_failed)?;
        let mode: String = conn
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .map_err(sql_failed)?;
        if mode != "wal" {
            return Err(failed("Execution custody requires WAL"));
        }
    }
    Ok(conn)
}

// Check and use the authority inside the same transaction. A takeover
// between RPC submission and transaction acquisition fences this request.
fn check_authority<'a>(tx: &Transaction<'_>, params: &'a Value) -> OpResult<&'a str> {
    let authority = params
        .get("authority")
        .ok_or_else(|| failed("Execution custody authority is required"))?;
    let root_id = authority
        .get("rootId")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Execution custody authority is invalid"))?;
    let root_epoch = authority
        .get("rootEpoch")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("Execution custody authority is invalid"))?;
    let authority_instance_id = authority
        .get("authorityInstanceId")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Execution custody authority is invalid"))?;
    let owner_generation = authority
        .get("ownerGeneration")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Execution custody authority is invalid"))?;
    let writer_generation = authority
        .get("writerGeneration")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Execution custody authority is invalid"))?;
    let current: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM execution_authority
        WHERE id=1 AND root_id=?1 AND root_epoch=?2 AND authority_instance_id=?3
        AND owner_generation=?4 AND writer_generation=?5)",
            params![
                root_id,
                root_epoch,
                authority_instance_id,
                owner_generation,
                writer_generation
            ],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if !current {
        return Err(failed("Execution custody authority has been superseded"));
    }
    Ok(root_id)
}

fn control_keys(tx: &Transaction<'_>) -> OpResult<Vec<String>> {
    tx
        .prepare("SELECT control_key FROM executor_instances WHERE control_key IS NOT NULL UNION SELECT control_key FROM executor_provisions")
        .map_err(sql_failed)?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)
}
fn record_contradiction(
    tx: &Transaction<'_>,
    executor_id: &str,
    reason: &str,
    evidence: &Value,
    scopes: &[(String, String)],
) -> OpResult<i64> {
    let mut serialized =
        serde_json::to_string(evidence).map_err(|_| failed("Invalid executor outcome evidence"))?;
    let keys = control_keys(tx)?;
    for key in keys {
        serialized = serialized.replace(&key, "[redacted]");
    }
    let now = now_ms();
    tx.execute(
        "INSERT INTO executor_contradictions(executor_instance_id,root_epoch,global,reason,evidence,created_at)
         VALUES(?1,(SELECT root_epoch FROM execution_authority WHERE id=1),?2,?3,?4,?5)",
        params![executor_id, scopes.is_empty(), reason, serialized, now],
    )
    .map_err(sql_failed)?;
    let id = tx.last_insert_rowid();
    for (scope, generation) in scopes {
        tx.execute(
        "INSERT INTO executor_contradiction_scopes(contradiction_id,scope_key,execution_generation_id)
         VALUES(?1,?2,?3)",
        params![id, scope, generation],
    )
    .map_err(sql_failed)?;
    }
    Ok(id)
}

/// Commit a custody mutation and its public projection atomically.
pub(crate) fn commit(owner: &Connection, params: &Value) -> OpResult<Value> {
    let mut conn = journal_connection(owner, params, true)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql_failed)?;
    check_authority(&tx, params)?;
    let receipt = write_transaction(&tx, params)?;
    let projection = if matches!(
        params["action"].as_str(),
        Some(
            "beginInventoryV6"
                | "stageInventoryPageV6"
                | "prepareInventoryV6"
                | "fenceInventoryV6"
                | "abandonInventoryV6"
        )
    ) {
        Value::Null
    } else {
        projection::read(&tx)?
    };
    tx.commit().map_err(sql_failed)?;
    Ok(json!({"receipt":receipt,"projection":projection}))
}

fn write_transaction(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    match params["action"].as_str() {
        Some("classifyWsl" | "fenceWslDistro" | "fenceWslClaim") => wsl::update(tx, params),
        Some(
            "recordExecutorInstance"
            | "confirmExecutorEpochOpened"
            | "recordExecutorBarrierIdentityContradiction",
        ) => instance::apply(tx, params),
        Some("reconcileInventory") => inventory::apply(tx, params),
        Some(
            "beginInventoryV6"
            | "stageInventoryPageV6"
            | "prepareInventoryV6"
            | "fenceInventoryV6"
            | "activateInventoryV6"
            | "abandonInventoryV6",
        ) => inventory_v6::apply(tx, params),
        Some("prepareReAdoption" | "markReAdoptionDispatching") => {
            adoption_prepare::apply(tx, params)
        }
        Some("completeReAdoption" | "markReAdoptionAmbiguous" | "resolveAmbiguousReAdoption") => {
            adoption_complete::apply(tx, params)
        }
        Some("admitLaunch") => launch::admit(tx, params),
        Some("dispatchRetirement" | "completeRetirement" | "markRetirementAmbiguous") => {
            retirement::apply(tx, params)
        }
        Some(
            "recordExecutorNotAdmitted"
            | "recordSupervisorNotAttempted"
            | "completeExecutorRetirement"
            | "recordExecutorOutcomeContradiction",
        ) => outcome::apply(tx, params),
        Some(
            "completeLaunch"
            | "markLaunchAmbiguous"
            | "observeScopeExit"
            | "markOwnerLost"
            | "recordExecutionIdentity",
        ) => lifecycle::apply(tx, params),

        Some("wslInventory") => wsl_inventory::apply(tx, params),
        Some(
            "prepareWslReAdoption"
            | "markWslReAdoptionDispatching"
            | "completeWslReAdoption"
            | "markWslReAdoptionAmbiguous"
            | "rejectWslReAdoption",
        ) => wsl_adoption::apply(tx, params),
        _ => provision::apply(tx, &params["authority"], params),
    }
}

pub(crate) fn read(owner: &Connection, params: &Value) -> OpResult<Value> {
    let conn = journal_connection(owner, params, false)?;
    read_from(&conn, params)
}

fn read_from(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let result = read_transaction(&tx, params)?;
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

fn read_transaction(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let root_id = check_authority(tx, params)?;
    let result = match params.get("query").and_then(Value::as_str) {
        Some("projection") => projection::read(tx),
        Some("executorWitness") => evidence::executor_witness(tx),
        Some("launchEvidence") => evidence::launch_evidence(tx, params),
        Some("claim" | "scopeClaim" | "operation") => records::read(tx, params),
        Some("recoveryBlockedScopes") => recovery_blocked_scopes(tx, params),
        Some("wslRecovery") => wsl::snapshot(tx, root_id),
        Some("recoveryExecutorBinding") => {
            let binding: Option<Value> = tx
                .query_row(
                    "SELECT executor_instance_id,root_id,pipe_endpoint,control_key,
                     highest_minted_controller_incarnation,executor_store_id,pid,boot_id,process_creation_time
                     FROM executor_instances WHERE root_id=?1 AND pipe_endpoint IS NOT NULL
                     AND control_key IS NOT NULL AND process_creation_time IS NOT NULL
                     ORDER BY created_at DESC,rowid DESC LIMIT 1",
                    [root_id],
                    |row| Ok(json!({
                        "executorInstanceId": row.get::<_, String>(0)?,
                        "rootId": row.get::<_, String>(1)?,
                        "pipeEndpoint": row.get::<_, String>(2)?,
                        "controlKey": row.get::<_, String>(3)?,
                        "highestMintedControllerIncarnation": row.get::<_, i64>(4)?,
                        "executorStoreId": row.get::<_, Option<String>>(5)?,
                        "pid": row.get::<_, Option<i64>>(6)?,
                        "bootId": row.get::<_, Option<String>>(7)?,
                        "creationTicks": row.get::<_, Option<String>>(8)?
                    })),
                )
                .optional()
                .map_err(sql_failed)?;
            Ok(binding.unwrap_or(Value::Null))
        }
        Some("recoveryClaim") => evidence::recovery_claim(tx, params),
        _ => Err(failed("Unknown execution custody read")),
    }?;
    Ok(result)
}

/// SQLite returns the resolved database path, while the caller can legitimately
/// use a symlinked ancestor (notably /var on macOS). Always open the sibling
/// of the active writer database, never a caller-selected directory.
fn journal_path(requested: &Path, owner: &Connection) -> OpResult<std::path::PathBuf> {
    let invalid = || failed("Invalid execution custody database path");
    let root = Path::new(owner.path().ok_or_else(invalid)?)
        .parent()
        .ok_or_else(invalid)?
        .canonicalize()
        .map_err(|_| invalid())?;
    let name = "execution-custody.sqlite";
    if !requested.is_absolute()
        || requested.file_name() != Some(name.as_ref())
        || requested
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .as_ref()
            != Some(&root)
    {
        return Err(invalid());
    }
    Ok(root.join(name))
}

fn open_private(path: &Path) -> OpResult<Connection> {
    use rusqlite::OpenFlags;
    use std::fs;
    let mut create = fs::OpenOptions::new();
    create.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        create.mode(0o600);
    }
    match create.open(path) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file()) {
                return Err(failed("Execution custody requires a regular database file"));
            }
        }
        Err(e) => {
            return Err(failed(format!(
                "Cannot create execution custody database: {e}"
            )));
        }
    }
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(sql_failed)
}

fn normalized_uuid(value: &str) -> OpResult<String> {
    if value.len() != 36 {
        return Err(failed("Expected a UUID"));
    }
    uuid::Uuid::parse_str(value)
        .map(|id| id.to_string())
        .map_err(|_| failed("Expected a UUID"))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis().min(i64::MAX as u128) as i64)
}

#[derive(Clone)]
struct ClaimEvidence {
    generation: String,
    root_id: String,
    scope: String,
    lease: Option<String>,
    pid: Option<i64>,
    ticks: Option<String>,
    job: Option<String>,
}

struct ClaimIndex {
    claims: Vec<ClaimEvidence>,
    launches: std::collections::HashMap<String, (String, Option<i64>)>,
}

fn claim_index(tx: &Transaction<'_>) -> rusqlite::Result<ClaimIndex> {
    let mut claims = Vec::new();
    {
        let mut stmt=tx.prepare("SELECT execution_generation_id,root_id,scope_key,lease_id,os_pid,os_creation_time,job_name FROM execution_claims")?;
        let rows = stmt.query_map([], |row| {
            Ok(ClaimEvidence {
                generation: row.get(0)?,
                root_id: row.get(1)?,
                scope: row.get(2)?,
                lease: row.get(3)?,
                pid: row.get(4)?,
                ticks: row.get(5)?,
                job: row.get(6)?,
            })
        })?;
        for row in rows {
            claims.push(row?);
        }
    }
    let mut launches = std::collections::HashMap::<String, (String, Option<i64>)>::new();
    {
        let mut stmt=tx.prepare("SELECT execution_generation_id,operation_id,operation_seq FROM execution_operations WHERE kind='launch'")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })?;
        for row in rows {
            let (generation, id, seq) = row?;
            launches.insert(generation, (id, seq));
        }
    }
    Ok(ClaimIndex { claims, launches })
}

fn quarantine_conflicting_inventory(tx: &Transaction<'_>, now: i64) -> rusqlite::Result<()> {
    let snapshot: Option<(i64, String)> = tx
        .query_row(
            "SELECT id,evidence FROM executor_inventory ORDER BY id DESC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((inventory_id, evidence)) = snapshot else {
        return Ok(());
    };
    let evidence: Value = serde_json::from_str(&evidence).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(err))
    })?;
    let items = evidence
        .get("items")
        .and_then(Value::as_array)
        .ok_or(rusqlite::Error::InvalidQuery)?;
    if items.is_empty() {
        return Ok(());
    }
    let ClaimIndex { claims, launches } = claim_index(tx)?;
    let mut histories = std::collections::HashMap::<String, Vec<String>>::new();
    {
        let mut stmt = tx.prepare(
            "SELECT execution_generation_id,lease_id FROM execution_operations
             WHERE lease_id IS NOT NULL AND (kind='launch' OR
               (kind='re-adopt' AND operation_seq BETWEEN 1 AND 9007199254740991
                AND state IN ('dispatching','acknowledged','ambiguous','completed')))
             ORDER BY operation_seq",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (generation, lease) = row?;
            histories.entry(generation).or_default().push(lease);
        }
    }
    let mut insert=tx.prepare_cached("INSERT OR IGNORE INTO executor_quarantined_scopes(scope_key,execution_generation_id,inventory_id,created_at) VALUES (?1,?2,?3,?4)")?;
    for item in items {
        let item_generation = item["executionGenerationId"].as_str().unwrap_or("");
        let item_operation = item["operationId"].as_str().unwrap_or("");
        let item_sequence = item["operationSeq"].as_i64();
        let item_scope = item["scopeKey"].as_str().unwrap_or("");
        let item_lease = item["leaseId"].as_str();
        let item_pid = item["pid"].as_i64();
        let item_ticks = item["creationTicks"].as_str();
        let item_job = item["jobName"].as_str();
        for claim in &claims {
            let Some((launch_id, launch_sequence)) = launches.get(&claim.generation) else {
                continue;
            };
            let same_process = claim.pid.is_some()
                && item_pid == claim.pid
                && (claim.ticks.is_none()
                    || item_ticks.is_none()
                    || claim.ticks.as_deref() == item_ticks);
            if item_generation != claim.generation
                && item_operation != launch_id
                && (launch_sequence.is_none() || item_sequence != *launch_sequence)
                && (claim.lease.is_none() || item_lease != claim.lease.as_deref())
                && (claim.job.is_none() || item_job != claim.job.as_deref())
                && !same_process
            {
                continue;
            }
            let advanced = |from: Option<&str>, to: Option<&str>| -> bool {
                if from == to {
                    return true;
                }
                let Some((from, to)) = from.zip(to) else {
                    return false;
                };
                let Some(history) = histories.get(&claim.generation) else {
                    return false;
                };
                match (
                    history.iter().position(|v| v == from),
                    history.iter().position(|v| v == to),
                ) {
                    (Some(a), Some(b)) => b > a,
                    _ => false,
                }
            };
            let ticks_compatible = claim.ticks.is_none()
                || item_ticks.is_none()
                || claim.ticks.as_deref() == item_ticks;
            let pid_compatible = claim.pid.is_none() || item_pid.is_none() || claim.pid == item_pid;
            let job_compatible =
                claim.job.is_none() || item_job.is_none() || claim.job.as_deref() == item_job;
            let expected_job = item_job.is_none_or(|job| {
                expected_job_name(&claim.root_id, &claim.generation, job, item_pid)
            });
            let matches = item_generation == claim.generation
                && item_operation == launch_id
                && item_sequence == *launch_sequence
                && item_scope == claim.scope
                && claim.lease.is_some()
                && (advanced(item_lease, claim.lease.as_deref())
                    || advanced(claim.lease.as_deref(), item_lease))
                && pid_compatible
                && ticks_compatible
                && job_compatible
                && expected_job;
            if !matches {
                insert.execute(params![item_scope, item_generation, inventory_id, now])?;
                insert.execute(params![claim.scope, item_generation, inventory_id, now])?;
            }
        }
    }
    Ok(())
}

fn expected_job_name(root_id: &str, generation: &str, job: &str, pid: Option<i64>) -> bool {
    if job == format!("Local\\poracode-execd-{root_id}-{generation}") {
        return true;
    }
    let Some(value) = job.strip_prefix("pgid:") else {
        return false;
    };
    let value = if let Some((group, suffix)) = value.split_once(':') {
        if suffix != generation.to_lowercase() {
            return false;
        }
        if group == "0" {
            return pid.is_none();
        }
        group
    } else {
        value
    };
    !value.is_empty()
        && !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
        && pid.is_none_or(|pid| value == pid.to_string())
}

fn migrate_rejected_inventory_constraints(
    tx: &Transaction<'_>,
    root_id: &str,
) -> rusqlite::Result<()> {
    let mut contradictions = Vec::<(i64, Value)>::new();
    {
        let mut stmt = tx.prepare(
            "SELECT id,evidence FROM executor_contradictions WHERE global=0 ORDER BY id",
        )?;
        for row in stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })? {
            let (id, text) = row?;
            let value = serde_json::from_str(&text).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    1,
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })?;
            contradictions.push((id, value));
        }
    }
    if contradictions.is_empty() {
        return Ok(());
    }
    let mut snapshots = Vec::<Value>::new();
    {
        let mut stmt = tx.prepare("SELECT evidence FROM executor_inventory ORDER BY id")?;
        for row in stmt.query_map([], |row| row.get::<_, String>(0))? {
            let text = row?;
            snapshots.push(serde_json::from_str(&text).map_err(|err| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(err),
                )
            })?);
        }
    }
    let ClaimIndex { claims, launches } = claim_index(tx)?;
    let mut delete_scope=tx.prepare_cached("DELETE FROM executor_contradiction_scopes WHERE contradiction_id=?1 AND scope_key=?2 AND execution_generation_id=?3")?;
    let mut insert=tx.prepare_cached("INSERT OR IGNORE INTO executor_rejected_constraints(contradiction_id,scope_key,execution_generation_id) VALUES (?1,?2,?3)")?;
    for (contradiction_id, evidence) in &contradictions {
        if evidence["rootId"].as_str() != Some(root_id) {
            continue;
        }
        let Some(items) = evidence["items"].as_array() else {
            continue;
        };
        let other_evidence: Vec<&Value> = snapshots
            .iter()
            .chain(
                contradictions
                    .iter()
                    .filter(|(id, _)| id != contradiction_id)
                    .map(|(_, value)| value),
            )
            .filter(|other| {
                other["rootEpoch"].as_i64().is_none_or(|other_epoch| {
                    evidence["rootEpoch"]
                        .as_i64()
                        .is_none_or(|epoch| other_epoch <= epoch)
                })
            })
            .collect();
        for item in items {
            let generation = item["executionGenerationId"].as_str().unwrap_or("");
            let operation = item["operationId"].as_str().unwrap_or("");
            let sequence = item["operationSeq"].as_i64();
            let lease = item["leaseId"].as_str();
            let scope = item["scopeKey"].as_str().unwrap_or("");
            let job = item["jobName"].as_str();
            let related = claims.iter().any(|claim| {
                claim.generation == generation
                    || launches.get(&claim.generation).is_some_and(|(op, seq)| {
                        op == operation || (seq.is_some() && *seq == sequence)
                    })
                    || (lease.is_some() && claim.lease.as_deref() == lease)
                    || (job.is_some() && claim.job.as_deref() == job)
            });
            // Reusing even one identity field makes a row ambiguous.
            let duplicate = items.iter().any(|other| {
                !std::ptr::eq(other, item)
                    && ([
                        "executionGenerationId",
                        "operationId",
                        "operationSeq",
                        "leaseId",
                    ]
                    .iter()
                    .any(|key| item[*key] == other[*key])
                        || (job.is_some() && item["jobName"] == other["jobName"]))
            });
            let check_prior_conflict = evidence["reasons"].as_array().is_none_or(|reasons| {
                reasons.iter().any(|v| {
                    v.as_str() == Some("Executor inventory contradicts previously witnessed rows")
                })
            });
            let prior_conflict = check_prior_conflict
                && other_evidence.iter().any(|other| {
                    if other["rootId"].as_str() != Some(root_id)
                        || other["executorStoreId"] != evidence["executorStoreId"]
                    {
                        return false;
                    }
                    other["items"].as_array().is_some_and(|older| {
                        older.iter().any(|old| inventory_rows_conflict(old, item))
                    })
                });
            if item["state"].as_str() != Some("not-admitted")
                && !related
                && !duplicate
                && !prior_conflict
            {
                delete_scope.execute(params![contradiction_id, scope, generation])?;
            }
            if item["state"].as_str() != Some("not-admitted")
                && !has_prior_executor_retirement(tx, item)?
            {
                insert.execute(params![contradiction_id, scope, generation])?;
                let pid = item["pid"].as_i64();
                let ticks = item["creationTicks"].as_str();
                for claim in &claims {
                    if pid.is_some()
                        && claim.pid == pid
                        && (claim.ticks.is_none()
                            || ticks.is_none()
                            || claim.ticks.as_deref() == ticks)
                    {
                        insert.execute(params![contradiction_id, claim.scope, generation])?;
                    }
                }
            }
            for accepted in &snapshots {
                if accepted["rootId"].as_str() != Some(root_id)
                    || accepted["executorStoreId"] != evidence["executorStoreId"]
                    || !accepted["provenRetiredOrphanOperationSeqs"]
                        .as_array()
                        .is_some_and(|seqs| seqs.iter().any(|v| v.as_i64() == sequence))
                {
                    continue;
                }
                if accepted["items"].as_array().is_some_and(|rows| {
                    rows.iter().any(|candidate| {
                        candidate["executionGenerationId"] == item["executionGenerationId"]
                            && candidate["operationId"] == item["operationId"]
                            && candidate["operationSeq"] == item["operationSeq"]
                            && candidate["scopeKey"] == item["scopeKey"]
                            && candidate["leaseId"] == item["leaseId"]
                            && (item["pid"].is_null() || candidate["pid"] == item["pid"])
                            && (item["creationTicks"].is_null()
                                || candidate["creationTicks"] == item["creationTicks"])
                            && (item["jobName"].is_null()
                                || candidate["jobName"] == item["jobName"])
                            && candidate["state"].as_str() == Some("retired")
                            && has_retirement_proof(&candidate["proof"])
                    })
                }) {
                    tx.execute("DELETE FROM executor_rejected_constraints WHERE contradiction_id=?1 AND execution_generation_id=?2",params![contradiction_id,generation])?;
                }
            }
        }
    }
    Ok(())
}

fn inventory_rows_conflict(old: &Value, item: &Value) -> bool {
    let related = old["executionGenerationId"] == item["executionGenerationId"]
        || old["operationId"] == item["operationId"]
        || old["operationSeq"] == item["operationSeq"]
        || old["leaseId"] == item["leaseId"];
    related && (old["leaseId"] != item["leaseId"] || inventory_identity_changed(old, item))
}

fn inventory_identity_changed(old: &Value, item: &Value) -> bool {
    old["executionGenerationId"] != item["executionGenerationId"]
        || old["operationId"] != item["operationId"]
        || old["operationSeq"] != item["operationSeq"]
        || old["scopeKey"] != item["scopeKey"]
        || old["pid"]
            .as_i64()
            .is_some_and(|pid| item["pid"].as_i64() != Some(pid))
        || old["creationTicks"]
            .as_str()
            .is_some_and(|ticks| item["creationTicks"].as_str() != Some(ticks))
        || old["jobName"]
            .as_str()
            .is_some_and(|name| item["jobName"].as_str() != Some(name))
        || (old["state"].as_str() == Some("not-admitted"))
            != (item["state"].as_str() == Some("not-admitted"))
        || (old["state"].as_str() == Some("retired")
            && (item["state"].as_str() != Some("retired")
                || (old["pid"].is_null() && !item["pid"].is_null())
                || (old["creationTicks"].is_null() && !item["creationTicks"].is_null())
                || (has_retirement_proof(&old["proof"]) && !has_retirement_proof(&item["proof"]))))
}

fn has_retirement_proof(proof: &Value) -> bool {
    proof["executorConfirmed"].as_bool() == Some(true)
        && proof["kernelEmpty"].as_bool() == Some(true)
        && proof["resourcesJoined"].as_bool() == Some(true)
        && proof["launchEffectsFenced"].as_bool() == Some(true)
}

fn has_prior_executor_retirement(tx: &Transaction<'_>, item: &Value) -> rusqlite::Result<bool> {
    if item["state"].as_str() != Some("retired") || !has_retirement_proof(&item["proof"]) {
        return Ok(false);
    }
    let count:i64=tx.query_row("SELECT COUNT(*) FROM execution_claims c JOIN execution_operations o
        ON o.execution_generation_id=c.execution_generation_id AND o.kind='launch'
        WHERE c.execution_generation_id=?1 AND c.state='retired' AND c.desired_state='retire' AND c.executor_instance_id IS NOT NULL
          AND c.root_epoch IS NOT NULL AND c.scope_key=?2 AND c.lease_id=?3 AND c.os_pid IS ?4 AND c.os_creation_time IS ?5 AND c.job_name IS ?6
          AND o.operation_id=?7 AND o.operation_seq=?8 AND ((o.state='completed' AND o.outcome=?9) OR
            (o.state<>'rejected' AND EXISTS (SELECT 1 FROM execution_operations r WHERE r.execution_generation_id=c.execution_generation_id
              AND r.kind='retire' AND r.state='completed' AND r.outcome=?10)))",params![item["executionGenerationId"].as_str(),item["scopeKey"].as_str(),item["leaseId"].as_str(),item["pid"].as_i64(),item["creationTicks"].as_str(),item["jobName"].as_str(),item["operationId"].as_str(),item["operationSeq"].as_i64(),"executor-inventory-retired-v1","executor-retirement-proof-v1"],|row|row.get(0))?;
    Ok(count > 0)
}

type Migration = fn(&Connection) -> rusqlite::Result<()>;
const MIGRATIONS: [Migration; VERSION as usize] = [
    create_v1, migrate_v1, migrate_v2, migrate_v3, migrate_v4, migrate_v5, migrate_v6,
];

fn schema_cookie(db: &Connection) -> OpResult<i64> {
    db.pragma_query_value(None, "schema_version", |row| row.get(0))
        .map_err(sql_failed)
}

fn schema_version(db: &Connection) -> OpResult<i64> {
    db.pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(sql_failed)
}

fn schema_objects(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name",
    )?;
    stmt.query_map([], |row| {
        let sql: String = row.get(0)?;
        // SQLite reformats spacing around ADD COLUMN differently across versions.
        let mut out = String::new();
        let mut quoted = false;
        let mut space = false;
        for c in sql.trim().trim_end_matches(';').chars() {
            if !quoted && c.is_whitespace() {
                space = true;
                continue;
            }
            if space && !matches!(c, '(' | ')' | ',') && !out.ends_with(['(', ')', ',']) {
                out.push(' ');
            }
            space = false;
            if c == '\'' {
                quoted = !quoted;
            }
            out.push(c);
        }
        Ok(out)
    })?
    .collect()
}

/// Derive the exact allowed tables, indexes, triggers and constraints from
/// the same migrations that create them, including all older revisions.
fn validate_schema(db: &Connection, version: i64) -> OpResult<i64> {
    let cookie = schema_cookie(db)?;
    if schema_version(db)? != version {
        return Err(failed("Unexpected execution custody schema version"));
    }
    let expected = Connection::open_in_memory().map_err(sql_failed)?;
    for migration in &MIGRATIONS[..version as usize] {
        migration(&expected).map_err(sql_failed)?;
    }
    if schema_objects(&expected).map_err(sql_failed)? != schema_objects(db).map_err(sql_failed)? {
        return Err(failed(if version == 0 {
            "Unknown unversioned execution custody schema"
        } else {
            "Invalid execution custody schema"
        }));
    }
    if db
        .prepare("PRAGMA foreign_key_check")
        .map_err(sql_failed)?
        .exists([])
        .map_err(sql_failed)?
    {
        return Err(failed("Execution custody foreign key check failed"));
    }
    Ok(cookie)
}

fn create_v1(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE execution_authority (
          id INTEGER PRIMARY KEY CHECK (id = 1), root_id TEXT NOT NULL UNIQUE,
          root_epoch INTEGER NOT NULL CHECK (root_epoch > 0), authority_instance_id TEXT NOT NULL,
          owner_generation TEXT NOT NULL, writer_generation TEXT NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
        CREATE TABLE execution_epochs (
          root_epoch INTEGER PRIMARY KEY CHECK (root_epoch > 0),
          root_id TEXT NOT NULL REFERENCES execution_authority(root_id), authority_instance_id TEXT NOT NULL,
          owner_generation TEXT NOT NULL, writer_generation TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
        CREATE TRIGGER execution_epochs_no_update BEFORE UPDATE ON execution_epochs
          BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END;
        CREATE TRIGGER execution_epochs_no_delete BEFORE DELETE ON execution_epochs
          BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END;
        CREATE TABLE execution_claims (
          execution_generation_id TEXT PRIMARY KEY NOT NULL,
          root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
          scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'),
          scope_key TEXT NOT NULL, launch_digest TEXT NOT NULL CHECK (length(launch_digest) = 64),
          launch_schema_version INTEGER NOT NULL CHECK (launch_schema_version = 1), lease_id TEXT,
          executor_instance_id TEXT, os_pid INTEGER, os_creation_time TEXT,
          state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'running', 'exit_observed', 'retiring', 'retired', 'reconciling', 'unresolved')),
          desired_state TEXT NOT NULL CHECK (desired_state IN ('run', 'retire')),
          stream_generation_id TEXT, output_byte_high_water INTEGER NOT NULL DEFAULT 0 CHECK (output_byte_high_water >= 0),
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
        CREATE UNIQUE INDEX execution_claims_live_scope ON execution_claims(scope_kind, scope_key) WHERE state <> 'retired';
        CREATE TABLE execution_operations (
          operation_id TEXT PRIMARY KEY NOT NULL,
          execution_generation_id TEXT NOT NULL REFERENCES execution_claims(execution_generation_id),
          scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'), scope_key TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('launch', 'cancel', 'retire', 're-adopt')),
          request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
          state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'acknowledged', 'ambiguous', 'completed', 'failed', 'rejected')),
          outcome TEXT CHECK (outcome IS NULL OR length(outcome) <= 256), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
        CREATE UNIQUE INDEX execution_operations_launch ON execution_operations(execution_generation_id) WHERE kind = 'launch';
        PRAGMA user_version = 1;",
    )
}

fn migrate_v1(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE execution_operations SET outcome = ?1 WHERE kind = 'retire' AND state = 'completed' AND outcome IS NULL
         AND execution_generation_id IN (SELECT execution_generation_id FROM execution_claims
           WHERE state = 'retired' AND desired_state = 'retire' AND executor_instance_id IS NULL)",
        [RETIREMENT_OUTCOME],
    )?;
    conn.execute_batch(
        "ALTER TABLE execution_claims ADD COLUMN root_epoch INTEGER REFERENCES execution_epochs(root_epoch);
         ALTER TABLE execution_claims ADD COLUMN job_name TEXT;
         ALTER TABLE execution_operations ADD COLUMN root_epoch INTEGER REFERENCES execution_epochs(root_epoch);
         ALTER TABLE execution_operations ADD COLUMN operation_seq INTEGER CHECK (operation_seq > 0);
         CREATE TABLE execution_sequence (id INTEGER PRIMARY KEY CHECK (id = 1), highest_assigned INTEGER NOT NULL CHECK (highest_assigned >= 0)) STRICT;
         CREATE UNIQUE INDEX execution_operations_sequence ON execution_operations(operation_seq) WHERE operation_seq IS NOT NULL;
         CREATE TABLE executor_instances (
           executor_instance_id TEXT PRIMARY KEY NOT NULL, root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
           authority_instance_id TEXT NOT NULL, root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch),
           highest_accepted_epoch INTEGER NOT NULL CHECK (highest_accepted_epoch >= 0), executor_store_id TEXT NOT NULL,
           highest_admitted_operation_seq INTEGER NOT NULL CHECK (highest_admitted_operation_seq >= 0),
           pid INTEGER NOT NULL CHECK (pid > 0), boot_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
         CREATE TABLE executor_instance_events (
           id INTEGER PRIMARY KEY, executor_instance_id TEXT NOT NULL REFERENCES executor_instances(executor_instance_id),
           root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch), authority_instance_id TEXT NOT NULL,
           highest_accepted_epoch INTEGER NOT NULL CHECK (highest_accepted_epoch >= 0), executor_store_id TEXT NOT NULL,
           highest_admitted_operation_seq INTEGER NOT NULL CHECK (highest_admitted_operation_seq >= 0), created_at INTEGER NOT NULL) STRICT;
         CREATE TABLE executor_inventory (
           id INTEGER PRIMARY KEY, executor_instance_id TEXT NOT NULL REFERENCES executor_instances(executor_instance_id),
           root_id TEXT NOT NULL REFERENCES execution_authority(root_id), root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch),
           authority_instance_id TEXT NOT NULL, highest_accepted_epoch INTEGER NOT NULL CHECK (highest_accepted_epoch >= 0),
           executor_store_id TEXT NOT NULL, highest_admitted_operation_seq INTEGER NOT NULL CHECK (highest_admitted_operation_seq >= 0),
           evidence TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
         CREATE TABLE executor_quarantined_scopes (
           scope_key TEXT NOT NULL, execution_generation_id TEXT NOT NULL,
           inventory_id INTEGER NOT NULL REFERENCES executor_inventory(id), created_at INTEGER NOT NULL,
           PRIMARY KEY (scope_key, execution_generation_id)) STRICT;
         INSERT INTO execution_sequence VALUES (1, 0);
         PRAGMA user_version = 2;",
    )
}

fn migrate_v2(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE executor_contradictions (
           id INTEGER PRIMARY KEY, executor_instance_id TEXT NOT NULL REFERENCES executor_instances(executor_instance_id),
           root_epoch INTEGER NOT NULL REFERENCES execution_epochs(root_epoch), global INTEGER NOT NULL CHECK (global IN (0, 1)),
           reason TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
         CREATE TABLE executor_contradiction_scopes (
           contradiction_id INTEGER NOT NULL REFERENCES executor_contradictions(id), scope_key TEXT NOT NULL,
           execution_generation_id TEXT NOT NULL, PRIMARY KEY (contradiction_id, scope_key, execution_generation_id)) STRICT;",
    )?;
    conn.execute(
        "UPDATE execution_operations SET outcome = ?1 WHERE kind = 'launch' AND state = 'rejected' AND operation_seq IS NULL
         AND execution_generation_id IN (SELECT execution_generation_id FROM execution_claims WHERE executor_instance_id IS NULL)
         AND EXISTS (SELECT 1 FROM executor_instances)",
        [LEGACY_UNVERIFIED_PREDISPATCH],
    )?;
    conn.pragma_update(None, "user_version", 3)
}

fn migrate_v3(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE executor_rejected_constraints (
           contradiction_id INTEGER NOT NULL REFERENCES executor_contradictions(id), scope_key TEXT NOT NULL,
           execution_generation_id TEXT NOT NULL, PRIMARY KEY (contradiction_id, scope_key, execution_generation_id)) STRICT;",
    )?;
    conn.pragma_update(None, "user_version", 4)
}

fn migrate_v4(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "ALTER TABLE executor_instances ADD COLUMN pipe_endpoint TEXT;
         ALTER TABLE executor_instances ADD COLUMN control_key TEXT CHECK (control_key IS NULL OR (length(control_key) = 64 AND control_key NOT GLOB '*[^0-9a-f]*'));
         ALTER TABLE executor_instances ADD COLUMN highest_minted_controller_incarnation INTEGER NOT NULL DEFAULT 0 CHECK (highest_minted_controller_incarnation >= 0);
         ALTER TABLE executor_instances ADD COLUMN process_creation_time TEXT;
         ALTER TABLE execution_operations ADD COLUMN lease_id TEXT;
         ALTER TABLE execution_operations ADD COLUMN controller_incarnation INTEGER CHECK (controller_incarnation IS NULL OR controller_incarnation > 0);
         UPDATE execution_operations SET lease_id = (SELECT lease_id FROM execution_claims c WHERE c.execution_generation_id = execution_operations.execution_generation_id) WHERE kind = 'launch';
         CREATE TABLE executor_provisions (
           executor_instance_id TEXT PRIMARY KEY NOT NULL, root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
           pipe_endpoint TEXT NOT NULL, control_key TEXT NOT NULL CHECK (length(control_key) = 64 AND control_key NOT GLOB '*[^0-9a-f]*'),
           highest_minted_controller_incarnation INTEGER NOT NULL DEFAULT 0 CHECK (highest_minted_controller_incarnation >= 0)) STRICT;",
    )?;
    conn.pragma_update(None, "user_version", 5)
}

fn migrate_v5(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "ALTER TABLE execution_claims ADD COLUMN executor_kind TEXT CHECK (executor_kind IS NULL OR executor_kind IN ('windows-execd','wslexec-v2'));
         ALTER TABLE execution_claims ADD COLUMN wsl_distro TEXT;
         ALTER TABLE execution_claims ADD COLUMN wsl_pid INTEGER;
         ALTER TABLE execution_claims ADD COLUMN wsl_process_start TEXT;
         ALTER TABLE execution_claims ADD COLUMN wsl_daemon_instance_id TEXT;
         CREATE TABLE wsl_recovery_distros (
           root_id TEXT NOT NULL REFERENCES execution_authority(root_id), distro TEXT NOT NULL,
           daemon_instance_id TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (root_id, distro)) STRICT;
         UPDATE execution_claims SET executor_kind = 'windows-execd' WHERE executor_instance_id IS NOT NULL;",
    )?;
    conn.pragma_update(None, "user_version", 6)
}

fn migrate_v6(conn: &Connection) -> rusqlite::Result<()> {
    inventory_v6::migrate(conn)?;
    conn.pragma_update(None, "user_version", VERSION)
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn request(path: &Path) -> Value {
        json!({"path":path,"ownerGeneration":Uuid::new_v4().to_string(),"writerGeneration":Uuid::new_v4().to_string()})
    }

    #[test]
    fn zero_process_group_is_only_valid_without_a_pid() {
        let generation = Uuid::new_v4().to_string();
        let placeholder = format!("pgid:0:{generation}");
        assert!(expected_job_name("root", &generation, &placeholder, None));
        assert!(!expected_job_name(
            "root",
            &generation,
            &placeholder,
            Some(123)
        ));
        assert!(expected_job_name(
            "root",
            &generation,
            &format!("pgid:123:{generation}"),
            Some(123)
        ));
    }

    #[test]
    fn upgrades_each_revision_and_preserves_root_authority()
    -> Result<(), Box<dyn std::error::Error>> {
        for version in 0..=VERSION {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("execution-custody.sqlite");
            let owner = Connection::open(dir.path().join("state.sqlite"))?;
            let root = Uuid::new_v4().to_string();
            if version > 0 {
                let db = Connection::open(&path)?;
                for migration in &MIGRATIONS[..version as usize] {
                    migration(&db)?;
                }
                db.execute(
                    "INSERT INTO execution_authority VALUES(1,?1,1,?2,?3,?4,1,1)",
                    params![
                        root,
                        Uuid::new_v4().to_string(),
                        Uuid::new_v4().to_string(),
                        Uuid::new_v4().to_string()
                    ],
                )?;
                db.execute("INSERT INTO execution_epochs SELECT root_epoch,root_id,authority_instance_id,owner_generation,writer_generation,created_at FROM execution_authority",[])?;
            }
            let input = request(&path);
            let result = open(&owner, &input).map_err(|e| e.message)?;
            if version == 0 {
                assert_eq!(result["rootEpoch"], 1);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    assert_eq!(path.metadata()?.permissions().mode() & 0o077, 0);
                }
            } else {
                assert_eq!(result["rootEpoch"], 2);
                assert_eq!(result["rootId"], root);
            }
            let db = Connection::open(&path)?;
            validate_schema(&db, VERSION).map_err(|e| e.message)?;
            db.execute_batch("CREATE TRIGGER unauthorized AFTER UPDATE ON execution_authority BEGIN SELECT 1; END;")?;
            assert!(open(&owner, &request(&path)).is_err());
            assert_eq!(
                db.query_row("SELECT count(*) FROM execution_epochs", [], |r| r
                    .get::<_, i64>(0))?,
                result["rootEpoch"].as_i64().ok_or("missing root epoch")?
            );
        }
        Ok(())
    }

    #[test]
    fn refuses_redirected_journals() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let external = other.path().join("execution-custody.sqlite");
        assert!(open(&owner, &request(&external)).is_err());
        assert!(!external.exists());
        #[cfg(unix)]
        {
            let path = dir.path().join("execution-custody.sqlite");
            std::os::unix::fs::symlink(&external, &path)?;
            assert!(open(&owner, &request(&path)).is_err());
            assert!(!external.exists());
        }
        Ok(())
    }

    #[test]
    fn recovery_reads_are_authority_fenced_and_match_latest_binding()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
        let db = Connection::open(&path)?;
        let instance = Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO executor_instances
             (executor_instance_id,root_id,authority_instance_id,root_epoch,highest_accepted_epoch,
              executor_store_id,highest_admitted_operation_seq,pid,boot_id,created_at,updated_at,
              pipe_endpoint,control_key,process_creation_time)
             VALUES (?1,?2,?3,?4,1,'store',2,123,'boot',10,10,'pipe','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','ticks')",
            params![instance, authority["rootId"].as_str(), authority["authorityInstanceId"].as_str(), authority["rootEpoch"].as_i64()],
        )?;
        let mut input = request(&path);
        input["authority"] = authority.clone();
        input["query"] = json!("executorWitness");
        assert_eq!(
            read(&owner, &input).map_err(|e| e.message)?,
            json!({"executorStoreId":"store","highestAdmittedOperationSeq":2})
        );
        input["query"] = json!("recoveryExecutorBinding");
        let result = read(&owner, &input).map_err(|e| e.message)?;
        assert_eq!(result["executorInstanceId"], instance);
        assert_eq!(result["pipeEndpoint"], "pipe");
        assert_eq!(result["creationTicks"], "ticks");

        input["query"] = json!("recoveryClaim");
        input["executionGenerationId"] = json!(Uuid::new_v4().to_string());
        assert!(read(&owner, &input).map_err(|e| e.message)?.is_null());

        input["authority"]["rootEpoch"] =
            json!(authority["rootEpoch"].as_i64().unwrap_or_default() + 1);
        assert!(read(&owner, &input).is_err());
        Ok(())
    }
}
