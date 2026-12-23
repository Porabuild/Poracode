#![allow(clippy::expect_used, clippy::unwrap_used)]

//! Memory's model runs, against a supervisor that answers in place of a CLI.

use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};

use super::super::*;
use crate::desktop_ipc::db_rpc::{DbRpcError, MemoryCommandHook as _};
use crate::durable::schedule_launch::tests::launching;

const NOW: u64 = 2_000_000_000_000;
const LATER: u64 = NOW + 600_000;

/// What the fake model answers next; `Err` is a failed run.
type Answer = Arc<Mutex<Result<String, &'static str>>>;

fn statuses() -> Value {
    let agent = |kind: &str, rank: u64| {
        json!({"kind": kind, "installed": true, "authState": "authenticated", "capabilities": {
            "supportsOneShot": true, "utilityRank": rank,
            "models": [{"id": format!("{kind}-max"), "label": "Max"},
                       {"id": format!("{kind}-mini"), "label": "Mini"}],
        }})
    };
    json!({"windows": [agent("alpha", 1), agent("beta", 2)], "wsl": []})
}

struct Host {
    svc: Arc<DurableServices>,
    _lease: crate::ownership::OwnerLease,
    requests: Receiver<(String, Value)>,
    answer: Answer,
}

impl Host {
    fn new(dir: &Path, memory: Value) -> Self {
        let answer: Answer = Arc::new(Mutex::new(Ok(String::new())));
        let reply = Arc::clone(&answer);
        let (svc, lease, requests) = launching(dir, move |method| match method {
            "getAgentStatuses" => Ok(statuses()),
            "generateMemoryText" => reply
                .lock()
                .unwrap()
                .clone()
                .map(|text| json!({ "text": text })),
            _ => Ok(json!({})),
        });
        svc.db
            .upsert_project(
                &json!({"id": "p", "name": "P",
                    "location": {"kind": if cfg!(windows) { "windows" } else { "posix" },
                        "path": dir.to_string_lossy()}}),
                0,
                &svc.events,
            )
            .expect("project");
        let host = Self {
            svc,
            _lease: lease,
            requests,
            answer,
        };
        host.configure(memory);
        // Opting in draws the line: only later turns are read.
        host.pass(NOW);
        host
    }

    fn configure(&self, memory: Value) {
        self.svc
            .db
            .update_shared_settings(&json!({ "memory": memory }), None, &self.svc.events)
            .expect("settings");
    }

    fn answer(&self, answer: Result<Value, &'static str>) {
        *self.answer.lock().unwrap() = answer.map(|value| value.to_string());
    }

    fn pass(&self, now: u64) -> MemoryCaptureStats {
        self.svc.run_memory_capture_pass(now).expect("capture pass")
    }

    fn thread(&self, id: &str, said: &str) {
        let at = format_iso_ms(NOW + 1_000);
        self.svc
            .db
            .upsert_thread(
                &json!({"id": id, "projectId": "p", "title": "T", "agentKind": "alpha",
                    "config": {}, "status": "idle", "attention": "none",
                    "createdAt": at, "updatedAt": at, "lastTurnEndedAt": at}),
                0,
                &self.svc.events,
            )
            .expect("thread");
        self.op(
            "replace_thread_runtime_items",
            json!({"threadId": id, "items": [{"id": format!("{id}-u"), "position": 1,
                "type": "user_message", "state": "completed", "payload": {"text": said}}]}),
        );
    }

    fn op(&self, op: &str, params: Value) -> Value {
        self.svc.db.execute_op(op, &params).expect(op)
    }

    fn summaries(&self) -> Vec<String> {
        self.op("read_memory_entries", json!({}))
            .as_array()
            .expect("entries")
            .iter()
            .map(|entry| entry["summary"].as_str().expect("summary").to_owned())
            .collect()
    }

    /// The model runs asked for since the last call.
    fn runs(&self) -> Vec<Value> {
        self.requests
            .try_iter()
            .filter(|(method, _)| method == "generateMemoryText")
            .map(|(_, payload)| payload)
            .collect()
    }
}

const PROSE: &str = "The billing service listens on port 8081 and ships from the release branch. \
                     The token: hunter2 opens its dashboard.";

fn learned() -> Value {
    json!({"observations": [{"scope": "project", "category": "project",
        "statement": "The billing service listens on port 8081.",
        "polarity": "fact", "explicit": true}]})
}

#[test]
fn capture_asks_the_chosen_model_about_plain_prose() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(
        tmp.path(),
        json!({"enabled": true, "captureProvider": "beta", "captureModel": "beta-max",
            "captureEffort": "low", "captureFast": true}),
    );
    host.thread("t", PROSE);
    host.answer(Ok(learned()));

    assert_eq!(host.pass(LATER).captured, 1);

    let runs = host.runs();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["agentKind"], "beta");
    assert_eq!(
        runs[0]["selection"],
        json!({"model": "beta-max", "effort": "low", "fast": true})
    );
    let prompt = runs[0]["prompt"].as_str().expect("prompt");
    assert!(prompt.starts_with("Extract durable memories"));
    assert!(prompt.contains("port 8081") && !prompt.contains("hunter2"));
    assert_eq!(
        host.summaries(),
        ["The billing service listens on port 8081."]
    );
}

#[test]
fn an_automatic_choice_takes_the_cheap_model_and_moves_on_after_a_failure() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    host.thread("t", PROSE);
    host.answer(Err("provider echoed the prompt"));

    assert_eq!(host.pass(LATER).captured, 0);

    let tried: Vec<_> = host
        .runs()
        .iter()
        .map(|run| run["selection"]["model"].clone())
        .collect();
    assert_eq!(tried, [json!("alpha-mini"), json!("beta-mini")]);
    assert!(host.summaries().is_empty());
    // The turn is read again after the backoff, not before it.
    host.answer(Ok(learned()));
    assert_eq!(host.pass(LATER + 60_000).captured, 0);
    assert_eq!(host.pass(LATER + MEMORY_RETRY_BACKOFF_MS).captured, 1);
    assert_eq!(host.summaries().len(), 1);
}

#[test]
fn an_unreadable_answer_falls_back_to_the_stated_rules() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    host.thread(
        "t",
        "Always use bun here. The rest of this turn is background.",
    );
    *host.answer.lock().unwrap() = Ok("I would rather not answer".to_owned());

    assert_eq!(host.pass(LATER).captured, 1);

    assert_eq!(host.runs().len(), 1);
    assert_eq!(
        host.summaries(),
        ["Always use bun here. The rest of this turn is background."]
    );
}

#[test]
fn nothing_reaches_a_model_when_memory_is_off_or_the_thread_opted_out() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    host.thread("t", PROSE);
    host.op(
        "set_memory_thread_state",
        json!({"threadId": "t", "mode": "incognito", "updatedAt": format_iso_ms(NOW)}),
    );
    host.pass(LATER);
    host.thread("off", PROSE);
    host.configure(json!({"enabled": false}));
    host.pass(LATER);

    assert!(host.runs().is_empty());
    assert!(host.summaries().is_empty());
}

fn keep(host: &Host, id: &str, summary: &str, locked: bool) {
    let at = format_iso_ms(now_ms());
    host.op(
        "upsert_memory_entry",
        json!({"entry": {"id": id, "scope": "global", "projectId": null, "category": "user",
            "summary": summary, "body": summary, "confidence": 0.8, "polarity": "fact",
            "quote": null, "lockedByUser": locked, "pinned": false, "archived": false,
            "usageCount": 0, "lastUsedAt": null, "createdAt": at, "updatedAt": at,
            "source": "learned"}}),
    );
}

#[test]
fn dream_retires_what_the_dream_model_finds_superseded() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    keep(&host, "old", "Deploys use token: hunter2", false);
    keep(&host, "new", "Deploys use the release branch", false);
    keep(&host, "mine", "Reply in English", true);
    host.answer(Ok(json!({"retireIds": ["old", "mine", "unknown"]})));

    let result = host
        .svc
        .handle_memory_command("dream", &json!({}))
        .expect("handled")
        .expect("dream");

    assert_eq!(result["retired"], 1);
    let runs = host.runs();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["agentKind"], "alpha");
    assert_eq!(runs[0]["selection"], json!({"model": "alpha-max"}));
    let prompt = runs[0]["prompt"].as_str().expect("prompt");
    assert!(prompt.contains("\n\nExisting:\n[") && prompt.contains("\n\nPending:\n[]"));
    assert!(!prompt.contains("hunter2"));
    let mut kept = host.summaries();
    kept.sort();
    assert_eq!(kept, ["Deploys use the release branch", "Reply in English"]);
}

#[test]
fn a_failed_or_unreadable_dream_changes_nothing() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    keep(&host, "a", "Deploys use the release branch", false);
    keep(&host, "b", "Releases are cut on Fridays", false);

    host.answer(Err("provider echoed the prompt"));
    let failed = host.svc.run_memory_dream(true).expect_err("no model");
    assert!(!failed.contains("echoed"), "{failed}");
    *host.answer.lock().unwrap() = Ok("{\"retireIds\": \"a\"}".to_owned());
    assert!(host.svc.run_memory_dream(true).is_err());

    assert_eq!(host.summaries().len(), 2);
    let status = host.op("read_memory_status", json!({}));
    assert!(status["lastDreamAt"].is_null());
}

#[test]
fn a_dream_with_nothing_to_weigh_runs_no_model() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    keep(&host, "a", "Deploys use the release branch", false);

    host.svc.run_memory_dream(true).expect("dream");

    assert!(host.runs().is_empty());
}

const RULE: &str = "Always run the formatter first";

#[test]
fn capture_waits_for_the_chosen_idle_time() {
    for (timing, custom, wait) in [
        ("settle-2m", None, 120_000),
        ("settle-90s", None, 90_000),
        ("custom", Some(5), 300_000),
        ("custom", None, 600_000),
    ] {
        let tmp = tempfile::tempdir().expect("tempdir");
        let mut memory = json!({"enabled": true, "captureTiming": timing});
        if let Some(minutes) = custom {
            memory["captureCustomMinutes"] = minutes.into();
        }
        let host = Host::new(tmp.path(), memory);
        host.thread("t", RULE);
        // The turn ended a second after `NOW`.
        let due = NOW + 1_000 + wait;

        assert_eq!(host.pass(due - 1_000).captured, 0, "{timing} {custom:?}");
        assert_eq!(host.pass(due).captured, 1, "{timing} {custom:?}");
    }
}

#[test]
fn lifecycle_timing_captures_only_finished_chats() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(
        tmp.path(),
        json!({"enabled": true, "captureTiming": "lifecycle"}),
    );
    host.thread("t", RULE);
    assert_eq!(host.pass(NOW + 86_400_000).captured, 0);

    let done = json!({"threadIds": ["t"], "doneAt": format_iso_ms(LATER)});
    host.op("set_threads_done", done);

    assert_eq!(host.pass(NOW + 86_400_000).captured, 1);
}

const DAY: u64 = 86_400_000;

fn pending_note(host: &Host, id: &str) {
    let note = json!({"id": id, "threadId": null, "projectId": null, "scope": "global",
        "category": "user", "statement": format!("Note {id} about reviews"), "quote": null,
        "polarity": "fact", "confidence": 0.5, "explicit": false, "status": "pending",
        "createdAt": format_iso_ms(NOW)});
    host.op("insert_memory_candidate", json!({ "candidate": note }));
}

#[test]
fn a_scheduled_dream_runs_once_per_cadence_even_after_a_restart() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true, "dreamCadence": "3d"}));
    host.answer(Ok(json!({"observations": []})));
    host.svc.run_scheduled_dream(NOW);
    assert!(host.runs().is_empty(), "nothing is waiting");

    pending_note(&host, "a");
    host.svc.run_scheduled_dream(NOW);
    assert_eq!(host.runs().len(), 1);

    pending_note(&host, "b");
    drop(host);
    let host = Host::new(tmp.path(), json!({"enabled": true, "dreamCadence": "3d"}));
    host.answer(Ok(json!({"observations": []})));
    host.svc.run_scheduled_dream(NOW + 3 * DAY - 1_000);
    assert!(host.runs().is_empty(), "not due yet");
    host.svc.run_scheduled_dream(NOW + 3 * DAY);
    assert_eq!(host.runs().len(), 1);
}

#[test]
fn a_failed_scheduled_dream_waits_before_trying_again() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    pending_note(&host, "a");
    host.answer(Err("no"));

    host.svc.run_scheduled_dream(NOW);
    let tried = host.runs().len();
    assert!(tried > 0);
    host.svc.run_scheduled_dream(NOW + 14 * 60_000);
    assert!(host.runs().is_empty());
    host.svc.run_scheduled_dream(NOW + 15 * 60_000);
    assert_eq!(host.runs().len(), tried);
}

#[test]
fn no_dream_is_scheduled_when_it_is_manual_or_memory_stopped_learning() {
    for memory in [
        json!({"enabled": true, "dreamCadence": "manual"}),
        json!({"enabled": true, "learning": false}),
        json!({"enabled": false}),
    ] {
        let tmp = tempfile::tempdir().expect("tempdir");
        let host = Host::new(tmp.path(), memory.clone());
        pending_note(&host, "a");
        host.svc.run_scheduled_dream(NOW + 30 * DAY);
        assert!(host.runs().is_empty(), "{memory}");
    }
}

#[test]
fn learned_project_notes_follow_the_repository() {
    let tmp = tempfile::tempdir().expect("tempdir");
    crate::host_memory::bind_test_repository(tmp.path());
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    let bound = crate::host_memory::repo_key(&host.svc.db, "p").expect("key");
    assert!(
        bound
            .as_deref()
            .is_some_and(|key| key.ends_with("acme/app"))
    );
    let note = |statement: &str| {
        json!({"observations": [{"scope": "project", "category": "project",
            "statement": statement, "polarity": "fact", "explicit": true}]})
    };

    host.thread("open", PROSE);
    host.answer(Ok(note("The billing service listens on port 8081.")));
    host.pass(LATER);
    host.thread("deleted", PROSE);
    host.svc
        .db
        .delete_thread("deleted", &host.svc.events)
        .expect("delete");
    host.answer(Ok(note("Releases ship from the release branch.")));
    assert_eq!(host.pass(LATER).spooled, 1);

    let entries = host.op("read_memory_entries", json!({}));
    let entries = entries.as_array().expect("entries");
    assert_eq!(entries.len(), 2);
    for entry in entries {
        assert_eq!(entry["repoKey"].as_str(), bound.as_deref(), "{entry}");
    }
}

#[test]
fn the_desktop_cannot_undo_while_a_dream_runs() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = crate::durable::tests::test_services(tmp.path());
    let undo = || svc.handle_memory_command("undo", &json!({ "id": "run" }));
    let dream = svc.hold_memory_dream();
    assert!(matches!(undo(), Some(Err(DbRpcError::InvalidPayload(_)))));
    drop(dream);
    // Left to the database once nothing rewrites the notes.
    assert!(undo().is_none());
}
