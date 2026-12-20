use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::service_files::{create_file, digest, read_regular};
use crate::standalone::{PrefixLock, canonical_install_path, registration_present};
use crate::status::{self, OwnerState};

mod job;
#[cfg(target_os = "macos")]
mod launchd;
#[cfg(target_os = "macos")]
pub(crate) mod process;
use job::Job;

const MARKER: &str = ".native-service-profile-v1.json";
const RECORD: &str = ".native-service-v1.json";

trait Manager {
    fn query(&self, label: &str) -> Result<Value, String>;
    fn bootstrap(&self, plist: &Path) -> Result<(), String>;
    fn bootout(&self, label: &str) -> Result<(), String>;
    fn start(&self, label: &str) -> Result<(), String>;
    fn enable(&self, label: &str, enabled: bool) -> Result<(), String>;
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Registration {
    version: u32,
    root: PathBuf,
    executable: PathBuf,
    uid: u32,
    nonce: String,
    digest: String,
}

struct Agent {
    record: Registration,
    job: Job,
    plist: PathBuf,
    marker: PathBuf,
}

fn read_record(root: &Path) -> Result<Registration, String> {
    serde_json::from_slice(&read_regular(&root.join(RECORD))?)
        .map_err(|_| "Invalid login agent registration.".into())
}

pub(crate) fn registered_root(prefix: &Path) -> Result<PathBuf, String> {
    let root = crate::service_files::profile_marker(prefix)?;

    let record = read_record(&root)?;
    if record.version != 1
        || record.root != root
        || record.executable != prefix.join("current/bin/poracode")
    {
        return Err("Login agent profile does not match the installation.".into());
    }
    Ok(root)
}

fn stopped(root: &Path) -> Result<(), String> {
    let owner = status::inspect(root);
    if owner.owner != OwnerState::Stopped || owner.error.is_some() {
        return Err("Login agent host has not stopped.".into());
    }
    Ok(())
}

impl Agent {
    fn new(root: &Path, exe: &Path, home: &Path, uid: u32, nonce: String) -> Result<Self, String> {
        let job = Job::new(root, exe, home, uid, &nonce)?;
        let prefix = exe
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .ok_or("Missing service prefix.")?;
        let plist = home
            .join("Library/LaunchAgents")
            .join(format!("{}.plist", job.label));
        let record = Registration {
            version: 1,
            root: root.to_owned(),
            executable: exe.to_owned(),
            nonce,
            uid,
            digest: digest(job.plist.as_bytes()),
        };
        Ok(Self {
            record,
            job,
            plist,
            marker: prefix.join(MARKER),
        })
    }

    fn directory(&self) -> Result<&Path, String> {
        let dir = self
            .plist
            .parent()
            .ok_or("Missing LaunchAgents directory.")?;
        if canonical_install_path(dir)? != dir {
            return Err("Aliased LaunchAgents directory.".into());
        }
        if registration_present(dir)? {
            let metadata = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
            if !metadata.is_dir()
                // SAFETY: geteuid reads the current effective account.
                || metadata.uid() != unsafe { libc::geteuid() }
                || metadata.mode() & 0o022 != 0
            {
                return Err("Unsafe LaunchAgents directory ownership or permissions.".into());
            }
        }
        Ok(dir)
    }

    fn verify(&self) -> Result<(), String> {
        self.directory()?;
        let prefix = self.marker.parent().ok_or("Invalid login agent marker.")?;
        if registered_root(prefix)? != self.record.root
            || read_record(&self.record.root)? != self.record
            || read_regular(&self.plist)? != self.job.plist.as_bytes()
        {
            return Err("Login agent registration or definition changed.".into());
        }
        Ok(())
    }

    fn loaded(&self, manager: &impl Manager) -> Result<Option<u32>, String> {
        self.job.loaded(&manager.query(&self.job.label)?)
    }

    fn retired(&self, manager: &impl Manager, pid: u32) -> Result<(), String> {
        // launchd may still report the exited PID just after NOTE_EXIT.
        for delay in [0, 50, 150, 400] {
            if delay != 0 {
                std::thread::sleep(std::time::Duration::from_millis(delay));
            }
            match self.loaded(manager)? {
                None | Some(0) => return Ok(()),
                Some(current) if current != pid => {
                    return Err("Login agent restarted during retirement.".into());
                }
                _ => {}
            }
        }
        Err("Login agent did not retire.".into())
    }

    fn inactive(&self, manager: &impl Manager, lock: &PrefixLock) -> Result<bool, String> {
        let pid = self.loaded(manager)?;
        if pid.is_some_and(|p| p != 0) {
            return Err("Login agent is still running.".into());
        }
        stopped(&self.record.root)?;
        self.verify()?;
        lock.check()?;
        Ok(pid.is_some())
    }

    fn install(&self, manager: &impl Manager, lock: &PrefixLock) -> Result<(), String> {
        if !registration_present(&self.record.root.join(RECORD))? {
            let dir = self.directory()?;
            if registration_present(&self.marker)?
                || registration_present(&self.plist)?
                || self.loaded(manager)?.is_some()
            {
                return Err("An unowned login agent or profile already exists.".into());
            }
            stopped(&self.record.root)?;
            lock.check()?;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .map_err(|e| e.to_string())?;
            self.directory()?;
            create_file(
                &self.marker,
                &serde_json::to_vec(&self.record.root).map_err(|e| e.to_string())?,
                true,
            )?;
            create_file(
                &self.record.root.join(RECORD),
                &serde_json::to_vec(&self.record).map_err(|e| e.to_string())?,
                true,
            )?;
            create_file(&self.plist, self.job.plist.as_bytes(), true)?;
        }
        self.inactive(manager, lock)?;
        manager.enable(&self.job.label, true)
    }

    fn start(&self, manager: &impl Manager, lock: &PrefixLock) -> Result<(), String> {
        if self.inactive(manager, lock)? {
            manager.start(&self.job.label)
        } else {
            // RunAtLoad starts the process. A second kickstart could replace it.
            manager.bootstrap(&self.plist)
        }
    }

    fn uninstall(&self, manager: &impl Manager, lock: &PrefixLock) -> Result<(), String> {
        self.inactive(manager, lock)?;
        manager.enable(&self.job.label, false)?;
        if self.inactive(manager, lock)? {
            manager.bootout(&self.job.label)?;
        }
        if self.inactive(manager, lock)? {
            return Err("Login agent is still loaded.".into());
        }
        for path in [&self.plist, &self.record.root.join(RECORD), &self.marker] {
            fs::remove_file(path).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub(crate) use platform::*;

#[cfg(target_os = "macos")]
mod platform {
    use super::launchd::Launchd;
    use super::*;
    use crate::standalone::{
        owner_executable_matches, release_hostd, wait_for_retirement, wait_for_upgraded_daemon,
    };
    use std::time::Duration;

    pub(crate) fn installation_prefix() -> Result<PathBuf, String> {
        let release = crate::resolve::release_root().ok_or("Missing installed release.")?;
        let releases = release
            .parent()
            .filter(|dir| dir.ends_with("releases"))
            .ok_or("Expected an installer-managed release.")?;
        canonical_install_path(releases.parent().ok_or("Missing service prefix.")?)
    }

    fn current_host(exe: &Path) -> Result<PathBuf, String> {
        let release = exe
            .parent()
            .and_then(Path::parent)
            .ok_or("Missing current release.")?;
        let physical = fs::canonicalize(release).map_err(|e| e.to_string())?;
        let prefix = release.parent().ok_or("Missing prefix.")?;
        if physical.parent() != Some(prefix.join("releases").as_path())
            || fs::canonicalize(exe).map_err(|e| e.to_string())? != physical.join("bin/poracode")
        {
            return Err("The login agent must use the current installed release.".into());
        }
        release_hostd(&physical)
    }

    pub(crate) fn prepare(root: &Path) -> Result<(PathBuf, PathBuf, PathBuf), String> {
        let prefix = installation_prefix()?;
        let root = canonical_install_path(root)?;
        if root.starts_with(&prefix)
            || prefix.starts_with(&root)
            || registration_present(&prefix.join("service-registration.json"))?
        {
            return Err("Resolve the conflicting service or profile before activation.".into());
        }
        let exe = prefix.join("current/bin/poracode");
        current_host(&exe)?;
        if fs::canonicalize(&exe).map_err(|e| e.to_string())?
            != fs::canonicalize(std::env::current_exe().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?
        {
            return Err("The CLI is outside the current service release.".into());
        }
        let (_, home) = process::account()?;
        if registration_present(&prefix.join(MARKER))? || registration_present(&root.join(RECORD))?
        {
            existing(&root, &exe, &home)?;
        }
        Ok((root, exe, home))
    }

    fn existing(root: &Path, exe: &Path, home: &Path) -> Result<(Agent, Launchd), String> {
        let (uid, selected) = process::account()?;
        if selected != home {
            return Err("The selected account changed.".into());
        }
        let agent = Agent::new(root, exe, home, uid, read_record(root)?.nonce)?;
        agent.verify()?;
        Ok((agent, Launchd(uid)))
    }

    pub(crate) fn inspect_registration(root: &Path) -> Result<bool, String> {
        let (root, exe, home) = prepare(root)?;
        qualify_existing(&root, &exe, &home)?;
        Ok(true)
    }

    pub(crate) fn qualify_existing(root: &Path, exe: &Path, home: &Path) -> Result<(), String> {
        let (agent, manager) = existing(root, exe, home)?;
        agent.loaded(&manager)?;
        Ok(())
    }

    pub(crate) fn qualify_running(
        root: &Path,
        exe: &Path,
        home: &Path,
        pid: u32,
    ) -> Result<(), String> {
        let (agent, manager) = existing(root, exe, home)?;
        let parent = agent
            .loaded(&manager)?
            .ok_or("Login agent is not loaded.")?;
        if !owner_executable_matches(pid, &current_host(exe)?)
            || !process::belongs(pid, parent, exe)
            || status::inspect(root).pid != Some(pid)
        {
            return Err("The running host does not belong to the login agent.".into());
        }
        Ok(())
    }

    pub(crate) fn wait_existing_stopped(
        root: &Path,
        exe: &Path,
        home: &Path,
    ) -> Result<(), String> {
        let (agent, manager) = existing(root, exe, home)?;
        if let Some(pid) = agent.loaded(&manager)?.filter(|pid| *pid != 0) {
            wait_for_retirement(pid, Duration::from_secs(10))?;
            agent.retired(&manager, pid)?;
        }
        stopped(root)
    }

    pub(crate) fn start_existing(
        root: &Path,
        exe: &Path,
        home: &Path,
        lock: &PrefixLock,
    ) -> Result<(), String> {
        current_host(exe)?;
        let (agent, manager) = existing(root, exe, home)?;
        agent.start(&manager, lock)
    }

    fn ready(root: &Path, exe: &Path, home: &Path) -> Result<(), String> {
        wait_for_upgraded_daemon(root, &current_host(exe)?)?;
        qualify_running(
            root,
            exe,
            home,
            status::inspect(root).pid.ok_or("Missing host PID.")?,
        )
    }

    pub(crate) fn restart_running(
        root: &Path,
        exe: &Path,
        home: &Path,
        pid: u32,
        lock: &PrefixLock,
        retire: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        qualify_running(root, exe, home, pid)?;
        lock.check()?;
        retire()?;
        wait_for_retirement(pid, Duration::from_secs(10))?;
        wait_existing_stopped(root, exe, home)?;
        start_existing(root, exe, home, lock)?;
        ready(root, exe, home)
    }

    pub(crate) fn install_and_start(
        root: &Path,
        exe: &Path,
        home: &Path,
        lock: &PrefixLock,
    ) -> Result<(), String> {
        let (agent, manager) = if registration_present(&root.join(RECORD))? {
            existing(root, exe, home)?
        } else {
            let (uid, selected) = process::account()?;
            if selected != home {
                return Err("The selected account changed.".into());
            }
            let nonce = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            (
                Agent::new(root, exe, home, uid, nonce[..48].to_owned())?,
                Launchd(uid),
            )
        };
        current_host(exe)?;
        agent.install(&manager, lock)?;
        agent.start(&manager, lock)?;
        ready(root, exe, home)
    }

    pub(crate) fn uninstall(root: &Path) -> Result<(), String> {
        let lock = PrefixLock::acquire(&installation_prefix()?, "service-uninstall")?;
        let (root, exe, home) = prepare(root)?;
        let (agent, manager) = existing(&root, &exe, &home)?;
        agent.uninstall(&manager, &lock)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    struct Fixture {
        state: RefCell<Value>,
        calls: RefCell<Vec<&'static str>>,
    }

    impl Manager for Fixture {
        fn query(&self, _: &str) -> Result<Value, String> {
            Ok(self.state.borrow().clone())
        }
        fn bootstrap(&self, plist: &Path) -> Result<(), String> {
            assert!(plist.is_file());
            self.calls.borrow_mut().push("bootstrap");
            Ok(())
        }
        fn start(&self, _: &str) -> Result<(), String> {
            self.calls.borrow_mut().push("kickstart");
            Ok(())
        }
        fn enable(&self, _: &str, enabled: bool) -> Result<(), String> {
            self.calls
                .borrow_mut()
                .push(if enabled { "enable" } else { "disable" });
            Ok(())
        }
        fn bootout(&self, _: &str) -> Result<(), String> {
            self.calls.borrow_mut().push("bootout");
            *self.state.borrow_mut() = json!({"version":1,"job":null});
            Ok(())
        }
    }

    fn fixture(home: &Path) -> Result<(Agent, Fixture, PrefixLock), String> {
        let home = canonical_install_path(home)?;
        let root = home.join("profile custom");
        let prefix = home.join("install");
        fs::create_dir(&prefix)
            .and_then(|_| fs::create_dir(&root))
            .map_err(|e| e.to_string())?;
        let lock = PrefixLock::acquire(&prefix, "service-up")?;
        let uid = fs::metadata(&home).map_err(|e| e.to_string())?.uid();
        let agent = Agent::new(
            &root,
            &prefix.join("current/bin/poracode"),
            &home,
            if uid == 0 { 501 } else { uid },
            "a".repeat(48),
        )?;
        let manager = Fixture {
            state: RefCell::new(json!({"version":1,"job":null})),
            calls: RefCell::default(),
        };
        Ok((agent, manager, lock))
    }

    fn loaded(agent: &Agent, pid: u32) -> Value {
        json!({"version":1,"job":{"label":agent.job.label,"program":"/usr/bin/env",
            "arguments":agent.job.arguments,"pid":pid,"session":"Aqua","lastExitStatus":0,"onDemand":true}})
    }

    #[test]
    fn install_is_separate_from_start_and_uninstall_refuses_a_live_job()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let (agent, manager, lock) = fixture(dir.path())?;
        agent.install(&manager, &lock)?;
        assert_eq!(*manager.calls.borrow(), ["enable"]);
        agent.start(&manager, &lock)?;
        *manager.state.borrow_mut() = loaded(&agent, 77);
        assert!(agent.uninstall(&manager, &lock).is_err());
        assert!(agent.retired(&manager, 76).is_err());
        assert!(agent.start(&manager, &lock).is_err());
        *manager.state.borrow_mut() = loaded(&agent, 0);
        agent.retired(&manager, 77)?;
        agent.start(&manager, &lock)?;
        agent.uninstall(&manager, &lock)?;
        assert_eq!(
            *manager.calls.borrow(),
            ["enable", "bootstrap", "kickstart", "disable", "bootout"]
        );
        assert!(!agent.plist.exists() && !agent.marker.exists());
        assert!(!agent.record.root.join(RECORD).exists());
        assert!(agent.record.root.is_dir());
        Ok(())
    }

    #[test]
    fn foreign_loaded_job_modified_plist_and_lost_lock_prevent_effects()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let (agent, manager, lock) = fixture(dir.path())?;
        *manager.state.borrow_mut() = loaded(&agent, 0);
        assert!(agent.install(&manager, &lock).is_err());
        assert!(!agent.marker.exists());
        *manager.state.borrow_mut() = json!({"version":1,"job":null});
        agent.install(&manager, &lock)?;
        let mut foreign = loaded(&agent, 0);
        foreign["job"]["arguments"][7] = json!("changed");
        *manager.state.borrow_mut() = foreign;
        assert!(agent.uninstall(&manager, &lock).is_err());
        *manager.state.borrow_mut() = loaded(&agent, 0);
        fs::write(&agent.plist, "foreign")?;
        assert!(agent.start(&manager, &lock).is_err());
        fs::write(&agent.plist, &agent.job.plist)?;
        fs::write(dir.path().join("install/upgrade.lock"), "foreign")?;
        assert!(agent.uninstall(&manager, &lock).is_err());
        assert_eq!(*manager.calls.borrow(), ["enable"]);
        Ok(())
    }
}
