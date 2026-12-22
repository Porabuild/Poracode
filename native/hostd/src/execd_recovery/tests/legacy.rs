use super::*;

fn open_writer(db: &EmbeddedDb, writer: &Path) -> Result<Value, String> {
    db.execute_op(
        "execution_custody_open",
        &json!({
            "path":writer,"ownerGeneration":Uuid::new_v4().to_string(),
            "writerGeneration":Uuid::new_v4().to_string()
        }),
    )
    .map_err(|e| e.to_string())
}

#[test]
fn legacy_matched_writer_history_migrates_without_changing_root() -> Result<(), String> {
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let root = temp.path();
    let lease = poracode_hostd::ownership::OwnerLease::acquire(root).map_err(|e| e.to_string())?;
    let fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
    let database = root.join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&database)?);
    let writer = root.join("execution-custody.sqlite");
    let authority = open_writer(&db, &writer)?;
    let root_id = authority["rootId"].as_str().ok_or(CONFLICT)?;
    let authority_id = authority["authorityInstanceId"].as_str().ok_or(CONFLICT)?;
    let instance = Uuid::new_v4().to_string();
    let store_id = Uuid::new_v4().to_string();
    let boot = Uuid::new_v4().to_string();
    let write = |mut input: Value| {
        input["path"] = json!(writer);
        input["authority"] = authority.clone();
        db.execute_op("execution_custody_commit", &input)
            .map_err(|e| e.to_string())
    };
    write(json!({"action":"provision","executorInstanceId":instance,
        "pipeEndpoint":format!(r"\\.\pipe\poracode-execd-{root_id}-{instance}"),
        "controlKey":"a".repeat(64)}))?;
    write(json!({"action":"recordExecutorInstance","rootId":root_id,
        "executorInstanceId":instance,"executorStoreId":store_id,"bootId":boot,
        "highestAcceptedEpoch":1,"highestAdmittedOperationSeq":0,"pid":123,
        "creationTicks":"12345"}))?;
    write(
        json!({"action":"confirmExecutorEpochOpened","rootId":root_id,
        "rootEpoch":1,"authorityInstanceId":authority_id,"executorInstanceId":instance,
        "currentExecutorInstanceId":instance,"controllerIncarnation":1,
        "currentExecutorInventoryRequired":false}),
    )?;

    downgrade_writer(&writer)?;
    assert!(legacy_witness(&writer, &root.join("missing")).is_err());
    let state_dir = root.join("execd-state");
    std::fs::create_dir(&state_dir).map_err(|e| e.to_string())?;
    let store = Connection::open(state_dir.join("custody.sqlite3")).map_err(|e| e.to_string())?;
    store.execute_batch("PRAGMA application_id=1346721860; PRAGMA user_version=5;
        CREATE TABLE state(id INTEGER PRIMARY KEY CHECK(id=1), root_id TEXT NOT NULL, store_id TEXT NOT NULL,
          highest_epoch INTEGER NOT NULL, authority TEXT, highest_seq INTEGER NOT NULL,
          admitted_count INTEGER NOT NULL, saturated INTEGER NOT NULL, highest_incarnation INTEGER NOT NULL DEFAULT 0,
          incarnation_instance TEXT, readoption_count INTEGER NOT NULL DEFAULT 0);")
        .map_err(|e| e.to_string())?;
    store
        .execute(
            "INSERT INTO state VALUES(1,?1,?2,1,?3,0,0,0,1,?4,0)",
            params![root_id, store_id, authority_id, instance],
        )
        .map_err(|e| e.to_string())?;
    drop(store);
    assert_eq!(
        legacy_witness(&writer, &state_dir.join("custody.sqlite3"))?,
        (root_id.to_owned(), 1, Some(store_id.clone()))
    );
    let mut config = ExecdClientConfig::new(state_dir);
    configure(
        &mut config,
        &db,
        &database,
        root,
        lease.custody(),
        fence.environment_write_permit(),
    )?;
    assert_eq!(config.root_id, root_id);
    assert_eq!(config.root_epoch, 2);
    let binding = connect(&root.join(".executor-binding.sqlite"), false)?;
    let saved: (String, i64, String) = binding
        .query_row(
            "SELECT writer_root,epoch,store_id FROM binding WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| e.to_string())?;
    assert_eq!(saved, (root_id.to_owned(), 2, store_id));
    Ok(())
}

fn downgrade_writer(writer: &Path) -> Result<(), String> {
    // The writer generated these records through its normal durable operations.
    // Remove only the new v6-inventory migration objects to reproduce the
    // exact schema-6 journal consumed by the v5 executor protocol.
    let journal = connect(writer, true)?;
    let mut objects = journal
        .prepare(
            "SELECT type,name FROM sqlite_schema WHERE name GLOB 'inventory_v6_*'
         OR name IN ('execution_operations_generation_sequence','execution_operations_lease',
          'execution_operations_launch_witness','execution_claims_scope','execution_claims_lease',
          'execution_claims_job','execution_claims_pid')
         ORDER BY CASE type WHEN 'trigger' THEN 0 WHEN 'index' THEN 1 ELSE 2 END",
        )
        .map_err(|e| e.to_string())?;
    let names = objects
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    drop(objects);
    let tx = journal.unchecked_transaction().map_err(|e| e.to_string())?;
    for (kind, name) in names {
        tx.execute_batch(&format!("DROP {} \"{}\"", kind, name.replace('"', "\"\"")))
            .map_err(|e| e.to_string())?;
    }
    tx.pragma_update(None, "user_version", 6)
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    assert_eq!(
        poracode_hostdb_writer::writer::custody::validate_offline_snapshot(&journal)?,
        6
    );
    Ok(())
}

#[test]
fn unused_legacy_profiles_preserve_writer_and_restart() -> Result<(), String> {
    for (has_writer, has_store) in [(true, true), (true, false), (false, true)] {
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let root = temp.path();
        let lease = OwnerLease::acquire(root).map_err(|e| e.to_string())?;
        let fence = lease.acquire_data_fence().map_err(|e| e.to_string())?;
        let database = root.join("state.sqlite");
        let db = Arc::new(EmbeddedDb::open(&database)?);
        let writer = root.join("execution-custody.sqlite");
        let state_dir = root.join("execd-state");
        let store = state_dir.join("custody.sqlite3");
        let prepare = || {
            let mut cfg = ExecdClientConfig::new(&state_dir);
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
        let mut authority = Value::Null;
        if has_writer {
            authority = open_writer(&db, &writer)?;
            downgrade_writer(&writer)?;
        }
        let mut before = Vec::new();
        if has_store {
            std::fs::create_dir(&state_dir).map_err(|e| e.to_string())?;
            let executor = Connection::open(&store).map_err(|e| e.to_string())?;
            executor.execute_batch("PRAGMA application_id=1346721860; PRAGMA user_version=5;
                CREATE TABLE state(id INTEGER PRIMARY KEY,root_id TEXT,store_id TEXT,highest_epoch INTEGER,
                  authority TEXT,highest_seq INTEGER,admitted_count INTEGER,saturated INTEGER,
                  highest_incarnation INTEGER,incarnation_instance TEXT,readoption_count INTEGER);
                INSERT INTO state VALUES(1,'independent','old',1,'prior',0,0,0,1,'instance',0);
                CREATE TABLE instances(id TEXT PRIMARY KEY);
                INSERT INTO instances VALUES('instance');
                CREATE TABLE executions(state TEXT);
                CREATE TABLE readoptions(operation_id TEXT);
                INSERT INTO executions VALUES('running');").map_err(|e| e.to_string())?;
            assert!(prepare().is_err());
            assert!(!root.join(".executor-binding.sqlite").exists());
            assert!(store.exists());
            executor
                .execute_batch("DELETE FROM executions; BEGIN EXCLUSIVE;")
                .map_err(|e| e.to_string())?;
            assert!(prepare().is_err());
            drop(executor);
            before = std::fs::read(&store).map_err(|e| e.to_string())?;
        }
        let first = prepare()?;
        if has_writer {
            assert_eq!(first.root_id, authority["rootId"]);
            assert_eq!(first.root_epoch, 2);
        }
        let next = prepare()?;
        assert_eq!(first.root_id, next.root_id);
        assert_eq!(next.root_epoch, first.root_epoch + 1);
        if has_store {
            assert!(!store.exists());
            let archive = std::fs::read_dir(root)
                .map_err(|e| e.to_string())?
                .flatten()
                .find(|f| {
                    f.file_name()
                        .to_string_lossy()
                        .starts_with("execd-state.legacy-")
                })
                .ok_or(CONFLICT)?;
            assert_eq!(
                std::fs::read(archive.path().join("custody.sqlite3")).map_err(|e| e.to_string())?,
                before
            );
        }
    }
    Ok(())
}

#[test]
fn legacy_rejects_foreign_databases_without_writes() -> Result<(), String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let writer = dir.path().join("execution-custody.sqlite");
    let store = dir.path().join("custody.sqlite3");
    let foreign = Connection::open(&writer).map_err(|e| e.to_string())?;
    foreign
        .execute_batch("CREATE TABLE unrelated(value TEXT); PRAGMA user_version=6;")
        .map_err(|e| e.to_string())?;
    drop(foreign);
    let executor = Connection::open(&store).map_err(|e| e.to_string())?;
    executor
        .execute_batch("CREATE TABLE unrelated(value TEXT); PRAGMA user_version=5;")
        .map_err(|e| e.to_string())?;
    drop(executor);
    let writer_before = std::fs::read(&writer).map_err(|e| e.to_string())?;
    let store_before = std::fs::read(&store).map_err(|e| e.to_string())?;
    assert!(legacy_witness(&writer, &store).is_err());
    assert_eq!(
        std::fs::read(&writer).map_err(|e| e.to_string())?,
        writer_before
    );
    assert_eq!(
        std::fs::read(&store).map_err(|e| e.to_string())?,
        store_before
    );
    Ok(())
}

#[test]
fn legacy_missing_store_is_never_created() -> Result<(), String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let writer = dir.path().join("execution-custody.sqlite");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite"))?;
    db.execute_op(
        "execution_custody_open",
        &json!({
            "path": writer,
            "ownerGeneration": Uuid::new_v4().to_string(),
            "writerGeneration": Uuid::new_v4().to_string()
        }),
    )
    .map_err(|e| e.to_string())?;
    db.clean_shutdown();
    let before = std::fs::read(&writer).map_err(|e| e.to_string())?;
    let store = dir.path().join("missing.sqlite3");
    assert!(legacy_witness(&writer, &store).is_err());
    assert!(!store.exists());
    assert_eq!(std::fs::read(&writer).map_err(|e| e.to_string())?, before);
    Ok(())
}
