//! Native user-service custody and lifecycle for standalone releases.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;

use crate::service_files::{create_file, digest, read_regular};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    version: u32,
    root: PathBuf,
    executable: PathBuf,
    definition: PathBuf,
    digest: String,
}

fn checked_path(path: &Path) -> Result<String, String> {
    let value = path.to_str().ok_or("service paths must be Unicode")?;
    if !path.is_absolute() || value.chars().any(char::is_control) {
        return Err("service paths must be absolute and contain no control characters".into());
    }
    Ok(value.to_owned())
}

fn quote(value: &str) -> String {
    format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
            .replace('$', "$$")
    )
}

fn unit(root: &Path, executable: &Path, id: &str) -> Result<String, String> {
    let root = checked_path(root)?;
    let executable = checked_path(executable)?;
    Ok(format!(
        "[Unit]\nDescription=Poracode {id}\n\n[Service]\nType=exec\nExecStart={} serve --root {}\nRestart=no\nUnsetEnvironment=NODE_OPTIONS NODE_PATH PORACODE_APP_VERSION\n\n[Install]\nWantedBy=default.target\n",
        quote(&executable),
        quote(&root)
    ))
}

pub(crate) trait Manager {
    fn run(&self, arguments: &[&str]) -> Result<String, String>;
}

pub(crate) struct Systemd;

fn run_systemctl(
    mut command: tokio::process::Command,
    timeout: Duration,
) -> Result<String, String> {
    const MAX_OUTPUT: u64 = 64 * 1024;

    std::thread::Builder::new()
        .name("systemctl".into())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| format!("could not initialize systemctl transport: {error}"))?;
            runtime.block_on(async {
                tokio::time::timeout(timeout, async {
                    let mut child = command
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .kill_on_drop(true)
                        .spawn()
                        .map_err(|error| format!("could not run systemctl: {error}"))?;
                    let stdout = child.stdout.take().ok_or("missing systemctl output")?;
                    let stderr = child
                        .stderr
                        .take()
                        .ok_or("missing systemctl error output")?;
                    let read = async {
                        let mut bytes = Vec::new();
                        stdout
                            .take(MAX_OUTPUT + 1)
                            .read_to_end(&mut bytes)
                            .await
                            .map_err(|error| format!("could not read systemctl output: {error}"))?;
                        if bytes.len() as u64 > MAX_OUTPUT {
                            return Err("systemctl output exceeded the limit".to_owned());
                        }
                        Ok(bytes)
                    };
                    let read_error = async {
                        let mut bytes = Vec::new();
                        stderr
                            .take(MAX_OUTPUT + 1)
                            .read_to_end(&mut bytes)
                            .await
                            .map_err(|error| {
                                format!("could not read systemctl error output: {error}")
                            })?;
                        if bytes.len() as u64 > MAX_OUTPUT {
                            return Err("systemctl error output exceeded the limit".to_owned());
                        }
                        Ok(bytes)
                    };
                    let wait = async {
                        child
                            .wait()
                            .await
                            .map_err(|error| format!("could not wait for systemctl: {error}"))
                    };
                    let (stdout, stderr, status) = tokio::try_join!(read, read_error, wait)?;
                    if !status.success() {
                        return Err(format!(
                            "systemctl failed: {}",
                            String::from_utf8_lossy(&stderr).trim()
                        ));
                    }
                    Ok(String::from_utf8_lossy(&stdout).into_owned())
                })
                .await
                .map_err(|_| "systemctl timed out".to_owned())?
            })
        })
        .map_err(|error| format!("could not start systemctl transport: {error}"))?
        .join()
        .map_err(|_| "systemctl transport failed".to_owned())?
}

impl Manager for Systemd {
    fn run(&self, arguments: &[&str]) -> Result<String, String> {
        let mut command = tokio::process::Command::new("/usr/bin/systemctl");
        command.arg("--user").args(arguments);
        run_systemctl(command, Duration::from_secs(30))
    }
}

fn service_state(manager: &impl Manager, name: &str) -> Result<(String, u32), String> {
    let output = manager.run(&["show", name, "--property=ActiveState,MainPID"])?;
    let mut state = None;
    let mut pid = None;
    for line in output.lines() {
        match line.split_once('=') {
            Some(("ActiveState", value)) if state.is_none() && !value.is_empty() => {
                state = Some(value.to_owned());
            }
            Some(("MainPID", value)) if pid.is_none() => {
                pid = Some(value.parse::<u32>().map_err(|_| "invalid service PID")?);
            }
            _ => return Err("invalid service state".into()),
        }
    }
    state
        .zip(pid)
        .ok_or_else(|| "incomplete service state".into())
}

/// A registration is accepted only when its paths and definition match the
/// locally computed identity. Existing foreign files are never overwritten.
pub(crate) struct Service<'a, M> {
    root: &'a Path,
    executable: &'a Path,
    definition_dir: &'a Path,
    manager: M,
}

impl<'a, M: Manager> Service<'a, M> {
    pub(crate) fn new(
        root: &'a Path,
        executable: &'a Path,
        definition_dir: &'a Path,
        manager: M,
    ) -> Self {
        Self {
            root,
            executable,
            definition_dir,
            manager,
        }
    }

    fn identity(&self) -> Result<(String, PathBuf, String), String> {
        let root = checked_path(self.root)?;
        let id = format!("poracode-{}", &digest(root.as_bytes())[..32]);
        let definition = self.definition_dir.join(format!("{id}.service"));
        let contents = unit(self.root, self.executable, &id)?;
        Ok((id, definition, contents))
    }

    fn verify(&self) -> Result<(String, PathBuf), String> {
        let (id, definition, contents) = self.identity()?;
        let bytes = read_regular(&self.root.join(".native-service-v1.json"))?;
        let registration: Registration =
            serde_json::from_slice(&bytes).map_err(|_| "invalid service registration")?;
        if registration.version != 1
            || registration.root != self.root
            || registration.executable != self.executable
            || registration.definition != definition
            || registration.digest != digest(contents.as_bytes())
            || read_regular(&definition)? != contents.as_bytes()
        {
            return Err("service registration or definition changed; refusing to alter it".into());
        }
        Ok((id, definition))
    }

    pub(crate) fn install(&self) -> Result<(), String> {
        let (id, definition, contents) = self.identity()?;
        if self.root.join(".native-service-v1.json").exists() {
            self.verify()?;
            let (fragment, drop_ins, reload) = self.loaded_identity(&id)?;
            if drop_ins.is_empty()
                && (fragment.is_empty() || Path::new(&fragment) == definition)
                && (fragment.is_empty() || reload)
            {
                let (state, pid) = service_state(&self.manager, &format!("{id}.service"))?;
                if state != "inactive" || pid != 0 {
                    return Err("native service is still active; stop it before recovery".into());
                }
                self.verify()?;
                self.manager.run(&["daemon-reload"])?;
            }
            self.qualify_loaded(&id)?;
            self.manager.run(&["enable", &format!("{id}.service")])?;
            return Ok(());
        }
        if definition.exists() {
            return Err("service definition already exists without matching custody".into());
        }
        fs::create_dir_all(self.definition_dir).map_err(|error| error.to_string())?;
        let registration = Registration {
            version: 1,
            root: self.root.to_owned(),
            executable: self.executable.to_owned(),
            definition: definition.clone(),
            digest: digest(contents.as_bytes()),
        };
        let bytes = serde_json::to_vec_pretty(&registration).map_err(|error| error.to_string())?;
        // Reserve custody first. An interrupted install is preserved for inspection.
        create_file(&self.root.join(".native-service-v1.json"), &bytes, true)?;
        create_file(&definition, contents.as_bytes(), false)?;
        self.verify()?;
        self.manager.run(&["daemon-reload"])?;
        self.manager.run(&["enable", &format!("{id}.service")])?;
        Ok(())
    }

    pub(crate) fn start(&self) -> Result<(), String> {
        let (id, _) = self.verify()?;
        self.qualify_loaded(&id)?;
        self.manager.run(&["start", &format!("{id}.service")])?;
        Ok(())
    }

    pub(crate) fn qualify_owner(
        &self,
        owner_pid: u32,
        belongs: impl FnOnce(u32, u32) -> bool,
    ) -> Result<(), String> {
        let (id, _) = self.verify()?;
        self.qualify_loaded(&id)?;
        let name = format!("{id}.service");
        let (state, main_pid) = service_state(&self.manager, &name)?;

        if state != "active" || main_pid == 0 || !belongs(owner_pid, main_pid) {
            return Err("the running owner does not belong to the registered service".into());
        }
        Ok(())
    }

    pub(crate) fn restart(
        &self,
        owner_pid: u32,
        belongs: impl FnOnce(u32, u32) -> bool,
        retire: impl FnOnce() -> Result<(), String>,
        wait_stopped: impl FnOnce(&str, &M) -> Result<(), String>,
    ) -> Result<(), String> {
        self.qualify_owner(owner_pid, belongs)?;
        let (id, _) = self.verify()?;
        retire()?;
        wait_stopped(&id, &self.manager)?;
        self.start()
    }

    pub(crate) fn uninstall(&self, owner_stopped: bool) -> Result<(), String> {
        if !owner_stopped {
            return Err("stop the host owner before removing its service".into());
        }
        let (id, definition) = self.verify()?;
        self.qualify_loaded(&id)?;
        let name = format!("{id}.service");
        let (state, pid) = service_state(&self.manager, &name)?;

        if state != "inactive" || pid != 0 {
            return Err("native service is still active; stop it before removal".into());
        }
        self.manager.run(&["disable", &name])?;
        self.verify()?;
        fs::remove_file(definition).map_err(|error| error.to_string())?;
        self.manager.run(&["daemon-reload"])?;
        fs::remove_file(self.root.join(".native-service-v1.json"))
            .map_err(|error| error.to_string())
    }

    pub(crate) fn registered(&self) -> Result<bool, String> {
        if !self.root.join(".native-service-v1.json").exists() {
            return Ok(false);
        }
        self.verify()?;
        Ok(true)
    }

    fn loaded_identity(&self, id: &str) -> Result<(String, String, bool), String> {
        let result = self.manager.run(&[
            "show",
            &format!("{id}.service"),
            "--property=FragmentPath,DropInPaths,NeedDaemonReload",
            "--all",
        ])?;
        let mut fragment = None;
        let mut drop_ins = None;
        let mut reload = None;
        for line in result.lines() {
            match line.split_once('=') {
                Some(("FragmentPath", value)) if fragment.is_none() => fragment = Some(value),
                Some(("DropInPaths", value)) if drop_ins.is_none() => drop_ins = Some(value),
                Some(("NeedDaemonReload", value)) if reload.is_none() => reload = Some(value),
                _ => return Err("invalid loaded service identity".into()),
            }
        }
        match (fragment, drop_ins, reload) {
            (Some(fragment), Some(drop_ins), Some("no")) => {
                Ok((fragment.into(), drop_ins.into(), false))
            }
            (Some(fragment), Some(drop_ins), Some("yes")) => {
                Ok((fragment.into(), drop_ins.into(), true))
            }
            _ => Err("invalid loaded service identity".into()),
        }
    }

    fn qualify_loaded(&self, id: &str) -> Result<(), String> {
        let (fragment, drop_ins, reload) = self.loaded_identity(id)?;
        let (_, definition, _) = self.identity()?;
        if Path::new(&fragment) != definition || !drop_ins.is_empty() || reload {
            return Err("loaded service definition does not match registered definition".into());
        }
        Ok(())
    }
}

pub(crate) fn installation_prefix() -> Result<PathBuf, String> {
    if !cfg!(target_os = "linux") {
        return Err("native service installation is currently available only on Linux".into());
    }
    let release =
        crate::resolve::release_root().ok_or("service installation requires a packaged release")?;
    let releases = release.parent().ok_or("invalid release location")?;
    if releases.file_name().is_none_or(|name| name != "releases") {
        return Err("service installation requires an installer-managed release".into());
    }
    releases
        .parent()
        .map(Path::to_owned)
        .ok_or("invalid install prefix".into())
}

pub(crate) fn prepare(root: &Path) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let prefix = installation_prefix()?;
    if prefix.join("service-registration.json").exists() {
        return Err(
            "an existing service registration requires a compatible service manager".into(),
        );
    }
    let executable = prefix.join("current").join("bin").join("poracode");
    if fs::canonicalize(&executable).map_err(|error| error.to_string())?
        != fs::canonicalize(std::env::current_exe().map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?
    {
        return Err("the current release does not match the installed service launcher".into());
    }
    let home = std::env::var_os("HOME").ok_or("HOME is required for user services")?;
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(home).join(".config"));
    let definitions = config.join("systemd/user");
    let root = std::path::absolute(root).map_err(|error| error.to_string())?;
    checked_path(&root)?;
    checked_path(&definitions)?;
    Ok((root, executable, definitions))
}

fn prefix_marker(executable: &Path) -> Result<PathBuf, String> {
    let prefix = executable
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or("invalid service launcher location")?;
    Ok(prefix.join(".native-service-profile-v1.json"))
}

pub(crate) fn registered_root(prefix: &Path) -> Result<PathBuf, String> {
    let root = crate::service_files::profile_marker(prefix)?;
    let record: Registration =
        serde_json::from_slice(&read_regular(&root.join(".native-service-v1.json"))?)
            .map_err(|_| "invalid service registration")?;
    if record.version != 1
        || record.root != root
        || record.executable != prefix.join("current/bin/poracode")
    {
        return Err("service registration does not match the installation".into());
    }
    Ok(root)
}

fn qualify_marker(root: &Path, executable: &Path) -> Result<(), String> {
    let marker = prefix_marker(executable)?;
    let bytes = read_regular(&marker)?;
    let recorded: PathBuf =
        serde_json::from_slice(&bytes).map_err(|_| "invalid service prefix marker")?;
    if recorded != root {
        return Err("service prefix belongs to another profile".into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn belongs_to_service(mut child: u32, parent: u32) -> bool {
    for _ in 0..64 {
        if child == parent {
            return true;
        }
        if child <= 1 {
            return false;
        }
        let Ok(status) = fs::read_to_string(format!("/proc/{child}/status")) else {
            return false;
        };
        let Some(next) = status
            .lines()
            .find_map(|line| line.strip_prefix("PPid:"))
            .and_then(|value| value.trim().parse::<u32>().ok())
        else {
            return false;
        };
        if next == child {
            return false;
        }
        child = next;
    }
    false
}

#[cfg(not(target_os = "linux"))]
fn belongs_to_service(_: u32, _: u32) -> bool {
    false
}

pub(crate) fn qualify_running(
    root: &Path,
    executable: &Path,
    definitions: &Path,
    pid: u32,
) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    qualify_marker(&root, executable)?;
    Service::new(&root, executable, definitions, Systemd).qualify_owner(pid, belongs_to_service)
}

pub(crate) fn restart_running(
    root: &Path,
    executable: &Path,
    definitions: &Path,
    pid: u32,
    retire: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    qualify_marker(&root, executable)?;
    let service = Service::new(&root, executable, definitions, Systemd);
    service.restart(pid, belongs_to_service, retire, wait_stopped)
}

fn wait_stopped(id: &str, manager: &impl Manager) -> Result<(), String> {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_secs(10);
    let name = format!("{id}.service");
    let mut retired = None;
    let mut delay = Duration::from_millis(50);
    loop {
        let (state, pid) = service_state(manager, &name)?;
        if state == "inactive" && pid == 0 {
            return Ok(());
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("service did not stop after authenticated shutdown")?;
        if pid != 0 && retired != Some(pid) {
            crate::standalone::wait_for_retirement(pid, remaining)?;
            retired = Some(pid);
        } else {
            // The process has exited but systemd can still be deactivating the unit.
            std::thread::sleep(delay.min(remaining));
            delay = (delay * 2).min(Duration::from_millis(500));
        }
    }
}

pub(crate) fn inspect_registration(root: &Path) -> Result<bool, String> {
    if !crate::standalone::registration_present(&root.join(".native-service-v1.json"))? {
        return Ok(false);
    }
    let (root, executable, definitions) = prepare(root)?;
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    qualify_marker(&root, &executable)?;
    Service::new(&root, &executable, &definitions, Systemd).registered()
}

pub(crate) fn qualify_existing(
    root: &Path,
    executable: &Path,
    definitions: &Path,
) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    qualify_marker(&root, executable)?;
    let service = Service::new(&root, executable, definitions, Systemd);
    let (id, _) = service.verify()?;
    service.qualify_loaded(&id)
}

pub(crate) fn start_existing(
    root: &Path,
    executable: &Path,
    definitions: &Path,
) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    qualify_marker(&root, executable)?;
    Service::new(&root, executable, definitions, Systemd).start()
}

pub(crate) fn wait_existing_stopped(
    root: &Path,
    executable: &Path,
    definitions: &Path,
) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    qualify_marker(&root, executable)?;
    let service = Service::new(&root, executable, definitions, Systemd);
    let (id, _) = service.verify()?;
    service.qualify_loaded(&id)?;
    wait_stopped(&id, &Systemd)
}

pub(crate) fn uninstall(root: &Path) -> Result<(), String> {
    let _lock =
        crate::standalone::PrefixLock::acquire(&installation_prefix()?, "service-uninstall")?;
    let (root, executable, definitions) = prepare(root)?;
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    let stopped = crate::status::inspect(&root).owner == crate::status::OwnerState::Stopped;
    qualify_marker(&root, &executable)?;
    Service::new(&root, &executable, &definitions, Systemd).uninstall(stopped)?;
    fs::remove_file(prefix_marker(&executable)?).map_err(|error| error.to_string())
}

pub(crate) fn install_and_start(
    root: &Path,
    executable: &Path,
    definitions: &Path,
) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    let marker = prefix_marker(executable)?;
    if fs::symlink_metadata(&marker).is_ok() {
        qualify_marker(&root, executable)?;
    } else {
        create_file(
            &marker,
            &serde_json::to_vec(&root).map_err(|error| error.to_string())?,
            true,
        )?;
    }
    let service = Service::new(&root, executable, definitions, Systemd);
    service.install()?;
    service.start()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]
    use super::*;
    use std::cell::RefCell;
    use std::process::Command;

    struct MockManager {
        definition: PathBuf,
        calls: RefCell<Vec<Vec<String>>>,
    }

    impl Manager for &MockManager {
        fn run(&self, arguments: &[&str]) -> Result<String, String> {
            self.calls
                .borrow_mut()
                .push(arguments.iter().map(|arg| (*arg).to_owned()).collect());
            if arguments.first() == Some(&"show") {
                if arguments.contains(&"--property=ActiveState,MainPID") {
                    return Ok("ActiveState=inactive\nMainPID=0".into());
                }
                return Ok(format!(
                    "FragmentPath={}\nDropInPaths=\nNeedDaemonReload=no\n",
                    self.definition.display()
                ));
            }
            Ok(String::new())
        }
    }

    #[test]
    fn interrupted_install_reloads_only_owned_inactive_units() {
        struct Recovery {
            identity: RefCell<String>,
            loaded: String,
            state: RefCell<String>,
            effects: RefCell<Vec<String>>,
        }
        impl Manager for &Recovery {
            fn run(&self, arguments: &[&str]) -> Result<String, String> {
                if arguments.contains(&"--property=FragmentPath,DropInPaths,NeedDaemonReload") {
                    return Ok(self.identity.borrow().clone());
                }
                if arguments.contains(&"--property=ActiveState,MainPID") {
                    return Ok(self.state.borrow().clone());
                }
                self.effects.borrow_mut().push(arguments[0].into());
                if arguments[0] == "daemon-reload" {
                    *self.identity.borrow_mut() = self.loaded.clone();
                }
                Ok(String::new())
            }
        }
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("profile");
        fs::create_dir(&root).expect("profile");
        let exe = temp.path().join("poracode");
        let definitions = temp.path().join("units");
        let probe = Service::new(&root, &exe, &definitions, Systemd);
        let (_, definition, _) = probe.identity().expect("identity");
        let loaded = format!(
            "FragmentPath={}\nDropInPaths=\nNeedDaemonReload=no\n",
            definition.display()
        );
        let manager = Recovery {
            identity: RefCell::new(loaded.clone()),
            loaded: loaded.clone(),
            state: RefCell::new("ActiveState=inactive\nMainPID=0".into()),
            effects: RefCell::default(),
        };
        let service = Service::new(&root, &exe, &definitions, &manager);
        service.install().expect("initial install");
        manager.effects.borrow_mut().clear();
        for stale in [
            loaded.replace("NeedDaemonReload=no", "NeedDaemonReload=yes"),
            "FragmentPath=\nDropInPaths=\nNeedDaemonReload=no\n".into(),
        ] {
            *manager.identity.borrow_mut() = stale;
            service.install().expect("recover owned unit");
            assert_eq!(*manager.effects.borrow(), ["daemon-reload", "enable"]);
            manager.effects.borrow_mut().clear();
        }
        for foreign in [
            loaded.replace(&definition.display().to_string(), "/tmp/foreign.service"),
            loaded.replace("DropInPaths=", "DropInPaths=/tmp/override.conf"),
            "FragmentPath=\nNeedDaemonReload=no\n".into(),
        ] {
            *manager.identity.borrow_mut() = foreign;
            assert!(service.install().is_err());
            assert!(manager.effects.borrow().is_empty());
        }
        *manager.identity.borrow_mut() =
            loaded.replace("NeedDaemonReload=no", "NeedDaemonReload=yes");
        *manager.state.borrow_mut() = "ActiveState=active\nMainPID=42".into();
        assert!(service.install().is_err());
        assert!(manager.effects.borrow().is_empty());
        fs::write(&definition, b"foreign").expect("change definition");
        assert!(service.install().is_err());
        assert!(manager.effects.borrow().is_empty());
    }

    #[test]
    fn loaded_unit_rejects_drop_ins_stale_and_incomplete_identity() {
        struct Snapshot {
            identity: RefCell<String>,
            effects: RefCell<Vec<String>>,
        }
        impl Manager for &Snapshot {
            fn run(&self, arguments: &[&str]) -> Result<String, String> {
                if arguments.contains(&"--property=FragmentPath,DropInPaths,NeedDaemonReload") {
                    return Ok(self.identity.borrow().clone());
                }
                self.effects.borrow_mut().push(arguments[0].into());
                Ok(String::new())
            }
        }
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("profile");
        fs::create_dir(&root).expect("profile");
        let exe = temp.path().join("poracode");
        let definitions = temp.path().join("units");
        let probe = Service::new(&root, &exe, &definitions, Systemd);
        let (_, definition, _) = probe.identity().expect("identity");
        let valid = format!(
            "FragmentPath={}\nDropInPaths=\nNeedDaemonReload=no\n",
            definition.display()
        );
        let manager = Snapshot {
            identity: RefCell::new(valid.clone()),
            effects: RefCell::default(),
        };
        let service = Service::new(&root, &exe, &definitions, &manager);
        service.install().expect("install");
        manager.effects.borrow_mut().clear();
        for identity in [
            valid.replace("DropInPaths=", "DropInPaths=/tmp/override.conf"),
            valid.replace("DropInPaths=\n", ""),
            format!("{valid}NeedDaemonReload=no\n"),
            valid.replace(&definition.display().to_string(), "/tmp/foreign.service"),
        ] {
            *manager.identity.borrow_mut() = identity;
            assert!(service.start().is_err());
            assert!(service.install().is_err());
            assert!(service.uninstall(true).is_err());
            assert!(
                service
                    .restart(
                        42,
                        |_, _| true,
                        || Err("unexpected retirement".into()),
                        |_, _| Ok(())
                    )
                    .is_err()
            );
            assert!(manager.effects.borrow().is_empty());
        }
        *manager.identity.borrow_mut() = valid;
        service.start().expect("start matching unit");
        assert_eq!(*manager.effects.borrow(), ["start"]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemctl_transport_bounds_process_time_and_output() {
        let mut sleep = tokio::process::Command::new("/bin/sleep");
        sleep.arg("2");
        assert!(run_systemctl(sleep, Duration::from_millis(40)).is_err());

        let mut output = tokio::process::Command::new("/usr/bin/head");
        output.args(["-c", "70000", "/dev/zero"]);
        assert!(run_systemctl(output, Duration::from_secs(5)).is_err());

        let mut success = tokio::process::Command::new("/bin/echo");
        success.arg("fixture");
        assert_eq!(
            run_systemctl(success, Duration::from_secs(5)).expect("output"),
            "fixture\n"
        );
    }

    #[test]
    fn service_state_requires_both_fields_in_one_response() {
        struct Snapshot(&'static str);
        impl Manager for Snapshot {
            fn run(&self, arguments: &[&str]) -> Result<String, String> {
                assert_eq!(
                    arguments,
                    ["show", "fixture.service", "--property=ActiveState,MainPID"]
                );
                Ok(self.0.into())
            }
        }
        for invalid in [
            "ActiveState=inactive",
            "MainPID=0",
            "ActiveState=inactive\nMainPID=invalid",
            "MainPID=0\nMainPID=1\nActiveState=inactive",
        ] {
            assert!(wait_stopped("fixture", &Snapshot(invalid)).is_err());
        }
        wait_stopped("fixture", &Snapshot("MainPID=0\nActiveState=inactive\n")).expect("stopped");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn service_retirement_waits_for_process_exit_before_rechecking_systemd() {
        struct Retiring {
            pid: u32,
            queries: std::cell::Cell<u32>,
        }
        impl Manager for Retiring {
            fn run(&self, _: &[&str]) -> Result<String, String> {
                self.queries.set(self.queries.get() + 1);
                if self.queries.get() == 1 {
                    return Ok(format!("MainPID={}\nActiveState=deactivating", self.pid));
                }
                Ok("MainPID=0\nActiveState=inactive".into())
            }
        }
        let mut child = Command::new("/bin/sleep")
            .arg("0.25")
            .spawn()
            .expect("child");
        let manager = Retiring {
            pid: child.id(),
            queries: std::cell::Cell::new(0),
        };
        let reaper = std::thread::spawn(move || child.wait());
        wait_stopped("fixture", &manager).expect("retirement");
        let exited = std::fs::read_to_string(format!("/proc/{}/status", manager.pid))
            .is_ok_and(|status| status.contains("State:\tZ"))
            || !crate::status::pid_is_alive(manager.pid);
        reaper.join().expect("reaper").expect("child status");
        assert!(exited);
        assert_eq!(manager.queries.get(), 2);
    }

    #[test]
    fn restart_requires_matching_owner_and_waits_for_retirement() {
        struct RunningManager {
            definition: PathBuf,
            calls: RefCell<Vec<String>>,
        }
        impl Manager for &RunningManager {
            fn run(&self, arguments: &[&str]) -> Result<String, String> {
                self.calls.borrow_mut().push(arguments[0].to_owned());
                if arguments.contains(&"--property=FragmentPath,DropInPaths,NeedDaemonReload") {
                    return Ok(format!(
                        "FragmentPath={}\nDropInPaths=\nNeedDaemonReload=no\n",
                        self.definition.display()
                    ));
                }
                if arguments.contains(&"--property=ActiveState,MainPID") {
                    return Ok("MainPID=123\nActiveState=active".into());
                }
                Ok(String::new())
            }
        }
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("profile");
        fs::create_dir(&root).expect("profile");
        let exe = temp.path().join("poracode");
        let definitions = temp.path().join("units");
        let probe = Service::new(&root, &exe, &definitions, Systemd);
        let (_, definition, _) = probe.identity().expect("identity");
        let manager = RunningManager {
            definition,
            calls: RefCell::new(Vec::new()),
        };
        let service = Service::new(&root, &exe, &definitions, &manager);
        service.install().expect("install");
        let shutdown_called = std::cell::Cell::new(false);
        assert!(
            service
                .restart(
                    42,
                    |_, _| false,
                    || {
                        shutdown_called.set(true);
                        Err("unexpected shutdown".into())
                    },
                    |_, _| Ok(())
                )
                .is_err()
        );
        assert!(!shutdown_called.get());
        manager.calls.borrow_mut().clear();
        service
            .restart(
                42,
                |child, main| child == 42 && main == 123,
                || {
                    manager.calls.borrow_mut().push("retire".into());
                    Ok(())
                },
                |_, _| {
                    manager.calls.borrow_mut().push("wait".into());
                    Ok(())
                },
            )
            .expect("restart");
        let calls = manager.calls.borrow();
        let retire = calls
            .iter()
            .position(|call| call == "retire")
            .expect("retire");
        let wait = calls.iter().position(|call| call == "wait").expect("wait");
        let start = calls
            .iter()
            .position(|call| call == "start")
            .expect("start");
        assert!(retire < wait && wait < start);
    }

    #[test]
    fn uninstall_requires_stopped_owner_and_matching_definition() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("profile");
        fs::create_dir(&root).expect("profile");
        let executable = temp.path().join("poracode");
        let definitions = temp.path().join("units");
        let probe = Service::new(&root, &executable, &definitions, Systemd);
        let (_, definition, _) = probe.identity().expect("identity");
        let manager = MockManager {
            definition: definition.clone(),
            calls: RefCell::new(Vec::new()),
        };
        let service = Service::new(&root, &executable, &definitions, &manager);
        service.install().expect("install");
        assert!(service.registered().expect("registered"));
        assert!(service.uninstall(false).is_err());
        assert!(definition.exists());
        service.uninstall(true).expect("uninstall");
        assert!(!definition.exists());
        assert!(!service.registered().expect("removed"));
    }

    #[test]
    fn install_start_and_retirement_require_matching_custody() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("profile");
        fs::create_dir(&root).expect("profile");
        let executable = temp.path().join("poracode");
        let definitions = temp.path().join("units");
        let probe = Service::new(&root, &executable, &definitions, Systemd);
        let (id, definition, _) = probe.identity().expect("identity");
        let manager = MockManager {
            definition: definition.clone(),
            calls: RefCell::new(Vec::new()),
        };
        let service = Service::new(&root, &executable, &definitions, &manager);
        service.install().expect("install");
        service.start().expect("start");
        assert!(
            manager
                .calls
                .borrow()
                .iter()
                .any(|args| args == &["enable", &format!("{id}.service")])
        );
        fs::write(&definition, "foreign definition").expect("tamper");
        let count = manager.calls.borrow().len();
        assert!(service.start().is_err());
        assert_eq!(manager.calls.borrow().len(), count);
        assert!(service.install().is_err());
    }

    #[test]
    fn upgrade_selects_the_registered_custom_root_and_refuses_a_mismatched_prefix()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let base = fs::canonicalize(dir.path())?;
        let root = base.join("custom");
        let prefix = base.join("prefix");
        fs::create_dir(&root)?;
        fs::create_dir(&prefix)?;
        let marker = prefix.join(".native-service-profile-v1.json");
        create_file(&marker, &serde_json::to_vec(&root)?, true)?;
        let exe = prefix.join("current/bin/poracode");
        let units = base.join("units");
        let probe = Service::new(&root, &exe, &units, Systemd);
        let (_, definition, _) = probe.identity()?;
        let manager = MockManager {
            definition,
            calls: RefCell::default(),
        };
        Service::new(&root, &exe, &units, &manager).install()?;
        assert_eq!(registered_root(&prefix)?, root);
        let other = base.join("other");
        fs::create_dir(&other)?;
        fs::copy(marker, other.join(".native-service-profile-v1.json"))?;
        assert!(registered_root(&other).is_err());
        Ok(())
    }

    #[test]
    fn refuses_foreign_definition_without_custody() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("profile");
        let executable = temp.path().join("poracode");
        let definitions = temp.path().join("units");
        fs::create_dir_all(&root).expect("profile");
        fs::create_dir_all(&definitions).expect("units");
        let probe = Service::new(&root, &executable, &definitions, Systemd);
        let (_, definition, _) = probe.identity().expect("identity");
        fs::write(&definition, "foreign").expect("definition");
        let manager = MockManager {
            definition,
            calls: RefCell::new(Vec::new()),
        };
        let service = Service::new(&root, &executable, &definitions, &manager);
        assert!(service.install().is_err());
        assert!(manager.calls.borrow().is_empty());
    }
}
