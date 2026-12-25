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

#[test]
fn dream_sweeps_many_learned_entries_across_batches_and_single_undo_reverts_all() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let seen_prompts: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_for_cb = Arc::clone(&seen_prompts);
    let (svc, _lease, _requests) = crate::durable::schedule_launch::tests::launching_with_payload(
        tmp.path(),
        move |method, payload| match method {
            "getAgentStatuses" => Ok(statuses()),
            "generateMemoryText" => {
                let prompt = payload["prompt"].as_str().unwrap_or("").to_owned();
                seen_for_cb.lock().unwrap().push(prompt.clone());
                let existing_start =
                    prompt.find("\n\nExisting:\n").unwrap() + "\n\nExisting:\n".len();
                let existing_end =
                    prompt[existing_start..].find("\n\nPending:\n").unwrap() + existing_start;
                let existing: Vec<Value> =
                    serde_json::from_str(&prompt[existing_start..existing_end]).unwrap();
                let retire: Vec<&str> = existing
                    .iter()
                    .filter_map(|row| row["id"].as_str())
                    .collect();
                let reply = json!({
                    "observations": [],
                    "retireIds": retire,
                    "skillSuggestions": [{
                        "name": "fast-verify",
                        "description": "Run focused checks before pushing changes.",
                        "why": "Repeated across project rules."
                    }]
                });
                Ok(json!({ "text": reply.to_string() }))
            }
            _ => Ok(json!({})),
        },
    );
    svc.db
        .upsert_project(
            &json!({"id": "p", "name": "P",
                "location": {"kind": if cfg!(windows) { "windows" } else { "posix" },
                    "path": tmp.path().to_string_lossy()}}),
            0,
            &svc.events,
        )
        .expect("project");
    svc.db
        .update_shared_settings(
            &json!({ "memory": { "enabled": true, "suggestSkills": true } }),
            None,
            &svc.events,
        )
        .expect("settings");

    let at = format_iso_ms(NOW);
    // Insert 40 high-confidence `dream` entries + 170 lower-confidence `learned` entries.
    // Previously `LIMIT 100 ORDER BY confidence DESC` hid ALL 170 `learned` entries forever.
    for i in 0..40 {
        svc.db
            .execute_op(
                "upsert_memory_entry",
                &json!({"entry": {
                    "id": format!("dream-{i}"), "scope": "project", "projectId": "p", "repoKey": null,
                    "category": "project", "summary": format!("Existing dream note on port {} covering module alpha subsystem details.", 8000 + i),
                    "body": "b", "confidence": 0.85, "polarity": "fact", "quote": null,
                    "lockedByUser": false, "pinned": false, "archived": false,
                    "usageCount": 5, "lastUsedAt": null, "createdAt": at, "updatedAt": at, "source": "dream"
                }}),
            )
            .expect("dream entry");
    }
    for i in 0..170 {
        svc.db
            .execute_op(
                "upsert_memory_entry",
                &json!({"entry": {
                    "id": format!("learned-{i}"), "scope": "project", "projectId": "p", "repoKey": null,
                    "category": "project", "summary": format!("Ephemeral learned PR note #{:04} mentioning temporary branch details.", 1000 + i),
                    "body": "b", "confidence": 0.75, "polarity": "fact", "quote": null,
                    "lockedByUser": false, "pinned": false, "archived": false,
                    "usageCount": 0, "lastUsedAt": null, "createdAt": at, "updatedAt": at, "source": "learned"
                }}),
            )
            .expect("learned entry");
    }
    // Also add 1 locked user entry — must appear in Protected, never retired.
    svc.db
        .execute_op(
            "upsert_memory_entry",
            &json!({"entry": {
                "id": "pinned-user", "scope": "project", "projectId": "p", "repoKey": null,
                "category": "feedback", "summary": "Always show before/after screenshots.",
                "body": "b", "confidence": 1.0, "polarity": "positive", "quote": null,
                "lockedByUser": true, "pinned": true, "archived": false,
                "usageCount": 100, "lastUsedAt": null, "createdAt": at, "updatedAt": at, "source": "user"
            }}),
        )
        .expect("pinned entry");

    let result = svc.run_memory_dream(true).expect("multi-batch dream");
    let prompts = seen_prompts.lock().unwrap();
    assert!(
        prompts.len() >= 2,
        "expected multi-batch sweep, got {} calls",
        prompts.len()
    );
    assert!(prompts[0].contains("\n\nProtected:\n["));
    assert!(
        prompts[0].contains("learned-"),
        "learned entries must be visible in batch 1"
    );
    assert_eq!(result["retired"], 210);
    assert_eq!(result["suggested"], 1);

    let remaining = svc
        .db
        .execute_op("read_memory_entries", &json!({}))
        .expect("entries");
    assert_eq!(remaining.as_array().map(Vec::len), Some(1));
    assert_eq!(remaining[0]["id"], "pinned-user");

    // One undo reverts ALL batches and removes the suggested skill!
    let run_id = result["runId"].as_str().expect("runId");
    let undone = svc
        .db
        .execute_op(
            "undo_memory_dream",
            &json!({ "id": run_id, "now": format_iso_ms(now_ms() + 60_000) }),
        )
        .expect("undo");
    assert_eq!(undone, json!({ "ok": true }));
    let restored = svc
        .db
        .execute_op("read_memory_entries", &json!({}))
        .expect("restored");
    assert_eq!(restored.as_array().map(Vec::len), Some(211));
    let suggestions = svc
        .db
        .execute_op("read_memory_suggestions", &json!({}))
        .expect("suggestions");
    assert_eq!(suggestions.as_array().map(Vec::len), Some(0));
}

#[test]
fn capture_includes_existing_hints_and_scheduled_dream_runs_for_learned_backlog() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({"enabled": true}));
    let at = format_iso_ms(NOW);
    for (i, text) in [
        "Learned convention alpha for bun package scripts.",
        "Learned convention beta for cargo clippy verification.",
        "Learned convention gamma for swift interface reviews.",
        "Learned convention delta for kotlin compose tests.",
        "Learned convention epsilon for postgres schema backups.",
    ]
    .iter()
    .enumerate()
    {
        host.op(
            "upsert_memory_entry",
            json!({"entry": {
                "id": format!("l{i}"), "scope": "global", "projectId": null, "category": "user",
                "summary": text, "body": text, "confidence": 0.75, "polarity": "fact",
                "quote": null, "lockedByUser": false, "pinned": false, "archived": false,
                "usageCount": 0, "lastUsedAt": null, "createdAt": at, "updatedAt": at,
                "source": "learned"
            }}),
        );
    }
    host.thread("t", PROSE);
    host.answer(Ok(learned()));
    assert_eq!(host.pass(LATER).captured, 1);
    let capture_runs = host.runs();
    assert_eq!(capture_runs.len(), 1);
    let prompt = capture_runs[0]["prompt"].as_str().expect("prompt");
    assert!(
        prompt.contains("Already remembered (do not repeat or paraphrase):"),
        "{prompt}"
    );
    assert!(prompt.contains("Learned convention alpha"), "{prompt}");

    // Even with 0 pending candidates, >=5 unconsolidated learned entries make scheduled Dream due!
    host.answer(Ok(json!({ "observations": [], "retireIds": ["l0"] })));
    host.svc.run_scheduled_dream(LATER);
    assert!(
        !host.runs().is_empty(),
        "scheduled dream should fire on learned backlog"
    );
}

#[test]
fn dream_runs_global_bucket_before_large_project_buckets() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let scopes_seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_cb = Arc::clone(&scopes_seen);
    let (svc, _lease, _requests) = crate::durable::schedule_launch::tests::launching_with_payload(
        tmp.path(),
        move |method, payload| match method {
            "getAgentStatuses" => Ok(statuses()),
            "generateMemoryText" => {
                let prompt = payload["prompt"].as_str().unwrap_or("");
                let scope_line = prompt
                    .lines()
                    .find(|l| l.starts_with("Scope: "))
                    .unwrap_or("")
                    .to_owned();
                seen_cb.lock().unwrap().push(scope_line);
                Ok(json!({ "text": "{\"observations\":[],\"retireIds\":[]}" }))
            }
            _ => Ok(json!({})),
        },
    );
    svc.db
        .upsert_project(
            &json!({"id": "big", "name": "BigRepo",
                "location": {"kind": if cfg!(windows) { "windows" } else { "posix" },
                    "path": tmp.path().to_string_lossy()}}),
            0,
            &svc.events,
        )
        .expect("project");
    svc.db
        .update_shared_settings(&json!({ "memory": { "enabled": true } }), None, &svc.events)
        .expect("settings");
    let at = format_iso_ms(NOW);
    for (id, scope, pid, text) in [
        (
            "g1",
            "global",
            Value::Null,
            "Prefer concise explanations in reviews.",
        ),
        (
            "g2",
            "global",
            Value::Null,
            "Always run formatter before final handoff.",
        ),
        (
            "p1",
            "project",
            json!("big"),
            "BigRepo deploys containers on port 9091.",
        ),
        (
            "p2",
            "project",
            json!("big"),
            "BigRepo migrations require postgres fourteen.",
        ),
        (
            "p3",
            "project",
            json!("big"),
            "BigRepo cache flushes on release tag push.",
        ),
        (
            "p4",
            "project",
            json!("big"),
            "BigRepo worker queues drain through redis.",
        ),
    ] {
        svc.db
            .execute_op(
                "upsert_memory_entry",
                &json!({"entry": {
                    "id": id, "scope": scope, "projectId": pid, "repoKey": null,
                    "category": if scope == "global" { "feedback" } else { "project" },
                    "summary": text, "body": text, "confidence": 0.75, "polarity": "fact",
                    "quote": null, "lockedByUser": false, "pinned": false, "archived": false,
                    "usageCount": 0, "lastUsedAt": null, "createdAt": at, "updatedAt": at,
                    "source": "learned"
                }}),
            )
            .expect("entry");
    }

    svc.run_memory_dream(true).expect("dream");
    let seen = scopes_seen.lock().unwrap();
    assert_eq!(seen.len(), 2, "{seen:?}");
    assert!(seen[0].starts_with("Scope: global"), "{seen:?}");
    assert!(seen[1].starts_with("Scope: project"), "{seen:?}");
}

#[test]
fn dream_reports_error_and_leaves_schedule_unadvanced_when_first_model_call_fails_after_preclean() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({ "enabled": true }));
    let at = format_iso_ms(NOW);
    for (id, summary) in [
        ("noise", "The user communicates in English."),
        ("k1", "Prefer small focused pull requests."),
        ("k2", "Avoid verbose shell output during builds."),
    ] {
        host.op(
            "upsert_memory_entry",
            json!({"entry": {
                "id": id, "scope": "global", "projectId": null, "repoKey": null,
                "category": "feedback", "summary": summary, "body": summary,
                "confidence": 0.75, "polarity": "fact", "quote": null,
                "lockedByUser": false, "pinned": false, "archived": false,
                "usageCount": 0, "lastUsedAt": null, "createdAt": at, "updatedAt": at,
                "source": "learned"
            }}),
        );
    }
    host.answer(Err("upstream 503"));
    let err = host
        .svc
        .run_memory_dream(true)
        .expect_err("first model failure must not be masked by preclean");
    assert!(!err.is_empty());
    // Preclean retired the provable noise without stamping lastDreamAt.
    let status = host.op("read_memory_status", json!({}));
    assert_eq!(status["entryCount"], 2);
    assert!(status["lastDreamRunId"].is_string());
    let schedule = host.op("read_memory_dream_schedule", json!({}));
    assert!(
        schedule.is_null() || schedule == Value::Bool(false),
        "lastDreamAt should stay unset after failed model run: {schedule}"
    );
}

#[test]
fn dream_drains_more_than_80_concise_pending_candidates_within_20k_prompt_ceiling() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let max_prompt_len = Arc::new(Mutex::new(0usize));
    let call_count = Arc::new(Mutex::new(0usize));
    let max_cb = Arc::clone(&max_prompt_len);
    let calls_cb = Arc::clone(&call_count);
    let (svc, _lease, _rx) = crate::durable::schedule_launch::tests::launching_with_payload(
        tmp.path(),
        move |method, payload| match method {
            "getAgentStatuses" => Ok(statuses()),
            "generateMemoryText" => {
                let prompt = payload["prompt"].as_str().unwrap_or("");
                let mut m = max_cb.lock().unwrap();
                *m = (*m).max(prompt.chars().count());
                *calls_cb.lock().unwrap() += 1;
                Ok(json!({ "text": "{\"observations\":[],\"retireIds\":[]}" }))
            }
            _ => Ok(json!({})),
        },
    );
    svc.db
        .upsert_project(
            &json!({"id": "p", "name": "P",
                "location": {"kind": if cfg!(windows) { "windows" } else { "posix" },
                    "path": tmp.path().to_string_lossy()}}),
            0,
            &svc.events,
        )
        .expect("project");
    svc.db
        .update_shared_settings(&json!({ "memory": { "enabled": true } }), None, &svc.events)
        .expect("settings");
    let at = format_iso_ms(NOW);
    for i in 0..95 {
        svc.db
            .execute_op(
                "insert_memory_candidate",
                &json!({"candidate": {
                    "id": format!("c-{i:03}"), "threadId": "t", "projectId": null,
                    "scope": "global", "category": "feedback",
                    "statement": format!("Rule number {i} for port {}.", 5000 + i),
                    "quote": null, "polarity": "positive", "confidence": 0.7,
                    "explicit": false, "status": "pending", "createdAt": at
                }}),
            )
            .expect("candidate");
    }

    svc.run_memory_dream(true).expect("dream");
    assert!(
        *call_count.lock().unwrap() >= 2,
        "must drain >80 pending across >=2 calls"
    );
    assert!(
        *max_prompt_len.lock().unwrap() <= 20_000,
        "Dream prompt exceeded MAX_MEMORY_PROMPT_CHARS: {}",
        *max_prompt_len.lock().unwrap()
    );
    let status = svc
        .db
        .execute_op("read_memory_status", &json!({}))
        .expect("status");
    assert_eq!(status["pendingCandidates"], 0);
}

#[test]
fn cancelled_dream_before_first_batch_does_not_fall_through_to_rule_based_dream() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let host = Host::new(tmp.path(), json!({ "enabled": true }));
    pending_note(&host, "cancel-check");
    host.svc.shutdown.trigger();
    assert!(host.svc.run_memory_dream(true).is_err());
    let status = host.op("read_memory_status", json!({}));
    assert_eq!(status["pendingCandidates"], 1);
    assert_eq!(status["entryCount"], 0);
}
