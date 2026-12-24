use super::super::mock_http::MockHttpServer;
use super::*;

/// A checkout whose only remote is `url`.
fn checkout_of(url: &'static str) -> impl Fn(&Place, &Invocation) -> Result<ToolOutput, RunError> {
    move |_, invocation| {
        let args = invocation.args.join(" ");
        match invocation.program.as_str() {
            "git" if args == "remote -v" => ok(&format!("origin\t{url} (fetch)\n")),
            "git" if args.starts_with("remote get-url") => ok(&format!("{url}\n")),
            "git" => fail(128, "fatal: no upstream configured"),
            "glab" if args.starts_with("config get token") => ok("glab-token\n"),
            _ => fail(1, "unexpected"),
        }
    }
}

fn repository_of(
    env: &[(&str, &str)],
    files: &[(&str, &str)],
    url: &'static str,
) -> (Value, Vec<super::super::mock_http::RecordedRequest>) {
    let host = MockHttpServer::start(vec![(200, json!({ "username": "me", "login": "me" }))]);
    let (mut service, _runtime, dir) = fake_machine(env, files, checkout_of(url));
    service.api_root_override = Some(host.base_url.clone());
    let found = service
        .dispatch(
            "forgeGetRepository",
            &json!({ "projectLocation": { "kind": "posix", "path": dir.path() } }),
        )
        .unwrap();
    (found["repository"].clone(), host.requests())
}

#[test]
fn a_glab_login_makes_its_host_gitlab() {
    let (repository, requests) = repository_of(
        &[("GLAB_CONFIG_DIR", "/cfg/glab")],
        &[(
            "/cfg/glab/config.yml",
            "hosts:\n  gitlab.corp.example:\n    token: stored\n    api_protocol: https\n",
        )],
        "git@gitlab.corp.example:team/sub/app.git",
    );
    assert_eq!(repository["forge"], "gitlab");
    assert_eq!(repository["host"], "https://gitlab.corp.example");
    assert_eq!(repository["repository"], "team/sub/app");
    assert_eq!(repository["account"]["login"], "me");
    assert_eq!(repository["capabilities"]["viewedFiles"], "host");
    assert!(
        requests[0]
            .head
            .contains("authorization: bearer glab-token")
    );
}

#[test]
fn a_tea_login_is_found_by_its_ssh_host() {
    let (repository, requests) = repository_of(
        &[("TEA_CONFIG", "/cfg/tea.yml")],
        &[(
            "/cfg/tea.yml",
            "logins:\n  - name: work\n    url: https://code.corp.example\n    ssh_host: ssh.corp.example\n    token: tea-token\n    user: me\n    default: true\n",
        )],
        "git@ssh.corp.example:team/app.git",
    );
    assert_eq!(repository["forge"], "gitea");
    assert_eq!(repository["host"], "https://code.corp.example");
    assert_eq!(repository["repository"], "team/app");
    assert_eq!(repository["capabilities"]["viewedFiles"], "host");
    assert!(requests[0].head.contains("authorization: token tea-token"));
}

#[test]
fn a_configured_host_variable_names_the_forge_and_its_base_path() {
    let (repository, requests) = repository_of(
        &[
            ("GITLAB_HOST", "git.corp.example"),
            ("GITLAB_SUBFOLDER", "/gitlab/"),
            ("GITLAB_TOKEN", "env-token"),
        ],
        &[],
        "https://git.corp.example/gitlab/team/app.git",
    );
    assert_eq!(repository["forge"], "gitlab");
    assert_eq!(repository["host"], "https://git.corp.example/gitlab");
    assert_eq!(repository["repository"], "team/app");
    assert!(requests[0].head.contains("authorization: bearer env-token"));

    for (variable, forge) in [
        ("FORGEJO_HOST", "forgejo"),
        ("GITEA_HOST", "gitea"),
        ("CAFE_HOST", "gitcafe"),
    ] {
        let (repository, requests) = repository_of(
            &[(variable, "https://code.corp.example/api")],
            &[],
            "git@code.corp.example:team/app.git",
        );
        assert_eq!(repository["forge"], forge);
        assert_eq!(repository["host"], "https://code.corp.example");
        assert!(requests.is_empty(), "no token is configured");
    }
}

#[test]
fn a_login_for_another_host_neither_names_the_forge_nor_gets_the_remote() {
    let (repository, requests) = repository_of(
        &[
            ("GITLAB_HOST", "git.other.example"),
            ("GITLAB_TOKEN", "env-token"),
        ],
        // An Enterprise host `gh` is signed in to.
        &[(
            GH_REPOSITORY,
            r#"{"nameWithOwner":"team/app","url":"https://git.corp.example/team/app"}"#,
        )],
        "git@git.corp.example:team/app.git",
    );
    assert_eq!(repository["forge"], "github");
    assert_eq!(repository["host"], "https://git.corp.example");
    assert!(requests.is_empty());
}
