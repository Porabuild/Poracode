#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::durable::schedule_input::{Automation, SHELL_AGENT_KIND};
use crate::durable::schedule_service::{ScheduleCaller, ScheduleError};
use crate::durable::tests::test_services;

const HOST: ScheduleCaller = ScheduleCaller::Host;

fn shell_task(command: &str) -> Value {
    json!({
        "name": "Cleanup", "prompt": command,
        "agentKind": SHELL_AGENT_KIND, "config": { "model": SHELL_AGENT_KIND },
        "recurrence": { "kind": "interval", "every": 1, "unit": "days" },
        "enabled": true,
        "automation": {
            "version": 1, "mode": { "kind": "new-thread" }, "maxRuntimeSeconds": 60,
            "maxIterations": null, "stopOnError": false, "misfirePolicy": "coalesce",
            "retryPolicy": { "kind": "none" }, "completionPolicy": { "kind": "none" },
            "action": "shell",
        },
    })
}

fn stored_automation(svc: &DurableServices, id: &str) -> Automation {
    let task = svc.db.schedule(id).expect("read").expect("schedule");
    Automation::parse(&task["automation"]).expect("automation")
}

#[test]
fn output_is_what_the_command_printed_last() {
    let raw =
        "welcome\r\nshell-automation-1\r\n\u{1b}[32mok\u{1b}[0m  \r\n10%\r50%\r100%\r\ndone\r\n";
    assert_eq!(
        command_output(raw, "shell-automation-1", false),
        "ok\n100%\ndone"
    );
    assert_eq!(command_output("only a greeting", "m-1", false), "");
    assert_eq!(
        command_output("the end of a lot", "m-1", true),
        "the end of a lot"
    );
    let long = format!("m\n{}end", "x".repeat(MAX_OUTPUT_UNITS));
    let output = command_output(&long, "m", false);
    assert_eq!(output.len(), MAX_OUTPUT_UNITS);
    assert!(output.ends_with("end"));
    let at_break = format!("m\n{}\n{}", "x".repeat(9), "y".repeat(MAX_OUTPUT_UNITS - 1));
    assert!(command_output(&at_break, "m", false).starts_with('y'));
}

#[test]
fn a_shell_schedule_keeps_no_agent_and_survives_an_older_client() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut new = shell_task("echo hi");
    new["agentKind"] = json!("codex");
    new["config"] = json!({ "model": "m" });
    new["automation"]["endsAt"] = json!("2999-01-01T00:00:00Z");
    let task = svc.create_schedule(&new, HOST).expect("create");
    let id = task["id"].as_str().expect("id");
    // An older host launches no agent of this name.
    assert_eq!(task["agentKind"], SHELL_AGENT_KIND);
    assert_eq!(task["config"], json!({ "model": SHELL_AGENT_KIND }));

    // An older client leaves out the settings it does not know.
    let mut old = shell_task("echo renamed");
    old["automation"]
        .as_object_mut()
        .expect("object")
        .remove("action");
    svc.update_schedule(id, &old, HOST).expect("old edit");
    let kept = stored_automation(&svc, id);
    assert!(kept.is_shell());
    assert_eq!(kept.ends_at.as_deref(), Some("2999-01-01T00:00:00.000Z"));

    // Choosing an agent there makes the text an agent's prompt.
    old["agentKind"] = json!("codex");
    old["config"] = json!({ "model": "m" });
    old["automation"]["endsAt"] = Value::Null;
    svc.update_schedule(id, &old, HOST).expect("choose agent");
    let agent = stored_automation(&svc, id);
    assert!(!agent.is_shell());
    assert_eq!(agent.ends_at, None);
}

#[test]
fn a_shell_schedule_that_cannot_run_is_refused() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut heartbeat = shell_task("echo");
    heartbeat["automation"]["mode"] = json!({ "kind": "heartbeat", "targetThreadId": "t" });
    let mut agentless = shell_task("echo");
    agentless["automation"]["action"] = json!("agent");
    let mut undated = shell_task("echo");
    undated["automation"]["endsAt"] = json!("tomorrow");
    for bad in [
        heartbeat,
        agentless,
        undated,
        shell_task("# nothing"),
        shell_task(&"x".repeat(8_001)),
    ] {
        assert!(
            matches!(
                svc.create_schedule(&bad, HOST),
                Err(ScheduleError::Invalid(_))
            ),
            "{bad}"
        );
    }
}

#[test]
fn a_device_without_terminal_access_cannot_save_or_start_a_command() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let device = ScheduleCaller::Device { terminal: false };
    let refused = Err(ScheduleError::ShellForbidden);
    let task = shell_task("echo hi");
    assert_eq!(svc.create_schedule(&task, device), refused);

    let saved = svc.create_schedule(&task, HOST).expect("create");
    let id = saved["id"].as_str().expect("id");
    let mut edit = shell_task("echo other");
    edit["automation"]
        .as_object_mut()
        .expect("object")
        .remove("action");
    assert_eq!(svc.update_schedule(id, &edit, device), refused);
    assert_eq!(svc.run_schedule_now(id, device), refused);
    let allowed = ScheduleCaller::Device { terminal: true };
    assert!(svc.update_schedule(id, &edit, allowed).is_ok());
}

/// The commands use a POSIX shell; Windows builds its own command line.
#[cfg(unix)]
mod real_shell {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use super::*;
    use crate::durable::spawn_schedule_observer;
    use crate::native_supervisor::NativeSupervisor;

    struct Host {
        svc: Arc<DurableServices>,
        native: Arc<NativeSupervisor>,
        dir: tempfile::TempDir,
        _lease: crate::ownership::OwnerLease,
    }

    impl Host {
        fn new() -> Self {
            let dir = tempfile::tempdir().expect("tempdir");
            let (mut svc, lease) = test_services(dir.path());
            let scrollback = Arc::new(crate::scrollback::TerminalScrollbackPersistence::new(
                Arc::clone(&svc.db),
                crate::scrollback::TerminalScrollbackOptions::default(),
            ));
            let native = Arc::new(NativeSupervisor::new_direct(
                dir.path().to_path_buf(),
                Arc::clone(&svc.db),
                Arc::clone(&svc.events),
                scrollback,
                Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
            ));
            Arc::get_mut(&mut svc).expect("unique").native_supervisor = Some(Arc::clone(&native));
            spawn_schedule_observer(Arc::clone(&svc)).expect("observer");
            svc.db
                .execute_op(
                    "upsert_project",
                    &json!({ "project": {
                        "id": "p", "name": "Repo", "expanded": true,
                        "location": { "kind": "posix", "path": dir.path() },
                        "createdAt": "2026-01-01T00:00:00.000Z",
                    } }),
                )
                .expect("project");
            Self {
                svc,
                native,
                dir,
                _lease: lease,
            }
        }

        fn start(&self, mut task: Value) -> String {
            task["projectId"] = json!("p");
            let task = self.svc.create_schedule(&task, HOST).expect("create");
            let id = task["id"].as_str().expect("id").to_owned();
            self.svc.run_schedule_now(&id, HOST).expect("run");
            id
        }

        fn run(&self, id: &str) -> Value {
            self.svc
                .db
                .execute_op("read_schedule_runs", &json!({ "scheduleId": id }))
                .expect("runs")[0]
                .clone()
        }

        fn wait(&self, what: &str, done: impl Fn() -> bool) {
            let limit = Instant::now() + Duration::from_secs(30);
            while !done() {
                assert!(Instant::now() < limit, "timed out: {what}");
                std::thread::sleep(Duration::from_millis(20));
            }
            let _ = &self.dir;
        }

        fn finished(&self, id: &str) -> Value {
            self.wait("run end", || self.run(id)["status"] != "running");
            self.run(id)
        }
    }

    impl Drop for Host {
        fn drop(&mut self) {
            self.svc.shutdown();
            self.native.terminal().clean_shutdown();
        }
    }

    #[test]
    fn a_command_runs_in_the_project_folder_and_keeps_its_output() {
        let host = Host::new();
        let id = host.start(shell_task(
            "for n in one two; do\n  echo \"$n 'q' \\\\ \"\ndone\ntouch made-here",
        ));
        let run = host.finished(&id);
        assert_eq!(run["status"], "succeeded", "{run}");
        assert_eq!(run["summary"], "one 'q' \\\ntwo 'q' \\");
        assert!(host.dir.path().join("made-here").is_file());
        assert_eq!(run["automationSnapshot"]["action"], "shell");
        let task = host.svc.db.schedule(&id).expect("read").expect("schedule");
        assert_eq!(task["lastStatus"], "succeeded");
        assert_eq!(task["enabled"], true);
        // No conversation is created for a command.
        let thread = host
            .svc
            .db
            .execute_op("read_thread", &json!({ "id": run["threadId"] }))
            .expect("thread");
        assert!(thread.is_null());
    }

    fn host_with_repositories() -> Host {
        use crate::repositories::tests::{git, seed_project};
        use std::fs;

        let host = Host::new();
        let group = host.dir.path().join("group");
        for name in ["one", "two"] {
            let repo = group.join(name);
            fs::create_dir_all(&repo).unwrap();
            git(&repo, &["init", "-q", "-b", "main"]);
            fs::write(repo.join("file"), "committed").unwrap();
            git(&repo, &["add", "file"]);
            git(&repo, &["commit", "-qm", "base"]);
            fs::write(repo.join("file"), "unsaved").unwrap();
        }
        seed_project(&host.svc.db, "p", &group);
        host
    }

    #[test]
    fn selected_repositories_receive_shell_edits_only_in_linked_checkouts() {
        use std::fs;

        let host = host_with_repositories();
        let group = host.dir.path().join("group");
        let mut task = shell_task("for name in one two; do printf edited >> $name/file; done");
        task["repositories"] = json!([{"repositoryId":"one"},{"repositoryId":"two"}]);
        let run = host.finished(&host.start(task));
        assert_eq!(run["status"], "succeeded", "{run}");
        for name in ["one", "two"] {
            assert_eq!(
                fs::read_to_string(group.join(name).join("file")).unwrap(),
                "unsaved"
            );
        }
        let rows = host.svc.db.worktree_repositories(None, Some("p")).unwrap();
        assert_eq!(rows.len(), 2);
        for row in rows {
            let checkout = std::path::Path::new(&row.checkout_path);
            assert!(checkout.join(".git").is_file());
            assert_eq!(
                fs::read_to_string(checkout.join("file")).unwrap(),
                "committededited"
            );
        }
    }

    #[test]
    fn refused_schedule_launch_rolls_back_without_starting_setup() {
        let host = host_with_repositories();
        host.native
            .try_dispatch(
                "updateProjectRepository",
                &json!({
                    "projectId":"p", "repositoryId":"one",
                    "patch":{"setupScript":"touch \"$PORACODE_PROJECT_ROOT/setup-ran\""}
                }),
            )
            .unwrap()
            .unwrap();
        let (subscription, events) = host.svc.events.subscribe();
        let mut task = shell_task("check");
        task["automation"]["action"] = json!("agent");
        task["agentKind"] = json!("fixture");
        task["config"] = json!({"model":"default","runtimeVariant":"missing-runtime"});
        task["repositories"] = json!([{"repositoryId":"one"}]);
        let run = host.finished(&host.start(task));
        host.svc.events.unsubscribe(&subscription);
        assert_eq!(run["status"], "failed", "{run}");
        assert!(
            run["error"].as_str().unwrap().contains("missing-runtime"),
            "{run}"
        );
        // A terminal reset is published synchronously before process spawn,
        // even if rollback would kill the script before it wrote its marker.
        assert!(
            !events
                .try_iter()
                .any(|(_, event)| event.contains("shell:worktree-setup:"))
        );
        assert!(!host.dir.path().join("group/setup-ran").exists());
        assert!(
            host.svc
                .db
                .worktree_repositories(None, Some("p"))
                .unwrap()
                .is_empty()
        );
        for project in std::fs::read_dir(host.dir.path().join("worktrees")).unwrap() {
            assert!(
                std::fs::read_dir(project.unwrap().path())
                    .unwrap()
                    .next()
                    .is_none()
            );
        }
    }

    #[test]
    fn missing_selection_never_falls_back_to_the_source() {
        let host = Host::new();
        let mut task = shell_task("touch unexpected");
        task["repositories"] = json!([{"repositoryId":"missing"}]);
        let run = host.finished(&host.start(task));
        assert_eq!(run["status"], "failed", "{run}");
        assert!(!host.dir.path().join("unexpected").exists());
    }

    #[test]
    fn a_failing_command_fails_with_its_status_and_reads_no_input() {
        let host = Host::new();
        let id = host.start(shell_task(
            "read answer || echo 'no input'\nsh -c 'exit 7'\necho unreachable",
        ));
        let run = host.finished(&id);
        assert_eq!(run["status"], "failed", "{run}");
        assert_eq!(run["error"], "The command exited with code 7.");
        assert_eq!(run["result"]["stopReason"], "command-failed");
        assert_eq!(run["summary"], "no input");
    }

    #[test]
    fn output_longer_than_the_terminal_keeps_is_not_lost() {
        let host = Host::new();
        let id = host.start(shell_task("seq 1 60000; echo the end; exit 3"));
        let run = host.finished(&id);
        assert_eq!(run["error"], "The command exited with code 3.", "{run}");
        let summary = run["summary"].as_str().expect("summary");
        assert!(summary.ends_with("\n60000\nthe end"), "{summary}");
    }

    #[test]
    fn a_stopping_host_records_the_run_with_its_output() {
        let host = Host::new();
        let id = host.start(shell_task("echo started; sleep 60"));
        let shell = host.run(&id)["threadId"].as_str().expect("id").to_owned();
        host.wait("output", || {
            host.svc.schedule_shell_items(&shell)["summary"] == "started"
        });
        // The desktop app stops its terminals before the schedules.
        host.native.terminal().clean_shutdown();
        host.svc.shutdown();
        let run = host.run(&id);
        assert_eq!(run["status"], "interrupted", "{run}");
        assert_eq!(run["result"]["stopReason"], "host-shutdown");
        assert_eq!(run["summary"], "started");
    }

    #[test]
    fn cancel_and_the_time_limit_stop_the_command() {
        let host = Host::new();
        for cancel in [true, false] {
            let id = host.start(shell_task("echo started; sleep 60; echo late"));
            let shell = host.run(&id)["threadId"].as_str().expect("id").to_owned();
            host.wait("output", || {
                host.svc.schedule_shell_items(&shell)["summary"] == "started"
            });
            if cancel {
                let run = host.run(&id)["id"].as_str().expect("id").to_owned();
                assert!(host.svc.cancel_schedule_run(&run).expect("cancel"));
            } else {
                host.svc.expire_schedule_runs(now_ms() + 61_000);
            }
            let run = host.run(&id);
            let status = if cancel { "cancelled" } else { "failed" };
            assert_eq!(run["status"], status);
            assert_eq!(run["summary"], "started");
            host.wait("shell end", || !host.native.terminal().tracks_shell(&shell));
        }
    }
}
