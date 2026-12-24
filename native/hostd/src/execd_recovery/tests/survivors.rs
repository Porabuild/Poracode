//! The real executor across a host that is killed: its terminals are attached
//! again, or their last output collected, by the next host.
//!
//! The first host is a child test process so that it can die without any
//! shutdown. The terminal it runs is another child test.

use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use poracode_hostd::events::EventBus;
use poracode_hostd::native_supervisor::NativeSupervisor;
use poracode_hostd::native_supervisor::execd_client::ExecdClient;
use poracode_hostd::ownership::{DataFence, OwnerLease};
use poracode_hostd::scrollback::FlushWorkerHandle;
use poracode_supervisor::SupervisorSessionRegistry;
use std::io::{BufRead, Write};
use std::time::{Duration, Instant};

const ROOT: &str = "PORACODE_TEST_SURVIVOR_ROOT";
const THREADS: &str = "PORACODE_TEST_SURVIVOR_THREADS";
const NAME: &str = "PORACODE_TEST_SURVIVOR_NAME";
const LINES: usize = 60;
const WAIT: Duration = Duration::from_secs(60);

fn until(what: &str, mut done: impl FnMut() -> bool) -> Result<(), String> {
    let deadline = Instant::now() + WAIT;
    while !done() {
        if Instant::now() > deadline {
            return Err(format!("timed out waiting for {what}"));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

fn heartbeat(root: &Path, thread: &str) -> String {
    std::fs::read_to_string(root.join(format!("alive-{thread}"))).unwrap_or_default()
}

/// The terminal process stopped updating its file for two seconds.
fn wait_for_exit(root: &Path, thread: &str) -> Result<(), String> {
    let mut last = (heartbeat(root, thread), Instant::now());
    until("the terminal process to end", || {
        let now = heartbeat(root, thread);
        if now != last.0 {
            last = (now, Instant::now());
        }
        last.1.elapsed() > Duration::from_secs(2)
    })
}

struct Host {
    supervisor: NativeSupervisor,
    execd: Arc<ExecdClient>,
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    root: PathBuf,
    _worker: FlushWorkerHandle,
    _fence: DataFence,
    _lease: OwnerLease,
}

impl Host {
    /// Starts up in the order the host does, without attaching yet.
    fn boot(binary: PathBuf, root: &Path) -> Result<Self, String> {
        let database = root.join("state.sqlite");
        let lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
        let fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let execd = Arc::new(managed_client(
            Some(binary),
            &db,
            &database,
            root,
            lease.custody(),
            fence.environment_write_permit(),
        )?);
        let events = Arc::new(EventBus::new());
        crate::reconcile_startup_threads(&db, &execd, &events)?;
        let scrollback = crate::build_scrollback_with_execd_acks(&db, Some(&execd));
        let worker = scrollback.spawn_flush_worker();
        let supervisor = NativeSupervisor::with_components(
            root.to_owned(),
            Arc::clone(&db),
            Arc::clone(&events),
            scrollback,
            Arc::new(SupervisorSessionRegistry::new()),
            Arc::clone(&execd),
            None,
        );
        supervisor.set_skill_home(root.join("home"));
        Ok(Self {
            supervisor,
            execd,
            db,
            events,
            root: root.to_owned(),
            _worker: worker,
            _fence: fence,
            _lease: lease,
        })
    }

    fn recover(&self) {
        self.supervisor
            .thread_sessions()
            .recover_surviving_terminals();
    }

    fn call(&self, method: &str, payload: Value) -> Result<Value, String> {
        self.supervisor
            .try_dispatch(method, &payload)
            .ok_or_else(|| format!("{method} is not handled"))?
    }

    fn thread_row(&self, thread: &str, archived: bool) -> Result<(), String> {
        self.db.upsert_thread(
            &json!({"id":thread,"projectId":"p","title":thread,"agentKind":"test-agent",
                "config":{},"status":"idle","attention":"none","presentationMode":"terminal",
                "archived":archived,"createdAt":"2026-01-01T00:00:00.000Z",
                "updatedAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &self.events,
        )?;
        Ok(())
    }

    fn start_terminal(&self, thread: &str) -> Result<(), String> {
        let location = json!({"kind": if cfg!(windows) { "windows" } else { "posix" },
            "path": self.root});
        self.db.upsert_project(
            &json!({"id":"p","name":"Project","location":location,
                "createdAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &self.events,
        )?;
        self.thread_row(thread, false)?;
        let fixture = std::env::current_exe().map_err(|e| e.to_string())?;
        self.call(
            "startThread",
            json!({"threadId":thread,"agentKind":"test-agent","config":{},
                "projectLocation":location,"presentationMode":"terminal",
                "initialSize":{"cols":120,"rows":30},
                "commandOverride":fixture,
                "argsOverride":["--exact","execd_recovery::tests::survivors::terminal_child",
                    "--ignored","--nocapture","--test-threads=1"],
                "env":{ROOT:self.root,NAME:thread}}),
        )?;
        Ok(())
    }

    /// The saved transcript without terminal control sequences.
    fn saved(&self, thread: &str) -> String {
        let Ok(row) = self
            .db
            .execute_op("read_terminal_baseline", &json!({ "threadId": thread }))
        else {
            return String::new();
        };
        let bytes = STANDARD
            .decode(row["utf16le"].as_str().unwrap_or_default())
            .unwrap_or_default();
        let units: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        plain(&String::from_utf16_lossy(&units))
    }

    fn session_status(&self, thread: &str) -> Option<String> {
        let snapshots = self.call("getThreadSnapshots", json!({})).ok()?;
        snapshots
            .as_array()?
            .iter()
            .find(|snapshot| snapshot["threadId"] == thread)
            .and_then(|snapshot| snapshot["status"].as_str())
            .map(str::to_owned)
    }

    fn row(&self, thread: &str) -> Result<Value, String> {
        self.db
            .execute_op("read_thread", &json!({ "id": thread }))
            .map_err(|e| e.message)
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.execd.clean_shutdown();
        self.db.clean_shutdown();
    }
}

fn plain(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('[') => {
                let _ = chars.find(|c| ('\u{40}'..='\u{7e}').contains(c));
            }
            Some(']') => {
                let _ = chars.find(|c| matches!(c, '\u{7}' | '\\'));
            }
            _ => {}
        }
    }
    out
}

/// The numbers of the printed lines, in the order they were saved.
fn line_numbers(saved: &str) -> Vec<usize> {
    saved
        .split("<<")
        .skip(1)
        .filter_map(|part| part.split_once(">>€")?.0.parse().ok())
        .collect()
}

/// Runs a host that starts these terminals, or with none named attaches the
/// surviving one, then kills it.
fn crashed_host(binary: &Path, root: &Path, threads: &str) -> Result<(), String> {
    let _ = std::fs::remove_file(root.join("host-ready"));
    let log = std::fs::File::create(root.join("first-host.log")).map_err(|e| e.to_string())?;
    let mut child = std::process::Command::new(std::env::current_exe().map_err(|e| e.to_string())?)
        .args([
            "execd_recovery::tests::survivors::first_host",
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(ROOT, root)
        .env(THREADS, threads)
        .env("PORACODE_TEST_EXECD_V6", binary)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(log)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut failed = None;
    let ready = until("the first host", || {
        failed = child.try_wait().ok().flatten();
        failed.is_some() || root.join("host-ready").exists()
    });
    // The crash: no close, no shutdown, the connection simply ends.
    let _ = child.kill();
    let _ = child.wait();
    ready?;
    match failed {
        Some(status) => Err(format!(
            "the first host ended early ({status}): {}",
            std::fs::read_to_string(root.join("first-host.log")).unwrap_or_default()
        )),
        None => Ok(()),
    }
}

#[test]
#[ignore = "the host that the survivor tests kill"]
fn first_host() -> Result<(), String> {
    let (Some(root), Ok(threads), Some(binary)) = (
        std::env::var_os(ROOT),
        std::env::var(THREADS),
        std::env::var_os("PORACODE_TEST_EXECD_V6"),
    ) else {
        return Ok(());
    };
    let host = Host::boot(PathBuf::from(binary), Path::new(&root))?;
    if threads.is_empty() {
        host.recover();
        if host.session_status("t").is_none() {
            return Err("the terminal was not attached".into());
        }
    } else {
        for thread in threads.split(',') {
            host.start_terminal(thread)?;
        }
        for thread in threads.split(',') {
            until("saved output", || {
                line_numbers(&host.saved(thread)).len() >= 3
            })?;
        }
    }
    std::fs::write(host.root.join("host-ready"), []).map_err(|e| e.to_string())?;
    std::thread::sleep(WAIT);
    Err("the first host was not killed".into())
}

#[test]
#[ignore = "runs in a terminal for the survivor tests"]
fn terminal_child() -> Result<(), String> {
    let (Some(root), Ok(name)) = (std::env::var_os(ROOT), std::env::var(NAME)) else {
        return Ok(());
    };
    let root = PathBuf::from(root);
    std::thread::spawn(|| {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if line.contains("ping") {
                let _ = writeln!(std::io::stdout(), "echo:ping");
            }
        }
    });
    let started = Instant::now();
    let mut ticks = 0usize;
    while started.elapsed() < WAIT + WAIT {
        ticks += 1;
        let mut out = std::io::stdout();
        if ticks <= LINES {
            let _ = writeln!(out, "<<{ticks:04}>>€");
        }
        let _ = std::fs::write(root.join(format!("alive-{name}")), ticks.to_string());
        if root.join("finish").exists() {
            let _ = writeln!(out, "<<done>>");
            let _ = out.flush();
            std::process::exit(0);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    std::process::exit(1);
}

#[test]
fn a_surviving_terminal_is_attached_where_its_saved_output_ends() -> Result<(), String> {
    let Some(binary) = super::loss::executor() else {
        return Ok(());
    };
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    crashed_host(&binary, temp.path(), "t")?;
    // Output nobody is connected to receive.
    std::thread::sleep(Duration::from_secs(1));

    let host = Host::boot(binary, temp.path())?;
    let before = line_numbers(&host.saved("t"));
    assert!(before.len() < LINES, "the host died too late: {before:?}");
    host.recover();

    assert!(
        matches!(
            host.session_status("t").as_deref(),
            Some("idle" | "working")
        ),
        "not attached"
    );
    // Startup had filed the thread as blocked by custody; none of that stays.
    let row = host.row("t")?;
    assert_ne!(row["status"], "error");
    assert!(
        row["errorMessage"].as_str().unwrap_or_default().is_empty(),
        "{row}"
    );
    assert!(row["interruptedTurn"].is_null(), "{row}");
    until("the replayed and live output", || {
        line_numbers(&host.saved("t")).len() >= LINES
    })?;
    host.call("writeTerminal", json!({"threadId":"t","data":"ping\r"}))?;
    until("the reply to input", || {
        host.saved("t").contains("echo:ping")
    })?;
    assert_eq!(
        line_numbers(&host.saved("t")),
        (1..=LINES).collect::<Vec<_>>()
    );
    let live = host.call("readTerminalSnapshot", json!({"threadId":"t"}))?;
    let live = plain(live["data"].as_str().unwrap_or_default());
    assert_eq!(line_numbers(&live), (1..=LINES).collect::<Vec<_>>());

    let closed = host.call("closeThreadConfirmed", json!({"threadId":"t"}))?;
    assert_eq!(closed["confirmed"], true);
    Ok(())
}

#[test]
fn a_terminal_survives_a_second_crash() -> Result<(), String> {
    let Some(binary) = super::loss::executor() else {
        return Ok(());
    };
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    crashed_host(&binary, temp.path(), "t")?;
    crashed_host(&binary, temp.path(), "")?;

    let host = Host::boot(binary, temp.path())?;
    host.recover();
    assert!(host.session_status("t").is_some(), "not attached");
    host.call("writeTerminal", json!({"threadId":"t","data":"ping\r"}))?;
    until("the reply to input", || {
        line_numbers(&host.saved("t")).len() >= LINES && host.saved("t").contains("echo:ping")
    })?;
    assert_eq!(
        line_numbers(&host.saved("t")),
        (1..=LINES).collect::<Vec<_>>()
    );
    let closed = host.call("closeThreadConfirmed", json!({"threadId":"t"}))?;
    assert_eq!(closed["confirmed"], true);
    Ok(())
}

#[test]
fn the_last_output_of_a_terminal_that_ended_is_collected_once() -> Result<(), String> {
    let Some(binary) = super::loss::executor() else {
        return Ok(());
    };
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    crashed_host(&binary, temp.path(), "t")?;
    std::fs::write(temp.path().join("finish"), []).map_err(|e| e.to_string())?;
    wait_for_exit(temp.path(), "t")?;

    let saved = {
        let host = Host::boot(binary.clone(), temp.path())?;
        assert!(!host.saved("t").contains("<<done>>"));
        host.recover();
        assert_eq!(host.session_status("t"), None);
        assert_eq!(host.row("t")?["status"], "inactive");
        let saved = host.saved("t");
        assert_eq!(saved.matches("<<done>>").count(), 1, "{saved}");
        let lines = line_numbers(&saved);
        assert_eq!(lines, (1..=lines.len()).collect::<Vec<_>>());
        saved
    };
    let host = Host::boot(binary, temp.path())?;
    assert!(host.execd.survivors().is_empty(), "the record was kept");
    host.recover();
    assert_eq!(host.saved("t"), saved);
    assert_eq!(host.row("t")?["status"], "inactive");
    Ok(())
}

#[test]
fn a_terminal_that_differs_from_its_claim_is_left_to_expire() -> Result<(), String> {
    let Some(binary) = super::loss::executor() else {
        return Ok(());
    };
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    crashed_host(&binary, temp.path(), "t")?;

    let host = Host::boot(binary, temp.path())?;
    let changed = connect(&temp.path().join("execution-custody.sqlite"), true)?
        .execute("UPDATE execution_claims SET os_pid=os_pid+1", [])
        .map_err(|e| e.to_string())?;
    assert_eq!(changed, 1);
    host.recover();

    assert_eq!(host.session_status("t"), None);
    assert_eq!(host.execd.survivors().len(), 1);
    wait_for_exit(temp.path(), "t")
}

#[test]
fn terminals_of_deleted_and_archived_threads_are_ended_not_attached() -> Result<(), String> {
    let Some(binary) = super::loss::executor() else {
        return Ok(());
    };
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    crashed_host(&binary, temp.path(), "deleted,archived")?;

    let host = Host::boot(binary, temp.path())?;
    host.db.delete_thread("deleted", &host.events)?;
    host.thread_row("archived", true)?;
    host.recover();

    assert_eq!(host.session_status("deleted"), None);
    assert_eq!(host.session_status("archived"), None);
    wait_for_exit(temp.path(), "deleted")?;
    wait_for_exit(temp.path(), "archived")
}
