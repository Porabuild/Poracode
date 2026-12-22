//! Moves a thread up in the lists when its user acts on it.

use serde_json::{Value, json};

use super::{ThreadSessionInner, ThreadSessionService, lock_unpoisoned, now_iso};
use poracode_supervisor::ThreadStatus;

impl ThreadSessionService {
    /// Runs a user's action and records the time when it succeeds.
    pub(super) fn with_activity<T, E>(
        &self,
        payload: &Value,
        action: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let Some(thread_id) = payload["threadId"].as_str() else {
            return action();
        };
        let was_working = self.inner.is_working(thread_id);
        let result = action()?;
        // The event of a turn that just started already carries the time.
        if was_working || !self.inner.is_working(thread_id) {
            self.inner.touch_thread(thread_id);
        }
        Ok(result)
    }
}

impl ThreadSessionInner {
    fn is_working(&self, thread_id: &str) -> bool {
        lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .is_some_and(|session| session.status == ThreadStatus::Working)
    }

    /// The action itself is done, so a time that cannot be saved is only logged.
    fn touch_thread(&self, thread_id: &str) {
        let touch = json!({ "threadId": thread_id, "updatedAt": now_iso() });
        match self.db.execute_op("touch_thread_updated_at", &touch) {
            Ok(changed) if changed == true => {
                self.events.publish(json!({
                    "type": "remote-threads-changed",
                    "threadIds": [thread_id],
                }));
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!(
                    "[threads] activity time not saved for {thread_id}: {}",
                    error.message
                );
            }
        }
    }
}
