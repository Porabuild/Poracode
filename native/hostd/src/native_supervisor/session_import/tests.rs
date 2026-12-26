use std::time::Duration;

use super::*;

const CLAUDE_ID: &str = "9f1c6b22-0000-4000-8000-000000000001";
const PARENT_ID: &str = "019a0bc7-6665-7473-bad7-4d7866c20dea";
const FORK_ID: &str = "019a0bc7-7777-7473-bad7-4d7866c20dea";

fn support(kind: &str) -> &'static SessionImportSupport {
    session_import_support()
        .iter()
        .find(|support| support.kind == kind)
        .expect("support")
}

fn store(kind: &str, account_dir: &Path) -> ImportStore {
    ImportStore {
        agent_kind: kind.to_owned(),
        support: support(kind.split(':').next().unwrap_or(kind)),
        account_dir: account_dir.to_path_buf(),
    }
}

/// Writes a JSON Lines file, `age` minutes old.
fn write_lines(path: &Path, age: u64, lines: &[Value]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
    fs::write(path, text).unwrap();
    let modified = SystemTime::now() - Duration::from_secs(age * 60 + 60);
    fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
}

fn claude_user(content: &str, cwd: &str) -> Value {
    json!({"type":"user","cwd":cwd,"timestamp":"2026-09-20T05:00:00.000Z",
        "message":{"role":"user","content":content}})
}

fn claude_log(account: &Path, name: &str, age: u64, lines: &[Value]) -> PathBuf {
    let path = account.join("projects").join("-repo").join(name);
    write_lines(&path, age, lines);
    path
}

fn rollout(home: &Path, stamp: &str, id: &str, age: u64, meta: Value, turns: &[Value]) -> PathBuf {
    let path = home
        .join("sessions/2026/09/29")
        .join(format!("rollout-{stamp}-{id}.jsonl"));
    let mut lines = vec![json!({"type":"session_meta","payload":meta})];
    lines.extend_from_slice(turns);
    write_lines(&path, age, &lines);
    path
}

fn codex_message(role: &str, text: &str) -> Value {
    let kind = if role == "user" {
        "input_text"
    } else {
        "output_text"
    };
    json!({"type":"response_item",
        "payload":{"type":"message","role":role,"content":[{"type":kind,"text":text}]}})
}

fn list(stores: &[ImportStore], params: Value) -> Value {
    SessionImportScanner::default().list(stores, &params)
}

fn ids(result: &Value) -> Vec<String> {
    result["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|session| session["providerSessionId"].as_str().unwrap().to_owned())
        .collect()
}

/// The texts an import replays, in order, with their role.
fn imported(stores: &[ImportStore], kind: &str, path: &Path, id: &str) -> Vec<(String, String)> {
    let (count, events) = import_events(
        stores,
        &json!({"threadId":"t","agentKind":kind,"path":path,"providerSessionId":id}),
    )
    .expect("import");
    let messages: Vec<(String, String)> = events
        .iter()
        .filter_map(|event| {
            if event["itemType"] == "user_message" {
                let text = event["payload"]["content"][0]["text"].as_str()?;
                Some(("user".to_owned(), text.to_owned()))
            } else {
                let text = event["delta"].as_str()?;
                Some(("assistant".to_owned(), text.to_owned()))
            }
        })
        .collect();
    assert_eq!(count, messages.len());
    messages
}

fn turns(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(role, text)| ((*role).to_owned(), (*text).to_owned()))
        .collect()
}

#[test]
fn claude_import_keeps_only_what_the_user_saw() {
    let dir = tempfile::tempdir().unwrap();
    let path = claude_log(
        dir.path(),
        &format!("{CLAUDE_ID}.jsonl"),
        0,
        &[
            json!({"type":"file-history-snapshot","cwd":"/elsewhere"}),
            claude_user(
                "<system-reminder>injected</system-reminder>[Request interrupted by user]",
                "/repo",
            ),
            json!({"type":"user","isMeta":true,"message":{"content":"<command-name>/clear</command-name>"}}),
            claude_user("fix <b> the bug", "/repo"),
            json!({"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-8","content":[
                {"type":"thinking","thinking":"hidden"},
                {"type":"text","text":"on it"},
                {"type":"tool_use","id":"toolu_1","name":"Read","input":{}}]}}),
            json!({"type":"user","isSidechain":true,"message":{"content":"sub-agent chatter"}}),
            json!({"type":"custom-title","customTitle":"Bug hunt"}),
        ],
    );
    claude_log(
        dir.path(),
        "agent-a1b2.jsonl",
        0,
        &[claude_user("task", "/repo")],
    );
    claude_log(
        dir.path(),
        "sidechain.jsonl",
        0,
        &[json!({"type":"user","isSidechain":true,"message":{"content":"delegated"}})],
    );
    let stores = [store("claude", dir.path())];

    let result = list(&stores, json!({}));

    assert_eq!(ids(&result), [CLAUDE_ID]);
    let session = &result["sessions"][0];
    assert_eq!(session["cwd"], "/repo");
    assert_eq!(session["model"], "claude-opus-4-8");
    assert_eq!(session["preview"], "fix <b> the bug");
    assert_eq!(session["title"], "Bug hunt");
    assert_eq!(session["startedAt"], "2026-09-20T05:00:00.000Z");
    assert_eq!(
        imported(&stores, "claude", &path, CLAUDE_ID),
        turns(&[("user", "fix <b> the bug"), ("assistant", "on it")])
    );
}

#[test]
fn codex_import_reads_rollouts_by_their_session_meta() {
    let home = tempfile::tempdir().unwrap();
    rollout(
        home.path(),
        "2026-09-29T01-00-00",
        PARENT_ID,
        3,
        json!({"id":PARENT_ID,"cwd":"/repo"}),
        &[codex_message(
            "user",
            "<environment_context>cwd</environment_context>\n# AGENTS.md instructions for /repo\nparent prompt",
        )],
    );
    let fork = rollout(
        home.path(),
        "2026-09-29T02-00-00",
        FORK_ID,
        2,
        json!({"id":FORK_ID,"session_id":PARENT_ID,"cwd":"/repo"}),
        &[
            json!({"type":"turn_context","payload":{"model":"gpt-5.4"}}),
            codex_message("user", "fork prompt"),
            codex_message("assistant", "fork answer"),
        ],
    );
    for (n, meta) in [
        json!({"id":"sub","source":{"subagent":"review"}}),
        json!({"id":"exec","source":"exec"}),
        json!({"id":"tool","originator":"codex_exec"}),
    ]
    .into_iter()
    .enumerate()
    {
        let id = meta["id"].as_str().unwrap().to_owned();
        let stamp = format!("2026-09-29T0{}-00-00", n + 3);
        rollout(
            home.path(),
            &stamp,
            &id,
            1,
            meta,
            &[codex_message("user", "x")],
        );
    }
    write_lines(
        &home.path().join("session_index.jsonl"),
        0,
        &[json!({"id":PARENT_ID,"thread_name":"Named thread","updated_at":"2026-09-29T06:00:00Z"})],
    );
    let stores = [store("codex", home.path())];

    let result = list(&stores, json!({}));

    assert_eq!(ids(&result), [FORK_ID, PARENT_ID]);
    assert_eq!(result["sessions"][0]["model"], "gpt-5.4");
    assert_eq!(result["sessions"][1]["title"], "Named thread");
    assert_eq!(result["sessions"][1]["preview"], "parent prompt");
    assert_eq!(result["sessions"][1]["cwd"], "/repo");
    assert_eq!(
        imported(&stores, "codex", &fork, FORK_ID),
        turns(&[("user", "fork prompt"), ("assistant", "fork answer")])
    );
}

#[test]
fn gemini_import_replays_jsonl_edits_and_reads_legacy_documents() {
    let dir = tempfile::tempdir().unwrap();
    let chats = dir.path().join("tmp/abcdef/chats");
    let jsonl = chats.join("session-2026-05-02-abcdef.jsonl");
    write_lines(
        &jsonl,
        0,
        &[
            json!({"sessionId":"jsonl-id","startTime":"2026-05-02T09:00:00.000Z","directories":["/workspace/app"]}),
            json!({"id":"u1","type":"user","content":"First question"}),
            json!({"id":"g1","type":"gemini","model":"gemini-3.8-flash","content":"Initial answer"}),
            json!({"id":"u2","type":"user","content":"Temporary prompt"}),
            json!({"$rewindTo":"u2"}),
            json!({"$patch":{"updates":[{"id":"g1","content":"Updated answer"}]}}),
            json!({"id":"u3","type":"user","content":"Follow-up"}),
            json!({"id":"g2","type":"gemini","content":[{"text":"Final"},{"text":"reply"}]}),
            json!({"$set":{"summary":"App debugging"}}),
        ],
    );
    let legacy = dir.path().join("tmp/legacy/chats/session-old.json");
    write_lines(
        &legacy,
        1,
        &[
            json!({"sessionId":"json-id","summary":"Refactor router","messages":[
            {"id":"m1","type":"user","content":[{"text":"Inspect the router"}]},
            {"id":"m2","type":"gemini","content":"Two routes."},
            {"id":"m3","type":"info","content":"Model switched"}]}),
        ],
    );
    fs::write(dir.path().join("tmp/legacy/.project_root"), "/repo/proj\n").unwrap();
    write_lines(
        &chats.join("session-subagent.jsonl"),
        0,
        &[
            json!({"sessionId":"sub","kind":"subagent"}),
            json!({"id":"u1","type":"user","content":"Subagent task"}),
        ],
    );
    let stores = [store("gemini", dir.path())];

    let result = list(&stores, json!({}));

    assert_eq!(ids(&result), ["jsonl-id", "json-id"]);
    assert_eq!(result["sessions"][0]["title"], "App debugging");
    assert_eq!(result["sessions"][0]["cwd"], "/workspace/app");
    assert_eq!(result["sessions"][0]["model"], "gemini-3.8-flash");
    assert_eq!(result["sessions"][1]["cwd"], "/repo/proj");
    assert_eq!(
        imported(&stores, "gemini", &jsonl, "jsonl-id"),
        turns(&[
            ("user", "First question"),
            ("assistant", "Updated answer"),
            ("user", "Follow-up"),
            ("assistant", "Final\nreply"),
        ])
    );
    assert_eq!(
        imported(&stores, "gemini", &legacy, "json-id"),
        turns(&[("user", "Inspect the router"), ("assistant", "Two routes.")])
    );
}

#[test]
fn the_newest_conversations_survive_the_file_bound_and_each_agent_has_its_own_page() {
    let claude = tempfile::tempdir().unwrap();
    for n in 0..300u64 {
        claude_log(
            claude.path(),
            &format!("s{n:03}.jsonl"),
            300 - n,
            &[claude_user("work", "/repo")],
        );
    }
    let codex = tempfile::tempdir().unwrap();
    rollout(
        codex.path(),
        "2026-09-29T01-00-00",
        PARENT_ID,
        1000,
        json!({"id":PARENT_ID}),
        &[codex_message("user", "older")],
    );
    let stores = [store("claude", claude.path()), store("codex", codex.path())];

    let result = list(&stores, json!({}));

    let listed = ids(&result);
    assert_eq!(listed.len(), 201);
    assert_eq!(listed[0], "s299");
    assert_eq!(listed[199], "s100");
    assert_eq!(listed[200], PARENT_ID);
    assert_eq!(result["truncated"], true);
}

#[test]
fn facets_follow_the_other_filter_and_folders_compare_by_path() {
    let claude = tempfile::tempdir().unwrap();
    let existing = claude.path().join("work");
    fs::create_dir(&existing).unwrap();
    let existing = existing.to_str().unwrap();
    claude_log(
        claude.path(),
        "a.jsonl",
        1,
        &[claude_user("Find the violet lantern", existing)],
    );
    claude_log(
        claude.path(),
        "b.jsonl",
        2,
        &[claude_user("two", "/definitely/missing")],
    );
    let other = tempfile::tempdir().unwrap();
    claude_log(
        other.path(),
        "c.jsonl",
        3,
        &[claude_user("three", existing)],
    );
    let stores = [
        store("claude", claude.path()),
        store("claude:work", other.path()),
    ];
    let trailing = format!("{}/", existing.replace('\\', "/"));

    let folder = list(&stores, json!({"agentKind":"claude","cwd":trailing}));
    assert_eq!(ids(&folder), ["a"]);
    assert_eq!(folder["sessions"][0]["cwdExists"], true);
    assert_eq!(
        folder["facets"]["agentKinds"],
        json!(["claude", "claude:work"])
    );
    assert_eq!(folder["facets"]["folders"].as_array().unwrap().len(), 2);

    let missing = list(&stores, json!({"cwd":"/definitely/missing"}));
    assert_eq!(missing["sessions"][0]["cwdExists"], false);
    assert_eq!(missing["facets"]["agentKinds"], json!(["claude"]));

    assert_eq!(ids(&list(&stores, json!({"query":"  VIOLET "}))), ["a"]);
}

#[test]
fn a_scan_reads_within_its_byte_budget_newest_first() {
    let dir = tempfile::tempdir().unwrap();
    for n in 0..3u64 {
        claude_log(
            dir.path(),
            &format!("s{n}.jsonl"),
            3 - n,
            &[claude_user("x", "/repo")],
        );
    }
    let scanner = SessionImportScanner::with_limits(ScanLimits {
        scan_bytes: 1,
        concurrency: 1,
        ..LIMITS
    });
    let stores = [store("claude", dir.path())];

    let first = scanner.list(&stores, &json!({}));
    assert_eq!(ids(&first), ["s2"]);
    assert_eq!(first["truncated"], true);
    // What was read stays cached, so the next scan spends its budget further.
    assert_eq!(ids(&scanner.list(&stores, &json!({}))), ["s2", "s1"]);
}

#[test]
fn an_import_stays_inside_the_agents_store() {
    let dir = tempfile::tempdir().unwrap();
    let path = claude_log(dir.path(), "a.jsonl", 0, &[claude_user("hi", "/repo")]);
    let outside = dir.path().join("outside.jsonl");
    write_lines(&outside, 0, &[claude_user("hi", "/repo")]);
    let stores = [store("claude", dir.path())];
    let import = |kind: &str, path: &Path, id: &str| {
        import_events(
            &stores,
            &json!({"threadId":"t","agentKind":kind,"path":path,"providerSessionId":id}),
        )
        .expect_err("refused")
    };

    assert_eq!(import("claude", &outside, "outside"), UNKNOWN_TRANSCRIPT);
    let climbing = dir.path().join("projects/-repo/../../outside.jsonl");
    assert_eq!(import("claude", &climbing, "outside"), UNKNOWN_TRANSCRIPT);
    assert_eq!(import("claude", &path, "other"), CHANGED_ON_DISK);
    assert_eq!(import("codex", &path, "a"), UNSUPPORTED);
}

#[test]
fn long_messages_are_capped() {
    let (_, events) = replay_events(
        "t",
        ImportedTranscript {
            provider_session_id: None,
            messages: vec![(ImportRole::Assistant, "x".repeat(MAX_MESSAGE_CHARS + 1))],
        },
    );
    assert_eq!(
        events[1]["delta"],
        format!("{}\n\n[…]", "x".repeat(MAX_MESSAGE_CHARS))
    );
}

#[test]
fn saved_profiles_are_listed_from_their_own_homes() {
    let dir = tempfile::tempdir().unwrap();
    let user_home = dir.path().join("user");
    let claude_home = dir.path().join("claude-work");
    let codex_home = dir.path().join("codex-work");
    let gemini_home = dir.path().join("gemini-work");
    claude_log(&claude_home, "work.jsonl", 0, &[claude_user("hi", "/repo")]);
    rollout(
        &codex_home,
        "2026-09-29T01-00-00",
        PARENT_ID,
        1,
        json!({"id":PARENT_ID}),
        &[codex_message("user", "hi")],
    );
    write_lines(
        &gemini_home.join(".gemini/tmp/p/chats/session-1.jsonl"),
        2,
        &[
            json!({"sessionId":"gemini-work-id"}),
            json!({"id":"u1","type":"user","content":"hi"}),
        ],
    );
    let settings = json!({"agentInstances":[
        {"id":"work","driver":"claude","config":{"configDir":claude_home}},
        {"id":"work","driver":"codex","config":{"homeDir":codex_home}},
        {"id":"work","driver":"gemini","config":{"homeDir":gemini_home}},
    ]});

    let stores = import_stores(dir.path(), &settings, &user_home);
    // The base accounts may follow the machine's own variables; only the
    // profile stores are asserted.
    let profiles: Vec<ImportStore> = stores
        .into_iter()
        .filter(|store| store.agent_kind.contains(':'))
        .collect();
    let result = list(&profiles, json!({}));

    assert_eq!(
        result["facets"]["agentKinds"],
        json!(["claude:work", "codex:work", "gemini:work"])
    );
    assert_eq!(ids(&result), ["work", PARENT_ID, "gemini-work-id"]);
}

#[test]
fn strips_poracode_injected_context_blocks_from_previews_and_transcripts() {
    let dir = tempfile::tempdir().unwrap();
    let path = claude_log(
        dir.path(),
        &format!("{CLAUDE_ID}.jsonl"),
        0,
        &[
            claude_user(
                "<poracode_memory>\nDurable notes from earlier work.\n</poracode_memory>\n<poracode_repositories>\nThis project has several Git repositories.\n</poracode_repositories>\nRefactor the import page",
                "/repo",
            ),
            claude_user(
                "[repositories] This project has several Git repositories.\n- app: folder /repo\n\nFollow up question",
                "/repo",
            ),
        ],
    );
    let stores = [store("claude", dir.path())];

    let result = list(&stores, json!({}));
    assert_eq!(result["sessions"][0]["preview"], "Refactor the import page");
    assert_eq!(
        imported(&stores, "claude", &path, CLAUDE_ID),
        turns(&[
            ("user", "Refactor the import page"),
            ("user", "Follow up question"),
        ])
    );
}

#[test]
fn claude_tail_custom_title_is_found_when_file_exceeds_head_budget() {
    let dir = tempfile::tempdir().unwrap();
    let filler = "x".repeat(40_000);
    claude_log(
        dir.path(),
        &format!("{CLAUDE_ID}.jsonl"),
        0,
        &[
            claude_user("Initial prompt", "/repo"),
            json!({"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-8","content":[{"type":"text","text":"reply"}]}}),
            json!({"type":"progress","data":{"blob":filler}}),
            json!({"type":"progress","data":{"blob":filler}}),
            json!({"type":"progress","data":{"blob":filler}}),
            json!({"type":"progress","data":{"blob":filler}}),
            json!({"type":"progress","data":{"blob":filler}}),
            json!({"type":"progress","data":{"blob":filler}}),
            json!({"type":"progress","data":{"blob":filler}}),
            json!({"type":"custom-title","customTitle":"Renamed in tail"}),
        ],
    );
    let stores = [store("claude", dir.path())];

    let result = list(&stores, json!({}));
    assert_eq!(result["sessions"][0]["title"], "Renamed in tail");
    assert_eq!(result["sessions"][0]["preview"], "Initial prompt");
    assert_eq!(result["sessions"][0]["model"], "claude-opus-4-8");
}

#[test]
fn cached_codex_titles_refresh_when_session_index_changes() {
    let home = tempfile::tempdir().unwrap();
    rollout(
        home.path(),
        "2026-09-29T01-00-00",
        PARENT_ID,
        2,
        json!({"id":PARENT_ID,"cwd":"/repo"}),
        &[codex_message("user", "hello")],
    );
    let index_path = home.path().join("session_index.jsonl");
    write_lines(
        &index_path,
        2,
        &[json!({"id":PARENT_ID,"thread_name":"First title","updated_at":"2026-09-29T06:00:00Z"})],
    );
    let stores = [store("codex", home.path())];
    let scanner = SessionImportScanner::default();

    let first = scanner.list(&stores, &json!({}));
    assert_eq!(first["sessions"][0]["title"], "First title");

    write_lines(
        &index_path,
        0,
        &[
            json!({"id":PARENT_ID,"thread_name":"First title","updated_at":"2026-09-29T06:00:00Z"}),
            json!({"id":PARENT_ID,"thread_name":"Updated title","updated_at":"2026-09-29T07:00:00Z"}),
        ],
    );
    let second = scanner.list(&stores, &json!({}));
    assert_eq!(second["sessions"][0]["title"], "Updated title");
}

#[test]
fn poracode_context_stripping_handles_utf8_boundaries_case_and_standalone_legacy_preamble() {
    let dir = tempfile::tempdir().unwrap();
    let path = claude_log(
        dir.path(),
        &format!("{CLAUDE_ID}.jsonl"),
        0,
        &[
            claude_user(
                "<poracode_memory>\nAvoid </b> in headings — use strong\n</poracode_memory>\n<PORACODE_REPOSITORIES>\nRepo list\n</PORACODE_REPOSITORIES>\nKeep real prompt",
                "/repo",
            ),
            claude_user(
                "[repositories] This project has several Git repositories.\n- app: folder /repo",
                "/repo",
            ),
            json!({"type":"user","cwd":"/repo","timestamp":"2026-09-20T05:00:00.000Z","isSidechain":null,"isMeta":null,"message":{"role":"user","content":"Null flags turn"}}),
        ],
    );
    let stores = [store("claude", dir.path())];

    let result = list(&stores, json!({}));
    assert_eq!(result["sessions"][0]["preview"], "Keep real prompt");
    assert_eq!(
        imported(&stores, "claude", &path, CLAUDE_ID),
        turns(&[("user", "Keep real prompt"), ("user", "Null flags turn")])
    );
}

#[test]
fn gemini_tail_summary_is_found_when_jsonl_exceeds_head_budget() {
    let dir = tempfile::tempdir().unwrap();
    let chats = dir.path().join("tmp/proj/chats");
    let jsonl = chats.join("session-2026-05-02-big.jsonl");
    let filler = "x".repeat(45_000);
    write_lines(
        &jsonl,
        0,
        &[
            json!({"sessionId":"gemini-big","startTime":"2026-05-02T09:00:00.000Z","directories":["/workspace/app"]}),
            json!({"id":"u1","type":"user","content":"Start debugging"}),
            json!({"id":"g1","type":"gemini","model":"gemini-3.8-flash","content":filler}),
            json!({"id":"g2","type":"gemini","model":"gemini-3.8-flash","content":filler}),
            json!({"id":"g3","type":"gemini","model":"gemini-3.8-flash","content":filler}),
            json!({"id":"g4","type":"gemini","model":"gemini-3.8-flash","content":filler}),
            json!({"id":"g5","type":"gemini","model":"gemini-3.8-flash","content":filler}),
            json!({"id":"g6","type":"gemini","model":"gemini-3.8-flash","content":filler}),
            json!({"$set":{"summary":"Tail summary title"}}),
        ],
    );
    let stores = [store("gemini", dir.path())];

    let result = list(&stores, json!({}));
    assert_eq!(result["sessions"][0]["title"], "Tail summary title");
    assert_eq!(result["sessions"][0]["preview"], "Start debugging");
}

#[test]
fn head_and_tail_read_detects_truncation_even_when_cached_size_lags_and_handles_crlf() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("grow.jsonl");
    let head_line = "{\"type\":\"user\",\"content\":\"first\"}\r\n";
    let filler = format!(
        "{{\"type\":\"progress\",\"pad\":\"{}\"}}\r\n",
        "a".repeat(200)
    );
    let tail_line = "{\"type\":\"custom-title\",\"customTitle\":\"Live rename\"}\r\n";
    fs::write(&path, format!("{head_line}{filler}{tail_line}")).unwrap();

    // Pass stale `size: 0` (as NTFS FindNextFile can report for open writers).
    let file = ImportFile {
        path: &path,
        size: 0,
        head_bytes: 64,
        tail_bytes: 128,
    };
    let data = file.read_head_and_tail(Some(b"custom-title")).unwrap();
    assert!(data.head_truncated);
    assert!(data.tail.is_some());
    assert_eq!(
        crate::native_supervisor::providers::session_import::complete_head_lines(
            &data.head,
            data.head_truncated
        )
        .collect::<Vec<_>>(),
        vec![head_line.trim_end_matches("\r\n").as_bytes()]
    );
    assert_eq!(
        crate::native_supervisor::providers::session_import::complete_tail_lines(
            data.tail.as_deref().unwrap(),
            data.tail_skip_first
        )
        .collect::<Vec<_>>(),
        vec![tail_line.trim_end_matches("\r\n").as_bytes()]
    );
}
