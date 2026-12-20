use super::pty::Owned;
use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::thread::{self, JoinHandle};
use windows::Win32::Foundation::{
    DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE, INVALID_HANDLE_VALUE,
};
use windows::Win32::System::IO::{
    CreateIoCompletionPort, GetQueuedCompletionStatus, PostQueuedCompletionStatus,
};
use windows::Win32::System::JobObjects::{
    IsProcessInJob, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
    JobObjectAssociateCompletionPortInformation, SetInformationJobObject,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};

const NEW_PROCESS: u32 = 6;
const MAX_JOBS: usize = 64;
const MAX_PROCESSES: usize = 256;
const MAX_CAPTURED_HANDLES: usize = 1024;
static CAPTURED_HANDLES: AtomicUsize = AtomicUsize::new(0);
static DISABLED: AtomicBool = AtomicBool::new(false);
static NEXT_TOKEN: AtomicUsize = AtomicUsize::new(1);
static MANAGER: OnceLock<Mutex<Weak<Manager>>> = OnceLock::new();

type Registry = Arc<Mutex<HashMap<usize, Weak<State>>>>;
// IOCP handles are safe to use concurrently for posting and receiving.
struct Port {
    handle: Owned,
    stopping: AtomicBool,
}
unsafe impl Sync for Port {}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

pub(super) fn duplicate(handle: HANDLE) -> Result<Owned, ()> {
    let current = unsafe { GetCurrentProcess() };
    let mut result = HANDLE::default();
    unsafe {
        DuplicateHandle(
            current,
            handle,
            current,
            &mut result,
            0,
            false,
            DUPLICATE_SAME_ACCESS,
        )
        .map_err(|_| ())?;
    }
    Ok(Owned(result))
}

struct State {
    job: Mutex<Option<Owned>>,
    processes: Mutex<HashMap<u32, Owned>>,
    #[cfg(test)]
    captured: std::sync::Condvar,
}

impl State {
    fn capture(&self, pid: u32) {
        let job = lock(&self.job);
        let Some(job) = job.as_ref() else { return };
        let mut processes = lock(&self.processes);
        if processes.len() >= MAX_PROCESSES || processes.contains_key(&pid) {
            return;
        }
        let Ok(handle) = (unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
        }) else {
            return;
        };
        let process = Owned(handle);
        let mut member = windows::core::BOOL(0);
        if unsafe { IsProcessInJob(process.0, Some(job.0), &mut member) }.is_ok()
            && member.as_bool()
        {
            if CAPTURED_HANDLES
                .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                    (n < MAX_CAPTURED_HANDLES).then_some(n + 1)
                })
                .is_err()
            {
                return;
            }
            processes.insert(pid, process);
            #[cfg(test)]
            self.captured.notify_all();
        }
    }
}

struct Manager {
    port: Arc<Port>,
    registry: Registry,
    worker: Option<JoinHandle<()>>,
}

impl Manager {
    fn get() -> Result<Arc<Self>, ()> {
        let mut current = lock(MANAGER.get_or_init(|| Mutex::new(Weak::new())));
        if DISABLED.load(Ordering::Acquire) {
            return Err(());
        }
        if let Some(manager) = current.upgrade() {
            return Ok(manager);
        }
        let port = Arc::new(Port {
            handle: Owned(unsafe {
                CreateIoCompletionPort(INVALID_HANDLE_VALUE, None, 0, 1).map_err(|_| ())?
            }),
            stopping: AtomicBool::new(false),
        });
        let registry: Registry = Arc::new(Mutex::new(HashMap::new()));
        let worker_port = port.clone();
        let worker_registry = registry.clone();
        let worker = thread::Builder::new()
            .name("execd-job-events".into())
            .stack_size(256 * 1024)
            .spawn(move || {
                loop {
                    let port = worker_port.handle.0;
                    let mut message = 0;
                    let mut token = 0;
                    let mut value = std::ptr::null_mut();
                    if unsafe {
                        GetQueuedCompletionStatus(
                            port,
                            &mut message,
                            &mut token,
                            &mut value,
                            u32::MAX,
                        )
                    }
                    .is_err()
                    {
                        DISABLED.store(true, Ordering::Release);
                        break;
                    }
                    if worker_port.stopping.load(Ordering::Acquire) || token == 0 {
                        break;
                    }
                    if message != NEW_PROCESS {
                        continue;
                    }
                    let Ok(pid) = u32::try_from(value as usize) else {
                        continue;
                    };
                    let state = lock(&worker_registry).get(&token).and_then(Weak::upgrade);
                    if let Some(state) = state {
                        state.capture(pid);
                    }
                }
            })
            .map_err(|_| ())?;
        let manager = Arc::new(Self {
            port,
            registry,
            worker: Some(worker),
        });
        *current = Arc::downgrade(&manager);
        Ok(manager)
    }
}

impl Drop for Manager {
    fn drop(&mut self) {
        self.port.stopping.store(true, Ordering::Release);
        if unsafe { PostQueuedCompletionStatus(self.port.handle.0, 0, 0, None) }.is_err() {
            // The worker retains the port, so its pending wait cannot use a
            // recycled handle. Disable new captures and abandon at most this
            // idle worker until process exit. Its registry contains only weak refs.
            DISABLED.store(true, Ordering::Release);
            self.worker.take();
            return;
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub(super) struct Capture {
    manager: Arc<Manager>,
    state: Arc<State>,
    token: usize,
}

impl Capture {
    pub(super) fn attach(job: HANDLE) -> Result<Self, ()> {
        let manager = Manager::get()?;
        let token = NEXT_TOKEN
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| n.checked_add(1))
            .map_err(|_| ())?;
        let state = Arc::new(State {
            job: Mutex::new(Some(duplicate(job)?)),
            processes: Mutex::new(HashMap::new()),
            #[cfg(test)]
            captured: std::sync::Condvar::new(),
        });
        {
            let mut registry = lock(&manager.registry);
            if registry.len() >= MAX_JOBS {
                return Err(());
            }
            registry.insert(token, Arc::downgrade(&state));
        }
        let result = {
            let port = manager.port.handle.0;
            let association = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
                CompletionKey: token as *mut c_void,
                CompletionPort: port,
            };
            unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectAssociateCompletionPortInformation,
                    (&association as *const JOBOBJECT_ASSOCIATE_COMPLETION_PORT).cast(),
                    size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
                )
            }
            .map_err(|_| ())
        };
        if result.is_err() {
            lock(&manager.registry).remove(&token);
            return Err(());
        }
        Ok(Self {
            manager,
            state,
            token,
        })
    }

    #[cfg(test)]
    pub(super) fn wait_for_process(&self, pid: u32) -> bool {
        let processes = lock(&self.state.processes);
        let (processes, _) = self
            .state
            .captured
            .wait_timeout_while(processes, std::time::Duration::from_secs(5), |processes| {
                !processes.contains_key(&pid)
            })
            .unwrap_or_else(|error| error.into_inner());
        processes.contains_key(&pid)
    }

    pub(super) fn processes(&self) -> Result<HashMap<u32, Owned>, ()> {
        lock(&self.state.processes)
            .iter()
            .map(|(&pid, handle)| Ok((pid, duplicate(handle.0)?)))
            .collect()
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        lock(&self.manager.registry).remove(&self.token);
        lock(&self.state.job).take();
        let mut processes = lock(&self.state.processes);
        let count = processes.len();
        processes.clear();
        CAPTURED_HANDLES.fetch_sub(count, Ordering::AcqRel);
    }
}
