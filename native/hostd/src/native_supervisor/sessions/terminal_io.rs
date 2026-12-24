//! Reading from and writing to terminal sessions.

use super::*;

impl ThreadSessionService {
    // -----------------------------------------------------------------------
    // Optional direct terminal helpers for live thread PTYs
    // -----------------------------------------------------------------------

    /// Forward raw terminal input to a live thread PTY session.
    pub fn write_terminal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let data = payload
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "data must be a string".to_owned())?;
        if data.is_empty() {
            return Err("data must not be empty".to_owned());
        }
        let handle = {
            let guard = lock_unpoisoned(&self.inner.state);
            let Some(session) = guard.sessions.get(thread_id) else {
                // Typed as the process exited.
                if guard.retained_terminals.contains_key(thread_id) {
                    return Ok(());
                }
                return Err(format!("Unknown thread session: {thread_id}"));
            };
            let terminal = session.terminal.as_ref();
            if terminal.is_some_and(|terminal| terminal.exited) {
                return Ok(());
            }
            terminal
                .and_then(TerminalRuntimeState::input)
                .ok_or_else(|| format!("Thread {thread_id} has no live terminal PTY."))?
        };
        handle.write_input(data.as_bytes())?;
        if data == "\u{1b}" || data.contains('\u{3}') {
            self.inner.watch_terminal_interrupt(thread_id);
        }
        Ok(())
    }

    /// Resize a live thread PTY session.
    pub fn resize_terminal(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let cols = req_u16_dim(payload, "cols", MIN_TERMINAL_COLS, MAX_TERMINAL_COLS)?;
        let rows = req_u16_dim(payload, "rows", 5, u32::from(MAX_TERMINAL_ROWS))?;
        let handle = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return Ok(());
            };
            let Some(term) = session.terminal.as_mut() else {
                return Ok(());
            };
            term.cols = cols;
            term.rows = rows;
            term.handle.clone()
        };
        if let Some(h) = handle {
            h.resize(cols, rows)?;
        }
        Ok(())
    }

    /// Read in-memory or retained terminal scrollback for a thread.
    pub fn read_terminal_scrollback(&self, thread_id: &str) -> Option<String> {
        let mut guard = lock_unpoisoned(&self.inner.state);
        if let Some(session) = guard.sessions.get(thread_id)
            && let Some(term) = &session.terminal
        {
            return Some(term.scrollback.materialize());
        }
        guard
            .retained_terminals
            .get(thread_id)
            .map(|r| r.data.clone())
    }

    /// Read live or retained terminal size for a thread.
    pub fn read_terminal_size(&self, thread_id: &str) -> Option<(u16, u16)> {
        let mut guard = lock_unpoisoned(&self.inner.state);
        if let Some(session) = guard.sessions.get(thread_id)
            && let Some(term) = &session.terminal
        {
            return Some((term.cols, term.rows));
        }
        guard
            .retained_terminals
            .get(thread_id)
            .map(|r| (r.cols, r.rows))
    }

    /// Read live or retained terminal snapshot for cursor-sync watches.
    pub fn read_terminal_snapshot(&self, thread_id: &str) -> Option<Value> {
        let mut guard = lock_unpoisoned(&self.inner.state);
        if let Some(session) = guard.sessions.get(thread_id)
            && session.presentation_mode == PresentationMode::Terminal
            && let Some(term) = &session.terminal
        {
            let (from_cursor, to_cursor, data, column_changes) = term
                .scrollback
                .read_tail(MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS);
            let mut obj = json!({
                "generation": term.instance_id,
                "fromCursor": from_cursor,
                "toCursor": to_cursor,
                "data": data,
                "processState": if term.exited { "exited" } else { "running" },
                "terminalSize": { "cols": term.cols, "rows": term.rows },
            });
            if !column_changes.is_empty()
                && let Some(map) = obj.as_object_mut()
                && let Ok(val) = serde_json::to_value(column_changes)
            {
                map.insert("columnChanges".to_owned(), val);
            }
            return Some(obj);
        }
        guard.retained_terminals.get(thread_id).map(|retained| {
            let mut obj = json!({
                "generation": retained.generation,
                "fromCursor": retained.from_cursor,
                "toCursor": retained.to_cursor,
                "data": retained.data,
                "processState": "exited",
                "terminalSize": { "cols": retained.cols, "rows": retained.rows },
            });
            if !retained.column_changes.is_empty()
                && let Some(map) = obj.as_object_mut()
                && let Ok(val) = serde_json::to_value(&retained.column_changes)
            {
                map.insert("columnChanges".to_owned(), val);
            }
            obj
        })
    }
}
