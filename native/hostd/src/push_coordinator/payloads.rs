//! Provider payload shapes. Native clients and the push gateway depend on them;
//! the gateway forwards iOS payloads to APNs unchanged.

use serde_json::{Value, json};

/// How far ahead a Live Activity goes stale if the host stops updating it.
const STALE_AHEAD_SECS: u64 = 10 * 60;
/// How long a finished session lingers on the lock screen.
const DISMISSAL_AHEAD_SECS: u64 = 15 * 60;
const REDACTED_ROW_TITLE: &str = "A conversation";

/// The complete route of a routed registration; `None` for legacy clients.
pub(super) fn routing(registration: &Value, thread_id: &str) -> Option<Value> {
    let mut route = registration.get("routing")?.as_object()?.clone();
    if let Some(id) = route["clientConnectionId"].as_str() {
        let id = id.to_ascii_lowercase();
        route.insert("clientConnectionId".into(), json!(id));
    }
    route.insert("threadId".into(), json!(thread_id));
    Some(Value::Object(route))
}

/// Apple localization keys only: an iOS alert never carries thread content.
pub(super) fn ios_alert_content(status: &str) -> Value {
    let body = match status {
        "working" => "push.alert.running",
        "finished" => "push.alert.finished",
        "error" => "push.alert.error",
        "needs_approval" => "push.alert.needsApproval",
        "needs_reply" => "push.alert.needsInput",
        _ => "push.alert.updated",
    };
    json!({ "title-loc-key": "push.alert.title", "loc-key": body })
}

/// Routing stays a sibling of `aps`, never a child.
fn ios_envelope(aps: Value, routing: Option<Value>) -> Value {
    let mut payload = json!({ "aps": aps });
    if let Some(routing) = routing {
        payload["poracode"] = routing;
    }
    payload
}

pub(super) fn ios_alert(status: &str, routing: Option<Value>, sound: bool) -> Value {
    let mut aps = json!({ "alert": ios_alert_content(status) });
    if sound {
        aps["sound"] = json!("default");
    }
    ios_envelope(aps, routing)
}

pub(super) enum Activity {
    /// Push-to-start; ActivityKit requires an alert.
    Start {
        attributes: Value,
        alert: Value,
    },
    Update {
        alert: Option<Value>,
    },
    End {
        alert: Option<Value>,
    },
}

pub(super) fn live_activity(
    activity: Activity,
    content_state: &Value,
    now_secs: u64,
    routing: Option<Value>,
) -> Value {
    let mut aps = json!({
        "timestamp": now_secs,
        "content-state": content_state,
        "stale-date": now_secs + STALE_AHEAD_SECS,
    });
    let alert = match activity {
        Activity::Start { attributes, alert } => {
            aps["event"] = json!("start");
            aps["attributes-type"] = json!("DesktopSessionAttributes");
            aps["attributes"] = attributes;
            Some(alert)
        }
        Activity::Update { alert } => {
            aps["event"] = json!("update");
            alert
        }
        Activity::End { alert } => {
            aps["event"] = json!("end");
            aps["dismissal-date"] = json!(now_secs + DISMISSAL_AHEAD_SECS);
            alert
        }
    };
    if let Some(alert) = alert {
        aps["alert"] = alert;
    }
    ios_envelope(aps, routing)
}

/// One running thread of the desktop-session Live Activity.
#[derive(Clone)]
pub(super) struct ActiveThread {
    pub thread_id: String,
    pub title: String,
    pub project: String,
    pub status: String,
    pub started_at_ms: u64,
    pub last_active_ms: u64,
}

/// `runningCount` counts every active thread; the rows hold the latest three.
pub(super) fn content_state<'a>(
    active: impl Iterator<Item = &'a ActiveThread>,
    redact: bool,
) -> Value {
    let mut ordered: Vec<&ActiveThread> = active.collect();
    ordered.sort_by(|a, b| {
        b.last_active_ms
            .cmp(&a.last_active_ms)
            .then_with(|| a.thread_id.cmp(&b.thread_id))
    });
    json!({
        "runningCount": ordered.len(),
        "threads": ordered
            .iter()
            .take(3)
            .map(|thread| json!({
                "threadId": thread.thread_id,
                "title": if redact { REDACTED_ROW_TITLE } else { thread.title.as_str() },
                "project": if redact { "" } else { thread.project.as_str() },
                "status": thread.status,
                "startedAt": thread.started_at_ms,
            }))
            .collect::<Vec<_>>(),
    })
}

/// How one Android tray card for a status is delivered.
pub(super) struct AndroidStatus {
    pub body: &'static str,
    pub priority: u8,
    /// Attention and terminal states skip the debounce.
    pub immediate: bool,
    pub silent: bool,
}

pub(super) fn android_status(status: &str) -> Option<AndroidStatus> {
    let (body, priority, immediate, silent) = match status {
        "working" => ("Running", 5, false, true),
        "needs_approval" | "needs_reply" => ("Needs your input", 10, true, false),
        "finished" => ("Finished", 10, true, false),
        "error" => ("Ended with an error", 10, true, false),
        _ => return None,
    };
    Some(AndroidStatus {
        body,
        priority,
        immediate,
        silent,
    })
}

/// Routed registrations get flat route fields; legacy ones keep the old shape.
pub(super) fn android(
    title: &str,
    body: &str,
    thread_id: &str,
    silent: bool,
    routing: Option<Value>,
) -> Value {
    let mut payload = json!({ "title": title, "body": body, "threadId": thread_id });
    if silent {
        payload["silent"] = json!(true);
    }
    if let (Some(Value::Object(route)), Some(object)) = (routing, payload.as_object_mut()) {
        object.extend(route);
    }
    payload
}
