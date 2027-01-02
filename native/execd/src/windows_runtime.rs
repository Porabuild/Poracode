//! Root-scoped service: one durable writer and multiplexed ConPTY controllers.
pub(crate) mod execution;
mod input;
mod job_capture;
pub(crate) mod pty;
mod retention;
mod security;
mod transport;
mod workers;

use crate::protocol::{
    Action, Authority, Execution, Identity, Request, encode_control_frame, encode_output_frame,
    framing, v3,
};
use crate::recovery::{RecoverySnapshot, SnapshotBinding};
use crate::stderr_tail::reply_fields;
use crate::store::{FinalDisposition, Readoption, Record, Store, StoreOpenError};
use crate::terminal_events::{TerminalOsc, TerminalRules, live_frames};
use execution::{Controller, Event, EventKind};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use transport::{Evidence, PipeEvent, TransportState};
use uuid::Uuid;
use workers::{Control, WriteItem, join_finished, pipe_writer_thread};

const DRAIN_LIMIT: Duration = Duration::from_secs(5);
const CLASSIFY_WAIT_BUDGET: Duration = Duration::from_secs(15);
const IDLE_RECONNECT_GRACE: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(5);
const MAX_DEFERRED_ACTIONS: usize = 4096;
const MAX_DEFERRED_REFUSALS: usize = 4096;
const NOT_ADMITTED_DETAIL: &str = "terminal launch not admitted";

fn merge(mut base: Value, other: Value) -> Value {
    if let (Some(a), Some(b)) = (base.as_object_mut(), other.as_object()) {
        a.extend(b.clone());
    }
    base
}
fn queue(
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    kind: &str,
    fields: Value,
) -> Result<(), ()> {
    if pending.len() >= 16 {
        return Err(());
    }
    let completion = if kind == "retired" || (kind == "error" && fields["code"] == "retirement") {
        Some(
            fields["executionGenerationId"]
                .as_str()
                .ok_or(())?
                .to_owned(),
        )
    } else {
        None
    };
    let bytes = encode_control_frame(identity, framing(), kind, fields)?;
    pending.push_back(if let Some(id) = completion {
        WriteItem::Completion(bytes, id)
    } else {
        WriteItem::Frame(bytes)
    });
    Ok(())
}
/// Only the live output path can trigger status and response events.
/// The retained replay queue must remain byte-only.
struct LiveTerminal {
    decoder: poracode_terminal::Utf8StreamDecoder,
    osc: TerminalOsc,
    rules: TerminalRules,
    next: u64,
}

impl LiveTerminal {
    fn new(rules: crate::protocol::StartRules) -> Self {
        Self {
            decoder: poracode_terminal::Utf8StreamDecoder::new(),
            osc: TerminalOsc::new(),
            rules: TerminalRules::new(rules),
            next: 0,
        }
    }

    fn queue(
        &mut self,
        pending: &mut VecDeque<WriteItem>,
        identity: &Identity,
        execution: &Execution,
        from: u64,
        data: &[u8],
    ) -> Result<(), ()> {
        if from != self.next {
            // Orphaned bytes are retained without live events. Never join an
            // incomplete code point or escape sequence across that gap.
            self.decoder = poracode_terminal::Utf8StreamDecoder::new();
            self.osc = TerminalOsc::new();
            self.rules.reset_status();
        }
        self.next = from + data.len() as u64;
        let scanned = self.osc.scan(&self.decoder.push(data));
        let control = self.osc.frame(identity, execution, &scanned.events);
        let (status, response) = self.rules.evaluate(&scanned.text);
        let output = encode_output_frame(identity, framing(), execution, from, data)?;
        let frames = live_frames(
            identity,
            framing(),
            execution,
            control,
            output,
            status.as_ref(),
            response.as_ref(),
        );
        if pending.len() + frames.iter().flatten().count() > 16 {
            return Err(());
        }
        pending.extend(frames.into_iter().flatten().map(WriteItem::Frame));
        Ok(())
    }
}

fn queue_output(
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    framing: crate::protocol::Framing,
    execution: &Execution,
    from: u64,
    data: &[u8],
) -> Result<(), ()> {
    if pending.len() >= 16 {
        return Err(());
    }
    let bytes = encode_output_frame(identity, framing, execution, from, data)?;
    pending.push_back(WriteItem::Frame(bytes));
    Ok(())
}
fn stop_all(controllers: &HashMap<String, Controller>) {
    for controller in controllers.values() {
        controller.gate.stop();
    }
}
fn reject_start(
    pending: &mut VecDeque<WriteItem>,
    deferred: &mut VecDeque<(Execution, &'static str)>,
    identity: &Identity,
    execution: &Execution,
    detail: &'static str,
) -> Result<(), ()> {
    if pending.len() >= 16 || !deferred.is_empty() {
        if deferred.len() >= MAX_DEFERRED_REFUSALS {
            return Err(());
        }
        deferred.push_back((execution.clone(), detail));
        return Ok(());
    }
    queue(
        pending,
        identity,
        "error",
        merge(execution.fields(), json!({"code":"launch","detail":detail})),
    )
}
fn same_execution(a: &Execution, b: &Execution) -> bool {
    a.operation_seq == b.operation_seq
        && a.operation_id.eq_ignore_ascii_case(&b.operation_id)
        && a.generation_id.eq_ignore_ascii_case(&b.generation_id)
        && a.lease_id.eq_ignore_ascii_case(&b.lease_id)
}
fn same_launch(a: &Execution, b: &Execution) -> bool {
    a.operation_seq == b.operation_seq
        && a.operation_id.eq_ignore_ascii_case(&b.operation_id)
        && a.generation_id.eq_ignore_ascii_case(&b.generation_id)
}
fn same_live(a: &Execution, b: &Execution) -> bool {
    same_execution(a, b) && a.stream_id.eq_ignore_ascii_case(&b.stream_id)
}
fn reject_control(
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    execution: &Execution,
) -> Result<(), ()> {
    use std::io::Write;
    let _ = writeln!(
        std::io::stderr().lock(),
        "executor: stale execution control rejected"
    );
    if pending.len() >= 16 {
        return Ok(());
    }
    queue(
        pending,
        identity,
        "error",
        merge(
            execution.fields(),
            json!({"code":"control","detail":"stale execution control"}),
        ),
    )
}
fn overlaps(a: &Execution, b: &Execution) -> bool {
    a.operation_seq == b.operation_seq
        || a.operation_id.eq_ignore_ascii_case(&b.operation_id)
        || a.generation_id.eq_ignore_ascii_case(&b.generation_id)
        || a.lease_id.eq_ignore_ascii_case(&b.lease_id)
}
struct DeferredStart {
    event: Control,
    actions: VecDeque<Control>,
    input_bytes: usize,
    canceled: bool,
}
struct Replay {
    execution: Execution,
    position: u64,
    /// The fixed snapshot end: the retained end at re-adoption time. Output
    /// past this position flows live through the controller's emit path, so
    /// replaying beyond it would duplicate those bytes.
    end: u64,
}
/// An exited execution's final output held under acknowledgement discipline
/// (decision 7): the bytes survive retirement until the host has committed
/// them, so a reconnecting host collects the tail byte-exactly instead of
/// losing everything past its last acknowledgement.
struct FinalRecord {
    execution: Execution,
    output: retention::RetainedOutput,
}

// Controller output keeps its own backpressure budget. Coalesce wakeups so a
// busy terminal cannot fill the pipe command queue with notifications.
#[derive(Clone)]
struct ControllerEvents {
    queue: mpsc::SyncSender<Event>,
    wake: mpsc::SyncSender<PipeEvent>,
    wake_pending: Arc<AtomicBool>,
}

impl ControllerEvents {
    fn notify(&self) {
        if !self.wake_pending.swap(true, Ordering::AcqRel) {
            let _ = self.wake.try_send(PipeEvent::Wake);
        }
    }
}

fn orphan(controllers: &mut HashMap<String, Controller>, replays: &mut VecDeque<Replay>) {
    // In-flight replays die with the connection; the bytes stay retained
    // and replay afresh from the host's high-water at the next re-adoption.
    replays.clear();
    for controller in controllers.values_mut() {
        controller.paused.store(false, Ordering::Release);
        if !controller.orphaned
            && (controller.finished.is_none()
                || crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION)
        {
            let mut state = controller
                .retention
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if !state.orphaned {
                let disconnect = controller.output_cursor.load(Ordering::Acquire);
                if let Some(retained) = state.retained.as_mut() {
                    retained.disconnect_byte = disconnect;
                }
                state.orphaned = true;
            }
            controller.orphaned = true;
        }
        controller.gate.wake();
    }
}

fn inventory(
    store: &Store,
    controllers: &HashMap<String, Controller>,
    finals: &HashMap<String, FinalRecord>,
) -> Result<Value, ()> {
    let mut inventory = store.inventory()?;
    let items = inventory["items"].as_array_mut().ok_or(())?;
    for item in items {
        let Some(id) = item["executionGenerationId"].as_str().map(str::to_owned) else {
            return Err(());
        };
        if let Some(controller) = controllers.get(&id.to_ascii_lowercase()) {
            let remaining = controller
                .lease_deadline
                .saturating_duration_since(Instant::now())
                .as_millis();
            item["remainingLeaseMs"] =
                json!(remaining.min(u128::from(crate::protocol::MAX_SAFE_INTEGER)) as u64);
            if controller.orphaned
                && controller
                    .retention
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .retained
                    .is_some()
                && item["state"] == "running"
            {
                item["state"] = json!("orphaned");
            }
        }
        // Final records report their retained byte range so the host knows
        // the tail is still collectable; the range disappears when its
        // acknowledgement completes and the record releases.
        if let Some(record) = finals.get(&id.to_ascii_lowercase()) {
            item["finalFromByte"] = json!(record.output.from);
            item["finalToByte"] = json!(record.output.to);
        }
    }
    Ok(inventory)
}
fn recovery_item(
    item: &mut Value,
    store: &Store,
    controllers: &HashMap<String, Controller>,
    at: Instant,
) -> Result<(), ()> {
    let id = item["executionGenerationId"].as_str().ok_or(())?.to_owned();
    if let Some(controller) = controllers.get(&id.to_ascii_lowercase()) {
        item["remainingLeaseMs"] = json!(
            controller
                .lease_deadline
                .saturating_duration_since(at)
                .as_millis()
                .min(u128::from(crate::protocol::MAX_SAFE_INTEGER)) as u64
        );
        if controller.orphaned && item["state"] == "running" {
            item["state"] = json!("orphaned");
        }
    }
    let disposition = match store.final_disposition(&id)? {
        FinalDisposition::Unknown => "unknown",
        FinalDisposition::Acknowledged => "acknowledged",
        FinalDisposition::Gap => "gap",
        FinalDisposition::Pending(from, to) => {
            item["finalFromByte"] = json!(from);
            item["finalToByte"] = json!(to);
            "pending"
        }
    };
    item["outputDisposition"] = json!(disposition);
    Ok(())
}

fn queue_recovery(
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    authority: &Authority,
    frame: Value,
) -> Result<(), ()> {
    let kind = frame["type"].as_str().ok_or(())?.to_owned();
    queue(pending, identity, &kind, merge(authority.fields(), frame))
}

fn classify(store: &Store, local_unresolved: &HashSet<String>) -> Result<(), ()> {
    let wait_budget = Instant::now() + CLASSIFY_WAIT_BUDGET;
    let paged = crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION;
    let mut after = 0;
    loop {
        let records = if paged {
            store.unsettled_page(after, 128)?
        } else {
            store.records()?
        };
        if records.is_empty() {
            return Ok(());
        }
        for record in records {
            after = record.execution.operation_seq;
            if matches!(record.state.as_str(), "retired" | "not-admitted")
                || local_unresolved.contains(&record.execution.generation_id.to_ascii_lowercase())
            {
                continue;
            }
            let wait_deadline = crate::reconcile_decision::classify_record_wait_deadline(
                Instant::now(),
                wait_budget,
                DRAIN_LIMIT,
            );
            if pty::reconcile_for_classify(&record, &store.session, wait_deadline).is_ok() {
                store.transition(&record.execution.generation_id, "retired", None, true, None)?;
            } else if record.state != "unresolved" {
                store.transition(
                    &record.execution.generation_id,
                    "unresolved",
                    None,
                    false,
                    Some("kernel identity unresolved"),
                )?;
            }
        }
        if !paged {
            return Ok(());
        }
    }
}
fn orphan_identity_fields(
    operation_id: &str,
    operation_seq: u64,
    generation_id: &str,
    lease_id: &str,
) -> Value {
    json!({
        "operationId": operation_id,
        "operationSeq": operation_seq,
        "executionGenerationId": generation_id,
        "leaseId": lease_id,
    })
}

fn queue_orphan_retired(
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    operation_id: &str,
    operation_seq: u64,
    generation_id: &str,
    lease_id: &str,
) -> Result<(), ()> {
    let fields = merge(
        orphan_identity_fields(operation_id, operation_seq, generation_id, lease_id),
        json!({"proof":{
            "executorConfirmed":true,"kernelEmpty":true,
            "resourcesJoined":true,"launchEffectsFenced":true
        }}),
    );
    queue(pending, identity, "orphan-retired", fields)
}

fn queue_reconcile_unresolved(
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    operation_id: &str,
    operation_seq: u64,
    generation_id: &str,
    lease_id: &str,
    state: &str,
) -> Result<(), ()> {
    let fields = merge(
        orphan_identity_fields(operation_id, operation_seq, generation_id, lease_id),
        json!({"state": state}),
    );
    queue(pending, identity, "reconcile-unresolved", fields)
}

fn same_orphan_identity(
    execution: &Execution,
    operation_id: &str,
    operation_seq: u64,
    generation_id: &str,
    lease_id: &str,
) -> bool {
    execution.operation_seq == operation_seq
        && execution.operation_id.eq_ignore_ascii_case(operation_id)
        && execution.generation_id.eq_ignore_ascii_case(generation_id)
        && execution.lease_id.eq_ignore_ascii_case(lease_id)
}

fn finish_execution(
    store: &Store,
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    execution: &Execution,
    retired: bool,
    ending: bool,
    orphaned: bool,
) -> Result<(), ()> {
    let v6 = crate::protocol::protocol_version() == crate::protocol::INVENTORY_PROTOCOL_VERSION;
    if retired {
        store.transition(&execution.generation_id, "retired", None, true, None)?;
        if !ending && (!orphaned || v6) {
            let fields = if v6 {
                merge(
                    execution.fields(),
                    json!({"proof":{
                        "executorConfirmed":true,"kernelEmpty":true,
                        "resourcesJoined":true,"launchEffectsFenced":true
                    }}),
                )
            } else {
                execution.fields()
            };
            let kind = if orphaned {
                "orphan-retired"
            } else {
                "retired"
            };
            queue(pending, identity, kind, fields)?;
        }
    } else {
        store.transition(
            &execution.generation_id,
            "unresolved",
            None,
            false,
            Some("retirement unconfirmed"),
        )?;
        if !ending && !orphaned {
            queue(
                pending,
                identity,
                "error",
                merge(
                    execution.fields(),
                    json!({"code":"retirement","detail":"retirement unconfirmed"}),
                ),
            )?;
        } else if !ending && orphaned && v6 {
            queue_reconcile_unresolved(
                pending,
                identity,
                &execution.operation_id,
                execution.operation_seq,
                &execution.generation_id,
                &execution.lease_id,
                "unresolved",
            )?;
        }
    }
    Ok(())
}

pub fn serve(provisioning: v3::Provisioning, path: PathBuf) -> bool {
    let instance = provisioning.executor_instance_id.clone();
    let Ok(identity) = Identity::new(provisioning.root_id.clone()) else {
        return false;
    };
    let boot = Uuid::new_v4().to_string();
    let Ok(creation) = pty::service_creation_time() else {
        return false;
    };
    let initialize = || -> Result<Store, StoreOpenError> {
        let session = pty::session_identity()?;
        let store = if let Some(migration) = provisioning.migration_id.as_deref() {
            Store::open_v6(
                &path,
                &identity.root_id,
                provisioning.create,
                &instance,
                &boot,
                (std::process::id(), &creation),
                &session,
                migration,
            )?
        } else {
            Store::open(
                &path,
                &identity.root_id,
                provisioning.create,
                &instance,
                &boot,
                (std::process::id(), &creation),
                &session,
            )?
        };
        for (prior, pid, ticks, prior_session) in store.unclosed_instances(&instance)? {
            if pty::service_identity_live(pid, &ticks, &prior_session, &session)? {
                return Err(StoreOpenError::Invalid);
            }
            store.close_instance(&prior)?;
        }
        Ok(store)
    };
    let mut store = match initialize() {
        Ok(store) => store,
        Err(error) => {
            let detail = match error {
                StoreOpenError::Busy => "executor store busy",
                StoreOpenError::Invalid => "executor store unavailable",
            };
            let frame = identity.frame("error", json!({"code":"control","detail":detail}));
            use std::io::Write;
            let _ = writeln!(std::io::stdout().lock(), "{frame}");
            return false;
        }
    };
    if store.enable_readoption().is_err() || store.bind_incarnation_instance(&instance).is_err() {
        return false;
    }
    let Ok(security) = security::PipeSecurity::new() else {
        return false;
    };
    let Ok(first_pipe) = security.create(&provisioning.endpoint, true) else {
        return false;
    };
    let active_connection = Arc::new(AtomicU64::new(0));
    let evidence = Arc::new(Mutex::new(Evidence {
        store_id: store.store_id.clone(),
        boot_id: boot.clone(),
        creation_ticks: creation.clone(),
        highest_epoch: store.highest_epoch,
        highest_incarnation: store.highest_incarnation,
        authority: store.authority.clone(),
        highest_seq: store.highest_seq,
    }));
    let provisioning = Arc::new(provisioning);
    let authorization_gate = Arc::new(Mutex::new(()));
    let output_fence = Arc::new(Mutex::new(()));
    let listener_stop = Arc::new(AtomicBool::new(false));
    let Ok(listener_cancel) = transport::CancelEvent::new() else {
        return false;
    };
    let active_cancel = Arc::new(Mutex::new(None));
    let (pipe_tx, pipe_rx) = mpsc::sync_channel(64);
    let transport = TransportState {
        provisioning: provisioning.clone(),
        evidence: evidence.clone(),
        handshakes: Arc::new(Mutex::new(security::Handshakes::default())),
        active: active_connection.clone(),
        authorization_gate: authorization_gate.clone(),
        output_fence: output_fence.clone(),
        stopping: listener_stop.clone(),
        listener_cancel: listener_cancel.clone(),
        active_cancel,
        events: pipe_tx.clone(),
    };
    let mut listener = Some(transport::listen(security, first_pipe, transport));
    let mut writer_failed = Arc::new(AtomicBool::new(false));
    let mut writer_done = Arc::new(AtomicBool::new(false));
    let mut writer_stop = Arc::new(AtomicBool::new(false));
    let mut write_tx = None;
    let (_, mut completion_rx) = mpsc::channel::<String>();
    let mut writer = None;
    let (event_queue, events_rx) = mpsc::sync_channel::<Event>(16);
    let events_tx = ControllerEvents {
        queue: event_queue,
        wake: pipe_tx.clone(),
        wake_pending: Arc::new(AtomicBool::new(false)),
    };
    let mut pending = VecDeque::new();
    let mut ready = identity.frame("service-ready", json!({"executorVersion":env!("CARGO_PKG_VERSION"),
        "protocolVersion":provisioning.protocol_version,"platform":crate::platform(),"arch":crate::arch(),"pid":std::process::id(),"creationTicks":creation,
        "bootId":boot,"executorInstanceId":instance,"executorStoreId":store.store_id,
        "highestAcceptedEpoch":store.highest_epoch,"highestAdmittedOperationSeq":store.highest_seq,
        "capabilities":v3::capabilities(provisioning.protocol_version)}));
    if let Some(id) = &provisioning.migration_id {
        ready["migrationId"] = json!(id);
    }
    {
        use std::io::Write;
        if writeln!(std::io::stdout().lock(), "{ready}").is_err() {
            return false;
        }
    }
    let mut controllers = HashMap::<String, Controller>::new();
    let mut finals = HashMap::<String, FinalRecord>::new();
    let mut current_connection = None;
    let mut current_io_cancel: Option<transport::CancelEvent> = None;
    let mut offered_incarnation = 0;
    let mut incoming = VecDeque::<Control>::new();
    let retention_budget = Arc::new(Mutex::new(retention::RetentionBudget::default()));
    let mut replays = VecDeque::<Replay>::new();
    let mut deferred_starts = VecDeque::<DeferredStart>::new();
    let mut deferred_refusals = VecDeque::<(Execution, &'static str)>::new();
    let mut ready_actions = VecDeque::new();
    let mut held_control = None;
    let mut forced_starts = 0;
    let mut pending_completions = HashMap::<String, Option<Instant>>::new();
    let mut local_unresolved = HashSet::new();
    let mut unjoined_workers = false;
    let mut offered: Option<Authority> = None;
    let mut active: Option<Authority> = None;
    let mut barrier_sent = false;
    let mut recovery: Option<RecoverySnapshot> = None;
    let mut recovery_at = Instant::now();
    let mut recovery_deadline: Option<Instant> = None;
    let mut ending = false;
    let mut shutdown_reply = false;
    let mut fatal = false;
    let mut abort_writer = false;
    let mut deadline: Option<Instant> = None;
    let mut finished_writing = false;
    let mut received_pipe_event = None;

    loop {
        if recovery_deadline.is_some_and(|at| Instant::now() >= at) {
            let _gate = authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
            let _fence = output_fence.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(id) = current_connection {
                let _ =
                    active_connection.compare_exchange(id, 0, Ordering::AcqRel, Ordering::Acquire);
            }
            if let Some(cancel) = &current_io_cancel {
                cancel.signal();
            }
            recovery_deadline = None;
        }
        if !ending && listener_stop.load(Ordering::Acquire) {
            ending = true;
            fatal = true;
            active = None;
            stop_all(&controllers);
            deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
        }
        if !ending
            && current_connection.is_some_and(|id| active_connection.load(Ordering::Acquire) != id)
        {
            orphan(&mut controllers, &mut replays);
            current_connection = None;
            active = None;
            offered = None;
            barrier_sent = false;
            recovery = None;
            recovery_deadline = None;
            pending.clear();
            incoming.clear();
            deferred_starts.clear();
            deferred_refusals.clear();
            ready_actions.clear();
            held_control = None;
            forced_starts = 0;
            pending_completions.clear();
            writer_stop.store(true, Ordering::Release);
            if let Some(cancel) = current_io_cancel.take() {
                cancel.signal();
            }
            write_tx = None;
            writer = None;
            abort_writer = false;
            deadline = None;
        }
        for _ in 0..16 {
            if incoming.len() >= 16 {
                break;
            }
            let Some(event) = received_pipe_event
                .take()
                .or_else(|| pipe_rx.try_recv().ok())
            else {
                break;
            };
            match event {
                PipeEvent::Connected {
                    id,
                    authority,
                    incarnation,
                    output,
                } if active_connection.load(Ordering::Acquire) == id => {
                    current_connection = Some(id);
                    current_io_cancel = Some(output.cancel_event());
                    offered = Some(authority);
                    offered_incarnation = incarnation;
                    barrier_sent = false;
                    let (tx, rx) = mpsc::sync_channel(8);
                    write_tx = Some(tx);
                    let (completion_tx, rx_completions) = mpsc::channel();
                    completion_rx = rx_completions;
                    writer_failed = Arc::new(AtomicBool::new(false));
                    writer_done = Arc::new(AtomicBool::new(false));
                    writer_stop = Arc::new(AtomicBool::new(false));
                    writer = Some(pipe_writer_thread(
                        output,
                        rx,
                        writer_failed.clone(),
                        writer_done.clone(),
                        writer_stop.clone(),
                        completion_tx.clone(),
                        pipe_tx.clone(),
                    ));
                }
                PipeEvent::Request { id, request }
                    if current_connection == Some(id)
                        && active_connection.load(Ordering::Acquire) == id =>
                {
                    incoming.push_back(Control::Request(Box::new((*request).into())));
                }
                PipeEvent::Disconnected { id } if current_connection == Some(id) => {
                    let _fence = output_fence.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = active_connection.compare_exchange(
                        id,
                        0,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    );
                }
                PipeEvent::Protocol { id }
                    if current_connection == Some(id)
                        && active_connection.load(Ordering::Acquire) == id =>
                {
                    incoming.push_back(Control::Protocol);
                }
                _ => (),
            }
        }
        {
            let mut snapshot = evidence.lock().unwrap_or_else(|e| e.into_inner());
            snapshot.highest_epoch = store.highest_epoch;
            snapshot.highest_incarnation = store.highest_incarnation;
            snapshot.authority = store.authority.clone();
            snapshot.highest_seq = store.highest_seq;
        }
        let mut expiry_failed = false;
        for controller in controllers.values_mut() {
            if controller.close_deadline.is_none() && Instant::now() >= controller.lease_deadline {
                if recovery.is_some()
                    && crate::protocol::protocol_version()
                        == crate::protocol::INVENTORY_PROTOCOL_VERSION
                    && store.bump_inventory_revision().is_err()
                {
                    expiry_failed = true;
                }
                if crate::protocol::protocol_version()
                    != crate::protocol::INVENTORY_PROTOCOL_VERSION
                    && let Some(mut output) = controller
                        .retention
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .retained
                        .take()
                {
                    let mut budget = retention_budget.lock().unwrap_or_else(|e| e.into_inner());
                    output.acknowledge(output.to, &mut budget);
                    drop(budget);
                    workers::notify_output_workers();
                }
                if controller.started
                    && store
                        .transition(
                            &controller.execution.generation_id,
                            "retiring",
                            None,
                            false,
                            None,
                        )
                        .is_err()
                {
                    expiry_failed = true;
                }
                controller.gate.stop();
                controller.close_deadline =
                    Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
            }
        }
        if expiry_failed && !ending {
            fatal = true;
            ending = true;
            stop_all(&controllers);
            deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
        }
        while let Ok(id) = completion_rx.try_recv() {
            pending_completions.remove(&id.to_ascii_lowercase());
        }
        let completion_timed_out = pending_completions
            .values()
            .any(|deadline| deadline.is_some_and(|t| Instant::now() >= t));
        let close_timed_out = controllers.values().any(|controller| {
            controller
                .close_deadline
                .is_some_and(|t| Instant::now() >= t)
        });
        if !ending && (completion_timed_out || close_timed_out) {
            // A blocked writer can also prevent the controller's Finished event
            // from being drained, so no completion deadline exists yet.
            abort_writer = completion_timed_out || pending.len() >= 8;
            for controller in controllers.values().filter(|controller| {
                controller
                    .close_deadline
                    .is_some_and(|t| Instant::now() >= t)
            }) {
                if store
                    .transition(
                        &controller.execution.generation_id,
                        "unresolved",
                        None,
                        false,
                        Some("retirement deadline exceeded"),
                    )
                    .is_ok()
                {
                    let _ = queue(
                        &mut pending,
                        &identity,
                        "error",
                        merge(
                            controller.execution.fields(),
                            json!({"code":"retirement","detail":"retirement deadline exceeded"}),
                        ),
                    );
                }
            }
            ending = true;
            fatal = true;
            active = None;
            stop_all(&controllers);
            let drain_deadline = Instant::now() + Duration::from_secs(2);
            deadline = Some(deadline.map_or(drain_deadline, |current| current.min(drain_deadline)));
        }
        if writer_failed.load(Ordering::Acquire)
            && !ending
            && let Some(id) = current_connection
        {
            let _fence = output_fence.lock().unwrap_or_else(|e| e.into_inner());
            let _ = active_connection.compare_exchange(id, 0, Ordering::AcqRel, Ordering::Acquire);
        }
        if abort_writer {
            writer_stop.store(true, Ordering::Release);
            if let Some(cancel) = &current_io_cancel {
                cancel.signal();
            }
            // Wake a writer waiting for a frame; if the channel is full it
            // will observe writer_stop when it receives its next item.
            if let Some(tx) = &write_tx {
                let _ = tx.try_send(WriteItem::Finish);
            }
        }
        if deadline.is_some_and(|t| Instant::now() >= t) {
            for controller in controllers.values() {
                let _ = store.transition(
                    &controller.execution.generation_id,
                    "unresolved",
                    None,
                    false,
                    Some("retirement deadline exceeded"),
                );
            }
            return false;
        }
        while pending.len() < 16 {
            let Some((execution, detail)) = deferred_refusals.pop_front() else {
                break;
            };
            if queue(
                &mut pending,
                &identity,
                "error",
                merge(execution.fields(), json!({"code":"launch","detail":detail})),
            )
            .is_err()
            {
                return false;
            }
        }
        for _ in 0..16 {
            let (event, deferred, canceled) = if forced_starts > 0 {
                // Refusals have their own bounded queue so a full writer queue
                // does not prevent unrelated control actions from progressing.
                if !ending && deferred_refusals.len() >= MAX_DEFERRED_REFUSALS {
                    break;
                }
                forced_starts -= 1;
                let Some(start) = deferred_starts.pop_front() else {
                    break;
                };
                ready_actions.extend(start.actions);
                (Some(start.event), true, start.canceled)
            } else if let Some(event) = ready_actions.pop_front() {
                (Some(event), false, false)
            } else if let Some(event) = held_control.take() {
                (Some(event), false, false)
            } else if ending || pending.len() < 8 {
                if let Some(start) = deferred_starts.pop_front() {
                    ready_actions.extend(start.actions);
                    (Some(start.event), true, start.canceled)
                } else {
                    (incoming.pop_front(), false, false)
                }
            } else if deferred_starts.len() < 8 {
                (incoming.pop_front(), false, false)
            } else if deferred_refusals.len() < MAX_DEFERRED_REFUSALS {
                // A full deferred queue must not indefinitely prevent actions
                // for unrelated running executions from reaching the dispatcher.
                let Some(start) = deferred_starts.pop_front() else {
                    break;
                };
                ready_actions.extend(start.actions);
                (Some(start.event), true, start.canceled)
            } else {
                (None, false, false)
            };
            let event = match event {
                Some(event) => event,
                None => break,
            };
            if current_connection.is_none_or(|id| active_connection.load(Ordering::Acquire) != id) {
                break;
            }
            if pending.len() >= 16
                && matches!(&event, Control::Request(request)
                if matches!(request.as_ref(), Request::Open(_) | Request::Inventory(_) | Request::InventoryNext(..)
                    | Request::InventoryCommit(..) | Request::RecoveryOpen(..) | Request::Readopt { .. } | Request::Renew(_)
                    | Request::RetireOrphan { .. } | Request::ReconcileScope { .. }))
            {
                held_control = Some(event);
                break;
            }
            if !ending
                && pending.len() >= 8
                && !deferred
                && matches!(&event, Control::Request(request) if matches!(request.as_ref(), Request::Start { .. }))
            {
                deferred_starts.push_back(DeferredStart {
                    event,
                    actions: VecDeque::new(),
                    input_bytes: 0,
                    canceled: false,
                });
                continue;
            }
            // Actions cannot overtake the start they depend on. Starts before
            // it must also be resolved first because operation sequences are
            // recorded in order. A close cancels the deferred start before any
            // job is created; other actions wait for admission and are then
            // replayed in order with the controller's existing input limits.
            let dependency = match &event {
                Control::Request(request) => match request.as_ref() {
                    Request::Action { execution, action } => deferred_starts
                        .iter()
                        .position(|start| {
                            matches!(&start.event, Control::Request(request)
                                if matches!(request.as_ref(), Request::Start { execution: start, .. } if overlaps(start, execution)))
                        })
                        .map(|index| {
                            let cancel = matches!(action, Action::Close)
                                && matches!(&deferred_starts[index].event, Control::Request(request)
                                    if matches!(request.as_ref(), Request::Start { execution: start, .. } if start == execution));
                            let bytes = match action {
                                Action::Input { bytes, .. } => bytes.len(),
                                _ => 0,
                            };
                            (index, cancel, bytes)
                        }),
                    _ => None,
                },
                _ => None,
            };
            if let Some((index, cancel, bytes)) = dependency {
                let start = &mut deferred_starts[index];
                if cancel {
                    start.canceled = true;
                    start.actions.clear();
                    start.input_bytes = 0;
                    forced_starts = index + 1;
                } else if start.actions.len() >= MAX_DEFERRED_ACTIONS
                    || bytes > input::MAX_INPUT_BYTES - start.input_bytes
                {
                    // Bound retained actions without discarding them. Resolve
                    // this start and replay its actions before reading more.
                    held_control = Some(event);
                    forced_starts = index + 1;
                } else {
                    start.input_bytes += bytes;
                    start.actions.push_back(event);
                }
                continue;
            }
            let mut invalid = false;
            let mut recovery_failed = false;
            if active.is_some()
                && recovery.is_some()
                && matches!(&event, Control::Request(request) if matches!(request.as_ref(),
                    Request::Start { .. } | Request::Readopt { .. } | Request::Renew(_)
                    | Request::OutputAck { .. } | Request::CollectFinal { .. } | Request::Action { .. }
                    | Request::StderrTake { .. } | Request::RetireOrphan { .. } | Request::ReconcileScope { .. }
                ))
            {
                recovery = None;
            }
            let forbidden = crate::protocol::protocol_version()
                == crate::protocol::INVENTORY_PROTOCOL_VERSION
                && matches!(&event, Control::Request(request) if matches!(request.as_ref(),
                    Request::Open(_) | Request::Inventory(_)
                ) || active.is_none() && matches!(request.as_ref(),
                    Request::Start { .. } | Request::Readopt { .. } | Request::Renew(_)
                    | Request::OutputAck { .. } | Request::CollectFinal { .. } | Request::Action { .. }
                    | Request::StderrTake { .. } | Request::RetireOrphan { .. } | Request::ReconcileScope { .. }
                ));
            if forbidden {
                recovery_failed = true;
            } else {
                match event {
                    Control::Protocol => {
                        invalid = true;
                    }
                    Control::Request(request) if !ending => {
                        match *request {
                            Request::Open(authority) => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if crate::protocol::protocol_version()
                                    == crate::protocol::INVENTORY_PROTOCOL_VERSION
                                    || !barrier_sent
                                    || offered.as_ref() != Some(&authority)
                                    || current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    })
                                    || store
                                        .open_incarnation(&authority, offered_incarnation)
                                        .is_err()
                                {
                                    invalid = true;
                                } else {
                                    let mut snapshot =
                                        evidence.lock().unwrap_or_else(|e| e.into_inner());
                                    snapshot.highest_epoch = store.highest_epoch;
                                    snapshot.highest_incarnation = store.highest_incarnation;
                                    snapshot.authority = store.authority.clone();
                                    drop(snapshot);
                                    active = Some(authority.clone());
                                    if queue(&mut pending, &identity, "opened", authority.fields())
                                        .is_err()
                                    {
                                        invalid = true;
                                    }
                                }
                            }
                            Request::Inventory(authority) => {
                                if crate::protocol::protocol_version()
                                    == crate::protocol::INVENTORY_PROTOCOL_VERSION
                                    || (active.as_ref() != Some(&authority)
                                        && !(barrier_sent && offered.as_ref() == Some(&authority)))
                                {
                                    invalid = true;
                                } else if let Ok(inventory) =
                                    inventory(&store, &controllers, &finals)
                                {
                                    if queue(
                                        &mut pending,
                                        &identity,
                                        "inventory",
                                        merge(authority.fields(), inventory),
                                    )
                                    .is_err()
                                    {
                                        invalid = true;
                                    }
                                } else {
                                    invalid = true;
                                }
                            }
                            Request::InventoryNext(authority, fields) => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if offered.as_ref() != Some(&authority)
                                    || current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    })
                                {
                                    recovery_failed = true;
                                } else {
                                    let result = recovery.as_mut().ok_or(()).and_then(|snapshot| {
                                        snapshot.next(&store, &fields, |item| {
                                            recovery_item(item, &store, &controllers, recovery_at)
                                        })
                                    });
                                    recovery_failed = result
                                        .and_then(|frame| {
                                            queue_recovery(
                                                &mut pending,
                                                &identity,
                                                &authority,
                                                frame,
                                            )
                                        })
                                        .is_err();
                                    if !recovery_failed && active.is_none() {
                                        recovery_deadline =
                                            Some(Instant::now() + Duration::from_secs(30));
                                    }
                                }
                            }
                            Request::InventoryCommit(authority, fields) => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if offered.as_ref() != Some(&authority)
                                    || current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    })
                                {
                                    recovery_failed = true;
                                } else {
                                    let result = recovery
                                        .as_mut()
                                        .ok_or(())
                                        .and_then(|snapshot| snapshot.commit(&store, &fields));
                                    recovery_failed = result
                                        .and_then(|frame| {
                                            queue_recovery(
                                                &mut pending,
                                                &identity,
                                                &authority,
                                                frame,
                                            )
                                        })
                                        .is_err();
                                    if !recovery_failed && active.is_none() {
                                        recovery_deadline =
                                            Some(Instant::now() + Duration::from_secs(30));
                                    }
                                }
                            }
                            Request::RecoveryOpen(authority, fields) => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if offered.as_ref() != Some(&authority)
                                    || current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    })
                                {
                                    recovery_failed = true;
                                } else {
                                    let result = recovery
                                        .as_mut()
                                        .ok_or(())
                                        .and_then(|snapshot| snapshot.open(&store, &fields));
                                    match result {
                                        Ok(frame) => {
                                            if queue_recovery(
                                                &mut pending,
                                                &identity,
                                                &authority,
                                                frame,
                                            )
                                            .is_ok()
                                            {
                                                active = Some(authority);
                                                recovery_deadline = None;
                                            } else {
                                                recovery_failed = true;
                                            }
                                        }
                                        Err(()) => recovery_failed = true,
                                    }
                                }
                            }
                            Request::Shutdown(authority) => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if current_connection.is_none_or(|id| {
                                    active_connection.load(Ordering::Acquire) != id
                                }) {
                                    continue;
                                }
                                if active.as_ref() != Some(&authority)
                                    && !(barrier_sent && offered.as_ref() == Some(&authority))
                                {
                                    invalid = true;
                                } else {
                                    ending = true;
                                    listener_stop.store(true, Ordering::Release);
                                    listener_cancel.signal();
                                    shutdown_reply = true;
                                    active = None;
                                    stop_all(&controllers);
                                    deadline =
                                        Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
                                }
                            }
                            Request::Start {
                                authority,
                                execution,
                                scope,
                                start,
                                rules,
                            } => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if current_connection.is_none_or(|id| {
                                    active_connection.load(Ordering::Acquire) != id
                                }) {
                                    continue;
                                }
                                if active.as_ref() != Some(&authority) {
                                    invalid = true;
                                } else {
                                    let job = format!(
                                        "Local\\poracode-execd-{}-{}",
                                        identity.root_id, execution.generation_id
                                    );
                                    if let Ok(existing) = store.overlapping_record(&execution) {
                                        if let Some(record) = existing.as_ref() {
                                            if record.state == "not-admitted"
                                                && same_execution(&record.execution, &execution)
                                                && record.scope == scope
                                                && record.job.eq_ignore_ascii_case(&job)
                                            {
                                                invalid = reject_start(
                                                    &mut pending,
                                                    &mut deferred_refusals,
                                                    &identity,
                                                    &execution,
                                                    NOT_ADMITTED_DETAIL,
                                                )
                                                .is_err();
                                            } else {
                                                invalid = true;
                                            }
                                        } else if store.saturated && store.migration_id().is_none()
                                        {
                                            invalid = reject_start(
                                                &mut pending,
                                                &mut deferred_refusals,
                                                &identity,
                                                &execution,
                                                "terminal launch failed",
                                            )
                                            .is_err();
                                        } else if execution.operation_seq <= store.highest_seq {
                                            invalid = true;
                                        } else if let Ok(has_capacity) =
                                            store.has_capacity(&execution, &scope, &job)
                                        {
                                            if !has_capacity && store.migration_id().is_none() {
                                                invalid = reject_start(
                                                    &mut pending,
                                                    &mut deferred_refusals,
                                                    &identity,
                                                    &execution,
                                                    "terminal launch failed",
                                                )
                                                .is_err();
                                            } else if store.scope_busy(&scope) != Ok(false) {
                                                invalid = true;
                                            } else {
                                                // Cancellation and v6 capacity refusal precede
                                                // job creation. Record both before replying.
                                                let job_handle = if canceled || !has_capacity {
                                                    Err(())
                                                } else {
                                                    pty::create_job(&job)
                                                };
                                                match job_handle {
                                                    Ok(job_handle) => {
                                                        match store.admit(
                                                            &authority, &execution, &scope, &job,
                                                            start.cols, start.rows,
                                                        ) {
                                                            Ok(true) => {
                                                                evidence
                                                                    .lock()
                                                                    .unwrap_or_else(|e| {
                                                                        e.into_inner()
                                                                    })
                                                                    .highest_seq =
                                                                    store.highest_seq;
                                                                let id = execution
                                                                    .generation_id
                                                                    .to_ascii_lowercase();
                                                                controllers.insert(
                                                                    id,
                                                                    Controller::spawn(
                                                                        execution,
                                                                        (start, rules),
                                                                        job_handle,
                                                                        events_tx.clone(),
                                                                        active_connection.clone(),
                                                                        current_connection
                                                                            .unwrap_or(0),
                                                                        (
                                                                            retention_budget
                                                                                .clone(),
                                                                            output_fence.clone(),
                                                                        ),
                                                                    ),
                                                                );
                                                            }
                                                            Ok(false) => {
                                                                invalid = reject_start(
                                                                    &mut pending,
                                                                    &mut deferred_refusals,
                                                                    &identity,
                                                                    &execution,
                                                                    "terminal launch failed",
                                                                )
                                                                .is_err();
                                                            }
                                                            Err(()) => invalid = true,
                                                        }
                                                    }
                                                    Err(()) => {
                                                        // Commit the exact refusal before sending positive evidence.
                                                        invalid = match store.refuse(
                                                            &authority, &execution, &scope, &job,
                                                            start.cols, start.rows,
                                                        ) {
                                                            Ok(true) => reject_start(
                                                                &mut pending,
                                                                &mut deferred_refusals,
                                                                &identity,
                                                                &execution,
                                                                NOT_ADMITTED_DETAIL,
                                                            )
                                                            .is_err(),
                                                            Ok(false) => reject_start(
                                                                &mut pending,
                                                                &mut deferred_refusals,
                                                                &identity,
                                                                &execution,
                                                                "terminal launch failed",
                                                            )
                                                            .is_err(),
                                                            Err(()) => true,
                                                        };
                                                        evidence
                                                            .lock()
                                                            .unwrap_or_else(|e| e.into_inner())
                                                            .highest_seq = store.highest_seq;
                                                    }
                                                }
                                            }
                                        } else {
                                            invalid = true;
                                        }
                                    } else {
                                        invalid = true;
                                    }
                                }
                            }
                            Request::Readopt {
                                authority,
                                execution,
                                executor_instance_id,
                                executor_store_id,
                                pid,
                                creation_ticks,
                                incarnation,
                                new_lease_id,
                                committed_high_water_byte,
                                preserved_stream_generation_id,
                            } => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                let connection = current_connection.unwrap_or(0);
                                let record = store.record_by_generation(&execution.generation_id);
                                let controller = controllers
                                    .get_mut(&execution.generation_id.to_ascii_lowercase());
                                if active.as_ref() != Some(&authority)
                                    || incarnation != offered_incarnation
                                    || connection == 0
                                    || active_connection.load(Ordering::Acquire) != connection
                                    || executor_instance_id != instance
                                    || executor_store_id != store.store_id
                                    || record.is_err()
                                {
                                    invalid = true;
                                } else if let (Some(controller), Ok(Some(record))) =
                                    (controller, record)
                                {
                                    let retention = controller.retention.clone();
                                    let mut state =
                                        retention.lock().unwrap_or_else(|e| e.into_inner());
                                    if !controller.orphaned
                                        || state.retained.is_none()
                                        || Instant::now() >= controller.lease_deadline
                                        || record.state != "running"
                                        || record.pid != Some(pid)
                                        || record.creation.as_deref()
                                            != Some(creation_ticks.as_str())
                                        || !controller
                                            .execution
                                            .lease_id
                                            .eq_ignore_ascii_case(&execution.lease_id)
                                        || controller
                                            .stream_ids
                                            .contains(&execution.stream_id.to_ascii_lowercase())
                                        || store
                                            .record_readoption(
                                                Readoption {
                                                    authority: &authority,
                                                    operation: &execution.operation_id,
                                                    sequence: execution.operation_seq,
                                                    generation: &execution.generation_id,
                                                    old_lease: &execution.lease_id,
                                                    new_lease: &new_lease_id,
                                                    stream: &execution.stream_id,
                                                },
                                                || {
                                                    Instant::now() < controller.lease_deadline
                                                        && pty::process_identity_live(
                                                            pid,
                                                            &creation_ticks,
                                                        ) == Ok(true)
                                                },
                                            )
                                            .is_err()
                                    {
                                        invalid =
                                            reject_control(&mut pending, &identity, &execution)
                                                .is_err();
                                    } else if let Some(output) = state.retained.as_ref() {
                                        evidence
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .highest_seq = store.highest_seq;
                                        // v4 verdict: continuity is preserved iff
                                        // the executor still holds every byte the
                                        // host has not durably committed (its
                                        // floor covers the ledger high-water) and
                                        // the generation identity matches. The
                                        // replay range is identical either way;
                                        // only generation continuity differs.
                                        let preserved = output.from <= committed_high_water_byte
                                            && controller.execution.stream_id.eq_ignore_ascii_case(
                                                &preserved_stream_generation_id,
                                            );
                                        let replay_from =
                                            committed_high_water_byte.max(output.from);
                                        // Copy the scalar retention positions up
                                        // front so the state borrow can end before
                                        // the orphan flags flip below.
                                        let (retained_from, retained_to, disconnect_byte) =
                                            (output.from, output.to, output.disconnect_byte);
                                        let dims = controller.dimensions.load(Ordering::Acquire);
                                        let mut reply = execution.clone();
                                        reply.lease_id = new_lease_id.clone();
                                        // The echoed generation must agree with
                                        // the verdict: preservation keeps the
                                        // preserved generation, replacement uses
                                        // the freshly minted candidate.
                                        if preserved {
                                            reply.stream_id =
                                                preserved_stream_generation_id.clone();
                                        } else {
                                            controller.execution.stream_id =
                                                execution.stream_id.clone();
                                        }
                                        controller.execution.lease_id = new_lease_id;
                                        controller
                                            .stream_ids
                                            .insert(execution.stream_id.to_ascii_lowercase());
                                        controller
                                            .owner_connection
                                            .store(connection, Ordering::Release);
                                        controller.lease_deadline =
                                            Instant::now() + Duration::from_secs(30);
                                        controller.skip_before = Some(retained_to);
                                        controller.orphaned = false;
                                        state.orphaned = false;
                                        controller.gate.wake();
                                        invalid = queue(&mut pending, &identity, "readopted", merge(reply.fields(), json!({
                                        "retainedFromByte":retained_from,"retainedToByte":retained_to,
                                        "disconnectByte":disconnect_byte,"replayFromByte":replay_from,
                                        "continuity":if preserved { "preserved" } else { "replaced" },
                                        "highestInputSeq":controller.highest_input_seq(),
                                        "cols":dims >> 16,"rows":dims & 0xffff}))).is_err();
                                        replays.push_back(Replay {
                                            execution: controller.execution.clone(),
                                            position: replay_from,
                                            end: retained_to,
                                        });
                                    }
                                } else {
                                    invalid = reject_control(&mut pending, &identity, &execution)
                                        .is_err();
                                }
                            }
                            Request::Renew(execution) => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if current_connection.is_none_or(|id| {
                                    active_connection.load(Ordering::Acquire) != id
                                }) {
                                    continue;
                                }
                                if let Some(controller) = controllers
                                    .get_mut(&execution.generation_id.to_ascii_lowercase())
                                {
                                    if !same_launch(&controller.execution, &execution) {
                                        invalid = true;
                                    } else if active.is_none()
                                        || controller.orphaned
                                        || controller.owner_connection.load(Ordering::Acquire)
                                            != current_connection.unwrap_or(0)
                                        || !same_live(&controller.execution, &execution)
                                        || Instant::now() >= controller.lease_deadline
                                    {
                                        invalid =
                                            reject_control(&mut pending, &identity, &execution)
                                                .is_err();
                                    } else {
                                        controller.lease_deadline =
                                            Instant::now() + Duration::from_secs(30);
                                        invalid = queue(
                                            &mut pending,
                                            &identity,
                                            "renewed",
                                            merge(
                                                execution.fields(),
                                                json!({"remainingLeaseMs":30000}),
                                            ),
                                        )
                                        .is_err();
                                    }
                                } else if store
                                    .overlapping_record(&execution)
                                    .map(|record| {
                                        record.is_some_and(|record| {
                                            !same_launch(&record.execution, &execution)
                                        })
                                    })
                                    .unwrap_or(true)
                                {
                                    invalid = true;
                                } else {
                                    invalid = reject_control(&mut pending, &identity, &execution)
                                        .is_err();
                                }
                            }
                            Request::StderrTake { execution, take_id } => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if current_connection.is_none_or(|id| {
                                    active_connection.load(Ordering::Acquire) != id
                                }) {
                                    continue;
                                }
                                // Like an acknowledgement, a stale request is
                                // never an error: only the live owner gets the
                                // text, anyone else an empty tail.
                                let bytes = controllers
                                    .get(&execution.generation_id.to_ascii_lowercase())
                                    .filter(|controller| {
                                        same_live(&controller.execution, &execution)
                                            && active.is_some()
                                            && !controller.orphaned
                                            && controller.owner_connection.load(Ordering::Acquire)
                                                == current_connection.unwrap_or(0)
                                            && Instant::now() < controller.lease_deadline
                                    })
                                    .map(|controller| controller.stderr_tail.take())
                                    .unwrap_or_default();
                                if pending.len() < 16 {
                                    invalid = queue(
                                        &mut pending,
                                        &identity,
                                        "stderr",
                                        merge(execution.fields(), reply_fields(take_id, &bytes)),
                                    )
                                    .is_err();
                                }
                            }
                            Request::OutputAck {
                                execution,
                                committed_high_water_byte,
                            } => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if current_connection.is_none_or(|id| {
                                    active_connection.load(Ordering::Acquire) != id
                                }) {
                                    continue;
                                }
                                // Acknowledgements are loss-tolerant control flow:
                                // stale generations, unknown executions, and
                                // duplicates are expected noise and never errors.
                                // Positions are execution-absolute, so a high-water
                                // stays valid across lease and stream replacements.
                                let key = execution.generation_id.to_ascii_lowercase();
                                if let Some(controller) = controllers.get_mut(&key) {
                                    if !same_launch(&controller.execution, &execution) {
                                        invalid = true;
                                    } else if controller.owner_connection.load(Ordering::Acquire)
                                        == current_connection.unwrap_or(0)
                                    {
                                        let mut state = controller
                                            .retention
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner());
                                        if let Some(output) = state.retained.as_mut() {
                                            let mut budget = retention_budget
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner());
                                            output.acknowledge(
                                                committed_high_water_byte,
                                                &mut budget,
                                            );
                                            drop(budget);
                                            controller.gate.wake();
                                        }
                                    }
                                } else if let Some(record) = finals.get_mut(&key) {
                                    // Final records release exactly when their
                                    // acknowledgement covers the stream end: the
                                    // host provably holds every remaining byte.
                                    if !same_launch(&record.execution, &execution) {
                                        invalid = true;
                                    } else {
                                        let from = record.output.from;
                                        let to = record.output.to;
                                        let next = committed_high_water_byte.min(to).max(from);
                                        if crate::protocol::protocol_version()
                                            == crate::protocol::INVENTORY_PROTOCOL_VERSION
                                            && next > from
                                            && store
                                                .set_final_range(
                                                    &record.execution.generation_id,
                                                    (next < to).then_some((next, to)),
                                                )
                                                .is_err()
                                        {
                                            invalid = true;
                                        } else {
                                            let mut budget = retention_budget
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner());
                                            record.output.acknowledge(
                                                committed_high_water_byte,
                                                &mut budget,
                                            );
                                            drop(budget);
                                            workers::notify_output_workers();
                                            if record.output.acknowledged >= record.output.to {
                                                finals.remove(&key);
                                            }
                                        }
                                    }
                                }
                            }
                            Request::CollectFinal {
                                execution,
                                committed_high_water_byte,
                            } => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if current_connection.is_none_or(|id| {
                                    active_connection.load(Ordering::Acquire) != id
                                }) {
                                    continue;
                                }
                                // Final-record collection streams the retained tail
                                // exactly like a re-adoption replay, but the source
                                // is a finished execution's final record. Unknown
                                // or already-released records are inert: the host
                                // reconciles absence through the inventory.
                                if let Some(record) =
                                    finals.get(&execution.generation_id.to_ascii_lowercase())
                                {
                                    if !same_launch(&record.execution, &execution) {
                                        invalid = true;
                                    } else {
                                        let position =
                                            committed_high_water_byte.max(record.output.from);
                                        if position < record.output.to {
                                            replays.push_back(Replay {
                                                execution: record.execution.clone(),
                                                position,
                                                end: record.output.to,
                                            });
                                        }
                                    }
                                }
                            }
                            Request::RetireOrphan {
                                authority,
                                operation_id,
                                operation_seq,
                                generation_id,
                                lease_id,
                            } => {
                                let mut reconcile_record: Option<Record> = None;
                                {
                                    let _gate = authorization_gate
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    }) {
                                        continue;
                                    }
                                    if active.as_ref() != Some(&authority) {
                                        invalid = true;
                                    } else {
                                        let key = generation_id.to_ascii_lowercase();
                                        if let Some(controller) = controllers.get_mut(&key) {
                                            if controller.orphaned
                                                && same_orphan_identity(
                                                    &controller.execution,
                                                    &operation_id,
                                                    operation_seq,
                                                    &generation_id,
                                                    &lease_id,
                                                )
                                            {
                                                if controller.close_deadline.is_none() {
                                                    if controller.started
                                                        && store
                                                            .transition(
                                                                &controller.execution.generation_id,
                                                                "retiring",
                                                                None,
                                                                false,
                                                                None,
                                                            )
                                                            .is_err()
                                                    {
                                                        invalid = true;
                                                    }
                                                    controller.gate.stop();
                                                    controller.close_deadline = Some(
                                                        Instant::now()
                                                            + DRAIN_LIMIT
                                                            + Duration::from_secs(2),
                                                    );
                                                }
                                            } else {
                                                let state = if controller.orphaned {
                                                    "orphaned"
                                                } else {
                                                    "running"
                                                };
                                                invalid = queue_reconcile_unresolved(
                                                    &mut pending,
                                                    &identity,
                                                    &operation_id,
                                                    operation_seq,
                                                    &generation_id,
                                                    &lease_id,
                                                    state,
                                                )
                                                .is_err();
                                            }
                                        } else if local_unresolved.contains(&key) {
                                            invalid = queue_reconcile_unresolved(
                                                &mut pending,
                                                &identity,
                                                &operation_id,
                                                operation_seq,
                                                &generation_id,
                                                &lease_id,
                                                "unresolved",
                                            )
                                            .is_err();
                                        } else {
                                            match store.record_by_generation(&generation_id) {
                                                Ok(Some(record))
                                                    if same_orphan_identity(
                                                        &record.execution,
                                                        &operation_id,
                                                        operation_seq,
                                                        &generation_id,
                                                        &lease_id,
                                                    ) =>
                                                {
                                                    if record.state == "retired" && record.proof {
                                                        invalid = queue_orphan_retired(
                                                            &mut pending,
                                                            &identity,
                                                            &operation_id,
                                                            operation_seq,
                                                            &generation_id,
                                                            &lease_id,
                                                        )
                                                        .is_err();
                                                    } else if matches!(
                                                        record.state.as_str(),
                                                        "starting"
                                                            | "running"
                                                            | "exited"
                                                            | "retiring"
                                                            | "unresolved"
                                                    ) {
                                                        reconcile_record = Some(record);
                                                    } else {
                                                        invalid = queue_reconcile_unresolved(
                                                            &mut pending,
                                                            &identity,
                                                            &operation_id,
                                                            operation_seq,
                                                            &generation_id,
                                                            &lease_id,
                                                            &record.state,
                                                        )
                                                        .is_err();
                                                    }
                                                }
                                                Ok(_) => {
                                                    invalid = queue_reconcile_unresolved(
                                                        &mut pending,
                                                        &identity,
                                                        &operation_id,
                                                        operation_seq,
                                                        &generation_id,
                                                        &lease_id,
                                                        "missing",
                                                    )
                                                    .is_err();
                                                }
                                                Err(()) => invalid = true,
                                            }
                                        }
                                    }
                                }
                                if let Some(record) = reconcile_record {
                                    // Never hold `authorization_gate` across blocking kernel waits.
                                    let retired = pty::reconcile(
                                        &record,
                                        &store.session,
                                        Instant::now() + DRAIN_LIMIT,
                                    )
                                    .is_ok();
                                    let _gate = authorization_gate
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    }) || active.as_ref() != Some(&authority)
                                    {
                                        continue;
                                    }
                                    if retired
                                        && store
                                            .transition(
                                                &record.execution.generation_id,
                                                "retired",
                                                None,
                                                true,
                                                None,
                                            )
                                            .is_ok()
                                    {
                                        invalid = queue_orphan_retired(
                                            &mut pending,
                                            &identity,
                                            &operation_id,
                                            operation_seq,
                                            &generation_id,
                                            &lease_id,
                                        )
                                        .is_err();
                                    } else {
                                        invalid = queue_reconcile_unresolved(
                                            &mut pending,
                                            &identity,
                                            &operation_id,
                                            operation_seq,
                                            &generation_id,
                                            &lease_id,
                                            &record.state,
                                        )
                                        .is_err();
                                    }
                                }
                            }
                            Request::ReconcileScope {
                                authority,
                                operation_id,
                                operation_seq,
                                generation_id,
                                lease_id,
                            } => {
                                let mut reconcile_record: Option<Record> = None;
                                {
                                    let _gate = authorization_gate
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    }) {
                                        continue;
                                    }
                                    if active.as_ref() != Some(&authority) {
                                        invalid = true;
                                    } else {
                                        let key = generation_id.to_ascii_lowercase();
                                        if let Some(controller) = controllers.get(&key) {
                                            let state = if controller.orphaned {
                                                "orphaned"
                                            } else {
                                                "running"
                                            };
                                            invalid = queue_reconcile_unresolved(
                                                &mut pending,
                                                &identity,
                                                &operation_id,
                                                operation_seq,
                                                &generation_id,
                                                &lease_id,
                                                state,
                                            )
                                            .is_err();
                                        } else if local_unresolved.contains(&key) {
                                            invalid = queue_reconcile_unresolved(
                                                &mut pending,
                                                &identity,
                                                &operation_id,
                                                operation_seq,
                                                &generation_id,
                                                &lease_id,
                                                "unresolved",
                                            )
                                            .is_err();
                                        } else {
                                            match store.record_by_generation(&generation_id) {
                                                Ok(Some(record))
                                                    if same_orphan_identity(
                                                        &record.execution,
                                                        &operation_id,
                                                        operation_seq,
                                                        &generation_id,
                                                        &lease_id,
                                                    ) =>
                                                {
                                                    if record.state == "retired" && record.proof {
                                                        invalid = queue_orphan_retired(
                                                            &mut pending,
                                                            &identity,
                                                            &operation_id,
                                                            operation_seq,
                                                            &generation_id,
                                                            &lease_id,
                                                        )
                                                        .is_err();
                                                    } else if matches!(
                                                        record.state.as_str(),
                                                        "starting"
                                                            | "running"
                                                            | "exited"
                                                            | "retiring"
                                                            | "unresolved"
                                                    ) {
                                                        reconcile_record = Some(record);
                                                    } else {
                                                        invalid = queue_reconcile_unresolved(
                                                            &mut pending,
                                                            &identity,
                                                            &operation_id,
                                                            operation_seq,
                                                            &generation_id,
                                                            &lease_id,
                                                            &record.state,
                                                        )
                                                        .is_err();
                                                    }
                                                }
                                                Ok(_) => {
                                                    invalid = queue_reconcile_unresolved(
                                                        &mut pending,
                                                        &identity,
                                                        &operation_id,
                                                        operation_seq,
                                                        &generation_id,
                                                        &lease_id,
                                                        "missing",
                                                    )
                                                    .is_err();
                                                }
                                                Err(()) => invalid = true,
                                            }
                                        }
                                    }
                                }
                                if let Some(record) = reconcile_record {
                                    // Never hold `authorization_gate` across blocking kernel waits.
                                    let retired = pty::reconcile(
                                        &record,
                                        &store.session,
                                        Instant::now() + DRAIN_LIMIT,
                                    )
                                    .is_ok();
                                    let _gate = authorization_gate
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if current_connection.is_none_or(|id| {
                                        active_connection.load(Ordering::Acquire) != id
                                    }) || active.as_ref() != Some(&authority)
                                    {
                                        continue;
                                    }
                                    if retired
                                        && store
                                            .transition(
                                                &record.execution.generation_id,
                                                "retired",
                                                None,
                                                true,
                                                None,
                                            )
                                            .is_ok()
                                    {
                                        invalid = queue_orphan_retired(
                                            &mut pending,
                                            &identity,
                                            &operation_id,
                                            operation_seq,
                                            &generation_id,
                                            &lease_id,
                                        )
                                        .is_err();
                                    } else {
                                        invalid = queue_reconcile_unresolved(
                                            &mut pending,
                                            &identity,
                                            &operation_id,
                                            operation_seq,
                                            &generation_id,
                                            &lease_id,
                                            &record.state,
                                        )
                                        .is_err();
                                    }
                                }
                            }
                            Request::Action { execution, action } => {
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if current_connection.is_none_or(|id| {
                                    active_connection.load(Ordering::Acquire) != id
                                }) {
                                    continue;
                                }
                                if let Some(controller) = controllers
                                    .get_mut(&execution.generation_id.to_ascii_lowercase())
                                {
                                    if !same_launch(&controller.execution, &execution) {
                                        invalid = true;
                                    } else if !same_live(&controller.execution, &execution)
                                        || active.is_none()
                                        || controller.orphaned
                                        || controller.owner_connection.load(Ordering::Acquire)
                                            != current_connection.unwrap_or(0)
                                        || Instant::now() >= controller.lease_deadline
                                        || controller.dispatch(action).is_err()
                                    {
                                        invalid =
                                            reject_control(&mut pending, &identity, &execution)
                                                .is_err();
                                    }
                                } else {
                                    match store.overlapping_record(&execution) {
                                        Ok(Some(record))
                                            if same_launch(&record.execution, &execution)
                                                && !record
                                                    .execution
                                                    .lease_id
                                                    .eq_ignore_ascii_case(&execution.lease_id) =>
                                        {
                                            invalid =
                                                reject_control(&mut pending, &identity, &execution)
                                                    .is_err();
                                        }
                                        Ok(record) => {
                                            if matches!(action, Action::Close)
                                                && let Some(record) =
                                                    record.as_ref().filter(|record| {
                                                        record.state == "retired"
                                                            && same_execution(
                                                                &record.execution,
                                                                &execution,
                                                            )
                                                    })
                                                && let Some(deadline) = pending_completions.get_mut(
                                                    &record
                                                        .execution
                                                        .generation_id
                                                        .to_ascii_lowercase(),
                                                )
                                            {
                                                deadline.get_or_insert_with(|| {
                                                    Instant::now()
                                                        + DRAIN_LIMIT
                                                        + Duration::from_secs(2)
                                                });
                                            }
                                            invalid = record.is_some_and(|record| {
                                                !(same_execution(&record.execution, &execution)
                                                    && matches!(
                                                        record.state.as_str(),
                                                        "retired" | "not-admitted"
                                                    ))
                                            });
                                        }
                                        Err(()) => invalid = true,
                                    }
                                }
                            }
                        }
                    }
                    Control::Request(_) => (),
                }
            }
            if recovery_failed && !ending {
                let _gate = authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                let _fence = output_fence.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(id) = current_connection {
                    let _ = active_connection.compare_exchange(
                        id,
                        0,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    );
                }
                if let Some(cancel) = &current_io_cancel {
                    cancel.signal();
                }
                continue;
            }
            if invalid && !ending {
                let _gate = authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                if current_connection
                    .is_none_or(|id| active_connection.load(Ordering::Acquire) != id)
                {
                    continue;
                }
                let _ = queue(
                    &mut pending,
                    &identity,
                    "error",
                    json!({"code":"protocol","detail":"invalid request or executor state"}),
                );
                ending = true;
                fatal = true;
                active = None;
                stop_all(&controllers);
                deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
            }
        }
        // Keep one pending failure per controller while stdout is backpressured.
        let mut pressure_failed = false;
        for controller in controllers.values_mut() {
            if active.is_none() || controller.orphaned {
                controller.pressure_error = None;
                continue;
            }
            if pending.len() >= 8 {
                break;
            }
            if let Some(detail) = controller.pressure_error {
                if queue(
                    &mut pending,
                    &identity,
                    "error",
                    merge(
                        controller.execution.fields(),
                        json!({"code":"control","detail":detail}),
                    ),
                )
                .is_err()
                {
                    fatal = true;
                    ending = true;
                    active = None;
                    deadline.get_or_insert_with(|| {
                        Instant::now() + DRAIN_LIMIT + Duration::from_secs(2)
                    });
                    pressure_failed = true;
                    break;
                }
                controller.pressure_error = None;
            }
        }
        if pressure_failed {
            stop_all(&controllers);
        }
        while pending.len() < 8 {
            let Some(mut replay) = replays.pop_front() else {
                break;
            };
            // Replay copies out of the source retention; bytes stay
            // retained until the host acknowledges them, so a second
            // collection before acknowledgement replays the same range.
            // Live executions serve from controller retention; finished
            // executions serve from their final record.
            if replay.position >= replay.end {
                // Snapshot fully replayed; output past the end flows live.
                continue;
            }
            let limit = (replay.end - replay.position).min(48 * 1024) as usize;
            let key = replay.execution.generation_id.to_ascii_lowercase();
            let chunk = if let Some(controller) = controllers.get(&key) {
                let state = controller
                    .retention
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                state
                    .retained
                    .as_ref()
                    .map(|output| output.copy_chunk(replay.position, limit))
            } else {
                finals
                    .get(&key)
                    .map(|record| record.output.copy_chunk(replay.position, limit))
            };
            let Some((from, data)) = chunk else {
                continue;
            };
            if data.is_empty() {
                // Retention below the snapshot end was acknowledged away
                // mid-replay: nothing more is owed for this range.
                continue;
            }
            replay.position = from + data.len() as u64;
            if queue_output(
                &mut pending,
                &identity,
                framing(),
                &replay.execution,
                from,
                &data,
            )
            .is_err()
            {
                fatal = true;
                ending = true;
                stop_all(&controllers);
                break;
            }
            replays.push_front(replay);
        }
        // While a writer is blocked, do not accumulate unbounded output; once
        // retiring, drain and discard output to let every worker join.
        events_tx.wake_pending.store(false, Ordering::Release);
        let mut events_drained = false;
        for _ in 0..32 {
            if !replays.is_empty() {
                break;
            }
            if !ending && offered.is_none() && pending.len() >= 8 {
                break;
            }
            if !ending && barrier_sent && active.is_some() && pending.len() >= 8 {
                break;
            }
            let event = match events_rx.try_recv() {
                Ok(event) => event,
                Err(_) => {
                    events_drained = true;
                    break;
                }
            };
            let Some(controller) =
                controllers.get_mut(&event.execution.generation_id.to_ascii_lowercase())
            else {
                fatal = true;
                ending = true;
                stop_all(&controllers);
                deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
                break;
            };
            if !same_launch(&controller.execution, &event.execution) {
                fatal = true;
                ending = true;
                stop_all(&controllers);
                deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
                break;
            }
            let mut failed = false;
            let id_fields = controller.execution.fields();
            let deliver = !ending && active.is_some() && !controller.orphaned;
            match event.kind {
                EventKind::Started {
                    pid,
                    creation,
                    cols,
                    rows,
                } => {
                    failed = store.started(&event.execution.generation_id, pid, &creation).is_err()
                        || (deliver && queue(&mut pending, &identity, "started", merge(id_fields, json!({"pid":pid,"creationTicks":creation,"cols":cols,"rows":rows,"outputByteCursor":0}))).is_err());
                    if !failed {
                        controller.started = true;
                        if Instant::now() >= controller.lease_deadline {
                            failed = store
                                .transition(
                                    &event.execution.generation_id,
                                    "retiring",
                                    None,
                                    false,
                                    None,
                                )
                                .is_err();
                        }
                    }
                }
                EventKind::Output { mut from, mut data } => {
                    if deliver {
                        if let Some(skip_before) = controller.skip_before {
                            let end = from + data.len() as u64;
                            if end <= skip_before {
                                continue;
                            }
                            if from < skip_before {
                                data.drain(..(skip_before - from) as usize);
                                from = skip_before;
                            }
                            controller.skip_before = None;
                        }
                        failed = match &mut controller.terminal {
                            Some(terminal) => terminal.queue(
                                &mut pending,
                                &identity,
                                &controller.execution,
                                from,
                                &data,
                            ),
                            None => queue_output(
                                &mut pending,
                                &identity,
                                framing(),
                                &controller.execution,
                                from,
                                &data,
                            ),
                        }
                        .is_err();
                    }
                }
                EventKind::Exited(code) => {
                    failed = store
                        .transition(
                            &event.execution.generation_id,
                            "exited",
                            Some(code),
                            false,
                            None,
                        )
                        .is_err()
                        || (deliver
                            && queue(
                                &mut pending,
                                &identity,
                                "exited",
                                merge(id_fields, json!({"exitCode":code})),
                            )
                            .is_err());
                }
                EventKind::Error(code, detail) => {
                    if deliver
                        && queue(
                            &mut pending,
                            &identity,
                            "error",
                            merge(id_fields, json!({"code":code,"detail":detail})),
                        )
                        .is_err()
                    {
                        failed = true;
                    }
                    if code == "protocol" {
                        failed = true;
                    }
                }
                EventKind::Finished {
                    retired,
                    workers_joined,
                    natural_exit,
                } => {
                    controller.finished = Some((retired, workers_joined, natural_exit));
                }
            }
            if failed && !ending {
                fatal = true;
                ending = true;
                active = None;
                stop_all(&controllers);
                deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
            }
        }
        let done: Vec<_> = controllers
            .iter()
            .filter(|(_, c)| {
                c.pressure_error.is_none()
                    && c.finished.is_some()
                    && c.thread.as_ref().is_some_and(|t| t.is_finished())
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in done {
            // `finish_execution` queues one `retired`/`orphan-retired`/error
            // frame when a controller completes while connected. Stop draining
            // `done` once `pending` is full so bursts of >16 retiring orphans
            // flush cleanly instead of overflowing `queue()` and killing execd.
            if !ending && active.is_some() && pending.len() >= 16 {
                break;
            }
            let Some(mut controller) = controllers.remove(&id) else {
                continue;
            };
            let panicked = join_finished(&mut controller.thread);
            let (retired, workers_joined, natural_exit) =
                controller.finished.unwrap_or((false, false, false));
            let retired = retired && workers_joined && !panicked;
            unjoined_workers |= !workers_joined || panicked;
            // Only pin generations whose workers failed to join or panicked.
            // Cleanly joined controllers already dropped their job handle, so
            // subsequent `reconcile-scope` calls may re-verify kernel state.
            if !retired && (!workers_joined || panicked) {
                local_unresolved.insert(id.clone());
            }
            let suppress = ending || active.is_none() || controller.orphaned;
            if let Some(mut output) = controller
                .retention
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retained
                .take()
            {
                // Exited executions keep unacknowledged output as a final
                // record (decision 7): the host collects the tail through
                // collect-final and the record releases only when its
                // acknowledgement covers the stream end. Fully acknowledged
                // output has nothing left to preserve.
                let v6 = crate::protocol::protocol_version()
                    == crate::protocol::INVENTORY_PROTOCOL_VERSION;
                if v6 {
                    let range = (output.len() > 0).then_some((output.from, output.to));
                    let saved = store.set_final_range(&controller.execution.generation_id, range);
                    let gap = saved.is_ok() && ending && range.is_some();
                    if saved.is_err()
                        || (gap
                            && store
                                .mark_final_gap(&controller.execution.generation_id)
                                .is_err())
                    {
                        fatal = true;
                        ending = true;
                        stop_all(&controllers);
                        deadline.get_or_insert_with(|| {
                            Instant::now() + DRAIN_LIMIT + Duration::from_secs(2)
                        });
                    }
                }
                if output.len() > 0 && !ending {
                    // This record can only be replayed or acknowledged from here on.
                    output.compact();
                    finals.insert(
                        id.clone(),
                        FinalRecord {
                            execution: controller.execution.clone(),
                            output,
                        },
                    );
                } else {
                    let mut budget = retention_budget.lock().unwrap_or_else(|e| e.into_inner());
                    output.acknowledge(output.to, &mut budget);
                    drop(budget);
                    workers::notify_output_workers();
                }
            }
            if finish_execution(
                &store,
                &mut pending,
                &identity,
                &controller.execution,
                retired,
                ending || active.is_none(),
                controller.orphaned,
            )
            .is_err()
            {
                fatal = true;
                ending = true;
                stop_all(&controllers);
                deadline
                    .get_or_insert_with(|| Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
            } else if !suppress {
                let completion_deadline = controller.close_deadline.or_else(|| {
                    if retired && natural_exit && !controller.gate.is_stopped() {
                        None
                    } else {
                        Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2))
                    }
                });
                pending_completions.insert(id, completion_deadline);
            }
        }
        if !ending
            && !barrier_sent
            && let Some(authority) = &offered
        {
            let live: HashSet<_> = controllers
                .keys()
                .cloned()
                .chain(local_unresolved.iter().cloned())
                .collect();
            if classify(&store, &live).is_err() {
                fatal = true;
                ending = true;
                deadline = Some(Instant::now() + DRAIN_LIMIT);
            } else if crate::protocol::protocol_version()
                == crate::protocol::INVENTORY_PROTOCOL_VERSION
            {
                let _gate = authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                let result = (|| -> Result<RecoverySnapshot, ()> {
                    if current_connection
                        .is_none_or(|id| active_connection.load(Ordering::Acquire) != id)
                    {
                        return Err(());
                    }
                    store.clear_fence()?;
                    store.open_incarnation(authority, offered_incarnation)?;
                    let snapshot = RecoverySnapshot::begin(
                        &store,
                        SnapshotBinding {
                            root_id: identity.root_id.clone(),
                            authority: authority.clone(),
                            executor_instance_id: instance.clone(),
                            incarnation: offered_incarnation,
                            snapshot_id: Uuid::new_v4().to_string(),
                        },
                    )?;
                    queue_recovery(&mut pending, &identity, authority, snapshot.begin_frame())?;
                    Ok(snapshot)
                })();
                match result {
                    Ok(snapshot) => {
                        recovery_at = Instant::now();
                        recovery = Some(snapshot);
                        recovery_deadline = Some(Instant::now() + Duration::from_secs(30));
                        barrier_sent = true;
                        deadline = None;
                    }
                    Err(()) => {
                        if let Some(id) = current_connection {
                            let _ = active_connection.compare_exchange(
                                id,
                                0,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            );
                        }
                        if let Some(cancel) = &current_io_cancel {
                            cancel.signal();
                        }
                    }
                }
            } else if let Ok(inventory) = inventory(&store, &controllers, &finals) {
                if queue(
                    &mut pending,
                    &identity,
                    "barrier",
                    merge(authority.fields(), inventory),
                )
                .is_err()
                {
                    fatal = true;
                    ending = true;
                    deadline = Some(Instant::now() + DRAIN_LIMIT);
                } else {
                    barrier_sent = true;
                    deadline = None;
                }
            } else {
                fatal = true;
                ending = true;
                deadline = Some(Instant::now() + DRAIN_LIMIT);
            }
        }
        if ending && controllers.is_empty() && deferred_refusals.is_empty() && !finished_writing {
            fatal |= unjoined_workers;
            listener_stop.store(true, Ordering::Release);
            listener_cancel.signal();
            if listener.as_ref().is_none_or(|t| t.is_finished()) {
                fatal |= join_finished(&mut listener);
                if !unjoined_workers {
                    fatal |= store.close_instance(&instance).is_err();
                }
                if shutdown_reply && !fatal {
                    fatal |=
                        queue(&mut pending, &identity, "shutdown-complete", json!({})).is_err();
                }
                if !abort_writer && write_tx.is_some() {
                    pending.push_back(WriteItem::Finish);
                } else if write_tx.is_none() {
                    writer_done.store(true, Ordering::Release);
                }
                finished_writing = true;
            }
        }
        while !abort_writer && let Some(item) = pending.pop_front() {
            let Some(tx) = &write_tx else {
                break;
            };
            match tx.try_send(item) {
                Ok(()) => (),
                Err(mpsc::TrySendError::Full(item)) => {
                    pending.push_front(item);
                    break;
                }
                Err(mpsc::TrySendError::Disconnected(_)) => {
                    writer_failed.store(true, Ordering::Release);
                    break;
                }
            }
        }
        if finished_writing
            && (writer_done.load(Ordering::Acquire)
                || (abort_writer && writer.as_ref().is_none_or(|t| t.is_finished())))
        {
            if let Some(t) = writer.take()
                && t.join().is_err()
            {
                return false;
            }
            return !unjoined_workers && !fatal && !writer_failed.load(Ordering::Acquire);
        }
        if events_drained
            && controllers.values().all(|controller| {
                controller.finished.is_none()
                    && controller.close_deadline.is_none()
                    && controller.pressure_error.is_none()
            })
            && incoming.is_empty()
            && pending.is_empty()
            && replays.is_empty()
            && deferred_starts.is_empty()
            && deferred_refusals.is_empty()
            && ready_actions.is_empty()
            && held_control.is_none()
            && pending_completions.is_empty()
            && !ending
        {
            // Exit notifications and pipe messages share the same bounded
            // queue. A failed wake send means a pending message already wakes us.
            if !listener_stop.load(Ordering::Acquire)
                && current_connection
                    .is_none_or(|id| active_connection.load(Ordering::Acquire) == id)
            {
                received_pipe_event = match controllers
                    .values()
                    .map(|controller| controller.lease_deadline)
                    .chain(recovery_deadline)
                    .min()
                {
                    Some(at) => pipe_rx
                        .recv_timeout(at.saturating_duration_since(Instant::now()))
                        .ok(),
                    // No controller lease or recovery deadline remains. Keep uncollected
                    // terminal output available, but don't hold an empty store forever.
                    None if current_connection.is_none() && finals.is_empty() => {
                        match pipe_rx.recv_timeout(IDLE_RECONNECT_GRACE) {
                            Ok(event) => Some(event),
                            Err(mpsc::RecvTimeoutError::Disconnected) => return false,
                            Err(mpsc::RecvTimeoutError::Timeout) => {
                                // Serialize with the pipe handshake so a newly authenticated
                                // connection wins even if its Connected event is still queued.
                                let _gate =
                                    authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
                                if active_connection.load(Ordering::Acquire) == 0 {
                                    listener_stop.store(true, Ordering::Release);
                                    listener_cancel.signal();
                                    ending = true;
                                    deadline = Some(Instant::now() + DRAIN_LIMIT);
                                }
                                None
                            }
                        }
                    }
                    None => pipe_rx.recv().ok(),
                };
            }
        } else {
            thread::sleep(POLL);
        }
    }
}

/// The unit tests link as a windowed program, like the executor, and so own no
/// console. A console child would open one, which Windows hands to the user's
/// default terminal: a window that takes the focus on every test run.
#[cfg(test)]
fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut command = std::process::Command::new(program);
    command.creation_flags(windows::Win32::System::Threading::CREATE_NO_WINDOW.0);
    command
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::protocol::{Execution, Start};
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        WaitForSingleObject,
    };

    struct CrashDir(PathBuf);
    impl Drop for CrashDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn live_terminal_sends_status_before_output_and_resets_across_replay_gaps() {
        let identity = Identity::new(Uuid::new_v4().to_string()).unwrap();
        let execution = Execution {
            operation_id: Uuid::new_v4().to_string(),
            operation_seq: 1,
            generation_id: Uuid::new_v4().to_string(),
            lease_id: Uuid::new_v4().to_string(),
            stream_id: Uuid::new_v4().to_string(),
        };
        let mut fields = json!({
            "statusRules": [{"id":"ready","status":"needs_reply","attention":"needs_reply",
                "priority":1,"condition":"always","kind":"substring","pattern":"ready"}],
            "autoResponseRules": [{"id":"answer","response":"ok","priority":1,
                "condition":"needs_reply","kind":"substring","pattern":"prompt"}]
        });
        let rules = crate::protocol::take_start_rules(fields.as_object_mut().unwrap()).unwrap();
        let mut terminal = LiveTerminal::new(rules);
        let mut pending = VecDeque::new();
        terminal
            .queue(
                &mut pending,
                &identity,
                &execution,
                0,
                b"\x1b[32mready prompt",
            )
            .unwrap();
        // Missing live bytes may have changed status. Never act on stale state.
        terminal
            .queue(&mut pending, &identity, &execution, 100, b"prompt")
            .unwrap();
        let kinds: Vec<_> = pending
            .into_iter()
            .map(|item| {
                let WriteItem::Frame(bytes) = item else {
                    return Value::Null;
                };
                serde_json::from_slice::<Value>(&bytes).unwrap()["type"].clone()
            })
            .collect();
        assert_eq!(
            kinds,
            [
                "terminal-status",
                "output",
                "terminal-auto-response",
                "output"
            ]
        );
    }

    #[test]
    fn binary_output_frames_carry_raw_bytes() {
        use crate::protocol::{Framing, MAX_FRAME_BYTES};
        use poracode_framing::{Frame, FrameLimit, decode_frame};

        let identity = Identity::new(Uuid::new_v4().to_string()).unwrap();
        let execution = Execution {
            operation_id: Uuid::new_v4().to_string(),
            operation_seq: 1,
            generation_id: Uuid::new_v4().to_string(),
            lease_id: Uuid::new_v4().to_string(),
            stream_id: Uuid::new_v4().to_string(),
        };
        let data = [0xff, 0x00, 0x1b, b'[', b'0', b'm'];
        let mut pending = VecDeque::new();
        queue_output(
            &mut pending,
            &identity,
            Framing::Binary,
            &execution,
            9,
            &data,
        )
        .unwrap();
        let frame = match pending.pop_front().unwrap() {
            WriteItem::Frame(frame) => frame,
            _ => Vec::new(),
        };
        assert!(!frame.is_empty());
        let (decoded, consumed) = decode_frame(FrameLimit::new(MAX_FRAME_BYTES), &frame)
            .unwrap()
            .unwrap();
        assert_eq!(consumed, frame.len());
        match decoded {
            Frame::PtyOutput(output) => {
                assert_eq!(output.exec_id, execution.generation_id);
                assert_eq!((output.from_byte, output.to_byte), (9, 15));
                assert_eq!(output.data, data);
            }
            Frame::Json(_) => assert_eq!(decoded.kind(), poracode_framing::FRAME_KIND_PTY_OUTPUT),
        }
    }

    #[test]
    fn classify_retires_only_well_formed_prior_boot_records() {
        let dir = CrashDir(std::env::temp_dir().join(format!("execd-reboot-{}", Uuid::new_v4())));
        let root = Uuid::new_v4().to_string();
        let current = "11111111111111111111111111111111:3:100";
        let sessions = [
            "22222222222222222222222222222222:3:100",
            "11111111111111111111111111111111:4:100",
            "11111111111111111111111111111111:3:101",
            "different-session",
        ];
        let instance = Uuid::new_v4().to_string();
        let boot = Uuid::new_v4().to_string();
        let mut store = Store::open(
            &dir.0,
            &root,
            true,
            &instance,
            &boot,
            (std::process::id(), "1"),
            current,
        )
        .unwrap();
        let authority = Authority {
            epoch: 1,
            instance: Uuid::new_v4().to_string(),
        };
        store.open_epoch(&authority).unwrap();
        for seq in 1..=sessions.len() as u64 {
            let id = Uuid::new_v4().to_string();
            let execution = Execution {
                operation_id: id.clone(),
                operation_seq: seq,
                generation_id: id.clone(),
                lease_id: Uuid::new_v4().to_string(),
                stream_id: Uuid::new_v4().to_string(),
            };
            store
                .admit(
                    &authority,
                    &execution,
                    "scope",
                    &format!("Local\\poracode-execd-{root}-{id}"),
                    80,
                    24,
                )
                .unwrap();
        }
        drop(store);
        let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_redundant_update BEFORE UPDATE OF state ON executions
            WHEN OLD.state='unresolved' AND NEW.state='unresolved'
            BEGIN SELECT RAISE(ABORT,'unchanged classification'); END;",
        )
        .unwrap();
        for (index, session) in sessions.iter().enumerate() {
            db.execute(
                "UPDATE executions SET session_id=?1 WHERE operation_seq=?2",
                rusqlite::params![session, index as i64 + 1],
            )
            .unwrap();
        }
        drop(db);
        let store = Store::open(
            &dir.0,
            &root,
            false,
            &Uuid::new_v4().to_string(),
            &boot,
            (std::process::id(), "1"),
            current,
        )
        .unwrap();
        classify(&store, &HashSet::new()).unwrap();
        classify(&store, &HashSet::new()).unwrap();
        let records = store.records().unwrap();
        assert_eq!(
            (records[0].state.as_str(), records[0].proof),
            ("retired", true)
        );
        for record in &records[1..] {
            assert_eq!((record.state.as_str(), record.proof), ("unresolved", false));
        }
    }

    #[test]
    fn abrupt_crash_without_started_identity_remains_unresolved() {
        const ROOT: &str = "3b241101-e2bb-4255-8caf-4136c566a962";
        if let Ok(phase) = std::env::var("PORACODE_EXECD_CRASH_WINDOW") {
            let path = PathBuf::from(std::env::var_os("PORACODE_EXECD_CRASH_DIR").unwrap());
            let instance = Uuid::new_v4().to_string();
            let boot = Uuid::new_v4().to_string();
            let creation = pty::service_creation_time().unwrap();
            let mut store = Store::open(
                &path,
                ROOT,
                true,
                &instance,
                &boot,
                (std::process::id(), &creation),
                &pty::session_identity().unwrap(),
            )
            .unwrap();
            let authority = Authority {
                epoch: 1,
                instance: Uuid::new_v4().to_string(),
            };
            store.open_epoch(&authority).unwrap();
            let id = Uuid::new_v4().to_string();
            let execution = Execution {
                operation_id: id.clone(),
                operation_seq: 1,
                generation_id: id.clone(),
                lease_id: Uuid::new_v4().to_string(),
                stream_id: Uuid::new_v4().to_string(),
            };
            let name = format!("Local\\poracode-execd-{ROOT}-{id}");
            let job = pty::create_job(&name).unwrap();
            store
                .admit(&authority, &execution, "scope", &name, 80, 24)
                .unwrap();
            if phase == "process" {
                let start = Start {
                    command: "powershell.exe".into(),
                    args: vec![
                        "-NoProfile".into(),
                        "-Command".into(),
                        "Start-Sleep -Seconds 30".into(),
                    ],
                    cwd: std::env::current_dir()
                        .unwrap()
                        .to_string_lossy()
                        .into_owned(),
                    env: std::env::vars().collect(),
                    cols: 80,
                    rows: 24,
                    mode: crate::protocol::StartMode::Pty,
                };
                let running = pty::launch(start, job, &execution::LaunchGate::default())
                    .ok()
                    .unwrap();
                assert!(pty::process_exit(running.process.0).unwrap().is_none());
                std::fs::write(path.join("created-pid"), running.pid.to_string()).unwrap();
                std::process::exit(73);
            }
            std::process::exit(73);
        }
        for phase in ["admitted", "process"] {
            let dir = CrashDir(
                std::env::temp_dir().join(format!("execd-crash-window-{}", Uuid::new_v4())),
            );
            let output = hidden_command(std::env::current_exe().unwrap())
                .args(["--exact", "windows_runtime::tests::abrupt_crash_without_started_identity_remains_unresolved", "--nocapture"])
                .env("PORACODE_EXECD_CRASH_WINDOW", phase).env("PORACODE_EXECD_CRASH_DIR", &dir.0).output().unwrap();
            assert_eq!(
                output.status.code(),
                Some(73),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            if phase == "process" {
                let pid: u32 = std::fs::read_to_string(dir.0.join("created-pid"))
                    .unwrap()
                    .parse()
                    .unwrap();
                if let Ok(process) = unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                        false,
                        pid,
                    )
                } {
                    assert_eq!(unsafe { WaitForSingleObject(process, 5000) }, WAIT_OBJECT_0);
                    unsafe {
                        CloseHandle(process).unwrap();
                    }
                }
            }
            let db = rusqlite::Connection::open(dir.0.join("custody.sqlite3")).unwrap();
            let row: (String, Option<u32>, Option<String>) = db
                .query_row("SELECT state,pid,creation_ticks FROM executions", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .unwrap();
            assert_eq!(row, ("starting".into(), None, None));
            drop(db);
            let instance = Uuid::new_v4().to_string();
            let store = Store::open(
                &dir.0,
                ROOT,
                false,
                &instance,
                &Uuid::new_v4().to_string(),
                (std::process::id(), "1"),
                &pty::session_identity().unwrap(),
            )
            .unwrap();
            classify(&store, &HashSet::new()).unwrap();
            let inventory = store.inventory().unwrap();
            assert_eq!(inventory["highestAdmittedOperationSeq"], 1);
            assert_eq!(inventory["items"][0]["state"], "unresolved");
            assert!(inventory["items"][0]["proof"].is_null());
        }
    }

    #[test]
    fn unresolved_local_workers_cannot_be_reclassified_as_joined() {
        let path = std::env::temp_dir().join(format!("execd-local-unresolved-{}", Uuid::new_v4()));
        let root = Uuid::new_v4().to_string();
        let instance = Uuid::new_v4().to_string();
        let boot = Uuid::new_v4().to_string();
        let mut store = Store::open(
            &path,
            &root,
            true,
            &instance,
            &boot,
            (std::process::id(), "1"),
            &pty::session_identity().unwrap(),
        )
        .unwrap();
        let authority = Authority {
            epoch: 1,
            instance: Uuid::new_v4().to_string(),
        };
        store.open_epoch(&authority).unwrap();
        let id = Uuid::new_v4().to_string();
        let execution = Execution {
            operation_id: id.clone(),
            operation_seq: 1,
            generation_id: id.clone(),
            lease_id: Uuid::new_v4().to_string(),
            stream_id: Uuid::new_v4().to_string(),
        };
        let job = format!("Local\\poracode-execd-{root}-{id}");
        store
            .admit(&authority, &execution, "scope", &job, 80, 24)
            .unwrap();
        let mut process = hidden_command("cmd.exe")
            .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
            .spawn()
            .unwrap();
        let (mut created, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        unsafe {
            GetProcessTimes(
                HANDLE(process.as_raw_handle()),
                &mut created,
                &mut exit,
                &mut kernel,
                &mut user,
            )
            .unwrap();
        }
        let ticks = ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
            .to_string();
        store.started(&id, process.id(), &ticks).unwrap();
        store
            .transition(&id, "unresolved", None, false, Some("worker unjoined"))
            .unwrap();
        process.kill().unwrap();
        process.wait().unwrap();
        // This executor still owns the worker, whatever the kernel says.
        classify(&store, &HashSet::from([id.clone()])).unwrap();
        let record = &store.records().unwrap()[0];
        assert_eq!((record.state.as_str(), record.proof), ("unresolved", false));
        // The worker ended with it, so a replacement needs only the kernel's proof.
        classify(&store, &HashSet::new()).unwrap();
        let record = &store.records().unwrap()[0];
        assert_eq!((record.state.as_str(), record.proof), ("retired", true));
        drop(store);
        std::fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn unconfirmed_completion_sends_a_scoped_error_after_persisting_unresolved() {
        let path =
            CrashDir(std::env::temp_dir().join(format!("execd-unconfirmed-{}", Uuid::new_v4())));
        let root = Uuid::new_v4().to_string();
        let mut store = Store::open(
            &path.0,
            &root,
            true,
            &Uuid::new_v4().to_string(),
            &Uuid::new_v4().to_string(),
            (std::process::id(), "1"),
            &pty::session_identity().unwrap(),
        )
        .unwrap();
        let owner = Authority {
            epoch: 1,
            instance: Uuid::new_v4().to_string(),
        };
        store.open_epoch(&owner).unwrap();
        let id = Uuid::new_v4().to_string();
        let execution = Execution {
            operation_id: id.clone(),
            operation_seq: 1,
            generation_id: id.clone(),
            lease_id: Uuid::new_v4().to_string(),
            stream_id: Uuid::new_v4().to_string(),
        };
        store
            .admit(
                &owner,
                &execution,
                "scope",
                &format!("Local\\poracode-execd-{root}-{id}"),
                80,
                24,
            )
            .unwrap();
        let identity = Identity::new(root).unwrap();
        let mut pending = VecDeque::new();
        finish_execution(
            &store,
            &mut pending,
            &identity,
            &execution,
            false,
            false,
            false,
        )
        .unwrap();
        assert_eq!(store.records().unwrap()[0].state, "unresolved");
        let Some(WriteItem::Completion(frame, _)) = pending.pop_front() else {
            panic!("missing scoped error")
        };
        let frame: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(frame["type"], "error");
        assert_eq!(frame["code"], "retirement");
        assert_eq!(frame["executionGenerationId"], id);
        assert_eq!(frame["leaseId"], execution.lease_id);
        drop(store);
    }
}
