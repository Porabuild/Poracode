#![allow(clippy::expect_used, clippy::unwrap_used)]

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
    assert!(call(json!({"action":"merge_winner","experimentId":"e"})).is_err());
}
