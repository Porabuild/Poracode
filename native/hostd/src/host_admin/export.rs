//! Bounded session export streams. One snapshot is exported at a time.

use std::collections::VecDeque;

use super::*;

const EXPORT_UNKNOWN: &str =
    "This export is unknown or has expired. Start a new export in the same profile.";
const MAX_RETIRED_EXPORTS: usize = 32;

/// Export identities that ended, so that cancelling them again still succeeds.
pub(super) type RetiredExports = Mutex<std::collections::VecDeque<(String, String)>>;

#[derive(Debug)]
pub(super) struct ExportSessionState {
    pub(super) thread_id: String,
    /// Exported bytes the reader has not taken yet.
    pub(super) data: Mutex<VecDeque<u8>>,
    sha256: Mutex<Option<String>>,
    pub(super) finished: AtomicBool,
    pub(super) error: Mutex<Option<String>>,
    pub(super) cancelled: AtomicBool,
    pub(super) last_access_ms: Mutex<u128>,
    created_ms: u128,
    /// The offset the next read must ask for.
    offset: Mutex<usize>,
    pub(super) condvar: Condvar,
}

pub(super) struct ExportStreamWriter {
    pub(super) state: Arc<ExportSessionState>,
}

impl Write for ExportStreamWriter {
    /// Waits for the reader once the buffer is full, for as long as there may
    /// still be one.
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let stopped = |reason| std::io::Error::new(std::io::ErrorKind::BrokenPipe, reason);
        let mut data = lock_mutex(&self.state.data);
        loop {
            if self.state.cancelled.load(Ordering::SeqCst) {
                return Err(stopped("export cancelled"));
            }
            let room = SESSION_EXPORT_BUFFER_LIMIT.saturating_sub(data.len());
            if room > 0 {
                let taken = room.min(buf.len());
                data.extend(&buf[..taken]);
                self.state.condvar.notify_all();
                return Ok(taken);
            }
            let idle = current_unix_ms().saturating_sub(*lock_mutex(&self.state.last_access_ms));
            if idle >= SESSION_EXPORT_IDLE_TTL_MS {
                return Err(stopped("export abandoned by its reader"));
            }
            data = self
                .state
                .condvar
                .wait_timeout(data, Duration::from_millis(100))
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl HostAdminService {
    pub(super) fn handle_sessions_export_start(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let raw = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)?;
        if raw.get("id").and_then(Value::as_str) != Some(thread_id) {
            return Err(
                "Persisted session not found in this profile. Run sessions list.".to_owned(),
            );
        }
        is_active()?;
        if let Some(native) = &self.native_supervisor {
            native.flush_runtime_events(thread_id);
        }
        let history = self.db.read_runtime_gap_state(thread_id)?;
        if history.gap.is_some() {
            return Err(
                "Thread has an unacknowledged runtime history gap; acknowledge the gap before exporting."
                    .to_owned(),
            );
        }
        let notice = history.notice.map(|notice| notice.to_string());

        self.sweep_expired_exports();
        let export_id = Uuid::new_v4().to_string();
        let now_ms = current_unix_ms();
        let state = Arc::new(ExportSessionState {
            thread_id: thread_id.to_owned(),
            data: Mutex::new(VecDeque::new()),
            sha256: Mutex::new(None),
            finished: AtomicBool::new(false),
            error: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            last_access_ms: Mutex::new(now_ms),
            created_ms: now_ms,
            offset: Mutex::new(0),
            condvar: Condvar::new(),
        });

        {
            let mut guard = lock_mutex(&self.exports);
            if !guard.is_empty() {
                return Err(
                    "Another session export is active. Finish it or wait for its idle lease to expire."
                        .to_owned(),
                );
            }
            guard.insert(export_id.clone(), Arc::clone(&state));
        }

        let db_path = self.config.database_path.clone();
        let thread_owned = thread_id.to_owned();
        let worker_state = Arc::clone(&state);
        thread::spawn(move || {
            let mut writer = ExportStreamWriter {
                state: Arc::clone(&worker_state),
            };
            let mut stderr_sink = std::io::sink();
            let notice = notice.as_deref();
            match export_session(
                &db_path,
                &thread_owned,
                notice,
                &mut writer,
                &mut stderr_sink,
            ) {
                Ok(summary) => {
                    *lock_mutex(&worker_state.sha256) = Some(summary.sha256);
                    worker_state.finished.store(true, Ordering::SeqCst);
                    worker_state.condvar.notify_all();
                }
                Err(err) => {
                    *lock_mutex(&worker_state.error) = Some(err.to_string());
                    worker_state.finished.store(true, Ordering::SeqCst);
                    worker_state.condvar.notify_all();
                }
            }
        });

        let expires_at = (now_ms + SESSION_EXPORT_MAX_AGE_MS) as u64;
        Ok(json!({
            "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
            "scope": "persisted-thread",
            "threadId": thread_id,
            "exportId": export_id,
            "format": "poracode-session-json",
            "chunkBytes": SESSION_EXPORT_CHUNK_BYTES,
            "expiresAt": expires_at,
        }))
    }

    pub(super) fn handle_sessions_export_read(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let export_id = req_nonempty_str(command, "exportId", 64)?;
        validate_uuid(export_id, "exportId")?;
        let offset = command
            .get("offset")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative export offset.".to_owned())?
            as usize;

        self.sweep_expired_exports();
        let state = lock_mutex(&self.exports)
            .get(export_id)
            .cloned()
            .filter(|state| state.thread_id == thread_id)
            .ok_or_else(|| EXPORT_UNKNOWN.to_owned())?;
        if offset != *lock_mutex(&state.offset) {
            return Err("Export offset mismatch; restart the export.".to_owned());
        }
        *lock_mutex(&state.last_access_ms) = current_unix_ms();

        let chunk = self.next_export_chunk(&state, is_active);
        let (chunk, finished, digest) = match chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                self.retire_export(export_id);
                return Err(error);
            }
        };
        let next_offset = offset + chunk.len();
        *lock_mutex(&state.offset) = next_offset;

        if finished {
            self.retire_export(export_id);
            let sha256 = digest.ok_or_else(|| "Session export missing final digest.".to_owned())?;
            return Ok(json!({
                "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
                "scope": "persisted-thread",
                "threadId": thread_id,
                "exportId": export_id,
                "offset": offset,
                "nextOffset": offset,
                "data": "",
                "sha256": sha256,
                "finished": true,
            }));
        }

        let encoded = STANDARD.encode(&chunk);
        Ok(json!({
            "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
            "scope": "persisted-thread",
            "threadId": thread_id,
            "exportId": export_id,
            "offset": offset,
            "nextOffset": next_offset,
            "data": encoded,
            "finished": false,
        }))
    }

    /// The next chunk, or an empty one with the digest once all was read.
    fn next_export_chunk(
        &self,
        state: &ExportSessionState,
        is_active: ActiveGuard<'_>,
    ) -> Result<(Vec<u8>, bool, Option<String>), String> {
        let mut data = lock_mutex(&state.data);
        loop {
            is_active()?;
            if state.cancelled.load(Ordering::SeqCst) {
                return Err("Session export was cancelled or expired.".to_owned());
            }
            if let Some(error) = lock_mutex(&state.error).clone() {
                return Err(error);
            }
            if !data.is_empty() || state.finished.load(Ordering::SeqCst) {
                break;
            }
            data = state
                .condvar
                .wait_timeout(data, Duration::from_millis(100))
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        let take = data.len().min(SESSION_EXPORT_CHUNK_BYTES);
        if take > 0 {
            let chunk = data.drain(..take).collect();
            state.condvar.notify_all();
            return Ok((chunk, false, None));
        }
        let digest = lock_mutex(&state.sha256).clone();
        Ok((Vec::new(), true, digest))
    }

    fn retire_export(&self, export_id: &str) {
        let Some(state) = lock_mutex(&self.exports).remove(export_id) else {
            return;
        };
        state.cancelled.store(true, Ordering::SeqCst);
        state.condvar.notify_all();
        let mut retired = lock_mutex(&self.retired_exports);
        retired.push_back((export_id.to_owned(), state.thread_id.clone()));
        while retired.len() > MAX_RETIRED_EXPORTS {
            retired.pop_front();
        }
    }

    pub(super) fn handle_sessions_export_cancel(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let export_id = req_nonempty_str(command, "exportId", 64)?;
        validate_uuid(export_id, "exportId")?;
        let active = lock_mutex(&self.exports)
            .get(export_id)
            .is_some_and(|state| state.thread_id == thread_id);
        if active {
            self.retire_export(export_id);
        } else if !lock_mutex(&self.retired_exports)
            .iter()
            .any(|(id, thread)| id == export_id && thread == thread_id)
        {
            return Err(EXPORT_UNKNOWN.to_owned());
        }
        Ok(json!({
            "formatVersion": SESSION_EXPORT_FORMAT_VERSION,
            "scope": "persisted-thread",
            "threadId": thread_id,
            "exportId": export_id,
            "closed": true,
        }))
    }

    pub(super) fn sweep_expired_exports(&self) {
        let now_ms = current_unix_ms();
        let expired: Vec<String> = lock_mutex(&self.exports)
            .iter()
            .filter(|(_, state)| {
                let last = *lock_mutex(&state.last_access_ms);
                now_ms.saturating_sub(last) >= SESSION_EXPORT_IDLE_TTL_MS
                    || now_ms.saturating_sub(state.created_ms) >= SESSION_EXPORT_MAX_AGE_MS
            })
            .map(|(id, _)| id.clone())
            .collect();
        for export_id in expired {
            self.retire_export(&export_id);
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn an_export_larger_than_the_buffer_waits_for_its_reader() {
        let state = Arc::new(ExportSessionState {
            thread_id: "thread".to_owned(),
            data: Mutex::new(VecDeque::new()),
            sha256: Mutex::new(None),
            finished: AtomicBool::new(false),
            error: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            last_access_ms: Mutex::new(current_unix_ms()),
            created_ms: current_unix_ms(),
            offset: Mutex::new(0),
            condvar: Condvar::new(),
        });
        let mut writer = ExportStreamWriter {
            state: Arc::clone(&state),
        };
        let total = SESSION_EXPORT_BUFFER_LIMIT * 2 + 5;
        let written = thread::spawn(move || writer.write_all(&vec![7; total]));

        let mut read = 0;
        while read < total {
            let mut data = lock_mutex(&state.data);
            assert!(data.len() <= SESSION_EXPORT_BUFFER_LIMIT);
            read += data.len();
            data.clear();
            state.condvar.notify_all();
            drop(data);
            thread::yield_now();
        }
        written.join().expect("writer").expect("written");
        assert_eq!(read, total);
    }
}
