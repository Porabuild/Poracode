use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use super::{AndroidTarget, android_tool_path, hub};

struct Config {
    executable: PathBuf,
    root: PathBuf,
    abi: String,
}

#[derive(Clone, PartialEq, Eq)]
struct Identity {
    transport: String,
    boot: uuid::Uuid,
}

impl From<&AndroidTarget> for Identity {
    fn from(target: &AndroidTarget) -> Self {
        Self {
            transport: target.transport_id.clone(),
            boot: target.boot_id,
        }
    }
}

enum Generation {
    Launching(Identity),
    Active(Identity, Weak<Owner>),
    Retiring,
}

#[derive(Default)]
struct State {
    closed: bool,
    generations: HashMap<String, Generation>,
}

#[derive(Default)]
struct Pool {
    state: Mutex<State>,
    changed: Condvar,
}

fn pool() -> &'static Pool {
    static POOL: OnceLock<Pool> = OnceLock::new();
    POOL.get_or_init(Pool::default)
}

fn config() -> &'static OnceLock<Config> {
    static CONFIG: OnceLock<Config> = OnceLock::new();
    &CONFIG
}

pub fn configure_hub(executable: PathBuf, root: PathBuf, abi: String) {
    if !cfg!(target_arch = "x86_64")
        || !executable.is_absolute()
        || !executable.is_file()
        || !root.is_absolute()
        || !super::artifact::qualifies(&root, &abi)
    {
        return;
    }
    let _ = config().set(Config {
        executable,
        root,
        abi,
    });
}

pub(super) fn available() -> bool {
    config().get().is_some()
        && !pool()
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .closed
}

pub(super) struct Owner {
    serial: String,
    hub: Option<hub::Hub>,
    pub(super) control: tokio::sync::Mutex<()>,
}

impl Owner {
    #[allow(clippy::expect_used)]
    pub(super) fn hub(&self) -> &hub::Hub {
        self.hub.as_ref().expect("owned hub")
    }
}

fn retire(serial: String, hub: hub::Hub) {
    // Hub shutdown can wait for capture cleanup. Never hold the pool lock.
    std::thread::spawn(move || {
        drop(hub);
        let pool = pool();
        pool.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generations
            .remove(&serial);
        pool.changed.notify_all();
    });
}

impl Drop for Owner {
    fn drop(&mut self) {
        let Some(hub) = self.hub.take() else { return };
        let pool = pool();
        pool.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generations
            .insert(self.serial.clone(), Generation::Retiring);
        pool.changed.notify_all();
        retire(self.serial.clone(), hub);
    }
}

pub(super) fn acquire(serial: &str, target: &AndroidTarget) -> Result<Arc<Owner>, String> {
    let config = config().get().ok_or("Device preview is unavailable.")?;
    let identity = Identity::from(target);
    let pool = pool();
    let deadline = Instant::now() + Duration::from_secs(65);
    let mut state = pool.state.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if state.closed {
            return Err("Device preview is shutting down.".into());
        }
        match state.generations.get(serial) {
            Some(Generation::Launching(existing) | Generation::Active(existing, _))
                if existing != &identity =>
            {
                return Err("Device preview identity changed.".into());
            }
            Some(Generation::Active(_, owner)) => {
                if let Some(owner) = owner.upgrade() {
                    let alive = owner.hub().alive();
                    drop(state);
                    return if alive {
                        Ok(owner)
                    } else {
                        Err("Device preview stopped.".into())
                    };
                }
            }
            Some(Generation::Launching(_) | Generation::Retiring) => {}
            None => {
                if state.generations.len() >= 4 {
                    return Err("Too many device previews are active.".into());
                }
                state
                    .generations
                    .insert(serial.to_owned(), Generation::Launching(identity.clone()));
                break;
            }
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("Device preview is still starting or stopping.")?;
        let (next, _) = pool
            .changed
            .wait_timeout(state, remaining)
            .unwrap_or_else(|e| e.into_inner());
        state = next;
    }
    drop(state);

    let result = android_tool_path("adb", "platform-tools")
        .ok_or_else(|| "Android tool unavailable.".to_owned())
        .and_then(|adb| {
            super::artifact::verify(&config.root, &config.abi)?;
            hub::launch(
                &config.executable,
                &config.root,
                &config.abi,
                &adb,
                &target.transport_id,
                serial,
            )
        });
    let mut state = pool.state.lock().unwrap_or_else(|e| e.into_inner());
    match result {
        Ok(hub) if state.closed => {
            state
                .generations
                .insert(serial.to_owned(), Generation::Retiring);
            drop(state);
            retire(serial.to_owned(), hub);
            Err("Device preview is shutting down.".into())
        }
        Ok(hub) => {
            let owner = Arc::new(Owner {
                serial: serial.to_owned(),
                hub: Some(hub),
                control: tokio::sync::Mutex::new(()),
            });
            state.generations.insert(
                serial.to_owned(),
                Generation::Active(identity, Arc::downgrade(&owner)),
            );
            pool.changed.notify_all();
            Ok(owner)
        }
        Err(error) => {
            state.generations.remove(serial);
            pool.changed.notify_all();
            Err(error)
        }
    }
}

pub(super) fn shutdown() {
    let pool = pool();
    let deadline = Instant::now() + Duration::from_secs(65);
    let mut state = pool.state.lock().unwrap_or_else(|e| e.into_inner());
    state.closed = true;
    pool.changed.notify_all();
    while !state.generations.is_empty() {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        let (next, _) = pool
            .changed
            .wait_timeout(state, remaining)
            .unwrap_or_else(|e| e.into_inner());
        state = next;
    }
}
