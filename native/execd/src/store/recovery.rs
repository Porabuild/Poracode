use super::*;

const DISK_RESERVE_BYTES: u64 = 16 * 1024 * 1024;

#[cfg(unix)]
fn available_bytes(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return None;
    }
    let stat = unsafe { stat.assume_init() };
    Some(
        (u128::from(stat.f_bavail) * u128::from(stat.f_frsize))
            .try_into()
            .unwrap_or(u64::MAX),
    )
}

#[cfg(windows)]
fn available_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows::core::PCWSTR;
    let path: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available = 0;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(path.as_ptr()), Some(&mut available), None, None) }.ok()?;
    Some(available)
}

fn has_disk_headroom(available: Option<u64>) -> bool {
    available.is_some_and(|bytes| bytes >= DISK_RESERVE_BYTES)
}

#[derive(Debug, PartialEq, Eq)]
pub enum FinalDisposition {
    Unknown,
    Pending(u64, u64),
    Acknowledged,
    Gap,
}

impl Store {
    pub fn migration_id(&self) -> Option<&str> {
        self.migration_id.as_deref()
    }

    pub(super) fn enable_v6(&mut self, migration: &str) -> Result<(), StoreOpenError> {
        if let Some(id) = self.migration_id.as_deref() {
            return if id == migration {
                Ok(())
            } else {
                Err(StoreOpenError::Invalid)
            };
        }
        self.enable_readoption()?;
        let tx = self.db.transaction().map_err(|_| ())?;
        tx.execute_batch("CREATE TABLE recovery_meta(id INTEGER PRIMARY KEY CHECK(id=1),
            migration_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0 AND revision<=9007199254740991),
            fence_key TEXT, fence_revision INTEGER, receipt_key TEXT, receipt_revision INTEGER);
            CREATE TABLE final_dispositions(generation_id TEXT COLLATE NOCASE PRIMARY KEY,
            disposition TEXT NOT NULL CHECK(disposition IN ('unknown','pending','acknowledged','gap')),
            from_byte INTEGER, to_byte INTEGER,
            CHECK((disposition='pending' AND from_byte IS NOT NULL AND to_byte IS NOT NULL AND from_byte>=0 AND to_byte>=from_byte)
              OR (disposition!='pending' AND from_byte IS NULL AND to_byte IS NULL)));
            INSERT INTO final_dispositions SELECT generation_id,'unknown',NULL,NULL FROM executions;
            CREATE INDEX executions_live_seq ON executions(operation_seq) WHERE state NOT IN ('retired','not-admitted');
            CREATE INDEX readoptions_generation_seq ON readoptions(generation_id,operation_seq);
            CREATE INDEX readoptions_old_lease ON readoptions(old_lease_id);
            CREATE INDEX final_pending ON final_dispositions(disposition);
            CREATE TRIGGER recovery_execution_insert AFTER INSERT ON executions BEGIN
              INSERT INTO final_dispositions VALUES(NEW.generation_id,'unknown',NULL,NULL);
              UPDATE recovery_meta SET revision=revision+1,fence_key=NULL,fence_revision=NULL WHERE id=1; END;
            CREATE TRIGGER recovery_execution_update AFTER UPDATE ON executions BEGIN
              UPDATE recovery_meta SET revision=revision+1,fence_key=NULL,fence_revision=NULL WHERE id=1; END;
            CREATE TRIGGER recovery_readoption_insert AFTER INSERT ON readoptions BEGIN
              UPDATE recovery_meta SET revision=revision+1,fence_key=NULL,fence_revision=NULL WHERE id=1; END;
            CREATE TRIGGER recovery_state_update AFTER UPDATE OF highest_epoch,authority,highest_seq,highest_incarnation,incarnation_instance ON state BEGIN
              UPDATE recovery_meta SET revision=revision+1,fence_key=NULL,fence_revision=NULL WHERE id=1; END;
            CREATE TRIGGER recovery_final_update AFTER UPDATE ON final_dispositions BEGIN
              UPDATE recovery_meta SET revision=revision+1,fence_key=NULL,fence_revision=NULL WHERE id=1; END;"
        ).map_err(|_| ())?;
        tx.execute(
            "INSERT INTO recovery_meta(id,migration_id,revision) VALUES(1,?1,1)",
            params![migration],
        )
        .map_err(|_| ())?;
        tx.pragma_update(None, "user_version", RECOVERY_SCHEMA_VERSION)
            .map_err(|_| ())?;
        tx.commit().map_err(|_| ())?;
        self.migration_id = Some(migration.to_owned());
        Ok(())
    }

    pub fn inventory_revision(&self) -> Result<u64, ()> {
        self.db
            .query_row("SELECT revision FROM recovery_meta WHERE id=1", [], |r| {
                sql_u64(r, 0)
            })
            .map_err(|_| ())
    }

    pub fn bump_inventory_revision(&mut self) -> Result<(), ()> {
        let n = self.db.execute("UPDATE recovery_meta SET revision=revision+1,fence_key=NULL,fence_revision=NULL WHERE id=1", []).map_err(|_| ())?;
        if n == 1 { Ok(()) } else { Err(()) }
    }

    pub fn inventory_count(&self) -> Result<u64, ()> {
        self.db
            .query_row("SELECT count(*) FROM executions", [], |r| sql_u64(r, 0))
            .map_err(|_| ())
    }

    fn record_page(&self, after_seq: u64, limit: usize, live: bool) -> Result<Vec<Record>, ()> {
        if limit == 0 || limit > 128 {
            return Err(());
        }
        let sql = format!(
            "SELECT operation_id,operation_seq,generation_id,lease_id,scope_key,state,pid,creation_ticks,job_name,proof,session_id,exit_code FROM executions WHERE operation_seq>?1 {} ORDER BY operation_seq LIMIT ?2",
            if live {
                "AND state NOT IN ('retired','not-admitted')"
            } else {
                ""
            }
        );
        let mut stmt = self.db.prepare(&sql).map_err(|_| ())?;
        let rows = stmt
            .query_map(
                params![sql_i64(after_seq)?, limit as i64],
                Self::decode_record,
            )
            .map_err(|_| ())?;
        let records = rows.collect::<Result<Vec<_>, _>>().map_err(|_| ())?;
        for record in &records {
            Self::validate_record(record, &self.root_id, self.highest_seq)?;
        }
        Ok(records)
    }

    pub fn inventory_page(&self, after_seq: u64, limit: usize) -> Result<Vec<Record>, ()> {
        self.record_page(after_seq, limit, false)
    }

    pub fn unsettled_page(&self, after_seq: u64, limit: usize) -> Result<Vec<Record>, ()> {
        self.record_page(after_seq, limit, true)
    }

    pub(super) fn has_disk_headroom(&self) -> bool {
        has_disk_headroom(available_bytes(&self.directory))
    }

    pub fn live_capacity(&self) -> Result<bool, ()> {
        if !self.has_disk_headroom() {
            return Ok(false);
        }
        // Reserve room for every live generation's final output. A range can
        // become pending before the retirement transition, so count it once.
        let outstanding: i64 = self
            .db
            .query_row(
                "SELECT (SELECT count(*) FROM final_dispositions WHERE disposition='pending')
                    + (SELECT count(*) FROM executions e
                       WHERE e.state NOT IN ('retired','not-admitted')
                         AND NOT EXISTS (SELECT 1 FROM final_dispositions f
                             WHERE f.generation_id=e.generation_id AND f.disposition='pending'))",
                [],
                |r| r.get(0),
            )
            .map_err(|_| ())?;
        Ok(outstanding < MAX_RECORDS)
    }

    pub fn fence_receipt(&self, key: &str, revision: u64) -> Result<(), ()> {
        if key.is_empty() || key.len() > 8192 {
            return Err(());
        }
        let n = self.db.execute("UPDATE recovery_meta SET fence_key=?1,fence_revision=?2 WHERE id=1 AND revision=?2 AND (fence_key IS NULL OR (fence_key=?1 AND fence_revision=?2))",
            params![key, sql_i64(revision)?]).map_err(|_| ())?;
        if n == 1 { Ok(()) } else { Err(()) }
    }

    pub fn accept_receipt(&self, key: &str, revision: u64) -> Result<(), ()> {
        let n = self.db.execute("UPDATE recovery_meta SET receipt_key=?1,receipt_revision=?2 WHERE id=1 AND revision=?2 AND fence_key=?1 AND fence_revision=?2",
            params![key, sql_i64(revision)?]).map_err(|_| ())?;
        if n == 1 { Ok(()) } else { Err(()) }
    }

    pub fn clear_fence(&self) -> Result<(), ()> {
        self.db
            .execute(
                "UPDATE recovery_meta SET fence_key=NULL,fence_revision=NULL WHERE id=1",
                [],
            )
            .map_err(|_| ())?;
        Ok(())
    }

    pub fn final_disposition(&self, generation: &str) -> Result<FinalDisposition, ()> {
        let (state, from, to): (String, Option<i64>, Option<i64>) = self.db.query_row(
            "SELECT disposition,from_byte,to_byte FROM final_dispositions WHERE generation_id=?1", params![generation],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|_| ())?;
        match (state.as_str(), from, to) {
            ("unknown", None, None) => Ok(FinalDisposition::Unknown),
            ("acknowledged", None, None) => Ok(FinalDisposition::Acknowledged),
            ("gap", None, None) => Ok(FinalDisposition::Gap),
            ("pending", Some(a), Some(b)) if a >= 0 && b >= a && b as u64 <= MAX_SAFE_INTEGER => {
                Ok(FinalDisposition::Pending(a as u64, b as u64))
            }
            _ => Err(()),
        }
    }

    pub fn set_final_range(
        &mut self,
        generation: &str,
        range: Option<(u64, u64)>,
    ) -> Result<(), ()> {
        let old = self.final_disposition(generation)?;
        let (state, from, to) = match range {
            Some((a, b))
                if a <= b
                    && b <= MAX_SAFE_INTEGER
                    && (matches!(old, FinalDisposition::Unknown)
                        || matches!(old, FinalDisposition::Pending(x,y) if a >= x && b == y)) =>
            {
                ("pending", Some(sql_i64(a)?), Some(sql_i64(b)?))
            }
            None if matches!(
                old,
                FinalDisposition::Unknown
                    | FinalDisposition::Pending(..)
                    | FinalDisposition::Acknowledged
            ) =>
            {
                ("acknowledged", None, None)
            }
            _ => return Err(()),
        };
        self.db.execute("UPDATE final_dispositions SET disposition=?2,from_byte=?3,to_byte=?4 WHERE generation_id=?1",
            params![generation,state,from,to]).map_err(|_| ())?;
        Ok(())
    }

    pub fn mark_final_gap(&mut self, generation: &str) -> Result<(), ()> {
        let n = self.db.execute("UPDATE final_dispositions SET disposition='gap',from_byte=NULL,to_byte=NULL WHERE generation_id=?1 AND disposition IN ('unknown','pending','gap')",
            params![generation]).map_err(|_| ())?;
        if n == 1 { Ok(()) } else { Err(()) }
    }

    pub(super) fn validate_recovery(&self) -> Result<(), ()> {
        let (revision, count, dispositions): (i64,i64,i64) = self.db.query_row(
            "SELECT revision,(SELECT count(*) FROM executions),(SELECT count(*) FROM final_dispositions) FROM recovery_meta WHERE id=1",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|_| ())?;
        if revision <= 0 || revision as u64 > MAX_SAFE_INTEGER || count != dispositions {
            return Err(());
        }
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
            let (operation, seq, generation, old, new, stream, epoch) = row.map_err(|_| ())?;
            let record = self.record_by_generation(&generation)?.ok_or(())?;
            if !is_uuid(&operation)
                || !is_uuid(&generation)
                || !is_uuid(&old)
                || !is_uuid(&new)
                || !is_uuid(&stream)
                || old.eq_ignore_ascii_case(&new)
                || seq <= record.execution.operation_seq
                || seq > self.highest_seq
                || epoch == 0
                || epoch > self.highest_epoch
            {
                return Err(());
            }
            let conflict: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM executions WHERE operation_id=?1 OR operation_seq=?2
                OR (lease_id IN (?3,?4) AND generation_id!=?5 COLLATE NOCASE))",
                params![operation,sql_i64(seq)?,old,new,generation], |r| r.get(0)).map_err(|_| ())?;
            if conflict {
                return Err(());
            }
            let previous: Option<String> = self.db.query_row("SELECT new_lease_id FROM readoptions WHERE generation_id=?1 AND operation_seq<?2 ORDER BY operation_seq DESC LIMIT 1",
                params![generation,sql_i64(seq)?], |r| r.get(0)).optional().map_err(|_| ())?;
            if previous.is_some_and(|p| !p.eq_ignore_ascii_case(&old)) {
                return Err(());
            }
            let later: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM readoptions WHERE generation_id=?1 AND operation_seq>?2)",
                params![generation,sql_i64(seq)?], |r| r.get(0)).map_err(|_| ())?;
            if !later && !record.execution.lease_id.eq_ignore_ascii_case(&new) {
                return Err(());
            }
        }
        let mut after = 0;
        loop {
            let page = self.inventory_page(after, 128)?;
            if page.is_empty() {
                break;
            }
            for record in page {
                self.final_disposition(&record.execution.generation_id)?;
                after = record.execution.operation_seq;
            }
        }
        Ok(())
    }

    pub(super) fn mark_restarted_outputs(&self) -> Result<(), ()> {
        self.db.execute("UPDATE final_dispositions SET disposition='gap',from_byte=NULL,to_byte=NULL WHERE disposition IN ('unknown','pending') AND generation_id IN (SELECT generation_id FROM executions WHERE state!='not-admitted')", [])
            .map_err(|_| ())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disk_admission_requires_known_headroom() {
        assert!(!has_disk_headroom(None));
        assert!(!has_disk_headroom(Some(DISK_RESERVE_BYTES - 1)));
        assert!(has_disk_headroom(Some(DISK_RESERVE_BYTES)));
    }
}
