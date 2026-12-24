use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, TryLockError};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt};
use tokio::sync::Notify;
use tokio::sync::watch;

use super::{DEVICE_OUTPUT_LIMIT_ERROR, run_device_command_cancellable};

#[cfg(any(target_os = "macos", test))]
pub(super) const DUO_DEVICE_TYPE: &str = "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo";

pub(super) const NO_DUO_RUNTIME: &str = "No iPhone Duo runtime is installed. Install the iPhone Duo iOS runtime in Xcode Settings > Components, then try again.";

#[cfg(any(target_os = "macos", test))]
fn duo_runtime_id(runtimes: &Value) -> Result<Option<&str>, String> {
    let runtimes = runtimes
        .get("runtimes")
        .and_then(Value::as_array)
        .ok_or("Invalid simulator runtimes")?;
    Ok(runtimes.iter().find_map(|runtime| {
        let id = runtime.get("identifier")?.as_str()?;
        let version = id.strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")?;
        // The Duo's runtime also names its hardware: `27-2-iPhone19-4`.
        if version.is_empty()
            || !version
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            || runtime.get("isAvailable").and_then(Value::as_bool) != Some(true)
        {
            return None;
        }
        runtime
            .get("supportedDeviceTypes")?
            .as_array()?
            .iter()
            .any(|device| device.get("identifier").and_then(Value::as_str) == Some(DUO_DEVICE_TYPE))
            .then_some(id)
    }))
}

#[cfg(any(target_os = "macos", test))]
fn duo_exists(inventory: &Value) -> Result<bool, String> {
    let devices = inventory
        .get("devices")
        .and_then(Value::as_object)
        .ok_or("Invalid simulator inventory")?;
    Ok(devices
        .iter()
        .filter(|(runtime, _)| runtime.contains(".iOS-"))
        .filter_map(|(_, devices)| devices.as_array())
        .flatten()
        .any(|device| {
            device.get("isAvailable").and_then(Value::as_bool) != Some(false)
                && device.get("deviceTypeIdentifier").and_then(Value::as_str)
                    == Some(DUO_DEVICE_TYPE)
        }))
}

#[cfg(any(target_os = "macos", test))]
fn create_duo_with(
    mut run: impl FnMut(&[&str], Duration) -> Result<Vec<u8>, String>,
    authorize: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let inventory = run(
        &["simctl", "list", "devices", "available", "-j"],
        Duration::from_secs(15),
    )?;
    let inventory: Value =
        serde_json::from_slice(&inventory).map_err(|_| "Invalid simulator inventory")?;
    if duo_exists(&inventory)? {
        return Ok(());
    }
    let runtimes = run(
        &["simctl", "list", "runtimes", "--json"],
        Duration::from_secs(15),
    )?;
    let runtimes: Value =
        serde_json::from_slice(&runtimes).map_err(|_| "Invalid simulator runtimes")?;
    let runtime = duo_runtime_id(&runtimes)?.ok_or(NO_DUO_RUNTIME)?;
    authorize()?;
    run(
        &["simctl", "create", "iPhone Duo", DUO_DEVICE_TYPE, runtime],
        Duration::from_secs(60),
    )?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn run_simctl(
    args: &[&str],
    timeout: Duration,
    cancel: Option<&watch::Receiver<bool>>,
) -> Result<Vec<u8>, String> {
    let mut command = std::process::Command::new("/usr/bin/xcrun");
    command.args(args);
    super::run_device_command_with_timeout(command, 4 * 1024 * 1024, cancel, timeout)
}

#[cfg(any(target_os = "macos", test))]
fn cached_duo_runtime(
    cache: &mut Option<(Instant, bool)>,
    now: Instant,
    probe: impl FnOnce() -> Result<bool, String>,
) -> Result<bool, String> {
    if let Some((checked, available)) = *cache
        && now.saturating_duration_since(checked) < Duration::from_secs(30)
    {
        return Ok(available);
    }
    let available = probe()?;
    *cache = Some((now, available));
    Ok(available)
}

#[cfg(target_os = "macos")]
fn duo_runtime_cache() -> &'static Mutex<Option<(Instant, bool)>> {
    static CACHE: std::sync::OnceLock<Mutex<Option<(Instant, bool)>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Mutex::default)
}

#[cfg(target_os = "macos")]
pub(super) fn duo_runtime_available(
    cancel: Option<&watch::Receiver<bool>>,
) -> Result<bool, String> {
    if cancel.is_some_and(|signal| *signal.borrow()) {
        return Err("Device command cancelled".to_owned());
    }
    let mut cache = duo_runtime_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    cached_duo_runtime(&mut cache, Instant::now(), || {
        let output = run_simctl(
            &["simctl", "list", "runtimes", "--json"],
            Duration::from_secs(15),
            cancel,
        )?;
        let runtimes: Value =
            serde_json::from_slice(&output).map_err(|_| "Invalid simulator runtimes")?;
        Ok(duo_runtime_id(&runtimes)?.is_some())
    })
}

pub(super) fn create_duo(
    cancel: &watch::Receiver<bool>,
    authorize: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        *duo_runtime_cache()
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        create_duo_with(
            |args, timeout| run_simctl(args, timeout, Some(cancel)),
            authorize,
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (cancel, authorize);
        Err("iPhone Duo creation requires macOS".to_owned())
    }
}

#[cfg(test)]
mod duo_tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn duo_runtime_cache_refreshes_after_expiry_without_caching_errors() {
        let now = Instant::now();
        let mut cache = None;
        assert_eq!(cached_duo_runtime(&mut cache, now, || Ok(false)), Ok(false));
        assert_eq!(
            cached_duo_runtime(&mut cache, now + Duration::from_secs(29), || Ok(true)),
            Ok(false)
        );
        assert_eq!(
            cached_duo_runtime(&mut cache, now + Duration::from_secs(30), || Err(
                "failed".into()
            )),
            Err("failed".into())
        );
        assert_eq!(
            cached_duo_runtime(&mut cache, now + Duration::from_secs(30), || Ok(true)),
            Ok(true)
        );
    }

    #[test]
    fn duo_runtime_requires_available_ios_and_supported_device_type() {
        let runtimes = json!({"runtimes": [
            {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27-1","isAvailable":false,"supportedDeviceTypes":[{"identifier":DUO_DEVICE_TYPE}]},
            {"identifier":"com.apple.CoreSimulator.SimRuntime.tvOS-27-1","isAvailable":true,"supportedDeviceTypes":[{"identifier":DUO_DEVICE_TYPE}]},
            {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27-0","isAvailable":true,"supportedDeviceTypes":[{"identifier":"other"}]},
            {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27-1","isAvailable":true,"supportedDeviceTypes":[{"identifier":DUO_DEVICE_TYPE}]}
        ]});
        assert_eq!(
            duo_runtime_id(&runtimes),
            Ok(Some("com.apple.CoreSimulator.SimRuntime.iOS-27-1"))
        );
        assert_eq!(
            duo_runtime_id(&json!({"runtimes":[
                {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4","isAvailable":true,"supportedDeviceTypes":[{"identifier":DUO_DEVICE_TYPE}]}
            ]})),
            Ok(Some(
                "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4"
            ))
        );
        assert!(duo_runtime_id(&json!({"runtimes":null})).is_err());
        assert_eq!(
            duo_runtime_id(&json!({"runtimes":[
                {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27;bad","isAvailable":true,"supportedDeviceTypes":[{"identifier":DUO_DEVICE_TYPE}]}
            ]})),
            Ok(None)
        );
    }

    #[test]
    fn duo_create_rechecks_authorization_and_uses_verified_runtime() -> Result<(), String> {
        let mut calls = Vec::new();
        let authorized = std::cell::Cell::new(false);
        create_duo_with(
            |args, timeout| {
                calls.push((
                    args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>(),
                    timeout,
                ));
                let output = match args {
                    ["simctl", "list", "devices", "available", "-j"] => json!({"devices":{}}),
                    ["simctl", "list", "runtimes", "--json"] => json!({"runtimes":[{
                        "identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27-1",
                        "isAvailable":true,"supportedDeviceTypes":[{"identifier":DUO_DEVICE_TYPE}]
                    }]}),
                    ["simctl", "create", "iPhone Duo", DUO_DEVICE_TYPE, _] => {
                        assert!(authorized.get());
                        json!({})
                    }
                    _ => return Err("Unexpected command".into()),
                };
                Ok(output.to_string().into_bytes())
            },
            || {
                authorized.set(true);
                Ok(())
            },
        )?;
        assert_eq!(calls.len(), 3);
        assert_eq!(
            calls[2].0,
            [
                "simctl",
                "create",
                "iPhone Duo",
                DUO_DEVICE_TYPE,
                "com.apple.CoreSimulator.SimRuntime.iOS-27-1"
            ]
        );
        assert_eq!(calls[2].1, Duration::from_secs(60));
        Ok(())
    }

    #[test]
    fn existing_duo_and_denied_authorization_never_create() -> Result<(), String> {
        let inventory = json!({"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-27-1":[
            {"deviceTypeIdentifier":DUO_DEVICE_TYPE,"isAvailable":true}
        ]}});
        let mut calls = 0;
        create_duo_with(
            |_, _| {
                calls += 1;
                Ok(inventory.to_string().into_bytes())
            },
            || Err("Denied".into()),
        )?;
        assert_eq!(calls, 1);
        let mut calls = 0;
        let result = create_duo_with(
            |args, _| {
                calls += 1;
                match args {
                    ["simctl", "list", "devices", "available", "-j"] => {
                        Ok(br#"{"devices":{}}"#.to_vec())
                    }
                    ["simctl", "list", "runtimes", "--json"] => Ok(json!({"runtimes":[{
                        "identifier":"com.apple.CoreSimulator.SimRuntime.iOS-27-1",
                        "isAvailable":true,"supportedDeviceTypes":[{"identifier":DUO_DEVICE_TYPE}]
                    }]})
                    .to_string()
                    .into_bytes()),
                    _ => Err("Unexpected command".into()),
                }
            },
            || Err("Denied".into()),
        );
        assert_eq!(result, Err("Denied".into()));
        assert_eq!(calls, 2);
        Ok(())
    }
}

pub(super) struct IosDevice {
    udid: String,
    idb: PathBuf,
    companion: PathBuf,
    foldable: bool,
    session: Arc<Session>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct IosDisplay {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    /// The panel that is lit while the device is folded shut.
    pub outer: bool,
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn parse_active_display(value: &Value) -> Result<IosDisplay, String> {
    let invalid = || "Invalid iOS simulator displays".to_owned();
    let displays = value
        .pointer("/result/displays")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    if displays.len() < 2 {
        return Err(invalid());
    }
    let outer = displays
        .iter()
        .position(|display| display["primary"] == true)
        .unwrap_or(0);
    let mut ids = std::collections::HashSet::new();
    let mut active = None;
    for (index, display) in displays.iter().enumerate() {
        let id = display
            .get("displayId")
            .and_then(Value::as_u64)
            .and_then(|id| u32::try_from(id).ok())
            .ok_or_else(invalid)?;
        if !ids.insert(id) {
            return Err(invalid());
        }
        let is_active = display
            .get("active")
            .and_then(Value::as_bool)
            .ok_or_else(invalid)?;
        let size = display
            .get("nativeSize")
            .and_then(Value::as_array)
            .ok_or_else(invalid)?;
        if size.len() != 2 {
            return Err(invalid());
        }
        let scale = display
            .get("pointScale")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n > 0.0)
            .ok_or_else(invalid)?;
        let dimension = |value: &Value| {
            let points = value.as_f64().ok_or_else(invalid)? / scale;
            if !points.is_finite()
                || !(1.0..=8192.0).contains(&points)
                || (points - points.round()).abs() > 0.000001
            {
                return Err(invalid());
            }
            Ok(points.round() as u32)
        };
        let (mut width, mut height) = (dimension(&size[0])?, dimension(&size[1])?);
        if matches!(
            display.get("currentOrientation").and_then(Value::as_str),
            Some("rot90" | "rot270")
        ) {
            std::mem::swap(&mut width, &mut height);
        }
        if is_active {
            if active.is_some() {
                return Err(invalid());
            }
            active = Some(IosDisplay {
                id,
                width,
                height,
                outer: index == outer,
            });
        }
    }
    active.ok_or_else(invalid)
}

pub(super) fn active_display(
    device_id: &str,
    cancel: Option<&watch::Receiver<bool>>,
) -> Result<IosDisplay, String> {
    let udid = device_id
        .strip_prefix("ios:")
        .filter(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok())
        .ok_or("Invalid iOS simulator")?;
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("/usr/bin/xcrun");
        command.args([
            "devicectl",
            "device",
            "info",
            "displays",
            "--device",
            udid,
            "--json-output",
            "-",
        ]);
        let output = super::run_device_command_with_timeout(
            command,
            128 * 1024,
            cancel,
            Duration::from_secs(15),
        )?;
        let value: Value =
            serde_json::from_slice(&output).map_err(|_| "Invalid iOS simulator displays")?;
        parse_active_display(&value)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (udid, cancel);
        Err("iOS displays require macOS".to_owned())
    }
}

/// idb reports the upright size however the simulator is turned.
fn same_screen(upright: (u32, u32), seen: (u32, u32)) -> bool {
    upright == seen || (upright.1, upright.0) == seen
}

const COMPANION_IDLE: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Session {
    state: Mutex<SessionState>,
    changed: Notify,
}

struct SessionState {
    helper: Option<Companion>,
    timer: Option<tokio::task::JoinHandle<()>>,
    deadline: Instant,
    closed: bool,
}

impl Default for SessionState {
    fn default() -> Self {
        Self {
            helper: None,
            timer: None,
            deadline: Instant::now(),
            closed: false,
        }
    }
}

enum Expiry {
    Stop,
    Busy,
    Wait(Instant),
    Close(Box<Companion>),
}

impl Session {
    fn expiry(&self) -> Expiry {
        match self.state.try_lock() {
            Ok(mut state) => {
                if state.helper.is_none() {
                    return Expiry::Stop;
                }
                if Instant::now() >= state.deadline {
                    drop(state.timer.take());
                    return state
                        .helper
                        .take()
                        .map(Box::new)
                        .map_or(Expiry::Stop, Expiry::Close);
                }
                Expiry::Wait(state.deadline)
            }
            Err(TryLockError::WouldBlock) => Expiry::Busy,
            Err(TryLockError::Poisoned(_)) => Expiry::Stop,
        }
    }
}

async fn expire_companion(session: std::sync::Weak<Session>) {
    loop {
        let Some(current) = session.upgrade() else {
            return;
        };
        match current.expiry() {
            Expiry::Stop => return,
            Expiry::Close(helper) => {
                helper.shutdown().await;
                return;
            }
            Expiry::Busy => {
                current.changed.notified().await;
            }
            Expiry::Wait(deadline) => {
                tokio::select! {
                    _ = tokio::time::sleep_until(deadline.into()) => {},
                    _ = current.changed.notified() => {},
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn find_tool(name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let candidates = [Path::new("/opt/homebrew/bin"), Path::new("/usr/local/bin")];
    candidates
        .into_iter()
        .map(|dir| dir.join(name))
        .chain(
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(name)),
        )
        .find(|path| {
            std::fs::metadata(path)
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}

impl IosDevice {
    #[cfg(target_os = "macos")]
    pub(super) fn available() -> bool {
        find_tool("idb").is_some() && find_tool("idb_companion").is_some()
    }

    pub(super) fn bind(device_id: &str, foldable: bool) -> Result<Self, String> {
        let udid = device_id
            .strip_prefix("ios:")
            .filter(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok())
            .ok_or("Invalid iOS simulator")?;
        #[cfg(target_os = "macos")]
        {
            Ok(Self {
                udid: udid.to_owned(),
                idb: find_tool("idb").ok_or("iOS input requires idb")?,
                companion: find_tool("idb_companion").ok_or("iOS input requires idb_companion")?,
                foldable,
                session: Arc::default(),
            })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (udid, foldable);
            Err("iOS input requires macOS".to_owned())
        }
    }

    pub(super) fn geometry(
        &self,
        cancel: Option<&watch::Receiver<bool>>,
    ) -> Result<(u32, u32), String> {
        if self.foldable {
            let display = active_display(&format!("ios:{}", self.udid), cancel)?;
            return Ok((display.width, display.height));
        }
        self.with_companion(cancel, |helper| self.screen_geometry(helper, cancel))
    }

    pub(super) fn inspect(
        &self,
        cancel: Option<&watch::Receiver<bool>>,
    ) -> Result<String, &'static str> {
        let output = self.with_companion(cancel, |helper| {
            helper.run(
                &self.idb,
                &["ui", "describe-all", "--json"],
                128_000,
                cancel,
            )
        });
        let output = output.map_err(|error| {
            if error == DEVICE_OUTPUT_LIMIT_ERROR {
                "inspection_too_large"
            } else {
                "inspection_unavailable"
            }
        })?;
        let mut value: Value =
            serde_json::from_slice(&output).map_err(|_| "inspection_unavailable")?;
        if !value.is_array() && !value.is_object() {
            return Err("inspection_unavailable");
        }
        redact_secure_values(&mut value);
        let text = serde_json::to_string(&value).map_err(|_| "inspection_unavailable")?;
        if text.len() > 128_000 {
            return Err("inspection_too_large");
        }
        Ok(text)
    }

    pub(super) fn input(
        &self,
        action: &Value,
        geometry: Option<(u32, u32)>,
        display: Option<IosDisplay>,
        cancel: Option<&watch::Receiver<bool>>,
        authorize: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let args = input_args(action, geometry)?;
        self.with_companion(cancel, |helper| {
            if let Some(expected) = geometry {
                if self.foldable {
                    let Some(display) = display else {
                        return Err("stale_frame".to_owned());
                    };
                    let current = active_display(&format!("ios:{}", self.udid), cancel)?;
                    if current != display || (current.width, current.height) != expected {
                        return Err("stale_frame".to_owned());
                    }
                } else if display.is_some()
                    || !same_screen(self.screen_geometry(helper, cancel)?, expected)
                {
                    return Err("stale_frame".to_owned());
                }
            }
            if cancel.is_some_and(|signal| *signal.borrow()) {
                return Err("Device command cancelled".to_owned());
            }
            authorize()?;
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let mut command = vec!["ui"];
            command.extend(args);
            helper
                .run(&self.idb, &command, 64 * 1024, cancel)
                .map(|_| ())
        })
    }

    fn screen_geometry(
        &self,
        helper: &Companion,
        cancel: Option<&watch::Receiver<bool>>,
    ) -> Result<(u32, u32), String> {
        let output = helper.run(&self.idb, &["describe", "--json"], 64 * 1024, cancel)?;
        let value: Value =
            serde_json::from_slice(&output).map_err(|_| "Invalid iOS screen dimensions")?;
        let dimension = |key| {
            value
                .get("screen_dimensions")
                .and_then(|v| v.get(key))
                .and_then(Value::as_f64)
                .filter(|n| (1.0..=8192.0).contains(n) && n.fract() == 0.0)
                .map(|n| n as u32)
                .ok_or_else(|| "Invalid iOS screen dimensions".to_owned())
        };
        Ok((dimension("width_points")?, dimension("height_points")?))
    }

    fn with_companion<T>(
        &self,
        cancel: Option<&watch::Receiver<bool>>,
        operation: impl FnOnce(&Companion) -> Result<T, String>,
    ) -> Result<T, String> {
        if cancel.is_some_and(|signal| *signal.borrow()) {
            return Err("Device command cancelled".to_owned());
        }
        let mut state = self.session.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.closed {
            return Err("Simulator helper closed".to_owned());
        }
        if state.helper.as_mut().is_some_and(|helper| !helper.alive()) {
            drop(state.helper.take());
            if let Some(timer) = state.timer.take() {
                timer.abort();
            }
        }
        if state.helper.is_none() {
            state.helper = Some(Companion::start(&self.companion, &self.udid, cancel)?);
        }
        let result = operation(
            state
                .helper
                .as_ref()
                .ok_or("Simulator helper unavailable")?,
        );
        state.deadline = Instant::now() + COMPANION_IDLE;
        if state.timer.is_none() {
            let session = Arc::downgrade(&self.session);
            state.timer = Some(super::device_runtime()?.spawn(expire_companion(session)));
        }
        drop(state);
        self.session.changed.notify_one();
        result
    }

    pub(super) fn shutdown(&self) {
        let mut state = self.session.state.lock().unwrap_or_else(|p| p.into_inner());
        state.closed = true;
        if let Some(timer) = state.timer.take() {
            timer.abort();
        }
        let helper = state.helper.take();
        drop(state);
        drop(helper);
    }
}

impl Drop for IosDevice {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct Companion {
    child: Option<tokio::process::Child>,
    socket: PathBuf,
    _directory: tempfile::TempDir,
    drain: Option<tokio::task::JoinHandle<()>>,
    runtime: &'static tokio::runtime::Runtime,
}

impl Companion {
    fn start(
        executable: &Path,
        udid: &str,
        cancel: Option<&watch::Receiver<bool>>,
    ) -> Result<Self, String> {
        let runtime = super::device_runtime()?;
        // A short private path also stays within the Unix socket path limit.
        let directory = tempfile::Builder::new()
            .prefix("pora-idb-")
            .tempdir_in("/tmp")
            .map_err(|_| "Cannot create simulator helper directory")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "Cannot secure simulator helper directory")?;
        }
        let socket = directory.path().join("device.sock");
        let mut cancel = cancel.cloned();
        let (child, drain) = runtime.block_on(async {
            if cancel.as_ref().is_some_and(|signal| *signal.borrow()) {
                return Err("Device command cancelled".to_owned());
            }
            let mut child = tokio::process::Command::new(executable)
                .args(["--udid", udid, "--grpc-domain-sock"])
                .arg(&socket)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| "Simulator helper unavailable".to_owned())?;
            let stdout = child.stdout.take().ok_or("Simulator helper output unavailable")?;
            let mut reader = tokio::io::BufReader::new(stdout);
            let mut line = Vec::new();
            let mut limited = (&mut reader).take(64_001);
            let result = tokio::select! {
                biased;
                _ = async {
                    if let Some(signal) = &mut cancel {
                        let _ = signal.wait_for(|value| *value).await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => Err("Device command cancelled".to_owned()),
                result = tokio::time::timeout(
                    Duration::from_secs(15),
                    limited.read_until(b'\n', &mut line),
                ) => {
                    result
                        .map_err(|_| "Simulator helper startup timed out".to_owned())
                        .and_then(|read| read.map_err(|_| "Simulator helper startup failed".to_owned()))
                        .and_then(|_| {
                            let handshake: Value = serde_json::from_slice(&line)
                                .map_err(|_| "Invalid simulator helper handshake".to_owned())?;
                            if line.len() > 64_000 || handshake.get("grpc_path").and_then(Value::as_str) != socket.to_str() {
                                return Err("Invalid simulator helper handshake".to_owned());
                            }
                            Ok(())
                        })
                }
            };
            if let Err(error) = result {
                let _ = child.kill().await;
                return Err(error);
            }
            let drain = tokio::spawn(async move {
                let _ = tokio::io::copy(&mut reader, &mut tokio::io::sink()).await;
            });
            Ok((child, drain))
        })?;
        Ok(Self {
            child: Some(child),
            socket,
            _directory: directory,
            drain: Some(drain),
            runtime,
        })
    }

    fn run(
        &self,
        idb: &Path,
        args: &[&str],
        limit: u64,
        cancel: Option<&watch::Receiver<bool>>,
    ) -> Result<Vec<u8>, String> {
        let mut command = std::process::Command::new(idb);
        command.arg("--companion").arg(&self.socket).args(args);
        run_device_command_cancellable(command, limit, cancel)
    }

    fn alive(&mut self) -> bool {
        self.child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }

    async fn shutdown(mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
        }
        if let Some(drain) = self.drain.take() {
            drain.abort();
            let _ = drain.await;
        }
    }
}

impl Drop for Companion {
    fn drop(&mut self) {
        let child = self.child.take();
        let drain = self.drain.take();
        if child.is_none() && drain.is_none() {
            return;
        }
        let cleanup = async move {
            if let Some(mut child) = child {
                let _ = child.kill().await;
            }
            if let Some(drain) = drain {
                drain.abort();
                let _ = drain.await;
            }
        };
        if tokio::runtime::Handle::try_current().is_ok() {
            drop(self.runtime.spawn(cleanup));
        } else {
            self.runtime.block_on(cleanup);
        }
    }
}

fn input_args(action: &Value, geometry: Option<(u32, u32)>) -> Result<Vec<String>, String> {
    let point = |x: &str, y: &str| -> Result<(String, String), String> {
        let (width, height) = geometry
            .filter(|(w, h)| *w > 0 && *h > 0)
            .ok_or("stale_frame")?;
        let coordinate = |key: &str, size: u32| -> Result<String, String> {
            let value = action
                .get(key)
                .and_then(Value::as_f64)
                .filter(|n| n.is_finite() && (0.0..=1.0).contains(n))
                .ok_or("Invalid device coordinate")?;
            Ok((value * f64::from(size - 1)).round().to_string())
        };
        Ok((coordinate(x, width)?, coordinate(y, height)?))
    };
    match action.get("kind").and_then(Value::as_str) {
        Some("tap") => {
            let (x, y) = point("x", "y")?;
            Ok(vec!["tap".into(), x, y])
        }
        Some("swipe") => {
            let (x, y) = point("x", "y")?;
            let (end_x, end_y) = point("endX", "endY")?;
            let duration = action
                .get("durationMs")
                .and_then(Value::as_u64)
                .filter(|n| (100..=2000).contains(n))
                .ok_or("Invalid swipe duration")?;
            Ok(vec![
                "swipe".into(),
                x,
                y,
                end_x,
                end_y,
                "--duration".into(),
                format!("{:.3}", duration as f64 / 1000.0),
            ])
        }
        Some("key") => match action.get("key").and_then(Value::as_str) {
            Some("home") => Ok(vec!["button".into(), "HOME".into()]),
            Some("enter") => Ok(vec!["key".into(), "40".into()]),
            Some("backspace") => Ok(vec!["key".into(), "42".into()]),
            Some("back") => Err("iOS has no Back hardware key".into()),
            _ => Err("Invalid device key".into()),
        },
        Some("text") => {
            let text = action
                .get("text")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 2000 && !s.contains('\0'))
                .ok_or("Invalid device text")?;
            Ok(vec!["text".into(), "--".into(), text.into()])
        }
        _ => Err("Device action is unavailable".into()),
    }
}

fn redact_secure_values(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(redact_secure_values),
        Value::Object(object) => {
            let secure = object.iter().any(|(key, value)| {
                let key = key.to_ascii_lowercase();
                (matches!(key.as_str(), "securetextentry" | "password" | "issecure")
                    && value.as_bool() == Some(true))
                    || (matches!(key.as_str(), "type" | "role" | "subrole")
                        && value.as_str().is_some_and(|s| {
                            let s = s.to_ascii_lowercase();
                            s.contains("securetext") || s.contains("password")
                        }))
            });
            if secure {
                for (key, value) in object.iter_mut() {
                    if matches!(
                        key.to_ascii_lowercase().as_str(),
                        "value" | "text" | "axvalue" | "label" | "title" | "placeholdervalue"
                    ) {
                        *value = Value::String(String::new());
                    }
                }
            }
            object.values_mut().for_each(redact_secure_values);
        }
        _ => {}
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::cell::Cell;

    use serde_json::json;

    use super::*;
    use crate::test_script::write_executable as executable;

    fn fixture() -> (tempfile::TempDir, IosDevice) {
        let directory = tempfile::tempdir().unwrap();
        let companion = directory.path().join("companion");
        let idb = directory.path().join("idb");
        let log = directory.path().join("calls");
        let starts = directory.path().join("starts");
        executable(
            &companion,
            &format!(
                "#!/bin/sh\nprintf '%s\\n' \"$$\" >> '{}'\nprintf '{{\"grpc_path\":\"%s\"}}\\n' \"$4\"\nexec sleep 60\n",
                starts.display()
            ),
        );
        executable(
            &idb,
            &format!(
                concat!(
                    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\ncase \"$3:$4\" in\n",
                    "describe:--json) printf '%s' '{{\"screen_dimensions\":{{\"width_points\":100,\"height_points\":200}}}}' ;;\n",
                    "ui:describe-all) printf '%s' '[{{\"type\":\"AXSecureTextField\",\"value\":\"secret\"}}]' ;;\n",
                    "ui:*) exit 0 ;;\n*) exit 1 ;;\nesac\n"
                ),
                log.display()
            ),
        );
        (
            directory,
            IosDevice {
                udid: "00000000-0000-0000-0000-000000000001".into(),
                idb,
                companion,
                foldable: false,
                session: Arc::default(),
            },
        )
    }

    #[test]
    fn active_display_requires_unambiguous_valid_geometry() {
        let displays = json!({"result":{"displays":[
            {"displayId":1,"active":false,"nativeSize":[900,1800],"pointScale":3},
            {"displayId":2,"active":true,"nativeSize":[2400,1800],"pointScale":2,"currentOrientation":"rot90"}
        ]}});
        assert_eq!(
            parse_active_display(&displays).unwrap(),
            IosDisplay {
                id: 2,
                width: 900,
                height: 1200,
                outer: false,
            }
        );
        let mut primary = displays.clone();
        primary["result"]["displays"][1]["primary"] = json!(true);
        assert!(parse_active_display(&primary).unwrap().outer);
        for (index, key, value) in [
            (0, "active", json!(true)),
            (1, "active", json!(false)),
            (1, "displayId", json!(1)),
            (1, "pointScale", json!(0)),
            (1, "nativeSize", json!([2401, 1800])),
        ] {
            let mut invalid = displays.clone();
            invalid["result"]["displays"][index][key] = value;
            assert!(parse_active_display(&invalid).is_err());
        }
    }

    #[test]
    fn ios_input_uses_point_geometry_and_rechecks_before_authorization() {
        let (directory, device) = fixture();
        assert_eq!(device.geometry(None).unwrap(), (100, 200));
        let authorized = Cell::new(false);
        let tap = json!({"kind":"tap", "x":1.0, "y":0.5});
        assert_eq!(
            device.input(&tap, Some((100, 201)), None, None, || {
                authorized.set(true);
                Ok(())
            }),
            Err("stale_frame".into())
        );
        assert!(!authorized.get());
        device
            .input(&tap, Some((100, 200)), None, None, || {
                authorized.set(true);
                Ok(())
            })
            .unwrap();
        assert!(authorized.get());
        let calls = std::fs::read_to_string(directory.path().join("calls")).unwrap();
        assert!(calls.lines().any(|line| line.ends_with("ui tap 99 100")));
        device
            .input(&tap, Some((200, 100)), None, None, || Ok(()))
            .unwrap();
        let calls = std::fs::read_to_string(directory.path().join("calls")).unwrap();
        assert!(calls.lines().any(|line| line.ends_with("ui tap 199 50")));
        assert_eq!(
            input_args(
                &json!({"kind":"swipe","x":0,"y":0,"endX":1,"endY":1,"durationMs":500}),
                Some((100, 200))
            )
            .unwrap(),
            ["swipe", "0", "0", "99", "199", "--duration", "0.500"]
        );
        assert!(input_args(&json!({"kind":"key","key":"back"}), None).is_err());
        assert_eq!(
            input_args(&json!({"kind":"text","text":"--hello 'world'"}), None).unwrap(),
            ["text", "--", "--hello 'world'"]
        );
    }

    #[test]
    fn ios_inspection_redacts_secure_values_and_cancellation_prevents_spawn() {
        let (directory, device) = fixture();
        let inspection: Value = serde_json::from_str(&device.inspect(None).unwrap()).unwrap();
        assert_eq!(inspection[0]["value"], "");
        let before = std::fs::read(directory.path().join("calls")).unwrap();
        let (_, cancel) = watch::channel(true);
        assert_eq!(device.inspect(Some(&cancel)), Err("inspection_unavailable"));
        assert_eq!(
            std::fs::read(directory.path().join("calls")).unwrap(),
            before
        );
    }

    #[test]
    fn invalid_companion_handshake_is_rejected() {
        let (_directory, device) = fixture();
        executable(
            &device.companion,
            "#!/bin/sh\nprintf '{}\\n'\nexec sleep 60\n",
        );
        assert_eq!(
            device.geometry(None),
            Err("Invalid simulator helper handshake".into())
        );
        assert!(IosDevice::bind("ios:--all", false).is_err());
    }

    #[test]
    fn companion_is_reused_expires_and_cannot_reopen_after_shutdown() {
        let (directory, device) = fixture();
        let starts = directory.path().join("starts");
        assert_eq!(device.geometry(None).unwrap(), (100, 200));
        device.inspect(None).unwrap();
        assert_eq!(std::fs::read_to_string(&starts).unwrap().lines().count(), 1);

        let timer = {
            let mut state = device.session.state.lock().unwrap();
            state.deadline = Instant::now();
            state.timer.take().unwrap()
        };
        device.session.changed.notify_one();
        super::super::device_runtime().unwrap().block_on(async {
            tokio::time::timeout(Duration::from_secs(3), timer)
                .await
                .unwrap()
                .unwrap();
        });
        assert!(device.session.state.lock().unwrap().helper.is_none());
        device.geometry(None).unwrap();
        assert_eq!(std::fs::read_to_string(&starts).unwrap().lines().count(), 2);
        device.shutdown();
        device.shutdown();
        assert_eq!(device.geometry(None), Err("Simulator helper closed".into()));
    }
}
