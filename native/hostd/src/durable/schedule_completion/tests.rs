#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::mpsc::Receiver;

use super::*;
use crate::durable::schedule_input::{Automation, ExecutionMode};
use crate::durable::schedule_launch::tests::{add_due, launching};

/// A heartbeat whose turn just succeeded, waiting for its verdict.
fn judging(
    dir: &Path,
    verdict: Result<Value, &'static str>,
) -> (
    Arc<DurableServices>,
    crate::ownership::OwnerLease,
    Receiver<(String, Value)>,
) {
    let (svc, lease, requests) = launching(dir, move |method| match method {
        "evaluateScheduleCompletion" => verdict.clone(),
        _ => Ok(json!({})),
    });
    let project = svc.db.ensure_home_project(&svc.events).expect("home");
    svc.db
        .upsert_thread(
            &json!({
                "id": "t", "projectId": project["id"], "title": "Kept", "agentKind": "codex",
                "config": {}, "status": "inactive", "attention": "none",
                "canResumeWithConfig": true, "archived": false, "done": false,
                "starred": false, "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &svc.events,
        )
        .expect("add target");
    let automation = Automation {
        mode: ExecutionMode::Heartbeat {
            target_thread_id: "t".to_owned(),
        },
        completion_policy: CompletionPolicy::AiEvaluated {
            stop_when: "the build is green".to_owned(),
            confidence_threshold: 0.8,
        },
        ..Automation::default()
    };
    add_due(&svc, serde_json::to_value(automation).expect("automation"));
    // A recurring schedule shows whether the verdict stopped it.
    let mut task = svc.db.schedule("s").expect("read").expect("schedule");
    task["recurrence"] = json!({"kind": "hourly", "minute": 0});
    svc.db
        .upsert_schedule(&task, &svc.events)
        .expect("save schedule");
    svc.tick_schedules_once(now_ms()).expect("tick");
    for event in [
        json!({"type": "thread-runtime-event", "threadId": "t",
               "event": {"type": "turn.started", "turnId": "u"}}),
        json!({"type": "thread-runtime-event", "threadId": "t",
               "event": {"type": "turn.completed", "turnId": "u", "state": "completed"}}),
    ] {
        svc.handle_schedule_bus_event(&event);
    }
    (svc, lease, requests)
}

fn run(svc: &DurableServices) -> Value {
    svc.db
        .execute_op("read_schedule_runs", &json!({"scheduleId": "s"}))
        .expect("runs")[0]
        .clone()
}

fn schedule(svc: &DurableServices) -> Value {
    svc.db.schedule("s").expect("read").expect("schedule")
}

fn judge(svc: &DurableServices) {
    let run_id = run(svc)["id"].as_str().expect("run id").to_owned();
    svc.evaluate_schedule_run("s", &run_id);
}

fn verdict(matched: bool, confidence: f64) -> Result<Value, &'static str> {
    Ok(json!({"stopMatched": matched, "confidence": confidence, "reason": "checked"}))
}

#[test]
fn a_confident_match_stops_the_schedule() {
    for (confidence, stops) in [(0.9, true), (0.5, false)] {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease, requests) = judging(tmp.path(), verdict(true, confidence));
        assert_eq!(run(&svc)["status"], "running");

        judge(&svc);

        let run = run(&svc);
        assert_eq!(run["status"], "succeeded");
        assert_eq!(run["result"]["completionEvaluation"]["reason"], "checked");
        assert_eq!(
            run["result"]["completionEvaluation"]["condition"],
            "the build is green"
        );
        assert_eq!(run["result"]["stopReason"] == "completion-condition", stops);
        assert_eq!(schedule(&svc)["enabled"], !stops);
        let asked = requests
            .try_iter()
            .find(|(method, _)| method == "evaluateScheduleCompletion")
            .expect("evaluation");
        assert_eq!(asked.1["condition"], "the build is green");
        assert!(asked.1["projectLocation"]["path"].is_string());
    }
}

#[test]
fn a_failed_evaluation_fails_the_run_and_stops() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = judging(tmp.path(), Err("model unavailable"));

    judge(&svc);

    assert_eq!(run(&svc)["status"], "failed");
    assert_eq!(
        run(&svc)["result"]["stopReason"],
        "completion-evaluation-error"
    );
    assert_eq!(schedule(&svc)["enabled"], false);
}

#[test]
fn cancel_wins_over_a_pending_evaluation_without_interrupting() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, requests) = judging(tmp.path(), verdict(true, 1.0));
    let run_id = run(&svc)["id"].as_str().expect("run id").to_owned();
    requests.try_iter().for_each(drop);

    assert!(svc.cancel_schedule_run(&run_id).expect("cancel"));
    svc.evaluate_schedule_run("s", &run_id);

    assert_eq!(run(&svc)["status"], "cancelled");
    assert_eq!(schedule(&svc)["enabled"], true);
    let methods: Vec<_> = requests.try_iter().map(|(method, _)| method).collect();
    assert_eq!(methods, ["cancelScheduleCompletionEvaluation"]);
}
