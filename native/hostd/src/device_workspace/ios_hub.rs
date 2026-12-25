//! The device hub process behind a booted simulator's live preview and hinge.
//!
//! One process serves one simulator boot. The preview and a fold each hold an
//! [`Owner`]; the last one to go stops the process, so neither can stop the
//! other's helper or start a second one that fights it for the simulator.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::watch;
use uuid::Uuid;

use super::hub_endpoint::endpoint;
use super::ios_input::screen_config;

const MAX_HUBS: usize = 4;
const MAX_REPLY: u64 = 128 * 1024;
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const START_TIMEOUT: Duration = Duration::from_secs(30);
const STOP_TIMEOUT: Duration = Duration::from_secs(15);
const CANCELLED: &str = "Device command cancelled";
const STOPPED: &str = "The live-preview helper stopped. Retry the preview.";

struct Config {
    executable: PathBuf,
    root: PathBuf,
    abi: String,
}

fn config() -> &'static OnceLock<Config> {
    static CONFIG: OnceLock<Config> = OnceLock::new();
    &CONFIG
}

pub fn configure_hub(executable: PathBuf, root: PathBuf, abi: String) {
    if !cfg!(target_arch = "aarch64")
        || !executable.is_absolute()
        || !executable.is_file()
        || !root.is_absolute()
    {
        return;
    }
    let _ = config().set(Config {
        executable,
        root,
        abi,
    });
    std::thread::spawn(intact);
}

/// Whether this host's hub may be offered. Checked once; the first caller
/// waits for it.
fn intact() -> bool {
    static INTACT: OnceLock<bool> = OnceLock::new();
    config().get().is_some_and(|config| {
        *INTACT.get_or_init(
            || match offer(super::artifact::verify(&config.root, &config.abi)) {
                Ok(()) => true,
                Err(reason) => {
                    eprintln!("{reason}");
                    false
                }
            },
        )
    })
}

/// Accepts a hub whose every file is the one its manifest names. Signing an
/// app rewrites binaries, and a hub changed that way would refuse each launch,
/// so devices fall back to snapshots; the error says so for the host log.
fn offer(verified: Result<(), String>) -> Result<(), String> {
    verified.map_err(|reason| {
        format!(
            "poracode-hostd: simulator live video and folding are off, snapshots still work: {reason}"
        )
    })
}

pub(super) fn available() -> bool {
    intact() && !pool().lock().closed
}

/// The simulator boot one hub belongs to.
type Key = (String, Uuid);

enum Generation {
    Launching,
    Active(Weak<Owner>),
    Retiring,
}

#[derive(Default)]
struct State {
    closed: bool,
    generations: HashMap<Key, Generation>,
}

#[derive(Default)]
struct Pool {
    state: Mutex<State>,
    changed: Condvar,
}

impl Pool {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
}

fn pool() -> &'static Pool {
    static POOL: OnceLock<Pool> = OnceLock::new();
    POOL.get_or_init(Pool::default)
}

pub(super) struct Owner {
    key: Key,
    hub: Option<Hub>,
    helper: tokio::sync::OnceCell<()>,
    /// Held by the one socket that may send input.
    pub(super) control: tokio::sync::Mutex<()>,
}

impl Owner {
    fn hub(&self) -> Result<&Hub, String> {
        self.hub.as_ref().ok_or_else(|| STOPPED.to_owned())
    }

    pub(super) fn origin(&self) -> &str {
        self.hub.as_ref().map_or("", |hub| &hub.origin)
    }

    pub(super) fn token(&self) -> &str {
        self.hub.as_ref().map_or("", |hub| &hub.token)
    }

    pub(super) fn alive(&self) -> bool {
        self.hub.as_ref().is_some_and(Hub::alive)
    }

    pub(super) fn stopped(&self) -> watch::Receiver<bool> {
        self.hub
            .as_ref()
            .map_or_else(|| watch::channel(true).1, |hub| hub.stopped.subscribe())
    }

    /// Starts streaming for the simulator, once per hub. Asking a running
    /// helper again restarts it, which makes its config flap for every user.
    fn start_helper(&self, cancel: &watch::Receiver<bool>) -> Result<(), String> {
        let hub = self.hub()?;
        let url = format!("{}/vendor/serve-sim/grid/api/start", hub.origin);
        let token = hub.token.clone();
        let body = json!({ "udid": self.key.0 }).to_string();
        let mut cancel = cancel.clone();
        let mut stopped = hub.stopped.subscribe();
        super::device_runtime()?.block_on(async {
            tokio::select! {
                biased;
                _ = cancel.wait_for(|value| *value) => Err(CANCELLED.to_owned()),
                _ = stopped.wait_for(|value| *value) => Err(STOPPED.to_owned()),
                started = self.helper.get_or_try_init(|| async move {
                    tokio::task::spawn_blocking(move || {
                        call(&url, &token, START_TIMEOUT, Some(&body)).map(|_| ())
                    })
                    .await
                    .unwrap_or_else(|_| Err(String::new()))
                    .map_err(|_| "The simulator preview helper could not start.".to_owned())
                }) => started.map(|_| ()),
            }
        })
    }

    /// The helper's own view of the screen, reduced to the public fields.
    pub(super) fn screen(&self, timeout: Duration) -> Result<Value, String> {
        let hub = self.hub()?;
        let url = format!(
            "{}/vendor/serve-sim/helper/{}/config",
            hub.origin, self.key.0
        );
        screen_config(&call(&url, &hub.token, timeout, None)?)
            .ok_or_else(|| "The foldable preview helper returned no config.".to_owned())
    }

    /// Sets the hinge and returns once the helper confirmed it.
    pub(super) fn set_hinge(&self, angle: u16) -> Result<(), String> {
        let hub = self.hub()?;
        let answer = crate::device_hub::set_hinge(
            &hub.origin,
            &hub.token,
            &self.key.0,
            angle,
            Duration::from_secs(15),
        )
        .map_err(|code| {
            match code {
                "timeout" => "The foldable preview helper did not answer the fold request.",
                "closed" => "The foldable preview helper closed during the fold request.",
                "send-failed" => "The fold request could not be sent.",
                _ => "The foldable preview helper is unavailable.",
            }
            .to_owned()
        })?;
        hinge_answer(&answer)
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        let Some(hub) = self.hub.take() else { return };
        let mut state = pool().lock();
        state
            .generations
            .insert(self.key.clone(), Generation::Retiring);
        drop(state);
        pool().changed.notify_all();
        retire(self.key.clone(), hub);
    }
}

/// Stopping can take seconds; the pool lock is never held meanwhile.
fn retire(key: Key, mut hub: Hub) {
    std::thread::spawn(move || {
        hub.stop();
        drop(hub);
        pool().lock().generations.remove(&key);
        pool().changed.notify_all();
    });
}

/// Whether a hub already serves this boot. Reading the pose must not launch
/// one only to stop it again.
pub(super) fn active(udid: &str, boot: Uuid) -> bool {
    matches!(
        pool().lock().generations.get(&(udid.to_owned(), boot)),
        Some(Generation::Launching | Generation::Active(_))
    )
}

/// The hub of this simulator boot with its helper started.
pub(super) fn acquire(
    udid: &str,
    boot: Uuid,
    cancel: &watch::Receiver<bool>,
) -> Result<Arc<Owner>, String> {
    let config = config()
        .get()
        .ok_or("This host has no qualified live-preview helper.")?;
    let owner = acquire_with(pool(), (udid.to_owned(), boot), || {
        super::artifact::verify(&config.root, &config.abi)?;
        Hub::launch(command(config), READY_TIMEOUT, cancel)
    })?;
    owner.start_helper(cancel)?;
    Ok(owner)
}

fn acquire_with(
    pool: &Pool,
    key: Key,
    launch: impl FnOnce() -> Result<Hub, String>,
) -> Result<Arc<Owner>, String> {
    let deadline = Instant::now() + Duration::from_secs(65);
    let mut state = pool.lock();
    loop {
        if state.closed {
            return Err("Device preview is shutting down.".into());
        }
        match state.generations.get(&key) {
            Some(Generation::Active(owner)) => {
                if let Some(owner) = owner.upgrade() {
                    drop(state);
                    return if owner.alive() {
                        Ok(owner)
                    } else {
                        Err(STOPPED.into())
                    };
                }
            }
            Some(Generation::Launching | Generation::Retiring) => {}
            None if state.generations.len() >= MAX_HUBS => {
                return Err(
                    "Too many device-preview helpers are active. Close another preview.".into(),
                );
            }
            None => {
                state.generations.insert(key.clone(), Generation::Launching);
                break;
            }
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("Device preview is still starting or stopping.")?;
        state = pool
            .changed
            .wait_timeout(state, remaining)
            .unwrap_or_else(|p| p.into_inner())
            .0;
    }
    drop(state);
    let launched = launch();
    let mut state = pool.lock();
    let result = match launched {
        Ok(hub) if state.closed => {
            state.generations.insert(key.clone(), Generation::Retiring);
            retire(key, hub);
            Err("Device preview is shutting down.".into())
        }
        Ok(hub) => {
            let owner = Arc::new(Owner {
                key: key.clone(),
                hub: Some(hub),
                helper: tokio::sync::OnceCell::new(),
                control: tokio::sync::Mutex::new(()),
            });
            state
                .generations
                .insert(key, Generation::Active(Arc::downgrade(&owner)));
            Ok(owner)
        }
        Err(error) => {
            state.generations.remove(&key);
            Err(error)
        }
    };
    drop(state);
    pool.changed.notify_all();
    result
}

pub(super) fn shutdown() {
    let pool = pool();
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut state = pool.lock();
    state.closed = true;
    pool.changed.notify_all();
    while !state.generations.is_empty() {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        state = pool
            .changed
            .wait_timeout(state, remaining)
            .unwrap_or_else(|p| p.into_inner())
            .0;
    }
}

fn command(config: &Config) -> Command {
    let mut command = Command::new(&config.executable);
    command.env_clear();
    // Neither Node injection nor provider secrets reach the hub.
    for key in [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "DEVELOPER_DIR",
        "TOOLCHAINS",
        "SDKROOT",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command
        .env("ELECTRON_RUN_AS_NODE", "1")
        .current_dir(&config.root)
        .arg("--import")
        .arg(file_url(&config.root.join("bootstrap.mjs")))
        .arg(
            config
                .root
                .join("node_modules/expo-device-hub/dist/server/cli.mjs"),
        )
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--require-token",
            "--hide-sidebar",
            "--hide-boot-device",
            "--transport",
            "h264",
            "--max-dimension",
            "1280",
            "--video-fps",
            "30",
            "--video-bitrate",
            "4000000",
            "--platform",
            "ios",
        ]);
    command
}

fn file_url(path: &Path) -> String {
    url::Url::from_file_path(path).map_or_else(|()| String::new(), String::from)
}

struct Hub {
    origin: String,
    token: String,
    child: Child,
    stopped: watch::Sender<bool>,
    /// The helper's temporary files, which belong to this process alone.
    _temp: tempfile::TempDir,
}

impl Hub {
    fn launch(
        mut command: Command,
        timeout: Duration,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Self, String> {
        use std::os::unix::process::CommandExt;
        if *cancel.borrow() {
            return Err(CANCELLED.to_owned());
        }
        let temp = tempfile::Builder::new()
            .prefix("poracode-device-hub-")
            .tempdir()
            .map_err(|_| "Cannot create device helper temporary directory.")?;
        for key in ["TMPDIR", "TMP", "TEMP"] {
            command.env(key, temp.path());
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(|_| "The live-preview helper could not start.")?;
        let stdout = child.stdout.take();
        let (stopped, _) = watch::channel(false);
        let mut hub = Self {
            origin: String::new(),
            token: String::new(),
            child,
            stopped: stopped.clone(),
            _temp: temp,
        };
        let mut stdout = stdout.ok_or("The live-preview helper could not start.")?;
        let (ready, announced) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            // Keep only the readiness line: later output can hold the token.
            let mut output = Vec::new();
            let mut ready = Some(ready);
            let mut chunk = [0u8; 1024];
            while let Ok(count) = stdout.read(&mut chunk) {
                if count == 0 {
                    break;
                }
                if ready.is_none() {
                    continue;
                }
                output.extend_from_slice(&chunk[..count]);
                if let Some(found) = endpoint(&output) {
                    output = Vec::new();
                    let _ = ready.take().map(|ready| ready.send(found));
                } else if output.len() > 16_384 {
                    drop(ready.take());
                }
            }
            drop(ready);
            stopped.send_replace(true);
        });
        let mut cancel = cancel.clone();
        let found = super::device_runtime()?.block_on(async {
            tokio::select! {
                biased;
                _ = cancel.wait_for(|value| *value) => Err(CANCELLED.to_owned()),
                found = tokio::time::timeout(timeout, announced) => found
                    .ok()
                    .and_then(Result::ok)
                    .ok_or_else(|| "The live-preview helper did not become ready.".to_owned()),
            }
        })?;
        (hub.origin, hub.token) = found;
        Ok(hub)
    }

    fn alive(&self) -> bool {
        !*self.stopped.borrow()
    }

    /// Asks the hub to close its captures, then ends whatever is left of its
    /// process group.
    fn stop(&mut self) {
        if let Some(mut stdin) = self.child.stdin.take() {
            let _ = stdin.write_all(b"{\"type\":\"device-hub-stop\",\"version\":1}\n");
            // Closing its input is the hub's second reason to stop.
            drop(stdin);
            let mut stopped = self.stopped.subscribe();
            if let Ok(runtime) = super::device_runtime() {
                let _ = runtime.block_on(async {
                    tokio::time::timeout(STOP_TIMEOUT, stopped.wait_for(|value| *value))
                        .await
                        .map(|_| ())
                });
            }
            self.stopped.send_replace(true);
            if let Ok(group) = libc::pid_t::try_from(self.child.id()) {
                // SAFETY: the child leads this group and is not reaped until
                // the wait below, so its id cannot name another process.
                unsafe { libc::killpg(group, libc::SIGKILL) };
            }
            let _ = self.child.wait();
        }
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.stop();
    }
}

/// One bounded request to the hub.
fn call(url: &str, token: &str, timeout: Duration, body: Option<&str>) -> Result<Vec<u8>, String> {
    let unavailable = || "The foldable preview helper is unavailable.".to_owned();
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(timeout))
        .build()
        .into();
    let authorization = format!("Bearer {token}");
    let response = match body {
        Some(body) => agent
            .post(url)
            .header("Authorization", &authorization)
            .header("Content-Type", "application/json")
            .send(body),
        None => agent
            .get(url)
            .header("Authorization", &authorization)
            .call(),
    }
    .map_err(|_| unavailable())?;
    if response.status().as_u16() != 200 {
        return Err(unavailable());
    }
    let mut bytes = Vec::new();
    response
        .into_body()
        .as_reader()
        .take(MAX_REPLY + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| unavailable())?;
    if bytes.len() as u64 > MAX_REPLY {
        return Err(unavailable());
    }
    Ok(bytes)
}

/// Reads the helper's `0x8f` answer to a hinge request.
fn hinge_answer(message: &[u8]) -> Result<(), String> {
    let invalid = || "The foldable preview helper returned an invalid fold answer.".to_owned();
    let answer: Value = message
        .strip_prefix(&[0x8f])
        .and_then(|body| serde_json::from_slice(body).ok())
        .ok_or_else(invalid)?;
    match (answer["ok"].as_bool(), answer["error"].as_str()) {
        (Some(true), _) => Ok(()),
        (Some(false), Some(reason)) if !reason.is_empty() => Err(format!(
            "The device refused the fold: {}",
            reason.chars().take(256).collect::<String>()
        )),
        (Some(false), _) => Err("The device refused the fold.".to_owned()),
        (None, _) => Err(invalid()),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;
