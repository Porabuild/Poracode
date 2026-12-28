use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::standalone::{self, canonical_install_path, registration_present};
use crate::status::{self, OwnerState};

#[path = "windows_service/controller.rs"]
mod controller;
#[path = "windows_service/images.rs"]
mod images;
#[path = "windows_service/upgrade.rs"]
mod upgrade;
use controller::Windows;
use images::Images;
pub(crate) use upgrade::stage_upgrade;

const MARKER: &str = ".native-service-profile-v1.json";
const RECORD: &str = ".native-service-v1.json";
const LAUNCHER: &str = "service-launcher-v2.exe";

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
    cli: PathBuf,
    hostd: PathBuf,
    hashes: [String; 5],
}

impl From<&Images> for Binding {
    fn from(images: &Images) -> Self {
        Self {
            cli: images.cli.clone(),
            hostd: images.hostd.clone(),
            hashes: images.hashes.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    version: u8,
    account_sid: String,
    nonce: String,
    root: PathBuf,
    prefix: PathBuf,
    launcher_hash: String,
    binding: Binding,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Definition {
    account_sid: String,
    nonce: String,
    executable: String,
    arguments: String,
    prefix: String,
    cli: String,
    hostd: String,
    root: String,
}

#[derive(Serialize)]
struct Request<'a> {
    version: u8,
    operation: &'a str,
    id: Option<&'a str>,
    definition: Option<&'a Definition>,
    previous: Option<&'a Definition>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Response {
    account_sid: String,
    task: Option<Task>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Task {
    enabled: bool,
    instances: u32,
    wrapper_pid: u32,
    host_pid: u32,
}

trait Scheduler {
    fn run(&self, request: &Request<'_>) -> Result<Response, String>;
}

fn checked(path: &Path) -> Result<String, String> {
    let value = path
        .to_str()
        .ok_or("Non-Unicode service path.")?
        .replace('/', "\\");
    if !path.is_absolute()
        || path.file_name().is_none()
        || value.starts_with("\\\\")
        || value.contains(['"', '%'])
        || value.contains("$(")
        || value.chars().any(char::is_control)
        || value
            .split('\\')
            .skip(1)
            .any(|s| s.is_empty() || s.ends_with(['.', ' ']) || s.contains(':'))
    {
        return Err("Unsafe Windows service path.".into());
    }
    Ok(value)
}

fn task_id(root: &Path) -> String {
    format!("poracode-{}", &status::host_root_id_hex(root)[..32])
}

impl Registration {
    fn definition(&self) -> Result<Definition, String> {
        let root = checked(&self.root)?;
        let profile = root.strip_suffix(".host-v1").unwrap_or(&root);
        checked(Path::new(profile))?;
        let prefix = checked(&self.prefix)?;
        let mut args = vec!["--run-native-v2", &self.nonce, &prefix, profile];
        args.extend(self.binding.hashes.iter().map(String::as_str));
        args.push(&root);
        let arguments = args
            .into_iter()
            .map(|arg| format!("\"{arg}\""))
            .collect::<Vec<_>>()
            .join(" ");
        Ok(Definition {
            account_sid: self.account_sid.clone(),
            nonce: self.nonce.clone(),
            executable: checked(&self.prefix.join(LAUNCHER))?,
            arguments,
            prefix,
            cli: checked(&self.binding.cli)?,
            hostd: checked(&self.binding.hostd)?,
            root,
        })
    }

    fn call(
        &self,
        scheduler: &impl Scheduler,
        operation: &str,
        previous: Option<&Self>,
    ) -> Result<Option<Task>, String> {
        let id = task_id(&self.root);
        let definition = self.definition()?;
        let previous = previous.map(Self::definition).transpose()?;
        let response = scheduler.run(&Request {
            version: 2,
            operation,
            id: Some(&id),
            definition: Some(&definition),
            previous: previous.as_ref(),
        })?;
        if response.account_sid != self.account_sid {
            return Err("Service account changed.".into());
        }
        Ok(response.task)
    }

    fn task(&self, scheduler: &impl Scheduler) -> Result<Task, String> {
        self.call(scheduler, "inspect", None)?
            .filter(|task| task.enabled)
            .ok_or("Windows task missing or disabled.".into())
    }

    fn running(&self, scheduler: &impl Scheduler, pid: u32) -> Result<u32, String> {
        let task = self.task(scheduler)?;
        if task.instances != 1 || task.wrapper_pid == 0 || pid == 0 || task.host_pid != pid {
            return Err("The task does not own the active host.".into());
        }
        Ok(task.wrapper_pid)
    }

    fn start(&self, scheduler: &impl Scheduler) -> Result<(), String> {
        stopped(&self.root)?;
        self.call(scheduler, "start", None)?
            .filter(|task| task.enabled)
            .ok_or("Windows task did not start.")?;
        Ok(())
    }

    fn start_and_verify(&self) -> Result<(), String> {
        self.start(&Windows)?;
        standalone::wait_for_upgraded_daemon(&self.root, &self.binding.hostd)?;
        self.running(
            &Windows,
            status::inspect(&self.root)
                .pid
                .ok_or("Missing service owner.")?,
        )?;
        Ok(())
    }
}

fn stopped(root: &Path) -> Result<(), String> {
    let owner = status::inspect(root);
    if owner.owner != OwnerState::Stopped || owner.error.is_some() {
        return Err("Cannot confirm Windows service shutdown.".into());
    }
    Ok(())
}

pub(crate) fn installation_prefix() -> Result<PathBuf, String> {
    let release = crate::resolve::release_root().ok_or("Service requires a packaged release.")?;
    let releases = release
        .parent()
        .filter(|dir| dir.ends_with("releases"))
        .ok_or("Expected an installed release.")?;
    canonical_install_path(releases.parent().ok_or("Missing Windows service prefix.")?)
}

pub(crate) fn prepare(root: &Path) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let prefix = installation_prefix()?;
    let root = canonical_install_path(root)?;
    checked(&prefix)?;
    checked(&root)?;
    if root.starts_with(&prefix) || prefix.starts_with(&root) {
        return Err("Service prefix and profile overlap.".into());
    }
    for legacy in [
        "service-registration.json",
        "service-definition-v1.json",
        "service-launcher-v1.exe",
    ] {
        if registration_present(&prefix.join(legacy))? {
            return Err("Resolve the legacy Windows service before installing.".into());
        }
    }
    let exe = prefix.join("current").join("bin").join("poracode.exe");
    if fs::canonicalize(&exe).map_err(|e| e.to_string())?
        != fs::canonicalize(std::env::current_exe().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?
    {
        return Err("The CLI is outside the current service release.".into());
    }
    if registration_present(&root.join(RECORD))? {
        read_pending_registration(&root, &prefix)?;
    } else if registration_present(&prefix.join(MARKER))? {
        check_marker(&root, &prefix)?;
    } else if registration_present(&prefix.join(LAUNCHER))? {
        return Err("Unowned Windows service launcher.".into());
    }
    Ok((root, exe, prefix))
}

pub(crate) fn registered_root(prefix: &Path) -> Result<PathBuf, String> {
    let root: PathBuf = serde_json::from_slice(&images::read_record(&prefix.join(MARKER))?)
        .map_err(|_| "Invalid service marker.")?;
    checked(&root)?;
    if canonical_install_path(&root)? != root {
        return Err("Service root changed.".into());
    }
    read_registration(&root, prefix)?;
    Ok(root)
}

fn read_pending_registration(root: &Path, prefix: &Path) -> Result<Registration, String> {
    let record: Registration = serde_json::from_slice(&images::read_record(&root.join(RECORD))?)
        .map_err(|_| "Invalid Windows service record.")?;
    if record.version != 2
        || record.root != root
        || record.prefix != prefix
        || record.nonce.len() != 48
        || !record.nonce.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Windows service registration differs from this profile.".into());
    }
    if registration_present(&prefix.join(MARKER))? {
        check_marker(root, prefix)?;
    }
    Ok(record)
}

fn check_marker(root: &Path, prefix: &Path) -> Result<(), String> {
    let marker: PathBuf = serde_json::from_slice(&images::read_record(&prefix.join(MARKER))?)
        .map_err(|_| "Invalid service marker.")?;
    if marker != root {
        return Err("Service marker belongs to another profile.".into());
    }
    Ok(())
}

fn read_registration(root: &Path, prefix: &Path) -> Result<Registration, String> {
    images::read_record(&prefix.join(MARKER))?;
    read_pending_registration(root, prefix)
}

fn create(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    let temporary = temporary_path(path);
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(|e| e.to_string())?;
    let result = file
        .write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string());
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(temporary);
        return Err(error);
    }
    publish_new(&temporary, path)
}

fn temporary_path(path: &Path) -> PathBuf {
    path.with_extension(format!("{}.tmp", Uuid::new_v4().simple()))
}

fn publish_new(temporary: &Path, path: &Path) -> Result<(), String> {
    let source: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: both paths are NUL-terminated UTF-16 buffers. MoveFileW does not replace the target.
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileW(source.as_ptr(), target.as_ptr())
    } == 0
    {
        let error = std::io::Error::last_os_error();
        let _ = fs::remove_file(temporary);
        return Err(error.to_string());
    }
    Ok(())
}

struct Service {
    record: Registration,
    images: Images,
    _launcher: fs::File,
}

impl Service {
    fn open(root: &Path, prefix: &Path, upgrade_allowed: bool) -> Result<Self, String> {
        let record = read_registration(root, prefix)?;
        let images = images::inspect(prefix)?;
        let launcher = images.verify_launcher(prefix)?;
        if record.launcher_hash != images.launcher_hash {
            return Err("Windows service launcher changed.".into());
        }
        let current = Registration {
            binding: Binding::from(&images),
            ..record.clone()
        };
        if record != current && (!upgrade_allowed || upgrade::previous(&current)? != record) {
            return Err("Windows service release changed.".into());
        }
        Ok(Self {
            record,
            images,
            _launcher: launcher,
        })
    }

    fn selected(&self, scheduler: &impl Scheduler) -> Result<(Registration, Task), String> {
        let current = Registration {
            binding: Binding::from(&self.images),
            ..self.record.clone()
        };
        match self.record.task(scheduler) {
            Ok(task) => Ok((self.record.clone(), task)),
            // A crash after replacement can leave the task ahead of the on-disk record.
            Err(_) if current != self.record => Ok((current.clone(), current.task(scheduler)?)),
            Err(error) => Err(error),
        }
    }

    fn activate(&self, scheduler: &impl Scheduler) -> Result<(), String> {
        let (selected, task) = self.selected(scheduler)?;
        if task.instances != 0 {
            return Err("Service task is still running.".into());
        }
        stopped(&selected.root)?;
        let current = Registration {
            binding: Binding::from(&self.images),
            ..self.record.clone()
        };
        if current != selected {
            current
                .call(scheduler, "replace", Some(&selected))?
                .filter(|task| task.enabled && task.instances == 0)
                .ok_or("Task replacement failed.")?;
        }
        if current != self.record {
            if read_registration(&current.root, &current.prefix)? != self.record {
                return Err("Service record changed.".into());
            }
            standalone::write_private_atomic(
                &current.root.join(RECORD),
                &serde_json::to_vec(&current).map_err(|e| e.to_string())?,
            )?;
        }
        current.start(scheduler)
    }
}

pub(crate) fn inspect_registration(root: &Path) -> Result<bool, String> {
    let (root, _, prefix) = prepare(root)?;
    let service = Service::open(&root, &prefix, false)?;
    Ok(service
        .record
        .call(&Windows, "inspect", None)?
        .is_some_and(|task| task.enabled))
}

pub(crate) fn qualify_existing(root: &Path, _: &Path, prefix: &Path) -> Result<(), String> {
    Service::open(root, prefix, true)?.selected(&Windows)?;
    Ok(())
}

pub(crate) fn qualify_running(
    root: &Path,
    _: &Path,
    prefix: &Path,
    pid: u32,
) -> Result<(), String> {
    Service::open(root, prefix, false)?
        .record
        .running(&Windows, pid)?;
    Ok(())
}

pub(crate) fn restart_running(
    root: &Path,
    _: &Path,
    prefix: &Path,
    pid: u32,
    retire: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let service = Service::open(root, prefix, false)?;
    let wrapper = service.record.running(&Windows, pid)?;
    retire()?;
    standalone::wait_for_retirement(wrapper, Duration::from_secs(10))?;
    service.record.start_and_verify()
}

pub(crate) fn wait_existing_stopped(root: &Path, _: &Path, prefix: &Path) -> Result<(), String> {
    let service = Service::open(root, prefix, true)?;
    let (selected, task) = service.selected(&Windows)?;
    if task.wrapper_pid != 0 {
        standalone::wait_for_retirement(task.wrapper_pid, Duration::from_secs(10))?;
    }
    if task.instances != 0 {
        let retired = selected.task(&Windows)?;
        if retired.instances != 0
            && (retired.wrapper_pid != 0 || selected.task(&Windows)?.instances != 0)
        {
            return Err("Service task did not exit.".into());
        }
    }
    stopped(root)
}

pub(crate) fn start_existing(root: &Path, _: &Path, prefix: &Path) -> Result<(), String> {
    Service::open(root, prefix, true)?.activate(&Windows)
}

fn install(
    root: &Path,
    prefix: &Path,
    images: &Images,
    scheduler: &impl Scheduler,
) -> Result<Registration, String> {
    if registration_present(&root.join(RECORD))? {
        return Err("Windows service registration already exists.".into());
    }
    if registration_present(&prefix.join(MARKER))? {
        check_marker(root, prefix)?;
        if registration_present(&prefix.join(LAUNCHER))? {
            images.verify_launcher(prefix)?;
        }
    } else if registration_present(&prefix.join(LAUNCHER))? {
        return Err("Unowned Windows service launcher.".into());
    }
    let account = scheduler.run(&Request {
        version: 2,
        operation: "context",
        id: None,
        definition: None,
        previous: None,
    })?;
    let id = task_id(root);
    let response = scheduler.run(&Request {
        version: 2,
        operation: "inspect",
        id: Some(&id),
        definition: None,
        previous: None,
    })?;
    if response.account_sid != account.account_sid || response.task.is_some() {
        return Err("The Windows service task is already owned.".into());
    }
    let nonce = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let record = Registration {
        version: 2,
        account_sid: account.account_sid,
        nonce: nonce[..48].to_owned(),
        root: root.to_owned(),
        prefix: prefix.to_owned(),
        launcher_hash: images.launcher_hash.clone(),
        binding: Binding::from(images),
    };
    record.definition()?;
    create(&root.join(RECORD), &record)?;
    complete_install(&record, images, scheduler)?;
    Ok(record)
}

fn complete_install(
    record: &Registration,
    images: &Images,
    scheduler: &impl Scheduler,
) -> Result<(), String> {
    if read_pending_registration(&record.root, &record.prefix)? != *record
        || record.binding != Binding::from(images)
        || record.launcher_hash != images.launcher_hash
    {
        return Err("Service installation ownership changed.".into());
    }
    // Inspection verifies an existing task against this exact registration.
    if record
        .call(scheduler, "inspect", None)?
        .is_some_and(|task| task.instances != 0)
    {
        return Err("Service task is still running.".into());
    }
    if registration_present(&record.prefix.join(LAUNCHER))? {
        images.verify_launcher(&record.prefix)?;
    } else {
        images.install_launcher(&record.prefix)?;
    }
    if !registration_present(&record.prefix.join(MARKER))? {
        create(&record.prefix.join(MARKER), &record.root)?;
    }
    if read_registration(&record.root, &record.prefix)? != *record {
        return Err("Service registration changed during installation.".into());
    }
    Ok(())
}

pub(crate) fn install_and_start(root: &Path, _: &Path, prefix: &Path) -> Result<(), String> {
    stopped(root)?;
    let service = if registration_present(&root.join(RECORD))? {
        let record = read_pending_registration(root, prefix)?;
        let mut images = images::inspect(prefix)?;
        images.select_launcher(&record.launcher_hash);
        complete_install(&record, &images, &Windows)?;
        drop(images);
        Service::open(root, prefix, false)?
    } else {
        let mut images = images::inspect(prefix)?;
        images.prefer_blood_launcher(root);
        let record = install(root, prefix, &images, &Windows)?;
        let launcher = images.verify_launcher(prefix)?;
        if read_registration(root, prefix)? != record {
            return Err("Service registration changed during installation.".into());
        }
        Service {
            record,
            images,
            _launcher: launcher,
        }
    };
    service
        .record
        .call(&Windows, "register", None)?
        .filter(|task| task.enabled && task.instances == 0)
        .ok_or("Windows task is unavailable.")?;
    service.record.start_and_verify()
}

pub(crate) fn verify_startup_log(path: &Path) -> Result<(), String> {
    let bytes = images::read_record(path)?;
    if !bytes
        .split(|b| *b == b'\n')
        .all(|line| line.is_empty() || line.starts_with(b"[service-launcher-v2] host "))
    {
        return Err("Unrecognized service startup log.".into());
    }
    Ok(())
}

pub(crate) fn uninstall(root: &Path) -> Result<(), String> {
    let lock = standalone::PrefixLock::acquire(&installation_prefix()?, "service-uninstall")?;
    let (root, _, prefix) = prepare(root)?;
    stopped(&root)?;
    if !registration_present(&root.join(RECORD))? {
        check_marker(&root, &prefix)?;
        let id = task_id(&root);
        let response = Windows.run(&Request {
            version: 2,
            operation: "inspect",
            id: Some(&id),
            definition: None,
            previous: None,
        })?;
        if response.task.is_some() {
            return Err("The Windows service task is already owned.".into());
        }
        let images = images::inspect(&prefix)?;
        if registration_present(&prefix.join(LAUNCHER))? {
            images.verify_launcher(&prefix)?;
        }
        lock.check()?;
        stopped(&root)?;
        check_marker(&root, &prefix)?;
        if registration_present(&prefix.join(LAUNCHER))? {
            images.verify_launcher(&prefix)?;
            fs::remove_file(prefix.join(LAUNCHER)).map_err(|e| e.to_string())?;
        }
        fs::remove_file(prefix.join(MARKER)).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let record = read_pending_registration(&root, &prefix)?;
    let mut images = images::inspect(&prefix)?;
    images.select_launcher(&record.launcher_hash);
    if record.binding != Binding::from(&images) || record.launcher_hash != images.launcher_hash {
        return Err("Windows service release changed.".into());
    }
    if registration_present(&prefix.join(LAUNCHER))? {
        images.verify_launcher(&prefix)?;
    }
    lock.check()?;
    if record.call(&Windows, "remove", None)?.is_some()
        || record.call(&Windows, "inspect", None)?.is_some()
    {
        return Err("Windows task removal was not confirmed.".into());
    }
    lock.check()?;
    stopped(&root)?;
    if read_pending_registration(&root, &prefix)? != record {
        return Err("Service registration changed.".into());
    }
    remove_installation_files(&record, &images)?;
    Ok(())
}

fn remove_installation_files(record: &Registration, images: &Images) -> Result<(), String> {
    if read_pending_registration(&record.root, &record.prefix)? != *record
        || record.binding != Binding::from(images)
        || record.launcher_hash != images.launcher_hash
    {
        return Err("Service registration changed.".into());
    }
    if registration_present(&record.prefix.join(LAUNCHER))? {
        images.verify_launcher(&record.prefix)?;
    }
    // Keep the ownership record until the other files have been removed.
    for path in [record.prefix.join(MARKER), record.prefix.join(LAUNCHER)] {
        if registration_present(&path)? {
            fs::remove_file(path).map_err(|e| e.to_string())?;
        }
    }
    fs::remove_file(record.root.join(RECORD)).map_err(|e| e.to_string())?;
    Ok(())
}
