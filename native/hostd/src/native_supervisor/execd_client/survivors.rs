//! Terminal processes the executor still holds from an earlier host: live ones
//! to attach again, and ended ones whose last output is not saved yet.

use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Condvar, Mutex, OnceLock, mpsc};
use std::time::Instant;

use serde_json::{Value, json};
use tokio::sync::Semaphore;
use uuid::Uuid;

use super::reconnect::connection;
use super::{
    CONTROL_REQUEST_TIMEOUT, ClientBackend, ExecdClient, ExecdConnection, ExecdExecutionHandle,
    ExecdInventoryItem, ExecdManagedExecution, ExecdOutputChunk, ExecdReadopted,
    ExecutionCallbacks, ExecutionSlot, MAX_EXECD_EXECUTION_INPUT_BYTES, StartMode, lock_unpoisoned,
    recovery,
};

/// Well above what the executor retains for one execution.
const MAX_ENDED_OUTPUT_BYTES: u64 = 8 * 1024 * 1024;

/// An execution listed by the inventory taken when this host connected.
pub struct Survivor {
    item: ExecdInventoryItem,
    /// The unsaved byte range of an ended execution.
    ended: Option<(u64, u64)>,
}

impl Survivor {
    pub fn scope_key(&self) -> &str {
        &self.item.scope_key
    }

    pub fn execution_generation_id(&self) -> &str {
        &self.item.execution_generation_id
    }

    /// The byte range of output an ended execution still holds. `None` while
    /// the process runs.
    pub fn unsaved_output(&self) -> Option<(u64, u64)> {
        self.ended
    }
}

fn parse(item: &Value) -> Option<ExecdInventoryItem> {
    let mut item = item.clone();
    item.as_object_mut()?.remove("outputDisposition");
    serde_json::from_value(item).ok()
}

impl ExecdClient {
    pub(super) fn managed_connection(&self) -> Option<Arc<ExecdConnection>> {
        let ClientBackend::Execd(current) = &self.backend else {
            return None;
        };
        Some(connection(current)).filter(|conn| conn.recovery.is_some())
    }

    /// The root id that committed output of this executor is recorded under.
    pub fn custody_root_id(&self) -> Option<String> {
        self.managed_connection().map(|conn| conn.root_id.clone())
    }

    /// Only the newest launch of each scope is listed: output of an older one
    /// no longer belongs to what the scope holds now.
    pub fn survivors(&self) -> Vec<Survivor> {
        let Some(conn) = self.managed_connection() else {
            return Vec::new();
        };
        let guard = lock_unpoisoned(&conn.recovery_receipt);
        let Some(state) = guard.as_ref() else {
            return Vec::new();
        };
        let newest = |item: &ExecdInventoryItem| {
            state.latest.get(&item.scope_key) == Some(&item.operation_seq)
        };
        let live = state.orphans.values().filter_map(|value| {
            let item = parse(value).filter(|item| item.state == "orphaned" && newest(item))?;
            Some(Survivor { item, ended: None })
        });
        let ended = state.finals.values().filter_map(|value| {
            let item = parse(value).filter(|item| item.state == "retired" && newest(item))?;
            let range = (item.final_from_byte?, item.final_to_byte?);
            Some(Survivor {
                item,
                ended: Some(range).filter(|(from, to)| from <= to),
            })
            .filter(|survivor| survivor.ended.is_some())
        });
        live.chain(ended).collect()
    }

    /// Takes back a running execution. Fails, leaving it to its lease, when the
    /// durable claim does not describe exactly this process.
    pub fn reattach(
        &self,
        survivor: &Survivor,
        committed_high_water_byte: u64,
        preserved_stream_generation_id: Option<&str>,
        callbacks: ExecutionCallbacks,
    ) -> Result<(ExecdReadopted, Arc<ExecdExecutionHandle>), String> {
        if survivor.ended.is_some() {
            return Err("The execution already ended.".into());
        }
        let reattached = self.readopt(
            &survivor.item,
            committed_high_water_byte,
            preserved_stream_generation_id,
            callbacks,
        )?;
        // Its end arrives as a retirement from here on, not as an orphan's.
        if let Some(conn) = self.managed_connection()
            && let Some(state) = lock_unpoisoned(&conn.recovery_receipt).as_mut()
        {
            state.orphans.remove(survivor.execution_generation_id());
        }
        Ok(reattached)
    }

    /// Reads an ended execution's output from `from` to its end. The executor
    /// keeps it until `send_output_ack` covers the end.
    pub fn read_ended_output(&self, survivor: &Survivor, from: u64) -> Result<Vec<u8>, String> {
        let (first, to) = survivor.ended.ok_or("The execution has not ended.")?;
        let from = from.clamp(first, to);
        if to - from > MAX_ENDED_OUTPUT_BYTES {
            return Err("The retained output is larger than an executor keeps.".into());
        }
        let conn = self
            .managed_connection()
            .ok_or("Executor custody is unavailable.")?;
        let item = &survivor.item;
        let claim = conn
            .recovery
            .as_deref()
            .ok_or("Executor custody is unavailable.")?
            .read(
                "claim",
                json!({"authority":recovery::authority(&conn),
                    "executionGenerationId":item.execution_generation_id}),
            )?;
        if claim["scopeKey"] != item.scope_key
            || claim["executorInstanceId"] != conn.identity.executor_instance_id
            || claim["leaseId"] != item.lease_id
            || claim["state"] != "retired"
        {
            return Err("The ended execution differs from the durable claim.".into());
        }

        let managed = Arc::new(ExecdManagedExecution {
            client: Arc::clone(&conn),
            operation_id: item.operation_id.clone(),
            operation_seq: item.operation_seq,
            execution_generation_id: item.execution_generation_id.clone(),
            lease_id: item.lease_id.clone(),
            stream_generation_id: Uuid::new_v4().to_string(),
            preserved_stream: None,
            readopt_operation: None,
            readopt_evidence: None,
            readopted_stream: OnceLock::new(),
            scope_key: item.scope_key.clone(),
            mode: StartMode::Pty,
            pid: AtomicU64::new(0),
            next_input_seq: Mutex::new(1),
            input_budget: Arc::new(Semaphore::new(MAX_EXECD_EXECUTION_INPUT_BYTES)),
            acknowledged: AtomicU64::new(0),
            exited: AtomicBool::new(true),
            retired: AtomicBool::new(true),
            close_requested: AtomicBool::new(false),
            retired_cv: (Mutex::new(Some(true)), Condvar::new()),
            stderr: None,
        });
        let (tx, rx) = mpsc::sync_channel::<Result<Vec<u8>, String>>(1);
        let closed = tx.clone();
        let collected = Mutex::new((Vec::new(), from));
        let callbacks = ExecutionCallbacks::new(
            move |chunk: ExecdOutputChunk<'_>| {
                let mut collected = lock_unpoisoned(&collected);
                let (bytes, cursor) = &mut *collected;
                if chunk.from_byte != *cursor
                    || chunk.to_byte > to
                    || chunk.to_byte.checked_sub(chunk.from_byte) != Some(chunk.data.len() as u64)
                {
                    let _ = tx.try_send(Err("The retained output is not contiguous.".into()));
                    return;
                }
                bytes.extend_from_slice(chunk.data);
                *cursor = chunk.to_byte;
                if *cursor == to {
                    let _ = tx.try_send(Ok(std::mem::take(bytes)));
                }
            },
            move |_| {
                let _ = closed.try_send(Err("Executor service connection is closed.".into()));
            },
        );
        let key = item.execution_generation_id.to_ascii_lowercase();
        {
            let mut executions = lock_unpoisoned(&conn.executions);
            if executions.contains_key(&key) {
                return Err("Execution generation is already tracked.".into());
            }
            executions.insert(
                key.clone(),
                ExecutionSlot {
                    // Never renewed: there is no process behind it.
                    admitted: false,
                    execution: Arc::clone(&managed),
                    callbacks,
                    start_waiter: None,
                    readopt_waiter: None,
                    output_cursor: from,
                },
            );
        }
        let result = if from == to {
            Ok(Vec::new())
        } else {
            let mut frame = managed.execution_fields();
            frame["type"] = json!("collect-final");
            frame["committedHighWaterByte"] = json!(from);
            conn.send_json_line(&frame).and_then(|()| {
                rx.recv_timeout(CONTROL_REQUEST_TIMEOUT)
                    .map_err(|_| "Timed out reading retained output.".to_owned())?
            })
        };
        // Atomic with send_output_ack's active then retired lookup.
        let mut executions = lock_unpoisoned(&conn.executions);
        executions.remove(&key);
        if result.is_ok() {
            lock_unpoisoned(&conn.retired_acks)
                .insert(key, (managed.execution_fields(), to, Instant::now()));
        }
        drop(executions);
        result
    }
}
