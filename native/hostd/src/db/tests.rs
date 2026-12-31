use super::*;
use serde_json::json;

#[test]
fn profile_stats_share_incremental_rollups() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("state.sqlite");
    let db = EmbeddedDb::open(&path).expect("open database");
    let visits = Arc::new(AtomicUsize::new(0));
    {
        let conn = db.lock();
        let counter = Arc::clone(&visits);
        conn.create_scalar_function(
            "count_usage_visit",
            1,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8,
            move |ctx| {
                counter.fetch_add(1, Ordering::Relaxed);
                ctx.get::<i64>(0)
            },
        )
        .expect("register counter");
        conn.execute_batch(
            "INSERT INTO usage_events(ts,kind,provider,value) VALUES (0,'turn','test',1),(0,'tokens','test',7);
                 CREATE TEMP VIEW usage_events AS
                 SELECT id,count_usage_visit(ts) AS ts,kind,provider,model,mode,fast,effort,name,value,cost_details
                 FROM main.usage_events;",
        )
        .expect("seed usage");
    }
    let params = json!({"offset":0,"todayIndex":0,"nowMs":1});
    for (stats, rollup) in [
        ("read_profile_core_stats", "read_profile_core_rollup"),
        ("read_profile_token_stats", "read_profile_token_rollup"),
    ] {
        db.execute_op(stats, &params).expect("cold stats");
        let count = visits.load(Ordering::Relaxed);
        db.execute_op(rollup, &params).expect("shared rollup");
        db.execute_op(stats, &params).expect("warm stats");
        assert_eq!(visits.load(Ordering::Relaxed), count);
    }
    db.lock()
        .execute(
            "INSERT INTO main.usage_events(ts,kind,provider,value) VALUES (0,'tokens','test',11)",
            [],
        )
        .expect("append");
    let before = visits.load(Ordering::Relaxed);
    let tokens = db
        .execute_op("read_profile_token_stats", &params)
        .expect("appended stats");
    assert_eq!(tokens["lifetimeTokens"], 18);
    assert!(visits.load(Ordering::Relaxed) > before);

    let external = Connection::open(&path).expect("external connection");
    external
        .execute("DELETE FROM usage_events WHERE kind='tokens'", [])
        .expect("prune");
    let tokens = db
        .execute_op("read_profile_token_stats", &params)
        .expect("pruned stats");
    assert_eq!(tokens["lifetimeTokens"], 0);
    for op in ["read_profile_core_stats", "read_profile_token_stats"] {
        let actual = db.execute_op(op, &params).expect("cached stats");
        let expected = poracode_hostdb_writer::writer::execute_op(&db.lock(), op, &params)
            .expect("fresh stats");
        assert_eq!(actual, expected);
    }
}

#[test]
fn thread_prompt_index_matches_writer_and_preserves_host_shape_and_limits() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
    {
        let conn = db.lock();
        conn.execute_batch(
            r#"INSERT INTO projects(id,name,location_kind,location_path,created_at)
                 VALUES ('p','test','posix','/tmp','2026-01-01');
                 INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                 VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
                 WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < 2000)
                 INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams,parent_item_id)
                 SELECT 't','p' || i,i,'user_message','completed',
                        '{"content":[{"kind":"text","text":"hello"}]}','{}',NULL FROM n;
                 INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams,parent_item_id)
                 VALUES ('t','automatic',2001,'user_message','completed','{"automatic":true}','{}',NULL),
                        ('t','child',2002,'user_message','completed','{}','{}','p1'),
                        ('t','attachment',2003,'user_message','completed',
                         '{"content":[{"kind":"image","source":"attachment","name":"shot.png"}]}','{}',NULL);"#,
        )
        .expect("seed prompts");
    }
    assert!(
        db.thread_prompt_index("missing")
            .expect("missing thread")
            .is_none()
    );
    let index = db
        .thread_prompt_index("t")
        .expect("read index")
        .expect("thread");
    let mut writer = db
        .execute_op("read_prompt_index", &json!({"threadId": "t"}))
        .expect("writer index");
    writer["threadId"] = json!("t");
    assert_eq!(index, writer);
    assert_eq!(index["truncated"], true);
    let prompts = index["prompts"].as_array().expect("prompts");
    assert_eq!(prompts.len(), 2000);
    assert_eq!(prompts[0]["itemId"], "p2");
    assert_eq!(prompts[1999]["text"], "shot.png");
    db.clean_shutdown();
}

#[test]
fn history_reads_preserve_items_and_turn_aliases() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
    {
        let conn = db.lock();
        conn.execute_batch(
            r#"INSERT INTO projects(id,name,location_kind,location_path,created_at)
                   VALUES ('p','test','posix','/tmp','2026-01-01');
                   INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                   VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
                   INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
                   VALUES ('t','i1',1,'user_message','completed','{"text":"hello"}','{}'),
                          ('t','i2',2,'assistant_message','completed','{"text":"world"}','{}');
                   INSERT INTO thread_completed_turns(thread_id,idx,started_at,ended_at,anchor_item_id)
                   VALUES ('t',1,'a','b','i1'),('t',2,'c','d','i2');"#,
        )
        .expect("seed history");
    }
    assert!(db.thread_items("missing").expect("items lookup").is_none());
    assert!(db.thread_turns("missing").expect("turns lookup").is_none());
    assert!(
        db.thread_history_items_page("missing", 1, None, None)
            .expect("item page lookup")
            .is_none()
    );
    assert!(
        db.thread_history_turns_page("missing", 1, None)
            .expect("turn page lookup")
            .is_none()
    );
    assert!(
        db.thread_prompt_index("missing")
            .expect("prompt index lookup")
            .is_none()
    );
    assert!(matches!(
        db.thread_history_item("missing", "i1")
            .expect("single item lookup"),
        SingleHistoryItem::ThreadMissing
    ));
    let items = db.thread_items("t").expect("items").expect("thread");
    let turns = db.thread_turns("t").expect("turns").expect("thread");
    let history = db.thread_history("t").expect("history").expect("thread");
    let page = db
        .thread_history_items_page("t", 1, None, None)
        .expect("page")
        .expect("thread");
    let turn_page = db
        .thread_history_turns_page("t", 1, None)
        .expect("turn page")
        .expect("thread");
    assert_eq!(items["threadId"], "t");
    assert_eq!(items["items"].as_array().expect("items").len(), 2);
    assert_eq!(history["items"], items["items"]);
    assert_eq!(turns["turns"], turns["completedTurns"]);
    assert_eq!(history["turns"], turns["turns"]);
    assert_eq!(history["completedTurns"], turns["turns"]);
    assert_eq!(page["items"][0]["id"], "i2");
    assert_eq!(page["hasMore"], true);
    assert_eq!(page["nextCursor"], 2);
    assert_eq!(turn_page["turns"], turn_page["completedTurns"]);
    assert_eq!(turn_page["turns"][0]["turnId"], 2);
    assert_eq!(turn_page["hasMore"], true);
    assert_eq!(turn_page["nextCursor"], 2);
    db.clean_shutdown();
}

#[test]
fn missing_required_trigger_refuses_runtime_epoch_without_advancing_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
    db.lock()
        .execute_batch(
            "UPDATE runtime_persistence_epoch SET epoch=41, armed=0, armed_at=1 WHERE id=1;
                 DROP TRIGGER runtime_payload_origin_insert_reset;",
        )
        .expect("remove required trigger");
    assert!(db.arm_runtime_persistence_epoch().is_err());
    let state: (i64, i64, i64) = db
        .lock()
        .query_row(
            "SELECT epoch, armed, armed_at FROM runtime_persistence_epoch WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("epoch state");
    assert_eq!(state, (41, 0, 1));
    db.clean_shutdown();
}

#[test]
fn workspace_locations_only_load_registered_paths_in_catalog_order() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open database");
    db.lock().execute_batch(
        r"INSERT INTO projects(id,name,location_kind,location_distro,location_linux_path,location_unc_path,created_at)
         VALUES ('p','P','wsl','Ubuntu','/repo','\\wsl.localhost\Ubuntu\repo','now');
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000)
         INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,sort_order,worktree_path,created_at,updated_at)
         SELECT 't'||i,'p','Title','codex','{}','inactive','none',i,
                CASE i WHEN 2 THEN '/first' WHEN 3 THEN '' WHEN 10 THEN '/second' END,'now','now' FROM n;"
    ).expect("seed catalog");
    let (projects, worktrees) = db.workspace_location_rows().expect("locations");
    assert_eq!(
        projects[0]["location"],
        json!({
            "kind": "wsl", "path": null, "distro": "Ubuntu", "linuxPath": "/repo",
            "uncPath": r"\\wsl.localhost\Ubuntu\repo"
        })
    );
    assert_eq!(
        worktrees,
        [
            json!({"projectId": "p", "worktreePath": "/first"}),
            json!({"projectId": "p", "worktreePath": "/second"}),
        ]
    );
}

#[test]
fn embedded_round_trip_through_writer_ops() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
    assert_eq!(db.schema_version(), 86);
    db.execute_op(
        "upsert_project",
        &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
    )
    .expect("upsert project");
    db.execute_op(
        "upsert_thread",
        &json!({ "thread": {"id": "t1", "projectId": "p1", "title": "Needle thread", "agentKind": "claude", "config": {"model": "m"}, "status": "inactive", "attention": "none", "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
    )
    .expect("upsert thread");
    let snapshot = db.snapshot().expect("snapshot");
    assert_eq!(snapshot["projects"][0]["name"], "P");
    assert_eq!(snapshot["threads"][0]["title"], "Needle thread");
    assert_eq!(snapshot["threads"][0]["projectId"], "p1");
    assert!(db.thread_exists("t1"));
    let history = db
        .thread_history("t1")
        .expect("history")
        .expect("thread row");
    assert_eq!(history["thread"]["title"], "Needle thread");
    assert!(
        db.thread_history("missing")
            .expect("missing history")
            .is_none()
    );
    db.clean_shutdown();
}

#[test]
fn settings_update_rolls_back_both_keys_on_storage_failure() {
    let bus = crate::events::EventBus::new();
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("state.sqlite");
    let db = EmbeddedDb::open(&path).expect("open");
    db.update_shared_settings(&json!({"theme":"light"}), Some(0), &bus)
        .expect("initial");
    let (_, events) = bus.subscribe_v3(true);
    let conn = Connection::open(path).expect("fixture connection");
    conn.execute_batch(
        "
            CREATE TRIGGER deny_settings_version BEFORE UPDATE ON app_state
            WHEN NEW.key = 'shared-settings-version'
            BEGIN SELECT RAISE(ABORT, 'private storage detail'); END;
        ",
    )
    .expect("trigger");
    assert!(matches!(
        db.update_shared_settings(&json!({"theme":"dark"}), Some(1), &bus),
        Err(SettingsUpdateError::Storage)
    ));
    let settings = db.settings().expect("settings");
    assert_eq!(settings["version"], 1);
    assert_eq!(settings["settings"]["theme"], "light");
    assert!(events.try_recv().is_err());
    db.clean_shutdown();
}
#[test]
fn settings_update_merges_under_version_cas_and_rejects_stale_version() {
    let bus = crate::events::EventBus::new();
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
    let (merged, version) = db
        .update_shared_settings(&json!({ "theme": "light" }), Some(0), &bus)
        .expect("first settings update");
    assert_eq!(version, 1);
    assert_eq!(merged["theme"], "light");
    let (merged, version) = db
        .update_shared_settings(&json!({ "fontSize": 14 }), Some(1), &bus)
        .expect("cas settings update");
    assert_eq!(version, 2);
    assert_eq!(merged["theme"], "light");
    assert_eq!(merged["fontSize"], 14);
    match db.update_shared_settings(&json!({ "theme": "dark" }), Some(1), &bus) {
        Err(SettingsUpdateError::Conflict { current_version }) => {
            assert_eq!(current_version, 2);
        }
        other => panic!("stale version must conflict, got {other:?}"),
    }
    // The version key never leaks into the settings map.
    let settings = db.settings().expect("settings read");
    assert_eq!(settings["version"], 2);
    assert!(
        settings["settings"]
            .get("shared-settings-version")
            .is_none()
    );
    db.clean_shutdown();
}

#[test]
fn new_project_notes_allow_one_guarded_first_save() {
    let bus = crate::events::EventBus::new();
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
    db.execute_op(
        "upsert_project",
        &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
    ).expect("create project");
    assert_eq!(
        db.stored_project_notes("p1").expect("read"),
        Some(Value::Null)
    );
    assert_eq!(
        db.project_notes("p1")
            .expect("legacy read")
            .expect("project")["todos"],
        json!([])
    );
    assert_eq!(db.project_notes("missing").expect("read missing"), None);
    let replacement = json!({"doc": {"text": "first"}, "todos": []});
    let saved = db
        .compare_and_set_project_notes(
            "p1",
            Some(Value::Null),
            &replacement,
            "2026-01-02T00:00:00.000Z",
            &bus,
        )
        .expect("first save");
    let ProjectNotesSave::Saved(notes) = saved else {
        panic!("expected first save")
    };
    assert!(
        notes["revision"]
            .as_str()
            .is_some_and(|revision| !revision.is_empty())
    );
    assert_eq!(db.project_notes("p1").expect("read saved"), Some(notes));
    assert!(matches!(
        db.compare_and_set_project_notes(
            "p1",
            Some(Value::Null),
            &replacement,
            "2026-01-03T00:00:00.000Z",
            &bus,
        )
        .expect("stale save"),
        ProjectNotesSave::Conflict
    ));
    assert_eq!(bus.current_seq(), 1);
}

#[test]
fn legacy_notes_write_publishes_and_conflicts_with_a_guarded_revision() {
    let bus = crate::events::EventBus::new();
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
    db.execute_op(
        "upsert_project",
        &json!({ "project": {"id": "p1", "name": "P", "location": {"kind": "posix", "path": "/tmp/p1"}, "createdAt": "2026-01-01T00:00:00.000Z"}, "sortOrder": 0 }),
    )
    .expect("upsert project");
    match db
        .set_project_notes(
            "p1",
            &json!({"doc": {"text": "legacy"}, "todos": []}),
            "2026-01-02T00:00:00.000Z",
            &bus,
        )
        .expect("legacy save")
    {
        ProjectNotesSave::Saved(notes) => {
            assert_eq!(notes["doc"]["text"], json!("legacy"));
        }
        other => panic!("expected a saved notes document, got {other:?}"),
    }
    assert_eq!(bus.current_seq(), 1);
    match db
        .set_project_notes(
            "missing",
            &json!({"doc": Value::Null, "todos": []}),
            "2026-01-02T00:00:00.000Z",
            &bus,
        )
        .expect("missing project")
    {
        ProjectNotesSave::ProjectMissing => {}
        other => panic!("expected a missing project, got {other:?}"),
    }
    assert_eq!(bus.current_seq(), 1);

    // A guarded write stamps a revision; the legacy op then refuses a
    // differing document instead of overwriting it.
    match db
        .compare_and_set_project_notes(
            "p1",
            None,
            &json!({"doc": {"text": "guarded"}, "todos": []}),
            "2026-01-03T00:00:00.000Z",
            &bus,
        )
        .expect("guarded save")
    {
        ProjectNotesSave::Saved(_) => {}
        other => panic!("expected a saved guarded document, got {other:?}"),
    }
    assert_eq!(bus.current_seq(), 2);
    match db.set_project_notes(
        "p1",
        &json!({"doc": {"text": "different"}, "todos": []}),
        "2026-01-04T00:00:00.000Z",
        &bus,
    ) {
        Ok(ProjectNotesSave::Conflict) => {}
        other => panic!("expected a notes conflict, got {other:?}"),
    }
    assert_eq!(bus.current_seq(), 2);
    db.clean_shutdown();
}

#[test]
fn forbidden_setting_keys_are_found_recursively() {
    assert_eq!(
        find_forbidden_setting_key(&json!({ "providerConfigs": {} })).as_deref(),
        Some("providerConfigs")
    );
    assert_eq!(
        find_forbidden_setting_key(&json!({ "agentSettings": { "grok": { "sdkApiKey": "x" } } }))
            .as_deref(),
        Some("sdkApiKey")
    );
    assert!(
        find_forbidden_setting_key(&json!({ "theme": "dark", " nested": [{ "fontSize": 1 }] }))
            .is_none()
    );
}

#[test]
fn ensure_home_project_creates_once_and_preserves_existing_row() {
    let bus = crate::events::EventBus::new();
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");

    let created = db.ensure_home_project(&bus).expect("ensure home project");
    assert_eq!(created["id"], json!(HOME_PROJECT_ID));
    assert_eq!(created["name"], json!("Home"));
    assert_eq!(created["disabled"], json!(true));
    assert!(
        created["location"]["path"]
            .as_str()
            .is_some_and(|p| !p.is_empty())
    );

    // Existing row is preserved across subsequent calls and stays ordered after user projects.
    db.upsert_project(
        &json!({
            "id": "p-user",
            "name": "User Project",
            "location": { "kind": "posix", "path": "/tmp/user-proj" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("upsert user project");
    let again = db.ensure_home_project(&bus).expect("ensure home again");
    assert_eq!(again["id"], json!(HOME_PROJECT_ID));
    assert_eq!(again["location"], created["location"]);

    let projects = db
        .execute_op("read_projects", &json!({}))
        .expect("read_projects");
    let arr = projects.as_array().expect("projects array");
    assert_eq!(arr.len(), 2);
    assert_eq!(arr[0]["id"], json!("p-user"));
    assert_eq!(arr[1]["id"], json!(HOME_PROJECT_ID));
    assert_eq!(arr[1]["disabled"], json!(true));
    db.clean_shutdown();
}

#[test]
fn due_schedules_only_decode_selected_tasks_in_creation_order() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
    let bus = EventBus::new();
    let due = "2021-01-01T00:00:00.000Z";
    for (id, enabled, next) in [
        ("disabled", false, due),
        ("future", true, "2099-01-01T00:00:00.000Z"),
        ("z", true, due),
        ("a", true, due),
    ] {
        db.upsert_schedule(
            &json!({
                "id": id, "name": id, "enabled": enabled, "prompt": "status",
                "agentKind": "codex", "config": {},
                "recurrence": {"kind": "interval", "every": 60, "unit": "minutes"},
                "nextRunAt": next, "createdAt": due, "updatedAt": due
            }),
            &bus,
        )
        .expect("upsert");
    }
    db.lock()
        .execute(
            "UPDATE scheduled_tasks SET recurrence='invalid' WHERE id IN ('disabled','future')",
            [],
        )
        .expect("unreadable sibling");
    let (evaluated, tasks) = db.due_schedules(|next| next == due).expect("due tasks");
    assert_eq!(evaluated, 4);
    assert_eq!(tasks.len(), 2);
    assert_eq!(tasks[0]["id"], "z");
    assert_eq!(tasks[1]["id"], "a");
    assert_eq!(
        db.schedule("a").expect("single").expect("found")["prompt"],
        "status"
    );
    assert!(db.schedule("missing").expect("missing").is_none());
    assert!(db.schedule("future").is_err());
}

#[test]
fn device_schedule_omits_null_project_id_and_project_schedule_keeps_it() {
    let bus = crate::events::EventBus::new();
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
    db.upsert_project(
        &json!({
            "id": "p1",
            "name": "Project 1",
            "location": { "kind": "posix", "path": "/tmp/p1" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("upsert project");

    let device_sched = db
        .upsert_schedule(
            &json!({
                "id": "sched-device",
                "name": "Device schedule",
                "prompt": "Check status",
                "agentKind": "codex",
                "config": { "model": "gpt-5" },
                "recurrence": { "kind": "once", "runAt": "2026-02-01T00:00:00.000Z" },
                "enabled": true,
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            &bus,
        )
        .expect("upsert device schedule");
    assert!(
        !device_sched
            .as_object()
            .expect("obj")
            .contains_key("projectId")
    );

    let proj_sched = db
        .upsert_schedule(
            &json!({
                "id": "sched-proj",
                "name": "Project schedule",
                "prompt": "Check repo",
                "agentKind": "codex",
                "config": { "model": "gpt-5" },
                "recurrence": { "kind": "once", "runAt": "2026-02-01T00:00:00.000Z" },
                "enabled": true,
                "projectId": "p1",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            &bus,
        )
        .expect("upsert project schedule");
    assert_eq!(proj_sched["projectId"], json!("p1"));

    let listed = db.schedules().expect("list schedules");
    let arr = listed["schedules"].as_array().expect("schedules array");
    let dev_listed = arr
        .iter()
        .find(|s| s["id"] == "sched-device")
        .expect("device row");
    assert!(
        !dev_listed
            .as_object()
            .expect("obj")
            .contains_key("projectId")
    );
    let proj_listed = arr
        .iter()
        .find(|s| s["id"] == "sched-proj")
        .expect("proj row");
    assert_eq!(proj_listed["projectId"], json!("p1"));
    db.clean_shutdown();
}

#[test]
fn pr_watch_changes_wake_idle_reconciliation_without_runtime_feedback() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
    let bus = EventBus::new();
    db.upsert_project(
        &json!({"id":"p","name":"Project","location":{"kind":"posix","path":"/tmp/p"},
        "createdAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &bus,
    )
    .expect("project");
    let mut watch = json!({"projectId":"p","prNumber":7,"headBranch":"feat/test","agentKind":"codex","watchEnabled":false});
    db.upsert_pr_watch(&watch, &bus).expect("disabled");
    assert!(db.enabled_pr_watches().expect("disabled query").is_empty());
    let pending = || *db.pr_watch_wakeup.0.lock().expect("pending");
    let shutdown = std::sync::atomic::AtomicBool::new(false);
    assert!(pending());
    db.wait_for_pr_watches(None, &shutdown);
    assert!(!pending());
    watch["watchEnabled"] = json!(true);
    db.execute_op("upsert_pr_watch", &json!({"watch":watch}))
        .expect("enable");
    assert!(pending());
    db.wait_for_pr_watches(None, &shutdown);
    db.execute_op(
        "patch_pr_watch_runtime",
        &json!({"projectId":"p","prNumber":7,
        "patch":{"lastCheckKey":"seen"}}),
    )
    .expect("status");
    assert!(!pending());
    assert_eq!(
        db.enabled_pr_watches().expect("query"),
        vec![json!({
        "projectId":"p","prNumber":7,"watchEnabled":1,"lastCheckKey":"seen"})]
    );
    db.delete_pr_watch("p", 7, &bus).expect("delete");
    assert!(pending());
    assert!(db.enabled_pr_watches().expect("deleted query").is_empty());
}

#[test]
fn sync_pr_watch_agent_updates_project_watches_and_allows_zero_matches() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
    let bus = EventBus::new();
    let (_, rx) = bus.subscribe_v3(true);

    db.upsert_project(
        &json!({
            "id": "p1",
            "name": "Proj 1",
            "location": { "kind": "posix", "path": "/tmp/p1" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("project");

    let zero = db
        .sync_pr_watch_agent("p1", "claude", &json!({ "model": "claude-sonnet" }), &bus)
        .expect("sync with zero watches succeeds");
    assert_eq!(zero, 0);

    db.upsert_pr_watch(
        &json!({
            "projectId": "p1",
            "prNumber": 7,
            "headBranch": "feat/test",
            "watchEnabled": true,
            "autoMerge": false,
            "agentKind": "codex",
            "config": { "model": "gpt-5" }
        }),
        &bus,
    )
    .expect("upsert pr watch");

    let updated = db
        .sync_pr_watch_agent(
            "p1",
            "claude",
            &json!({ "model": "claude-sonnet", "reasoningEffort": "high" }),
            &bus,
        )
        .expect("sync existing watch");
    assert_eq!(updated, 1);

    let watches = db.pr_watches().expect("pr_watches");
    let row = &watches["prWatches"][0];
    assert_eq!(row["agentKind"], json!("claude"));
    assert!(
        row["config"] == json!({ "model": "claude-sonnet", "reasoningEffort": "high" })
            || row["config"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                == Some(json!({ "model": "claude-sonnet", "reasoningEffort": "high" }))
    );

    let mut saw_upserted = false;
    while let Ok(msg) = rx.try_recv() {
        if let crate::events::BusMessage::Shared(_, ev) = msg
            && ev["type"] == "pr-watch-upserted"
            && ev["watch"]["agentKind"] == "claude"
        {
            saw_upserted = true;
        }
    }
    assert!(saw_upserted);
    db.clean_shutdown();
}

#[test]
fn a_model_selection_from_a_newer_app_is_not_overwritten() {
    use poracode_hostdb_writer::reader::UNSUPPORTED_SELECTION;
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
    let bus = EventBus::new();
    db.upsert_project(
        &json!({
            "id": "p",
            "name": "P",
            "location": { "kind": "posix", "path": "/tmp/p" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("project");
    let due = "2026-01-01T00:00:00.000Z";
    let task = json!({
        "id": "s", "name": "Task", "prompt": "Run", "agentKind": "codex",
        "config": { "model": "old" }, "recurrence": { "kind": "interval", "everyMinutes": 60 },
        "enabled": false, "nextRunAt": null, "createdAt": due, "updatedAt": due
    });
    db.upsert_schedule(&task, &bus).expect("schedule");
    let watch = |number: i64| {
        json!({
            "projectId": "p", "prNumber": number, "headBranch": "topic",
            "watchEnabled": false, "autoMerge": false,
            "agentKind": "codex", "config": { "model": "old" }
        })
    };
    db.upsert_pr_watch(&watch(1), &bus).expect("first watch");
    db.upsert_pr_watch(&watch(2), &bus).expect("second watch");

    // What a newer app leaves behind before a downgrade.
    let newer = r#"{"model":"m","selectionBinding":{"version":2}}"#;
    for sql in [
        "UPDATE scheduled_tasks SET config = ?1",
        "UPDATE pr_watches SET config = ?1 WHERE pr_number = 1",
    ] {
        db.lock().execute(sql, [newer]).expect("newer selection");
    }
    let stored = |table: &str, filter: &str| -> String {
        db.lock()
            .query_row(
                &format!("SELECT config FROM {table} WHERE {filter}"),
                [],
                |row| row.get(0),
            )
            .expect("stored config")
    };

    for refused in [
        db.upsert_schedule(&task, &bus),
        db.upsert_pr_watch(&watch(1), &bus),
        db.save_pr_watch(&watch(1), None, &bus),
    ] {
        assert_eq!(refused.expect_err("refused"), UNSUPPORTED_SELECTION);
    }
    let changed = db
        .sync_pr_watch_agent("p", "claude", &json!({ "model": "new" }), &bus)
        .expect("sync");

    assert_eq!(changed, 1, "the readable watch still syncs");
    assert_eq!(stored("scheduled_tasks", "id = 's'"), newer);
    assert_eq!(stored("pr_watches", "pr_number = 1"), newer);
    assert_eq!(
        db.pr_watch("p", 1).expect("kept watch")["lastError"],
        UNSUPPORTED_SELECTION
    );
}

#[test]
fn item_row_view_populates_parsed_payload_and_streams() {
    let legacy_view = item_row_view(json!({
        "item_id": "item-1",
        "position": 4,
        "payload_json": r#"{"title":"hi"}"#,
        "streams_json": r#"{"text":"streamed body"}"#,
    }));
    assert_eq!(legacy_view["id"], json!("item-1"));
    assert_eq!(legacy_view["seq"], json!(4));
    assert_eq!(legacy_view["payloadJson"], json!(r#"{"title":"hi"}"#));
    assert_eq!(
        legacy_view["streamsJson"],
        json!(r#"{"text":"streamed body"}"#)
    );
    assert_eq!(legacy_view["payload"], json!({ "title": "hi" }));
    assert_eq!(legacy_view["streams"], json!({ "text": "streamed body" }));

    let column_view = item_row_view(json!({
        "item_id": "item-2",
        "position": 5,
        "payload": r#"{"title":"from column"}"#,
        "streams": r#"{"text":"column stream"}"#,
    }));
    assert_eq!(column_view["id"], json!("item-2"));
    assert_eq!(column_view["seq"], json!(5));
    assert_eq!(column_view["payload"], json!({ "title": "from column" }));
    assert_eq!(column_view["streams"], json!({ "text": "column stream" }));
}

#[test]
fn embedded_db_configures_bounded_cache_and_disables_mmap() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
    {
        let conn = db.lock();
        let cache_size: i64 = conn
            .pragma_query_value(None, "cache_size", |row| row.get(0))
            .expect("cache_size");
        let mmap_size: i64 = conn
            .pragma_query_value(None, "mmap_size", |row| row.get(0))
            .expect("mmap_size");
        let journal_mode: String = conn
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .expect("journal_mode");
        assert_eq!(cache_size, -2048);
        assert_eq!(mmap_size, 0);
        assert_eq!(journal_mode, "wal");
    }
    db.clean_shutdown();
}

#[test]
fn session_import_rolls_back_a_failed_suffix_and_keeps_a_completed_replay() {
    let dir = tempfile::tempdir().expect("temporary database directory");
    let path = dir.path().join("host.sqlite");
    let db = EmbeddedDb::open(&path).expect("open database");
    db.lock()
        .execute_batch(
            "INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01')",
        )
        .expect("seed project");
    let thread = json!({
        "id":"t","projectId":"p","title":"Imported","agentKind":"test",
        "config":{"model":"m","importedFrom":{"path":"source","importedAt":"now"}},
        "sessionRef":{"providerSessionId":"external","discoveredAt":"now"},
        "status":"inactive","attention":"none","createdAt":"now","updatedAt":"now"
    });
    let mut events: Vec<_> = (0..200).map(|i| json!({
        "type":"item.started","threadId":"t","itemId":format!("import-{i}"),"itemType":"assistant_message"
    })).collect();
    events.push(json!({"type":"content.delta","itemId":"import-0","stream":"assistant_text"}));
    assert!(db.import_thread(&thread, &events).is_err());
    assert!(!db.thread_exists("t"));
    events.pop();
    db.import_thread(&thread, &events)
        .expect("import transcript");
    assert!(db.import_thread(&thread, &events).is_err());
    drop(db);
    let db = EmbeddedDb::open(&path).expect("reopen database");
    assert_eq!(
        db.thread_history_items_page("t", 500, None, None)
            .expect("read imported history")
            .expect("imported thread")["items"]
            .as_array()
            .expect("history items")
            .len(),
        200
    );
}

#[test]
fn runtime_write_failure_fences_replay_and_survives_reopen() {
    let dir = tempfile::tempdir().expect("runtime gap fixture");
    let path = dir.path().join("host.sqlite");
    let db = EmbeddedDb::open(&path).expect("runtime gap fixture");
    let bus = EventBus::new();
    db.arm_runtime_persistence_epoch()
        .expect("runtime gap fixture");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TABLE attempts(value INTEGER);
            CREATE TRIGGER deny_gap BEFORE INSERT ON thread_runtime_gaps
              BEGIN INSERT INTO attempts VALUES (1); SELECT RAISE(ABORT, 'disk full'); END;
        ").expect("runtime gap fixture");
    db.touch_runtime_thread("t").expect("runtime gap fixture");
    let seq = bus.current_seq();
    let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
    assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
    assert_eq!(bus.current_seq(), seq);
    // total_changes counts trigger writes even when the transaction aborts.
    let before = db.lock().total_changes();
    for _ in 0..32 {
        assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
    }
    assert_eq!(db.lock().total_changes() - before, 32);
    assert_eq!(bus.current_seq(), seq);
    assert!(db.read_runtime_gap_and_notice("t").is_err());
    db.lock()
        .execute_batch("DROP TRIGGER deny_gap")
        .expect("runtime gap fixture");
    let gap = db
        .read_runtime_gap_and_notice("t")
        .expect("runtime gap fixture")
        .0
        .expect("runtime gap fixture");
    assert_eq!(gap["refusedEvents"], 33);
    assert_eq!(
        gap["refusedBytes"],
        33 * serde_json::to_vec(&events).expect("json").len()
    );
    assert_eq!(gap["reason"], "degraded");
    assert_eq!(gap["source"], "exact");
    let done = [json!({"type":"turn.completed","turnId":"done"})];
    assert!(db.apply_thread_runtime_events("t", &done, &bus).is_err());
    assert_eq!(bus.current_seq(), seq);
    let updated = db
        .read_runtime_gap_and_notice("t")
        .expect("runtime gap fixture")
        .0
        .expect("runtime gap fixture");
    assert_eq!(updated["token"], gap["token"]);
    assert_eq!(updated["refusedEvents"], 34);
    db.clean_shutdown();
    drop(db);
    let reopened = EmbeddedDb::open(&path).expect("runtime gap fixture");
    reopened
        .arm_runtime_persistence_epoch()
        .expect("runtime gap fixture");
    assert_eq!(
        reopened
            .read_runtime_gap_and_notice("t")
            .expect("runtime gap fixture")
            .0
            .expect("runtime gap fixture"),
        updated
    );
    reopened
        .lock()
        .execute_batch("DELETE FROM thread_runtime_gaps")
        .expect("runtime gap fixture");
    assert!(
        reopened
            .read_runtime_gap_and_notice("t")
            .expect("runtime gap fixture")
            .0
            .is_none()
    );
    reopened
        .touch_runtime_thread("t")
        .expect("runtime gap fixture");
    drop(reopened);
    let crashed = EmbeddedDb::open(&path).expect("runtime gap fixture");
    crashed
        .arm_runtime_persistence_epoch()
        .expect("runtime gap fixture");
    assert!(
        crashed
            .read_runtime_gap_and_notice("t")
            .expect("runtime gap fixture")
            .0
            .is_none()
    );
    assert!(
        crashed
            .read_runtime_gap_ack_inputs("t")
            .expect("runtime gap fixture")
            .is_none()
    );
    crashed
        .lock()
        .execute_batch(
            "
            CREATE TRIGGER deny_gap BEFORE INSERT ON thread_runtime_gaps
              BEGIN SELECT RAISE(ABORT, 'disk full'); END;
        ",
        )
        .expect("gap failure");
    assert!(
        crashed
            .apply_thread_runtime_events("t", &events, &bus)
            .is_err()
    );
    assert!(
        crashed
            .runtime
            .lock()
            .expect("runtime")
            .pending
            .contains_key("t")
    );
    assert!(crashed.delete_thread("t", &bus).expect("delete thread"));
    assert!(crashed.runtime.lock().expect("runtime").pending.is_empty());
    crashed.clean_shutdown();
}

#[test]
fn runtime_notice_reads_normalize_reasons_and_refuse_invalid_identities() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    db.arm_runtime_persistence_epoch().expect("arm");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            INSERT INTO thread_runtime_gaps(thread_id,episode_id,reason,refused_events,refused_bytes,epoch,created_at)
              VALUES ('t','766DA4AB-0B20-4456-9CF0-7EE037449218','future',2,42,1,7);
            INSERT INTO thread_runtime_gap_notices VALUES('t','gap2:s5','suspect','other',1,8,1,50,50);
        ").expect("seed");
    let state = db.read_runtime_gap_state("t").expect("state");
    let gap = state.gap.expect("gap");
    assert_eq!(gap["token"], "gap2:e766da4ab-0b20-4456-9cf0-7ee037449218");
    assert_eq!(gap["reason"], "degraded");
    assert_eq!(state.notice.expect("notice")["reason"], "degraded");
    assert_eq!(state.acknowledged_token.as_deref(), Some("gap2:s5"));
    let inputs = db
        .read_runtime_gap_ack_inputs("t")
        .expect("read")
        .expect("inputs");
    assert_eq!(inputs.episode_id, "766da4ab-0b20-4456-9cf0-7ee037449218");
    assert_eq!(inputs.reason, "degraded");
    db.lock()
        .execute_batch("UPDATE thread_runtime_gaps SET refused_bytes=-1")
        .expect("negative bytes");
    assert!(db.read_runtime_gap_state("t").is_err());
    assert!(db.read_runtime_gap_ack_inputs("t").is_err());
    db.lock().execute_batch("UPDATE thread_runtime_gaps SET refused_bytes=42; UPDATE thread_runtime_gap_notices SET acknowledged_count=0").expect("zero count");
    assert!(db.read_runtime_gap_state("t").is_err());
    db.lock().execute_batch("UPDATE thread_runtime_gap_notices SET acknowledged_count=1, last_acknowledged_at=9007199254740992").expect("unsafe timestamp");
    assert!(db.read_runtime_gap_state("t").is_err());
    db.lock()
        .execute_batch("UPDATE thread_runtime_gap_notices SET last_acknowledged_at=50")
        .expect("restore notice");
    db.read_runtime_gap_state("t").expect("valid notice");
    for token in [
        "gap2:s05",
        "gap2:s9007199254740992",
        "gap2:s+1",
        "gap2:e766da4ab0b2044569cf07ee037449218",
    ] {
        db.lock()
            .execute(
                "UPDATE thread_runtime_gap_notices SET acknowledged_token=?",
                [token],
            )
            .expect("corrupt token");
        assert!(db.read_runtime_gap_and_notice("t").is_err());
    }
    db.lock()
        .execute_batch(
            "UPDATE thread_runtime_gap_notices SET acknowledged_token='gap2:s5', source='other'",
        )
        .expect("corrupt source");
    assert!(db.read_runtime_gap_and_notice("t").is_err());
    db.lock().execute_batch("DELETE FROM thread_runtime_gap_notices; UPDATE thread_runtime_gaps SET episode_id='766da4ab0b2044569cf07ee037449218'").expect("corrupt episode");
    assert!(db.read_runtime_gap_and_notice("t").is_err());
    assert!(db.read_runtime_gap_ack_inputs("t").is_err());
}

#[test]
fn uncommitted_refusal_after_process_exit_does_not_infer_a_gap() {
    const CHILD_PATH: &str = "PORACODE_TEST_DB_CRASH_CHILD_PATH";
    if let Some(path) = std::env::var_os(CHILD_PATH) {
        let path = PathBuf::from(path);
        let db = EmbeddedDb::open(&path).expect("open fixture");
        db.arm_runtime_persistence_epoch().expect("arm");
        db.lock().execute_batch("
                INSERT INTO projects(id,name,location_kind,location_path,created_at)
                  VALUES ('p','test','posix','/tmp','2026-01-01');
                INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            ").expect("seed");
        db.touch_runtime_thread("t").expect("touch");
        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        let bus = EventBus::new();
        let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
        assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
        assert!(
            db.runtime
                .lock()
                .expect("runtime")
                .pending
                .contains_key("t")
        );
        assert!(db.read_runtime_gap_and_notice("t").is_err());
        println!("REFUSAL_PENDING");
        std::io::Write::flush(&mut std::io::stdout()).expect("flush marker");
        // Exit without running clean_shutdown or destructors, while the writer is locked.
        std::process::exit(0);
    }

    let dir = tempfile::tempdir().expect("crash fixture");
    let path = dir.path().join("host.sqlite");
    let output = std::process::Command::new(std::env::current_exe().expect("test executable"))
        .args([
            "--exact",
            "db::tests::uncommitted_refusal_after_process_exit_does_not_infer_a_gap",
            "--nocapture",
        ])
        .env(CHILD_PATH, &path)
        .output()
        .expect("run crash fixture");
    assert!(
        output.status.success()
            && String::from_utf8_lossy(&output.stdout).contains("REFUSAL_PENDING"),
        "crash fixture failed: {} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let reopened = EmbeddedDb::open(&path).expect("reopen");
    reopened
        .arm_runtime_persistence_epoch()
        .expect("arm next epoch");
    // A surviving touch does not establish a committed history gap.
    assert!(
        reopened
            .read_runtime_gap_and_notice("t")
            .expect("read gap")
            .0
            .is_none()
    );
    let touches: i64 = reopened
        .lock()
        .query_row(
            "SELECT count(*) FROM thread_runtime_epoch_touches WHERE thread_id='t'",
            [],
            |row| row.get(0),
        )
        .expect("read touches");
    assert_eq!(touches, 1);
    reopened.clean_shutdown();
}
#[test]
fn each_finished_turn_is_recorded_under_its_reply() {
    let dir = tempfile::tempdir().expect("fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    // Give the first turn a fixed timestamp so it cannot collide with the
    // acceptance time stamped by the deferred writer on a fast machine.
    let state = |status: &str, now: Option<&str>| {
        db.persist_thread_state_event(&json!({
            "threadId": "t", "status": status, "attention": "none", "now": now
        }))
        .expect("persist");
    };
    let reply = |conn: &Connection, id: &str, position: i64| {
        conn
            .execute(
                "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
                 VALUES ('t',?1,?2,'assistant_message','completed','{}','{}')",
                rusqlite::params![id, position],
            )
            .expect("reply");
    };
    let turns = || {
        db.execute_op("read_completed_turns", &json!({"threadId":"t"}))
            .expect("turns")
            .as_array()
            .expect("list")
            .iter()
            .map(|turn| turn["anchorItemId"].as_str().unwrap_or_default().to_owned())
            .collect::<Vec<_>>()
    };
    let first = Some("2026-01-02T00:00:00.000Z");
    state("working", first);
    reply(&db.lock(), "first", 1);
    // Waiting for the user is part of the same turn.
    state("needs_approval", first);
    state("working", first);
    assert!(turns().is_empty());
    state("idle", first);
    assert_eq!(turns(), ["first"]);

    // A state deferred behind another writer still records its turn.
    let external = Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    state("working", None);
    state("idle", None);
    // Commit the anchor before the retry worker can drain the queued close.
    reply(&external, "second", 2);
    external.execute_batch("COMMIT").expect("release");
    db.flush_pending_writes();
    assert_eq!(turns(), ["first", "second"]);
}

#[test]
fn error_status_survives_transient_external_lock() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    let external = Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    // Only a working state moves the time, so this one shows the order of the writes.
    db.persist_thread_state_event(
        &json!({"threadId":"t","status":"working","attention":"none","updatedAt":"2040-01-01"}),
    )
    .expect("defer working");
    let event = json!({"threadId":"t","status":"error","attention":"error"});
    let unlock = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(400));
        external.execute_batch("ROLLBACK").expect("unlock");
    });
    assert!(
        db.persist_thread_state_event(&event)
            .expect("persist status")
    );
    db.update_thread_metadata("t", &json!({"updatedAt":"2030-01-01"}), &EventBus::new())
        .expect("metadata");
    unlock.join().expect("unlock thread");
    let updated: String = db
        .lock()
        .query_row("SELECT updated_at FROM threads WHERE id='t'", [], |row| {
            row.get(0)
        })
        .expect("timestamp");
    assert_eq!(updated, "2030-01-01");
    let status: String = db
        .lock()
        .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
            row.get(0)
        })
        .expect("stored status");
    assert_eq!(status, "error");

    let external = Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    db.persist_thread_state_event(
        &json!({"threadId":"t","status":"inactive","attention":"none","launchConfig":"unused"}),
    )
    .expect("defer");
    {
        let pending = db.pending_states.lock().expect("queue");
        assert!(pending.events[0].get("launchConfig").is_none());
    }
    external.execute_batch("ROLLBACK").expect("release");
    db.clean_shutdown();
    assert!(db.pending_states.lock().expect("queue").worker.is_none());
    let final_status: String = external
        .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
            row.get(0)
        })
        .expect("persisted");
    assert_eq!(final_status, "inactive");
}

#[test]
fn failed_state_shutdown_preserves_pending_refusal_without_disarming() {
    let dir = tempfile::tempdir().expect("fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    let epoch = db.arm_runtime_persistence_epoch().expect("arm");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','a','test','{}','inactive','none','2026-01-01','2026-01-01'),
                     ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TEMP TRIGGER reject_a_error BEFORE UPDATE ON threads
              WHEN NEW.id='a' AND NEW.status='error'
              BEGIN SELECT RAISE(ABORT, 'rejected'); END;
        ").expect("seed");
    assert!(
        db.persist_thread_state_event(
            &json!({"threadId":"a","status":"error","attention":"error","updatedAt":"2040-01-01"})
        )
        .is_err()
    );
    let external = rusqlite::Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
    assert!(
        db.record_runtime_admission_failure("b", &events, &EventBus::new())
            .is_err()
    );
    external.execute_batch("ROLLBACK").expect("release");
    drop(external);
    db.clean_shutdown();
    drop(db);
    let reopened = EmbeddedDb::open(&path).expect("reopen");
    let conn = reopened.lock();
    let state: (i64, i64) = conn
        .query_row(
            "SELECT epoch, armed FROM runtime_persistence_epoch WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("epoch");
    assert_eq!(state, (epoch, 1));
    let counts: (i64, i64) = conn
        .query_row(
            "SELECT refused_events, refused_bytes FROM thread_runtime_gaps WHERE thread_id='b'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("refusal");
    assert_eq!(
        counts,
        (1, crate::events::serialized_json_len(&events) as i64)
    );
}

#[test]
fn status_queue_isolates_failed_thread_updates() {
    let dir = tempfile::tempdir().expect("trigger fixture");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open"));
    let conn = db.lock();
    conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','a','test','{}','inactive','none','2026-01-01','2026-01-01'),
                     ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TRIGGER reject_a_error BEFORE UPDATE ON threads
              WHEN NEW.id='a' AND NEW.status='error'
              BEGIN SELECT RAISE(ABORT, 'rejected'); END;
        ").expect("seed");
    {
        let mut pending = db.pending_states.lock().expect("queue");
        pending.events = vec![
            json!({"threadId":"a","status":"working","attention":"none"}),
            json!({"threadId":"a","status":"error","attention":"error"}),
            json!({"threadId":"b","status":"error","attention":"error"}),
            json!({"threadId":"a","status":"inactive","attention":"none"}),
        ];
        pending
            .spill(&json!({"threadId":"a","status":"inactive","attention":"none"}))
            .expect("spill failed thread");
        pending
            .spill(&json!({"threadId":"b","status":"working","attention":"none"}))
            .expect("spill unrelated thread");
        assert!(db.flush_pending_states(&conn, &mut pending, false).is_err());
        assert!(pending.failed);
        assert!(pending.events.is_empty());
    }
    let statuses: Vec<(String, String)> = conn
        .prepare("SELECT id,status FROM threads ORDER BY id")
        .expect("query")
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("query rows")
        .collect::<Result<_, _>>()
        .expect("read states");
    assert_eq!(
        statuses,
        vec![
            ("a".into(), "working".into()),
            ("b".into(), "working".into())
        ]
    );
    drop(conn);
    db.clean_shutdown();
}

#[test]
fn status_queue_retries_after_sqlite_full() {
    let dir = tempfile::tempdir().expect("disk fixture");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open"));
    let limit: i64 = {
        let conn = db.lock();
        conn.execute_batch("
                INSERT INTO projects(id,name,location_kind,location_path,created_at)
                  VALUES ('p','test','posix','/tmp','2026-01-01');
                INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            ").expect("seed");
        let limit = conn
            .query_row("PRAGMA max_page_count", [], |row| row.get(0))
            .expect("limit");
        let pages: i64 = conn
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .expect("size");
        conn.pragma_update(None, "max_page_count", pages)
            .expect("cap database");
        limit
    };
    db.persist_thread_state_event(&json!({
        "threadId":"t","status":"working","attention":"none","config":{"test":"x".repeat(1_000_000)}
    }))
    .expect("queue on full disk");
    db.persist_thread_state_event(&json!({
        "threadId":"t","status":"error","attention":"error"
    }))
    .expect("queue terminal state");
    {
        let conn = db.lock();
        db.drain_states(&conn, false).expect("retry while full");
        assert_eq!(db.pending_states.lock().expect("queue").events.len(), 2);
        conn.pragma_update(None, "max_page_count", limit)
            .expect("restore capacity");
        db.drain_states(&conn, true).expect("retry after recovery");
        let result: (String, i64) = conn
            .query_row(
                "SELECT status, length(config) FROM threads WHERE id='t'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("read recovered state");
        assert_eq!(result.0, "error");
        assert!(result.1 > 1_000_000);
    }
    db.clean_shutdown();
}

#[test]
fn status_queue_drains_distinct_transitions_in_order_after_overflow() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TABLE observed(seq INTEGER);
            CREATE TRIGGER record_state AFTER UPDATE ON threads
              BEGIN INSERT INTO observed VALUES(json_extract(NEW.config,'$.seq')); END;
        ").expect("seed");
    let writer = Connection::open(&path).expect("external");
    writer.execute_batch("BEGIN IMMEDIATE").expect("lock");
    for seq in 0..600 {
        db.persist_thread_state_event(&json!({
            "threadId":"t","status":if seq % 2 == 0 {"working"} else {"inactive"},
            "attention":"none","config":{"seq":seq}
        }))
        .expect("queue distinct state");
    }
    {
        let pending = db.pending_states.lock().expect("queue");
        assert_eq!(pending.events.len(), STATE_BATCH_EVENTS);
        assert!(pending.overflow.is_some());
    }
    let conn = db.lock();
    writer.execute_batch("COMMIT").expect("unlock");
    db.drain_states(&conn, false)
        .expect("drain available batches");
    assert!(db.pending_states.lock().expect("queue").is_empty());
    assert_eq!(
        conn.query_row("SELECT MAX(seq) FROM observed", [], |row| row
            .get::<_, i64>(0))
            .expect("latest state"),
        599
    );
    drop(conn);
    db.persist_thread_state_event(&json!({
        "threadId":"t","status":"error","attention":"error","config":{"seq":600}
    }))
    .expect("enqueue after drain");
    db.clean_shutdown();
    assert!(db.pending_states.lock().expect("queue").is_empty());
    let seq = writer
        .prepare("SELECT seq FROM observed ORDER BY rowid")
        .expect("audit")
        .query_map([], |row| row.get::<_, i32>(0))
        .expect("query")
        .collect::<Result<Vec<_>, _>>()
        .expect("rows");
    assert_eq!(seq, (0..=600).collect::<Vec<_>>());
    let status: String = writer
        .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
            row.get(0)
        })
        .expect("status");
    assert_eq!(status, "error");
}

#[test]
fn status_queue_preserves_accepted_states_after_spill_refusal() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TABLE observed(seq INTEGER);
            CREATE TRIGGER record_state AFTER UPDATE ON threads
              BEGIN INSERT INTO observed VALUES(json_extract(NEW.config,'$.seq')); END;
        ").expect("seed");
    let writer = Connection::open(&path).expect("external");
    writer.execute_batch("BEGIN IMMEDIATE").expect("lock");
    for seq in 0..=STATE_BATCH_EVENTS {
        db.persist_thread_state_event(&json!({
            "threadId":"t","status":if seq % 2 == 0 {"working"} else {"inactive"},
            "attention":"none","config":{"seq":seq}
        }))
        .expect("queue state");
    }
    {
        let pending = db.pending_states.lock().expect("queue");
        pending
            .overflow
            .as_ref()
            .expect("scratch")
            .execute_batch(
                "
                CREATE TRIGGER reject_insert BEFORE INSERT ON states
                  BEGIN SELECT RAISE(ABORT, 'scratch unavailable'); END;
            ",
            )
            .expect("reject spill");
    }
    let refused = STATE_BATCH_EVENTS + 1;
    assert!(
        db.persist_thread_state_event(&json!({
            "threadId":"t","status":"error","attention":"error","config":{"seq":refused}
        }))
        .is_err()
    );
    {
        let pending = db.pending_states.lock().expect("queue");
        pending
            .overflow
            .as_ref()
            .expect("scratch retained")
            .execute_batch("DROP TRIGGER reject_insert")
            .expect("restore scratch");
    }
    db.persist_thread_state_event(&json!({
        "threadId":"t","status":"error","attention":"error","config":{"seq":refused + 1}
    }))
    .expect("queue after refusal");
    {
        let conn = db.lock();
        writer.execute_batch("COMMIT").expect("unlock");
        db.drain_states(&conn, true).expect("drain after recovery");
    }
    db.clean_shutdown();
    let seq = writer
        .prepare("SELECT seq FROM observed ORDER BY rowid")
        .expect("audit")
        .query_map([], |row| row.get::<_, i64>(0))
        .expect("query")
        .collect::<Result<Vec<_>, _>>()
        .expect("rows");
    let expected = (0..refused)
        .chain(std::iter::once(refused + 1))
        .map(|n| n as i64)
        .collect::<Vec<_>>();
    assert_eq!(seq, expected);
}

#[test]
fn status_queue_limits_spill_and_refill_bytes_without_truncating_accepted_rows() {
    let mut pending = PendingStates::default();
    for seq in 0..2 {
        pending
            .spill(&json!({
                "threadId":"t","status":"working","attention":"none",
                "config":{"seq":seq,"data":"x".repeat(STATE_BATCH_BYTES / 2)}
            }))
            .expect("spill");
    }
    let scratch = pending.overflow.as_ref().expect("scratch");
    let pages: i64 = scratch
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .expect("size");
    let limit: i64 = scratch
        .query_row("PRAGMA max_page_count", [], |row| row.get(0))
        .expect("cap");
    assert_eq!(limit, 16384);
    scratch
        .pragma_update(None, "max_page_count", pages)
        .expect("simulate capacity limit");
    assert!(
        pending
            .spill(&json!({"threadId":"t","config":{"data":"x".repeat(1_000_000)}}))
            .is_err()
    );
    for seq in 0..2 {
        pending.refill().expect("refill");
        assert_eq!(pending.events.len(), 1);
        assert!(pending.bytes <= STATE_BATCH_BYTES);
        assert_eq!(pending.events[0]["config"]["seq"], seq);
        pending.events.clear();
        pending.bytes = 0;
    }
    pending.refill().expect("release empty scratch");
    assert!(pending.is_empty());
}

#[test]
fn status_queue_preserves_other_threads_when_scratch_purge_fails() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    let conn = db.lock();
    conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','a','test','{}','inactive','none','2026-01-01','2026-01-01'),
                     ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    {
        let mut pending = db.pending_states.lock().expect("queue");
        for index in 0..=STATE_BATCH_EVENTS {
            pending.spill(&json!({"threadId":format!("absent-{index}"),"status":"working","attention":"none"}))
                .expect("spill missing thread");
        }
        for id in ["a", "b"] {
            pending
                .spill(&json!({"threadId":id,"status":"working","attention":"none"}))
                .expect("spill");
        }
        pending
            .overflow
            .as_ref()
            .expect("scratch")
            .execute_batch(
                "
                CREATE TRIGGER reject_purge BEFORE DELETE ON states
                  BEGIN SELECT RAISE(ABORT, 'scratch unavailable'); END;
            ",
            )
            .expect("reject purge");
    }
    conn.execute("DELETE FROM threads WHERE id='a'", [])
        .expect("delete");
    db.forget_deleted_runtime_evidence(&conn);
    assert!(db.drain_states(&conn, false).is_err());
    db.pending_states
        .lock()
        .expect("queue")
        .overflow
        .as_ref()
        .expect("scratch retained")
        .execute_batch("DROP TRIGGER reject_purge")
        .expect("restore scratch");
    db.drain_states(&conn, true).expect("retry purge and drain");
    let status: String = conn
        .query_row("SELECT status FROM threads WHERE id='b'", [], |row| {
            row.get(0)
        })
        .expect("status");
    assert_eq!(status, "working");
    drop(conn);
    db.clean_shutdown();
}

#[test]
fn startup_recovery_projects_scoped_errors_and_preserves_stop_intent() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,interrupted_turn)
              VALUES ('active','p','test','test','{}','working','working','2026-01-01','2026-01-01',NULL),
                     ('blocked','p','test','test','{}','working','working','2026-01-01','2026-01-01',NULL),
                     ('stopped','p','test','test','{}','working','working','2026-01-01','2026-01-01','stopped'),
                     ('failed','p','test','test','{}','error','error','2026-01-01','2026-01-01',NULL);
        ").expect("seed");
    db.reconcile_startup_threads(
        &HashSet::from(["blocked".to_owned(), "stopped".to_owned()]),
        true,
    )
    .expect("reconcile");
    let read = |id| {
        db.execute_op("read_thread", &json!({"id":id}))
            .expect("read")
    };
    let active = read("active");
    assert_eq!(active["status"], "inactive");
    assert_eq!(active["attention"], "none");
    assert_eq!(active["interruptedTurn"], "restart");
    assert_eq!(active["updatedAt"], "2026-01-01");
    let blocked = read("blocked");
    assert_eq!(blocked["status"], "error");
    assert_eq!(blocked["attention"], "error");
    assert_eq!(
        blocked["errorMessage"],
        poracode_hostdb_writer::writer::EXECUTION_CUSTODY_ERROR
    );
    assert_eq!(blocked["interruptedTurn"], "restart");
    assert!(read("stopped")["interruptedTurn"].is_null());
    let intent: String = db
        .lock()
        .query_row(
            "SELECT interrupted_turn FROM threads WHERE id='stopped'",
            [],
            |row| row.get(0),
        )
        .expect("private stop intent");
    assert_eq!(intent, "stopped");
    db.reconcile_startup_threads(&HashSet::new(), false)
        .expect("direct");
    assert_eq!(read("blocked")["status"], "error");
    db.reconcile_startup_threads(&HashSet::new(), true)
        .expect("released");
    assert_eq!(read("blocked")["status"], "inactive");
    assert_eq!(read("blocked")["interruptedTurn"], "restart");
    assert_eq!(read("failed")["status"], "error");
    let stopped = read("stopped");
    assert_eq!(stopped["status"], "inactive");
    assert!(stopped["interruptedTurn"].is_null());
}

#[test]
fn startup_recovery_closes_requests_whose_agent_died_with_the_host() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at,interrupted_turn)
              VALUES ('asking','p','test','test','{}','needs_approval','needs_approval','2026-01-01','2026-01-01',NULL),
                     ('blocked','p','test','test','{}','needs_approval','needs_approval','2026-01-01','2026-01-01',NULL),
                     ('older','p','test','test','{}','inactive','none','2026-01-01','2026-01-01','restart');
            INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload)
              VALUES ('asking','pending_request:r1',1,'pending_request','started','{}'),
                     ('asking','tool',2,'command_execution','updated','{}'),
                     ('blocked','pending_request:r2',1,'pending_request','started','{}'),
                     ('older','pending_request:r3',1,'pending_request','started','{}');
        ").expect("seed");
    let state = |thread: &str, item: &str| -> String {
        db.lock()
            .query_row(
                "SELECT state FROM thread_runtime_items WHERE thread_id = ?1 AND item_id = ?2",
                [thread, item],
                |row| row.get(0),
            )
            .expect("item")
    };
    db.reconcile_startup_threads(&HashSet::from(["blocked".to_owned()]), true)
        .expect("reconcile");
    assert_eq!(state("asking", "pending_request:r1"), "completed");
    assert_eq!(state("asking", "tool"), "updated");
    // Left behind by a version that did not close it.
    assert_eq!(state("older", "pending_request:r3"), "completed");
    // Its agent may still be alive, so its request stays answerable.
    assert_eq!(state("blocked", "pending_request:r2"), "started");
    db.reconcile_startup_threads(&HashSet::new(), true)
        .expect("released");
    assert_eq!(state("blocked", "pending_request:r2"), "completed");
}

#[test]
fn bounded_history_flushes_pending_thread_status() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    db.pending_states
        .lock()
        .expect("queue")
        .spill(&json!({"threadId":"t","status":"working","attention":"none"}))
        .expect("spill");
    db.execute_op("read_bounded_history_items", &json!({
        "input": {"threadId":"t","limit":10},
        "compactDetails": true, "deferFileChangeBodies": true,
        "caps": {"maxWireBytes": 33554432, "maxDecodeBytes": 67108864, "softPackWireBytes": 524288}
    })).expect("bounded history");
    let status: String = db
        .lock()
        .query_row("SELECT status FROM threads WHERE id='t'", [], |row| {
            row.get(0)
        })
        .expect("status");
    assert_eq!(status, "working");
    db.clean_shutdown();
}

#[test]
fn fork_uses_pending_source_configuration() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,presentation_mode,created_at,updated_at)
              VALUES ('source','p','source','test','{}','inactive','none','gui','2026-01-01','2026-01-01');
            INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
              VALUES ('source','reply',1,'assistant_message','completed','{}','{}');
            INSERT INTO thread_completed_turns(thread_id,idx,started_at,ended_at,anchor_item_id)
              VALUES ('source',0,'2026-01-01','2026-01-01','reply');
        ").expect("seed");
    db.pending_states.lock().expect("queue")
        .spill(&json!({"threadId":"source","status":"idle","attention":"none","config":{"model":"new"}}))
        .expect("spill");
    let fork = db
        .fork_thread("fork", "source", "fork", None, 1, &EventBus::new())
        .expect("fork");
    assert_eq!(fork["config"]["model"], "new");
    db.clean_shutdown();
}

#[test]
fn a_fork_takes_the_settled_prefix_of_an_idle_chat_with_its_own_files() {
    let dir = tempfile::tempdir().expect("fixture");
    let stored = dir.path().join("stored");
    std::fs::create_dir(&stored).expect("data folder");
    // Stored paths are spelled the way the host was started, here through a link.
    #[cfg(unix)]
    let data = {
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&stored, &link).expect("linked data folder");
        link
    };
    #[cfg(not(unix))]
    let data = stored;
    let db = EmbeddedDb::open(&data.join("host.sqlite")).expect("open");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,presentation_mode,created_at,updated_at)
              VALUES ('source','p','Source','test','{}','working','none','gui','2026-01-01','2026-01-01');
        ").expect("seed");
    let attached = data.join("attachments").join("source");
    std::fs::create_dir_all(&attached).expect("folder");
    let image = attached.join("shot.png");
    std::fs::write(&image, b"pixels").expect("image");
    let item = |id: &str, kind: &str, payload: Value, parent: Option<&str>| {
        let mut item =
            json!({"id":id,"type":kind,"state":"completed","payload":payload,"streams":{}});
        if let Some(parent) = parent {
            item["parentItemId"] = json!(parent);
        }
        item
    };
    db.execute_op(
        "replace_thread_runtime_items",
        &json!({"threadId":"source","items":[
            item("ask", "user_message", json!({"content":[
                {"kind":"image","path":image,"dataUrl":"poracode-local://local/old"},
                {"kind":"file","path":"/elsewhere/notes.md"},
            ]}), None),
            item("goal", "goal", json!({"objective":"ship"}), None),
            item("agent", "tool_call", json!({}), None),
            item("approval", "pending_request", json!({}), None),
            item("under-approval", "tool_call", json!({}), Some("approval")),
            item("busy", "command_execution", json!({"status":"running"}), None),
            item("done", "assistant_message", json!({}), None),
            item("next", "user_message", json!({}), None),
            item("late", "tool_call", json!({}), Some("agent")),
            item("later", "assistant_message", json!({}), None),
        ]}),
    )
    .expect("items");
    db.execute_op(
        "replace_thread_completed_turns",
        &json!({"threadId":"source","turns":[
            {"startedAt":"2026-01-01","endedAt":"2026-01-01","anchorItemId":"done"},
            {"startedAt":"2026-01-02","endedAt":"2026-01-02","anchorItemId":"later"},
        ]}),
    )
    .expect("turns");
    let fork = |id: &str, through: Option<&str>| {
        db.fork_thread(id, "source", "Fork", through, 1, &EventBus::new())
    };
    let refused = |result: Result<Value, super::ForkThreadError>| match result {
        Err(super::ForkThreadError::Invalid(message)) => message,
        other => panic!("expected a refusal: {other:?}"),
    };
    assert_eq!(
        refused(fork("busy-fork", None)),
        "Wait for the source conversation to finish before forking."
    );
    db.lock()
        .execute("UPDATE threads SET status='idle'", [])
        .expect("idle");
    assert_eq!(
        refused(fork("mid-turn", Some("agent"))),
        "Choose a completed turn to fork from."
    );

    let stored = fork("fork", Some("done")).expect("fork");
    assert_eq!(stored["forkedFrom"]["inheritedTurnCount"], 1);
    let items = db
        .execute_op("read_thread_runtime_items", &json!({"threadId":"fork"}))
        .expect("items");
    let ids: Vec<&str> = items
        .as_array()
        .expect("list")
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    // A sub-agent's late row belongs to the call inside the prefix.
    assert_eq!(ids, ["ask", "agent", "done", "late"]);
    let content = &items[0]["payload"]["content"];
    let copy = std::path::PathBuf::from(content[0]["path"].as_str().expect("copy"));
    assert_eq!(
        copy.parent(),
        Some(data.join("attachments").join("fork").as_path())
    );
    assert_eq!(std::fs::read(&copy).expect("copied"), b"pixels");
    assert_ne!(content[0]["dataUrl"], "poracode-local://local/old");
    assert_eq!(content[1]["path"], "/elsewhere/notes.md");

    assert_eq!(
        fork("whole", None).expect("fork")["forkedFrom"]["inheritedTurnCount"],
        2
    );
}

#[test]
fn deleting_chats_removes_their_attachment_folders() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    let root = dir.path().join("attachments");
    let folder = |name: &str| {
        let path = root.join(name);
        std::fs::create_dir_all(&path).expect("folder");
        std::fs::write(path.join("shot.png"), b"pixels").expect("file");
        path
    };
    let thread = |id: &str, project: &str, forked: &str| {
        format!(
            "INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,forked_from,created_at,updated_at)
               VALUES ('{id}','{project}','t','test','{{}}','inactive','none',{forked},'2026-01-01','2026-01-01');"
        )
    };
    db.lock()
        .execute_batch(&format!(
            "INSERT INTO projects(id,name,location_kind,location_path,created_at)
               VALUES ('p','test','posix','/tmp','2026-01-01'),('q','other','posix','/tmp/q','2026-01-01');
             {}{}{}{}{}",
            thread("first-thread-0001", "p", "NULL"),
            thread("shared-prefix-a", "p", "NULL"),
            thread("shared-prefix-b", "p", "NULL"),
            thread("imported-thread-full-id", "q", "NULL"),
            thread("a-fork-of-something", "q", "'{}'"),
        ))
        .expect("seed");
    let borrowed = folder("gone-source");
    db.execute_op(
        "replace_thread_runtime_items",
        &json!({"threadId":"a-fork-of-something","items":[{"id":"ask","type":"user_message",
            "state":"completed","streams":{},
            "payload":{"content":[{"kind":"image","path":borrowed.join("shot.png")}]}}]}),
    )
    .expect("items");
    let orphan = folder("long-deleted");
    let staged = folder("draft-123");
    let first = folder("first-thread");
    let shared = folder("shared-prefi");
    let imported = folder("imported-thread-full-id");
    folder(".reclaim-trash-v1/left-over");
    std::fs::write(root.join("content-addressed"), b"file").expect("file");

    db.manage_attachments(root.clone());
    assert!(!orphan.exists());
    for kept in [&borrowed, &staged, &first, &shared, &imported] {
        assert!(kept.exists(), "{}", kept.display());
    }
    assert!(root.join("content-addressed").exists());

    let events = EventBus::new();
    db.delete_thread("first-thread-0001", &events)
        .expect("delete");
    assert!(!first.exists());
    // Another chat's folder has the same truncated name.
    db.delete_thread("shared-prefix-a", &events)
        .expect("delete");
    assert!(shared.exists());
    db.execute_op(
        "delete_thread_reviewed",
        &json!({"threadId":"shared-prefix-b"}),
    )
    .expect("delete");
    assert!(!shared.exists());
    db.delete_project("q", &events).expect("delete project");
    assert!(!imported.exists());
    assert!(staged.exists());

    let trash = root.join(".reclaim-trash-v1");
    for _ in 0..200 {
        if std::fs::read_dir(&trash).expect("trash").next().is_none() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(std::fs::read_dir(&trash).expect("trash").next().is_none());
    db.clean_shutdown();
}

#[test]
fn status_queue_does_not_replay_deleted_thread_on_recreation() {
    let dir = tempfile::tempdir().expect("fixture");
    let db = EmbeddedDb::open(&dir.path().join("host.sqlite")).expect("open");
    let conn = db.lock();
    conn.execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('b','p','b','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    {
        let mut pending = db.pending_states.lock().expect("queue");
        for id in ["a", "b"] {
            pending
                .spill(&json!({"threadId":id,"status":"working","attention":"none"}))
                .expect("spill");
        }
    }
    db.forget_deleted_runtime_evidence(&conn);
    conn.execute_batch("
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('a','p','new','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("recreate");
    db.drain_states(&conn, false)
        .expect("recover remaining states");
    let active: String = conn
        .query_row(
            "SELECT group_concat(id) FROM threads WHERE status='working'",
            [],
            |row| row.get(0),
        )
        .expect("active");
    assert_eq!(active, "b");
    drop(conn);
    db.clean_shutdown();
}

#[test]
fn status_queue_preserves_final_state_when_full() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    let external = Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    for i in 0..256 {
        db.persist_thread_state_event(&json!({
            "threadId":"t", "status":"working", "attention":"none",
            "updatedAt":format!("2040-01-01T00:00:00.{i:03}Z")
        }))
        .expect("enqueue");
    }
    db.persist_thread_state_event(&json!({
        "threadId":"t", "status":"error", "attention":"error", "errorMessage":"failed"
    }))
    .expect("enqueue final status");
    external.execute_batch("COMMIT").expect("release lock");
    db.clean_shutdown();
    drop(db);
    let reopened = EmbeddedDb::open(&path).expect("reopen");
    let state: (String, String, Option<String>, Option<String>) = reopened
        .lock()
        .query_row(
            "SELECT status, attention, error_message, last_turn_ended_at FROM threads WHERE id='t'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .expect("read state");
    assert_eq!(
        (state.0.as_str(), state.1.as_str(), state.2.as_deref()),
        ("error", "error", Some("failed"))
    );
    assert!(state.3.is_some());
    reopened.clean_shutdown();
}

#[test]
fn status_queue_preserves_order_across_a_long_writer_lock() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    let external = Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    let start = std::time::Instant::now();
    for status in ["working", "error"] {
        assert!(
            db.persist_thread_state_event(&json!({
                "threadId":"t","status":status,"attention":"none","errorMessage":"failed"
            }))
            .expect("enqueue")
        );
    }
    assert!(db.thread_exists("t"));
    assert!(start.elapsed() < std::time::Duration::from_secs(1));
    std::thread::sleep(DB_BUSY_TIMEOUT + std::time::Duration::from_millis(100));
    external.execute_batch("COMMIT").expect("release lock");
    // Use the independent connection so this read cannot trigger a retry.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let restored: bool = external.query_row(
            "SELECT status='error' AND error_message='failed' AND last_turn_ended_at IS NOT NULL FROM threads WHERE id='t'",
            [], |row| row.get(0)
        ).expect("read");
        if restored {
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    db.clean_shutdown();
}

#[test]
fn a_passing_lock_does_not_cost_runtime_history() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = EmbeddedDb::open(&path).expect("open");
    let bus = EventBus::new();
    db.arm_runtime_persistence_epoch().expect("arm");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    // Longer than one 250 ms lock wait, shorter than the retries cover.
    let hold = || {
        let external = Connection::open(&path).expect("external");
        external.execute_batch("BEGIN IMMEDIATE").expect("lock");
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(600));
            external.execute_batch("ROLLBACK").expect("unlock");
        })
    };
    let writer = hold();
    db.touch_runtime_thread("t")
        .expect("admitted after the lock");
    writer.join().expect("writer");
    let writer = hold();
    let events = [
        json!({"type":"item.started","itemId":"item","itemType":"assistant_message",
        "payload":{"text":"kept"}}),
    ];
    assert_eq!(
        db.apply_thread_runtime_events("t", &events, &bus),
        Ok(Some(1))
    );
    writer.join().expect("writer");
    assert_eq!(bus.current_seq(), 1);
    assert!(
        db.read_runtime_gap_and_notice("t")
            .expect("gap")
            .0
            .is_none()
    );
}

#[test]
fn runtime_write_retries_end_on_a_slow_machine() {
    let ms = std::time::Duration::from_millis;
    let mut retries = RuntimeWriteRetries::new();
    assert_eq!(retries.after(ms(250)), Some(ms(50)));
    assert_eq!(retries.after(ms(1_499)), Some(ms(100)));
    assert_eq!(retries.after(ms(1_500)), None);
}

#[test]
fn initial_runtime_touch_under_external_lock_is_bounded() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = EmbeddedDb::open(&path).expect("open");
    db.arm_runtime_persistence_epoch().expect("arm");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    let external = Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    let start = std::time::Instant::now();
    assert!(db.touch_runtime_thread("t").is_err());
    assert!(start.elapsed() < std::time::Duration::from_secs(3));
    assert_eq!(
        db.lock()
            .pragma_query_value(None, "busy_timeout", |row| row.get::<_, i64>(0))
            .expect("timeout"),
        5000
    );
    external.execute_batch("ROLLBACK").expect("unlock");
    db.touch_runtime_thread("t").expect("retry touch");
    assert_eq!(
        db.lock()
            .pragma_query_value(None, "busy_timeout", |row| row.get::<_, i64>(0))
            .expect("timeout"),
        5000
    );
}
#[test]
fn initial_runtime_write_under_external_lock_is_bounded() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = EmbeddedDb::open(&path).expect("open");
    let bus = EventBus::new();
    db.arm_runtime_persistence_epoch().expect("arm");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    db.touch_runtime_thread("t").expect("touch");
    let external = Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
    let start = std::time::Instant::now();
    assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
    assert!(start.elapsed() < std::time::Duration::from_secs(3));
    assert_eq!(
        db.lock()
            .pragma_query_value(None, "busy_timeout", |row| row.get::<_, i64>(0))
            .expect("timeout"),
        5000
    );
    external.execute_batch("ROLLBACK").expect("unlock");
    assert!(db.apply_thread_runtime_events("t", &events, &bus).is_err());
    let gap = db
        .read_runtime_gap_and_notice("t")
        .expect("read gap")
        .0
        .expect("gap");
    assert_eq!(gap["refusedEvents"], 2);
}

#[test]
fn external_writer_lock_preserves_parallel_refusal_counts_and_deletion() {
    let dir = tempfile::tempdir().expect("lock fixture");
    let path = dir.path().join("host.sqlite");
    let db = std::sync::Arc::new(EmbeddedDb::open(&path).expect("open"));
    let bus = std::sync::Arc::new(EventBus::new());
    db.arm_runtime_persistence_epoch().expect("arm");
    {
        let conn = db.lock();
        conn.execute_batch(
            "INSERT INTO projects(id,name,location_kind,location_path,created_at)
                VALUES ('p','test','posix','/tmp','2026-01-01');",
        )
        .expect("project");
        for i in 0..32 {
            conn.execute("INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                    VALUES (?1,'p','test','test','{}','inactive','none','2026-01-01','2026-01-01')",
                [format!("t{i}")]).expect("thread");
        }
    }
    let external = rusqlite::Connection::open(&path).expect("external connection");
    external
        .execute_batch("BEGIN IMMEDIATE")
        .expect("lock writer");
    let events = [json!({"type":"content.delta","itemId":"item","stream":"assistant_text"})];
    let start = std::time::Instant::now();
    for i in 0..32 {
        assert!(
            db.record_runtime_admission_failure(&format!("t{i}"), &events, &bus)
                .is_err()
        );
        if i == 0 {
            eprintln!(
                "first refusal under external writer lock: {:?}",
                start.elapsed()
            );
        }
        assert!(start.elapsed() < std::time::Duration::from_secs(1));
    }
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(32));
    std::thread::scope(|scope| {
        for i in 0..32 {
            let db = &db;
            let bus = &bus;
            let barrier = &barrier;
            let events = &events;
            scope.spawn(move || {
                let id = format!("t{i}");
                barrier.wait();
                for _ in 0..3 {
                    assert!(db.apply_thread_runtime_events(&id, events, bus).is_err());
                }
                assert!(
                    db.record_runtime_admission_failure(&id, events, bus)
                        .is_err()
                );
            });
        }
    });
    assert_eq!(bus.current_seq(), 0);
    assert_eq!(db.runtime.lock().expect("runtime").pending.len(), 32);
    let start = std::time::Instant::now();
    assert!(db.read_runtime_gap_and_notice("t1").is_err());
    assert!(db.read_runtime_gap_ack_inputs("t2").is_err());
    assert!(start.elapsed() < DB_BUSY_TIMEOUT);
    let timeout: i64 = db
        .lock()
        .pragma_query_value(None, "busy_timeout", |row| row.get(0))
        .expect("busy timeout");
    assert_eq!(timeout, 5000);
    external.execute_batch("ROLLBACK").expect("release writer");
    assert!(
        db.persist_thread_state_event(&json!({
            "threadId":"t1","status":"error","attention":"error"
        }))
        .expect("persist failure state")
    );
    // Check the durable row independently, before a history read can retry it.
    let refused: i64 = external
        .query_row(
            "SELECT refused_events FROM thread_runtime_gaps WHERE thread_id=?",
            ["t1"],
            |row| row.get(0),
        )
        .expect("persisted on error transition");
    assert_eq!(refused, 5);
    assert!(db.delete_thread("t0", &bus).expect("delete"));
    let bytes = 5 * serde_json::to_vec(&events).expect("json").len();
    for i in 1..32 {
        let gap = db
            .read_runtime_gap_and_notice(&format!("t{i}"))
            .expect("recover")
            .0
            .expect("gap");
        assert_eq!(gap["refusedEvents"], 5);
        assert_eq!(gap["refusedBytes"], bytes);
    }
    assert!(db.runtime.lock().expect("runtime").pending.is_empty());
    assert!(
        db.read_runtime_gap_and_notice("t0")
            .expect("deleted")
            .0
            .is_none()
    );
    db.clean_shutdown();
}

#[test]
fn large_read_shrinks_sqlite_memory_without_error() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open embedded db");
    let bus = EventBus::new();
    db.upsert_project(
        &json!({
            "id": "p-large",
            "name": "Large",
            "location": { "kind": "posix", "path": "/tmp/p-large" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("project");
    db.upsert_thread(
        &json!({
            "id": "t-large",
            "projectId": "p-large",
            "title": "Large thread",
            "agentKind": "claude",
            "config": { "model": "m" },
            "status": "inactive",
            "attention": "none",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("thread");

    let large_text = "a".repeat(160_000);
    let events = vec![
        json!({
            "type": "item.started",
            "itemId": "item-1",
            "itemType": "assistant_message",
            "payload": { "text": &large_text }
        }),
        json!({
            "type": "item.completed",
            "itemId": "item-1",
            "itemType": "assistant_message",
            "payload": { "text": &large_text }
        }),
        json!({
            "type": "item.started",
            "itemId": "item-2",
            "itemType": "assistant_message",
            "payload": { "text": &large_text }
        }),
        json!({
            "type": "item.completed",
            "itemId": "item-2",
            "itemType": "assistant_message",
            "payload": { "text": &large_text }
        }),
    ];
    db.apply_thread_runtime_events("t-large", &events, &bus)
        .expect("apply large events");

    let history = db
        .thread_history("t-large")
        .expect("history")
        .expect("present");
    assert_eq!(history["items"].as_array().map(Vec::len), Some(2));
    let page = db
        .thread_history_items_page("t-large", 10, None, None)
        .expect("page")
        .expect("present");
    assert_eq!(page["items"].as_array().map(Vec::len), Some(2));
    let first = db
        .thread_history_items_page("t-large", 1, None, None)
        .expect("first page")
        .expect("present");
    assert_eq!(first["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(first["hasMore"], true);
    let before = first["nextCursor"].as_i64().expect("cursor");
    let second = db
        .thread_history_items_page("t-large", 1, Some(before), None)
        .expect("second page")
        .expect("present");
    assert_eq!(second["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(second["hasMore"], false);
    assert_eq!(second["nextCursor"], Value::Null);
    db.clean_shutdown();
}

#[test]
fn history_page_does_not_materialize_the_extra_row() {
    let conn = Connection::open_in_memory().expect("connection");
    let (rows, bytes, has_more) = query_page_with_bytes(
        &conn,
        "SELECT 'small' AS payload UNION ALL SELECT zeroblob(1000000)",
        &[],
        1,
    )
    .expect("page");
    assert_eq!(rows, vec![json!({"payload": "small"})]);
    assert_eq!(bytes, "payload".len() + "small".len());
    assert!(has_more);
}

#[test]
fn deleting_a_chat_keeps_its_unread_notes_only_when_the_user_asked() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open");
    let events = EventBus::new();
    db.upsert_project(
        &json!({"id":"p","name":"P","location":{"kind":"posix","path":"/tmp/p"}}),
        0,
        &events,
    )
    .expect("project");
    let chat = |id: &str| {
        db.upsert_thread(
            &json!({
                "id": id, "projectId": "p", "title": "T", "agentKind": "codex", "config": {},
                "status": "idle", "attention": "none",
                "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("thread");
        db.execute_op(
            "replace_thread_runtime_items",
            &json!({"threadId": id, "items": [{
                "id": format!("{id}-u"), "position": 1, "type": "user_message",
                "state": "completed", "payload": {"text": "Always run the formatter first"}
            }]}),
        )
        .expect("item");
    };
    let spooled = || {
        db.execute_op("read_memory_spool", &json!({}))
            .expect("spool")
            .as_array()
            .expect("rows")
            .iter()
            .map(|row| row["threadId"].as_str().expect("thread").to_owned())
            .collect::<Vec<_>>()
    };
    let settings = |memory: serde_json::Value| {
        db.update_shared_settings(&json!({ "memory": memory }), None, &events)
            .expect("settings");
    };

    chat("off");
    db.delete_thread("off", &events).expect("delete");
    for policy in ["never", "lifecycle"] {
        settings(json!({"enabled": true, "deletePolicy": policy}));
        chat(policy);
        db.delete_thread(policy, &events).expect("delete");
    }
    assert!(spooled().is_empty());

    // `spool` is the schema default.
    settings(json!({"enabled": true}));
    chat("single");
    db.delete_thread("single", &events).expect("delete");
    chat("reviewed");
    db.execute_op("delete_thread_reviewed", &json!({"threadId": "reviewed"}))
        .expect("delete");
    chat("with-project");
    db.delete_project("p", &events).expect("delete");
    assert_eq!(spooled(), ["single", "reviewed", "with-project"]);
}

#[test]
fn a_forced_exit_saves_queued_states_and_keeps_crash_evidence() {
    let dir = tempfile::tempdir().expect("fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open"));
    let epoch = db.arm_runtime_persistence_epoch().expect("arm");
    db.lock().execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
    let external = rusqlite::Connection::open(&path).expect("external");
    external.execute_batch("BEGIN IMMEDIATE").expect("lock");
    db.persist_thread_state_event(
        &json!({"threadId":"t","status":"error","attention":"error","updatedAt":"2040-01-01"}),
    )
    .expect("defer");
    external.execute_batch("ROLLBACK").expect("release");

    db.flush_pending_writes();

    let stored: (String, i64, i64) = external
        .query_row(
            "SELECT status, epoch, armed FROM threads, runtime_persistence_epoch WHERE threads.id='t'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("stored");
    assert_eq!(stored, ("error".to_owned(), epoch, 1));
}
