#![allow(clippy::unwrap_used)]

use std::collections::BTreeMap;

use super::super::super::forges::{Invocation, Place, RunError, ToolOutput};
use super::*;
use tempfile::TempDir;

/// Stands in for `ssh`, and records what was asked of it.
struct FakeSsh {
    calls: Mutex<Vec<(Place, Invocation)>>,
    output: Option<String>,
    env: BTreeMap<String, String>,
}

impl ForgeRuntime for FakeSsh {
    fn run(&self, place: &Place, invocation: &Invocation) -> Result<ToolOutput, RunError> {
        self.calls
            .lock()
            .unwrap()
            .push((place.clone(), invocation.clone()));
        let stdout = self.output.clone().ok_or(RunError::Missing)?;
        Ok(ToolOutput {
            code: Some(0),
            stdout,
            stderr: String::new(),
        })
    }

    fn environment(&self, _place: &Place) -> BTreeMap<String, String> {
        self.env.clone()
    }

    fn read_file(&self, _place: &Place, _path: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
}

fn fake_ssh(output: Option<&str>, env: &[(&str, &str)]) -> Arc<FakeSsh> {
    Arc::new(FakeSsh {
        calls: Mutex::default(),
        output: output.map(str::to_owned),
        env: env
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect(),
    })
}

fn info(url: &str) -> GitRemoteInfo {
    parse_remote_url(url).unwrap()
}

fn host(path: &str) -> ProjectLocation {
    ProjectLocation::Posix {
        path: path.to_owned(),
        remote_server_id: None,
    }
}

const ALIAS: &str = "git@github.com-work:Team/app.git";

fn resolved(ssh: &Arc<FakeSsh>, url: &str) -> String {
    RemoteIdentity::new(ssh.clone())
        .resolve(&host("/repo"), info(url), Some(false))
        .url
}

#[test]
fn an_ssh_alias_is_published_as_the_repository_ssh_reaches() {
    let ssh = fake_ssh(
        Some("hostname github.com\nport 22\nproxycommand none\nproxyjump none\n"),
        &[],
    );
    let remote = RemoteIdentity::new(ssh.clone()).resolve(&host("/repo"), info(ALIAS), Some(false));
    assert_eq!(remote.url, "https://github.com/Team/app.git");
    assert_eq!(
        (
            remote.platform.as_str(),
            remote.owner.as_str(),
            remote.repo.as_str()
        ),
        ("github", "Team", "app")
    );
    let calls = ssh.calls.lock().unwrap();
    assert_eq!(calls[0].1.program, "ssh");
    assert_eq!(
        calls[0].1.args,
        ["-G", "-l", "git", "--", "github.com-work"]
    );
    assert!(calls[0].1.timeout <= Duration::from_secs(10));
}

#[test]
fn the_user_and_port_reach_ssh_and_a_hostname_is_never_an_option() {
    let ssh = fake_ssh(Some("hostname git.example\n"), &[]);
    resolved(&ssh, "ssh://alice@-alias:2222/org/repo");
    assert_eq!(
        ssh.calls.lock().unwrap()[0].1.args,
        ["-G", "-l", "alice", "-p", "2222", "--", "-alias"]
    );
}

#[test]
fn azure_ssh_paths_keep_their_meaning() {
    let ssh = fake_ssh(Some("hostname ssh.dev.azure.com\n"), &[]);
    let url = "git@ssh.dev.azure.com:v3/acme/project/repo.git";
    let remote = RemoteIdentity::new(ssh).resolve(&host("/repo"), info(url), Some(false));
    assert_eq!(
        remote.url,
        "https://ssh.dev.azure.com/v3/acme/project/repo.git"
    );
    assert_eq!(
        (remote.owner.as_str(), remote.repo.as_str()),
        ("project", "repo")
    );
}

#[test]
fn an_unproven_route_keeps_the_configured_url() {
    for output in [
        Some("hostname github.com\nport 2222\n"),
        Some("hostname github.com\nproxycommand ssh gateway nc %h %p\n"),
        Some("hostname github.com\nproxyjump gateway\n"),
        Some("hostname invalid/path\n"),
        Some(""),
        None,
    ] {
        assert_eq!(resolved(&fake_ssh(output, &[]), ALIAS), ALIAS, "{output:?}");
    }
}

#[test]
fn a_custom_ssh_command_keeps_the_configured_url_without_running_ssh() {
    for key in ["GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT"] {
        let ssh = fake_ssh(Some("hostname github.com\n"), &[(key, "custom")]);
        assert_eq!(resolved(&ssh, ALIAS), ALIAS, "{key}");
        assert!(ssh.calls.lock().unwrap().is_empty(), "{key}");
    }
    let ssh = fake_ssh(Some("hostname github.com\n"), &[]);
    let remote = RemoteIdentity::new(ssh.clone()).resolve(&host("/repo"), info(ALIAS), Some(true));
    assert_eq!(remote.url, ALIAS);
    assert!(ssh.calls.lock().unwrap().is_empty());
}

#[test]
fn only_safe_ssh_origins_are_looked_up() {
    let ssh = fake_ssh(Some("hostname github.com\n"), &[]);
    for url in [
        "https://github.com/Team/app.git",
        "ssh://%24%28touch%20pwn%29@alias/org/repo",
        "git@$(command):org/repo",
    ] {
        assert_eq!(resolved(&ssh, url), url);
    }
    assert!(ssh.calls.lock().unwrap().is_empty());
}

#[test]
fn one_lookup_serves_every_repository_behind_the_same_route() {
    let ssh = fake_ssh(Some("hostname github.com\n"), &[]);
    let identity = RemoteIdentity::new(ssh.clone());
    for repo in ["one", "two", "one"] {
        let url = format!("git@github.com-work:Team/{repo}.git");
        let remote = identity.resolve(&host("/repo"), info(&url), Some(false));
        assert_eq!(remote.url, format!("https://github.com/Team/{repo}.git"));
    }
    assert_eq!(ssh.calls.lock().unwrap().len(), 1);

    let missing = fake_ssh(None, &[]);
    let identity = RemoteIdentity::new(missing.clone());
    identity.resolve(&host("/repo"), info(ALIAS), Some(false));
    identity.resolve(&host("/repo"), info(ALIAS), Some(false));
    assert_eq!(missing.calls.lock().unwrap().len(), 1);
}

#[test]
fn a_wsl_project_is_looked_up_in_its_distro() {
    let ssh = fake_ssh(Some("hostname github.com\n"), &[]);
    let identity = RemoteIdentity::new(ssh.clone());
    let wsl = ProjectLocation::Wsl {
        distro: "Ubuntu".to_owned(),
        linux_path: "/repo".to_owned(),
        unc_path: r"\\wsl$\Ubuntu\repo".to_owned(),
        remote_server_id: None,
    };
    identity.resolve(&host("/repo"), info(ALIAS), Some(false));
    identity.resolve(&wsl, info(ALIAS), Some(false));
    let calls = ssh.calls.lock().unwrap();
    assert_eq!(calls.len(), 2, "each machine has its own SSH configuration");
    assert_eq!(
        calls[1].0,
        Place::Wsl {
            distro: "Ubuntu".to_owned(),
            cwd: "/repo".to_owned()
        }
    );
}

#[test]
fn status_publishes_the_confirmed_origin() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let output = super::super::super::binary_exec::hidden_command("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}");
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    git(&["init", "-b", "main"]);
    git(&["config", "user.name", "Test User"]);
    git(&["config", "user.email", "test@example.com"]);
    git(&["commit", "--allow-empty", "-m", "initial commit"]);
    git(&["remote", "add", "origin", ALIAS]);
    git(&["config", "branch.main.remote", "origin"]);
    git(&["config", "branch.main.merge", "refs/heads/main"]);
    let mut service =
        GitWorkspaceService::new(tmp.path().to_path_buf(), Arc::new(EventBus::new()), |_| {
            Ok(())
        });
    service.remote_identity = RemoteIdentity::new(fake_ssh(Some("hostname github.com\n"), &[]));
    let location = json!({ "kind": "posix", "path": repo.to_string_lossy() });
    let status = service
        .dispatch("getGitStatus", &json!({ "projectLocation": location }))
        .unwrap();
    assert_eq!(
        status["remoteInfo"]["url"],
        "https://github.com/Team/app.git"
    );

    // The bundled helper reports the same remote with its own override evidence.
    let location = host(&repo.to_string_lossy());
    let entry = |overrides: bool| {
        json!({
            "isRepo": true, "branch": "main", "tracking": "", "hasRemote": true,
            "remoteOutput": format!("origin\t{ALIAS} (fetch)\n"), "hasSshOverrides": overrides,
            "ahead": 0, "behind": 0, "staged": [], "unstaged": [],
            "totalInsertions": 0, "totalDeletions": 0,
        })
    };
    let url = |overrides| {
        service
            .decode_helper_status(&location, "full", &entry(overrides))
            .unwrap()
            .remote_info
            .unwrap()
            .url
    };
    assert_eq!(url(false), "https://github.com/Team/app.git");
    assert_eq!(url(true), ALIAS);

    // An SSH origin can only repair a tracking ref once it is confirmed.
    let head = git(&["rev-parse", "HEAD"]);
    let reconciled = service
        .dispatch(
            "gitReconcileTrackingRef",
            &json!({
                "projectLocation": { "kind": "posix", "path": repo.to_string_lossy() },
                "mode": "pull-request", "branch": "main", "remote": "origin",
                "pr": { "isCrossRepository": false, "headSha": head, "state": "open" },
                "repository": { "host": "https://github.com", "repository": "Team/app" },
            }),
        )
        .unwrap();
    assert_eq!(reconciled["changed"], true, "{reconciled}");

    git(&["config", "core.sshcommand", "ssh -F work.conf"]);
    let status = service
        .dispatch(
            "getGitStatus",
            &json!({ "projectLocation": { "kind": "posix", "path": repo.to_string_lossy() } }),
        )
        .unwrap();
    assert_eq!(status["remoteInfo"]["url"], ALIAS);
    service.clean_shutdown();
}
