//! Bounded session export streams.

use super::*;

#[derive(Debug)]
pub(super) struct ExportSessionState {
    pub(super) thread_id: String,
    pub(super) data: Mutex<Vec<u8>>,
    sha256: Mutex<Option<String>>,
    pub(super) finished: AtomicBool,
    pub(super) error: Mutex<Option<String>>,
    pub(super) cancelled: AtomicBool,
    pub(super) last_access_ms: Mutex<u128>,
    pub(super) condvar: Condvar,
}

pub(super) struct ExportStreamWriter {
    pub(super) state: Arc<ExportSessionState>,
}

impl Write for ExportStreamWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.state.cancelled.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "export cancelled",
            ));
        }
        let mut guard = lock_mutex(&self.state.data);
        if guard.len().saturating_add(buf.len()) > SESSION_EXPORT_BUFFER_LIMIT {
            return Err(std::io::Error::other("export buffer limit exceeded"));
        }
        guard.extend_from_slice(buf);
        self.state.condvar.notify_all();
        Ok(buf.len())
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

        self.sweep_expired_exports();
        let export_id = Uuid::new_v4().to_string();
        let now_ms = current_unix_ms();
        let state = Arc::new(ExportSessionState {
            thread_id: thread_id.to_owned(),
            data: Mutex::new(Vec::new()),
            sha256: Mutex::new(None),
            finished: AtomicBool::new(false),
            error: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            last_access_ms: Mutex::new(now_ms),
            condvar: Condvar::new(),
        });

        {
            let mut guard = lock_mutex(&self.exports);
            if guard.len() >= 16 {
                return Err("Too many active session exports.".to_owned());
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
            match export_session(&db_path, &thread_owned, None, &mut writer, &mut stderr_sink) {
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

        let expires_at = (now_ms + SESSION_EXPORT_IDLE_TTL_MS) as u64;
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

        let state = {
            let guard = lock_mutex(&self.exports);
            guard.get(export_id).cloned()
        }
        .ok_or_else(|| "Session export not found or expired.".to_owned())?;
        if state.thread_id != thread_id {
            return Err("Session export does not match threadId.".to_owned());
        }
        *lock_mutex(&state.last_access_ms) = current_unix_ms();

        let deadline = Instant::now() + Duration::from_secs(20);
        let (chunk, next_offset, finished, digest) = {
            let mut buf_guard = lock_mutex(&state.data);
            loop {
                is_active()?;
                if state.cancelled.load(Ordering::SeqCst) {
                    return Err("Session export was cancelled.".to_owned());
                }
                if let Some(err) = lock_mutex(&state.error).clone() {
                    return Err(err);
                }
                if offset > buf_guard.len() && state.finished.load(Ordering::SeqCst) {
                    return Err("Session export offset exceeds snapshot length.".to_owned());
                }
                if buf_guard.len() > offset || state.finished.load(Ordering::SeqCst) {
                    break;
                }
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                let (next_guard, _) = state
                    .condvar
                    .wait_timeout(buf_guard, rem)
                    .unwrap_or_else(|p| p.into_inner());
                buf_guard = next_guard;
            }
            let available = buf_guard.len().saturating_sub(offset);
            let take = available.min(SESSION_EXPORT_CHUNK_BYTES);
            let slice = if take > 0 {
                buf_guard[offset..offset + take].to_vec()
            } else {
                Vec::new()
            };
            let is_done = take == 0 && state.finished.load(Ordering::SeqCst);
            let sha = if is_done {
                lock_mutex(&state.sha256).clone()
            } else {
                None
            };
            (slice, offset + take, is_done, sha)
        };

        if finished {
            lock_mutex(&self.exports).remove(export_id);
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

    pub(super) fn handle_sessions_export_cancel(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let thread_id = req_nonempty_str(command, "threadId", 200)?;
        let export_id = req_nonempty_str(command, "exportId", 64)?;
        validate_uuid(export_id, "exportId")?;
        if let Some(state) = lock_mutex(&self.exports).remove(export_id) {
            if state.thread_id != thread_id {
                return Err("Session export does not match threadId.".to_owned());
            }
            state.cancelled.store(true, Ordering::SeqCst);
            state.condvar.notify_all();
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
        let mut guard = lock_mutex(&self.exports);
        guard.retain(|_, state| {
            let last = *lock_mutex(&state.last_access_ms);
            now_ms.saturating_sub(last) <= SESSION_EXPORT_IDLE_TTL_MS
        });
    }
}
