//! Copying finished turns into project memory.

use super::*;

impl DurableServices {
    /// Run one bounded memory capture pass enforcing B4 limits:
    /// - max `MEMORY_CAPTURE_MAX_ROWS_PER_PASS` (500) rows per pass
    /// - max `MEMORY_CAPTURE_MAX_BYTES_PER_PASS` (2 MiB) bytes per pass
    /// - skips pre-opt-in threads and suppressed assistant text
    pub fn run_memory_capture_pass(&self, now_ms_val: u64) -> Result<MemoryCaptureStats, String> {
        if self.shutdown.is_triggered() {
            return Ok(MemoryCaptureStats::default());
        }
        let shared_settings = match self
            .settings
            .as_ref()
            .and_then(|s| s.persisted_settings_for_keys(&["memory"]))
        {
            Some(settings) => settings,
            None => {
                crate::settings_authority::read_compat_shared_object(
                    self.settings.as_deref(),
                    Some(&self.db),
                )?
                .0
            }
        };
        let memory_cfg = shared_settings.get("memory").unwrap_or(&Value::Null);
        let enabled = memory_capture_enabled(&shared_settings);
        let activating = {
            let mut st = lock_unpoisoned(&self.memory_state);
            let act = st.was_enabled == Some(false) && enabled;
            st.was_enabled = Some(enabled);
            if !enabled {
                return Ok(MemoryCaptureStats::default());
            }
            let need_admit = act || !st.admitted;
            (act, need_admit)
        };
        if activating.1 {
            self.db
                .execute_op(
                    "start_memory_capture",
                    &json!({
                        "onlyIfMissing": !activating.0,
                        "now": format_iso_ms(now_ms_val),
                    }),
                )
                .map_err(|e| e.message)?;
            lock_unpoisoned(&self.memory_state).admitted = true;
        }

        let mut stats = MemoryCaptureStats::default();
        let delete_policy = memory_cfg
            .get("deletePolicy")
            .and_then(Value::as_str)
            .unwrap_or("forget");

        // Drain bounded spool rows first (at most 25 rows returned by writer).
        let spool = self
            .db
            .execute_op("read_memory_spool", &json!({}))
            .map_err(|e| e.message)?;
        if let Some(items) = spool.as_array() {
            for item in items {
                let Some(spool_id) = item.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if delete_policy == "spool" {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    let analyzed = self
                        .db
                        .execute_op(
                            "analyze_memory_observations",
                            &json!({ "kind": "user", "text": text }),
                        )
                        .map_err(|e| e.message)?;
                    let obs = analyzed
                        .get("observations")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    let captured = self
                        .db
                        .execute_op(
                            "capture_memory",
                            &json!({
                                "origin": "spool",
                                "spoolId": spool_id,
                                "threadId": item.get("threadId").cloned().unwrap_or(Value::Null),
                                "projectId": item.get("projectId").cloned().unwrap_or(Value::Null),
                                "repoKey": Value::Null,
                                "now": format_iso_ms(now_ms_val),
                                "observations": obs,
                            }),
                        )
                        .map_err(|e| e.message)?;
                    if captured == Value::Bool(true) {
                        stats.spooled += 1;
                    }
                } else {
                    self.db
                        .execute_op("delete_memory_spool", &json!({ "id": spool_id }))
                        .map_err(|e| e.message)?;
                }
            }
        }

        let settle_ms = memory_cfg
            .get("settleSeconds")
            .and_then(Value::as_i64)
            .map(|s| s.saturating_mul(1000))
            .unwrap_or(DEFAULT_MEMORY_SETTLE_MS);
        let mut remaining_rows = MEMORY_CAPTURE_MAX_ROWS_PER_PASS;
        let mut remaining_bytes = MEMORY_CAPTURE_MAX_BYTES_PER_PASS;
        let mut after = String::new();
        let max_batch = 25usize;

        while stats.captured < max_batch && remaining_rows > 0 && remaining_bytes > 0 {
            if self.shutdown.is_triggered() {
                break;
            }
            let slice = self
                .db
                .execute_op(
                    "read_memory_capture_slice",
                    &json!({
                        "nowMs": now_ms_val,
                        "settleMs": settle_ms,
                        "remainingRows": remaining_rows,
                        "remainingBytes": remaining_bytes,
                        "after": after,
                    }),
                )
                .map_err(|e| e.message)?;
            if slice.is_null() {
                break;
            }
            let Some(thread_id) = slice.get("threadId").and_then(Value::as_str) else {
                break;
            };
            let project_id = slice.get("projectId").and_then(Value::as_str).unwrap_or("");
            let expected_cursor = slice
                .get("expectedCursor")
                .and_then(Value::as_i64)
                .unwrap_or(-1);
            let cursor = slice.get("cursor").and_then(Value::as_i64).unwrap_or(-1);
            let rows = u32::try_from(slice.get("rows").and_then(Value::as_u64).unwrap_or(0))
                .unwrap_or(MEMORY_CAPTURE_MAX_ROWS_PER_PASS);
            let bytes = usize::try_from(slice.get("bytes").and_then(Value::as_u64).unwrap_or(0))
                .unwrap_or(MEMORY_CAPTURE_MAX_BYTES_PER_PASS);
            let text = slice.get("text").and_then(Value::as_str).unwrap_or("");

            remaining_rows = remaining_rows.saturating_sub(rows);
            remaining_bytes = remaining_bytes.saturating_sub(bytes);
            stats.rows_inspected = stats.rows_inspected.saturating_add(rows);
            stats.bytes_inspected = stats.bytes_inspected.saturating_add(bytes);
            after = thread_id.to_owned();

            let updated_at = format_iso_ms(now_ms_val);
            if text.len() < 8 {
                if text.is_empty() && rows > 0 {
                    stats.skipped_historical += 1;
                }
                self.db
                    .execute_op(
                        "set_memory_thread_state",
                        &json!({
                            "threadId": thread_id,
                            "cursor": cursor,
                            "expectedCursor": expected_cursor,
                            "updatedAt": updated_at,
                        }),
                    )
                    .map_err(|e| e.message)?;
                continue;
            }
            let analyzed = self
                .db
                .execute_op(
                    "analyze_memory_observations",
                    &json!({ "kind": "user", "text": text }),
                )
                .map_err(|e| e.message)?;
            let obs = analyzed
                .get("observations")
                .cloned()
                .unwrap_or_else(|| json!([]));
            match self.db.execute_op(
                "capture_memory",
                &json!({
                    "origin": "thread",
                    "expectedCursor": expected_cursor,
                    "cursor": cursor,
                    "observations": obs,
                    "threadId": thread_id,
                    "projectId": project_id,
                    "repoKey": Value::Null,
                    "now": updated_at,
                }),
            ) {
                Ok(Value::Bool(true)) => {
                    stats.captured += 1;
                }
                Ok(_) => {}
                Err(_) => {
                    self.db
                        .execute_op(
                            "set_memory_thread_state",
                            &json!({
                                "threadId": thread_id,
                                "expectedCursor": expected_cursor,
                                "updatedAt": updated_at,
                                "nextAttemptAt": format_iso_ms(now_ms_val.saturating_add(MEMORY_RETRY_BACKOFF_MS)),
                            }),
                        )
                        .map_err(|e| e.message)?;
                }
            }
        }
        Ok(stats)
    }
}

pub(super) fn memory_capture_enabled(settings: &Value) -> bool {
    settings.pointer("/memory/enabled").and_then(Value::as_bool) == Some(true)
        && settings
            .pointer("/memory/learning")
            .and_then(Value::as_bool)
            == Some(true)
}

pub(super) fn spawn_memory_capture_loop(
    svc: Arc<DurableServices>,
) -> Result<JoinHandle<()>, String> {
    thread::Builder::new()
        .name("hostd-memory-capture".to_owned())
        .spawn(move || {
            let (revision, changed) = &*svc.memory_wakeup;
            while !svc.shutdown.is_triggered() {
                // Capture before reading settings so a concurrent commit cannot be missed.
                let observed = *lock_unpoisoned(revision);
                let settings = svc
                    .settings
                    .as_ref()
                    .and_then(|settings| settings.persisted_settings_for_keys(&["memory"]));
                let legacy = settings.is_none();
                let enabled = settings.as_ref().is_some_and(memory_capture_enabled);
                if legacy || enabled {
                    if let Err(error) = svc.run_memory_capture_pass(now_ms()) {
                        eprintln!("poracode-hostd: memory capture stopped early: {error}");
                    }
                } else {
                    // Re-enabling must start a fresh admission boundary.
                    lock_unpoisoned(&svc.memory_state).was_enabled = Some(false);
                }
                let guard = lock_unpoisoned(revision);
                let unchanged =
                    |current: &mut u64| *current == observed && !svc.shutdown.is_triggered();
                if legacy || enabled {
                    drop(changed.wait_timeout_while(guard, MEMORY_TICK_INTERVAL, unchanged));
                } else {
                    drop(changed.wait_while(guard, unchanged));
                }
            }
        })
        .map_err(|e| format!("failed to spawn hostd-memory-capture: {e}"))
}

#[derive(Default)]
pub(super) struct MemoryLoopState {
    pub(super) was_enabled: Option<bool>,
    pub(super) admitted: bool,
}
