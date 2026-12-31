//! The real executor under a host that keeps running.

use super::*;
use poracode_hostd::native_supervisor::execd_client::{
    ExecdClient, ExecdExecutionHandle, ExecdStartParams, ExecutionCallbacks, StartMode,
};
use poracode_hostd::ownership::{DataFence, OwnerLease};
use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(60);

/// `PORACODE_TEST_EXECD_V6`, or the executor cargo built for this test's
/// profile. CI must have one; a local run without it says so and checks nothing.
pub(super) fn executor() -> Option<PathBuf> {
    let name = format!("poracode-execd{}", std::env::consts::EXE_SUFFIX);
    let binary = match std::env::var_os("PORACODE_TEST_EXECD_V6") {
        Some(path) => Some(PathBuf::from(path)),
        // The test sits a few directories below `target/<profile>`, how many
        // depends on the cargo build layout.
        None => std::env::current_exe().ok().and_then(|test| {
            test.ancestors()
                .skip(1)
                .take(6)
                .map(|directory| directory.join(&name))
                .find(|candidate| candidate.is_file())
        }),
    };
    if let Some(binary) = binary.filter(|binary| binary.is_file()) {
        return Some(binary);
    }
    assert!(
        std::env::var_os("CI").is_none(),
        "CI must build poracode-execd before this test"
    );
    eprintln!("NOT RUN: build poracode-execd or set PORACODE_TEST_EXECD_V6");
    None
}

struct Host {
    client: ExecdClient,
    db: Arc<EmbeddedDb>,
    _fence: DataFence,
    _lease: OwnerLease,
    temp: tempfile::TempDir,
}

impl Host {
    fn start(binary: PathBuf) -> Result<Self, String> {
        Self::start_in(binary, tempfile::tempdir().map_err(|e| e.to_string())?)
    }

    fn start_in(binary: PathBuf, temp: tempfile::TempDir) -> Result<Self, String> {
        let root = temp.path();
        let database = root.join("state.sqlite");
        let lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
        let fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let client = managed_client(
            Some(binary),
            &db,
            &database,
            root,
            lease.custody(),
            fence.environment_write_permit(),
        )?;
        Ok(Self {
            client,
            db,
            _fence: fence,
            _lease: lease,
            temp,
        })
    }

    fn root(&self) -> &Path {
        self.temp.path()
    }

    /// Starts a process that runs until [`Host::finish`].
    fn launch(
        &self,
        scope: &str,
        cwd: &Path,
    ) -> Result<(Arc<ExecdExecutionHandle>, Receiver<Option<i32>>), String> {
        let fixture = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut start = ExecdStartParams::new(
            scope,
            fixture.to_str().ok_or(CONFLICT)?,
            cwd.to_str().ok_or(CONFLICT)?,
        );
        start.args = vec![
            "--exact".into(),
            "execd_recovery::tests::takeover_child".into(),
        ];
        start
            .env
            .insert("PORACODE_TEST_TAKEOVER_CHILD".into(), "1".into());
        start.mode = StartMode::Pipe;
        let (exit_tx, exit_rx) = channel();
        let handle = self.client.open_execution(
            start,
            ExecutionCallbacks::new(
                |_| {},
                move |code| {
                    let _ = exit_tx.send(code);
                },
            ),
        )?;
        Ok((handle, exit_rx))
    }

    fn finish(&self) -> Result<(), String> {
        std::fs::write(self.root().join("finish"), []).map_err(|e| e.to_string())
    }

    fn journal<T: rusqlite::types::FromSql>(&self, query: &str) -> Result<T, String> {
        connect(&self.root().join("execution-custody.sqlite"), false)?
            .query_row(query, [], |row| row.get(0))
            .map_err(|e| e.to_string())
    }

    fn stop(self) -> Result<(), String> {
        self.client.clean_shutdown()?;
        self.into_root();
        Ok(())
    }

    /// Ends the host and keeps its data for the next one.
    fn into_root(self) -> tempfile::TempDir {
        drop(self.client);
        self.db.clean_shutdown();
        self.temp
    }
}

/// Kills exactly the executor this test's own journal records.
fn kill(pid: u32) -> Result<(), String> {
    let mut command = if cfg!(windows) {
        let mut command = std::process::Command::new("taskkill");
        command.args(["/F", "/PID"]);
        command
    } else {
        let mut command = std::process::Command::new("kill");
        command.arg("-KILL");
        command
    };
    let output = command
        .arg(pid.to_string())
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    Ok(())
}

#[test]
fn a_killed_executor_is_replaced_by_the_next_launch() -> Result<(), String> {
    let Some(binary) = executor() else {
        return Ok(());
    };
    let host = Host::start(binary)?;
    let (first, first_exit) = host.launch("codex:loss", host.root())?;
    assert!(!host.client.thread_scopes_clear("loss"));
    assert_eq!(
        host.journal::<i64>("SELECT COUNT(*) FROM executor_instances")?,
        1
    );
    let pid = host.journal::<u32>("SELECT pid FROM executor_instances")?;

    kill(pid)?;
    assert_eq!(first_exit.recv_timeout(WAIT), Ok(None));
    assert!(!host.client.is_execd_connected());
    assert_eq!(first.close(), Ok(false));
    assert_eq!(
        host.journal::<String>("SELECT state FROM execution_claims WHERE scope_key='codex:loss'")?,
        "reconciling"
    );

    let (second, second_exit) = host.launch("codex:after-loss", host.root())?;
    assert!(host.client.is_execd_connected());
    #[cfg(target_os = "linux")]
    assert!(!Path::new(&format!("/proc/{pid}")).exists(), "unreaped");
    host.finish()?;
    assert_eq!(second_exit.recv_timeout(WAIT), Ok(Some(0)));
    assert_eq!(second.close(), Ok(true));
    assert_eq!(
        host.journal::<i64>("SELECT root_epoch FROM execution_authority")?,
        2
    );
    // On Windows the dead executor's kill-on-close job took its processes along,
    // and the new one proves it. Elsewhere it cannot, so custody keeps that one
    // scope, as it does after a host restart.
    if cfg!(windows) {
        assert_eq!(first.close(), Ok(true));
        assert!(host.client.thread_scopes_clear("loss"));
        let (again, again_exit) = host.launch("codex:loss", host.root())?;
        assert_eq!(again_exit.recv_timeout(WAIT), Ok(Some(0)));
        assert_eq!(again.close(), Ok(true));
    } else {
        assert!(!host.client.thread_scopes_clear("loss"));
        assert_eq!(first.close(), Ok(false));
        assert_eq!(
            host.launch("codex:loss", host.root()).map(|_| ()),
            Err("error: Execution scope is already claimed".to_owned())
        );
    }
    drop((first, second));
    host.stop()
}

/// `blocked_before`: an older build already gave up on this thread, in the
/// executor's store and in the host's journal.
#[cfg(windows)]
fn restart_after_a_killed_executor(blocked_before: bool) -> Result<(), String> {
    let Some(binary) = executor() else {
        return Ok(());
    };
    let host = Host::start(binary.clone())?;
    let (first, first_exit) = host.launch("codex:loss", host.root())?;
    kill(host.journal::<u32>("SELECT pid FROM executor_instances")?)?;
    assert_eq!(first_exit.recv_timeout(WAIT), Ok(None));
    drop(first);
    let temp = host.into_root();
    if blocked_before {
        for (path, sql) in [
            (
                "execd-state/custody.sqlite3",
                "UPDATE executions SET state='unresolved'",
            ),
            (
                "execution-custody.sqlite",
                "UPDATE execution_claims SET state='unresolved'",
            ),
        ] {
            let db =
                rusqlite::Connection::open(temp.path().join(path)).map_err(|e| e.to_string())?;
            assert_eq!(db.execute(sql, []).map_err(|e| e.to_string())?, 1);
        }
    }

    let host = Host::start_in(binary, temp)?;
    assert!(host.client.thread_scopes_clear("loss"));
    host.finish()?;
    let (again, again_exit) = host.launch("codex:loss", host.root())?;
    assert_eq!(again_exit.recv_timeout(WAIT), Ok(Some(0)));
    assert_eq!(again.close(), Ok(true));
    drop(again);
    host.stop()
}

#[cfg(windows)]
#[test]
fn a_restarted_host_frees_threads_of_a_killed_executor() -> Result<(), String> {
    restart_after_a_killed_executor(false)
}

#[cfg(windows)]
#[test]
fn a_restarted_host_frees_threads_an_older_build_left_blocked() -> Result<(), String> {
    restart_after_a_killed_executor(true)
}

/// A connection can fail while the executor lives, as after a protocol error.
/// Another controller taking over closes this one in the same way.
#[test]
fn a_live_executor_is_reconnected_and_proves_the_old_execution_gone() -> Result<(), String> {
    let Some(binary) = executor() else {
        return Ok(());
    };
    let host = Host::start(binary.clone())?;
    let (first, first_exit) = host.launch("codex:loss", host.root())?;

    let mut config = ExecdClientConfig::new(host.root().join("execd-state"));
    config.execd_binary = Some(binary);
    configure(
        &mut config,
        &host.db,
        &host.root().join("state.sqlite"),
        host.root(),
        host._lease.custody(),
        host._fence.environment_write_permit(),
    )?;
    let intruder = ExecdClient::new(config)?;
    assert_eq!(first_exit.recv_timeout(WAIT), Ok(None));
    assert!(!host.client.is_execd_connected());

    let (second, second_exit) = host.launch("codex:after-loss", host.root())?;
    assert!(host.client.is_execd_connected());
    drop(intruder);
    host.finish()?;
    assert_eq!(second_exit.recv_timeout(WAIT), Ok(Some(0)));
    assert_eq!(second.close(), Ok(true));
    // The executor still holds the old job, so it can prove that one retired.
    let deadline = std::time::Instant::now() + WAIT;
    while first.close() != Ok(true) {
        assert!(std::time::Instant::now() < deadline, "never proven retired");
        std::thread::sleep(Duration::from_millis(20));
        host.client.recover_lost_connection()?;
    }
    assert!(host.client.thread_scopes_clear("loss"));
    let (again, again_exit) = host.launch("codex:loss", host.root())?;
    assert_eq!(again_exit.recv_timeout(WAIT), Ok(Some(0)));
    assert_eq!(again.close(), Ok(true));
    // One executor throughout.
    assert_eq!(
        host.journal::<i64>("SELECT COUNT(*) FROM executor_instances")?,
        1
    );
    drop((first, second, again));
    host.stop()
}

#[cfg(windows)]
#[test]
fn a_launch_in_a_missing_folder_fails_alone() -> Result<(), String> {
    let Some(binary) = executor() else {
        return Ok(());
    };
    let host = Host::start(binary)?;
    let (running, running_exit) = host.launch("codex:running", host.root())?;

    let missing = host.root().join("missing");
    assert!(host.launch("codex:missing", &missing).is_err());

    assert!(host.client.is_execd_connected());
    assert!(!host.client.thread_scopes_clear("running"));
    assert_eq!(
        running_exit.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Empty)
    );
    host.finish()?;
    assert_eq!(running_exit.recv_timeout(WAIT), Ok(Some(0)));
    assert_eq!(running.close(), Ok(true));
    // The same connection and custody epoch served it throughout.
    assert_eq!(
        host.journal::<i64>("SELECT root_epoch FROM execution_authority")?,
        1
    );
    drop(running);
    host.stop()
}

#[test]
fn retire_non_terminal_orphans_clears_pipe_scope_without_waiting_for_orphan_lease()
-> Result<(), String> {
    let Some(binary) = executor() else {
        return Ok(());
    };
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let root = temp.path().to_path_buf();
    let database = root.join("state.sqlite");
    let pid = {
        let lease = OwnerLease::acquire(&root).map_err(|e| e.to_string())?;
        let fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let client = managed_client(
            Some(binary.clone()),
            &db,
            &database,
            &root,
            lease.custody(),
            fence.environment_write_permit(),
        )?;
        let fixture = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut start = ExecdStartParams::new(
            "pi:worker-orphan",
            fixture.to_str().ok_or(CONFLICT)?,
            root.to_str().ok_or(CONFLICT)?,
        );
        start.args = vec![
            "--exact".into(),
            "execd_recovery::tests::takeover_child".into(),
        ];
        start
            .env
            .insert("PORACODE_TEST_TAKEOVER_CHILD".into(), "1".into());
        start.mode = StartMode::Pipe;
        let handle = client.open_execution(start, ExecutionCallbacks::new(|_| {}, |_| {}))?;
        let pid = handle.pid().ok_or("missing orphan pid")?;
        // Simulate abrupt host exit without closing the live pipe execution.
        std::mem::forget(handle);
        std::mem::forget(client);
        pid
    };
    let _ = pid;

    let host = Host::start_in(binary, temp)?;
    assert!(!host.client.thread_scopes_clear("worker-orphan"));
    let started = std::time::Instant::now();
    host.client.retire_non_terminal_orphans();
    assert!(
        host.client
            .reconcile_thread_scopes("worker-orphan", Duration::from_secs(10)),
        "non-terminal orphan scope must clear immediately via orphan-reconcile-v1"
    );
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "must not wait out the 30s orphan lease"
    );
    assert!(host.client.thread_scopes_clear("worker-orphan"));
    assert_eq!(
        host.journal::<i64>("SELECT COUNT(*) FROM execution_claims WHERE state <> 'retired'")?,
        0
    );

    // Resuming the same thread scope launches cleanly with no double-execution conflict.
    let (resumed, resumed_exit) = host.launch("pi:worker-orphan", host.root())?;
    host.finish()?;
    assert_eq!(resumed_exit.recv_timeout(WAIT), Ok(Some(0)));
    assert_eq!(resumed.close(), Ok(true));
    drop(resumed);
    host.stop()
}
