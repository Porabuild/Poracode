//! Executor-local, non-secret custody evidence. The host checks rollback witnesses.
use crate::protocol::{Authority, Execution, MAX_FRAME_BYTES, MAX_SAFE_INTEGER, is_uuid};
use rusqlite::{Connection, Error, ErrorCode, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

mod recovery;
pub use recovery::FinalDisposition;

// Unreleased v3 stores do not contain durable refusal or saturation evidence.
const SCHEMA_VERSION: i64 = 4;
// V5 adds the accepted controller incarnation and re-adoption operation witness.
const READOPTION_SCHEMA_VERSION: i64 = 5;
const RECOVERY_SCHEMA_VERSION: i64 = 6;
const APPLICATION_ID: i64 = 0x5045_5844;
// Never prune rows while they are absence evidence. Admission also checks the
// serialized inventory size because the protocol has no paging in this slice.
const MAX_RECORDS: i64 = 4096;
// Longer than the executor's seven-second drain deadline; the supervisor also
// bounds readiness and retries only a positively identified busy lock.
const STORE_LOCK_WAIT: Duration = Duration::from_secs(10);

#[derive(Debug, PartialEq, Eq)]
pub enum StoreOpenError {
    Busy,
    Invalid,
}

impl From<()> for StoreOpenError {
    fn from(_: ()) -> Self {
        Self::Invalid
    }
}

fn sql_i64(value: u64) -> Result<i64, ()> {
    i64::try_from(value).map_err(|_| ())
}

fn sql_u64(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let raw: i64 = row.get(index)?;
    u64::try_from(raw).map_err(|error| {
        Error::FromSqlConversionFailure(index, rusqlite::types::Type::Integer, Box::new(error))
    })
}

fn immutable_uri(path: &Path) -> Result<String, ()> {
    let absolute = std::path::absolute(path).map_err(|_| ())?;
    let path = absolute.to_str().ok_or(())?;
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    #[cfg(windows)]
    let path = if let Some(unc) = path.strip_prefix("//?/UNC/") {
        format!("//{unc}")
    } else {
        path.strip_prefix("//?/").unwrap_or(&path).to_owned()
    };
    let path = path
        .replace('%', "%25")
        .replace('?', "%3f")
        .replace('#', "%23");
    let path = if path.starts_with('/') {
        path
    } else {
        format!("/{path}")
    };
    Ok(format!("file://{path}?immutable=1"))
}

/// POSIX custody names the session-leader process group that owns the PTY
/// child (`pgid:<pid>`). A record admitted before its pid is known carries
/// `pgid:0:<generation>`; once `started` binds a pid, the name must match it
/// exactly. Windows records keep the named-job form validated by the caller.
fn posix_job_valid(job: &str, pid: Option<u32>, generation: &str) -> bool {
    let Some(rest) = job.strip_prefix("pgid:") else {
        return false;
    };
    let (group, suffix) = match rest.split_once(':') {
        Some((group, suffix)) => (group, Some(suffix)),
        None => (rest, None),
    };
    if suffix.is_some_and(|suffix| !suffix.eq_ignore_ascii_case(generation)) {
        return false;
    }
    match pid {
        Some(pid) => group == pid.to_string(),
        None => !group.is_empty() && group.bytes().all(|b| b.is_ascii_digit()),
    }
}

pub struct Store {
    db: Connection,
    directory: std::path::PathBuf,
    root_id: String,
    pub store_id: String,
    pub highest_epoch: u64,
    pub highest_incarnation: u64,
    incarnation_instance: Option<String>,
    readoption_enabled: bool,
    migration_id: Option<String>,
    pub authority: Option<String>,
    pub highest_seq: u64,
    pub saturated: bool,
    pub session: String,
}

#[derive(Debug)]
pub struct Record {
    pub execution: Execution,
    pub scope: String,
    pub state: String,
    pub pid: Option<u32>,
    pub creation: Option<String>,
    pub job: String,
    pub session: String,
    pub proof: bool,
    pub exit_code: Option<i64>,
}

pub struct Readoption<'a> {
    pub authority: &'a Authority,
    pub operation: &'a str,
    pub sequence: u64,
    pub generation: &'a str,
    pub old_lease: &'a str,
    pub new_lease: &'a str,
    pub stream: &'a str,
}

impl Record {
    pub fn inventory(&self) -> Value {
        json!({"operationId":self.execution.operation_id, "operationSeq":self.execution.operation_seq,
            "executionGenerationId":self.execution.generation_id, "leaseId":self.execution.lease_id,
            "scopeKey":self.scope, "state":self.state, "pid":self.pid,
            "creationTicks":self.creation, "jobName":self.job,
            "remainingLeaseMs":null,"exitCode":self.exit_code,
            "finalFromByte":null,"finalToByte":null,
            "proof":if self.proof { Some(json!({"executorConfirmed":true,"kernelEmpty":true,
                "resourcesJoined":true,"launchEffectsFenced":true})) } else { None }})
    }
}

impl Store {
    /// `create` is explicit so a missing previously provisioned store cannot be
    /// mistaken for first use. A failed initialization leaves an invalid file.
    #[allow(clippy::too_many_arguments)]
    pub fn open_v6(
        dir: &Path,
        root: &str,
        create: bool,
        instance: &str,
        boot: &str,
        process: (u32, &str),
        session: &str,
        migration_id: &str,
    ) -> Result<Self, StoreOpenError> {
        if !is_uuid(migration_id) {
            return Err(StoreOpenError::Invalid);
        }
        let mut store = Self::open_inner(
            dir,
            root,
            create,
            instance,
            boot,
            process,
            session,
            Some(migration_id),
        )?;
        store.enable_v6(migration_id)?;
        store.clear_fence()?;
        store.mark_restarted_outputs()?;
        Ok(store)
    }

    pub fn open(
        dir: &Path,
        root: &str,
        create: bool,
        instance: &str,
        boot: &str,
        process: (u32, &str),
        session: &str,
    ) -> Result<Self, StoreOpenError> {
        Self::open_inner(dir, root, create, instance, boot, process, session, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn open_inner(
        dir: &Path,
        root: &str,
        create: bool,
        instance: &str,
        boot: &str,
        process: (u32, &str),
        session: &str,
        migration: Option<&str>,
    ) -> Result<Self, StoreOpenError> {
        let (pid, creation) = process;
        if !is_uuid(root)
            || !is_uuid(instance)
            || !is_uuid(boot)
            || pid == 0
            || creation.parse::<u64>().ok().filter(|n| *n > 0).is_none()
            || session.is_empty()
        {
            return Err(StoreOpenError::Invalid);
        }
        let path = dir.join("custody.sqlite3");
        if create {
            fs::create_dir_all(dir).map_err(|_| ())?;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|_| ())?;
        }
        if !create {
            // Inspect the on-disk header before SQLite can create WAL sidecars or
            // recover a journal. This store only writes DELETE-mode databases.
            let mut header = [0u8; 100];
            File::open(&path)
                .map_err(|_| ())?
                .read_exact(&mut header)
                .map_err(|_| ())?;
            if &header[..16] != b"SQLite format 3\0"
                || header[18..20] != [1, 1]
                || i64::from(u32::from_be_bytes(
                    header[60..64].try_into().map_err(|_| ())?,
                )) != SCHEMA_VERSION
                    && i64::from(u32::from_be_bytes(
                        header[60..64].try_into().map_err(|_| ())?,
                    )) != READOPTION_SCHEMA_VERSION
                    && !(migration.is_some()
                        && i64::from(u32::from_be_bytes(
                            header[60..64].try_into().map_err(|_| ())?,
                        )) == RECOVERY_SCHEMA_VERSION)
                || i64::from(u32::from_be_bytes(
                    header[68..72].try_into().map_err(|_| ())?,
                )) != APPLICATION_ID
                || path.with_file_name("custody.sqlite3-wal").exists()
            {
                return Err(StoreOpenError::Invalid);
            }
            // Immutable inspection cannot recover a hot journal. It only guards
            // the root before opening for recovery; all state is rechecked under lock.
            let readonly = Connection::open_with_flags(
                immutable_uri(&path)?,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
            )
            .map_err(|_| ())?;
            let stored_root: String = readonly
                .query_row("SELECT root_id FROM state WHERE id=1", [], |r| r.get(0))
                .map_err(|_| ())?;
            if stored_root != root {
                return Err(StoreOpenError::Invalid);
            }
        }
        let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|_| ())?;
        if create {
            db.execute_batch("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE; COMMIT;").map_err(|_| ())?;
            db.execute_batch("BEGIN EXCLUSIVE;
                PRAGMA application_id=1346721860; PRAGMA user_version=4;
                CREATE TABLE state(id INTEGER PRIMARY KEY CHECK(id=1), root_id TEXT NOT NULL, store_id TEXT NOT NULL,
                  highest_epoch INTEGER NOT NULL CHECK(highest_epoch>=0), authority TEXT,
                  highest_seq INTEGER NOT NULL CHECK(highest_seq>=0), admitted_count INTEGER NOT NULL CHECK(admitted_count>=0),
                  saturated INTEGER NOT NULL CHECK(saturated IN (0,1)));
                CREATE TABLE instances(id TEXT PRIMARY KEY, boot_id TEXT NOT NULL, pid INTEGER NOT NULL,
                  creation_ticks TEXT NOT NULL, session_id TEXT NOT NULL, closed INTEGER NOT NULL CHECK(closed IN (0,1)), created_at INTEGER NOT NULL);
                CREATE TABLE executions(generation_id TEXT COLLATE NOCASE PRIMARY KEY, operation_id TEXT COLLATE NOCASE NOT NULL UNIQUE,
                  operation_seq INTEGER NOT NULL UNIQUE CHECK(operation_seq>0), lease_id TEXT COLLATE NOCASE NOT NULL UNIQUE,
                  scope_key TEXT NOT NULL, claim_epoch INTEGER NOT NULL CHECK(claim_epoch>0),
                  state TEXT NOT NULL CHECK(state IN ('starting','running','exited','retiring','retired','unresolved','not-admitted')),
                  pid INTEGER, creation_ticks TEXT, job_name TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, cols INTEGER NOT NULL, rows INTEGER NOT NULL,
                  exit_code INTEGER, proof INTEGER NOT NULL DEFAULT 0 CHECK(proof IN (0,1)),
                  error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);").map_err(|_| ())?;
            let store_id = Uuid::new_v4().to_string();
            db.execute(
                "INSERT INTO state VALUES(1,?1,?2,0,NULL,0,0,0)",
                params![root, store_id],
            )
            .map_err(|_| ())?;
            db.execute_batch("COMMIT").map_err(|_| ())?;
        } else {
            // BEGIN EXCLUSIVE permits ordinary rollback recovery, and exclusive
            // locking mode retains custody after COMMIT while validation runs.
            db.busy_timeout(STORE_LOCK_WAIT).map_err(|_| ())?;
            db.execute_batch(
                "PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; COMMIT;",
            )
            .map_err(|error| match error {
                Error::SqliteFailure(code, _) if code.code == ErrorCode::DatabaseBusy => {
                    StoreOpenError::Busy
                }
                _ => StoreOpenError::Invalid,
            })?;
            // Restore rusqlite's normal timeout once exclusive custody is held.
            db.busy_timeout(Duration::from_secs(5)).map_err(|_| ())?;
        }
        let app: i64 = db
            .pragma_query_value(None, "application_id", |r| r.get(0))
            .map_err(|_| ())?;
        let version: i64 = db
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(|_| ())?;
        let integrity: String = db
            .pragma_query_value(None, "integrity_check", |r| r.get(0))
            .map_err(|_| ())?;
        if app != APPLICATION_ID
            || !(matches!(version, SCHEMA_VERSION | READOPTION_SCHEMA_VERSION)
                || (migration.is_some() && version == RECOVERY_SCHEMA_VERSION))
            || integrity != "ok"
        {
            return Err(StoreOpenError::Invalid);
        }
        let (stored_root, store_id, highest_epoch, authority, highest_seq, admitted_count, saturated): (
            String,
            String,
            i64,
            Option<String>,
            i64,
            i64,
            i64,
        ) = db
            .query_row(
                "SELECT root_id,store_id,highest_epoch,authority,highest_seq,admitted_count,saturated FROM state WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
            )
            .map_err(|_| ())?;
        let (count, max_seq, max_epoch): (i64, i64, i64) = db.query_row(
            "SELECT COUNT(*),COALESCE(MAX(operation_seq),0),COALESCE(MAX(claim_epoch),0) FROM executions", [],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|_| ())?;
        let (highest_incarnation, incarnation_instance, readoption_count, readoption_max): (
            i64,
            Option<String>,
            i64,
            i64,
        ) = if version >= READOPTION_SCHEMA_VERSION {
            let (incarnation, incarnation_instance, count): (i64, Option<String>, i64) = db.query_row(
                    "SELECT highest_incarnation,incarnation_instance,readoption_count FROM state WHERE id=1", [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                ).map_err(|_| ())?;
            let (actual_count, max): (i64, i64) = db
                .query_row(
                    "SELECT COUNT(*),COALESCE(MAX(operation_seq),0) FROM readoptions",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|_| ())?;
            if count != actual_count {
                return Err(StoreOpenError::Invalid);
            }
            (incarnation, incarnation_instance, count, max)
        } else {
            (0, None, 0, 0)
        };
        if stored_root != root
            || !is_uuid(&store_id)
            || highest_epoch < 0
            || highest_seq < 0
            || highest_epoch as u64 > MAX_SAFE_INTEGER
            || highest_seq as u64 > MAX_SAFE_INTEGER
            || (highest_epoch == 0) != authority.is_none()
            || authority.as_ref().is_some_and(|s| !is_uuid(s))
            || (version < RECOVERY_SCHEMA_VERSION && count > MAX_RECORDS)
            || count != admitted_count
            || max_seq.max(readoption_max) != highest_seq
            || max_epoch > highest_epoch
            || highest_incarnation < 0
            || highest_incarnation as u64 > MAX_SAFE_INTEGER
            || incarnation_instance.as_ref().is_some_and(|id| !is_uuid(id))
            || (highest_incarnation > 0 && incarnation_instance.is_none())
            || readoption_count < 0
            || (highest_epoch == 0 && highest_incarnation != 0)
            || !matches!(saturated, 0 | 1)
        {
            return Err(StoreOpenError::Invalid);
        }
        if let Some(id) = &incarnation_instance {
            let exists: bool = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM instances WHERE id=?1)",
                    params![id],
                    |r| r.get(0),
                )
                .map_err(|_| ())?;
            if !exists {
                return Err(StoreOpenError::Invalid);
            }
        }
        let migration_id = if version == RECOVERY_SCHEMA_VERSION {
            let id: String = db
                .query_row(
                    "SELECT migration_id FROM recovery_meta WHERE id=1",
                    [],
                    |r| r.get(0),
                )
                .map_err(|_| ())?;
            if !is_uuid(&id) || migration != Some(id.as_str()) {
                return Err(StoreOpenError::Invalid);
            }
            Some(id)
        } else {
            None
        };
        let store = Self {
            db,
            directory: dir.to_owned(),
            root_id: root.to_owned(),
            store_id,
            highest_epoch: highest_epoch as u64,
            highest_incarnation: highest_incarnation as u64,
            incarnation_instance,
            readoption_enabled: version >= READOPTION_SCHEMA_VERSION,
            migration_id,
            authority,
            highest_seq: highest_seq as u64,
            saturated: saturated == 1,
            session: session.to_owned(),
        };
        // Reading every record also validates identities and proof/state invariants.
        store.db.execute_batch("CREATE INDEX IF NOT EXISTS executions_scope_state ON executions(scope_key,state);
            CREATE TEMP TABLE inventory_sizes(seq INTEGER PRIMARY KEY, bytes INTEGER NOT NULL);
            CREATE TEMP TABLE inventory_totals(id INTEGER PRIMARY KEY, count INTEGER NOT NULL, bytes INTEGER NOT NULL);
            INSERT INTO inventory_totals VALUES(1,0,0);
            CREATE TEMP TRIGGER inventory_insert AFTER INSERT ON inventory_sizes BEGIN
              UPDATE inventory_totals SET count=count+1,bytes=bytes+NEW.bytes WHERE id=1; END;
            CREATE TEMP TRIGGER inventory_update AFTER UPDATE ON inventory_sizes BEGIN
              UPDATE inventory_totals SET bytes=bytes+NEW.bytes-OLD.bytes WHERE id=1; END;").map_err(|_| ())?;
        let mut stmt = store.db.prepare("SELECT operation_id,operation_seq,generation_id,lease_id,scope_key,state,pid,creation_ticks,job_name,proof,session_id,exit_code FROM executions ORDER BY operation_seq").map_err(|_| ())?;
        let rows = stmt.query_map([], Self::decode_record).map_err(|_| ())?;
        for row in rows {
            let record = row.map_err(|_| ())?;
            Self::validate_record(&record, &store.root_id, store.highest_seq)?;
            if version != RECOVERY_SCHEMA_VERSION {
                store
                    .db
                    .execute(
                        "INSERT INTO inventory_sizes VALUES(?1,?2)",
                        params![
                            sql_i64(record.execution.operation_seq)?,
                            record.inventory().to_string().len() as i64
                        ],
                    )
                    .map_err(|_| ())?;
            }
        }
        drop(stmt);
        if version == RECOVERY_SCHEMA_VERSION {
            store.validate_recovery()?;
        } else if version >= READOPTION_SCHEMA_VERSION {
            store.validate_readoptions()?;
        }
        store
            .db
            .execute(
                "INSERT INTO instances VALUES(?1,?2,?3,?4,?5,0,unixepoch())",
                params![instance, boot, pid, creation, session],
            )
            .map_err(|_| ())?;
        Ok(store)
    }

    pub fn unclosed_instances(
        &self,
        current: &str,
    ) -> Result<Vec<(String, u32, String, String)>, ()> {
        let mut stmt = self
            .db
            .prepare(
                "SELECT id,boot_id,pid,creation_ticks,session_id FROM instances WHERE closed=0 AND id!=?1",
            )
            .map_err(|_| ())?;
        let instances = stmt
            .query_map(params![current], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, u32>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(|_| ())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ())?;
        let mut result = Vec::new();
        for (id, boot, pid, creation, session) in instances {
            if !is_uuid(&id)
                || !is_uuid(&boot)
                || pid == 0
                || creation.parse::<u64>().ok().filter(|n| *n > 0).is_none()
            {
                return Err(());
            }
            result.push((id, pid, creation, session));
        }
        Ok(result)
    }
    pub fn close_instance(&self, id: &str) -> Result<(), ()> {
        let n = self
            .db
            .execute(
                "UPDATE instances SET closed=1 WHERE id=?1 AND closed=0",
                params![id],
            )
            .map_err(|_| ())?;
        if n == 1 { Ok(()) } else { Err(()) }
    }

    pub fn accepts_offer(&self, authority: &Authority) -> bool {
        authority.epoch > self.highest_epoch
            || (authority.epoch == self.highest_epoch
                && self.authority.as_deref() == Some(authority.instance.as_str()))
    }

    /// Migrate the durable v2 evidence without invalidating existing records.
    pub fn enable_readoption(&mut self) -> Result<(), ()> {
        let version: i64 = self
            .db
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(|_| ())?;
        if self.readoption_enabled {
            return Ok(());
        }
        if version != SCHEMA_VERSION {
            return Err(());
        }
        let tx = self.db.transaction().map_err(|_| ())?;
        tx.execute_batch("ALTER TABLE state ADD COLUMN highest_incarnation INTEGER NOT NULL DEFAULT 0 CHECK(highest_incarnation>=0);
            ALTER TABLE state ADD COLUMN incarnation_instance TEXT;
            ALTER TABLE state ADD COLUMN readoption_count INTEGER NOT NULL DEFAULT 0 CHECK(readoption_count>=0);
            CREATE TABLE readoptions(operation_id TEXT COLLATE NOCASE PRIMARY KEY,
              operation_seq INTEGER NOT NULL UNIQUE CHECK(operation_seq>0),
              generation_id TEXT COLLATE NOCASE NOT NULL, old_lease_id TEXT COLLATE NOCASE NOT NULL,
              new_lease_id TEXT COLLATE NOCASE NOT NULL UNIQUE, stream_id TEXT COLLATE NOCASE NOT NULL,
              claim_epoch INTEGER NOT NULL CHECK(claim_epoch>0));
            PRAGMA user_version=5;").map_err(|_| ())?;
        tx.commit().map_err(|_| ())?;
        self.readoption_enabled = true;
        Ok(())
    }

    pub fn bind_incarnation_instance(&mut self, instance: &str) -> Result<(), ()> {
        if !is_uuid(instance) {
            return Err(());
        }
        let exists: bool = self
            .db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM instances WHERE id=?1)",
                params![instance],
                |r| r.get(0),
            )
            .map_err(|_| ())?;
        if !exists {
            return Err(());
        }
        if self.incarnation_instance.as_deref() != Some(instance) {
            self.db
                .execute(
                    "UPDATE state SET incarnation_instance=?1,highest_incarnation=0 WHERE id=1",
                    params![instance],
                )
                .map_err(|_| ())?;
            self.incarnation_instance = Some(instance.to_owned());
            self.highest_incarnation = 0;
        }
        Ok(())
    }

    pub fn open_incarnation(&mut self, authority: &Authority, incarnation: u64) -> Result<(), ()> {
        if self.incarnation_instance.is_none()
            || incarnation == 0
            || incarnation > MAX_SAFE_INTEGER
            || !self.accepts_offer(authority)
            || (authority.epoch == self.highest_epoch && incarnation <= self.highest_incarnation)
        {
            return Err(());
        }
        self.db
            .execute(
                "UPDATE state SET highest_epoch=?1,authority=?2,highest_incarnation=?3 WHERE id=1",
                params![
                    sql_i64(authority.epoch)?,
                    authority.instance,
                    sql_i64(incarnation)?
                ],
            )
            .map_err(|_| ())?;
        self.highest_epoch = authority.epoch;
        self.authority = Some(authority.instance.clone());
        self.highest_incarnation = incarnation;
        Ok(())
    }

    fn validate_readoptions(&self) -> Result<(), ()> {
        let records = self.records()?;
        let mut operations: HashSet<String> = records
            .iter()
            .map(|r| r.execution.operation_id.to_ascii_lowercase())
            .collect();
        let mut sequences: HashSet<u64> =
            records.iter().map(|r| r.execution.operation_seq).collect();
        let mut new_leases = HashSet::new();
        let mut latest = HashMap::<String, String>::new();
        let mut stmt = self.db.prepare("SELECT operation_id,operation_seq,generation_id,old_lease_id,new_lease_id,stream_id,claim_epoch FROM readoptions ORDER BY operation_seq").map_err(|_| ())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    sql_u64(r, 1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    sql_u64(r, 6)?,
                ))
            })
            .map_err(|_| ())?;
        for row in rows {
            let (operation, seq, generation, old, new, stream, claim_epoch) =
                row.map_err(|_| ())?;
            let record = records
                .iter()
                .find(|r| r.execution.generation_id.eq_ignore_ascii_case(&generation))
                .ok_or(())?;
            let key = generation.to_ascii_lowercase();
            if !is_uuid(&operation)
                || !is_uuid(&generation)
                || !is_uuid(&old)
                || !is_uuid(&new)
                || !is_uuid(&stream)
                || old.eq_ignore_ascii_case(&new)
                || seq <= record.execution.operation_seq
                || seq > self.highest_seq
                || claim_epoch == 0
                || claim_epoch > self.highest_epoch
                || !operations.insert(operation.to_ascii_lowercase())
                || !sequences.insert(seq)
                || !new_leases.insert(new.to_ascii_lowercase())
                || latest
                    .get(&key)
                    .is_some_and(|previous| !previous.eq_ignore_ascii_case(&old))
            {
                return Err(());
            }
            latest.insert(key, new);
        }
        for record in records {
            if latest
                .get(&record.execution.generation_id.to_ascii_lowercase())
                .is_some_and(|lease| !lease.eq_ignore_ascii_case(&record.execution.lease_id))
            {
                return Err(());
            }
        }
        Ok(())
    }

    pub fn record_readoption(
        &mut self,
        request: Readoption<'_>,
        validate_commit: impl FnOnce() -> bool,
    ) -> Result<(), ()> {
        let Readoption {
            authority,
            operation,
            sequence,
            generation,
            old_lease,
            new_lease,
            stream,
        } = request;
        if authority.epoch != self.highest_epoch
            || self.authority.as_deref() != Some(authority.instance.as_str())
            || !is_uuid(operation)
            || !is_uuid(generation)
            || !is_uuid(old_lease)
            || !is_uuid(new_lease)
            || !is_uuid(stream)
            || old_lease.eq_ignore_ascii_case(new_lease)
            || sequence <= self.highest_seq
            || sequence > MAX_SAFE_INTEGER
        {
            return Err(());
        }
        let tx = self.db.transaction().map_err(|_| ())?;
        let occupied: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM executions WHERE operation_id=?1 COLLATE NOCASE OR lease_id=?2 COLLATE NOCASE) OR EXISTS(SELECT 1 FROM readoptions WHERE operation_id=?1 COLLATE NOCASE OR old_lease_id=?2 COLLATE NOCASE OR new_lease_id=?2 COLLATE NOCASE)",
            params![operation, new_lease], |r| r.get(0)).map_err(|_| ())?;
        if occupied {
            return Err(());
        }
        let changed = tx.execute("UPDATE executions SET lease_id=?3,updated_at=unixepoch() WHERE generation_id=?1 COLLATE NOCASE AND lease_id=?2 COLLATE NOCASE AND state='running'",
            params![generation, old_lease, new_lease]).map_err(|_| ())?;
        if changed != 1 {
            return Err(());
        }
        let sequence_sql = sql_i64(sequence)?;
        tx.execute("INSERT INTO readoptions(operation_id,operation_seq,generation_id,old_lease_id,new_lease_id,stream_id,claim_epoch) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![operation, sequence_sql, generation, old_lease, new_lease, stream, sql_i64(authority.epoch)?]).map_err(|_| ())?;
        if self.migration_id.is_none() {
            Self::refresh_inventory_size(&tx, generation)?;
        }
        tx.execute(
            "UPDATE state SET highest_seq=?1,readoption_count=readoption_count+1 WHERE id=1",
            params![sequence_sql],
        )
        .map_err(|_| ())?;
        if !validate_commit() {
            return Err(());
        }
        tx.commit().map_err(|_| ())?;
        self.highest_seq = sequence;
        Ok(())
    }

    #[cfg(test)]
    pub fn open_epoch(&mut self, authority: &Authority) -> Result<(), ()> {
        if !self.accepts_offer(authority) {
            return Err(());
        }
        self.db
            .execute(
                "UPDATE state SET highest_epoch=?1,authority=?2 WHERE id=1",
                params![sql_i64(authority.epoch)?, authority.instance],
            )
            .map_err(|_| ())?;
        self.highest_epoch = authority.epoch;
        self.authority = Some(authority.instance.clone());
        Ok(())
    }

    pub fn admit(
        &mut self,
        authority: &Authority,
        execution: &Execution,
        scope: &str,
        job: &str,
        cols: u16,
        rows: u16,
    ) -> Result<bool, ()> {
        self.record_start(authority, execution, scope, job, (cols, rows), "starting")
    }

    pub fn refuse(
        &mut self,
        authority: &Authority,
        execution: &Execution,
        scope: &str,
        job: &str,
        cols: u16,
        rows: u16,
    ) -> Result<bool, ()> {
        self.record_start(
            authority,
            execution,
            scope,
            job,
            (cols, rows),
            "not-admitted",
        )
    }

    pub fn has_capacity(
        &mut self,
        execution: &Execution,
        scope: &str,
        job: &str,
    ) -> Result<bool, ()> {
        if self.migration_id.is_some() {
            return self.live_capacity();
        }
        if self.saturated {
            return Ok(false);
        }
        let count: i64 = self
            .db
            .query_row("SELECT count FROM inventory_totals WHERE id=1", [], |r| {
                r.get(0)
            })
            .map_err(|_| ())?;
        let candidate = Record {
            execution: execution.clone(),
            scope: scope.to_owned(),
            state: "not-admitted".into(),
            pid: None,
            creation: None,
            job: job.to_owned(),
            session: self.session.clone(),
            proof: false,
            exit_code: None,
        };
        // Reserve growth of every retained row so later retirement cannot overflow a frame.
        if count >= MAX_RECORDS
            || self.inventory_bytes()?
                + candidate.inventory().to_string().len()
                + (count as usize + 1) * 200
                + 1024
                >= MAX_FRAME_BYTES
        {
            self.db
                .execute("UPDATE state SET saturated=1 WHERE id=1", [])
                .map_err(|_| ())?;
            self.saturated = true;
            return Ok(false);
        }
        Ok(true)
    }

    fn record_start(
        &mut self,
        authority: &Authority,
        execution: &Execution,
        scope: &str,
        job: &str,
        dimensions: (u16, u16),
        state: &str,
    ) -> Result<bool, ()> {
        if authority.epoch != self.highest_epoch
            || self.authority.as_deref() != Some(authority.instance.as_str())
            || execution.operation_seq <= self.highest_seq
        {
            return Err(());
        }
        if self.readoption_enabled {
            let reused: bool = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM readoptions WHERE operation_id=?1 COLLATE NOCASE OR old_lease_id=?2 COLLATE NOCASE OR new_lease_id=?2 COLLATE NOCASE)",
                params![execution.operation_id, execution.lease_id], |r| r.get(0),
            ).map_err(|_| ())?;
            if reused {
                return Err(());
            }
        }
        // A v6 refusal consumes disk but reserves no process or output slot.
        let capacity = if self.migration_id.is_some() && state == "not-admitted" {
            self.has_disk_headroom()
        } else {
            self.has_capacity(execution, scope, job)?
        };
        if !capacity {
            return Ok(false);
        }
        let operation_seq_sql = sql_i64(execution.operation_seq)?;
        let tx = self.db.transaction().map_err(|_| ())?;
        tx.execute("INSERT INTO executions(generation_id,operation_id,operation_seq,lease_id,scope_key,claim_epoch,state,job_name,session_id,cols,rows,created_at,updated_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,unixepoch(),unixepoch())",
            params![execution.generation_id,execution.operation_id,operation_seq_sql,execution.lease_id,scope,sql_i64(authority.epoch)?,state,job,self.session,dimensions.0,dimensions.1]).map_err(|_| ())?;
        tx.execute(
            "UPDATE state SET highest_seq=?1,admitted_count=admitted_count+1 WHERE id=1",
            params![operation_seq_sql],
        )
        .map_err(|_| ())?;
        if self.migration_id.is_none() {
            Self::refresh_inventory_size(&tx, &execution.generation_id)?;
        }
        tx.commit().map_err(|_| ())?;
        self.highest_seq = execution.operation_seq;
        Ok(true)
    }

    pub fn started(&self, id: &str, pid: u32, creation: &str) -> Result<(), ()> {
        if pid == 0 || creation.parse::<u64>().ok().filter(|v| *v > 0).is_none() {
            return Err(());
        }
        let tx = self.db.unchecked_transaction().map_err(|_| ())?;
        let n = tx.execute("UPDATE executions SET state='running',pid=?2,creation_ticks=?3,updated_at=unixepoch() WHERE generation_id=?1 AND state='starting'",
            params![id,pid,creation]).map_err(|_| ())?;
        if n != 1 {
            return Err(());
        }
        if self.migration_id.is_none() {
            Self::refresh_inventory_size(&tx, id)?;
        }
        tx.commit().map_err(|_| ())
    }
    pub fn transition(
        &self,
        id: &str,
        state: &str,
        exit: Option<u32>,
        proof: bool,
        error: Option<&str>,
    ) -> Result<(), ()> {
        if !matches!(state, "exited" | "retiring" | "retired" | "unresolved")
            || (state == "retired") != proof
        {
            return Err(());
        }
        let tx = self.db.unchecked_transaction().map_err(|_| ())?;
        let n = tx.execute("UPDATE executions SET state=?2,exit_code=COALESCE(?3,exit_code),proof=?4,error=?5,updated_at=unixepoch() WHERE generation_id=?1 AND state NOT IN ('retired','not-admitted')",
            params![id,state,exit,proof,error]).map_err(|_| ())?;
        if n != 1 {
            return Err(());
        }
        if self.migration_id.is_none() {
            Self::refresh_inventory_size(&tx, id)?;
        }
        tx.commit().map_err(|_| ())
    }

    pub fn records(&self) -> Result<Vec<Record>, ()> {
        if self.migration_id.is_some() {
            return Err(());
        }
        let mut stmt = self.db.prepare("SELECT operation_id,operation_seq,generation_id,lease_id,scope_key,state,pid,creation_ticks,job_name,proof,session_id,exit_code FROM executions ORDER BY operation_seq").map_err(|_| ())?;
        let records = stmt
            .query_map([], Self::decode_record)
            .map_err(|_| ())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ())?;
        for record in &records {
            Self::validate_record(record, &self.root_id, self.highest_seq)?;
        }
        Ok(records)
    }

    fn decode_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<Record> {
        Ok(Record {
            execution: Execution {
                operation_id: r.get(0)?,
                operation_seq: sql_u64(r, 1)?,
                generation_id: r.get(2)?,
                lease_id: r.get(3)?,
                stream_id: String::new(),
            },
            scope: r.get(4)?,
            state: r.get(5)?,
            pid: r.get(6)?,
            creation: r.get(7)?,
            job: r.get(8)?,
            proof: r.get(9)?,
            session: r.get(10)?,
            exit_code: r.get(11)?,
        })
    }

    fn validate_record(r: &Record, root_id: &str, highest_seq: u64) -> Result<(), ()> {
        {
            if !is_uuid(&r.execution.operation_id)
                || r.execution.operation_id != r.execution.generation_id
                || !is_uuid(&r.execution.lease_id)
                || r.execution.operation_seq == 0
                || r.execution.operation_seq > highest_seq
                || r.scope.is_empty()
                || r.scope.encode_utf16().count() > 200
                || r.scope.contains('\0')
                || r.session.is_empty()
                || r.session.len() > 100
                || !(r.job
                    == format!(
                        "Local\\poracode-execd-{}-{}",
                        root_id, r.execution.generation_id
                    )
                    || posix_job_valid(&r.job, r.pid, &r.execution.generation_id))
                || (r.state == "retired") != r.proof
                || !matches!(
                    r.state.as_str(),
                    "starting"
                        | "running"
                        | "exited"
                        | "retiring"
                        | "retired"
                        | "unresolved"
                        | "not-admitted"
                )
                || (r.state == "not-admitted" && (r.pid.is_some() || r.creation.is_some()))
                || r.pid == Some(0)
                || (matches!(r.state.as_str(), "running" | "exited") && r.pid.is_none())
                || r.creation
                    .as_ref()
                    .is_some_and(|s| s.parse::<u64>().ok().filter(|v| *v > 0).is_none())
                || r.pid.is_some() != r.creation.is_some()
            {
                return Err(());
            }
        }
        Ok(())
    }

    fn query_record(
        db: &Connection,
        predicate: &str,
        args: impl rusqlite::Params,
    ) -> Result<Option<Record>, ()> {
        let sql = format!(
            "SELECT operation_id,operation_seq,generation_id,lease_id,scope_key,state,pid,creation_ticks,job_name,proof,session_id,exit_code FROM executions {predicate}"
        );
        db.query_row(&sql, args, Self::decode_record)
            .optional()
            .map_err(|_| ())
    }

    pub fn record_by_generation(&self, generation: &str) -> Result<Option<Record>, ()> {
        let record = Self::query_record(&self.db, "WHERE generation_id=?1", params![generation])?;
        if let Some(record) = &record {
            Self::validate_record(record, &self.root_id, self.highest_seq)?;
        }
        Ok(record)
    }

    pub fn overlapping_record(&self, execution: &Execution) -> Result<Option<Record>, ()> {
        if self.migration_id.is_some() {
            let historical: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM readoptions WHERE operation_id=?1 OR operation_seq=?2 OR old_lease_id=?3)",
                params![execution.operation_id, sql_i64(execution.operation_seq)?, execution.lease_id], |r| r.get(0)).map_err(|_| ())?;
            if historical {
                return Err(());
            }
        }
        let mut stmt = self.db.prepare("SELECT operation_id,operation_seq,generation_id,lease_id,scope_key,state,pid,creation_ticks,job_name,proof,session_id,exit_code FROM executions
            WHERE generation_id IN (SELECT generation_id FROM executions WHERE operation_seq=?1
              UNION SELECT generation_id FROM executions WHERE operation_id=?2
              UNION SELECT generation_id FROM executions WHERE generation_id=?3
              UNION SELECT generation_id FROM executions WHERE lease_id=?4)
            ORDER BY operation_seq LIMIT 2").map_err(|_| ())?;
        let records = stmt
            .query_map(
                params![
                    sql_i64(execution.operation_seq)?,
                    execution.operation_id,
                    execution.generation_id,
                    execution.lease_id
                ],
                Self::decode_record,
            )
            .map_err(|_| ())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ())?;
        if records.len() > 1 {
            return Err(());
        }
        for record in &records {
            Self::validate_record(record, &self.root_id, self.highest_seq)?;
        }
        Ok(records.into_iter().next())
    }

    pub fn scope_busy(&self, scope: &str) -> Result<bool, ()> {
        self.db.query_row("SELECT EXISTS(SELECT 1 FROM executions WHERE scope_key=?1 AND state NOT IN ('retired','not-admitted'))",
            params![scope], |r| r.get(0)).map_err(|_| ())
    }

    fn inventory_with_items(&self, items: Vec<Value>) -> Value {
        json!({"executorStoreId":self.store_id,"highestAcceptedEpoch":self.highest_epoch,
            "highestAdmittedOperationSeq":self.highest_seq, "items":items})
    }

    fn inventory_bytes(&self) -> Result<usize, ()> {
        let (count, bytes): (i64, i64) = self
            .db
            .query_row(
                "SELECT count,bytes FROM inventory_totals WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| ())?;
        let count = usize::try_from(count).map_err(|_| ())?;
        let bytes = usize::try_from(bytes).map_err(|_| ())?;
        Ok(self.inventory_with_items(Vec::new()).to_string().len()
            + count.saturating_sub(1)
            + bytes)
    }

    fn refresh_inventory_size(db: &Connection, id: &str) -> Result<(), ()> {
        let record = Self::query_record(db, "WHERE generation_id=?1", params![id])?.ok_or(())?;
        db.execute(
            "INSERT INTO inventory_sizes(seq,bytes) VALUES(?1,?2)
            ON CONFLICT(seq) DO UPDATE SET bytes=excluded.bytes",
            params![
                sql_i64(record.execution.operation_seq)?,
                record.inventory().to_string().len() as i64
            ],
        )
        .map_err(|_| ())?;
        Ok(())
    }

    pub fn inventory(&self) -> Result<Value, ()> {
        Ok(self.inventory_with_items(self.records()?.iter().map(Record::inventory).collect()))
    }
    #[allow(dead_code)]
    pub fn has_record(&self, id: &str) -> Result<bool, ()> {
        self.db
            .query_row(
                "SELECT 1 FROM executions WHERE generation_id=?1",
                params![id],
                |_| Ok(()),
            )
            .optional()
            .map(|x| x.is_some())
            .map_err(|_| ())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};
    use std::path::PathBuf;
    use std::process::Command;
    const ROOT: &str = "3b241101-e2bb-4255-8caf-4136c566a962";
    const OWNER: &str = "3b241101-e2bb-4255-8caf-4136c566a963";
    const INSTANCE: &str = "3b241101-e2bb-4255-8caf-4136c566a964";
    const BOOT: &str = "3b241101-e2bb-4255-8caf-4136c566a965";
    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("execd-store-test-{}", Uuid::new_v4())))
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn execution(seq: u64) -> Execution {
        let id = Uuid::new_v4().to_string();
        Execution {
            operation_id: id.clone(),
            operation_seq: seq,
            generation_id: id,
            lease_id: Uuid::new_v4().to_string(),
            stream_id: Uuid::new_v4().to_string(),
        }
    }
    fn job(e: &Execution) -> String {
        format!("Local\\poracode-execd-{ROOT}-{}", e.generation_id)
    }
    fn open(
        dir: &Path,
        root: &str,
        create: bool,
        instance: &str,
        boot: &str,
    ) -> Result<Store, StoreOpenError> {
        Store::open(
            dir,
            root,
            create,
            instance,
            boot,
            (std::process::id(), "1"),
            "test-session",
        )
    }
    #[test]
    fn durable_epoch_and_admission_witness_are_monotonic() {
        let dir = Dir::new();
        assert!(open(&dir.0, ROOT, false, INSTANCE, BOOT).is_err());
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        assert!(store.open_epoch(&owner).is_ok());
        assert!(!store.accepts_offer(&Authority {
            epoch: 1,
            instance: INSTANCE.into()
        }));
        let e = execution(4);
        store.admit(&owner, &e, "scope", &job(&e), 80, 24).unwrap();
        assert!(
            store
                .admit(&owner, &execution(3), "other", "bad", 80, 24)
                .is_err()
        );
        assert_eq!(store.inventory().unwrap()["highestAdmittedOperationSeq"], 4);
        drop(store);
        let reopened = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        assert_eq!(reopened.highest_seq, 4);
        assert_eq!(reopened.highest_epoch, 1);
        assert_eq!(reopened.records().unwrap()[0].state, "starting");
        drop(reopened);
        assert!(open(&dir.0, INSTANCE, false, &Uuid::new_v4().to_string(), BOOT).is_err());
        assert!(open(&dir.0, ROOT, true, &Uuid::new_v4().to_string(), BOOT).is_err());
    }

    #[test]
    fn existing_store_stays_exclusively_locked_after_validation() {
        let dir = Dir::new();
        let store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        drop(store);
        let reopened = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        let timeout: i64 = reopened
            .db
            .pragma_query_value(None, "busy_timeout", |row| row.get(0))
            .unwrap();
        assert_eq!(timeout, 5000);
        assert!(matches!(
            open(&dir.0, INSTANCE, false, &Uuid::new_v4().to_string(), BOOT),
            Err(StoreOpenError::Invalid)
        ));
        assert!(matches!(
            open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT),
            Err(StoreOpenError::Busy)
        ));
        drop(reopened);
        assert!(open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_ok());
    }

    #[test]
    fn existing_store_open_waits_for_exclusive_lock_release() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = Dir::new();
        let store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let path = dir.0.clone();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = open(&path, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_ok();
            done_tx.send(result).unwrap();
        });
        started_rx.recv().unwrap();
        // The previous executor can hold its lock throughout the seven-second drain.
        assert!(done_rx.recv_timeout(Duration::from_millis(7_100)).is_err());
        drop(store);
        assert!(done_rx.recv_timeout(Duration::from_secs(3)).unwrap());
        thread.join().unwrap();
    }
    #[test]
    fn corrupt_or_rolled_back_witness_fails_closed() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 2,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        let e = execution(2);
        store.admit(&owner, &e, "scope", &job(&e), 80, 24).unwrap();
        store
            .db
            .execute("UPDATE state SET highest_seq=1", [])
            .unwrap();
        drop(store);
        assert!(open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_err());
    }
    #[test]
    fn older_store_without_pre_admission_exclusivity_fails_closed() {
        for version in [1, 2, 3] {
            let dir = Dir::new();
            let store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
            store
                .db
                .pragma_update(None, "user_version", version)
                .unwrap();
            drop(store);
            let before = fs::read(dir.0.join("custody.sqlite3")).unwrap();
            assert!(open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_err());
            assert_eq!(before, fs::read(dir.0.join("custody.sqlite3")).unwrap());
        }
    }
    #[test]
    fn future_and_foreign_databases_are_rejected_without_writes_or_sidecars() {
        for (future, wal) in [(true, false), (true, true), (false, false)] {
            let dir = Dir::new();
            let store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
            if future {
                store
                    .db
                    .pragma_update(None, "user_version", READOPTION_SCHEMA_VERSION + 1)
                    .unwrap();
            } else {
                store
                    .db
                    .pragma_update(None, "application_id", APPLICATION_ID + 1)
                    .unwrap();
            }
            drop(store);
            if wal {
                let db = Connection::open(dir.0.join("custody.sqlite3")).unwrap();
                db.pragma_update(None, "journal_mode", "WAL").unwrap();
                drop(db);
            }
            let path = dir.0.join("custody.sqlite3");
            let before = fs::read(&path).unwrap();
            let entries = || {
                let mut e: Vec<_> = fs::read_dir(&dir.0)
                    .unwrap()
                    .map(|x| x.unwrap().file_name())
                    .collect();
                e.sort();
                e
            };
            let before_entries = entries();
            assert!(open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_err());
            assert_eq!(before, fs::read(path).unwrap());
            assert_eq!(before_entries, entries());
        }
    }

    #[test]
    fn hot_rollback_journal_recovers_after_identity_guards() {
        if let Some(dir) = std::env::var_os("PORACODE_EXECD_HOT_JOURNAL_DIR") {
            let path = Path::new(&dir).join("custody.sqlite3");
            let db = Connection::open(path.with_file_name("custody.sqlite3")).unwrap();
            db.execute_batch(
                "PRAGMA cache_size=1; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
                UPDATE state SET highest_epoch=77;
                UPDATE instances SET session_id=hex(zeroblob(1500));",
            )
            .unwrap();
            let journal = fs::read(path.with_file_name("custody.sqlite3-journal")).unwrap();
            assert_eq!(
                &journal[..8],
                &[0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]
            );
            std::process::exit(73);
        }

        let dir = Dir(std::env::temp_dir().join(format!("execd-hot-#%-{}", Uuid::new_v4())));
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let tx = store.db.transaction().unwrap();
        for _ in 0..128 {
            tx.execute(
                "INSERT INTO instances VALUES(?1,?2,1,'1','fixture',1,1)",
                params![Uuid::new_v4().to_string(), BOOT],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        drop(store);
        let path = dir.0.join("custody.sqlite3");
        let before_crash = fs::read(&path).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "store::tests::hot_rollback_journal_recovers_after_identity_guards",
                "--nocapture",
            ])
            .env("PORACODE_EXECD_HOT_JOURNAL_DIR", &dir.0)
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(73),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        let journal = dir.0.join("custody.sqlite3-journal");
        let hot_db = fs::read(&path).unwrap();
        let hot_journal = fs::read(&journal).unwrap();
        assert_ne!(hot_db, before_crash);
        let readonly =
            Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert!(
            readonly
                .query_row("SELECT root_id FROM state", [], |r| r.get::<_, String>(0))
                .is_err()
        );
        drop(readonly);
        assert!(open(&dir.0, INSTANCE, false, &Uuid::new_v4().to_string(), BOOT).is_err());
        assert_eq!(fs::read(&path).unwrap(), hot_db);
        assert_eq!(fs::read(&journal).unwrap(), hot_journal);

        let set_version = |version: u32| {
            let mut file = OpenOptions::new().write(true).open(&path).unwrap();
            file.seek(SeekFrom::Start(60)).unwrap();
            file.write_all(&version.to_be_bytes()).unwrap();
            file.flush().unwrap();
        };
        set_version((READOPTION_SCHEMA_VERSION + 1) as u32);
        let future = fs::read(&path).unwrap();
        assert!(open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_err());
        assert_eq!(fs::read(&path).unwrap(), future);
        assert_eq!(fs::read(&journal).unwrap(), hot_journal);
        set_version(SCHEMA_VERSION as u32);

        let recovered = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        assert_eq!(recovered.highest_epoch, 0);
        assert_eq!(recovered.highest_seq, 0);
        let dirty_rows: i64 = recovered
            .db
            .query_row(
                "SELECT count(*) FROM instances WHERE length(session_id)=3000",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(dirty_rows, 0);
    }
    #[test]
    fn missing_older_admission_fails_closed_even_when_max_sequence_matches() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        for seq in [1, 2] {
            let e = execution(seq);
            store.admit(&owner, &e, "scope", &job(&e), 80, 24).unwrap();
        }
        store
            .db
            .execute("DELETE FROM executions WHERE operation_seq=1", [])
            .unwrap();
        drop(store);
        assert!(open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_err());
    }
    #[test]
    fn only_proven_retirement_is_reported() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        let e = execution(1);
        store.admit(&owner, &e, "scope", &job(&e), 80, 24).unwrap();
        store.started(&e.generation_id, 42, "123456").unwrap();
        store
            .transition(
                &e.generation_id,
                "unresolved",
                None,
                false,
                Some("unresolved"),
            )
            .unwrap();
        assert!(store.inventory().unwrap()["items"][0]["proof"].is_null());
        store
            .transition(&e.generation_id, "retired", None, true, None)
            .unwrap();
        assert_eq!(
            store.inventory().unwrap()["items"][0]["proof"]["kernelEmpty"],
            true
        );
    }

    #[test]
    fn admission_bytes_match_wire_inventory_through_retirement_and_reopen() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        let check = |store: &mut Store| {
            assert_eq!(
                store.inventory_bytes().unwrap(),
                store.inventory().unwrap().to_string().len()
            );
        };
        check(&mut store);
        let e = execution(1);
        assert!(
            store
                .admit(&owner, &e, "quote\"\\\n雪", &job(&e), 80, 24)
                .unwrap()
        );
        check(&mut store);
        store.started(&e.generation_id, 42, "123456").unwrap();
        let refused = execution(2);
        assert!(
            store
                .refuse(&owner, &refused, "scope", &job(&refused), 80, 24)
                .unwrap()
        );
        check(&mut store);
        assert_eq!(
            store
                .db
                .query_row("SELECT count FROM inventory_totals", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            2
        );
        store
            .transition(&e.generation_id, "exited", Some(123), false, None)
            .unwrap();
        check(&mut store);
        store
            .transition(&e.generation_id, "retired", None, true, None)
            .unwrap();
        check(&mut store);
        assert_eq!(
            store
                .db
                .query_row("SELECT count FROM inventory_totals", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            2
        );
        drop(store);
        let mut reopened = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        check(&mut reopened);
        assert_eq!(
            reopened
                .db
                .query_row("SELECT count FROM inventory_totals", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }

    #[test]
    fn indexed_lookups_and_failed_size_update_preserve_evidence() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        let first = execution(1);
        let second = execution(2);
        assert!(
            store
                .admit(&owner, &first, "Scope", &job(&first), 80, 24)
                .unwrap()
        );
        assert!(
            store
                .admit(&owner, &second, "other", &job(&second), 80, 24)
                .unwrap()
        );
        assert!(store.scope_busy("Scope").unwrap());
        assert!(!store.scope_busy("scope").unwrap());
        assert_eq!(
            store
                .record_by_generation(&first.generation_id.to_uppercase())
                .unwrap()
                .unwrap()
                .execution
                .operation_seq,
            1
        );
        assert!(store.overlapping_record(&execution(3)).unwrap().is_none());
        let mut collision = first.clone();
        collision.lease_id = second.lease_id.clone();
        assert!(store.overlapping_record(&collision).is_err());
        let before = store.inventory_bytes().unwrap();
        store.db.execute_batch("CREATE TEMP TRIGGER fail_size BEFORE UPDATE ON inventory_sizes BEGIN SELECT RAISE(FAIL,'fixture'); END;").unwrap();
        assert!(store.started(&first.generation_id, 42, "123456").is_err());
        assert_eq!(
            store
                .record_by_generation(&first.generation_id)
                .unwrap()
                .unwrap()
                .state,
            "starting"
        );
        assert_eq!(store.inventory_bytes().unwrap(), before);
        store.db.execute_batch("DROP TRIGGER fail_size").unwrap();
        store.started(&first.generation_id, 42, "123456").unwrap();
        store
            .transition(&first.generation_id, "retired", None, true, None)
            .unwrap();
        assert!(!store.scope_busy("Scope").unwrap());
        assert_eq!(
            store.inventory_bytes().unwrap(),
            store.inventory().unwrap().to_string().len()
        );
        drop(store);
        let reopened = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        assert!(!reopened.scope_busy("Scope").unwrap());
        assert_eq!(
            reopened.inventory_bytes().unwrap(),
            reopened.inventory().unwrap().to_string().len()
        );
    }

    #[test]
    fn v6_migration_fences_receipts_and_recovers_volatile_output() {
        let dir = Dir::new();
        let migration = Uuid::new_v4().to_string();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        let mut old = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        old.open_epoch(&owner).unwrap();
        let first = execution(1);
        assert!(
            old.admit(&owner, &first, "scope", &job(&first), 80, 24)
                .unwrap()
        );
        old.started(&first.generation_id, 42, "123456").unwrap();
        old.db
            .execute("UPDATE state SET saturated=1 WHERE id=1", [])
            .unwrap();
        let store_id = old.store_id.clone();
        drop(old);
        let mut store = Store::open_v6(
            &dir.0,
            ROOT,
            false,
            &Uuid::new_v4().to_string(),
            BOOT,
            (std::process::id(), "1"),
            "test-session",
            &migration,
        )
        .unwrap();
        assert_eq!(store.store_id, store_id);
        assert_eq!(store.migration_id(), Some(migration.as_str()));
        assert!(store.live_capacity().unwrap());
        let revision = store.inventory_revision().unwrap();
        store.fence_receipt("receipt", revision).unwrap();
        store.accept_receipt("receipt", revision).unwrap();
        store.bump_inventory_revision().unwrap();
        assert!(store.accept_receipt("receipt", revision).is_err());
        let next = execution(2);
        assert!(
            store
                .admit(&owner, &next, "other", &job(&next), 80, 24)
                .unwrap()
        );
        store
            .set_final_range(&next.generation_id, Some((4, 9)))
            .unwrap();
        store
            .set_final_range(&next.generation_id, Some((7, 9)))
            .unwrap();
        assert!(
            store
                .set_final_range(&next.generation_id, Some((6, 9)))
                .is_err()
        );
        drop(store);
        assert!(open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).is_err());
        assert!(
            Store::open_v6(
                &dir.0,
                ROOT,
                false,
                &Uuid::new_v4().to_string(),
                BOOT,
                (std::process::id(), "1"),
                "test-session",
                &Uuid::new_v4().to_string()
            )
            .is_err()
        );
        let reopened = Store::open_v6(
            &dir.0,
            ROOT,
            false,
            &Uuid::new_v4().to_string(),
            BOOT,
            (std::process::id(), "1"),
            "test-session",
            &migration,
        )
        .unwrap();
        assert_eq!(
            reopened.final_disposition(&next.generation_id).unwrap(),
            FinalDisposition::Gap
        );
        assert_eq!(
            reopened.inventory_page(0, 1).unwrap()[0]
                .execution
                .operation_seq,
            1
        );
        assert_eq!(reopened.inventory_count().unwrap(), 2);
    }

    #[test]
    fn v6_live_and_pending_generations_share_recoverable_capacity() {
        let dir = Dir::new();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        let mut store = Store::open_v6(
            &dir.0,
            ROOT,
            true,
            INSTANCE,
            BOOT,
            (std::process::id(), "1"),
            "test-session",
            &Uuid::new_v4().to_string(),
        )
        .unwrap();
        store.open_epoch(&owner).unwrap();
        let tx = store.db.transaction().unwrap();
        for seq in 1..MAX_RECORDS {
            let e = execution(seq as u64);
            tx.execute("INSERT INTO executions(generation_id,operation_id,operation_seq,lease_id,scope_key,claim_epoch,state,job_name,session_id,cols,rows,proof,created_at,updated_at) VALUES(?1,?1,?2,?3,'scope',1,'retired',?4,'test-session',80,24,1,unixepoch(),unixepoch())", params![e.generation_id,seq,e.lease_id,job(&e)]).unwrap();
        }
        tx.execute(
            "UPDATE final_dispositions SET disposition='pending',from_byte=0,to_byte=2",
            [],
        )
        .unwrap();
        tx.execute(
            "UPDATE state SET highest_seq=?1,admitted_count=?1 WHERE id=1",
            params![MAX_RECORDS - 1],
        )
        .unwrap();
        tx.commit().unwrap();
        store.highest_seq = (MAX_RECORDS - 1) as u64;
        let pending = store.inventory_page(0, 1).unwrap().remove(0).execution;
        let live = execution(MAX_RECORDS as u64);
        assert!(
            store
                .admit(&owner, &live, "live", &job(&live), 80, 24)
                .unwrap()
        );
        let next = execution(live.operation_seq + 1);
        assert!(
            !store
                .admit(&owner, &next, "next", &job(&next), 80, 24)
                .unwrap()
        );
        assert!(!store.has_record(&next.generation_id).unwrap());
        assert!(
            store
                .refuse(&owner, &next, "next", &job(&next), 80, 24)
                .unwrap()
        );
        let refusal = store.overlapping_record(&next).unwrap().unwrap();
        assert_eq!(refusal.state, "not-admitted");
        let next = execution(next.operation_seq + 1);
        store
            .set_final_range(&pending.generation_id, Some((1, 2)))
            .unwrap();
        assert!(!store.live_capacity().unwrap());
        store.set_final_range(&pending.generation_id, None).unwrap();
        // A final disposition may be recorded before retirement completes.
        store
            .set_final_range(&live.generation_id, Some((0, 1)))
            .unwrap();
        assert!(
            store
                .admit(&owner, &next, "next", &job(&next), 80, 24)
                .unwrap()
        );
        assert!(!store.live_capacity().unwrap());
    }

    #[test]
    fn record_capacity_refuses_without_admitting() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        let tx = store.db.transaction().unwrap();
        for seq in 1..=MAX_RECORDS as u64 {
            let e = execution(seq);
            tx.execute("INSERT INTO executions(generation_id,operation_id,operation_seq,lease_id,scope_key,claim_epoch,state,job_name,session_id,cols,rows,proof,created_at,updated_at) VALUES(?1,?1,?2,?3,'scope',1,'not-admitted',?4,'test-session',80,24,0,unixepoch(),unixepoch())", params![e.generation_id,seq as i64,e.lease_id,job(&e)]).unwrap();
        }
        tx.execute(
            "UPDATE state SET highest_seq=?1,admitted_count=?1 WHERE id=1",
            params![MAX_RECORDS],
        )
        .unwrap();
        tx.commit().unwrap();
        drop(store);
        let mut store = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        let candidate = execution(MAX_RECORDS as u64 + 1);
        assert_eq!(
            store.admit(&owner, &candidate, "scope", &job(&candidate), 80, 24),
            Ok(false)
        );
        assert_eq!(store.highest_seq, MAX_RECORDS as u64);
        assert!(!store.has_record(&candidate.generation_id).unwrap());
        drop(store);
        let mut reopened = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        assert!(reopened.saturated);
        assert_eq!(
            reopened.refuse(&owner, &candidate, "scope", &job(&candidate), 80, 24),
            Ok(false)
        );
        assert!(!reopened.has_record(&candidate.generation_id).unwrap());
        assert_eq!(reopened.records().unwrap().len(), MAX_RECORDS as usize);
    }

    #[test]
    fn refusal_is_durable_inventory_evidence_without_process_identity() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        let e = execution(1);
        assert_eq!(
            store.refuse(&owner, &e, "scope", &job(&e), 80, 24),
            Ok(true)
        );
        assert!(store.started(&e.generation_id, 42, "123").is_err());
        assert!(
            store
                .transition(&e.generation_id, "retired", None, true, None)
                .is_err()
        );
        drop(store);
        let reopened = open(&dir.0, ROOT, false, &Uuid::new_v4().to_string(), BOOT).unwrap();
        let inventory = reopened.inventory().unwrap();
        assert_eq!(inventory["highestAdmittedOperationSeq"], 1);
        assert_eq!(inventory["items"][0]["state"], "not-admitted");
        assert_eq!(inventory["items"][0]["operationId"], e.operation_id);
        assert_eq!(
            inventory["items"][0]["executionGenerationId"],
            e.generation_id
        );
        assert_eq!(inventory["items"][0]["operationSeq"], e.operation_seq);
        assert_eq!(inventory["items"][0]["leaseId"], e.lease_id);
        assert_eq!(inventory["items"][0]["scopeKey"], "scope");
        assert_eq!(inventory["items"][0]["jobName"], job(&e));
        assert!(inventory["items"][0]["pid"].is_null());
        assert!(inventory["items"][0]["creationTicks"].is_null());
        assert!(inventory["items"][0]["proof"].is_null());
    }

    #[test]
    fn failed_refusal_commit_does_not_advance_the_witness() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        store.db.execute_batch("CREATE TRIGGER fail_refusal BEFORE INSERT ON executions WHEN NEW.state='not-admitted' BEGIN SELECT RAISE(FAIL, 'test'); END;").unwrap();
        let e = execution(1);
        assert!(store.refuse(&owner, &e, "scope", &job(&e), 80, 24).is_err());
        assert_eq!(store.highest_seq, 0);
        assert!(store.records().unwrap().is_empty());
    }

    #[test]
    fn v4_migrates_without_losing_evidence_and_fences_incarnations() {
        let dir = Dir::new();
        let mut store = open(&dir.0, ROOT, true, INSTANCE, BOOT).unwrap();
        let owner = Authority {
            epoch: 1,
            instance: OWNER.into(),
        };
        store.open_epoch(&owner).unwrap();
        let e = execution(1);
        store.admit(&owner, &e, "scope", &job(&e), 80, 24).unwrap();
        store.started(&e.generation_id, 42, "123456").unwrap();
        drop(store);

        let controller_instance = Uuid::new_v4().to_string();
        let mut store = open(&dir.0, ROOT, false, &controller_instance, BOOT).unwrap();
        store.enable_readoption().unwrap();
        store
            .bind_incarnation_instance(&controller_instance)
            .unwrap();
        assert!(store.open_incarnation(&owner, 5).is_ok());
        assert!(store.open_incarnation(&owner, 5).is_err());
        let new_lease = Uuid::new_v4().to_string();
        let readoption = Uuid::new_v4().to_string();
        let stream = Uuid::new_v4().to_string();
        assert!(
            store
                .record_readoption(
                    Readoption {
                        authority: &owner,
                        operation: &readoption,
                        sequence: 2,
                        generation: &e.generation_id,
                        old_lease: &e.lease_id,
                        new_lease: &new_lease,
                        stream: &stream,
                    },
                    || false,
                )
                .is_err()
        );
        assert_eq!(store.highest_seq, 1);
        assert_eq!(
            store.inventory().unwrap()["items"][0]["leaseId"],
            e.lease_id
        );
        store
            .record_readoption(
                Readoption {
                    authority: &owner,
                    operation: &readoption,
                    sequence: 2,
                    generation: &e.generation_id,
                    old_lease: &e.lease_id,
                    new_lease: &new_lease,
                    stream: &stream,
                },
                || true,
            )
            .unwrap();
        assert!(
            store
                .record_readoption(
                    Readoption {
                        authority: &owner,
                        operation: &Uuid::new_v4().to_string(),
                        sequence: 3,
                        generation: &e.generation_id,
                        old_lease: &e.lease_id,
                        new_lease: &Uuid::new_v4().to_string(),
                        stream: &Uuid::new_v4().to_string()
                    },
                    || true
                )
                .is_err()
        );
        drop(store);

        let replacement_instance = Uuid::new_v4().to_string();
        let mut reopened = open(&dir.0, ROOT, false, &replacement_instance, BOOT).unwrap();
        assert_eq!(reopened.highest_epoch, 1);
        assert_eq!(reopened.highest_incarnation, 5);
        assert_eq!(reopened.highest_seq, 2);
        let item = &reopened.inventory().unwrap()["items"][0];
        assert_eq!(item["operationId"], e.operation_id);
        assert_eq!(item["operationSeq"], 1);
        assert_eq!(item["leaseId"], new_lease);
        assert_eq!(item["pid"], 42);
        assert!(reopened.open_incarnation(&owner, 5).is_err());
        assert!(reopened.open_incarnation(&owner, 6).is_ok());
        reopened
            .bind_incarnation_instance(&replacement_instance)
            .unwrap();
        assert_eq!(reopened.highest_incarnation, 0);
        assert!(reopened.open_incarnation(&owner, 1).is_ok());
    }
}
