#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::{Arc, Mutex};

use super::super::tests::{caller, fake_mcp, seed_thread};
use super::*;

fn seed_experiment(mcp: &AppControlsMcpServer) {
    seed_thread(mcp, "me", json!({}));
    let candidates = ["a", "b"].map(|id| {
        json!({"threadId":id,"worktreeBranch":id,"worktreeOwnerToken":id,"agentKind":"sample"})
    });
    let threads = ["a", "b"].map(|id| {
        json!({"threadId":id,"projectId":"p","worktreeBranch":id,"title":id,
            "agentKind":"sample","config":{}})
    });
    let snapshot = mcp.read_op("experiment_snapshot", json!({})).unwrap();
    let mut intent = json!({
        "phase": "preflight",
        "baseline": snapshot["revision"],
        "now": "2026-01-01T00:00:00.000Z",
        "command": {"kind":"create","experimentId":"e","threads":threads,
            "record":{"id":"e","projectId":"p","title":"test","prompt":"secret plan",
                "candidates":candidates}},
    });
    let plan = mcp.read_op("experiment_intent", intent.clone()).unwrap();
    intent["phase"] = json!("apply");
    intent["proof"] = plan["proof"].clone();
    let applied = mcp.read_op("experiment_intent", intent).unwrap();
    assert_eq!(applied["status"], "applied", "{applied}");
}

#[test]
fn an_experiment_is_read_renamed_and_crowned_at_its_revision() {
    let (_dir, mcp, _) = fake_mcp(|_, _| Ok(Value::Null));
    seed_experiment(&mcp);
    let call = |args| mcp.dispatch_tool("manage_experiment", &args, &caller("me"));
    let listed = call(json!({"action": "list"})).unwrap();
    assert_eq!(listed["experiments"][0]["candidateCount"], 2);
    let read = || call(json!({"action": "get", "experimentId": "e"})).unwrap();
    assert!(read()["experiment"].get("prompt").is_none());
    assert!(!read().to_string().contains("worktreeOwnerToken"));

    let first = read()["revision"].clone();
    let rename = json!({"action":"rename","experimentId":"e","revision":first,"title":" New "});
    call(rename.clone()).unwrap();
    assert_eq!(read()["experiment"]["title"], "New");
    let mut other = rename;
    other["title"] = json!("Later");
    let stale = call(other).unwrap_err();
    assert!(stale.contains("new revision"), "{stale}");

    let revision = read()["revision"].clone();
    let crown = |thread: &str| {
        call(
            json!({"action":"select_winner","experimentId":"e","revision":revision,
            "threadId":thread}),
        )
    };
    assert!(crown("me").is_err());
    crown("b").unwrap();
    assert_eq!(read()["experiment"]["crown"]["threadId"], "b");
    // Workflows belong to a desktop client, and this host has none.
    let merge = call(json!({"action":"merge_winner","experimentId":"e",
        "revision": read()["revision"], "operationKey":"operation-1"}));
    assert_eq!(
        merge.unwrap_err(),
        "Experiment workflows require the owning desktop client."
    );
}

#[test]
fn a_workflow_is_admitted_and_relayed_to_the_desktop_once() {
    let (_dir, mut mcp, _) = fake_mcp(|_, _| Ok(Value::Null));
    seed_experiment(&mcp);
    let sent = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let seen = Arc::clone(&sent);
    mcp.desktop = Some(crate::app_controls::desktop::DesktopLink::answering(
        move |operation, payload| {
            seen.lock()
                .unwrap()
                .push((operation.to_owned(), payload.clone()));
            match payload["input"]["action"].as_str().unwrap() {
                "judge" => Ok(json!({"type":"not-started","message":"busy"})),
                "create_pr" => Err("the window closed".to_owned()),
                _ => Ok(json!({"ok":true,"experimentId":payload["experimentId"]})),
            }
        },
    ));
    let call =
        |args: Value, from: &str| mcp.dispatch_tool("manage_experiment", &args, &caller(from));
    let revision =
        call(json!({"action":"get","experimentId":"e"}), "me").unwrap()["revision"].clone();
    let target = |action: &str, key: &str| json!({"action":action,"experimentId":"e","revision":revision,"operationKey":key});

    let mut stale = target("discard", "operation-stale");
    stale["revision"] = json!("old");
    assert!(call(stale, "me").unwrap_err().contains("revision changed"));
    assert_eq!(
        call(target("discard", "operation-inside"), "a").unwrap_err(),
        "Run this workflow from a thread outside the experiment."
    );
    assert!(sent.lock().unwrap().is_empty());

    let merged = call(target("merge_winner", "operation-merge"), "me").unwrap();
    assert_eq!(merged, json!({"ok":true,"experimentId":"e"}));
    assert_eq!(
        call(target("merge_winner", "operation-merge"), "me").unwrap(),
        merged
    );
    assert_eq!(sent.lock().unwrap().len(), 1);
    assert_eq!(sent.lock().unwrap()[0].0, "experiment-workflow");

    // A workflow the desktop did not start may be sent again.
    for _ in 0..2 {
        assert_eq!(
            call(target("judge", "operation-judge"), "me").unwrap_err(),
            "busy"
        );
    }
    // One that may have run may not.
    let mut publish = target("create_pr", "operation-publish");
    publish["threadId"] = json!("a");
    let lost = call(publish.clone(), "me").unwrap_err();
    assert!(
        lost.starts_with("the window closed Inspect experiment e"),
        "{lost}"
    );
    assert!(call(publish, "me").unwrap_err().contains("uncertain"));
    assert_eq!(sent.lock().unwrap().len(), 4);

    let launched = call(
        json!({"action":"launch","projectId":"p","prompt":"compare","baseBranch":"main",
            "candidates":[
                {"agentKind":"sample","config":{"model":"m"},"presentationMode":"gui"},
                {"agentKind":"other","config":{"model":"n"},"presentationMode":"gui"}],
            "operationKey":"operation-launch"}),
        "me",
    )
    .unwrap();
    let id = launched["experimentId"].as_str().unwrap();
    assert_eq!(id.len(), 32, "{launched}");
    assert_eq!(sent.lock().unwrap()[4].1["experimentId"], id);
}
