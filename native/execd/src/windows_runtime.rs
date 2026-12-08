//! Root-scoped service: one durable writer and multiplexed ConPTY controllers.
mod execution;
mod input;
mod pty;
mod workers;

use crate::protocol::{
    Action, Authority, CAPABILITIES, Execution, Identity, MAX_FRAME_BYTES, Request,
};
use crate::store::{Store, StoreOpenError};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use execution::{Controller, Event, EventKind};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;
use workers::{Control, WriteItem, cancel, control_thread, join_finished, writer_thread};

const DRAIN_LIMIT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(5);
const MAX_DEFERRED_ACTIONS: usize = 4096;
const MAX_DEFERRED_REFUSALS: usize = 4096;
// Existing v2 peers treat this as a generic launch error and remain fail-closed.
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
    let mut bytes = identity.frame(kind, fields).to_string().into_bytes();
    bytes.push(b'\n');
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(());
    }
    pending.push_back(if let Some(id) = completion {
        WriteItem::Completion(bytes, id)
    } else {
        WriteItem::Frame(bytes)
    });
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
fn classify(store: &Store, local_unresolved: &HashSet<String>) -> Result<(), ()> {
    let deadline = Instant::now() + DRAIN_LIMIT;
    for record in store.records()? {
        if matches!(record.state.as_str(), "retired" | "not-admitted")
            || local_unresolved.contains(&record.execution.generation_id)
        {
            continue;
        }
        if pty::reconcile(&record, &store.session, deadline).is_ok() {
            store.transition(&record.execution.generation_id, "retired", None, true, None)?;
        } else {
            store.transition(
                &record.execution.generation_id,
                "unresolved",
                None,
                false,
                Some("kernel identity unresolved"),
            )?;
        }
    }
    Ok(())
}
fn finish_execution(
    store: &Store,
    pending: &mut VecDeque<WriteItem>,
    identity: &Identity,
    execution: &Execution,
    retired: bool,
    ending: bool,
) -> Result<(), ()> {
    if retired {
        store.transition(&execution.generation_id, "retired", None, true, None)?;
        if !ending {
            queue(pending, identity, "retired", execution.fields())?;
        }
    } else {
        store.transition(
            &execution.generation_id,
            "unresolved",
            None,
            false,
            Some("retirement unconfirmed"),
        )?;
        queue(
            pending,
            identity,
            "error",
            merge(
                execution.fields(),
                json!({"code":"retirement","detail":"retirement unconfirmed"}),
            ),
        )?;
    }
    Ok(())
}

pub fn serve(identity: Identity, path: PathBuf, create: bool) -> bool {
    let instance = Uuid::new_v4().to_string();
    let boot = Uuid::new_v4().to_string();
    let initialize = || -> Result<Store, StoreOpenError> {
        let creation = pty::service_creation_time()?;
        let session = pty::session_identity()?;
        let store = Store::open(
            &path,
            &identity.root_id,
            create,
            &instance,
            &boot,
            (std::process::id(), &creation),
            &session,
        )?;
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
    let control_stop = Arc::new(AtomicBool::new(false));
    let writer_failed = Arc::new(AtomicBool::new(false));
    let writer_done = Arc::new(AtomicBool::new(false));
    let writer_stop = Arc::new(AtomicBool::new(false));
    let (control_tx, control_rx) = mpsc::sync_channel(8);
    let mut control = Some(control_thread(
        identity.clone(),
        control_tx,
        control_stop.clone(),
    ));
    let (write_tx, write_rx) = mpsc::sync_channel(8);
    let (completion_tx, completion_rx) = mpsc::channel();
    let mut writer = Some(writer_thread(
        write_rx,
        writer_failed.clone(),
        writer_done.clone(),
        writer_stop.clone(),
        completion_tx,
    ));
    let (events_tx, events_rx) = mpsc::sync_channel::<Event>(16);
    let mut pending = VecDeque::new();
    if queue(&mut pending, &identity, "service-ready", json!({"executorVersion":env!("CARGO_PKG_VERSION"),
        "protocolVersion":2,"platform":crate::platform(),"arch":crate::arch(),"pid":std::process::id(),
        "bootId":boot,"executorInstanceId":instance,"executorStoreId":store.store_id,
        "highestAcceptedEpoch":store.highest_epoch,"highestAdmittedOperationSeq":store.highest_seq,
        "capabilities":CAPABILITIES})).is_err() { return false; }
    let mut controllers = HashMap::<String, Controller>::new();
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
    let mut ending = false;
    let mut shutdown_reply = false;
    let mut fatal = false;
    let mut abort_writer = false;
    let mut deadline: Option<Instant> = None;
    let mut finished_writing = false;

    loop {
        while let Ok(id) = completion_rx.try_recv() {
            pending_completions.remove(&id);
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
        if writer_failed.load(Ordering::Acquire) {
            abort_writer = true;
            fatal = true;
            if !ending {
                ending = true;
                active = None;
                stop_all(&controllers);
                deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
            }
        }
        if abort_writer {
            writer_stop.store(true, Ordering::Release);
            if let Some(t) = &writer {
                cancel(t);
            }
            // Wake a writer waiting for a frame; if the channel is full it
            // will observe writer_stop when it receives its next item.
            let _ = write_tx.try_send(WriteItem::Finish);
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
                    (control_rx.try_recv().ok(), false, false)
                }
            } else if deferred_starts.len() < 8 {
                (control_rx.try_recv().ok(), false, false)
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
            match event {
                Control::Eof => {
                    ending = true;
                    active = None;
                    stop_all(&controllers);
                    deadline.get_or_insert_with(|| {
                        Instant::now() + DRAIN_LIMIT + Duration::from_secs(2)
                    });
                }
                Control::Protocol | Control::Transport => {
                    invalid = true;
                }
                Control::Request(request) if !ending => {
                    match *request {
                        Request::Offer(authority) => {
                            if !store.accepts_offer(&authority)
                                || (offered.is_some() && !barrier_sent)
                            {
                                invalid = true;
                            } else {
                                active = None;
                                offered = Some(authority);
                                barrier_sent = false;
                                let close_deadline =
                                    Instant::now() + DRAIN_LIMIT + Duration::from_secs(2);
                                for completion in pending_completions.values_mut() {
                                    completion.get_or_insert(close_deadline);
                                }
                                for controller in controllers.values_mut() {
                                    controller.gate.stop();
                                    controller.close_deadline.get_or_insert(close_deadline);
                                }
                                deadline = Some(close_deadline);
                            }
                        }
                        Request::Open(authority) => {
                            if !barrier_sent
                                || offered.as_ref() != Some(&authority)
                                || store.open_epoch(&authority).is_err()
                            {
                                invalid = true;
                            } else {
                                active = Some(authority.clone());
                                if queue(
                                    &mut pending,
                                    &identity,
                                    "epoch-opened",
                                    authority.fields(),
                                )
                                .is_err()
                                {
                                    invalid = true;
                                }
                            }
                        }
                        Request::Inventory(authority) => {
                            if active.as_ref() != Some(&authority)
                                && !(barrier_sent && offered.as_ref() == Some(&authority))
                            {
                                invalid = true;
                            } else if let Ok(inventory) = store.inventory() {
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
                        Request::Shutdown(authority) => {
                            if active.as_ref() != Some(&authority)
                                && !(barrier_sent && offered.as_ref() == Some(&authority))
                            {
                                invalid = true;
                            } else {
                                ending = true;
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
                        } => {
                            if active.as_ref() != Some(&authority) {
                                invalid = true;
                            } else {
                                let job = format!(
                                    "Local\\poracode-execd-{}-{}",
                                    identity.root_id, execution.generation_id
                                );
                                let records = store.records();
                                if let Ok(records) = records {
                                    let existing =
                                        records.iter().find(|r| overlaps(&r.execution, &execution));
                                    if let Some(record) = existing {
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
                                    } else if store.saturated {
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
                                        if !has_capacity {
                                            invalid = reject_start(
                                                &mut pending,
                                                &mut deferred_refusals,
                                                &identity,
                                                &execution,
                                                "terminal launch failed",
                                            )
                                            .is_err();
                                        } else if records.iter().any(|r| {
                                            r.scope == scope
                                                && !matches!(
                                                    r.state.as_str(),
                                                    "retired" | "not-admitted"
                                                )
                                        }) {
                                            invalid = true;
                                        } else {
                                            // A close matched this deferred start before
                                            // any job or process effect. Persist the same
                                            // exact absence evidence as a job refusal.
                                            let job_handle = if canceled {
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
                                                            let id =
                                                                execution.generation_id.clone();
                                                            controllers.insert(
                                                                id,
                                                                Controller::spawn(
                                                                    execution,
                                                                    start,
                                                                    job_handle,
                                                                    events_tx.clone(),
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
                        Request::Action { execution, action } => {
                            if let Some(controller) = controllers.get_mut(&execution.generation_id)
                            {
                                if controller.execution != execution {
                                    invalid = true;
                                } else if active.is_some() || offered.is_none() {
                                    invalid = controller.dispatch(action).is_err();
                                }
                            } else {
                                invalid = store
                                    .records()
                                    .map(|records| {
                                        if matches!(action, Action::Close)
                                            && let Some(record) = records.iter().find(|record| {
                                                record.state == "retired"
                                                    && same_execution(&record.execution, &execution)
                                            })
                                            && let Some(deadline) = pending_completions
                                                .get_mut(&record.execution.generation_id)
                                        {
                                            deadline.get_or_insert_with(|| {
                                                Instant::now()
                                                    + DRAIN_LIMIT
                                                    + Duration::from_secs(2)
                                            });
                                        }
                                        records.iter().any(|record| {
                                            overlaps(&record.execution, &execution)
                                                && !(same_execution(&record.execution, &execution)
                                                    && matches!(
                                                        record.state.as_str(),
                                                        "retired" | "not-admitted"
                                                    ))
                                        })
                                    })
                                    .unwrap_or(true);
                            }
                        }
                    }
                }
                Control::Request(_) => (),
            }
            if invalid && !ending {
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
        // While a writer is blocked, do not accumulate unbounded output; once
        // retiring, drain and discard output to let every worker join.
        for _ in 0..32 {
            if !ending && offered.is_none() && pending.len() >= 8 {
                break;
            }
            if !ending && barrier_sent && active.is_some() && pending.len() >= 8 {
                break;
            }
            let event = match events_rx.try_recv() {
                Ok(event) => event,
                Err(_) => break,
            };
            let Some(controller) = controllers.get_mut(&event.execution.generation_id) else {
                fatal = true;
                ending = true;
                stop_all(&controllers);
                deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
                break;
            };
            if controller.execution != event.execution {
                fatal = true;
                ending = true;
                stop_all(&controllers);
                deadline = Some(Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
                break;
            }
            let mut failed = false;
            let id_fields = event.execution.fields();
            match event.kind {
                EventKind::Started { pid, creation, cols, rows } => {
                    failed = store.started(&event.execution.generation_id, pid, &creation).is_err()
                        || (!ending && queue(&mut pending, &identity, "started", merge(id_fields, json!({"pid":pid,"creationTicks":creation,"cols":cols,"rows":rows,"outputByteCursor":0}))).is_err());
                }
                EventKind::Output { from, data } => {
                    if !ending && active.is_some() && queue(&mut pending, &identity, "output", merge(id_fields, json!({"fromByte":from,"toByte":from + data.len() as u64,"data":STANDARD.encode(data)}))).is_err() { failed = true; }
                }
                EventKind::Exited(code) => {
                    failed = store.transition(&event.execution.generation_id, "exited", Some(code), false, None).is_err()
                        || (!ending && queue(&mut pending, &identity, "exited", merge(id_fields, json!({"exitCode":code}))).is_err());
                }
                EventKind::Error(code, detail) => {
                    if !ending && queue(&mut pending, &identity, "error", merge(id_fields, json!({"code":code,"detail":detail}))).is_err() { failed = true; }
                    if code == "protocol" { failed = true; }
                }
                EventKind::Finished { retired, workers_joined, natural_exit } => {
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
            let Some(mut controller) = controllers.remove(&id) else {
                continue;
            };
            let panicked = join_finished(&mut controller.thread);
            let (retired, workers_joined, natural_exit) =
                controller.finished.unwrap_or((false, false, false));
            let retired = retired && workers_joined && !panicked;
            unjoined_workers |= !workers_joined || panicked;
            if !retired {
                local_unresolved.insert(id.clone());
            }
            if finish_execution(
                &store,
                &mut pending,
                &identity,
                &controller.execution,
                retired,
                ending,
            )
            .is_err()
            {
                fatal = true;
                ending = true;
                stop_all(&controllers);
                deadline
                    .get_or_insert_with(|| Instant::now() + DRAIN_LIMIT + Duration::from_secs(2));
            } else if !ending {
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
            && controllers.is_empty()
            && let Some(authority) = &offered
        {
            if classify(&store, &local_unresolved).is_err() {
                fatal = true;
                ending = true;
                deadline = Some(Instant::now() + DRAIN_LIMIT);
            } else if let Ok(inventory) = store.inventory() {
                if queue(
                    &mut pending,
                    &identity,
                    "epoch-barrier",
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
            control_stop.store(true, Ordering::Release);
            if let Some(t) = &control {
                cancel(t);
            }
            if control.as_ref().is_none_or(|t| t.is_finished()) {
                fatal |= join_finished(&mut control);
                if !unjoined_workers {
                    fatal |= store.close_instance(&instance).is_err();
                }
                if shutdown_reply && !fatal {
                    fatal |=
                        queue(&mut pending, &identity, "shutdown-complete", json!({})).is_err();
                }
                if !abort_writer {
                    pending.push_back(WriteItem::Finish);
                }
                finished_writing = true;
            }
        }
        while !abort_writer && let Some(item) = pending.pop_front() {
            match write_tx.try_send(item) {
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
        thread::sleep(POLL);
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::protocol::{Execution, Start};
    use std::os::windows::io::AsRawHandle;
    use std::process::Command;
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
        for (index, session) in sessions.iter().enumerate() {
            db.execute(
                "UPDATE executions SET session_id=?1 WHERE operation_seq=?2",
                rusqlite::params![session, index as u64 + 1],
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
            let output = Command::new(std::env::current_exe().unwrap())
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
        };
        let job = format!("Local\\poracode-execd-{root}-{id}");
        store
            .admit(&authority, &execution, "scope", &job, 80, 24)
            .unwrap();
        let mut process = Command::new("cmd.exe")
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
        classify(&store, &HashSet::from([id.clone()])).unwrap();
        assert_eq!(store.records().unwrap()[0].state, "unresolved");
        classify(&store, &HashSet::new()).unwrap();
        assert_eq!(store.records().unwrap()[0].state, "unresolved");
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
        let identity = Identity::new("a".repeat(48), root).unwrap();
        let mut pending = VecDeque::new();
        finish_execution(&store, &mut pending, &identity, &execution, false, false).unwrap();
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
