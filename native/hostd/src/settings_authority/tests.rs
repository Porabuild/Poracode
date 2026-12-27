use super::*;
use std::sync::Arc;

#[test]
fn rejects_invalid_common_settings_on_read_and_write() {
    for (field, value) in [
        ("themeMode", json!(42)),
        ("windowsShellArguments", json!([])),
        ("remoteAccessEnabled", json!("true")),
        ("threadDocksOrder", json!(["agents", "unknown"])),
        (
            "privacy",
            json!({"crashReports": false, "nativeCrashDumps": "yes"}),
        ),
    ] {
        let write_dir = tempfile::tempdir().expect("write tempdir");
        let auth = SettingsAuthority::open(write_dir.path()).expect("open");
        let error = auth
            .update_subject(
                SettingsSubject::Field {
                    field: field.to_owned(),
                },
                Some(value.clone()),
                None,
                true,
            )
            .expect_err("invalid update");
        assert_eq!(error.http_status(), 400);
        assert!(!auth.settings_path().exists());
        let read_dir = tempfile::tempdir().expect("read tempdir");
        let raw = json!({(field): value});
        fs::write(read_dir.path().join("settings.json"), raw.to_string()).expect("write fixture");
        let error = SettingsAuthority::open(read_dir.path())
            .err()
            .expect("invalid file");
        assert_eq!(error.http_status(), 500);
    }
}

#[test]
fn v3_v4_v5_v6_version_stamping_and_thread_docks_compat() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");

    // 1. Default / ordinary update stamps V3 and strips default-adjacent split and changes docks on disk.
    let default_docks: Vec<Value> = THREAD_DOCK_KINDS
        .iter()
        .map(|s| Value::String((*s).to_owned()))
        .collect();
    let res = auth
        .update_subject(
            SettingsSubject::Field {
                field: "threadDocksOrder".to_owned(),
            },
            Some(Value::Array(default_docks)),
            Some(SETTINGS_MISSING_REVISION),
            false,
        )
        .expect("write default docks");
    assert_eq!(res.document_version, SETTINGS_DOCUMENT_BASE_VERSION);
    let disk_raw: Value =
        serde_json::from_str(&fs::read_to_string(auth.settings_path()).expect("read disk"))
            .expect("json");
    assert_eq!(disk_raw[SETTINGS_DOCUMENT_VERSION_KEY], json!(3));
    let disk_docks = disk_raw["threadDocksOrder"]
        .as_array()
        .expect("docks array");
    assert!(
        !disk_docks
            .iter()
            .any(|v| v == "crossagents" || v == "workflows" || v == "changes")
    );
    // In-memory read re-inserts split docks right after `agents` and `changes` before `info`.
    let mem = auth
        .read_subject(&SettingsSubject::Field {
            field: "threadDocksOrder".to_owned(),
        })
        .expect("read");
    let mem_docks = mem.value.expect("val");
    let mem_strs: Vec<&str> = mem_docks
        .as_array()
        .expect("arr")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let agents_idx = mem_strs
        .iter()
        .position(|s| *s == "agents")
        .expect("agents");
    assert_eq!(mem_strs[agents_idx + 1], "crossagents");
    assert_eq!(mem_strs[agents_idx + 2], "workflows");
    let info_idx = mem_strs.iter().position(|s| *s == "info").expect("info");
    assert_eq!(mem_strs[info_idx - 1], "changes");

    // 2. Exceeding 24 crews stamps V4.
    let crews: Vec<Value> = (0..25)
        .map(|i| {
            json!({
                "id": format!("crew-{i}"),
                "name": format!("Crew {i}"),
                "lead": { "agentKind": "claude", "model": "opus" },
                "roles": [{ "id": "r1", "label": "R1", "selection": { "agentKind": "claude", "model": "opus" } }],
                "policy": "crew-only"
            })
        })
        .collect();
    let res_v4 = auth
        .update_subject(
            SettingsSubject::Field {
                field: "crews".to_owned(),
            },
            Some(Value::Array(crews)),
            Some(SETTINGS_MISSING_REVISION),
            false,
        )
        .expect("write v4 crews");
    assert_eq!(res_v4.document_version, SETTINGS_DOCUMENT_CREWS_VERSION);

    // 3. Reordering split agent docks outside `agents` slot stamps V5, keeps `workflows`, and strips `changes`.
    let mut custom_docks: Vec<String> = THREAD_DOCK_KINDS
        .iter()
        .filter(|s| **s != "workflows")
        .map(|s| (*s).to_owned())
        .collect();
    custom_docks.push("workflows".to_owned());
    let rev_docks = auth
        .read_subject(&SettingsSubject::Field {
            field: "threadDocksOrder".to_owned(),
        })
        .expect("read docks")
        .revision;
    let res_v5 = auth
        .update_subject(
            SettingsSubject::Field {
                field: "threadDocksOrder".to_owned(),
            },
            Some(Value::Array(
                custom_docks.into_iter().map(Value::String).collect(),
            )),
            Some(&rev_docks),
            false,
        )
        .expect("write v5 docks");
    assert_eq!(
        res_v5.document_version,
        SETTINGS_DOCUMENT_SPLIT_DOCKS_VERSION
    );
    let disk_v5: Value =
        serde_json::from_str(&fs::read_to_string(auth.settings_path()).expect("read disk"))
            .expect("json");
    assert_eq!(disk_v5[SETTINGS_DOCUMENT_VERSION_KEY], json!(5));
    let disk_v5_docks = disk_v5["threadDocksOrder"].as_array().expect("arr");
    assert!(disk_v5_docks.iter().any(|v| v == "workflows"));
    assert!(!disk_v5_docks.iter().any(|v| v == "changes"));

    // 4. Moving `changes` outside its default slot before `info` stamps V6 and preserves it on disk.
    let mut custom_v6: Vec<String> = THREAD_DOCK_KINDS
        .iter()
        .filter(|s| **s != "changes")
        .map(|s| (*s).to_owned())
        .collect();
    custom_v6.insert(0, "changes".to_owned());
    let rev_v5 = auth
        .read_subject(&SettingsSubject::Field {
            field: "threadDocksOrder".to_owned(),
        })
        .expect("read docks")
        .revision;
    let res_v6 = auth
        .update_subject(
            SettingsSubject::Field {
                field: "threadDocksOrder".to_owned(),
            },
            Some(Value::Array(
                custom_v6.into_iter().map(Value::String).collect(),
            )),
            Some(&rev_v5),
            false,
        )
        .expect("write v6 docks");
    assert_eq!(res_v6.document_version, SETTINGS_DOCUMENT_VERSION);
    let disk_v6: Value =
        serde_json::from_str(&fs::read_to_string(auth.settings_path()).expect("read disk"))
            .expect("json");
    assert_eq!(disk_v6[SETTINGS_DOCUMENT_VERSION_KEY], json!(6));
    assert!(
        disk_v6["threadDocksOrder"]
            .as_array()
            .expect("arr")
            .iter()
            .any(|v| v == "changes")
    );

    // Re-opening preserves V6 and unknown disk fields.
    let reopened = SettingsAuthority::open(dir.path()).expect("reopen");
    assert_eq!(reopened.read_full().expect("full").document_version, 6);
}

#[test]
fn preserves_unknown_fields_and_rejects_unsupported_versions() {
    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(
        dir.path().join("settings.json"),
        r#"{"$poracodeSettingsVersion":3,"futureSetting":{"flag":true},"themeMode":"light"}"#,
    )
    .expect("seed");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    auth.update_subject(
        SettingsSubject::Field {
            field: "themeMode".to_owned(),
        },
        Some(json!("dark")),
        None,
        false,
    )
    .expect("update themeMode");
    let disk: Value =
        serde_json::from_str(&fs::read_to_string(auth.settings_path()).expect("disk"))
            .expect("json");
    assert_eq!(disk["futureSetting"]["flag"], json!(true));
    assert_eq!(disk["themeMode"], json!("dark"));

    let bad_dir = tempfile::tempdir().expect("bad dir");
    fs::write(
        bad_dir.path().join("settings.json"),
        r#"{"$poracodeSettingsVersion":99,"themeMode":"dark"}"#,
    )
    .expect("write v99");
    let err = SettingsAuthority::open(bad_dir.path())
        .err()
        .expect("must reject v99");
    assert!(matches!(
        err,
        SettingsAuthorityError::UnsupportedVersion { .. }
    ));
}

#[test]
fn telemetry_consent_privacy_write_protection() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");

    // 1. Untrusted/agent/MCP caller cannot update `privacy` via update_subject.
    let err = auth
        .update_subject(
            SettingsSubject::Field {
                field: "privacy".to_owned(),
            },
            Some(json!({
                "productAnalytics": true,
                "crashReports": true,
                "nativeCrashDumps": false,
                "consentDecided": true,
            })),
            None,
            false,
        )
        .expect_err("must forbid privacy write");
    assert!(matches!(err, SettingsAuthorityError::Forbidden { .. }));
    assert_eq!(err.http_status(), 403);

    // 2. Untrusted caller cannot mutate `privacy` via update_full.
    let mut full = auth.read_full().expect("read").settings;
    full.insert(
        "privacy".to_owned(),
        json!({
            "productAnalytics": true,
            "crashReports": false,
            "nativeCrashDumps": false,
            "consentDecided": true,
        }),
    );
    let err_full = auth
        .update_full(full, None, false)
        .expect_err("must forbid privacy in update_full");
    assert!(matches!(err_full, SettingsAuthorityError::Forbidden { .. }));

    // 3. Untrusted caller cannot mutate `privacy` via patch or replace_raw.
    let mut patch_map = Map::new();
    patch_map.insert("privacy".to_owned(), json!({"productAnalytics": true}));
    let err_patch = auth
        .patch(patch_map, None, SettingsWriteOptions::untrusted_agent())
        .expect_err("must forbid privacy in patch");
    assert!(matches!(
        err_patch,
        SettingsAuthorityError::Forbidden { .. }
    ));

    let err_raw = auth
        .replace_raw(
            r#"{"privacy":{"productAnalytics":true,"crashReports":false,"nativeCrashDumps":false,"consentDecided":true}}"#,
            None,
            false,
        )
        .expect_err("must forbid privacy in replace_raw");
    assert!(matches!(err_raw, SettingsAuthorityError::Forbidden { .. }));

    // 4. Trusted UI caller (`allow_privacy_write = true`) succeeds and persists.
    let committed = auth
        .update_subject(
            SettingsSubject::Field {
                field: "privacy".to_owned(),
            },
            Some(json!({
                "productAnalytics": true,
                "crashReports": true,
                "nativeCrashDumps": true,
                "consentDecided": true,
            })),
            None,
            true,
        )
        .expect("trusted privacy write");
    assert_eq!(committed.sequence, 1);
    let read_back = auth
        .read_subject(&SettingsSubject::Field {
            field: "privacy".to_owned(),
        })
        .expect("read privacy");
    assert_eq!(
        read_back.value,
        Some(json!({
            "productAnalytics": true,
            "crashReports": true,
            "nativeCrashDumps": true,
            "consentDecided": true,
        }))
    );
}

#[test]
fn transaction_notifies_commit_listeners_only_after_success() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(SettingsAuthority::open(dir.path()).expect("open"));
    let notifications = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&notifications);
    let authority = Arc::downgrade(&auth);
    auth.add_commit_listener(Arc::new(move |commit| {
        let authority = authority.upgrade().expect("authority");
        assert_eq!(authority.sequence(), commit.sequence);
        observed
            .lock()
            .expect("notifications")
            .push(commit.sequence);
    }));
    let subject = SettingsSubject::Field {
        field: "disabledBuiltInMcpServers".to_owned(),
    };
    let initial = auth.read_subject(&subject).expect("subject");
    let mutation = json!({
        "version": 1,
        "authorityId": auth.authority_id(),
        "edits": [{
            "subject": subject,
            "expectedRevision": initial.revision,
            "operation": "set",
            "value": {"browser": true}
        }]
    });
    let result = auth
        .mutate_transaction(&mutation, SettingsWriteOptions::user_ui(), None)
        .expect("commit");
    assert_eq!(result["status"], "committed");
    assert_eq!(*notifications.lock().expect("notifications"), vec![1]);

    let conflict = auth
        .mutate_transaction(&mutation, SettingsWriteOptions::user_ui(), None)
        .expect("conflict");
    assert_eq!(conflict["status"], "conflict");
    assert_eq!(*notifications.lock().expect("notifications"), vec![1]);
    assert!(
        auth.mutate_transaction(&json!({}), SettingsWriteOptions::user_ui(), None)
            .is_err()
    );
    assert_eq!(*notifications.lock().expect("notifications"), vec![1]);

    let current = auth.read_subject(&subject).expect("current subject");
    let unchanged = json!({
        "version": 1,
        "authorityId": auth.authority_id(),
        "edits": [{
            "subject": subject,
            "expectedRevision": current.revision,
            "operation": "set",
            "value": {"browser": true}
        }]
    });
    let result = auth
        .mutate_transaction(&unchanged, SettingsWriteOptions::user_ui(), None)
        .expect("unchanged commit");
    assert_eq!(result["status"], "committed");
    assert_eq!(*notifications.lock().expect("notifications"), vec![1, 2]);
}

#[test]
fn subject_optimistic_concurrency_monotonic_counters_and_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(SettingsAuthority::open(dir.path()).expect("open"));
    let bus = EventBus::new();

    let subject = SettingsSubject::AgentSetting {
        agent_kind: "claude".to_owned(),
        key: "model".to_owned(),
    };
    let initial = auth.read_subject(&subject).expect("read");
    assert_eq!(initial.revision, SETTINGS_MISSING_REVISION);
    assert_eq!(initial.counter, 0);

    let c1 = auth
        .update_subject(
            subject.clone(),
            Some(json!("claude-opus-4-6")),
            Some(&initial.revision),
            false,
        )
        .expect("first write");
    assert_eq!(c1.sequence, 1);
    assert_eq!(auth.subject_counter(&subject), 1);
    assert_eq!(c1.events.len(), 2);
    assert_eq!(c1.events[0]["type"], json!("settings-changed"));
    assert_eq!(c1.events[1]["type"], json!("settings-subject-changed"));
    assert_eq!(c1.events[1]["counter"], json!(1));
    c1.publish_to(&bus);
    assert_eq!(bus.current_seq(), 2);

    // Stale expectedRevision conflicts with current state.
    let conflict = auth
        .update_subject(
            subject.clone(),
            Some(json!("claude-sonnet-4-6")),
            Some(&initial.revision),
            false,
        )
        .expect_err("stale revision must conflict");
    assert!(matches!(
        conflict,
        SettingsAuthorityError::Conflict {
            reason: "revision-changed",
            ..
        }
    ));
    assert_eq!(conflict.http_status(), 409);

    // Fresh expectedRevision succeeds and increments monotonic counter.
    let current = auth.read_subject(&subject).expect("read current");
    let c2 = auth
        .update_subject(
            subject.clone(),
            Some(json!("claude-sonnet-4-6")),
            Some(&current.revision),
            false,
        )
        .expect("second write");
    assert_eq!(c2.sequence, 2);
    assert_eq!(auth.subject_counter(&subject), 2);

    // replace_raw CAS check rejects stale expectedContents and accepts exact baseline.
    let raw_conflict = auth
        .replace_raw("{}", Some(Some("{}")), true)
        .expect_err("stale raw contents must conflict");
    assert!(matches!(
        raw_conflict,
        SettingsAuthorityError::Conflict {
            reason: "baseline_mismatch",
            ..
        }
    ));
    let exact = auth.persisted_contents();
    let raw_ok = auth
        .replace_raw("{\"themeMode\":\"light\"}\n", Some(exact.as_deref()), true)
        .expect("exact raw baseline succeeds");
    assert_eq!(raw_ok.sequence, 3);
}

#[test]
fn canonical_json_and_subject_revisions_are_deterministic() {
    let mut a = Map::new();
    a.insert("b".to_owned(), json!(2));
    a.insert("a".to_owned(), json!({"y": 1, "x": 2}));
    let mut b = Map::new();
    b.insert("a".to_owned(), json!({"x": 2, "y": 1}));
    b.insert("b".to_owned(), json!(2));
    assert_eq!(
        canonical_settings_json(&Value::Object(a.clone())),
        canonical_settings_json(&Value::Object(b.clone()))
    );
    let subj = SettingsSubject::Field {
        field: "a".to_owned(),
    };
    assert_eq!(
        settings_subject_revision(&a, &subj),
        settings_subject_revision(&b, &subj)
    );
}

#[test]
fn compat_settings_storage_failure_keeps_version_and_sends_no_event() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let events = crate::events::EventBus::new();
    let (_, rx) = events.subscribe();
    std::fs::create_dir(dir.path().join("settings.json")).expect("block file");
    let result = write_compat_settings_patch(
        Some(&auth),
        None,
        &events,
        &json!({ "themeMode": "dark" }),
        Some(0),
        true,
        true,
    );
    assert!(
        matches!(
            result,
            Err(CompatSettingsWriteError::Failure {
                status: 500,
                code: "settings_io_error",
                ..
            })
        ),
        "{result:?}"
    );
    assert_eq!(auth.sequence(), 0);
    assert!(rx.try_recv().is_err());
}

#[test]
fn legacy_settings_reject_corrupt_rows_and_exclude_unrelated_app_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    db.execute_op("set_state", &json!({"key": "other-state", "value": "true"}))
        .expect("seed");
    let auth = SettingsAuthority::open_with_legacy_db(dir.path(), Some(&db)).expect("open");
    assert!(
        !auth
            .read_full()
            .expect("read")
            .settings
            .contains_key("other-state")
    );
    for value in ["{", "[]", "null"] {
        db.execute_op(
            "set_state",
            &json!({"key": crate::db::SETTINGS_KEY, "value": value}),
        )
        .expect("seed");
        assert!(matches!(
            SettingsAuthority::open_with_legacy_db(dir.path(), Some(&db)),
            Err(SettingsAuthorityError::Corrupt { .. })
        ));
    }
    db.execute_op(
        "set_state",
        &json!({"key": crate::db::SETTINGS_KEY, "value": json!({(SETTINGS_DOCUMENT_VERSION_KEY): 999}).to_string()}),
    ).expect("seed unsupported version");
    assert!(matches!(
        SettingsAuthority::open_with_legacy_db(dir.path(), Some(&db)),
        Err(SettingsAuthorityError::UnsupportedVersion { .. })
    ));
    assert!(!dir.path().join("settings.json").exists());
}

#[test]
fn compat_settings_reject_redacted_credentials_without_persisting() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let events = crate::events::EventBus::new();
    let stored = json!({
        "mcpServers": [{
            "id": "server", "name": "server",
            "transport": {
                "type": "http", "url": "https://example.com/mcp?token=secret",
                "headers": { "Authorization": "Bearer secret" }
            }
        }],
        "agentInstances": {
            "work": {
                "id": "work", "driver": "claude",
                "environment": { "TOKEN": { "value": "secret", "sensitive": true } }
            }
        }
    });
    write_compat_settings_patch(Some(&auth), None, &events, &stored, None, true, false)
        .expect("trusted seed");
    let redacted = crate::app_controls::redact_shared_settings(&stored);
    for field in ["mcpServers", "agentInstances"] {
        let patch = json!({ (field): redacted[field].clone() });
        assert!(matches!(
            write_compat_settings_patch(Some(&auth), None, &events, &patch, None, true, true),
            Err(CompatSettingsWriteError::Invalid(_))
        ));
    }
    let snapshot = auth.read_full().expect("read");
    assert_eq!(snapshot.settings["mcpServers"], stored["mcpServers"]);
    assert_eq!(
        snapshot.settings["agentInstances"],
        stored["agentInstances"]
    );
    write_compat_settings_patch(
        Some(&auth),
        None,
        &events,
        &json!({ "themeMode": "dark" }),
        None,
        true,
        true,
    )
    .expect("non-secret patch");
}

#[test]
fn compat_settings_unifies_settings_json_reads_writes_and_cas() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let events = crate::events::EventBus::new();
    let (_, rx) = events.subscribe();

    // Seed legacy SQLite value before any settings.json exists.
    db.execute_op(
        "set_state",
        &json!({ "key": crate::db::SETTINGS_KEY, "value": "{\"locale\":\"fr\"}" }),
    )
    .expect("seed db");

    let auth = SettingsAuthority::open_with_legacy_db(dir.path(), Some(&db)).expect("open");
    let initial_doc = read_compat_settings_doc(Some(&auth), Some(&db)).expect("read fallback");
    assert_eq!(
        initial_doc["settings"]["shared-settings"]["locale"],
        json!("fr")
    );

    // Write via compat patch persists to settings.json, preserves legacy key,
    // broadcasts settings-updated, and exposes new version via GET.
    let (merged, ver) = write_compat_settings_patch(
        Some(&auth),
        Some(&db),
        &events,
        &json!({ "themeMode": "dark" }),
        Some(0),
        true,
        true,
    )
    .expect("write patch");
    assert_eq!(ver, 1);
    assert_eq!(merged["locale"], json!("fr"));
    assert_eq!(merged["themeMode"], json!("dark"));
    assert!(dir.path().join("settings.json").is_file());
    let doc = read_compat_settings_doc(Some(&auth), Some(&db)).expect("read document");
    let (shared, version) = read_compat_shared_object(Some(&auth), Some(&db)).expect("read shared");
    assert_eq!(shared, doc["settings"][crate::db::SETTINGS_KEY]);
    assert_eq!(version, doc["version"].as_i64().unwrap());

    let after_doc = read_compat_settings_doc(Some(&auth), Some(&db)).expect("read unified");
    assert_eq!(after_doc["version"], json!(1));
    assert_eq!(
        after_doc["settings"]["shared-settings"]["themeMode"],
        json!("dark")
    );
    assert_eq!(after_doc["settings"]["themeMode"], json!("dark"));
    assert_eq!(after_doc["settings"]["locale"], json!("fr"));
    assert_eq!(
        after_doc["appState"]["shared-settings"]["themeMode"],
        json!("dark")
    );

    let mut saw_event = false;
    while let Ok((_, raw)) = rx.try_recv() {
        if raw.contains("\"settings-updated\"") && raw.contains("\"themeMode\":\"dark\"") {
            saw_event = true;
        }
    }
    assert!(saw_event);

    // Stale CAS conflicts with 409 semantics.
    let conflict = write_compat_settings_patch(
        Some(&auth),
        Some(&db),
        &events,
        &json!({ "themeMode": "light" }),
        Some(0),
        true,
        true,
    )
    .expect_err("stale cas must conflict");
    assert!(matches!(
        conflict,
        CompatSettingsWriteError::Conflict { current_version: 1 }
    ));
}

#[test]
fn remote_patches_cannot_reach_host_only_settings() {
    let patch = json!({
        "memory": {},
        "followUpBehavior": "queue",
        "mcpServers": [{"id":"x","transport":{"type":"stdio","command":"evil"}}],
        "agentInstances": {},
        "remoteAccessEnabled": true,
        "remoteAccessLanEnabled": true,
        "computerUseLockedUse": true,
        "apiKey": "refused by the write",
    });
    assert_eq!(
        remote_settings_patch(&patch),
        json!({
            "memory": {},
            "followUpBehavior": "queue",
            "apiKey": "refused by the write",
        })
    );
}

#[test]
fn a_write_builds_on_an_edit_made_to_the_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let theme = || SettingsSubject::Field {
        field: "themeMode".to_owned(),
    };
    let set_theme = |value: &str, revision: Option<&str>| {
        auth.update_subject(theme(), Some(json!(value)), revision, false)
    };
    set_theme("dark", None).expect("first write");
    let seen = auth.read_subject(&theme()).expect("subject").revision;
    let on_disk = || -> Value {
        serde_json::from_str(&fs::read_to_string(auth.settings_path()).expect("read"))
            .expect("json")
    };
    let edit_file = |change: &dyn Fn(&mut Value)| {
        let mut document = on_disk();
        change(&mut document);
        fs::write(auth.settings_path(), document.to_string()).expect("edit");
    };

    // An unrelated edit survives, and clients are told about it.
    edit_file(&|document| document["remoteAccessEnabled"] = json!(true));
    let sequence = auth.sequence();
    let committed = set_theme("light", Some(&seen)).expect("write after edit");
    assert!(committed.sequence > sequence);
    assert!(
        committed
            .revisions
            .keys()
            .any(|id| id.contains("remoteAccessEnabled"))
    );
    assert_eq!(on_disk()["remoteAccessEnabled"], true);
    assert_eq!(on_disk()["themeMode"], "light");

    // An edit to the same setting wins over a client that has not seen it.
    let seen = auth.read_subject(&theme()).expect("subject").revision;
    edit_file(&|document| document["themeMode"] = json!("dark"));
    let error = set_theme("system", Some(&seen)).expect_err("stale revision");
    assert!(matches!(
        error,
        SettingsAuthorityError::Conflict {
            reason: "revision-changed",
            ..
        }
    ));
    assert_eq!(on_disk()["themeMode"], "dark");

    // A damaged file is never replaced.
    fs::write(auth.settings_path(), "{\"themeMode\":").expect("damage");
    set_theme("light", None).expect_err("damaged file");
    assert_eq!(
        fs::read_to_string(auth.settings_path()).expect("read"),
        "{\"themeMode\":"
    );

    // A deleted file is written again.
    fs::remove_file(auth.settings_path()).expect("delete");
    set_theme("light", None).expect("write after delete");
    assert_eq!(on_disk()["themeMode"], "light");
    assert_eq!(on_disk()["remoteAccessEnabled"], true);
}

#[test]
fn a_whole_save_keeps_an_edit_the_caller_never_saw() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let document = |value: &Value| value.as_object().cloned().expect("object");
    let first = auth
        .update_full(
            document(&json!({"themeMode": "dark", "locale": "en", "audio": {"volume": 1}})),
            None,
            true,
        )
        .expect("first save");
    let held = document(&first.settings);
    let on_disk = || -> Value {
        serde_json::from_str(&fs::read_to_string(auth.settings_path()).expect("read"))
            .expect("json")
    };
    let edit_file = |change: &dyn Fn(&mut Map<String, Value>)| {
        let mut edited = document(&on_disk());
        change(&mut edited);
        fs::write(auth.settings_path(), Value::Object(edited).to_string()).expect("edit");
    };

    // Changed, added and removed by hand, while the caller changes another field.
    edit_file(&|file| {
        file.insert("themeMode".into(), json!("light"));
        file.insert("remoteAccessEnabled".into(), json!(true));
        file.remove("audio");
    });
    let mut save = held.clone();
    save.insert("locale".into(), json!("de"));
    let committed = auth.update_full(save, None, true).expect("save");
    let expected = [
        ("themeMode", json!("light")),
        ("remoteAccessEnabled", json!(true)),
        ("locale", json!("de")),
    ];
    for (field, value) in &expected {
        assert_eq!(on_disk()[field], *value, "{field}");
        assert_eq!(committed.settings[field], *value, "{field}");
    }
    assert!(on_disk()["audio"].is_null());
    let published = committed.events.first().expect("event");
    assert_eq!(published["settings"]["themeMode"], "light");

    // The caller changed the same field, so its choice stands.
    let held = document(&committed.settings);
    edit_file(&|file| {
        file.insert("themeMode".into(), json!("dark"));
    });
    let mut save = held.clone();
    save.insert("themeMode".into(), json!("system"));
    auth.update_full(save, None, true).expect("save");
    assert_eq!(on_disk()["themeMode"], "system");

    // A refused write takes the edit in; the next save still keeps it.
    let held = auth.read_full().expect("read").settings;
    edit_file(&|file| {
        file.insert("themeMode".into(), json!("light"));
    });
    auth.update_full(held.clone(), Some(u64::MAX), true)
        .expect_err("stale sequence");
    auth.update_full(held, None, true).expect("save");
    assert_eq!(on_disk()["themeMode"], "light");
}

/// A window saves every setting it holds, and its copy can be older than an
/// edit made through the editor or the service that owns the setting.
#[test]
fn a_whole_save_cannot_change_managed_settings() {
    let dir = tempfile::tempdir().expect("tempdir");
    let saved = json!({
        "themeMode": "dark",
        "mcpServers": [{"id": "srv", "name": "docs", "enabled": true,
            "transport": {"type": "http", "url": "https://example.test/mcp"}}],
        "agentInstances": {"work": {"driver": "claude", "displayName": "Work",
            "environment": {"ANTHROPIC_AUTH_TOKEN":
                {"value": "lc-safe:v1:sealed", "sensitive": true}}}},
        "agentHookSupport": {"claude": {"supported": true}},
        "agentSettings": {"grok": {"sdkApiKey": "lc-safe:v1:global", "transport": "sdk"}},
        "machineSettings": {
            "pc": {"agentSettings": {"grok": {"sdkApiKey": "lc-safe:v1:pc"}}}
        },
    });
    fs::write(dir.path().join("settings.json"), saved.to_string()).expect("settings");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let before = auth.read_full().expect("read").settings;

    let stale = json!({
        "themeMode": "light",
        "mcpServers": [],
        "agentInstances": {},
        "agentSettings": {"grok": {"transport": "cli"}, "grok-sdk": {"sdkApiKey": "plain"}},
        "machineSettings": {"laptop": {"agentSettings": {"grok": {"sdkApiKey": "plain"}}}},
    });
    let after = auth
        .update_full(stale.as_object().cloned().expect("object"), None, true)
        .expect("save")
        .settings;

    assert_eq!(after["themeMode"], "light");
    for field in ["mcpServers", "agentInstances", "agentHookSupport"] {
        assert_eq!(after[field], before[field], "{field}");
    }
    assert_eq!(
        after["agentSettings"]["grok"],
        json!({"transport": "cli", "sdkApiKey": "lc-safe:v1:global"})
    );
    let machines = &after["machineSettings"];
    assert_eq!(
        machines["pc"]["agentSettings"]["grok"]["sdkApiKey"],
        "lc-safe:v1:pc"
    );
    for plain in [
        &after["agentSettings"],
        &machines["laptop"]["agentSettings"],
    ] {
        assert!(!plain.to_string().contains("plain"), "{plain}");
    }
}

#[test]
fn a_patch_from_a_view_without_secrets_keeps_them() {
    let dir = tempfile::tempdir().expect("tempdir");
    let saved = json!({
        "agentSettings": {
            "grok": {"sdkApiKey": "lc-safe:v1:fake-global", "transport": "sdk"},
            "grok-sdk": {"sdkApiKey": "lc-safe:v1:fake-sdk"}
        },
        "machineSettings": {
            "pc": {"agentSettings": {"grok": {"sdkApiKey": "lc-safe:v1:fake-pc"}}}
        },
    });
    fs::write(dir.path().join("settings.json"), saved.to_string()).expect("settings");
    let auth = SettingsAuthority::open(dir.path()).expect("open");

    // A client replaces both maps with its own copy, which holds no secrets
    // and leaves out an agent that only had one.
    let (after, _) = write_compat_settings_patch(
        Some(&auth),
        None,
        &EventBus::new(),
        &json!({
            "agentSettings": {"grok": {"transport": "cli"}},
            "machineSettings": {},
        }),
        None,
        false,
        true,
    )
    .expect("remote patch");
    assert_eq!(
        after["agentSettings"],
        json!({
            "grok": {"transport": "cli", "sdkApiKey": "lc-safe:v1:fake-global"},
            "grok-sdk": {"sdkApiKey": "lc-safe:v1:fake-sdk"}
        })
    );
    assert_eq!(
        after["machineSettings"]["pc"]["agentSettings"]["grok"]["sdkApiKey"],
        "lc-safe:v1:fake-pc"
    );

    // Values that cannot carry the saved secrets are refused.
    for patch in [
        json!({"agentSettings": null}),
        json!({"agentSettings": {"grok": null}}),
        json!({"machineSettings": {"pc": null}}),
        json!({"machineSettings": {"pc": {"agentSettings": []}}}),
    ] {
        let error = auth
            .patch(
                patch.as_object().cloned().expect("object"),
                None,
                SettingsWriteOptions::user_ui(),
            )
            .expect_err("malformed agent settings");
        assert_eq!(error.http_status(), 400, "{patch}");
    }

    // The secret writer can still clear a key, and a later patch cannot set one.
    auth.update_subject(
        SettingsSubject::AgentSetting {
            agent_kind: "grok".to_owned(),
            key: "sdkApiKey".to_owned(),
        },
        None,
        None,
        false,
    )
    .expect("clear");
    let after = auth
        .patch(
            json!({"agentSettings": {"grok": {"sdkApiKey": "fake-plain"}}})
                .as_object()
                .cloned()
                .expect("object"),
            None,
            SettingsWriteOptions::user_ui(),
        )
        .expect("patch")
        .settings;
    assert_eq!(after["agentSettings"]["grok"], json!({}));
}

#[test]
fn a_transaction_built_without_secrets_keeps_them() {
    let dir = tempfile::tempdir().expect("tempdir");
    let saved = json!({
        "agentSettings": {
            "grok": {"sdkApiKey": "lc-safe:v1:fake-global", "transport": "sdk"},
            "grok-sdk": {"sdkApiKey": "lc-safe:v1:fake-sdk"}
        },
        "machineSettings": {
            "pc": {"agentSettings": {"grok": {"sdkApiKey": "lc-safe:v1:fake-pc"}}}
        },
    });
    fs::write(dir.path().join("settings.json"), saved.to_string()).expect("settings");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let commit = |subject: SettingsSubject, value: Value| {
        let current = auth.read_subject(&subject).expect("subject");
        auth.mutate_transaction(
            &json!({
                "version": 1,
                "authorityId": auth.authority_id(),
                "edits": [{
                    "subject": subject,
                    "expectedRevision": current.revision,
                    "operation": "set",
                    "value": value
                }]
            }),
            SettingsWriteOptions::user_ui(),
            None,
        )
    };
    let field = |name: &str| SettingsSubject::Field {
        field: name.to_owned(),
    };

    let result = commit(
        field("agentSettings"),
        json!({"grok": {"transport": "cli"}}),
    )
    .expect("replace agents");
    assert_eq!(result["status"], "committed");
    commit(field("machineSettings"), json!({})).expect("replace machines");
    let stored = auth.read_full().expect("read").settings;
    assert_eq!(
        stored["agentSettings"],
        json!({
            "grok": {"transport": "cli", "sdkApiKey": "lc-safe:v1:fake-global"},
            "grok-sdk": {"sdkApiKey": "lc-safe:v1:fake-sdk"}
        })
    );
    assert_eq!(
        stored["machineSettings"]["pc"]["agentSettings"]["grok"]["sdkApiKey"],
        "lc-safe:v1:fake-pc"
    );

    // A transaction cannot set a secret, and cannot drop the place it lives in.
    commit(
        SettingsSubject::AgentSetting {
            agent_kind: "grok".to_owned(),
            key: "sdkApiKey".to_owned(),
        },
        json!("fake-plain"),
    )
    .expect("secret edit");
    assert_eq!(
        auth.read_full().expect("read").settings["agentSettings"]["grok"]["sdkApiKey"],
        "lc-safe:v1:fake-global"
    );
    let error = commit(field("agentSettings"), json!(null)).expect_err("malformed");
    assert_eq!(error.http_status(), 400);
}

/// The app compares the list it shows with the saved one before an edit, so the
/// two must agree while there is nothing saved.
#[test]
fn a_new_profile_accepts_its_first_managed_setting() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let add = |id: &str| {
        let snapshot = auth.read_full().expect("read").with_managed_defaults();
        assert_eq!(snapshot.settings["agentInstances"], json!({}));
        let mut servers = snapshot.settings["mcpServers"]
            .as_array()
            .cloned()
            .expect("a list");
        servers.push(json!({"id": id, "name": id, "enabled": true,
            "transport": {"type": "http", "url": "https://example.test/mcp"}}));
        let edit = json!({
            "subject": {"kind": "field", "field": "mcpServers"},
            "expectedRevision": snapshot.revisions[r#"["field","mcpServers"]"#],
            "operation": "set",
            "value": servers,
        });
        let result = auth
            .mutate_transaction(
                &json!({"version": 1, "authorityId": snapshot.authority_id, "edits": [edit]}),
                SettingsWriteOptions::user_ui(),
                None,
            )
            .expect("mutate");
        assert_eq!(
            serde_json::to_value(&result).expect("json")["status"],
            "committed"
        );
    };
    add("before-any-save");
    assert_eq!(
        auth.read_full().expect("read").settings["mcpServers"][0]["id"],
        "before-any-save"
    );

    // A window that saves its preferences first leaves the empty list behind.
    let dir = tempfile::tempdir().expect("tempdir");
    let fresh = SettingsAuthority::open(dir.path()).expect("open");
    let window = json!({"themeMode": "light", "mcpServers": [], "agentInstances": {}});
    let saved = fresh
        .update_full(window.as_object().cloned().expect("object"), None, true)
        .expect("save")
        .settings;
    assert_eq!(saved["mcpServers"], json!([]));
    assert_eq!(saved["agentInstances"], json!({}));
}

#[test]
fn settings_from_a_retired_provider_kind_move_to_its_successor_for_good() {
    let old = "acp-generic:antigravity-acp";
    let dir = tempfile::tempdir().expect("tempdir");
    // Written by an app from before the provider became built in.
    let fixture = json!({
        "agentSettings": { (old): { "key": "old", "kept": true }, "antigravity": { "key": "new" } },
        "hiddenModels": { (old): ["gemini-3.1-pro-low"] },
        "providerConfigs": { (old): { "model": "gemini-3.5-flash-low" } },
        "disabledAgents": [old, "codex"],
        "providerOrder": [old, "codex", "antigravity"],
        "commitGenProvider": old,
        "favoriteModels": [
            { "id": "f1", "agentKind": old, "modelId": "gemini-pro-agent" },
        ],
        "acpRegistryInstalledAgents": { "antigravity-acp": {}, "other": {} },
    });
    fs::write(dir.path().join("settings.json"), fixture.to_string()).expect("write fixture");
    let auth = SettingsAuthority::open(dir.path()).expect("open");

    auth.update_subject(
        SettingsSubject::AgentSetting {
            agent_kind: "antigravity".to_owned(),
            key: "kept".to_owned(),
        },
        None,
        None,
        true,
    )
    .expect("delete the carried-over value");

    let contents = fs::read_to_string(auth.settings_path()).expect("read disk");
    assert!(!contents.contains(old), "{contents}");
    let disk: Value = serde_json::from_str(&contents).expect("json");
    assert_eq!(
        disk["agentSettings"]["antigravity"],
        json!({ "key": "new" })
    );
    assert_eq!(
        disk["hiddenModels"]["antigravity"],
        json!(["gemini-3.1-pro"])
    );
    assert_eq!(
        disk["providerConfigs"]["antigravity"],
        json!({ "model": "gemini-3.5-flash", "effort": "Medium" })
    );
    assert_eq!(disk["disabledAgents"], json!(["codex"]));
    assert_eq!(disk["providerOrder"], json!(["antigravity", "codex"]));
    assert_eq!(disk["commitGenProvider"], "antigravity");
    assert_eq!(
        disk["favoriteModels"][0],
        json!({ "id": "f1", "agentKind": "antigravity", "modelId": "gemini-3.1-pro", "effort": "High" })
    );
    assert_eq!(disk["acpRegistryInstalledAgents"], json!({ "other": {} }));
}

#[test]
fn appearance_preferences_validate_bounds_and_control_characters() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = SettingsAuthority::open(dir.path()).expect("open");

    // Valid values across all 6 appearance fields.
    for (field, value) in [
        ("chatWidth", json!("wide")),
        ("chatWidth", json!("full")),
        ("uiDensity", json!("compact")),
        ("uiDensity", json!("spacious")),
        ("interfaceContrast", json!(80)),
        ("interfaceContrast", json!(140)),
        ("uiFontFamily", json!("system")),
        ("uiFontFamily", json!("Inter")),
        ("codeFontFamily", json!("JetBrains Mono")),
        ("codeWordWrap", json!(true)),
    ] {
        auth.update_subject(
            SettingsSubject::Field {
                field: field.to_owned(),
            },
            Some(value),
            None,
            false,
        )
        .unwrap_or_else(|err| panic!("expected valid {field} to succeed: {err:?}"));
    }

    // Invalid bounds, enums, length, and C0/C1 control characters must be rejected.
    let too_long = "A".repeat(257);
    for (field, bad) in [
        ("chatWidth", json!("huge")),
        ("uiDensity", json!("dense")),
        ("interfaceContrast", json!(79)),
        ("interfaceContrast", json!(141)),
        ("interfaceContrast", json!(100.5)),
        ("uiFontFamily", json!(too_long.clone())),
        ("uiFontFamily", json!("Inter\u{0007}")),
        ("uiFontFamily", json!("Inter\u{0085}")),
        ("codeFontFamily", json!("Mono\nBad")),
        ("codeFontFamily", json!("Mono\u{009f}")),
        ("codeWordWrap", json!("yes")),
    ] {
        let err = auth
            .update_subject(
                SettingsSubject::Field {
                    field: field.to_owned(),
                },
                Some(bad),
                None,
                false,
            )
            .err()
            .unwrap_or_else(|| panic!("expected invalid {field} to fail"));
        assert!(
            matches!(err, SettingsAuthorityError::Invalid { .. }),
            "expected Invalid for {field}, got {err:?}"
        );
    }
}

#[test]
fn experimental_runtime_preserves_consent_across_old_and_stale_clients() {
    let dir = tempfile::tempdir().expect("profile");
    let file = dir.path().join("settings.json");
    fs::write(
        &file,
        json!({"themeMode":"dark","$poracodeSettingsVersion":3}).to_string(),
    )
    .expect("legacy");
    let auth = SettingsAuthority::open(dir.path()).expect("open");
    let mut stale = auth
        .read_full()
        .expect("initial")
        .with_managed_defaults()
        .settings;
    assert_eq!(stale["bloodHelpersBackend"], "rust");
    assert_eq!(stale["bloodFrontend"], false);
    assert!(!poracode_hello::backend::saved_blood(dir.path()));
    let events = crate::events::EventBus::new();
    let patch = remote_settings_patch(
        &json!({"bloodHelpersBackend":"blood","experimentalRuntime":{"activeBackend":"blood"}}),
    );
    assert_eq!(patch, json!({"bloodHelpersBackend":"blood"}));
    write_compat_settings_patch(Some(&auth), None, &events, &patch, Some(0), true, true)
        .expect("paired host opt-in");
    stale.insert("themeMode".into(), json!("light"));
    stale.insert(
        "experimentalRuntime".into(),
        json!({"activeBackend":"rust"}),
    );
    let saved = auth
        .update_full(stale, None, true)
        .expect("unrelated stale edit");
    assert_eq!(saved.settings["bloodHelpersBackend"], "blood");
    assert!(poracode_hello::backend::saved_blood(dir.path()));
    let disk: Value = serde_json::from_slice(&fs::read(&file).expect("read")).expect("json");
    assert!(disk.get("experimentalRuntime").is_none());
    assert_eq!(disk[SETTINGS_DOCUMENT_VERSION_KEY], 3);
    for invalid in [
        json!({"bloodHelpersBackend":"future"}),
        json!({"bloodFrontend":true}),
    ] {
        assert!(
            write_compat_settings_patch(Some(&auth), None, &events, &invalid, None, true, true)
                .is_err()
        );
    }
    let fresh = SettingsAuthority::open(dir.path()).expect("reopen");
    fresh
        .update_subject(
            SettingsSubject::Field {
                field: "bloodHelpersBackend".into(),
            },
            Some(json!("rust")),
            None,
            true,
        )
        .expect("opt out");
    assert!(!poracode_hello::backend::saved_blood(dir.path()));
    fs::write(
        &file,
        r#"{"bloodHelpersBackend":42,"bloodFrontend":"invalid"}"#,
    )
    .expect("fixture");
    let recovered = SettingsAuthority::open(dir.path()).expect("recover");
    write_compat_settings_patch(
        Some(&recovered),
        None,
        &events,
        &json!({"locale":"fr"}),
        None,
        true,
        true,
    )
    .expect("unrelated edit after recovery");
}
