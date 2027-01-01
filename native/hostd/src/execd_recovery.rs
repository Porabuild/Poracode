use poracode_hostd::db::EmbeddedDb;
use poracode_hostd::native_supervisor::execd_client::{
    ExecdClient, ExecdClientConfig, ExecdRecovery,
};
use poracode_hostd::ownership::{CustodyGuard, EnvironmentWritePermit};
use rusqlite::{Connection, OpenFlags, params};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use uuid::Uuid;

const CONFLICT: &str =
    "Managed executor custody does not match the owned profile. Recovery required.";

struct Journal {
    session: poracode_hostdb_writer::writer::custody::ManagedCustodySession,
    root: PathBuf,
    permit: EnvironmentWritePermit,
    path: PathBuf,
    binding: PathBuf,
    migration: String,
    authority: Value,
}

impl std::fmt::Debug for Journal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Journal").finish_non_exhaustive()
    }
}

fn regular(path: &Path) -> Result<bool, String> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        _ => Err(CONFLICT.into()),
    }
}

fn connect(path: &Path, write: bool) -> Result<Connection, String> {
    #[cfg(target_os = "macos")]
    let path = &poracode_hostd::ownership::sqlite_system_path(path).map_err(|e| e.to_string())?;
    if !regular(path)? {
        return Err(CONFLICT.into());
    }
    let mode = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    Connection::open_with_flags(path, mode | OpenFlags::SQLITE_OPEN_NOFOLLOW)
        .map_err(|error| error.to_string())
}

impl Journal {
    fn execute(&self, key: &str, action: &str, mut input: Value) -> Result<Value, String> {
        let _owned = self.permit.acquire(&self.root).ok_or(CONFLICT)?;
        if !regular(&self.path)?
            || !regular(&self.binding)?
            || ["rootId", "rootEpoch", "authorityInstanceId"]
                .iter()
                .any(|&field| input["authority"][field] != self.authority[field])
        {
            return Err(CONFLICT.into());
        }
        input["authority"] = self.authority.clone();
        input["path"] = json!(self.path);
        input[key] = json!(action);
        match key {
            "action" => self.session.commit(&input),
            "query" => self.session.read(&input),
            _ => return Err(CONFLICT.into()),
        }
        .map_err(|e| e.to_string())
    }
}

impl ExecdRecovery for Journal {
    fn migration_id(&self) -> &str {
        &self.migration
    }

    fn bind_store(&self, store_id: &str) -> Result<(), String> {
        let _owned = self.permit.acquire(&self.root).ok_or(CONFLICT)?;
        Uuid::parse_str(store_id).map_err(|_| CONFLICT)?;
        let conn = connect(&self.binding, true)?;
        let changed = conn.execute("UPDATE binding SET store_id=?1 WHERE id=1 AND migration=?2 AND writer_root=?3 AND epoch=?4 AND (store_id IS NULL OR store_id=?1)",
            params![store_id, self.migration, self.authority["rootId"].as_str(), self.authority["rootEpoch"].as_i64()])
            .map_err(|e| e.to_string())?;
        if changed != 1 {
            return Err(CONFLICT.into());
        }
        Ok(())
    }

    fn commit(&self, action: &str, payload: Value) -> Result<Value, String> {
        self.execute("action", action, payload)
    }

    fn read(&self, action: &str, payload: Value) -> Result<Value, String> {
        self.execute("query", action, payload)
    }
}

fn legacy_store(store: &Path) -> Result<Connection, String> {
    let executor = connect(store, false)?;
    let version: i64 = executor
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|_| CONFLICT)?;
    let app: i64 = executor
        .pragma_query_value(None, "application_id", |r| r.get(0))
        .map_err(|_| CONFLICT)?;
    if version != 5 || app != 1346721860 {
        return Err(CONFLICT.into());
    }
    Ok(executor)
}

// Before managed recovery the desktop could start a v5 executor with a random
// root, independently of the v6 writer. Keep its entire directory (including
// rollback journal) only when it never accepted work. A live executor holds an
// exclusive SQLite lock, so the read fails closed. The profile fence spans
// inspection and rename. A crash after rename leaves an unused writer alone.
fn archive_unused_store(state_dir: &Path) -> Result<(), String> {
    let executor = legacy_store(&state_dir.join("custody.sqlite3"))?;
    let integrity: String = executor
        .pragma_query_value(None, "quick_check", |r| r.get(0))
        .map_err(|_| CONFLICT)?;
    let unused: bool = executor
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM state s JOIN instances i ON i.id=s.incarnation_instance
         WHERE s.id=1 AND s.highest_epoch=1 AND s.highest_incarnation=1 AND s.highest_seq=0
         AND s.admitted_count=0 AND s.readoption_count=0 AND s.saturated=0)
         AND (SELECT count(*) FROM instances)=1
         AND NOT EXISTS(SELECT 1 FROM executions) AND NOT EXISTS(SELECT 1 FROM readoptions)",
            [],
            |r| r.get(0),
        )
        .map_err(|_| CONFLICT)?;
    if integrity != "ok" || !unused {
        return Err(CONFLICT.into());
    }
    drop(executor);
    let archive = state_dir.with_file_name(format!("execd-state.legacy-{}", Uuid::new_v4()));
    std::fs::rename(state_dir, archive).map_err(|e| e.to_string())
}

fn legacy_witness(path: &Path, store: &Path) -> Result<(String, i64, Option<String>), String> {
    let reader = connect(path, false)?;
    if poracode_hostdb_writer::writer::custody::validate_offline_snapshot(&reader)? != 6 {
        return Err(CONFLICT.into());
    }
    // Keep the existing writer root and epoch even if no executor was ever
    // provisioned. Any history still requires the authenticated store below.
    let unused: bool = reader
        .query_row(
            "SELECT highest_assigned=0 AND NOT EXISTS(SELECT 1 FROM execution_claims)
         AND NOT EXISTS(SELECT 1 FROM execution_operations)
         AND NOT EXISTS(SELECT 1 FROM executor_instances)
         AND NOT EXISTS(SELECT 1 FROM executor_provisions)
         AND NOT EXISTS(SELECT 1 FROM executor_contradictions)
         AND NOT EXISTS(SELECT 1 FROM wsl_recovery_distros)
         FROM execution_sequence WHERE id=1",
            [],
            |r| r.get(0),
        )
        .map_err(|_| CONFLICT)?;
    if unused {
        return reader
            .query_row(
                "SELECT root_id,root_epoch FROM execution_authority WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, None)),
            )
            .map_err(|_| CONFLICT.into());
    }
    let executor = legacy_store(store)?;
    let (root,id,epoch,authority,seq,instance):(String,String,i64,String,i64,String) = executor.query_row(
        "SELECT root_id,store_id,highest_epoch,authority,highest_seq,incarnation_instance FROM state WHERE id=1",
        [],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).map_err(|_|CONFLICT)?;
    let current = reader.query_row(
        "SELECT a.root_epoch FROM execution_authority a
         JOIN executor_instances i ON i.root_id=a.root_id
         JOIN execution_epochs e ON e.root_id=a.root_id AND e.root_epoch=i.highest_accepted_epoch
         JOIN execution_sequence s ON s.id=1
         WHERE a.id=1 AND a.root_id=?1 AND i.executor_store_id=?2
           AND i.highest_accepted_epoch=?3 AND e.authority_instance_id=?4
           AND i.highest_admitted_operation_seq=?5 AND s.highest_assigned>=?5
           AND i.executor_instance_id=?6 AND i.control_key IS NOT NULL AND i.process_creation_time IS NOT NULL
           AND i.highest_minted_controller_incarnation>0
           AND NOT EXISTS(SELECT 1 FROM executor_instances WHERE executor_store_id<>?2
             OR highest_accepted_epoch>?3 OR highest_admitted_operation_seq>?5)",
        params![root,id,epoch,authority,seq,instance], |r|r.get::<_,i64>(0)).map_err(|_|CONFLICT)?;
    Ok((root, current, Some(id)))
}

/// Connects the managed executor, and keeps what replacing a lost one takes.
pub(super) fn managed_client(
    binary: Option<PathBuf>,
    db: &Arc<EmbeddedDb>,
    database: &Path,
    root: &Path,
    guard: CustodyGuard,
    permit: EnvironmentWritePermit,
) -> Result<ExecdClient, String> {
    let (db, database, root) = (Arc::clone(db), database.to_owned(), root.to_owned());
    let open = move || {
        let mut config = ExecdClientConfig::new(root.join("execd-state"));
        config.execd_binary.clone_from(&binary);
        configure(&mut config, &db, &database, &root, guard, permit.clone())?;
        Ok(config)
    };
    Ok(ExecdClient::new(open()?)?.with_reconnect(open))
}

fn configure(
    config: &mut ExecdClientConfig,
    db: &Arc<EmbeddedDb>,
    database: &Path,
    root: &Path,
    guard: CustodyGuard,
    permit: EnvironmentWritePermit,
) -> Result<(), String> {
    // SQLite NOFOLLOW rejects even a link above the profile. Resolve the
    // owned directory once, never the binding, state directory or store.
    // A trailing separator otherwise makes lstat follow a final symlink.
    let root: PathBuf = root.components().collect();
    if !root.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
        return Err(CONFLICT.into());
    }
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let owned = permit.acquire(&root).ok_or(CONFLICT)?;
    config.state_dir = root.join("execd-state");
    let path = database
        .canonicalize()
        .map_err(|e| e.to_string())?
        .with_file_name("execution-custody.sqlite");
    let binding = root.join(".executor-binding.sqlite");
    match config.state_dir.symlink_metadata() {
        Ok(meta) if meta.is_dir() => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        _ => return Err(CONFLICT.into()),
    }
    let store = config.state_dir.join("custody.sqlite3");
    let mut has_store = regular(&store)?;
    let has_writer = regular(&path)?;
    let host = guard.host_root_id_hex();
    let writer_path = path.to_str().ok_or(CONFLICT)?;
    let has_binding = regular(&binding)?;
    // Older owners created an empty binding before SQLite refused the
    // ancestor link. Only finish that first boot when no custody exists.
    let unfinished = has_binding
        && !has_writer
        && !has_store
        && binding.symlink_metadata().is_ok_and(|meta| meta.len() == 0);
    if !has_binding || unfinished {
        let legacy = has_writer
            .then(|| legacy_witness(&path, &store))
            .transpose()?;
        if has_store && legacy.as_ref().is_none_or(|row| row.2.is_none()) {
            archive_unused_store(&config.state_dir)?;
            has_store = false;
        }
        if unfinished {
            std::fs::remove_file(&binding).map_err(|e| e.to_string())?;
        }
        let mut options = std::fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .write(true)
            .create_new(true)
            .open(&binding)
            .map_err(|e| e.to_string())?;
        let mut conn = connect(&binding, true)?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute_batch("CREATE TABLE binding(id INTEGER PRIMARY KEY CHECK(id=1),host TEXT NOT NULL,writer_path TEXT NOT NULL,migration TEXT NOT NULL,owner TEXT NOT NULL,writer_root TEXT,epoch INTEGER NOT NULL,store_id TEXT)").map_err(|e|e.to_string())?;
        tx.execute(
            "INSERT INTO binding VALUES(1,?1,?2,?3,?4,?5,?6,?7)",
            params![
                host,
                writer_path,
                Uuid::new_v4().to_string(),
                Uuid::new_v4().to_string(),
                legacy.as_ref().map(|row| &row.0),
                legacy.as_ref().map_or(0, |row| row.1),
                legacy.as_ref().and_then(|row| row.2.as_ref())
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    let conn = connect(&binding, true)?;
    let (migration, owner, expected_root, epoch, expected_store) = conn.query_row(
        "SELECT migration,owner,writer_root,epoch,store_id FROM binding WHERE id=1 AND host=?1 AND writer_path=?2",
        params![host,writer_path],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,i64>(3)?,r.get::<_,Option<String>>(4)?))
    ).map_err(|_|CONFLICT)?;
    Uuid::parse_str(&migration).map_err(|_| CONFLICT)?;
    if (!has_writer && (has_store || expected_root.is_some()))
        || (!has_store && expected_store.is_some())
    {
        return Err(CONFLICT.into());
    }
    let mut reconnect = false;
    if has_writer {
        let reader = connect(&path, false)?;
        let (id, current, generation): (String, i64, String) = reader
            .query_row(
                "SELECT root_id,root_epoch,owner_generation FROM execution_authority WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|_| CONFLICT)?;
        if current < epoch
            || expected_root.as_ref().is_some_and(|root_id| *root_id != id)
            || (expected_root.is_none() && (generation != owner || has_store))
        {
            return Err(CONFLICT.into());
        }
        if has_store {
            let executor = connect(&store, false)?;
            executor
                .busy_timeout(std::time::Duration::ZERO)
                .map_err(|_| CONFLICT)?;
            match executor.query_row(
                "SELECT root_id,store_id,highest_epoch FROM state WHERE id=1",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                },
            ) {
                Ok((store_root, store_id, highest))
                    if store_root == id
                        && highest <= current
                        && expected_store.as_ref().is_none_or(|s| *s == store_id) => {}
                Err(error)
                    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                        && expected_store.is_some() =>
                {
                    // A running executor owns an exclusive SQLite lock. Only reconnect using
                    // the writer's previously authenticated identity for this exact store.
                    reconnect = true;
                }
                _ => return Err(CONFLICT.into()),
            }
        }
    }
    let generation = if expected_root.is_none() {
        owner
    } else {
        Uuid::new_v4().to_string()
    };
    let authority = db.execute_op("execution_custody_open", &json!({"path":path,"ownerGeneration":generation,"writerGeneration":Uuid::new_v4().to_string()})).map_err(|e|e.to_string())?;
    let id = authority["rootId"].as_str().ok_or(CONFLICT)?;
    let next = authority["rootEpoch"].as_i64().ok_or(CONFLICT)?;
    if conn.execute("UPDATE binding SET writer_root=?1,epoch=?2 WHERE id=1 AND migration=?3 AND (writer_root IS NULL OR writer_root=?1) AND epoch<?2",params![id,next,migration]).map_err(|e|e.to_string())? != 1 {
        return Err(CONFLICT.into());
    }
    config.root_id = id.to_owned();
    config.root_epoch = u64::try_from(next).map_err(|_| CONFLICT)?;
    config.authority_instance_id = authority["authorityInstanceId"]
        .as_str()
        .ok_or(CONFLICT)?
        .to_owned();
    let session = db.managed_custody_session(&path)?;
    drop(owned);
    let journal = Arc::new(Journal {
        session,
        root,
        permit,
        path,
        binding,
        migration,
        authority,
    });
    if reconnect {
        let saved = journal.read(
            "recoveryExecutorBinding",
            json!({"authority":journal.authority}),
        )?;
        config.bind_reconnect(&saved, expected_store.as_deref().ok_or(CONFLICT)?)?;
    }
    config.recovery = Some(journal);
    Ok(())
}

#[cfg(test)]
mod tests {
    mod legacy;
    mod loss;
    mod survivors;
    use super::*;
    use poracode_hostd::ownership::OwnerLease;

    #[test]
    #[ignore = "requires an explicitly supplied matching v6 executor binary"]
    fn real_managed_restart() -> Result<(), String> {
        use poracode_hostd::native_supervisor::execd_client::{
            ExecdClient, ExecdStartParams, ExecutionCallbacks, StartMode,
        };
        let binary = PathBuf::from(
            std::env::var_os("PORACODE_TEST_EXECD_V6").ok_or("supply PORACODE_TEST_EXECD_V6")?,
        );
        assert!(binary.is_absolute() && binary.is_file());
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = temp.path();
        let database = root.join("state.sqlite");
        let mut identity = None;
        for boot in 1..=3 {
            let clock = std::time::Instant::now();
            let lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
            let fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
            let db = Arc::new(EmbeddedDb::open(&database)?);
            let mut cfg = ExecdClientConfig::new(root.join("execd-state"));
            cfg.execd_binary = Some(binary.clone());
            configure(
                &mut cfg,
                &db,
                &database,
                root,
                lease.custody(),
                fence.environment_write_permit(),
            )?;
            let configured = clock.elapsed();
            assert_eq!(cfg.root_epoch, boot);
            assert_eq!(
                identity.get_or_insert_with(|| cfg.root_id.clone()),
                &cfg.root_id
            );
            let client =
                ExecdClient::new(cfg).map_err(|err| format!("boot {boot} refused: {err}"))?;
            let connected = clock.elapsed();
            assert!(client.is_execd_connected());
            let mut start = ExecdStartParams::new(
                "managed-restart",
                binary.to_str().ok_or(CONFLICT)?,
                root.to_str().ok_or(CONFLICT)?,
            );
            start.args.push("--hello-v6".into());
            start.mode = StartMode::Pipe;
            let (tx, rx) = std::sync::mpsc::channel();
            let handle = client.open_execution(
                start,
                ExecutionCallbacks::new(
                    |_| {},
                    move |status| {
                        let _ = tx.send(status);
                    },
                ),
            )?;
            let started = clock.elapsed();
            assert!(handle.is_execd_backed());
            assert_eq!(
                rx.recv_timeout(std::time::Duration::from_secs(10))
                    .map_err(|e| e.to_string())?,
                Some(0)
            );
            assert!(handle.close()?);
            assert!(client.thread_scopes_clear("managed-restart"));
            let retired_at = clock.elapsed();
            client.clean_shutdown()?;
            eprintln!(
                "boot {boot} configure {configured:?} handshake {:?} start {:?} retire {:?} shutdown {:?}",
                connected - configured,
                started - connected,
                retired_at - started,
                clock.elapsed() - retired_at
            );
            drop(handle);
            drop(client);
            db.clean_shutdown();
            let executor = connect(&root.join("execd-state/custody.sqlite3"), false)?;
            let retired: i64 = executor
                .query_row(
                    "SELECT COUNT(*) FROM executions WHERE proof=1 AND state='retired'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            assert_eq!(u64::try_from(retired).map_err(|_| CONFLICT)?, boot);
            let unclosed: i64 = executor
                .query_row("SELECT COUNT(*) FROM instances WHERE closed=0", [], |row| {
                    row.get(0)
                })
                .map_err(|e| e.to_string())?;
            assert_eq!(
                unclosed, 0,
                "managed executor was killed or left active at shutdown"
            );
        }
        Ok(())
    }

    #[test]
    fn takeover_child() {
        if std::env::var("PORACODE_TEST_TAKEOVER_CHILD").as_deref() != Ok("1") {
            return;
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !std::path::Path::new("finish").exists() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    #[ignore = "requires an explicitly supplied matching v6 executor binary"]
    fn real_managed_takeover() -> Result<(), String> {
        use poracode_hostd::native_supervisor::execd_client::{
            ExecdClient, ExecdStartParams, ExecutionCallbacks, StartMode,
        };
        let binary = PathBuf::from(
            std::env::var_os("PORACODE_TEST_EXECD_V6").ok_or("supply PORACODE_TEST_EXECD_V6")?,
        );
        assert!(binary.is_absolute() && binary.is_file());
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = temp.path();
        let database = root.join("state.sqlite");
        let mut lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
        let mut fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let mut first = ExecdClientConfig::new(root.join("execd-state"));
        first.execd_binary = Some(binary.clone());
        configure(
            &mut first,
            &db,
            &database,
            root,
            lease.custody(),
            fence.environment_write_permit(),
        )?;
        let old = ExecdClient::new(first)?;
        assert!(old.is_execd_connected());
        let fixture = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut start = ExecdStartParams::new(
            "codex:survivor",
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
        let handle = old.open_execution(start, ExecutionCallbacks::new(|_| {}, |_| {}))?;
        assert!(!old.thread_scopes_clear("survivor"));
        fence.release();
        drop(fence);
        lease.release();
        let new_lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
        let new_fence = new_lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let mut second = ExecdClientConfig::new(root.join("execd-state"));
        second.execd_binary = Some(binary);
        configure(
            &mut second,
            &db,
            &database,
            root,
            new_lease.custody(),
            new_fence.environment_write_permit(),
        )?;
        assert!(second.expected_identity.is_some());
        assert_eq!(second.root_epoch, 2);
        let new = ExecdClient::new(second)?;
        assert!(new.is_execd_connected());
        assert!(!new.thread_scopes_clear("survivor"));
        assert!(new.thread_scopes_clear("unrelated"));
        let seed = Connection::open(&database).map_err(|e| e.to_string())?;
        seed.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('survivor','p','test','codex','{}','working','working','2026-01-01','2026-01-01'),
                     ('unrelated','p','test','codex','{}','working','working','2026-01-01','2026-01-01');
        ").map_err(|e|e.to_string())?;
        let read = |id: &str| {
            db.execute_op("read_thread", &json!({"id":id}))
                .map_err(|e| e.to_string())
        };
        let events = Arc::new(poracode_hostd::events::EventBus::new());
        let owner = Arc::clone(&db);
        let bus = Arc::clone(&events);
        let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = Arc::clone(&attempts);
        new.reconcile_startup(
            |blocked, managed| db.reconcile_startup_threads(blocked, managed),
            move |ids| {
                let first = count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
                let result = crate::project_retired_threads(&owner, &bus, ids);
                if first {
                    assert!(result.is_err());
                    let conn = Connection::open(&database).map_err(|e| e.to_string())?;
                    conn.execute_batch("DROP TRIGGER fail_release")
                        .map_err(|e| e.to_string())?;
                }
                result
            },
        )?;
        seed.execute_batch(
            "CREATE TRIGGER fail_release BEFORE UPDATE ON threads WHEN OLD.id='survivor'
            BEGIN SELECT RAISE(ABORT, 'fixture projection failure'); END;",
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(read("survivor")?["status"], "error");
        assert_eq!(read("unrelated")?["status"], "inactive");
        let (subscription, messages) = events.subscribe_v3(true);
        std::fs::write(root.join("finish"), []).map_err(|e| e.to_string())?;
        let message = messages
            .recv_timeout(std::time::Duration::from_secs(10))
            .map_err(|e| e.to_string())?;
        events.unsubscribe(&subscription);
        use poracode_hostd::events::BusMessage;
        let (BusMessage::Shared(_, state) | BusMessage::Desktop(_, state)) = message else {
            return Err("Missing recovery status".into());
        };
        assert_eq!(state["type"], "thread-state");
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(state["threadId"], "survivor");
        assert_eq!(state["status"], "inactive");
        assert_eq!(state["interruptedTurn"], "restart");
        assert_eq!(state["errorMessage"], "");
        assert_eq!(read("survivor")?["status"], "inactive");
        assert!(new.is_execd_connected());
        assert!(new.thread_scopes_clear("survivor"));
        new.clean_shutdown()?;
        drop(handle);
        drop(old);
        let store = connect(&root.join("execd-state/custody.sqlite3"), false)?;
        let instances: (i64, i64) = store
            .query_row("SELECT COUNT(*),SUM(closed) FROM instances", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(|e| e.to_string())?;
        assert_eq!(instances, (1, 1));
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn executor_reopens_the_same_binding_through_a_profile_ancestor_link()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("profile");
        std::fs::create_dir(&root)?;
        let link = temp.path().join("alias");
        std::os::unix::fs::symlink(temp.path(), &link)?;
        let lease = OwnerLease::acquire(&root)?;
        let fence = lease.acquire_data_fence()?;
        let database = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let prepare = |path: &Path| {
            let mut cfg = ExecdClientConfig::new(path.join("execd-state"));
            configure(
                &mut cfg,
                &db,
                &database,
                path,
                lease.custody(),
                fence.environment_write_permit(),
            )?;
            Ok::<_, String>(cfg)
        };
        let linked_root = temp.path().join("linked-root");
        std::os::unix::fs::symlink(&root, &linked_root)?;
        assert!(prepare(&linked_root).is_err());
        assert!(prepare(&linked_root.join("")).is_err());
        // The failed first boot of a previous host left a zero-byte file.
        let binding = root.join(".executor-binding.sqlite");
        std::fs::File::create_new(&binding)?;
        let first = prepare(&link.join("profile"))?;
        let second = prepare(&root)?;
        assert_eq!(first.root_id, second.root_id);
        assert!(first.root_epoch < second.root_epoch);
        assert_eq!(first.state_dir, root.canonicalize()?.join("execd-state"));
        // Loss of an established binding must still fail closed.
        std::fs::write(&binding, [])?;
        assert!(prepare(&root).is_err());
        assert_eq!(binding.metadata()?.len(), 0);
        Ok(())
    }

    #[test]
    fn managed_binding_fences_owners_and_detects_loss() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = temp.path();
        let lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
        let mut fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let database = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let prepare = || {
            let mut cfg = ExecdClientConfig::new(root.join("execd-state"));
            configure(
                &mut cfg,
                &db,
                &database,
                root,
                lease.custody(),
                fence.environment_write_permit(),
            )?;
            Ok::<_, String>(cfg)
        };
        let first = prepare()?;
        let second = prepare()?;
        assert_eq!(first.root_id, second.root_id);
        assert!(first.root_epoch < second.root_epoch);
        let original = first.recovery.as_ref().ok_or(CONFLICT)?;
        let current = second.recovery.as_ref().ok_or(CONFLICT)?;
        assert_eq!(original.migration_id(), current.migration_id());
        let request = |cfg: &ExecdClientConfig| json!({"authority":{"rootId":cfg.root_id,"rootEpoch":cfg.root_epoch,"authorityInstanceId":cfg.authority_instance_id}});
        assert!(original.read("projection", request(&first)).is_err());
        assert!(current.read("projection", request(&first)).is_err());
        current.read("projection", request(&second))?;
        let id = Uuid::new_v4().to_string();
        assert!(original.bind_store(&id).is_err());
        current.bind_store(&id)?;
        current.bind_store(&id)?;
        assert!(current.bind_store(&Uuid::new_v4().to_string()).is_err());
        assert!(prepare().is_err());
        fence.release();
        assert!(current.read("projection", request(&second)).is_err());
        Ok(())
    }

    #[test]
    fn unbound_store_does_not_create_new_authority() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = temp.path();
        let lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
        let fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let database = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let mut cfg = ExecdClientConfig::new(root.join("execd-state"));
        std::fs::create_dir(&cfg.state_dir).map_err(|e| e.to_string())?;
        let store = cfg.state_dir.join("custody.sqlite3");
        std::fs::write(&store, b"preserve").map_err(|e| e.to_string())?;
        assert!(
            configure(
                &mut cfg,
                &db,
                &database,
                root,
                lease.custody(),
                fence.environment_write_permit()
            )
            .is_err()
        );
        assert!(!root.join("execution-custody.sqlite").exists());
        assert_eq!(
            std::fs::read(store).map_err(|e| e.to_string())?,
            b"preserve"
        );
        Ok(())
    }
}
