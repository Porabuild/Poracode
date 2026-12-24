#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::{Arc, Mutex};

use super::*;
use crate::app_controls::desktop::DesktopLink;
use crate::app_controls::tests::{
    SupervisorRequests, caller, seed_project, seed_thread, test_mcp, test_mcp_with_fake_supervisor,
};
use crate::auth::AuthStore;

type Asked = Arc<Mutex<Vec<Value>>>;

/// A desktop that answers each request with `reply`, recording what it got.
fn link_desktop(
    mcp: &mut AppControlsMcpServer,
    reply: impl Fn(&Value) -> Result<Value, String> + Send + Sync + 'static,
) -> Asked {
    let asked = Asked::default();
    let record = Arc::clone(&asked);
    mcp.desktop = Some(DesktopLink::answering(move |operation, payload| {
        assert_eq!(operation, "thread-transfer");
        record.lock().unwrap().push(payload.clone());
        reply(&payload)
    }));
    asked
}

/// The move the desktop would report for `request`.
fn moved(request: &Value) -> Value {
    let mut result = json!({
        "action": "move",
        "threadId": request["ids"]["targetThreadId"],
        "destinationProjectId": request["input"]["destinationProjectId"],
        "targetLabel": "Laptop",
        "sourceArchived": false,
    });
    if request["reconcile"] == true {
        result["recovered"] = json!(true);
    }
    result
}

/// A desktop host with the settled chat thread `source`.
fn host() -> (tempfile::TempDir, AppControlsMcpServer, SupervisorRequests) {
    let (dir, mcp, requests) = test_mcp_with_fake_supervisor(|method, _| {
        Ok(match method {
            "getThreadSnapshots" => json!([]),
            "closeThreadConfirmed" => json!({ "confirmed": true }),
            _ => Value::Null,
        })
    });
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let mcp = mcp.with_host_root(dir.path().to_path_buf(), auth);
    seed_project(&mcp, "p", json!({ "kind": "posix", "path": "/p" }));
    seed_thread(&mcp, "source", json!({}));
    (dir, mcp, requests)
}

fn move_args() -> Value {
    json!({
        "action": "move", "threadId": "source", "destinationProjectId": "far",
        "operationKey": "key-0001",
    })
}

fn transfer(mcp: &AppControlsMcpServer, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool("thread_transfer", &args, &caller("other"))
}

fn archived(mcp: &AppControlsMcpServer) -> bool {
    mcp.require_thread("source").unwrap()["archived"] == true
}

#[test]
fn without_a_desktop_nothing_is_moved_or_listed() {
    let (_dir, mcp) = test_mcp();
    for args in [
        json!({ "action": "destinations", "threadId": "source" }),
        move_args(),
    ] {
        assert_eq!(transfer(&mcp, args).unwrap_err(), NO_DESKTOP);
    }
}

#[test]
fn the_desktop_lists_destinations_for_a_saved_thread() {
    let (_dir, mut mcp, _requests) = host();
    let asked = link_desktop(&mut mcp, |_| {
        Ok(json!({ "action": "destinations", "destinations": [] }))
    });
    let args = json!({ "action": "destinations", "threadId": "source" });

    let listed = transfer(&mcp, args.clone()).unwrap();

    assert_eq!(listed["destinations"], json!([]));
    assert_eq!(
        asked.lock().unwrap()[0],
        json!({ "version": 1, "input": args })
    );
    let gone = json!({ "action": "destinations", "threadId": "gone" });
    assert_eq!(
        transfer(&mcp, gone).unwrap_err(),
        "The source thread does not exist."
    );
    let preview = json!({ "action": "preview", "threadId": "source", "destinationProjectId": "f" });
    assert_eq!(transfer(&mcp, preview).unwrap_err(), OTHER_ANSWER);
}

#[test]
fn a_confirmed_move_archives_the_source_once_and_replays() {
    let (_dir, mut mcp, requests) = host();
    let asked = link_desktop(&mut mcp, |request| Ok(moved(request)));

    let result = transfer(&mcp, move_args()).unwrap();

    assert_eq!(result["sourceArchived"], true);
    assert!(archived(&mcp));
    let request = asked.lock().unwrap()[0].clone();
    assert_eq!(request["input"]["stopFirst"], false);
    assert!(request.get("reconcile").is_none());
    let target = request["ids"]["targetThreadId"].as_str().unwrap();
    assert!(
        target.starts_with("moved-") && target.len() == 38,
        "{target}"
    );
    assert_eq!(result["threadId"], target);
    let methods: Vec<String> = requests.try_iter().map(|(method, _)| method).collect();
    assert!(
        methods.contains(&"closeThreadConfirmed".to_owned()),
        "{methods:?}"
    );

    // A lost reply is answered from the receipt, not by moving again.
    assert_eq!(transfer(&mcp, move_args()).unwrap(), result);
    assert_eq!(asked.lock().unwrap().len(), 1);
    let mut changed = move_args();
    changed["destinationProjectId"] = json!("elsewhere");
    let error = transfer(&mcp, changed).unwrap_err();
    assert!(error.contains("different request"), "{error}");
}

#[test]
fn a_move_the_desktop_did_not_start_can_be_tried_again() {
    let (_dir, mut mcp, _requests) = host();
    let refuse = Arc::new(Mutex::new(true));
    let still_refusing = Arc::clone(&refuse);
    let asked = link_desktop(&mut mcp, move |request| {
        Ok(if *still_refusing.lock().unwrap() {
            json!({ "type": "not-started", "message": "The destination is offline." })
        } else {
            moved(request)
        })
    });

    assert_eq!(
        transfer(&mcp, move_args()).unwrap_err(),
        "The destination is offline."
    );
    assert!(!archived(&mcp));
    *refuse.lock().unwrap() = false;
    assert_eq!(transfer(&mcp, move_args()).unwrap()["sourceArchived"], true);
    assert!(asked.lock().unwrap()[1].get("reconcile").is_none());
}

#[test]
fn an_unconfirmed_move_is_only_looked_up_afterwards() {
    let (_dir, mut mcp, _requests) = host();
    let asked = link_desktop(&mut mcp, |request| {
        if request["reconcile"] == true {
            Ok(moved(request))
        } else {
            Err("The desktop disconnected.".to_owned())
        }
    });

    let error = transfer(&mcp, move_args()).unwrap_err();
    assert!(
        error.starts_with("The desktop disconnected. Check for thread moved-"),
        "{error}"
    );
    assert!(!archived(&mcp));

    let result = transfer(&mcp, move_args()).unwrap();
    assert_eq!(result["recovered"], true);
    // Looking does not prove the source is unchanged, so it is left alone.
    assert_eq!(result["sourceArchived"], false);
    assert!(!archived(&mcp));
    let asked = asked.lock().unwrap();
    assert_eq!(asked[1]["reconcile"], true);
    assert_eq!(asked[1]["ids"], asked[0]["ids"]);
}

#[test]
fn an_answer_about_another_move_is_not_trusted() {
    let (_dir, mut mcp, _requests) = host();
    link_desktop(&mut mcp, |request| {
        let mut result = moved(request);
        result["threadId"] = json!("someone-else");
        Ok(result)
    });

    let error = transfer(&mcp, move_args()).unwrap_err();

    assert!(error.starts_with(OTHER_ANSWER), "{error}");
    assert!(!archived(&mcp));
}

#[test]
fn only_a_saved_thread_that_is_not_the_caller_can_move() {
    let (_dir, mut mcp, _requests) = host();
    let asked = link_desktop(&mut mcp, |request| Ok(moved(request)));
    seed_thread(&mcp, "old", json!({ "archived": true }));
    for (id, key) in [("old", "key-0002"), ("gone", "key-0003")] {
        let mut args = move_args();
        args["threadId"] = json!(id);
        args["operationKey"] = json!(key);
        assert_eq!(
            transfer(&mcp, args).unwrap_err(),
            "Choose a saved, non-archived source thread."
        );
    }
    let error = mcp
        .dispatch_tool("thread_transfer", &move_args(), &caller("source"))
        .unwrap_err();
    assert_eq!(error, "A thread cannot transfer itself.");
    assert!(asked.lock().unwrap().is_empty());
}

#[test]
fn a_source_that_changed_during_the_move_is_not_archived() {
    let (_dir, mut mcp, _requests) = host();
    let db = Arc::clone(&mcp.db);
    link_desktop(&mut mcp, move |request| {
        db.execute_op(
            "touch_thread_updated_at",
            &json!({ "threadId": "source", "updatedAt": "2026-02-01T00:00:00.000Z" }),
        )
        .unwrap();
        Ok(moved(request))
    });

    let result = transfer(&mcp, move_args()).unwrap();

    assert_eq!(result["sourceArchived"], false);
    assert!(!archived(&mcp));
}
