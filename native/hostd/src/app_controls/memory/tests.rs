#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::*;
use crate::app_controls::desktop::DesktopLink;

/// Threads `t` (project `p`) and `u` (project `q`), with memory enabled.
fn seeded() -> (tempfile::TempDir, AppControlsMcpServer) {
    let (dir, mcp) = crate::app_controls::tests::test_mcp();
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    for (order, (id, thread)) in [("p", "t"), ("q", "u")].iter().enumerate() {
        let path = dir.path().join(id);
        std::fs::create_dir(&path).unwrap();
        let project = json!({
            "id": id, "name": id, "createdAt": "2026-01-01T00:00:00.000Z",
            "location": { "kind": kind, "path": path },
        });
        mcp.db
            .execute_op(
                "upsert_project",
                &json!({ "project": project, "sortOrder": order }),
            )
            .unwrap();
        let thread = json!({
            "id": thread, "projectId": id, "title": "T", "agentKind": "sample", "config": {},
            "status": "inactive", "attention": "none",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
        });
        mcp.db
            .execute_op(
                "upsert_thread",
                &json!({ "thread": thread, "sortOrder": order }),
            )
            .unwrap();
    }
    enable(&mcp, true);
    (dir, mcp)
}

fn enable(mcp: &AppControlsMcpServer, enabled: bool) {
    mcp.settings
        .update_settings(&json!({ "memory": { "enabled": enabled } }), None)
        .unwrap();
}

fn verified(thread: &str) -> McpThreadIdentity {
    McpThreadIdentity {
        thread_id: Some(thread.to_owned()),
        verified: true,
        ..McpThreadIdentity::default()
    }
}

fn manage(mcp: &AppControlsMcpServer, thread: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool("manage_memory", &args, &verified(thread))
}

fn search(
    mcp: &AppControlsMcpServer,
    identity: &McpThreadIdentity,
    query: &str,
) -> Result<Value, String> {
    mcp.dispatch_tool("search_memory", &json!({ "query": query }), identity)
}

fn note(scope: &str, summary: &str) -> Value {
    json!({
        "scope": scope, "category": if scope == "project" { "project" } else { "user" },
        "summary": summary, "body": summary, "polarity": "fact", "pinned": false,
    })
}

fn save(mcp: &AppControlsMcpServer, thread: &str, entry: Value) -> String {
    let saved = manage(mcp, thread, json!({ "action": "save", "entry": entry })).unwrap();
    saved["result"]["id"].as_str().unwrap().to_owned()
}

fn summaries(reply: &Value) -> Vec<&str> {
    let mut found: Vec<&str> = reply["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["summary"].as_str().unwrap())
        .collect();
    found.sort_unstable();
    found
}

#[test]
fn project_notes_stay_inside_their_project() {
    let (_dir, mcp) = seeded();
    let secret = save(&mcp, "t", note("project", "alpha secret rule"));
    save(&mcp, "t", note("global", "shared rule"));
    save(&mcp, "u", note("project", "beta rule"));

    let listed = manage(&mcp, "u", json!({ "action": "list" })).unwrap();
    assert_eq!(summaries(&listed), ["beta rule", "shared rule"]);
    let found = search(&mcp, &verified("u"), "rule").unwrap();
    assert_eq!(summaries(&found), ["beta rule", "shared rule"]);
    let anonymous = search(&mcp, &McpThreadIdentity::default(), "rule").unwrap();
    assert_eq!(summaries(&anonymous), ["shared rule"]);

    for args in [
        json!({ "action": "list", "projectId": "p" }),
        json!({ "action": "delete", "id": secret, "projectId": "p" }),
        json!({ "action": "delete", "id": secret }),
        json!({ "action": "save", "entry": { "scope": "project", "projectId": "p",
            "category": "project", "summary": "x", "body": "x", "polarity": "fact",
            "pinned": false } }),
    ] {
        assert!(manage(&mcp, "u", args.clone()).is_err(), "{args}");
    }
    let mut moved = note("project", "stolen");
    moved["id"] = json!(secret);
    assert!(manage(&mcp, "u", json!({ "action": "save", "entry": moved })).is_err());
    assert!(
        mcp.dispatch_tool(
            "search_memory",
            &json!({ "query": "rule", "projectId": "p" }),
            &verified("u"),
        )
        .is_err()
    );
    let own = manage(&mcp, "t", json!({ "action": "list" })).unwrap();
    assert_eq!(summaries(&own), ["alpha secret rule", "shared rule"]);
}

#[test]
fn a_thread_named_in_the_url_is_not_trusted() {
    let (_dir, mcp) = seeded();
    save(&mcp, "t", note("project", "alpha rule"));
    let claimed = McpThreadIdentity::from_query("thread=t");
    assert!(search(&mcp, &claimed, "rule").is_err());
    for action in ["list", "status"] {
        let args = json!({ "action": action });
        assert!(mcp.dispatch_tool("manage_memory", &args, &claimed).is_err());
    }

    let server = std::sync::Arc::new(mcp);
    let grant = server.session_access("t", None, &[]).unwrap();
    let headers = match grant.server() {
        poracode_supervisor::acp_client::McpServer::Http { headers, .. } => {
            vec![
                ("authorization".to_owned(), headers[0].value.clone()),
                ("host".to_owned(), "127.0.0.1".to_owned()),
            ]
        }
        _ => panic!("HTTP grant required"),
    };
    let call = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
        "name":"poracode_run",
        "arguments":{"operation":"search_memory","params":{"query":"rule"}}}})
    .to_string();
    let response =
        server.handle_http_request_with_scope("POST", "/mcp", "", &headers, call.as_bytes(), true);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert!(body["result"].get("isError").is_none(), "{body}");
    assert!(body.to_string().contains("alpha rule"), "{body}");
    drop(grant);
    server.stop();
}

#[test]
fn sync_runs_on_the_desktop_and_only_when_it_is_on() {
    let (_dir, mut mcp) = seeded();
    let sync = |mcp: &AppControlsMcpServer| manage(mcp, "t", json!({ "action": "sync" }));
    assert!(sync(&mcp).unwrap_err().contains("desktop"));

    mcp.desktop = Some(DesktopLink::answering(|operation, payload| {
        assert_eq!(
            (operation, payload),
            ("memory-sync", json!({ "version": 1 }))
        );
        Ok(json!({ "syncedHosts": 2, "changed": true }))
    }));
    let synced = sync(&mcp).unwrap();
    assert_eq!(
        synced["result"],
        json!({ "syncedHosts": 2, "changed": true })
    );

    mcp.desktop = Some(DesktopLink::answering(|_, _| {
        Ok(json!({ "type": "not-started", "message": "No paired host is online." }))
    }));
    assert_eq!(sync(&mcp).unwrap_err(), "No paired host is online.");

    mcp.desktop = Some(DesktopLink::answering(|_, _| Ok(Value::Null)));
    assert!(sync(&mcp).is_err(), "an empty answer confirms nothing");
}

#[test]
fn incognito_threads_get_no_memory_and_cannot_manage_it() {
    let (_dir, mcp) = seeded();
    let id = save(&mcp, "t", note("global", "shared rule"));
    let mode = |mode: &str| json!({ "action": "thread-mode", "mode": mode });
    assert!(
        manage(
            &mcp,
            "t",
            json!({ "action": "thread-mode", "threadId": "u", "mode": "learn" })
        )
        .is_err()
    );
    manage(&mcp, "t", mode("incognito")).unwrap();

    assert_eq!(
        search(&mcp, &verified("t"), "rule").unwrap()["entries"],
        json!([])
    );
    for args in [
        json!({ "action": "list" }),
        json!({ "action": "delete", "id": id }),
        mode("learn"),
    ] {
        let error = manage(&mcp, "t", args).unwrap_err();
        assert!(error.contains("incognito"), "{error}");
    }
    let other = manage(&mcp, "u", json!({ "action": "list" })).unwrap();
    assert_eq!(other["count"], 1);
}

#[test]
fn saved_notes_are_redacted_paged_and_hidden_bodies_by_default() {
    let (_dir, mcp) = seeded();
    let mut entry = note("global", "token=abc123 rule one");
    entry["body"] = json!("token=abc123 rule one");
    save(&mcp, "t", entry);
    save(&mcp, "t", note("global", "rule two"));
    let first = manage(&mcp, "t", json!({ "action": "list", "limit": 1 })).unwrap();
    assert_eq!(first["count"], 2);
    assert_eq!(first["nextOffset"], 1);
    assert!(first["entries"][0].get("body").is_none());
    let all = manage(&mcp, "t", json!({ "action": "list", "includeBody": true })).unwrap();
    assert!(!all.to_string().contains("abc123"), "{all}");
    assert!(all.to_string().contains("[REDACTED]"), "{all}");
}

#[test]
fn disabled_memory_returns_nothing_and_refuses_dream() {
    let (_dir, mcp) = seeded();
    save(&mcp, "t", note("global", "shared rule"));
    enable(&mcp, false);
    assert_eq!(
        search(&mcp, &verified("t"), "rule").unwrap()["entries"],
        json!([])
    );
    assert!(manage(&mcp, "t", json!({ "action": "dream" })).is_err());
    let status = manage(&mcp, "t", json!({ "action": "status" })).unwrap();
    assert_eq!(status["result"]["enabled"], false);
    assert_eq!(status["result"]["entryCount"], 1);
}

#[test]
fn only_the_latest_dream_can_be_undone_once() {
    let (_dir, mcp) = seeded();
    let dream = manage(&mcp, "t", json!({ "action": "dream" })).unwrap();
    let run = dream["result"]["runId"].as_str().unwrap().to_owned();
    assert!(manage(&mcp, "t", json!({ "action": "undo", "runId": "other" })).is_err());
    let undone = manage(&mcp, "t", json!({ "action": "undo", "runId": run })).unwrap();
    assert_eq!(undone["result"]["ok"], true);
    assert!(manage(&mcp, "t", json!({ "action": "undo", "runId": run })).is_err());
}

#[test]
fn suggestion_approval_writes_the_skill_into_the_callers_project() {
    let (dir, mcp) = seeded();
    let suggestion = |id: &str, project: &str| {
        let row = json!({
            "id": id, "projectId": project, "name": "bun-project", "description": "d",
            "body": "---\nname: bun-project\ndescription: Use bun\n---\nUse bun.",
            "scope": "project", "availability": "poracode", "why": "w", "status": "suggested",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
        });
        mcp.db
            .execute_op("upsert_memory_suggestion", &json!({ "suggestion": row }))
            .unwrap();
    };
    suggestion("local", "p");
    suggestion("foreign", "q");
    suggestion("unwanted", "p");
    let decide = |id: &str, decision: &str| {
        manage(
            &mcp,
            "t",
            json!({ "action": "suggestion", "id": id, "decision": decision, "name": "bun-workflow" }),
        )
    };

    let listed = manage(&mcp, "t", json!({ "action": "suggestions" })).unwrap();
    assert_eq!(listed["count"], 2);
    assert!(listed["entries"][0].get("body").is_none());
    assert!(decide("foreign", "approve").is_err());
    assert_eq!(decide("unwanted", "dismiss").unwrap()["result"]["ok"], true);
    assert_eq!(decide("local", "approve").unwrap()["result"]["ok"], true);
    let skill = dir
        .path()
        .join("p")
        .join(".poracode")
        .join("skills")
        .join("bun-workflow")
        .join("SKILL.md");
    let written = std::fs::read_to_string(skill).unwrap();
    assert!(
        written.starts_with("---\nname: bun-workflow\n"),
        "{written}"
    );
    let left = manage(&mcp, "t", json!({ "action": "suggestions" })).unwrap();
    assert_eq!(left["count"], 0);
}

#[test]
fn search_memory_matches_multi_word_non_contiguous_queries() {
    let (_dir, mcp) = seeded();
    save(
        &mcp,
        "t",
        note(
            "project",
            "Poracode's fast check:changed gate runs locally.",
        ),
    );
    save(&mcp, "t", note("project", "Unrelated note about icons."));
    let found = search(&mcp, &verified("t"), "check gate").unwrap();
    let entries = found["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert!(
        entries[0]["summary"]
            .as_str()
            .unwrap()
            .contains("check:changed")
    );

    // Non-ASCII multi-word query works and English stop-word substrings do not pollute results.
    save(
        &mcp,
        "t",
        note("project", "Сборка проекта всегда запускает быстрые тесты."),
    );
    save(
        &mcp,
        "t",
        note("project", "Keep button config clean into layout."),
    );
    let cyrillic = search(&mcp, &verified("t"), "тесты сборка").unwrap();
    assert_eq!(cyrillic["entries"].as_array().unwrap().len(), 1);

    let deploy = search(&mcp, &verified("t"), "how to deploy").unwrap();
    assert_eq!(
        deploy["entries"].as_array().unwrap().len(),
        0,
        "stop-word substrings ('to' in 'into', 'on' in 'button') must not match: {deploy}"
    );
}
