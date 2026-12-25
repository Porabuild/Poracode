//! Copying finished turns into project memory.

use super::*;
use crate::host_memory::{MemoryRole, MemorySettings};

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
        let memory = MemorySettings::from_shared(&shared_settings);
        let mut repo_key_cache: std::collections::HashMap<String, Option<String>> =
            std::collections::HashMap::new();
        let mut resolve_repo_key = |project_id: Option<&str>| -> Option<String> {
            let id = project_id.filter(|id| !id.is_empty())?;
            if let Some(cached) = repo_key_cache.get(id) {
                return cached.clone();
            }
            let resolved = crate::host_memory::repo_key(&self.db, id).ok().flatten();
            repo_key_cache.insert(id.to_owned(), resolved.clone());
            resolved
        };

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
                if self.shutdown.is_triggered() {
                    break;
                }
                if memory.spool_on_delete {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                    let project = item.get("projectId").and_then(Value::as_str);
                    let repo_key = resolve_repo_key(project);
                    // The chat is gone, so a failed model run settles for the rules.
                    let Some(obs) =
                        self.observe(&shared_settings, project, repo_key.as_deref(), text, false)?
                    else {
                        break;
                    };
                    let captured = self
                        .db
                        .execute_op(
                            "capture_memory",
                            &json!({
                                "origin": "spool",
                                "spoolId": spool_id,
                                "threadId": item.get("threadId").cloned().unwrap_or(Value::Null),
                                "projectId": item.get("projectId").cloned().unwrap_or(Value::Null),
                                "repoKey": repo_key,
                                "now": format_iso_ms(now_ms_val),
                                "observations": obs,
                                "userText": extract_user_lines(text),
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

        let settle_ms = memory.settle_ms();
        let mut remaining_rows = MEMORY_CAPTURE_MAX_ROWS_PER_PASS;
        let mut remaining_bytes = MEMORY_CAPTURE_MAX_BYTES_PER_PASS;
        let mut after = String::new();
        // Each capture can cost a model run.
        let max_batch = 5usize;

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
            let project = Some(project_id).filter(|id| !id.is_empty());
            let repo_key = resolve_repo_key(project);
            let observed = self.observe(&shared_settings, project, repo_key.as_deref(), text, true);
            // The model can take minutes; Memory may be off or the host leaving.
            if self.shutdown.is_triggered() || !self.memory_still_learning()? {
                break;
            }
            let obs = match observed {
                Ok(Some(obs)) => obs,
                Ok(None) => break,
                Err(_) => {
                    self.postpone_memory_capture(thread_id, expected_cursor, now_ms_val)?;
                    continue;
                }
            };
            match self.db.execute_op(
                "capture_memory",
                &json!({
                    "origin": "thread",
                    "expectedCursor": expected_cursor,
                    "cursor": cursor,
                    "observations": obs,
                    "userText": extract_user_lines(text),
                    "threadId": thread_id,
                    "projectId": project_id,
                    "repoKey": repo_key,
                    "now": updated_at,
                }),
            ) {
                Ok(Value::Bool(true)) => {
                    stats.captured += 1;
                }
                Ok(_) => {}
                Err(_) => {
                    self.postpone_memory_capture(thread_id, expected_cursor, now_ms_val)?;
                }
            }
        }
        Ok(stats)
    }

    /// What a captured text teaches: the capture model's reading when the text
    /// is worth asking about, else the explicit rules in it. An unreadable
    /// answer falls back to the rules; a failed run does too unless a later
    /// pass can ask again. `None` means Memory stopped learning meanwhile.
    fn observe(
        &self,
        settings: &Value,
        project_id: Option<&str>,
        repo_key: Option<&str>,
        text: &str,
        can_retry: bool,
    ) -> Result<Option<Value>, String> {
        let has_project =
            project_id.is_some_and(|id| !id.is_empty() && id != crate::db::HOME_PROJECT_ID);
        let analyze = |kind: &str, text: &str| {
            self.db
                .execute_op(
                    "analyze_memory_observations",
                    &json!({ "kind": kind, "text": text, "hasProject": has_project }),
                )
                .map_err(|e| e.message)
        };
        let mut rules = analyze("user", text)?;
        if rules["shouldCallModel"] != true {
            return Ok(Some(rules["observations"].take()));
        }
        let hints = self
            .db
            .execute_op(
                "read_memory_capture_hints",
                &json!({ "projectId": project_id, "repoKey": repo_key }),
            )
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_default();
        let prompt = if hints.is_empty() {
            format!("{}\n\n{text}", super::memory_model::EXTRACT_PROMPT)
        } else {
            format!(
                "{}\n\nAlready remembered (do not repeat or paraphrase):\n{hints}\n\nTranscript:\n{text}",
                super::memory_model::EXTRACT_PROMPT
            )
        };
        let answer =
            self.complete_memory_prompt(settings, project_id, MemoryRole::Capture, &prompt);
        if self.shutdown.is_triggered() || !self.memory_still_learning()? {
            return Ok(None);
        }
        let observations = match answer {
            Ok(raw) => {
                let mut parsed = analyze("model", &raw)?;
                if parsed["valid"] == true {
                    parsed["observations"].take()
                } else {
                    eprintln!("poracode-hostd: the memory capture answer was not readable");
                    rules["observations"].take()
                }
            }
            Err(error) if can_retry => return Err(error),
            Err(_) => rules["observations"].take(),
        };
        Ok(Some(observations))
    }

    fn memory_still_learning(&self) -> Result<bool, String> {
        Ok(memory_capture_enabled(&self.memory_shared_settings()?))
    }

    /// Leave a thread's turns unread until the backoff passes.
    fn postpone_memory_capture(
        &self,
        thread_id: &str,
        cursor: i64,
        now_ms_val: u64,
    ) -> Result<(), String> {
        self.db
            .execute_op(
                "set_memory_thread_state",
                &json!({
                    "threadId": thread_id,
                    "expectedCursor": cursor,
                    "updatedAt": format_iso_ms(now_ms_val),
                    "nextAttemptAt": format_iso_ms(now_ms_val.saturating_add(MEMORY_RETRY_BACKOFF_MS)),
                }),
            )
            .map(|_| ())
            .map_err(|e| e.message)
    }
}

pub(super) fn memory_capture_enabled(settings: &Value) -> bool {
    let memory = MemorySettings::from_shared(settings);
    memory.enabled && memory.learning
}

/// Extract only `User:` message text from a formatted capture transcript so
/// `capture_memory` can verify that `explicit=true` promotions come from the
/// user's own words rather than an assistant summary.
fn extract_user_lines(transcript: &str) -> String {
    let mut out = String::new();
    for line in transcript.lines() {
        let trimmed = line.trim();
        let rest = trimmed
            .strip_prefix("User:")
            .or_else(|| trimmed.strip_prefix("user:"));
        if let Some(body) = rest.map(str::trim).filter(|s| !s.is_empty()) {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(body);
        }
    }
    out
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
                    match svc.run_memory_capture_pass(now_ms()) {
                        Ok(_) => svc.run_scheduled_dream(now_ms()),
                        Err(error) => {
                            eprintln!("poracode-hostd: memory capture stopped early: {error}");
                        }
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
