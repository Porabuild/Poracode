//! EventBus subscriber sending WebPush and gateway pushes for `thread-state`
//! transitions, under both desktop and standalone hosts.

mod payloads;
mod session;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::sync::broadcast;
use tokio::sync::broadcast::error::RecvError;

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::managed_push;
use crate::settings_authority::{SettingsAuthority, read_compat_shared_object};
use crate::web_push::{VapidKeys, build_http_agent, build_push_http_agent, send_web_push_request};
use session::{Delivery, Host, PushSession};

const DEFAULT_PUSH_GATEWAY_URL: &str = "https://poracode.com/api/push";

pub struct PushCoordinator {
    base_dir: PathBuf,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<SettingsAuthority>>,
    events: Arc<EventBus>,
    desktop_id: String,
    http_agent: ureq::Agent,
    push_http_agent: ureq::Agent,
    gateway_url: Option<String>,
    needs_remote_access: bool,
}

impl PushCoordinator {
    pub fn new(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<SettingsAuthority>>,
        events: Arc<EventBus>,
        desktop_id: String,
    ) -> Arc<Self> {
        Self::build(base_dir, db, settings, events, desktop_id, false)
    }

    /// A desktop host has paired devices only while Remote Access is on; with
    /// it off, nothing leaves the machine for registrations it still holds.
    pub fn for_desktop(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<SettingsAuthority>>,
        events: Arc<EventBus>,
        desktop_id: String,
    ) -> Arc<Self> {
        Self::build(base_dir, db, settings, events, desktop_id, true)
    }

    fn build(
        base_dir: PathBuf,
        db: Arc<EmbeddedDb>,
        settings: Option<Arc<SettingsAuthority>>,
        events: Arc<EventBus>,
        desktop_id: String,
        needs_remote_access: bool,
    ) -> Arc<Self> {
        let env_gateway = std::env::var("PORACODE_PUSH_GATEWAY_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(|base| gateway_endpoint(&base));
        let gateway_url = if cfg!(test) {
            env_gateway
        } else {
            Some(env_gateway.unwrap_or_else(|| DEFAULT_PUSH_GATEWAY_URL.to_owned()))
        };
        Arc::new(Self {
            base_dir,
            db,
            settings,
            events,
            desktop_id,
            http_agent: build_http_agent(),
            push_http_agent: build_push_http_agent(),
            gateway_url,
            needs_remote_access,
        })
    }

    pub fn spawn(self: &Arc<Self>) -> PushCoordinatorHandle {
        let shutdown = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&shutdown);
        let coordinator = Arc::clone(self);
        let (sub_id, states) = self.events.subscribe_thread_states();
        let join = thread::Builder::new()
            .name("hostd-push-coordinator".to_owned())
            .spawn(move || coordinator.run(states, &stop_flag))
            .map_err(|error| eprintln!("push worker failed to start: {error}"))
            .ok();
        PushCoordinatorHandle {
            shutdown,
            events: Arc::clone(&self.events),
            sub_id,
            join,
        }
    }

    fn run(&self, mut states: broadcast::Receiver<Value>, shutdown: &AtomicBool) {
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                eprintln!("push worker failed to start: {error}");
                return;
            }
        };
        let mut session = PushSession::default();
        runtime.block_on(async {
            while !shutdown.load(Ordering::Acquire) {
                self.fire_due(&mut session, shutdown);
                let received = match session.next_due() {
                    Some(due) => match tokio::time::timeout_at(due.into(), states.recv()).await {
                        Ok(received) => received,
                        Err(_elapsed) => continue,
                    },
                    None => states.recv().await,
                };
                match received {
                    Ok(event) => self.handle(&mut session, &event, shutdown),
                    Err(RecvError::Closed) => break,
                    // A skipped transition must not suppress the next alert.
                    Err(RecvError::Lagged(_)) => session.forget_statuses(),
                }
            }
        });
    }

    fn handle(&self, session: &mut PushSession, event: &Value, shutdown: &AtomicBool) {
        let (enabled, redact) = self.read_notification_settings();
        if !enabled {
            session.clear_timers();
            return;
        }
        let deliveries = self.plan(redact, |host| session.on_state(host, event));
        self.deliver(session, deliveries, shutdown);
    }

    fn fire_due(&self, session: &mut PushSession, shutdown: &AtomicBool) {
        if session.next_due().is_none_or(|due| due > Instant::now()) {
            return;
        }
        let (enabled, redact) = self.read_notification_settings();
        if !enabled {
            session.clear_timers();
            return;
        }
        let deliveries = self.plan(redact, |host| session.due(host));
        self.deliver(session, deliveries, shutdown);
    }

    fn plan(&self, redact: bool, decide: impl FnOnce(&Host<'_>) -> Vec<Delivery>) -> Vec<Delivery> {
        let registrations =
            match managed_push::dispatch(&self.base_dir, "host.push.list", &json!({})) {
                Ok(Value::Array(rows)) => rows,
                Ok(_) => Vec::new(),
                Err(error) => {
                    eprintln!("push registrations are unreadable: {error}");
                    Vec::new()
                }
            };
        let desktop_name = crate::remote_profile::identity(&self.base_dir, "Poracode")
            .ok()
            .and_then(|identity| identity["label"].as_str().map(str::to_owned))
            .unwrap_or_else(|| "Poracode".to_owned());
        decide(&Host {
            desktop_id: &self.desktop_id,
            desktop_name: &desktop_name,
            redact,
            registrations: &registrations,
            thread: &|thread_id| self.thread_names(thread_id),
            now: Instant::now(),
            now_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |elapsed| {
                    u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
                }),
        })
    }

    fn deliver(&self, session: &mut PushSession, deliveries: Vec<Delivery>, shutdown: &AtomicBool) {
        if deliveries.is_empty() {
            return;
        }
        let vapid = VapidKeys::load_or_create(&self.base_dir)
            .map_err(|error| eprintln!("web push keys are unavailable: {error}"))
            .ok();
        for delivery in deliveries {
            if shutdown.load(Ordering::Acquire) {
                break;
            }
            let (ok, unregistered) = if delivery.token_ref["kind"] == "web" {
                let Some(vapid) = &vapid else {
                    continue;
                };
                let Ok(bytes) = serde_json::to_vec(&delivery.payload) else {
                    continue;
                };
                let outcome = send_web_push_request(
                    vapid,
                    &self.push_http_agent,
                    &delivery.registration["webPushSubscription"],
                    &bytes,
                    "high",
                    delivery.collapse_id.as_deref(),
                );
                (outcome.ok, outcome.unregistered)
            } else {
                self.send_to_gateway(&delivery)
            };
            if !ok && delivery.token_ref["kind"] == "pushToStart" {
                session.start_failed(&delivery.registration);
            }
            if unregistered
                && let Err(error) = managed_push::dispatch(
                    &self.base_dir,
                    "host.push.removeToken",
                    &json!({ "sent": delivery.registration, "ref": delivery.token_ref }),
                )
            {
                eprintln!("expired push token could not be removed: {error}");
            }
        }
    }

    /// Returns whether the push was accepted and whether its token is gone.
    fn send_to_gateway(&self, delivery: &Delivery) -> (bool, bool) {
        let registration = &delivery.registration;
        let (token, push_type) = match delivery.token_ref["kind"].as_str() {
            Some("device") => (&registration["deviceToken"], "alert"),
            Some("pushToStart") => (&registration["pushToStartToken"], "liveactivity"),
            _ => (
                &registration["activityTokens"]
                    [delivery.token_ref["activityId"].as_str().unwrap_or("")],
                "liveactivity",
            ),
        };
        let (Some(gateway), Some(token)) = (&self.gateway_url, token.as_str()) else {
            return (false, false);
        };
        let mut body = json!({
            "token": token,
            "platform": registration["platform"],
            "pushType": push_type,
            "priority": delivery.priority,
            "payload": delivery.payload,
        });
        if let Some(collapse_id) = &delivery.collapse_id {
            body["collapseId"] = json!(collapse_id);
        }
        let sent = serde_json::to_vec(&body).ok().map(|encoded| {
            self.http_agent
                .post(gateway)
                .header("Content-Type", "application/json")
                .send(&encoded[..])
        });
        let status = match sent {
            Some(Ok(response)) => response.status().as_u16(),
            _ => 0,
        };
        let ok = (200..300).contains(&status);
        // The status alone: transport errors can carry request data.
        if !ok && status != 410 {
            eprintln!("push gateway send failed with status {status}");
        }
        (ok, status == 410)
    }

    /// Whether to send, and whether to hide thread titles. Settings that
    /// cannot be read must not send what the user may have turned off.
    fn read_notification_settings(&self) -> (bool, bool) {
        match read_compat_shared_object(self.settings.as_deref(), Some(&self.db)) {
            Ok((settings, _)) => {
                let (enabled, redact) = notification_settings(&settings);
                let reachable =
                    !self.needs_remote_access || settings["remoteAccessEnabled"] == true;
                (enabled && reachable, redact)
            }
            Err(_) => (false, true),
        }
    }

    fn thread_names(&self, thread_id: &str) -> (String, String) {
        let read = |op: &str, id: &Value| {
            self.db
                .execute_op(op, &json!({ "id": id }))
                .unwrap_or(Value::Null)
        };
        let thread = read("read_thread", &json!(thread_id));
        let title = thread["title"].as_str().unwrap_or("").trim().to_owned();
        let project = read("read_project", &thread["projectId"])["name"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        (title, project)
    }
}

pub struct PushCoordinatorHandle {
    shutdown: Arc<AtomicBool>,
    events: Arc<EventBus>,
    sub_id: String,
    join: Option<JoinHandle<()>>,
}

impl PushCoordinatorHandle {
    pub fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        self.events.unsubscribe(&self.sub_id);
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for PushCoordinatorHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Defaults match `src/shared/settings.ts`.
fn notification_settings(settings: &Value) -> (bool, bool) {
    (
        settings["remotePushEnabled"].as_bool().unwrap_or(true),
        settings["remotePushRedactContent"]
            .as_bool()
            .unwrap_or(false),
    )
}

/// `/api/push` of the gateway a base address names.
fn gateway_endpoint(base: &str) -> String {
    url::Url::parse(base)
        .and_then(|url| url.join("/api/push"))
        .map_or_else(|_| base.to_owned(), String::from)
}

#[cfg(test)]
mod tests;
