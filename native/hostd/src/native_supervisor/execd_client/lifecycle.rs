use super::{ExecdConnection, ExecdInventoryItem, ExecdStartParams, Value, json, sanitize_env};

fn commit(conn: &ExecdConnection, action: &str, mut payload: Value) -> Result<Value, String> {
    let recovery = conn
        .recovery
        .as_deref()
        .ok_or("Executor custody is unavailable.")?;
    payload["authority"] = json!({
        "rootId":conn.root_id,"rootEpoch":conn.authority.root_epoch,
        "authorityInstanceId":conn.authority.authority_instance_id,
    });
    let result = recovery.commit(action, payload)?;
    let receipt = result.get("receipt").ok_or("Missing custody receipt.")?;
    if receipt.get("contradiction").is_some() {
        return Err("Executor custody evidence conflicts with the journal.".into());
    }
    Ok(receipt.clone())
}

pub(super) fn admit(
    conn: &ExecdConnection,
    operation_id: &str,
    params: &ExecdStartParams,
) -> Result<(u64, String), String> {
    let request = json!({
        "scopeKey":params.scope_key,"command":params.command,"args":params.args,"cwd":params.cwd,
        "env":sanitize_env(&params.env),"cols":params.cols.clamp(1, 32_767),"rows":params.rows.clamp(1, 32_767),
        "mode":params.mode.as_str(),"statusRules":params.status_rules,"autoResponseRules":params.auto_response_rules,
    });
    let digest =
        aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, request.to_string().as_bytes());
    let request_digest: String = digest
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let receipt = commit(
        conn,
        "admitLaunch",
        json!({
            "operationId":operation_id,"scopeKey":params.scope_key,"requestDigest":request_digest,
            "executorInstanceId":conn.identity.executor_instance_id,"openedIncarnation":conn.incarnation,
        }),
    )?;
    if receipt["executionGenerationId"] != operation_id || receipt["scopeKey"] != params.scope_key {
        return Err("Executor launch receipt does not match the request.".into());
    }
    let seq = receipt["operationSeq"]
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or("Invalid executor launch sequence.")?;
    let lease = receipt["leaseId"]
        .as_str()
        .ok_or("Missing executor launch lease.")?;
    uuid::Uuid::parse_str(lease).map_err(|_| "Invalid executor launch lease.")?;
    Ok((seq, lease.to_owned()))
}

pub(super) fn started(
    conn: &ExecdConnection,
    operation_id: &str,
    lease_id: &str,
    pid: u32,
    creation: &str,
    job: &str,
) -> Result<(), String> {
    let receipt = commit(
        conn,
        "recordExecutionStarted",
        json!({
            "operationId":operation_id,"executorInstanceId":conn.identity.executor_instance_id,
            "currentExecutorInstanceId":conn.identity.executor_instance_id,"leaseId":lease_id,
            "pid":pid,"creationTicks":creation,"jobName":job,
        }),
    )?;
    if receipt["changed"] != true {
        return Err("Executor launch is no longer active.".into());
    }
    Ok(())
}

pub(super) fn ambiguous(conn: &ExecdConnection, operation_id: &str) -> Result<(), String> {
    commit(
        conn,
        "markLaunchAmbiguous",
        json!({"operationId":operation_id}),
    )?;
    Ok(())
}

/// Records that the executor running a launch can no longer be reached.
pub(super) fn owner_lost(conn: &ExecdConnection, operation_id: &str) -> Result<(), String> {
    commit(conn, "markOwnerLost", json!({"operationId":operation_id}))?;
    Ok(())
}

pub(super) fn not_admitted(
    conn: &ExecdConnection,
    operation_id: &str,
    lease_id: &str,
    operation_seq: u64,
) -> Result<(), String> {
    commit(
        conn,
        "dispatchRetirement",
        json!({"operationId":operation_id}),
    )?;
    commit(
        conn,
        "recordExecutorNotAdmitted",
        json!({
            "operationId":operation_id,"currentExecutorInstanceId":conn.identity.executor_instance_id,
            "currentExecutorOpenedEpoch":conn.authority.root_epoch,"currentExecutorOpenedIncarnation":conn.incarnation,
            "evidence":{"executorInstanceId":conn.identity.executor_instance_id,"leaseId":lease_id,
                "operationSeq":operation_seq,"launchEffectsFenced":true},
        }),
    )?;
    Ok(())
}

pub(super) fn not_attempted(
    conn: &ExecdConnection,
    operation_id: &str,
    lease_id: &str,
    operation_seq: u64,
) -> Result<(), String> {
    commit(
        conn,
        "dispatchRetirement",
        json!({"operationId":operation_id}),
    )?;
    commit(
        conn,
        "recordSupervisorNotAttempted",
        json!({
            "operationId":operation_id,"currentExecutorInstanceId":conn.identity.executor_instance_id,
            "currentExecutorOpenedEpoch":conn.authority.root_epoch,"currentExecutorOpenedIncarnation":conn.incarnation,
            "evidence":{"executorInstanceId":conn.identity.executor_instance_id,"leaseId":lease_id,
                "operationSeq":operation_seq,"launchEffectsFenced":true},
        }),
    )?;
    Ok(())
}

pub(super) fn retire(
    conn: &ExecdConnection,
    operation_id: &str,
    proof: &Value,
    orphan: Option<(&Value, &Value)>,
) -> Result<bool, String> {
    if [
        "executorConfirmed",
        "kernelEmpty",
        "resourcesJoined",
        "launchEffectsFenced",
    ]
    .iter()
    .any(|key| proof[*key] != true)
        || proof["leaseId"]
            .as_str()
            .is_none_or(|id| uuid::Uuid::parse_str(id).is_err())
        || proof["operationSeq"]
            .as_u64()
            .is_none_or(|seq| !(1..=9_007_199_254_740_991).contains(&seq))
    {
        return Err("Executor retirement proof is incomplete.".into());
    }
    let mut evidence = proof.clone();
    evidence["executorInstanceId"] = json!(conn.identity.executor_instance_id);
    let mut payload = json!({
        "operationId":operation_id,"currentExecutorInstanceId":conn.identity.executor_instance_id,
        "currentExecutorOpenedEpoch":conn.authority.root_epoch,"currentExecutorOpenedIncarnation":conn.incarnation,
        "evidence":evidence,
    });
    if let Some((snapshot, item)) = orphan {
        payload["snapshotId"] = snapshot.clone();
        payload["executionGenerationId"] = item["executionGenerationId"].clone();
        payload["orphan"] = item.clone();
        let receipt = commit(conn, "recordOrphanRetirement", payload)?;
        return Ok(receipt["blocked"] != true);
    }
    commit(
        conn,
        "dispatchRetirement",
        json!({"operationId":operation_id}),
    )?;
    commit(conn, "completeExecutorRetirement", payload)?;
    Ok(true)
}

pub(super) fn prepare_readopt(
    conn: &ExecdConnection,
    operation_id: &str,
    item: &ExecdInventoryItem,
    lease_id: &str,
    stream_id: &str,
    preserved: &str,
    committed: u64,
) -> Result<(u64, Value), String> {
    let recovery = conn
        .recovery
        .as_deref()
        .ok_or("Executor custody is unavailable.")?;
    let claim = recovery.read(
        "claim",
        json!({
            "authority":{"rootId":conn.root_id,"rootEpoch":conn.authority.root_epoch,
                "authorityInstanceId":conn.authority.authority_instance_id},
            "executionGenerationId":item.execution_generation_id,
        }),
    )?;
    if claim["scopeKey"] != item.scope_key
        || claim["executorInstanceId"] != conn.identity.executor_instance_id
        || claim["leaseId"] != item.lease_id
        || claim["pid"] != json!(item.pid)
        || claim["creationTicks"] != json!(item.creation_ticks)
        || claim["jobName"] != json!(item.job_name)
        || claim["state"] != "reconciling"
        || claim["desiredState"] != "run"
    {
        return Err("Executor readoption differs from the durable claim.".into());
    }
    let request = json!({"operationId":operation_id,"executionGenerationId":item.execution_generation_id,
        "leaseId":lease_id,"streamGenerationId":stream_id,"preservedStreamGenerationId":preserved,
        "committedHighWaterByte":committed,"controllerIncarnation":conn.incarnation});
    let digest =
        aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, request.to_string().as_bytes());
    let digest: String = digest
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    commit(
        conn,
        "prepareReAdoption",
        json!({
            "operationId":operation_id,"executionGenerationId":item.execution_generation_id,
            "executorInstanceId":conn.identity.executor_instance_id,"executorStoreId":conn.identity.executor_store_id,
            "leaseId":lease_id,"scopeKey":item.scope_key,"launchDigest":claim["launchDigest"],
            "digest":digest,"controllerIncarnation":conn.incarnation,
        }),
    )?;
    let receipt = commit(
        conn,
        "markReAdoptionDispatching",
        json!({
            "operationId":operation_id,"currentExecutorInstanceId":conn.identity.executor_instance_id,
            "currentExecutorOpenedEpoch":conn.authority.root_epoch,"currentExecutorOpenedIncarnation":conn.incarnation,
            "currentExecutorInventoryRequired":false,
        }),
    )?;
    let seq = receipt["operationSeq"]
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or("Invalid executor readoption sequence.")?;
    let evidence = json!({"rootId":conn.root_id,"rootEpoch":conn.authority.root_epoch,
        "authorityInstanceId":conn.authority.authority_instance_id,
        "executorInstanceId":conn.identity.executor_instance_id,"executorStoreId":conn.identity.executor_store_id,
        "executionGenerationId":item.execution_generation_id,"leaseId":lease_id,"controllerIncarnation":conn.incarnation,
        "pid":item.pid,"creationTicks":item.creation_ticks,"jobName":item.job_name,"operationSeq":seq,
        "executorConfirmed":true,"wasOrphaned":true,"leaseUnexpiredAtCommit":true});
    Ok((seq, evidence))
}

pub(super) fn complete_readopt(
    conn: &ExecdConnection,
    operation_id: &str,
    evidence: &Value,
) -> Result<(), String> {
    let receipt = commit(
        conn,
        "completeReAdoption",
        json!({
            "operationId":operation_id,"currentExecutorInstanceId":conn.identity.executor_instance_id,
            "currentExecutorOpenedEpoch":conn.authority.root_epoch,"currentExecutorOpenedIncarnation":conn.incarnation,
            "currentExecutorInventoryRequired":false,"evidence":evidence,
        }),
    )?;
    if receipt["running"] != true {
        return Err("Executor readoption did not complete.".into());
    }
    Ok(())
}

pub(super) fn ambiguous_readopt(conn: &ExecdConnection, operation_id: &str) -> Result<(), String> {
    commit(
        conn,
        "markReAdoptionAmbiguous",
        json!({"operationId":operation_id}),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{ExecdAuthority, ExecdConnection, ExecdRecovery, ServiceIdentity};
    use super::{not_admitted, not_attempted};
    use serde_json::{Value, json};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use std::sync::{Arc, Mutex};

    #[derive(Debug, Default)]
    struct Journal {
        actions: Mutex<Vec<String>>,
        fail_dispatch: bool,
    }

    impl ExecdRecovery for Journal {
        fn migration_id(&self) -> &str {
            "migration"
        }
        fn bind_store(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn commit(&self, action: &str, _: Value) -> Result<Value, String> {
            super::super::lock_unpoisoned(&self.actions).push(action.to_owned());
            if self.fail_dispatch && action == "dispatchRetirement" {
                return Err("dispatch failed".into());
            }
            Ok(json!({"receipt":{}}))
        }
        fn read(&self, _: &str, _: Value) -> Result<Value, String> {
            unreachable!()
        }
    }

    fn connection(journal: Arc<Journal>) -> ExecdConnection {
        ExecdConnection {
            root_id: "root".into(),
            authority: ExecdAuthority {
                root_id: "root".into(),
                root_epoch: 1,
                authority_instance_id: "authority".into(),
            },
            identity: ServiceIdentity {
                from_service_ready: true,
                executor_instance_id: "executor".into(),
                executor_store_id: "store".into(),
                pid: 1,
                creation_ticks: "1".into(),
                boot_id: "boot".into(),
                highest_accepted_epoch: 1,
                highest_admitted_operation_seq: 0,
                endpoint: "endpoint".into(),
                control_key: [0; 32],
            },
            recovery: Some(journal),
            recovery_receipt: Mutex::new(None),
            incarnation: 1,
            barrier_items: Mutex::new(Vec::new()),
            next_op_seq: AtomicU64::new(1),
            admission_order: Mutex::new(()),
            pipe_custody: AtomicBool::new(false),
            merges_stderr: AtomicBool::new(false),
            tails_stderr: AtomicBool::new(false),
            orphan_reconcile: AtomicBool::new(false),
            queue_budget: Arc::new(tokio::sync::Semaphore::new(
                super::super::MAX_EXECD_QUEUED_BYTES,
            )),
            stop_writer: Default::default(),
            cmd_tx: Mutex::new(None),
            pending_global: Mutex::new(None),
            reconcile_waiters: Mutex::new(HashMap::new()),
            next_reconcile_waiter: AtomicU64::new(1),
            executions: Mutex::new(HashMap::new()),
            retired_acks: Mutex::new(HashMap::new()),
            failed_launches: Mutex::new(HashMap::new()),
            lost: Mutex::new(Vec::new()),
            child: Mutex::new(None),
            worker: Mutex::new(None),
            stopping: AtomicBool::new(false),
            failed: AtomicBool::new(false),
        }
    }

    #[test]
    fn start_requires_a_positive_receipt_from_one_managed_commit() {
        let journal = Arc::new(Journal::default());
        let conn = connection(Arc::clone(&journal));
        assert!(super::started(&conn, "operation", "lease", 1, "123", "job").is_err());
        assert_eq!(
            *super::super::lock_unpoisoned(&journal.actions),
            ["recordExecutionStarted"]
        );
    }

    #[test]
    fn refusal_and_no_attempt_dispatch_retirement_before_recording_outcome() -> Result<(), String> {
        for (supervisor, expected) in [
            (false, "recordExecutorNotAdmitted"),
            (true, "recordSupervisorNotAttempted"),
        ] {
            let journal = Arc::new(Journal::default());
            let conn = connection(Arc::clone(&journal));
            let record = if supervisor {
                not_attempted
            } else {
                not_admitted
            };
            record(&conn, "operation", "lease", 1)?;
            assert_eq!(
                *super::super::lock_unpoisoned(&journal.actions),
                ["dispatchRetirement", expected]
            );

            let journal = Arc::new(Journal {
                fail_dispatch: true,
                ..Journal::default()
            });
            let conn = connection(Arc::clone(&journal));
            assert!(record(&conn, "operation", "lease", 1).is_err());
            assert_eq!(
                *super::super::lock_unpoisoned(&journal.actions),
                ["dispatchRetirement"]
            );
        }
        Ok(())
    }
}
