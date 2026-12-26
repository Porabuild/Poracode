use super::*;

const WORKFLOW: &str = r#"
name: Release
# Run by hand with workflow_dispatch.
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      version:
        description: Version to release
        required: true
      channel:
        type: choice
        default: stable
        options: [stable, nightly, 2]
      dry_run:
        type: boolean
        default: false
"#;

/// A GitHub project where `gh workflow view` answers `view`.
fn definition(
    view: impl Fn() -> Result<ToolOutput, RunError> + Send + Sync + 'static,
) -> Result<Value, String> {
    let (service, _runtime, dir) = fake(move |_, invocation| {
        let args = invocation.args.join(" ");
        match invocation.program.as_str() {
            "git" if args == "remote -v" => ok("origin\thttps://github.com/acme/app.git (fetch)\n"),
            "gh" if args.starts_with("workflow view 7 --yaml --ref main") => view(),
            "gh" if args.contains("default_branch") || args.contains("defaultBranchRef") => {
                ok("main\n")
            }
            "gh" if args.starts_with("auth status") => ok("{\"hosts\":{}}"),
            _ => fail(1, "unexpected command"),
        }
    });
    let location = json!({ "kind": "windows", "path": dir.path().to_str().unwrap() });
    service.dispatch(
        "ghGetWorkflowDefinition",
        &json!({ "projectLocation": location, "workflowId": 7 }),
    )
}

#[test]
fn a_workflow_is_offered_with_the_inputs_it_declares() {
    let reply = definition(|| ok(WORKFLOW)).unwrap();
    let definition = &reply["definition"];
    assert_eq!(definition["dispatchable"], true);
    assert_eq!(definition["triggers"], json!(["push", "workflow_dispatch"]));
    assert_eq!(
        definition["inputs"],
        json!([
            { "name": "version", "description": "Version to release", "required": true, "type": "string", "options": [] },
            { "name": "channel", "description": "", "required": false, "type": "choice", "defaultValue": "stable", "options": ["stable", "nightly", "2"] },
            { "name": "dry_run", "description": "", "required": false, "type": "boolean", "defaultValue": false, "options": [] },
        ])
    );
}

#[test]
fn mentioning_dispatch_does_not_make_a_workflow_dispatchable() {
    let reply = definition(|| ok("# workflow_dispatch\non: [push]\n")).unwrap();
    assert_eq!(reply["definition"]["dispatchable"], false);
    assert_eq!(reply["definition"]["triggers"], json!(["push"]));
}

#[test]
fn a_workflow_file_that_cannot_be_read_is_an_error() {
    let missing = definition(|| fail(1, "could not find workflow file release.yml")).unwrap();
    assert_eq!(missing["definition"]["dispatchable"], false);
    let failed = definition(|| fail(1, "HTTP 502"));
    assert!(failed.is_err(), "{failed:?}");
}

#[test]
fn disabled_workflows_are_listed() {
    let (service, _runtime, dir) = fake(move |_, invocation| {
        let args = invocation.args.join(" ");
        match invocation.program.as_str() {
            "git" if args == "remote -v" => ok("origin\thttps://github.com/acme/app.git (fetch)\n"),
            "gh" if args.starts_with("workflow list --all ") => ok(
                r#"[{"id":7,"name":"Old","path":".github/workflows/old.yml","state":"disabled_manually"}]"#,
            ),
            "gh" if args.starts_with("auth status") => ok("{\"hosts\":{}}"),
            _ => fail(1, "unexpected command"),
        }
    });
    let location = json!({ "kind": "windows", "path": dir.path().to_str().unwrap() });
    let reply = service
        .dispatch("ghListWorkflows", &json!({ "projectLocation": location }))
        .unwrap();
    assert_eq!(reply["workflows"][0]["state"], "disabled_manually");
}

#[test]
fn an_older_gh_is_asked_again_without_the_attempt_field() {
    let (service, runtime, dir) = fake(move |_, invocation| {
        let args = invocation.args.join(" ");
        match invocation.program.as_str() {
            "git" if args == "remote -v" => ok("origin\thttps://github.com/acme/app.git (fetch)\n"),
            "gh" if args.starts_with("run list") && args.contains("attempt,") => {
                fail(1, "Unknown JSON field: \"attempt\"")
            }
            "gh" if args.starts_with("run list") => ok(r#"[{"databaseId":9}]"#),
            "gh" if args.contains("default_branch") || args.contains("defaultBranchRef") => {
                ok("main\n")
            }
            "gh" if args.starts_with("auth status") => ok("{\"hosts\":{}}"),
            _ => fail(1, "unexpected command"),
        }
    });
    let location = json!({ "kind": "windows", "path": dir.path().to_str().unwrap() });
    let request = json!({ "projectLocation": location });
    for _ in 0..2 {
        let reply = service.dispatch("ghListWorkflowRuns", &request).unwrap();
        assert_eq!(reply["runs"].as_array().unwrap().len(), 1, "{reply}");
    }
    let calls = runtime.calls.lock().unwrap();
    let lists = calls
        .iter()
        .filter(|(_, call)| call.args.starts_with(&["run".into(), "list".into()]))
        .count();
    // Refused once, then asked without it both times.
    assert_eq!(lists, 3);
}

#[test]
fn default_branch_is_cached_across_workflow_definition_reads() {
    let (service, runtime, dir) = fake(move |_, invocation| {
        let args = invocation.args.join(" ");
        match invocation.program.as_str() {
            "git" if args == "remote -v" => ok("origin\thttps://github.com/acme/app.git (fetch)\n"),
            "gh" if args.contains("default_branch") => ok("main\n"),
            "gh" if args.starts_with("workflow view ") => ok(WORKFLOW),
            "gh" if args.starts_with("auth status") => ok("{\"hosts\":{}}"),
            _ => fail(1, "unexpected command"),
        }
    });
    let location = json!({ "kind": "windows", "path": dir.path().to_str().unwrap() });
    for workflow_id in [7, 8] {
        let reply = service
            .dispatch(
                "ghGetWorkflowDefinition",
                &json!({ "projectLocation": location, "workflowId": workflow_id }),
            )
            .unwrap();
        assert_eq!(reply["definition"]["defaultBranch"], "main");
    }
    let calls = runtime.calls.lock().unwrap();
    let default_branch_calls = calls
        .iter()
        .filter(|(_, call)| call.args.iter().any(|arg| arg.contains("default_branch")))
        .count();
    assert_eq!(default_branch_calls, 1);
}
