//! A private, owner-bound connection for the native host's custody operations.
#[cfg(windows)]
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{Value, json};

use super::{
    OpResult, RETIREMENT_MARKERS, UNPROVEN_RETIREMENT, check_authority, failed,
    is_scope_quarantined, journal_connection, journal_path, read_transaction, sql_failed,
    write_transaction,
};

/// A persistent connection to the custody journal beside the owner's database.
/// The caller must retain its host ownership guard while using this session.
pub struct ManagedCustodySession {
    connection: Mutex<Connection>,
    #[cfg(windows)]
    file: File,
    path: PathBuf,
    requested_path: PathBuf,
}

impl ManagedCustodySession {
    pub fn new(owner: &Connection, path: &Path) -> Result<Self, crate::writer::OpError> {
        let resolved = journal_path(path, owner)?;
        #[cfg(windows)]
        let file = open_file(&resolved).map_err(|_| failed("Invalid execution custody file"))?;
        let connection = journal_connection(owner, &json!({"path": path}), true)?;
        install_retirement_index(&connection)?;
        let session = Self {
            connection: Mutex::new(connection),
            #[cfg(windows)]
            file,
            path: resolved,
            requested_path: path.to_owned(),
        };
        {
            let conn = session
                .connection
                .lock()
                .map_err(|_| failed("Execution custody connection unavailable"))?;
            session.verify(&conn)?;
        }
        Ok(session)
    }

    fn verify(&self, conn: &Connection) -> OpResult<()> {
        #[cfg(windows)]
        {
            let current =
                open_file(&self.path).map_err(|_| failed("Execution custody file changed"))?;
            if identity(&self.file).map_err(|_| failed("Execution custody file changed"))?
                != identity(&current).map_err(|_| failed("Execution custody file changed"))?
            {
                return Err(failed("Execution custody file changed"));
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = std::fs::symlink_metadata(&self.path)
                .map_err(|_| failed("Execution custody file changed"))?;
            if !meta.is_file() || meta.nlink() != 1 {
                return Err(failed("Execution custody file changed"));
            }
            let mut moved: std::ffi::c_int = 0;
            // SAFETY: the connection is locked, and SQLite writes an int to
            // the provided valid pointer for SQLITE_FCNTL_HAS_MOVED.
            let result = unsafe {
                rusqlite::ffi::sqlite3_file_control(
                    conn.handle(),
                    c"main".as_ptr(),
                    rusqlite::ffi::SQLITE_FCNTL_HAS_MOVED,
                    (&mut moved as *mut std::ffi::c_int).cast(),
                )
            };
            if result != rusqlite::ffi::SQLITE_OK || moved != 0 {
                return Err(failed("Execution custody file changed"));
            }
        }
        #[cfg(not(unix))]
        let _ = conn;
        Ok(())
    }

    fn check_path(&self, params: &Value) -> OpResult<()> {
        let path = params["path"]
            .as_str()
            .map(Path::new)
            .ok_or_else(|| failed("Execution custody path is required"))?;
        if path != self.path && path != self.requested_path {
            return Err(failed("Invalid execution custody database path"));
        }
        Ok(())
    }

    /// Commit without constructing the full public projection.
    pub fn commit(&self, params: &Value) -> Result<Value, crate::writer::OpError> {
        self.check_path(params)?;
        let mut conn = self
            .connection
            .lock()
            .map_err(|_| failed("Execution custody connection unavailable"))?;
        self.verify(&conn)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_failed)?;
        refresh_retirement_index(&tx)?;
        check_authority(&tx, params)?;
        let receipt = if params["action"] == "recordOrphanRetirement" {
            record_orphan_retirement(&tx, params)?
        } else if params["action"] == "recordExecutionStarted" {
            let mut action = params.clone();
            action["action"] = json!("recordExecutionIdentity");
            write_transaction(&tx, &action)?;
            action["action"] = json!("completeLaunch");
            write_transaction(&tx, &action)?
        } else {
            write_transaction(&tx, params)?
        };
        tx.commit().map_err(sql_failed)?;
        self.verify(&conn)?;
        Ok(json!({"receipt":receipt,"projection":null}))
    }

    pub fn read(&self, params: &Value) -> Result<Value, crate::writer::OpError> {
        self.check_path(params)?;
        let mut conn = self
            .connection
            .lock()
            .map_err(|_| failed("Execution custody connection unavailable"))?;
        self.verify(&conn)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_failed)?;
        refresh_retirement_index(&tx)?;
        let result = if params["query"] == "startupBlockedScopes" {
            check_authority(&tx, params)?;
            // Before admission every live claim belongs to a prior generation.
            // Global contradictions block launch, but do not identify a thread.
            let mut query = tx
                .prepare(
                    "SELECT scope_key FROM execution_claims WHERE state <> 'retired'
                 UNION SELECT scope_key FROM executor_quarantined_scopes
                 UNION SELECT scope_key FROM inventory_v6_quarantine
                 UNION SELECT scope_key FROM executor_rejected_constraints
                 UNION SELECT scope_key FROM executor_contradiction_scopes
                 UNION SELECT scope_key FROM temp.managed_unproven_retirements",
                )
                .map_err(sql_failed)?;
            let blocked = query
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(sql_failed)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(sql_failed)?;
            json!(blocked)
        } else if params["query"] == "executionScopesClear"
            || params["query"] == "recoveryScopesClear"
        {
            let include_global = params["query"] == "executionScopesClear";
            check_authority(&tx, params)?;
            let scopes = params["scopeKeys"]
                .as_array()
                .filter(|scopes| !scopes.is_empty() && scopes.len() <= 16)
                .ok_or_else(|| failed("Invalid execution scopes"))?;
            if !scopes.iter().all(|scope| {
                scope
                    .as_str()
                    .is_some_and(|key| !key.is_empty() && key.encode_utf16().count() <= 200)
            }) {
                return Err(failed("Invalid execution scopes"));
            }
            let mut clear = true;
            for scope in scopes.iter().filter_map(Value::as_str) {
                let active: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM execution_claims INDEXED BY execution_claims_live_scope WHERE scope_kind='controlled-windows-terminal' AND scope_key=?1 AND state<>'retired')",
                    [scope], |row| row.get(0)
                ).map_err(sql_failed)?;
                if active || is_scope_quarantined(&tx, scope, None, include_global)? {
                    clear = false;
                    break;
                }
            }
            json!(clear)
        } else {
            read_transaction(&tx, params)?
        };
        tx.commit().map_err(sql_failed)?;
        self.verify(&conn)?;
        Ok(result)
    }
}

fn record_orphan_retirement(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let orphan = &params["orphan"];
    let evidence = &params["evidence"];
    let authority = &params["authority"];
    let operation = params["operationId"]
        .as_str()
        .ok_or_else(|| failed("Invalid orphan operation"))?;
    let generation = params["executionGenerationId"]
        .as_str()
        .ok_or_else(|| failed("Invalid orphan generation"))?;
    let snapshot = params["snapshotId"]
        .as_str()
        .ok_or_else(|| failed("Invalid orphan snapshot"))?;
    if !matches!(
        orphan["state"].as_str(),
        Some("orphaned" | "exited" | "retiring" | "starting" | "unresolved")
    ) || orphan["operationId"] != operation
        || orphan["executionGenerationId"] != generation
        || operation != generation
        || orphan["leaseId"] != evidence["leaseId"]
        || orphan["operationSeq"] != evidence["operationSeq"]
        || !super::has_retirement_proof(evidence)
    {
        return Err(failed("Invalid orphan retirement evidence"));
    }
    let mut statement = tx.prepare(
        "SELECT e.body FROM inventory_v6_receipts r
         JOIN executor_instances i ON i.executor_instance_id=?2 AND i.root_id=r.root_id AND i.executor_store_id=r.store_id
         JOIN inventory_v6_evidence e ON e.root_id=r.root_id AND e.store_id=r.store_id
         WHERE r.snapshot_id=?1 AND r.phase='active' AND r.root_id=?3
           AND json_extract(r.binding,'$.rootEpoch')=?4 AND json_extract(r.binding,'$.authorityInstanceId')=?5
           AND json_extract(r.binding,'$.executorInstanceId')=?2 AND json_extract(r.binding,'$.incarnation')=?6
           AND e.generation_id=?7 AND e.operation_id=?8 AND e.lease_id=?9 AND e.seq=?10"
    ).map_err(sql_failed)?;
    let bodies = statement
        .query_map(
            rusqlite::params![
                snapshot,
                params["currentExecutorInstanceId"].as_str(),
                authority["rootId"].as_str(),
                authority["rootEpoch"].as_i64(),
                authority["authorityInstanceId"].as_str(),
                params["currentExecutorOpenedIncarnation"].as_i64(),
                generation,
                operation,
                evidence["leaseId"].as_str(),
                evidence["operationSeq"].as_i64()
            ],
            |r| r.get::<_, String>(0),
        )
        .map_err(sql_failed)?;
    let mut matched = false;
    for body in bodies {
        let body = body.map_err(sql_failed)?;
        if serde_json::from_str::<Value>(&body).ok().as_ref() == Some(orphan) {
            matched = true;
            break;
        }
    }
    drop(statement);
    if !matched
        || evidence["executorInstanceId"] != params["currentExecutorInstanceId"]
        || params["currentExecutorOpenedEpoch"] != authority["rootEpoch"]
    {
        return Err(failed(
            "Orphan retirement does not match the active inventory",
        ));
    }
    let scope = orphan["scopeKey"]
        .as_str()
        .ok_or_else(|| failed("Invalid orphan scope"))?;
    let root_id = authority["rootId"]
        .as_str()
        .ok_or_else(|| failed("Invalid orphan root"))?;
    let current_executor = params["currentExecutorInstanceId"]
        .as_str()
        .ok_or_else(|| failed("Invalid orphan executor"))?;
    let orphan_pid = orphan["pid"].as_i64();
    let orphan_ticks = orphan["creationTicks"].as_str();
    let orphan_job = orphan["jobName"].as_str();
    struct MatchedOrphanClaim {
        executor: String,
        state: String,
        lease: Option<String>,
        pid: Option<i64>,
        ticks: Option<String>,
        job: Option<String>,
    }
    let matching_claim = tx
        .query_row(
            "SELECT c.executor_instance_id,c.state,c.lease_id,c.os_pid,c.os_creation_time,c.job_name
             FROM execution_claims c JOIN execution_operations o
               ON o.execution_generation_id=c.execution_generation_id AND o.scope_key=c.scope_key
             WHERE c.execution_generation_id=?1 AND c.root_id=?2
               AND EXISTS(SELECT 1 FROM executor_instances old_i
                          JOIN executor_instances cur_i
                            ON cur_i.executor_instance_id=?3 AND cur_i.root_id=c.root_id
                          WHERE old_i.executor_instance_id=c.executor_instance_id
                            AND old_i.root_id=c.root_id
                            AND old_i.executor_store_id=cur_i.executor_store_id)
               AND c.root_epoch IS NOT NULL
               AND c.state IN ('reconciling','unresolved','dispatching','retiring')
               AND c.scope_key=?4
               AND (c.os_pid IS NULL OR c.os_pid=?5)
               AND (c.os_creation_time IS NULL OR c.os_creation_time=?6)
               AND (c.job_name IS NULL OR c.job_name=?7)
               AND o.operation_id=?8 AND o.kind='launch' AND o.operation_seq=?9",
            rusqlite::params![
                generation,
                root_id,
                current_executor,
                scope,
                orphan_pid,
                orphan_ticks,
                orphan_job,
                operation,
                evidence["operationSeq"].as_i64()
            ],
            |r| {
                Ok(MatchedOrphanClaim {
                    executor: r.get(0)?,
                    state: r.get(1)?,
                    lease: r.get(2)?,
                    pid: r.get(3)?,
                    ticks: r.get(4)?,
                    job: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(sql_failed)?;
    let Some(MatchedOrphanClaim {
        executor: claim_executor,
        state: claim_state,
        lease: claim_lease,
        pid: claim_pid,
        ticks: claim_ticks,
        job: claim_job,
    }) = matching_claim
    else {
        return Ok(json!({"blocked":true}));
    };
    if orphan_pid.is_some() != orphan_ticks.is_some()
        || orphan_job
            .is_some_and(|job| !super::expected_job_name(root_id, generation, job, orphan_pid))
    {
        return Err(failed("Invalid orphan retirement evidence"));
    }
    let claim_lease_val = claim_lease.map_or(Value::Null, Value::String);
    if !super::inventory_v6::lease_forward(tx, generation, &claim_lease_val, &evidence["leaseId"])?
    {
        return Ok(json!({"blocked":true}));
    }
    if is_scope_quarantined(tx, scope, None, true)? {
        return Ok(json!({"blocked":true}));
    }
    let now = super::now_ms();
    let new_lease = evidence["leaseId"]
        .as_str()
        .ok_or_else(|| failed("Invalid orphan lease"))?;
    // Backfill missing process identity or forward-rotated lease atomically.
    if claim_pid.is_none()
        || claim_ticks.is_none()
        || claim_job.is_none()
        || claim_lease_val.as_str() != Some(new_lease)
    {
        tx.execute(
            "UPDATE execution_claims
             SET os_pid=COALESCE(os_pid,?1),os_creation_time=COALESCE(os_creation_time,?2),
                 job_name=COALESCE(job_name,?3),lease_id=?4,updated_at=?5
             WHERE execution_generation_id=?6",
            rusqlite::params![
                orphan_pid,
                orphan_ticks,
                orphan_job,
                new_lease,
                now,
                generation
            ],
        )
        .map_err(sql_failed)?;
    }
    tx.execute(
        "UPDATE execution_operations
         SET state=CASE WHEN state='prepared' THEN 'rejected' WHEN lease_id=?1 THEN 'completed' ELSE 'failed' END,
             updated_at=?2
         WHERE execution_generation_id=?3 AND kind='re-adopt'
           AND state IN ('prepared','dispatching','acknowledged','ambiguous')",
        rusqlite::params![new_lease, now, generation],
    )
    .map_err(sql_failed)?;
    let retirement_id = super::retirement::retirement_id(operation);
    if claim_executor != current_executor || claim_state == "unresolved" {
        tx.execute(
            "UPDATE execution_claims SET state='retired',desired_state='retire',updated_at=?1
             WHERE execution_generation_id=?2",
            rusqlite::params![now, generation],
        )
        .map_err(sql_failed)?;
        tx.execute(
            "UPDATE execution_operations
             SET state=CASE WHEN state IN ('dispatching','acknowledged','ambiguous') THEN 'completed' ELSE state END,
                 outcome=?1,updated_at=?2
             WHERE operation_id=?3 AND kind='launch'",
            rusqlite::params![super::INVENTORY_RETIREMENT_OUTCOME, now, operation],
        )
        .map_err(sql_failed)?;
        tx.execute(
            "UPDATE execution_operations
             SET state=CASE WHEN state='prepared' THEN 'rejected' ELSE 'completed' END,updated_at=?1
             WHERE execution_generation_id=?2 AND kind='retire'
               AND state IN ('prepared','dispatching','acknowledged','ambiguous')",
            rusqlite::params![now, generation],
        )
        .map_err(sql_failed)?;
        if let Some(seq) = evidence["operationSeq"].as_i64() {
            tx.execute(
                "UPDATE executor_instances
                 SET highest_admitted_operation_seq=MAX(highest_admitted_operation_seq,?1),updated_at=?2
                 WHERE executor_instance_id=?3",
                rusqlite::params![seq, now, current_executor],
            )
            .map_err(sql_failed)?;
        }
        return Ok(json!({
            "operationId": retirement_id,
            "scopeKey": scope,
            "retired": true
        }));
    }
    let existing: Option<String> = tx.query_row(
        "SELECT state FROM execution_operations WHERE operation_id=?1 AND execution_generation_id=?2 AND kind='retire'",
        rusqlite::params![retirement_id, generation], |r| r.get(0),
    ).optional().map_err(sql_failed)?;
    if !matches!(
        existing.as_deref(),
        Some("dispatching" | "acknowledged" | "ambiguous")
    ) {
        let mut dispatch = params.clone();
        dispatch["action"] = json!("dispatchRetirement");
        super::retirement::apply(tx, &dispatch)?;
    } else if claim_state == "dispatching" {
        tx.execute(
            "UPDATE execution_claims SET state='reconciling',updated_at=?1
             WHERE execution_generation_id=?2",
            rusqlite::params![now, generation],
        )
        .map_err(sql_failed)?;
    }
    let mut complete = params.clone();
    complete["action"] = json!("completeExecutorRetirement");
    super::outcome::apply(tx, &complete)
}

fn retirement_select() -> String {
    let mut predicate = UNPROVEN_RETIREMENT.to_owned();
    for (index, marker) in RETIREMENT_MARKERS.iter().enumerate() {
        predicate = predicate.replace(
            &format!("?{}", index + 1),
            &format!("'{}'", marker.replace('\'', "''")),
        );
    }
    format!(
        "SELECT c.execution_generation_id,c.scope_key FROM main.execution_claims c
         JOIN main.execution_operations o ON o.execution_generation_id=c.execution_generation_id AND o.kind='launch'
         WHERE {predicate}"
    )
}

fn install_retirement_index(conn: &Connection) -> OpResult<()> {
    conn.execute_batch(
        "CREATE TEMP TABLE managed_unproven_retirements(generation_id TEXT PRIMARY KEY,scope_key TEXT NOT NULL);
         CREATE INDEX temp.managed_unproven_scope ON managed_unproven_retirements(scope_key);
         CREATE TEMP TABLE managed_retirement_version(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);"
    ).map_err(sql_failed)?;
    let select = retirement_select();
    for table in ["execution_claims", "execution_operations"] {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            let generations = match operation {
                "INSERT" => "(NEW.execution_generation_id)",
                "DELETE" => "(OLD.execution_generation_id)",
                _ => "(OLD.execution_generation_id,NEW.execution_generation_id)",
            };
            conn.execute_batch(&format!(
                "CREATE TEMP TRIGGER managed_{table}_{operation} AFTER {operation} ON main.{table} BEGIN
                 DELETE FROM managed_unproven_retirements WHERE generation_id IN {generations};
                 INSERT INTO managed_unproven_retirements {select} AND c.execution_generation_id IN {generations};
                 END;"
            )).map_err(sql_failed)?;
        }
    }
    Ok(())
}

// Called after BEGIN IMMEDIATE so a foreign writer cannot commit between the
// data-version check and use of the connection-local index. Temp changes roll
// back with the transaction, including the version witness.
fn refresh_retirement_index(tx: &Transaction<'_>) -> OpResult<()> {
    let version: i64 = tx
        .pragma_query_value(None, "data_version", |row| row.get(0))
        .map_err(sql_failed)?;
    let previous: Option<i64> = tx
        .query_row(
            "SELECT version FROM temp.managed_retirement_version WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    if previous != Some(version) {
        tx.execute("DELETE FROM temp.managed_unproven_retirements", [])
            .map_err(sql_failed)?;
        tx.execute(
            &format!(
                "INSERT INTO temp.managed_unproven_retirements {}",
                retirement_select()
            ),
            [],
        )
        .map_err(sql_failed)?;
        tx.execute(
            "INSERT INTO temp.managed_retirement_version VALUES(1,?1)
             ON CONFLICT(id) DO UPDATE SET version=excluded.version",
            [version],
        )
        .map_err(sql_failed)?;
    }
    Ok(())
}

#[cfg(windows)]
fn open_file(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    // Deny deletion while the session is live. Open the reparse point itself
    // so the identity check can reject it without following it.
    let file = OpenOptions::new()
        .read(true)
        .share_mode(0x1 | 0x2)
        .custom_flags(0x0020_0000)
        .open(path)?;
    identity(&file)?;
    Ok(file)
}

#[cfg(windows)]
fn identity(file: &File) -> std::io::Result<(u32, u32, u32)> {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct Information {
        attributes: u32,
        creation: [u32; 2],
        access: [u32; 2],
        write: [u32; 2],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(handle: *mut c_void, information: *mut Information) -> i32;
    }
    let mut information = Information {
        attributes: 0,
        creation: [0; 2],
        access: [0; 2],
        write: [0; 2],
        volume: 0,
        size_high: 0,
        size_low: 0,
        links: 0,
        index_high: 0,
        index_low: 0,
    };
    // SAFETY: the borrowed File owns a live handle and information has the
    // Win32 BY_HANDLE_FILE_INFORMATION layout.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    if !file.metadata()?.is_file() || information.links != 1 || information.attributes & 0x400 != 0
    {
        return Err(std::io::Error::other(
            "Expected an independent regular file",
        ));
    }
    Ok((
        information.volume,
        information.index_high,
        information.index_low,
    ))
}

#[cfg(test)]
mod tests {
    use super::super::{commit, open};
    use super::*;
    use uuid::Uuid;

    fn request(path: &Path) -> Value {
        json!({"path":path,"ownerGeneration":Uuid::new_v4().to_string(),"writerGeneration":Uuid::new_v4().to_string()})
    }

    #[test]
    fn orphan_retirement_requires_exact_active_evidence_and_preserves_quarantine()
    -> Result<(), Box<dyn std::error::Error>> {
        for scenario in [
            "valid",
            "exited",
            "retiring",
            "starting",
            "unresolved",
            "dispatched",
            "missing_identity",
            "mismatched_identity",
            "prior_executor_same_store",
            "unknown",
            "altered",
            "stale",
            "quarantined",
        ] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("execution-custody.sqlite");
            let owner = Connection::open(dir.path().join("state.sqlite"))?;
            let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
            let session = ManagedCustodySession::new(&owner, &path).map_err(|e| e.message)?;
            let instance = Uuid::new_v4().to_string();
            let store = Uuid::new_v4().to_string();
            let generation = Uuid::new_v4().to_string();
            let snapshot = Uuid::new_v4().to_string();
            let base = |action: &str| json!({"path":path,"authority":authority,"action":action});
            let mut action = base("recordExecutorInstance");
            action["rootId"] = authority["rootId"].clone();
            action["executorInstanceId"] = json!(instance);
            action["executorStoreId"] = json!(store);
            action["bootId"] = json!(Uuid::new_v4().to_string());
            action["highestAcceptedEpoch"] = authority["rootEpoch"].clone();
            action["highestAdmittedOperationSeq"] = json!(0);
            action["pid"] = json!(123);
            action["creationTicks"] = json!("12345");
            session.commit(&action).map_err(|e| e.message)?;
            action = base("admitLaunch");
            action["operationId"] = json!(generation);
            action["scopeKey"] = json!("worker");
            action["requestDigest"] = json!("a".repeat(64));
            action["executorInstanceId"] = json!(instance);
            let admitted = session.commit(&action).map_err(|e| e.message)?;
            let lease = &admitted["receipt"]["leaseId"];
            let seq = &admitted["receipt"]["operationSeq"];
            let job = format!("pgid:123:{generation}");
            action = base("recordExecutionStarted");
            action["operationId"] = json!(generation);
            action["executorInstanceId"] = json!(instance);
            action["currentExecutorInstanceId"] = json!(instance);
            action["leaseId"] = lease.clone();
            action["pid"] = json!(123);
            action["creationTicks"] = json!("12345");
            action["jobName"] = json!(job);
            session.commit(&action).map_err(|e| e.message)?;
            action = base("markOwnerLost");
            action["operationId"] = json!(generation);
            session.commit(&action).map_err(|e| e.message)?;
            if scenario == "dispatched" {
                action["action"] = json!("dispatchRetirement");
                session.commit(&action).map_err(|e| e.message)?;
                action["action"] = json!("markOwnerLost");
                session.commit(&action).map_err(|e| e.message)?;
            }
            let inventory_generation = if scenario == "unknown" {
                Uuid::new_v4().to_string()
            } else {
                generation.clone()
            };
            let orphan = json!({"executionGenerationId":inventory_generation,"operationId":inventory_generation,"operationSeq":seq,
                "scopeKey":"worker","leaseId":lease,"state":if matches!(scenario, "exited" | "retiring" | "starting" | "unresolved") { scenario } else { "orphaned" },"pid":123,"creationTicks":"12345",
                "jobName":job,"remainingLeaseMs":10,"proof":null,"exitCode":null,
                "finalFromByte":null,"finalToByte":null,"outputDisposition":"unknown"});
            let current_instance = if scenario == "prior_executor_same_store" {
                let replacement = Uuid::new_v4().to_string();
                let mut reg = base("recordExecutorInstance");
                reg["rootId"] = authority["rootId"].clone();
                reg["executorInstanceId"] = json!(replacement);
                reg["executorStoreId"] = json!(store);
                reg["bootId"] = json!(Uuid::new_v4().to_string());
                reg["highestAcceptedEpoch"] = authority["rootEpoch"].clone();
                reg["highestAdmittedOperationSeq"] = seq.clone();
                reg["pid"] = json!(456);
                reg["creationTicks"] = json!("67890");
                session.commit(&reg).map_err(|e| e.message)?;
                replacement
            } else {
                instance.clone()
            };
            let binding = json!({"rootId":authority["rootId"],"rootEpoch":authority["rootEpoch"],
                "authorityInstanceId":authority["authorityInstanceId"],"executorInstanceId":current_instance,"incarnation":1});
            let db = Connection::open(&path)?;
            db.execute("INSERT INTO inventory_v6_receipts(snapshot_id,binding,root_id,store_id,claim_revision,phase)
                VALUES(?1,?2,?3,?4,0,'active')", rusqlite::params![snapshot,binding.to_string(),authority["rootId"].as_str(),store])?;
            db.execute("INSERT INTO inventory_v6_evidence(root_id,store_id,seq,operation_id,generation_id,lease_id,digest,body)
                VALUES(?1,?2,?3,?4,?4,?5,'test',?6)", rusqlite::params![authority["rootId"].as_str(),store,seq.as_i64(),inventory_generation,lease.as_str(),orphan.to_string()])?;
            if scenario == "missing_identity" {
                db.execute("UPDATE execution_claims SET os_pid=NULL,os_creation_time=NULL,job_name=NULL WHERE execution_generation_id=?1", [&generation])?;
            }
            if scenario == "mismatched_identity" {
                db.execute(
                    "UPDATE execution_claims SET os_pid=999 WHERE execution_generation_id=?1",
                    [&generation],
                )?;
            }
            if scenario == "unresolved" {
                db.execute("UPDATE execution_claims SET state='unresolved' WHERE execution_generation_id=?1", [&generation])?;
            }
            if scenario == "quarantined" {
                db.execute(
                    "INSERT INTO inventory_v6_quarantine VALUES('worker',?1,?2)",
                    rusqlite::params![generation, snapshot],
                )?;
            }
            action = base("recordOrphanRetirement");
            action["operationId"] = json!(inventory_generation);
            action["executionGenerationId"] = json!(inventory_generation);
            action["snapshotId"] = json!(snapshot);
            action["currentExecutorInstanceId"] = json!(current_instance);
            action["currentExecutorOpenedEpoch"] = authority["rootEpoch"].clone();
            action["currentExecutorOpenedIncarnation"] = json!(1);
            action["orphan"] = orphan;
            action["evidence"] = json!({"executorInstanceId":current_instance,"leaseId":lease,"operationSeq":seq,
                "executorConfirmed":true,"kernelEmpty":true,"resourcesJoined":true,"launchEffectsFenced":true});
            if scenario == "altered" {
                action["orphan"]["remainingLeaseMs"] = json!(11);
            }
            if scenario == "stale" {
                action["snapshotId"] = json!(Uuid::new_v4().to_string());
            }
            let result = session.commit(&action);
            match scenario {
                "valid"
                | "exited"
                | "retiring"
                | "starting"
                | "unresolved"
                | "dispatched"
                | "missing_identity"
                | "prior_executor_same_store" => {
                    result.map_err(|e| e.message)?;
                }
                "quarantined" | "mismatched_identity" | "unknown" => {
                    assert_eq!(result.map_err(|e| e.message)?["receipt"]["blocked"], true)
                }
                _ => assert!(result.is_err()),
            }
            let (state, pid, ticks, stored_job): (String, Option<i64>, Option<String>, Option<String>) =
                db.query_row(
                    "SELECT state,os_pid,os_creation_time,job_name FROM execution_claims WHERE execution_generation_id=?1",
                    [&generation],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
            let retired = matches!(
                scenario,
                "valid"
                    | "exited"
                    | "retiring"
                    | "starting"
                    | "unresolved"
                    | "dispatched"
                    | "missing_identity"
                    | "prior_executor_same_store"
            );
            assert_eq!(
                state,
                if retired { "retired" } else { "reconciling" },
                "{scenario}"
            );
            if scenario == "missing_identity" {
                assert_eq!(
                    (pid, ticks.as_deref(), stored_job.as_deref()),
                    (Some(123), Some("12345"), Some(job.as_str()))
                );
            }
            if retired {
                let clear = session
                    .read(&json!({"path":path,"authority":authority,"query":"executionScopesClear","scopeKeys":["worker"]}))
                    .map_err(|e| e.message)?;
                assert_eq!(clear, true, "{scenario} left scope unproven");
            }
        }
        Ok(())
    }

    #[test]
    fn managed_scope_clearance_requires_no_live_or_unproven_claims()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
        let session = ManagedCustodySession::new(&owner, &path).map_err(|e| e.message)?;
        let generation = Uuid::new_v4().to_string();
        let launch = json!({"path":path,"authority":authority,"action":"admitLaunch",
            "operationId":generation,"scopeKey":"worker","requestDigest":"a".repeat(64)});
        session.commit(&launch).map_err(|e| e.message)?;
        let query = |keys: Value| {
            json!({"path":path,"authority":authority,
            "query":"executionScopesClear","scopeKeys":keys})
        };
        let clear = |keys: Value| session.read(&query(keys)).map_err(|e| e.message);
        let blocked = || {
            session
                .read(&json!({"path":path, "authority":authority, "query":"startupBlockedScopes"}))
                .map_err(|e| e.message)
        };
        assert_eq!(blocked()?, json!(["worker"]));
        assert_eq!(clear(json!(["worker"]))?, false);
        assert_eq!(clear(json!(["other"]))?, true);
        assert_eq!(clear(json!(["other", "worker"]))?, false);
        for invalid in [json!([]), json!([""]), json!([1]), json!(vec!["x"; 17])] {
            assert!(clear(invalid).is_err());
        }
        let foreign = Connection::open(&path)?;
        foreign.execute(
            "UPDATE execution_claims SET state='retired',desired_state='retire' WHERE execution_generation_id=?1",
            [&generation]
        )?;
        assert_eq!(clear(json!(["worker"]))?, false);
        assert_eq!(blocked()?, json!(["worker"]));
        foreign.execute(
            "UPDATE execution_operations SET state='rejected',operation_seq=NULL WHERE operation_id=?1",
            [&generation]
        )?;
        assert_eq!(clear(json!(["worker", "other"]))?, true);
        assert_eq!(blocked()?, json!([]));
        open(&owner, &request(&path)).map_err(|e| e.message)?;
        assert!(blocked().is_err());
        assert!(clear(json!(["other"])).is_err());
        Ok(())
    }

    #[test]
    fn managed_start_commits_identity_and_launch_together() -> Result<(), Box<dyn std::error::Error>>
    {
        for scenario in ["success", "conflict", "cancelled", "storage_failure"] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("execution-custody.sqlite");
            let owner = Connection::open(dir.path().join("state.sqlite"))?;
            let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
            let session = ManagedCustodySession::new(&owner, &path).map_err(|e| e.message)?;
            let instance = Uuid::new_v4().to_string();
            let generation = Uuid::new_v4().to_string();
            let mut action = json!({"path":path,"authority":authority,"action":"recordExecutorInstance",
                "rootId":authority["rootId"],"executorInstanceId":instance,
                "executorStoreId":Uuid::new_v4().to_string(),"bootId":Uuid::new_v4().to_string(),
                "highestAcceptedEpoch":1,"highestAdmittedOperationSeq":0,"pid":123,"creationTicks":"12345"});
            session.commit(&action).map_err(|e| e.message)?;
            action = json!({"path":path,"authority":authority,"action":"admitLaunch",
                "operationId":generation,"scopeKey":"start-test","requestDigest":"a".repeat(64),
                "executorInstanceId":instance});
            let admitted = session.commit(&action).map_err(|e| e.message)?;
            let lease = admitted["receipt"]["leaseId"]
                .as_str()
                .ok_or("missing lease")?;
            let seq = admitted["receipt"]["operationSeq"]
                .as_i64()
                .ok_or("missing sequence")?;
            let mut started = json!({"path":path,"authority":authority,"action":"recordExecutionStarted",
                "operationId":generation,"executorInstanceId":instance,"currentExecutorInstanceId":instance,
                "leaseId":lease,"pid":123,"creationTicks":"12345","jobName":format!("pgid:123:{generation}")});
            let inspect = Connection::open(&path)?;
            match scenario {
                "conflict" => started["leaseId"] = json!(Uuid::new_v4().to_string()),
                "cancelled" => {
                    let lost = json!({"path":path,"authority":authority,"action":"markOwnerLost","operationId":generation});
                    session.commit(&lost).map_err(|e| e.message)?;
                }
                "storage_failure" => inspect.execute_batch(
                    "CREATE TRIGGER fail_launch_completion BEFORE UPDATE OF state ON execution_claims
                     WHEN NEW.state='running' BEGIN SELECT RAISE(ABORT,'test failure'); END;"
                )?,
                _ => {}
            }
            let result = session.commit(&started);
            match scenario {
                "success" => assert_eq!(result.map_err(|e| e.message)?["receipt"]["changed"], true),
                "cancelled" => {
                    assert_eq!(result.map_err(|e| e.message)?["receipt"]["changed"], false)
                }
                _ => assert!(result.is_err()),
            }
            let (state, pid, witness): (String, Option<i64>, i64) = inspect.query_row(
                "SELECT c.state,c.os_pid,i.highest_admitted_operation_seq FROM execution_claims c
                 JOIN executor_instances i ON i.executor_instance_id=c.executor_instance_id
                 WHERE c.execution_generation_id=?1",
                [&generation],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            match scenario {
                "success" => {
                    assert_eq!((state.as_str(), pid, witness), ("running", Some(123), seq))
                }
                "cancelled" => assert_eq!(
                    (state.as_str(), pid, witness),
                    ("reconciling", Some(123), seq)
                ),
                _ => assert_eq!((state.as_str(), pid, witness), ("dispatching", None, 0)),
            }
        }
        Ok(())
    }

    #[test]
    fn managed_retirement_index_tracks_mutations_and_rollbacks()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
        let session = ManagedCustodySession::new(&owner, &path).map_err(|e| e.message)?;
        let generation = Uuid::new_v4().to_string();
        let input = json!({"path":path,"authority":authority,"action":"admitLaunch",
            "operationId":generation,"scopeKey":"reused","requestDigest":"a".repeat(64)});
        session.commit(&input).map_err(|e| e.message)?;
        let check = |tx: &Transaction<'_>| -> Result<bool, String> {
            refresh_retirement_index(tx).map_err(|e| e.message)?;
            let indexed = super::super::is_scope_quarantined(tx, "reused", None, true)
                .map_err(|e| e.message)?;
            let exact: bool = tx
                .query_row(
                    &format!(
                        "SELECT EXISTS({} AND c.scope_key='reused')",
                        retirement_select()
                    ),
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            assert_eq!(indexed, exact);
            Ok(indexed)
        };
        {
            let mut conn = session
                .connection
                .lock()
                .map_err(|_| "connection poisoned")?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            assert!(!check(&tx)?);
            tx.execute("UPDATE execution_claims SET state='retired',desired_state='retire' WHERE execution_generation_id=?1", [&generation])?;
            assert!(check(&tx)?);
            tx.rollback()?;
        }
        let foreign = Connection::open(&path)?;
        foreign.execute("UPDATE execution_claims SET state='retired',desired_state='retire' WHERE execution_generation_id=?1", [&generation])?;
        {
            let mut conn = session
                .connection
                .lock()
                .map_err(|_| "connection poisoned")?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            assert!(check(&tx)?);
            tx.commit()?;
        }
        let mut next = input.clone();
        next["operationId"] = json!(Uuid::new_v4().to_string());
        assert!(session.commit(&next).is_err());
        foreign.execute("UPDATE OR REPLACE execution_operations SET state='rejected',operation_seq=NULL WHERE operation_id=?1", [&generation])?;
        {
            let mut conn = session
                .connection
                .lock()
                .map_err(|_| "connection poisoned")?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            assert!(!check(&tx)?);
            tx.commit()?;
        }
        Ok(())
    }

    #[test]
    fn managed_session_preserves_authority_and_public_commit()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
        let session = ManagedCustodySession::new(&owner, &path).map_err(|e| e.message)?;
        let mut input = json!({
            "path":path, "authority":authority, "action":"admitLaunch",
            "operationId":Uuid::new_v4().to_string(), "scopeKey":"managed-test",
            "requestDigest":"a".repeat(64)
        });
        let result = session.commit(&input).map_err(|e| e.message)?;
        assert!(result["projection"].is_null());
        assert!(result["receipt"]["executionGenerationId"].is_string());
        input["operationId"] = json!(Uuid::new_v4().to_string());
        input["scopeKey"] = json!("public-test");
        let public = commit(&owner, &input).map_err(|e| e.message)?;
        assert!(!public["projection"].is_null());
        let read = json!({"path":path,"authority":authority,"query":"executorWitness"});
        assert!(session.read(&read).map_err(|e| e.message)?.is_null());
        let mut wrong_path = read.clone();
        wrong_path["path"] = json!(dir.path().join("other.sqlite"));
        assert!(session.read(&wrong_path).is_err());
        open(&owner, &request(&path)).map_err(|e| e.message)?;
        assert!(session.read(&read).is_err());
        assert!(session.commit(&input).is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn managed_session_refuses_replaced_file() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
        let session = ManagedCustodySession::new(&owner, &path).map_err(|e| e.message)?;
        std::fs::rename(&path, dir.path().join("original.sqlite"))?;
        std::fs::write(&path, b"replacement")?;
        let input = json!({"path":path,"authority":authority,"query":"executorWitness"});
        assert!(session.read(&input).is_err());
        Ok(())
    }

    #[test]
    fn managed_session_accepts_repeated_inventories() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let authority = open(&owner, &request(&path)).map_err(|e| e.message)?;
        let session = ManagedCustodySession::new(&owner, &path).map_err(|e| e.message)?;
        let instance = Uuid::new_v4().to_string();
        let store = Uuid::new_v4().to_string();
        session
            .commit(
                &json!({"path":path,"authority":authority,"action":"recordExecutorInstance",
            "rootId":authority["rootId"],"executorInstanceId":instance,"executorStoreId":store,
            "bootId":Uuid::new_v4().to_string(),"highestAcceptedEpoch":1,
            "highestAdmittedOperationSeq":0,"pid":123,"creationTicks":"12345"}),
            )
            .map_err(|e| e.message)?;
        let inventory = json!({"path":path,"authority":authority,"action":"reconcileInventory",
            "rootId":authority["rootId"],"rootEpoch":1,
            "authorityInstanceId":authority["authorityInstanceId"],
            "executorInstanceId":instance,"currentExecutorInstanceId":instance,
            "executorStoreId":store,"highestAcceptedEpoch":1,"highestAdmittedOperationSeq":0,
            "items":[]});
        session.commit(&inventory).map_err(|e| e.message)?;
        session.commit(&inventory).map_err(|e| e.message)?;
        Ok(())
    }
}
