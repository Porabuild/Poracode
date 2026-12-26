#![allow(clippy::unwrap_used, clippy::panic)]

use std::time::Duration;

use super::*;
use crate::events::BusMessage;

fn seeded() -> (tempfile::TempDir, Arc<EmbeddedDb>) {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    rusqlite::Connection::open(dir.path().join("state.sqlite"))
        .unwrap()
        .execute_batch(
            r#"INSERT INTO projects(id,name,location_kind,location_path,created_at)
                 VALUES ('p','Repo','posix','/work/p','2026-01-01');
               INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,archived,created_at,updated_at)
                 VALUES ('t','p','Ship it','sample','{}','working','none',0,'2026-01-01','2026-01-01');"#,
        )
        .unwrap();
    (dir, db)
}

fn state(status: &str, attention: &str) -> Value {
    json!({ "type": "thread-state", "threadId": "t", "status": status, "attention": attention })
}

#[test]
fn only_real_transitions_are_classified() {
    let cases = [
        (("launching", "none"), ("idle", "none"), None),
        (("launching", "none"), ("finished", "none"), Some("done")),
        (("launching", "none"), ("error", "none"), Some("error")),
        (("working", "working"), ("finished", "none"), Some("done")),
        (("working", "none"), ("idle", "none"), Some("done")),
        (("idle", "none"), ("finished", "none"), None),
        (("finished", "none"), ("finished", "none"), None),
        (
            ("working", "none"),
            ("working", "needs_approval"),
            Some("needsAttention"),
        ),
        (
            ("needs_approval", "none"),
            ("working", "needs_approval"),
            None,
        ),
        (
            ("working", "none"),
            ("needs_reply", "none"),
            Some("needsAttention"),
        ),
        (("working", "none"), ("error", "none"), Some("error")),
        (("error", "none"), ("error", "none"), None),
        (("working", "none"), ("inactive", "none"), None),
    ];
    for (old, new, expected) in cases {
        assert_eq!(classify(old, new), expected, "{old:?} -> {new:?}");
    }
}

#[test]
fn the_users_settings_gate_each_category_and_cli_statuses() {
    assert!(allowed(&json!({}), "done", "terminal_parse"));
    assert!(!allowed(
        &json!({ "notificationsEnabled": false }),
        "done",
        "server"
    ));
    let done_off = json!({ "notificationStatuses": { "done": false, "error": true } });
    assert!(!allowed(&done_off, "done", "server"));
    assert!(allowed(&done_off, "error", "server"));
    let no_cli = json!({ "notifyL2Cli": false });
    assert!(!allowed(&no_cli, "done", "terminal_parse"));
    assert!(allowed(&no_cli, "done", "cli_hook"));
}

#[test]
fn the_first_state_and_forced_closes_stay_silent() {
    let (_dir, db) = seeded();
    let mut publisher = Publisher {
        db,
        settings: None,
        last_state: HashMap::new(),
    };
    assert_eq!(publisher.notification_for(&state("error", "none")), None);
    publisher.notification_for(&state("working", "working"));
    let mut forced = state("finished", "none");
    forced["forceCloseActiveTurn"] = json!(true);
    assert_eq!(publisher.notification_for(&forced), None);
}

#[test]
fn a_finished_turn_is_published_on_the_bus() {
    let (_dir, db) = seeded();
    let events = Arc::new(EventBus::new());
    let (_, messages) = events.subscribe_v3(false);
    let _publisher = ThreadNotifications::spawn(db, None, Arc::clone(&events)).unwrap();
    events.publish(state("working", "working"));
    events.publish(state("finished", "none"));
    let published = loop {
        let BusMessage::Shared(_, event) = messages.recv_timeout(Duration::from_secs(5)).unwrap()
        else {
            panic!("unexpected bus message");
        };
        if event["type"] == "remote-user-notification" {
            break event;
        }
    };
    assert_eq!(
        *published,
        json!({
            "type": "remote-user-notification",
            "threadId": "t",
            "category": "done",
            "projectName": "Repo",
            "threadTitle": "Ship it",
            "status": "finished",
        })
    );
}
