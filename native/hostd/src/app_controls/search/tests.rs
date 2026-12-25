#![allow(clippy::unwrap_used)]

use super::*;
use crate::app_controls::McpThreadIdentity;

fn seeded() -> (tempfile::TempDir, AppControlsMcpServer) {
    let (dir, mcp) = crate::app_controls::tests::test_mcp();
    rusqlite::Connection::open(dir.path().join("state.sqlite"))
        .unwrap()
        .execute_batch(
            r#"INSERT INTO projects(id,name,location_kind,location_path,created_at)
                 VALUES ('p','Needle project','posix','/work/p','2026-01-01'),
                        ('q','Other','posix','/work/needle','2026-01-01');
               INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,archived,created_at,updated_at)
                 VALUES ('t','p','Needle thread','sample','{}','idle','none',0,'2026-01-01','2026-01-01'),
                        ('old','q','Old','sample','{}','idle','none',1,'2026-01-01','2026-01-01');
               INSERT INTO thread_runtime_items(thread_id,item_id,type,state,position,payload)
                 VALUES ('t','asked','user_message','completed',0,'{"content":[{"kind":"text","text":"find the needle"}]}'),
                        ('t','thought','reasoning','completed',1,'{"content":[{"kind":"text","text":"needle secret reasoning"}]}'),
                        ('t','ran','tool_call','completed',2,'{"output":"needle secret output"}'),
                        ('t','answered','assistant_message','completed',3,'{"content":[{"kind":"text","text":"the needle is here"}]}'),
                        ('old','kept','user_message','completed',0,'{"content":[{"kind":"text","text":"archived needle"}]}');"#,
        )
        .unwrap();
    (dir, mcp)
}

fn search(mcp: &AppControlsMcpServer, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool("search", &args, &McpThreadIdentity::default())
}

fn items(reply: &Value) -> Vec<&str> {
    let mut found: Vec<&str> = reply["messages"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["itemId"].as_str().unwrap())
        .collect();
    found.sort_unstable();
    found
}

#[test]
fn returns_excerpts_of_messages_and_never_tool_or_reasoning_content() {
    let (_dir, mcp) = seeded();
    let found = search(&mcp, json!({ "query": "needle" })).unwrap();
    assert_eq!(items(&found), ["answered", "asked", "kept"]);
    assert!(!found.to_string().contains("secret"), "{found}");
    assert_eq!(found["threads"].as_array().unwrap().len(), 1);
    assert_eq!(found["projects"].as_array().unwrap().len(), 2);
    assert!(found.get("files").is_none());
}

#[test]
fn filters_by_scope_project_and_archive_state() {
    let (_dir, mcp) = seeded();
    let only = json!({ "query": "needle", "scope": "messages", "projectId": "p" });
    let found = search(&mcp, only).unwrap();
    assert_eq!(items(&found), ["answered", "asked"]);
    assert!(found.get("threads").is_none() && found.get("projects").is_none());
    let found = search(
        &mcp,
        json!({ "query": "needle", "scope": "messages", "includeArchived": false }),
    )
    .unwrap();
    assert_eq!(items(&found), ["answered", "asked"]);
    for args in [
        json!({ "query": "  " }),
        json!({ "query": "needle", "scope": "files" }),
        json!({ "query": "needle", "scope": "threads", "cursor": "cs1.x" }),
        json!({ "query": "needle", "cursor": "cs1.x" }),
        json!({ "query": "needle", "scope": "everything" }),
        json!({ "query": "needle", "extra": true }),
    ] {
        assert!(search(&mcp, args.clone()).is_err(), "{args}");
    }
}
