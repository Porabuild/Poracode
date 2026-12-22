//! Decides what each registered device receives for a `thread-state` transition.
//! Holds the per-run state and debounce timers; it performs no I/O.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::payloads::{self, ActiveThread, Activity};
use crate::managed_push;
use crate::thread_notifications::attention_status;
use crate::web_push::push_collapse_id;

const DEBOUNCE: Duration = Duration::from_secs(3);
const GENERIC_ALERT_TITLE: &str = "A conversation";

/// Host facts read for the transition or timer being handled.
pub(super) struct Host<'a> {
    pub desktop_id: &'a str,
    pub desktop_name: &'a str,
    pub redact: bool,
    pub registrations: &'a [Value],
    /// Thread title and project name.
    pub thread: &'a dyn Fn(&str) -> (String, String),
    pub now: Instant,
    pub now_ms: u64,
}

/// One message to one token of one registration.
#[derive(Debug)]
pub(super) struct Delivery {
    pub registration: Value,
    /// `host.push.removeToken` reference of the token being used.
    pub token_ref: Value,
    pub payload: Value,
    pub priority: u8,
    pub collapse_id: Option<String>,
}

enum Delayed {
    Android {
        registration: String,
        payload: Value,
        priority: u8,
    },
    IosSync {
        registration: String,
        thread_id: String,
    },
}

#[derive(Default)]
pub(super) struct PushSession {
    /// Raw and displayed status last seen per thread.
    last_state: HashMap<String, (String, String)>,
    active: HashMap<String, ActiveThread>,
    /// iOS registrations with a push-to-start still awaiting its activity token.
    started: HashSet<String>,
    timers: HashMap<String, (Instant, Delayed)>,
}

fn category(status: &str) -> Option<&'static str> {
    match status {
        "finished" => Some("done"),
        "needs_approval" | "needs_reply" => Some("needsAttention"),
        "error" => Some("error"),
        _ => None,
    }
}

fn wants(registration: &Value, status: &str) -> bool {
    category(status)
        .is_none_or(|name| registration["alertPreferences"]["statuses"][name] != json!(false))
}

fn web_body(status: &str) -> &'static str {
    match status {
        "finished" => "Finished",
        "error" => "Ended with an error",
        "needs_approval" => "Needs your approval",
        "needs_reply" => "Needs your input",
        _ => "Updated",
    }
}

fn alert_title(host: &Host<'_>, thread_id: &str) -> String {
    let title = if host.redact {
        String::new()
    } else {
        (host.thread)(thread_id).0
    };
    if title.is_empty() {
        GENERIC_ALERT_TITLE.to_owned()
    } else {
        title
    }
}

fn collapse_id(host: &Host<'_>, registration: &Value, thread_id: &str) -> String {
    let desktop = registration["routing"]["desktopId"]
        .as_str()
        .unwrap_or(host.desktop_id);
    push_collapse_id(registration, desktop, thread_id)
}

impl PushSession {
    /// Forget previous statuses after transitions were dropped.
    pub fn forget_statuses(&mut self) {
        self.last_state.clear();
    }

    pub fn clear_timers(&mut self) {
        self.timers.clear();
    }

    /// Let the next sync push-to-start again.
    pub fn start_failed(&mut self, registration: &Value) {
        self.started.remove(&managed_push::identity(registration));
    }

    pub fn next_due(&self) -> Option<Instant> {
        self.timers.values().map(|(due, _)| *due).min()
    }

    pub fn on_state(&mut self, host: &Host<'_>, event: &Value) -> Vec<Delivery> {
        let mut out = Vec::new();
        let Some(thread_id) = event["threadId"].as_str().filter(|id| !id.is_empty()) else {
            return out;
        };
        let raw = event["status"].as_str().unwrap_or("");
        let status = attention_status(raw, event["attention"].as_str());
        let previous = self
            .last_state
            .insert(thread_id.to_owned(), (raw.to_owned(), status.to_owned()));
        let changed = previous.is_none_or(|(previous_raw, previous_status)| {
            status != previous_status && (status != "finished" || raw != previous_raw)
        });
        let suppressed = event["forceCloseActiveTurn"] == json!(true);

        let had_active = !self.active.is_empty();
        if matches!(raw, "working" | "needs_approval" | "needs_reply") {
            let (title, project) = (host.thread)(thread_id);
            let started_at_ms = self
                .active
                .get(thread_id)
                .map_or(host.now_ms, |thread| thread.started_at_ms);
            self.active.insert(
                thread_id.to_owned(),
                ActiveThread {
                    thread_id: thread_id.to_owned(),
                    title: if title.is_empty() {
                        GENERIC_ALERT_TITLE.to_owned()
                    } else {
                        title
                    },
                    project,
                    status: status.to_owned(),
                    started_at_ms,
                    last_active_ms: host.now_ms,
                },
            );
        } else {
            self.active.remove(thread_id);
        }
        let started_or_ended = had_active == self.active.is_empty();

        let attention_alert =
            changed && !suppressed && matches!(status, "needs_approval" | "needs_reply" | "error");
        for registration in host.registrations {
            if registration["platform"] != "ios" {
                continue;
            }
            let alert = (attention_alert && wants(registration, status))
                .then(|| payloads::ios_alert_content(status));
            let identity = managed_push::identity(registration);
            let key = format!("ios:{identity}");
            if started_or_ended || alert.is_some() {
                self.timers.remove(&key);
                let priority = if alert.is_some() { 10 } else { 5 };
                self.sync_ios(host, registration, thread_id, priority, alert, &mut out);
            } else {
                self.timers.entry(key).or_insert_with(|| {
                    (
                        host.now + DEBOUNCE,
                        Delayed::IosSync {
                            registration: identity,
                            thread_id: thread_id.to_owned(),
                        },
                    )
                });
            }
        }

        if changed {
            if !suppressed && category(status).is_some() {
                alerts(host, thread_id, status, &mut out);
            }
            self.android(host, thread_id, status, suppressed, &mut out);
        }
        out
    }

    /// Deliveries whose debounce has elapsed, built from current registrations.
    pub fn due(&mut self, host: &Host<'_>) -> Vec<Delivery> {
        let keys: Vec<String> = self
            .timers
            .iter()
            .filter(|(_, (due, _))| *due <= host.now)
            .map(|(key, _)| key.clone())
            .collect();
        let find = |identity: &str| {
            host.registrations
                .iter()
                .find(|registration| managed_push::identity(registration) == identity)
        };
        let mut out = Vec::new();
        for key in keys {
            match self.timers.remove(&key).map(|(_, delayed)| delayed) {
                Some(Delayed::Android {
                    registration,
                    payload,
                    priority,
                }) => {
                    if let Some(registration) = find(&registration)
                        && registration["platform"] == "android"
                        && registration["deviceToken"].is_string()
                    {
                        let thread_id = payload["threadId"].as_str().unwrap_or("").to_owned();
                        out.push(Delivery {
                            collapse_id: Some(collapse_id(host, registration, &thread_id)),
                            registration: registration.clone(),
                            token_ref: json!({ "kind": "device" }),
                            payload,
                            priority,
                        });
                    }
                }
                Some(Delayed::IosSync {
                    registration,
                    thread_id,
                }) => {
                    if let Some(registration) = find(&registration)
                        && registration["platform"] == "ios"
                    {
                        self.sync_ios(host, registration, &thread_id, 5, None, &mut out);
                    }
                }
                None => {}
            }
        }
        out
    }

    /// Start, update or end the device's desktop-session Live Activity.
    fn sync_ios(
        &mut self,
        host: &Host<'_>,
        registration: &Value,
        thread_id: &str,
        priority: u8,
        alert: Option<Value>,
        out: &mut Vec<Delivery>,
    ) {
        let identity = managed_push::identity(registration);
        let state = payloads::content_state(self.active.values(), host.redact);
        let routing = payloads::routing(registration, thread_id);
        let activities: Vec<&String> = registration["activityTokens"]
            .as_object()
            .map(|tokens| tokens.keys().collect())
            .unwrap_or_default();
        let now_secs = host.now_ms / 1000;
        let running = !self.active.is_empty();
        let delivery = |token_ref: Value, activity: Activity| Delivery {
            registration: registration.clone(),
            token_ref,
            payload: payloads::live_activity(activity, &state, now_secs, routing.clone()),
            priority,
            collapse_id: None,
        };
        for id in &activities {
            let alert = alert.clone();
            out.push(delivery(
                json!({ "kind": "activity", "activityId": id }),
                if running {
                    Activity::Update { alert }
                } else {
                    Activity::End { alert }
                },
            ));
        }
        if !running {
            self.started.remove(&identity);
        } else if !activities.is_empty() {
            self.started.insert(identity);
        } else if registration["pushToStartToken"].is_string() && self.started.insert(identity) {
            let mut attributes = json!({
                "desktopId": host.desktop_id,
                "desktopName": host.desktop_name,
            });
            if let Some(route) = registration.get("routing") {
                attributes["routing"] = route.clone();
            }
            let alert = alert.unwrap_or_else(|| payloads::ios_alert_content("working"));
            out.push(delivery(
                json!({ "kind": "pushToStart" }),
                Activity::Start { attributes, alert },
            ));
        }
    }

    /// One replaceable card per thread: a quiet "Running" card clears an earlier
    /// "Needs your input" once work resumes.
    fn android(
        &mut self,
        host: &Host<'_>,
        thread_id: &str,
        status: &str,
        suppressed: bool,
        out: &mut Vec<Delivery>,
    ) {
        let spec = payloads::android_status(status).filter(|_| !suppressed);
        for registration in host.registrations {
            if registration["platform"] != "android" {
                continue;
            }
            let identity = managed_push::identity(registration);
            let key = format!("android:{identity}\0{thread_id}");
            let Some(spec) = &spec else {
                self.timers.remove(&key);
                continue;
            };
            if !registration["deviceToken"].is_string() || !wants(registration, status) {
                continue;
            }
            let payload = payloads::android(
                &alert_title(host, thread_id),
                spec.body,
                thread_id,
                spec.silent || registration["alertPreferences"]["sound"] == json!(false),
                payloads::routing(registration, thread_id),
            );
            if spec.immediate {
                self.timers.remove(&key);
                out.push(Delivery {
                    registration: registration.clone(),
                    token_ref: json!({ "kind": "device" }),
                    payload,
                    priority: spec.priority,
                    collapse_id: Some(collapse_id(host, registration, thread_id)),
                });
            } else {
                self.timers.insert(
                    key,
                    (
                        host.now + DEBOUNCE,
                        Delayed::Android {
                            registration: identity,
                            payload,
                            priority: spec.priority,
                        },
                    ),
                );
            }
        }
    }
}

/// Plain alerts for web and iOS. Android has its status cards instead.
fn alerts(host: &Host<'_>, thread_id: &str, status: &str, out: &mut Vec<Delivery>) {
    for registration in host.registrations {
        match registration["platform"].as_str() {
            Some("web") if registration["webPushSubscription"].is_object() => {
                let base = registration["webAppBasePath"]
                    .as_str()
                    .unwrap_or("/")
                    .trim_end_matches('/');
                out.push(Delivery {
                    registration: registration.clone(),
                    token_ref: json!({ "kind": "web" }),
                    payload: json!({
                        "title": alert_title(host, thread_id),
                        "body": web_body(status),
                        "threadId": thread_id,
                        "url": format!(
                            "{base}/thread/{}",
                            crate::web_push::encode_uri_component(thread_id)
                        ),
                    }),
                    priority: 10,
                    collapse_id: Some(push_collapse_id(registration, host.desktop_id, thread_id)),
                });
            }
            Some("ios")
                if registration["deviceToken"].is_string() && wants(registration, status) =>
            {
                out.push(Delivery {
                    registration: registration.clone(),
                    token_ref: json!({ "kind": "device" }),
                    payload: payloads::ios_alert(
                        status,
                        payloads::routing(registration, thread_id),
                        registration["alertPreferences"]["sound"] != json!(false),
                    ),
                    priority: 10,
                    collapse_id: Some(collapse_id(host, registration, thread_id)),
                });
            }
            _ => {}
        }
    }
}
