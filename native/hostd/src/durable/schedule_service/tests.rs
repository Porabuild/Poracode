#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::*;
use crate::durable::tests::test_services;

fn input(recurrence: Value) -> Value {
    json!({
        "name": "  Morning check ",
        "prompt": "Summarize",
        "agentKind": "codex",
        "config": { "model": "m", "fast": false },
        "recurrence": recurrence,
        "enabled": true
    })
}

fn every(n: u32) -> Value {
    json!({ "kind": "interval", "every": n, "unit": "minutes" })
}

fn id(task: &Value) -> &str {
    task["id"].as_str().expect("id")
}

#[test]
fn create_normalizes_the_definition_and_assigns_a_uuid() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut new = input(json!({
        "kind": "weekly", "days": [3, 1, 3], "time": "09:00", "timeZone": " europe/london "
    }));
    new["id"] = json!("chosen-by-client");
    new["lastStatus"] = json!("succeeded");

    let task = svc
        .create_schedule(&new, ScheduleCaller::Host)
        .expect("create");

    assert!(Uuid::parse_str(id(&task)).is_ok());
    assert_eq!(task["name"], "Morning check");
    assert_eq!(task["config"], json!({ "model": "m", "fast": false }));
    assert_eq!(task["recurrence"]["days"], json!([1, 3]));
    assert_eq!(task["recurrence"]["timeZone"], "Europe/London");
    assert_eq!(task["automation"]["mode"]["kind"], "new-thread");
    assert_eq!(task["automation"]["maxRuntimeSeconds"], 3_600);
    assert_eq!(task["lastStatus"], "never");
    assert!(task["nextRunAt"].is_string());

    let cron = svc
        .create_schedule(
            &input(json!({
                "kind": "cron", "expression": "  0  9 * *  1-5 ", "timeZone": "utc"
            })),
            ScheduleCaller::Host,
        )
        .expect("create cron");
    assert_eq!(cron["recurrence"]["expression"], "0 9 * * 1-5");
    assert_eq!(cron["recurrence"]["timeZone"], "UTC");
}

#[test]
fn definitions_the_clients_would_refuse_are_not_stored() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut heartbeat_only = serde_json::to_value(Automation::default()).expect("automation");
    heartbeat_only["completionPolicy"] =
        json!({ "kind": "ai-evaluated", "stopWhen": "done", "confidenceThreshold": 0.5 });
    for (field, value) in [
        ("name", json!("   ")),
        ("prompt", json!("")),
        ("config", json!({})),
        ("config", json!({ "model": "m", "selectionBinding": {} })),
        ("enabled", json!("yes")),
        ("recurrence", json!({ "kind": "daily" })),
        (
            "recurrence",
            json!({ "kind": "once", "runAt": "2030-01-01T00:00:00+01:00" }),
        ),
        ("automation", json!({ "version": 1 })),
        ("automation", heartbeat_only),
        ("projectId", json!(7)),
    ] {
        let mut bad = input(every(5));
        bad[field] = value.clone();
        assert!(
            matches!(
                svc.create_schedule(&bad, ScheduleCaller::Host),
                Err(ScheduleError::Invalid(_))
            ),
            "{field} {value}"
        );
    }
    assert_eq!(svc.db.schedules().expect("list")["schedules"], json!([]));
}

#[test]
fn an_edit_keeps_cadence_and_saved_fields_until_the_recurrence_changes() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut new = input(every(30));
    new["config"]["runtimeVariant"] = json!("sdk");
    let mut automation = serde_json::to_value(Automation::default()).expect("automation");
    automation["stopOnError"] = json!(true);
    new["automation"] = automation.clone();
    let task = svc
        .create_schedule(&new, ScheduleCaller::Host)
        .expect("create");

    let mut edit = input(every(30));
    edit["prompt"] = json!("Changed");
    let edited = svc
        .update_schedule(id(&task), &edit, ScheduleCaller::Host)
        .expect("edit");
    assert_eq!(edited["nextRunAt"], task["nextRunAt"]);
    assert_eq!(edited["automation"], automation);
    assert_eq!(edited["config"]["runtimeVariant"], "sdk");
    assert_eq!(edited["createdAt"], task["createdAt"]);
    assert_eq!(edited["prompt"], "Changed");

    edit["agentKind"] = json!("other");
    edit["recurrence"] = every(90);
    let changed = svc
        .update_schedule(id(&task), &edit, ScheduleCaller::Host)
        .expect("change");
    assert_ne!(changed["nextRunAt"], task["nextRunAt"]);
    assert!(changed["config"].get("runtimeVariant").is_none());

    edit["enabled"] = json!(false);
    let paused = svc
        .update_schedule(id(&task), &edit, ScheduleCaller::Host)
        .expect("pause");
    assert_eq!(paused["nextRunAt"], Value::Null);
    assert_eq!(
        svc.update_schedule("missing", &edit, ScheduleCaller::Host),
        Err(ScheduleError::NotFound)
    );
}

/// An older client sends every field it knows and never `repositories`.
#[test]
fn an_edit_that_does_not_name_repositories_keeps_them() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut new = input(every(5));
    new["projectId"] = json!("p");
    assert!(
        svc.create_schedule(&new, ScheduleCaller::Host)
            .expect("create")["repositories"]
            .is_null(),
        "nothing is made up"
    );
    let chosen =
        json!([{ "repositoryId": "api", "baseBranch": "main" }, { "repositoryId": "web-app" }]);
    new["repositories"] = chosen.clone();
    let task = svc
        .create_schedule(&new, ScheduleCaller::Host)
        .expect("create");
    assert_eq!(task["repositories"], chosen);

    let edit = |patch: Value| {
        let mut edited = input(every(5));
        edited["projectId"] = json!("p");
        for (key, value) in patch.as_object().expect("patch") {
            edited[key] = value.clone();
        }
        svc.update_schedule(id(&task), &edited, ScheduleCaller::Host)
            .expect("update")
    };
    assert_eq!(edit(json!({ "name": "Renamed" }))["repositories"], chosen);
    // The ids mean nothing in another project.
    assert!(edit(json!({ "projectId": "other" }))["repositories"].is_null());
    let api = json!([{ "repositoryId": "api" }]);
    assert_eq!(edit(json!({ "repositories": api }))["repositories"], api);
    assert!(edit(json!({ "repositories": null }))["repositories"].is_null());
    for bad in [
        json!([]),
        json!("api"),
        json!([{ "repositoryId": "a" }, { "repositoryId": "a" }]),
    ] {
        let mut wrong = input(every(5));
        wrong["repositories"] = bad;
        assert!(svc.create_schedule(&wrong, ScheduleCaller::Host).is_err());
    }
}

#[test]
fn an_end_before_the_kept_next_run_finishes_the_schedule() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut edit = input(every(30));
    let task = svc
        .create_schedule(&edit, ScheduleCaller::Host)
        .expect("create");
    assert!(task["nextRunAt"].is_string());

    let mut automation = serde_json::to_value(Automation::default()).expect("automation");
    automation["endsAt"] = json!(format_iso_ms(now_ms() + 60_000));
    edit["automation"] = automation;
    let ended = svc
        .update_schedule(id(&task), &edit, ScheduleCaller::Host)
        .expect("edit");
    assert_eq!(ended["nextRunAt"], Value::Null);
    assert_eq!(ended["enabled"], false);
}

#[test]
fn a_manual_run_counts_an_iteration_and_leaves_the_next_run_alone() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut new = input(every(30));
    let mut automation = serde_json::to_value(Automation::default()).expect("automation");
    automation["maxIterations"] = json!(2);
    new["automation"] = automation;
    let task = svc
        .create_schedule(&new, ScheduleCaller::Host)
        .expect("create");

    let mut counts = Vec::new();
    for _ in 0..3 {
        let after = svc
            .run_schedule_now(id(&task), ScheduleCaller::Host)
            .expect("run");
        // Reaching the iteration limit stops the schedule, and a later manual
        // run does not turn it back on.
        if counts.is_empty() {
            assert_eq!(after["nextRunAt"], task["nextRunAt"]);
            assert_eq!(after["enabled"], true);
        } else {
            assert_eq!(after["nextRunAt"], Value::Null);
            assert_eq!(after["enabled"], false);
        }
        // No supervisor in this test: the launch failure is recorded.
        assert_eq!(after["lastStatus"], "failed");
        counts.push(after["iterationCount"].as_u64().expect("count"));
    }
    assert_eq!(counts, [1, 2, 1]);

    let runs = svc
        .db
        .execute_op("read_schedule_runs", &json!({ "scheduleId": id(&task) }))
        .expect("runs");
    let runs = runs.as_array().expect("runs array");
    assert_eq!(runs.len(), 3);
    assert!(runs.iter().all(|run| run["trigger"] == "manual"));

    svc.delete_schedule(id(&task)).expect("delete");
    assert_eq!(
        svc.run_schedule_now(id(&task), ScheduleCaller::Host),
        Err(ScheduleError::NotFound)
    );
}

#[test]
fn ids_from_earlier_native_hosts_become_uuids_with_their_history() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let uuid = "0f9b2f4e-2a44-4f43-9a9c-3d0f8a1c2b11";
    let old = format!("sched_{uuid}");
    let mut task = input(every(30));
    task["id"] = json!(old);
    task["nextRunAt"] = json!("2999-01-01T00:00:00.000Z");
    task["createdAt"] = json!("2026-01-01T00:00:00.000Z");
    task["updatedAt"] = json!("2026-01-01T00:00:00.000Z");
    svc.db.upsert_schedule(&task, &svc.events).expect("old row");
    svc.db
        .execute_op(
            "insert_schedule_run",
            &json!({ "run": {
                "id": "run-1", "scheduleId": old, "threadId": "t",
                "startedAt": "2026-01-01T00:00:00.000Z", "status": "succeeded"
            }}),
        )
        .expect("old run");

    svc.start_background_loops().expect("start");

    assert!(svc.db.schedule(&old).expect("read").is_none());
    assert_eq!(
        svc.db.schedule(uuid).expect("read").expect("row")["id"],
        uuid
    );
    let run = svc
        .db
        .execute_op("read_schedule_run", &json!({ "id": "run-1" }))
        .expect("run");
    assert_eq!(run["scheduleId"], uuid);
    svc.shutdown();
}
