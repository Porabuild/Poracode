//! Authenticated per-instance named-pipe connections.
use super::pty::Owned;
use super::security::{Handshakes, PipeSecurity};
use crate::protocol::{self, Authority, v3};
use serde_json::json;
use std::fs::File;
use std::io::{self, BufReader, Read, Write};
use std::os::windows::io::AsRawHandle;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Pipes::PeekNamedPipe;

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
    Connected {
        id: u64,
        authority: Authority,
        incarnation: u64,
        output: File,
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
    pub events: mpsc::SyncSender<PipeEvent>,
}

fn reject(output: &mut File, reason: &str) {
    let frame = json!({"type":"connect-reject", "reason":reason, "detail":"Connection rejected"});
    let _ = writeln!(output, "{frame}");
    let _ = output.flush();
}

struct PipeInput {
    file: File,
    fence: Option<(Arc<AtomicU64>, u64)>,
}

impl Read for PipeInput {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        loop {
            if self
                .fence
                .as_ref()
                .is_some_and(|(active, id)| active.load(Ordering::Acquire) != *id)
            {
                return Err(io::Error::new(
                    io::ErrorKind::ConnectionAborted,
                    "connection fenced",
                ));
            }
            let mut available = 0;
            if let Err(error) = unsafe {
                PeekNamedPipe(
                    HANDLE(self.file.as_raw_handle()),
                    None,
                    0,
                    None,
                    Some(&mut available),
                    None,
                )
            } {
                return Err(io::Error::from_raw_os_error(error.code().0 & 0xffff));
            }
            if available == 0 {
                thread::sleep(super::POLL);
                continue;
            }
            match self.file.read(bytes) {
                Err(error) if matches!(error.raw_os_error(), Some(231 | 232)) => {
                    thread::sleep(super::POLL)
                }
                result => return result,
            }
        }
    }
}

pub(super) struct PipeOutput {
    pub file: File,
    pub stop: Arc<AtomicBool>,
}

impl Write for PipeOutput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        loop {
            if self.stop.load(Ordering::Acquire) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "writer stopped"));
            }
            // A nonblocking named pipe may reject a write larger than its
            // available quota even when the reader is ready. Make bounded
            // progress through large inventory frames.
            match self.file.write(&bytes[..bytes.len().min(16 * 1024)]) {
                Ok(0) if !bytes.is_empty() => (),
                Err(error) if matches!(error.raw_os_error(), Some(231 | 232)) => (),
                result => return result,
            }
            if let Err(error) = unsafe {
                PeekNamedPipe(HANDLE(self.file.as_raw_handle()), None, 0, None, None, None)
            } {
                return Err(io::Error::from_raw_os_error(error.code().0 & 0xffff));
            }
            thread::sleep(super::POLL);
        }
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
        events,
    } = state;
    let mut output = pipe.into_file();
    let Ok(input) = output.try_clone() else {
        return;
    };
    let mut input = BufReader::new(PipeInput {
        file: input,
        fence: None,
    });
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
    let challenge = json!({"type":"server-challenge", "executorInstanceId":provisioning.executor_instance_id,
        "executorStoreId":snapshot.store_id, "executorVersion":env!("CARGO_PKG_VERSION"),
        "pipeEndpoint":provisioning.endpoint, "protocolVersion":v3::VERSION, "serverNonce":nonce,
        "pid":std::process::id(), "creationTicks":snapshot.creation_ticks, "bootId":snapshot.boot_id, "highestAcceptedEpoch":snapshot.highest_epoch,
        "highestAdmittedOperationSeq":snapshot.highest_seq, "capabilities":v3::CAPABILITIES}).to_string();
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
    input.get_mut().fence = Some((active.clone(), id));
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
    thread::spawn(move || {
        let next_id = AtomicU64::new(1);
        let mut listening = first;
        while !state.stopping.load(Ordering::Acquire) {
            let authorized = match security.accept(&listening, &state.stopping) {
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
                reject(&mut connected.into_file(), "authentication");
                continue;
            }
            let id = next_id.fetch_add(1, Ordering::Relaxed);
            if id == 0 {
                return;
            }
            let connection_state = state.clone();
            thread::spawn(move || connection(connected, id, connection_state));
        }
    })
}
