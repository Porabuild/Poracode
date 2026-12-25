#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::time::Duration;

use super::*;
use crate::settings_authority::SettingsWriteOptions;
use crate::web_push::push_collapse_id;
use crate::web_push::tests::MockPushServer;

const CLIENT: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

fn ios() -> Value {
    json!({
        "deviceId": "ios-device-1", "platform": "ios", "deviceToken": "apns",
        "pushToStartToken": "start", "activityTokens": {},
        "routing": { "version": 1, "clientConnectionId": CLIENT, "desktopId": "desk-r" },
    })
}

fn android() -> Value {
    json!({
        "deviceId": "android-device-1", "platform": "android", "deviceToken": "fcm",
        "activityTokens": {},
    })
}

struct Rig {
    session: PushSession,
    registrations: Vec<Value>,
    redact: bool,
    epoch: Instant,
}

impl Rig {
    fn new(registrations: Vec<Value>) -> Self {
        Self {
            session: PushSession::default(),
            registrations,
            redact: false,
            epoch: Instant::now(),
        }
    }

    fn at(&mut self, ms: u64, event: Option<Value>) -> Vec<Delivery> {
        let host = Host {
            desktop_id: "desk",
            desktop_name: "Workstation",
            redact: self.redact,
            registrations: &self.registrations,
            thread: &|_| ("Fix /secret/path".to_owned(), "Repo".to_owned()),
            now: self.epoch + Duration::from_millis(ms),
            now_ms: 1_000_000 + ms,
        };
        match event {
            Some(event) => self.session.on_state(&host, &event),
            None => self.session.due(&host),
        }
    }

    fn state(&mut self, ms: u64, status: &str) -> Vec<Delivery> {
        self.at(ms, Some(state(status)))
    }
}

fn state(status: &str) -> Value {
    json!({ "threadId": "t-1", "status": status, "attention": "none" })
}

fn kind(delivery: &Delivery) -> &str {
    delivery.token_ref["kind"].as_str().unwrap()
}

#[test]
fn ios_alerts_are_localization_keys_with_routing_outside_aps() {
    let mut rig = Rig::new(vec![ios()]);
    rig.state(0, "working");
    let sent = rig.state(10, "needs_approval");
    let alert = sent.iter().find(|d| kind(d) == "device").unwrap();
    assert_eq!(
        alert.payload,
        json!({
            "aps": {
                "alert": { "title-loc-key": "push.alert.title", "loc-key": "push.alert.needsApproval" },
                "sound": "default",
            },
            "poracode": {
                "version": 1, "clientConnectionId": CLIENT, "desktopId": "desk-r", "threadId": "t-1",
            },
        })
    );
    assert_eq!(alert.priority, 10);
    assert_eq!(
        alert.collapse_id.as_deref(),
        Some(push_collapse_id(&ios(), "desk-r", "t-1").as_str())
    );
}

#[test]
fn ios_preferences_drop_the_category_or_the_sound() {
    let mut muted = ios();
    muted["alertPreferences"] = json!({ "sound": false, "statuses": { "done": true, "needsAttention": false, "error": true } });
    let mut rig = Rig::new(vec![muted]);
    rig.state(0, "working");
    let asked = rig.state(10, "needs_reply");
    assert!(asked.iter().all(|d| kind(d) != "device"));
    let finished = rig.state(20, "finished");
    let alert = finished.iter().find(|d| kind(d) == "device").unwrap();
    assert!(alert.payload["aps"].get("sound").is_none());
}

#[test]
fn a_live_activity_starts_updates_after_the_debounce_and_ends() {
    let mut rig = Rig::new(vec![ios()]);
    let started = rig.state(0, "working");
    assert_eq!(started.len(), 1);
    assert_eq!(kind(&started[0]), "pushToStart");
    let aps = &started[0].payload["aps"];
    assert_eq!(aps["event"], "start");
    assert_eq!(aps["attributes-type"], "DesktopSessionAttributes");
    assert_eq!(aps["attributes"]["desktopName"], "Workstation");
    assert_eq!(aps["attributes"]["routing"]["desktopId"], "desk-r");
    assert_eq!(aps["alert"]["loc-key"], "push.alert.running");
    assert_eq!(aps["content-state"]["runningCount"], 1);
    assert_eq!(aps["content-state"]["threads"][0]["startedAt"], 1_000_000);
    assert_eq!(aps["stale-date"], 1_600);

    rig.registrations[0]["activityTokens"] = json!({ "a-1": "activity" });
    assert!(rig.state(100, "working").is_empty());
    assert!(rig.at(3_099, None).is_empty());
    let updated = rig.at(3_100, None);
    assert_eq!(updated.len(), 1);
    assert_eq!(updated[0].payload["aps"]["event"], "update");
    assert_eq!(updated[0].priority, 5);
    assert!(updated[0].payload["aps"].get("alert").is_none());

    let ended = rig.state(4_000, "idle");
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].payload["aps"]["event"], "end");
    assert_eq!(ended[0].payload["aps"]["dismissal-date"], 1_004 + 900);
}

#[test]
fn redaction_removes_every_title_and_project() {
    let web = json!({
        "deviceId": "web-device-1", "platform": "web", "activityTokens": {},
        "webAppBasePath": "/app/", "webPushSubscription": { "endpoint": "https://push.example" },
    });
    let mut rig = Rig::new(vec![ios(), android(), web]);
    rig.redact = true;
    let mut sent = rig.state(0, "working");
    sent.extend(rig.state(10, "needs_reply"));
    sent.extend(rig.state(20, "finished"));
    assert!(sent.len() >= 5, "{sent:?}");
    for delivery in &sent {
        let text = delivery.payload.to_string();
        assert!(!text.contains("secret") && !text.contains("Repo"), "{text}");
    }
    let web = sent.iter().find(|d| kind(d) == "web").unwrap();
    assert_eq!(web.payload["url"], "/app/thread/t-1");
}

#[test]
fn android_running_is_quiet_debounced_and_replaces_the_attention_card() {
    let mut rig = Rig::new(vec![android()]);
    assert!(rig.state(0, "working").is_empty());
    let running = rig.at(3_000, None);
    assert_eq!(
        running[0].payload,
        json!({ "title": "Fix /secret/path", "body": "Running", "threadId": "t-1", "silent": true })
    );
    assert_eq!(running[0].priority, 5);
    let asked = rig.state(4_000, "needs_approval");
    assert_eq!(asked[0].payload["body"], "Needs your input");
    assert_eq!(asked[0].priority, 10);
    assert!(rig.state(5_000, "working").is_empty());
    let resumed = rig.at(8_000, None);
    assert_eq!(resumed[0].payload["body"], "Running");
    assert_eq!(resumed[0].collapse_id, asked[0].collapse_id);
}

#[test]
fn a_stop_cancels_the_queued_card_and_a_forced_close_stays_silent() {
    let mut rig = Rig::new(vec![android()]);
    rig.state(0, "working");
    assert!(rig.state(1_000, "idle").is_empty());
    assert!(rig.at(5_000, None).is_empty());

    rig.state(6_000, "working");
    let mut forced = state("finished");
    forced["forceCloseActiveTurn"] = json!(true);
    assert!(rig.at(7_000, Some(forced)).is_empty());
    assert!(rig.at(20_000, None).is_empty());
}

#[test]
fn a_failed_push_to_start_is_retried() {
    let mut rig = Rig::new(vec![ios()]);
    let started = rig.state(0, "working");
    rig.session.start_failed(&started[0].registration);
    rig.state(100, "working");
    assert_eq!(kind(&rig.at(3_100, None)[0]), "pushToStart");
}

#[test]
fn push_honors_the_saved_privacy_settings() {
    assert_eq!(notification_settings(&json!({})), (true, false));
    assert_eq!(
        notification_settings(
            &json!({"remotePushEnabled": false, "remotePushRedactContent": true})
        ),
        (false, true)
    );
}

#[test]
fn coordinator_dispatches_on_thread_state_and_prunes_via_gateway() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let events = Arc::new(EventBus::new());
    let server = MockPushServer::start(vec![200, 410]);
    managed_push::dispatch(
        dir.path(),
        "host.push.upsert",
        &json!({ "registration": {
            "deviceId": "ios-device-1234", "platform": "ios",
            "deviceToken": "apns-tok-1", "activityTokens": {},
        } }),
    )
    .expect("upsert ios");

    let mut coordinator = PushCoordinator::new(
        dir.path().to_path_buf(),
        db,
        None,
        Arc::clone(&events),
        "desk-1".to_owned(),
    );
    Arc::get_mut(&mut coordinator)
        .expect("unshared")
        .gateway_url = Some(server.url("/api/push"));
    let mut worker = coordinator.spawn();
    for (status, attention) in [
        ("finished", "none"),
        ("finished", "none"),
        ("working", "needs_approval"),
    ] {
        events.publish(json!({
            "type": "thread-state", "threadId": "t-1",
            "status": status, "attention": attention,
        }));
    }
    for _ in 0..2 {
        server
            .received
            .recv_timeout(Duration::from_secs(5))
            .expect("gateway request");
    }
    worker.shutdown();
    let requests = server.requests.lock().expect("requests");
    assert_eq!(requests.len(), 2);
    let last: Value = serde_json::from_slice(&requests[1].body).unwrap();
    assert_eq!(last["pushType"], "alert");
    assert_eq!(
        last["payload"]["aps"]["alert"]["loc-key"],
        "push.alert.needsApproval"
    );
    let after = managed_push::dispatch(dir.path(), "host.push.list", &json!({})).expect("list");
    assert!(after[0].get("deviceToken").is_none(), "{after}");
}

#[test]
fn idle_worker_unsubscribes_and_joins() {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let events = Arc::new(EventBus::new());
    let coordinator = PushCoordinator::new(
        dir.path().to_owned(),
        db,
        None,
        Arc::clone(&events),
        "test".into(),
    );
    let mut handle = coordinator.spawn();
    assert_eq!(events.subscriber_count(), 1);
    handle.shutdown();
    assert_eq!(events.subscriber_count(), 0);
    handle.shutdown();
}

#[test]
fn a_desktop_pushes_nothing_while_remote_access_is_off() {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let settings = Arc::new(SettingsAuthority::open(dir.path()).unwrap());
    let server = MockPushServer::start(vec![200]);
    managed_push::dispatch(
        dir.path(),
        "host.push.upsert",
        &json!({ "registration": {
            "deviceId": "ios-device-1234", "platform": "ios",
            "deviceToken": "apns-tok-1", "activityTokens": {},
        } }),
    )
    .expect("upsert ios");
    let mut coordinator = PushCoordinator::for_desktop(
        dir.path().to_owned(),
        db,
        Some(Arc::clone(&settings)),
        Arc::new(EventBus::new()),
        "desk-1".to_owned(),
    );
    Arc::get_mut(&mut coordinator)
        .expect("unshared")
        .gateway_url = Some(server.url("/api/push"));
    let set_remote_access = |enabled: bool| {
        let patch = json!({ "remoteAccessEnabled": enabled });
        settings
            .patch(
                patch.as_object().unwrap().clone(),
                None,
                SettingsWriteOptions::user_ui(),
            )
            .expect("settings patch");
    };
    let shutdown = AtomicBool::new(false);
    let mut session = PushSession::default();
    let mut finish_turn = || {
        for attention in ["none", "needs_approval"] {
            let event = json!({
                "type": "thread-state", "threadId": "t-1",
                "status": "working", "attention": attention,
            });
            coordinator.handle(&mut session, &event, &shutdown);
        }
    };

    // Never enabled, then turned off.
    finish_turn();
    set_remote_access(false);
    finish_turn();
    assert!(server.requests.lock().unwrap().is_empty());

    set_remote_access(true);
    finish_turn();
    assert_eq!(server.requests.lock().unwrap().len(), 1);
}

#[test]
fn a_gateway_address_names_its_push_route() {
    for base in ["https://push.example", "https://push.example/api/push"] {
        assert_eq!(gateway_endpoint(base), "https://push.example/api/push");
    }
    assert_eq!(gateway_endpoint("not a url"), "not a url");
}
