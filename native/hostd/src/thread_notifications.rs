//! Host-owned thread notification decisions for desktop and remote clients.
//! Clients only display what is published here.

use std::collections::HashMap;
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::settings_authority::{SettingsAuthority, read_compat_shared_object};

/// Display/alert state; turn accounting keeps the original status.
pub(crate) fn attention_status<'a>(status: &'a str, attention: Option<&'a str>) -> &'a str {
    match (status, attention) {
        ("error" | "inactive" | "launching", _) => status,
        ("needs_approval", _) | (_, Some("needs_approval")) => "needs_approval",
        ("needs_reply", _) | (_, Some("needs_reply")) => "needs_reply",
        _ => status,
    }
}

/// The alert a transition deserves. `old` and `new` are `(status, attention)`.
fn classify(old: (&str, &str), new: (&str, &str)) -> Option<&'static str> {
    let previous = attention_status(old.0, Some(old.1));
    let next = attention_status(new.0, Some(new.1));
    match next {
        "error" => (previous != next).then_some("error"),
        "needs_approval" | "needs_reply" => (previous != next).then_some("needsAttention"),
        // Opening or resuming a session can reach idle without running a turn.
        "idle" if old.0 == "launching" => None,
        _ => (old.0 != new.0
            && matches!(
                old.0,
                "working" | "needs_approval" | "needs_reply" | "launching"
            )
            && matches!(new.0, "idle" | "finished"))
        .then_some("done"),
    }
}

/// The user's notification settings. Defaults match `src/shared/settings.ts`.
fn allowed(settings: &Value, category: &str, status_source: &str) -> bool {
    let on = |value: &Value| value.as_bool().unwrap_or(true);
    on(&settings["notificationsEnabled"])
        && on(&settings["notificationStatuses"][category])
        && (on(&settings["notifyL2Cli"]) || status_source != "terminal_parse")
}

struct Publisher {
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    last_state: HashMap<String, (String, String)>,
}

impl Publisher {
    fn notification_for(&mut self, event: &Value) -> Option<Value> {
        let thread_id = event["threadId"].as_str().filter(|id| !id.is_empty())?;
        let status = event["status"].as_str()?;
        let attention = event["attention"].as_str().unwrap_or("none");
        // The first state seen for a thread is where it already was, not a change.
        let previous = self.last_state.insert(
            thread_id.to_owned(),
            (status.to_owned(), attention.to_owned()),
        )?;
        let category = classify((&previous.0, &previous.1), (status, attention))?;
        if event["forceCloseActiveTurn"] == true {
            return None;
        }
        // Unreadable settings must not notify what the user may have turned off.
        let (settings, _) =
            read_compat_shared_object(self.settings.as_deref(), Some(&self.db)).ok()?;
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .ok()?;
        let title = thread["title"].as_str()?;
        let source = thread["threadStatusSource"].as_str().unwrap_or("");
        if !allowed(&settings, category, source) {
            return None;
        }
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": thread["projectId"] }))
            .ok()?;
        Some(json!({
            "type": "remote-user-notification",
            "threadId": thread_id,
            "category": category,
            "projectName": project["name"].as_str().unwrap_or("Project"),
            "threadTitle": title,
            "status": attention_status(status, Some(attention)),
        }))
    }
}

/// Publishes notifications until dropped.
pub struct ThreadNotifications {
    events: Arc<EventBus>,
    subscription: String,
    worker: Option<JoinHandle<()>>,
}

impl ThreadNotifications {
    pub fn spawn(
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<SettingsAuthority>>,
        events: Arc<EventBus>,
    ) -> Result<Self, String> {
        let (subscription, mut states) = events.subscribe_thread_states();
        let bus = Arc::clone(&events);
        let mut publisher = Publisher {
            db,
            settings,
            last_state: HashMap::new(),
        };
        let worker = thread::Builder::new()
            .name("hostd-thread-notifications".to_owned())
            .spawn(move || {
                loop {
                    match states.blocking_recv() {
                        Ok(event) => {
                            if let Some(notification) = publisher.notification_for(&event) {
                                bus.publish(notification);
                            }
                        }
                        Err(RecvError::Lagged(_)) => {}
                        Err(RecvError::Closed) => break,
                    }
                }
            })
            .map_err(|error| format!("thread notification worker failed to start: {error}"))?;
        Ok(Self {
            events,
            subscription,
            worker: Some(worker),
        })
    }
}

impl Drop for ThreadNotifications {
    fn drop(&mut self) {
        self.events.unsubscribe(&self.subscription);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests;
