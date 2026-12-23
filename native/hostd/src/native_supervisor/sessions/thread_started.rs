//! Counts new threads for the profile statistics.
use super::*;

impl ThreadSessionService {
    /// Records one `thread_started` usage event for a thread's first launch.
    /// Resumed and imported threads carry a session and are not new.
    /// Statistics never fail a launch.
    pub(super) fn record_thread_started(&self, thread_id: &str, payload: &Value) {
        if payload["sessionRef"].is_object() {
            return;
        }
        if !lock_unpoisoned(&self.inner.started_threads).insert(thread_id.to_owned()) {
            return;
        }
        match self
            .inner
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
        {
            Ok(thread) if thread["sessionRef"].is_object() => return,
            Ok(_) => {}
            Err(error) => {
                eprintln!(
                    "poracode-hostd: could not count a new thread: {}",
                    error.message
                );
                return;
            }
        }
        let config = &payload["config"];
        let gui = payload["presentationMode"] == "gui";
        let event = json!({
            "ts": crate::auth::now_ms(),
            "kind": "thread_started",
            "provider": payload["agentKind"],
            "model": config["model"],
            "mode": if gui { "chat" } else { "cli" },
            "fast": config["fast"] == true,
            "effort": config["effort"],
            "value": 1,
        });
        if let Err(error) = self
            .inner
            .db
            .append_usage_events(&json!({ "events": [event] }), &self.inner.events)
        {
            eprintln!("poracode-hostd: could not count a new thread: {error}");
        }
    }
}
