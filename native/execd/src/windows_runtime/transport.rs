//! Authenticated per-instance named-pipe connections.
use super::pty::Owned;
use super::security::{Handshakes, PipeSecurity};
use crate::protocol::{self, Authority, v3};
use serde_json::json;
use std::fs::File;
use std::io::{self, BufReader, Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{ERROR_IO_PENDING, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects};
use windows::core::PCWSTR;

#[derive(Clone)]
pub(super) struct Evidence {
    pub store_id: String,
    pub boot_id: String,
    pub creation_ticks: String,
    pub highest_epoch: u64,
    pub highest_incarnation: u64,
    pub authority: Option<String>,
    pub highest_seq: u64,
}

pub(super) enum PipeEvent {
    Wake,
    Connected {
        id: u64,
        authority: Authority,
        incarnation: u64,
        output: PipeFile,
    },
    Request {
        id: u64,
        request: Box<v3::Request>,
    },
    Disconnected {
        id: u64,
    },
    Protocol {
        id: u64,
    },
}

#[derive(Clone)]
pub(super) struct TransportState {
    pub provisioning: Arc<v3::Provisioning>,
    pub evidence: Arc<Mutex<Evidence>>,
    pub handshakes: Arc<Mutex<Handshakes>>,
    pub active: Arc<AtomicU64>,
    pub authorization_gate: Arc<Mutex<()>>,
    pub output_fence: Arc<Mutex<()>>,
    pub stopping: Arc<AtomicBool>,
    pub listener_cancel: CancelEvent,
    pub active_cancel: Arc<Mutex<Option<CancelEvent>>>,
    pub events: mpsc::SyncSender<PipeEvent>,
}

#[derive(Clone)]
pub(super) struct CancelEvent(Arc<OwnedHandle>);

impl CancelEvent {
    pub(super) fn new() -> io::Result<Self> {
        let handle = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xffff))?;
        Ok(Self(Arc::new(unsafe {
            OwnedHandle::from_raw_handle(handle.0)
        })))
    }

    fn handle(&self) -> HANDLE {
        HANDLE(self.0.as_raw_handle())
    }

    pub(super) fn signal(&self) {
        unsafe {
            let _ = SetEvent(self.handle());
        }
    }
}

// Keep the operation and its buffer alive until the kernel completes it,
// including after cancellation.
pub(super) fn overlapped(
    handle: HANDLE,
    cancel: &CancelEvent,
    listener: Option<&CancelEvent>,
    deadline: Option<Instant>,
    start: impl FnOnce(*mut OVERLAPPED, *mut u32) -> windows::core::Result<()>,
) -> io::Result<u32> {
    let mut handles = [cancel.handle(), HANDLE::default(), HANDLE::default()];
    let count_cancel = if let Some(listener) = listener {
        handles[1] = listener.handle();
        2
    } else {
        1
    };
    // Ready pipe bytes can complete synchronously even after a takeover.
    if deadline.is_some_and(|at| Instant::now() >= at)
        || unsafe { WaitForMultipleObjects(&handles[..count_cancel], false, 0) }
            != windows::Win32::Foundation::WAIT_TIMEOUT
    {
        return Err(io::ErrorKind::ConnectionAborted.into());
    }
    let event = super::pty::Owned(
        unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xffff))?,
    );
    let mut op = OVERLAPPED {
        hEvent: event.0,
        ..Default::default()
    };
    let mut count = 0;
    match start(&mut op, &mut count) {
        Ok(()) => (),
        Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
            handles[count_cancel] = event.0;
            let timeout = deadline.map_or(u32::MAX, |at| {
                at.saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(u128::from(u32::MAX - 1)) as u32
            });
            let wait = unsafe { WaitForMultipleObjects(&handles[..=count_cancel], false, timeout) };
            if wait.0 != WAIT_OBJECT_0.0 + count_cancel as u32 {
                unsafe {
                    let _ = CancelIoEx(handle, Some(&op));
                    let _ = GetOverlappedResult(handle, &op, &mut count, true);
                }
                return Err(io::Error::new(
                    io::ErrorKind::ConnectionAborted,
                    "pipe operation canceled",
                ));
            }
        }
        Err(e) => return Err(io::Error::from_raw_os_error(e.code().0 & 0xffff)),
    }
    unsafe { GetOverlappedResult(handle, &op, &mut count, false) }
        .map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xffff))?;
    Ok(count)
}

pub(super) struct PipeFile {
    file: File,
    cancel: CancelEvent,
    listener_cancel: Option<CancelEvent>,
    deadline: Option<Instant>,
}

impl PipeFile {
    fn new(file: File, cancel: CancelEvent, listener_cancel: Option<CancelEvent>) -> Self {
        Self {
            file,
            cancel,
            listener_cancel,
            deadline: Some(Instant::now() + Duration::from_secs(10)),
        }
    }

    pub(super) fn cancel_event(&self) -> CancelEvent {
        self.cancel.clone()
    }

    fn wait<T>(&self, start: T) -> io::Result<u32>
    where
        T: FnOnce(*mut OVERLAPPED, *mut u32) -> windows::core::Result<()>,
    {
        let handle = HANDLE(self.file.as_raw_handle());
        overlapped(
            handle,
            &self.cancel,
            self.listener_cancel.as_ref(),
            self.deadline,
            start,
        )
    }

    fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            file: self.file.try_clone()?,
            cancel: self.cancel.clone(),
            listener_cancel: self.listener_cancel.clone(),
            deadline: self.deadline,
        })
    }

    fn established(&mut self) {
        self.listener_cancel = None;
        self.deadline = None;
    }
}

impl Read for PipeFile {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let handle = HANDLE(self.file.as_raw_handle());
        self.wait(|op, count| unsafe { ReadFile(handle, Some(bytes), Some(count), Some(op)) })
            .map(|n| n as usize)
    }
}

impl Write for PipeFile {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let handle = HANDLE(self.file.as_raw_handle());
        self.wait(|op, count| unsafe { WriteFile(handle, Some(bytes), Some(count), Some(op)) })
            .map(|n| n as usize)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn reject(output: &mut PipeFile, reason: &str) {
    let frame = json!({"type":"connect-reject", "reason":reason, "detail":"Connection rejected"});
    let _ = writeln!(output, "{frame}");
}

pub(super) struct PipeOutput {
    pub file: PipeFile,
    pub stop: Arc<AtomicBool>,
}

impl Write for PipeOutput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.stop.load(Ordering::Acquire) {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "writer stopped"));
        }
        self.file.write(&bytes[..bytes.len().min(16 * 1024)])
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn connection(pipe: Owned, id: u64, state: TransportState) {
    let TransportState {
        provisioning,
        evidence,
        handshakes,
        active,
        authorization_gate,
        output_fence,
        stopping,
        listener_cancel,
        active_cancel,
        events,
    } = state;
    let Ok(cancel) = CancelEvent::new() else {
        return;
    };
    let mut output = PipeFile::new(pipe.into_file(), cancel.clone(), Some(listener_cancel));
    let Ok(input) = output.try_clone() else {
        return;
    };
    let mut input = BufReader::new(input);
    let snapshot = evidence.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let nonce = {
        let mut state = handshakes.lock().unwrap_or_else(|e| e.into_inner());
        match state.nonce() {
            Ok(value) => value,
            Err(()) => {
                reject(&mut output, "authentication");
                return;
            }
        }
    };
    let mut challenge = json!({"type":"server-challenge", "executorInstanceId":provisioning.executor_instance_id,
        "executorStoreId":snapshot.store_id, "executorVersion":env!("CARGO_PKG_VERSION"),
        "pipeEndpoint":provisioning.endpoint, "protocolVersion":provisioning.protocol_version, "serverNonce":nonce,
        "pid":std::process::id(), "creationTicks":snapshot.creation_ticks, "bootId":snapshot.boot_id, "highestAcceptedEpoch":snapshot.highest_epoch,
        "highestAdmittedOperationSeq":snapshot.highest_seq, "capabilities":v3::capabilities(provisioning.protocol_version)});
    if let Some(id) = &provisioning.migration_id {
        challenge["migrationId"] = json!(id);
    }
    let challenge = challenge.to_string();
    if writeln!(output, "{challenge}")
        .and_then(|()| output.flush())
        .is_err()
    {
        return;
    }
    let connect = match protocol::read_frame(&mut input) {
        Ok(Some(bytes)) => match v3::Connect::parse(&bytes) {
            Ok(value) => value,
            Err(()) => {
                reject(&mut output, "protocol");
                return;
            }
        },
        _ => {
            reject(&mut output, "protocol");
            return;
        }
    };
    let proof = {
        let _gate = authorization_gate.lock().unwrap_or_else(|e| e.into_inner());
        if stopping.load(Ordering::Acquire) {
            reject(&mut output, "authentication");
            return;
        }
        let mut state = handshakes.lock().unwrap_or_else(|e| e.into_inner());
        let current = evidence.lock().unwrap_or_else(|e| e.into_inner());
        match state.authenticate(
            &provisioning,
            &connect,
            challenge.as_bytes(),
            current.highest_epoch,
            current.authority.as_deref(),
            current.highest_incarnation,
        ) {
            Ok(proof) => {
                let _fence = output_fence.lock().unwrap_or_else(|e| e.into_inner());
                active.store(id, Ordering::Release);
                if let Some(previous) = active_cancel
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .replace(cancel.clone())
                {
                    previous.signal();
                }
                proof
            }
            Err(reason) => {
                reject(&mut output, reason);
                return;
            }
        }
    };
    let proof: String = proof.iter().map(|byte| format!("{byte:02x}")).collect();
    if writeln!(
        output,
        "{}",
        json!({"type":"connect-accept","serverProof":proof})
    )
    .and_then(|()| output.flush())
    .is_err()
    {
        {
            let _fence = output_fence.lock().unwrap_or_else(|e| e.into_inner());
            let _ = active.compare_exchange(id, 0, Ordering::AcqRel, Ordering::Acquire);
        }
        let _ = events.send(PipeEvent::Disconnected { id });
        return;
    }
    // Listener shutdown must not interrupt a writer draining its final frames.
    input.get_mut().established();
    output.established();
    if events
        .send(PipeEvent::Connected {
            id,
            authority: connect.authority,
            incarnation: connect.incarnation,
            output,
        })
        .is_err()
    {
        return;
    }
    loop {
        let event = match protocol::read_frame(&mut input) {
            Ok(Some(bytes)) => match v3::parse(&bytes, &provisioning.root_id) {
                Ok(request) => PipeEvent::Request {
                    id,
                    request: Box::new(request),
                },
                Err(()) => PipeEvent::Protocol { id },
            },
            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
                PipeEvent::Protocol { id }
            }
            _ => PipeEvent::Disconnected { id },
        };
        let terminal = !matches!(event, PipeEvent::Request { .. });
        if matches!(event, PipeEvent::Disconnected { .. }) {
            let _fence = output_fence.lock().unwrap_or_else(|e| e.into_inner());
            let _ = active.compare_exchange(id, 0, Ordering::AcqRel, Ordering::Acquire);
        }
        if events.send(event).is_err() || terminal {
            return;
        }
    }
}

pub(super) fn listen(
    security: PipeSecurity,
    first: Owned,
    state: TransportState,
) -> JoinHandle<()> {
    struct ListenerExit(Arc<AtomicBool>, mpsc::SyncSender<PipeEvent>);
    impl Drop for ListenerExit {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
            let _ = self.1.try_send(PipeEvent::Wake);
        }
    }
    thread::spawn(move || {
        let _exit = ListenerExit(state.stopping.clone(), state.events.clone());
        let next_id = AtomicU64::new(1);
        let connections = Arc::new(());
        let mut listening = first;
        while !state.stopping.load(Ordering::Acquire) {
            let authorized = match security.accept(&listening, &state.listener_cancel) {
                Ok(authorized) => authorized,
                Err(()) if state.stopping.load(Ordering::Acquire) => return,
                Err(()) => {
                    let Ok(next) = security.create(&state.provisioning.endpoint, false) else {
                        return;
                    };
                    listening = next;
                    continue;
                }
            };
            let Ok(next) = security.create(&state.provisioning.endpoint, false) else {
                return;
            };
            let connected = std::mem::replace(&mut listening, next);
            if !authorized {
                let _ = writeln!(
                    std::io::stderr().lock(),
                    "executor: connection custody rejected"
                );
                reject(
                    &mut PipeFile::new(connected.into_file(), state.listener_cancel.clone(), None),
                    "authentication",
                );
                continue;
            }
            let id = next_id.fetch_add(1, Ordering::Relaxed);
            if id == 0 {
                return;
            }
            // Only the listener acquires slots. Its own reference is not a connection.
            if Arc::strong_count(&connections) > protocol::MAX_CONNECTIONS {
                continue;
            }
            let slot = Arc::clone(&connections);
            let connection_state = state.clone();
            thread::spawn(move || {
                let _slot = slot;
                connection(connected, id, connection_state);
            });
        }
    })
}
