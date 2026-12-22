#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;

#[test]
fn parses_git_remote_urls_across_forges() {
    let gh = parse_forge_remote("git@github.com:Porabuild/Poracode.git", "origin").unwrap();
    assert_eq!(gh.host, "https://github.com");
    assert_eq!(gh.path, "Porabuild/Poracode");
    assert_eq!(known_forge(&gh.host), Some(ForgeKind::GitHub));

    let gl = parse_forge_remote("https://gitlab.com/org/team/sub/repo.git", "origin").unwrap();
    assert_eq!(gl.host, "https://gitlab.com");
    assert_eq!(gl.path, "org/team/sub/repo");
    assert_eq!(known_forge(&gl.host), Some(ForgeKind::GitLab));

    let gitea = parse_forge_remote("ssh://git@gitea.com:2222/alice/demo.git", "upstream").unwrap();
    assert_eq!(gitea.host, "https://gitea.com");
    assert_eq!(gitea.path, "alice/demo");
    assert_eq!(gitea.remote, "upstream");
    assert_eq!(known_forge(&gitea.host), Some(ForgeKind::Gitea));

    let bb = parse_forge_remote("https://bitbucket.org/acme/widget.git", "origin").unwrap();
    assert_eq!(bb.host, "https://bitbucket.org");
    assert_eq!(bb.path, "acme/widget");
    assert_eq!(known_forge(&bb.host), Some(ForgeKind::Bitbucket));

    let az_https =
        parse_forge_remote("https://dev.azure.com/myorg/myproj/_git/myrepo", "origin").unwrap();
    assert_eq!(az_https.host, "https://dev.azure.com/myorg");
    assert_eq!(az_https.path, "myproj/myrepo");
    assert_eq!(known_forge(&az_https.host), Some(ForgeKind::AzureDevOps));

    let az_ssh =
        parse_forge_remote("git@ssh.dev.azure.com:v3/myorg/myproj/myrepo", "origin").unwrap();
    assert_eq!(az_ssh.host, "https://dev.azure.com/myorg");
    assert_eq!(az_ssh.path, "myproj/myrepo");

    let line =
        parse_git_remote_fetch_line("origin\tgit@github.com:a/b.git (fetch) [blob:none]").unwrap();
    assert_eq!(
        line,
        ("origin".to_owned(), "git@github.com:a/b.git".to_owned())
    );
    assert!(parse_git_remote_fetch_line("origin\tgit@github.com:a/b.git (push)").is_none());
}

#[test]
fn maps_pr_states_accurately() {
    assert_eq!(map_pr_state("MERGED", false), "merged");
    assert_eq!(map_pr_state("MERGED", true), "merged");
    assert_eq!(map_pr_state("CLOSED", false), "closed");
    assert_eq!(map_pr_state("DECLINED", false), "closed");
    assert_eq!(map_pr_state("OPEN", true), "draft");
    assert_eq!(map_pr_state("OPEN", false), "open");
    assert_eq!(map_pr_state("opened", false), "open");
}

#[test]
fn forge_get_repository_on_temp_git_repo() {
    let dir = tempfile::tempdir().expect("tempdir");
    let repo_path = dir.path().join("repo");
    fs::create_dir_all(&repo_path).expect("mkdir");
    let init = Command::new("git")
        .current_dir(&repo_path)
        .args(["init"])
        .output()
        .expect("git init");
    assert!(init.status.success());
    let add_remote = Command::new("git")
        .current_dir(&repo_path)
        .args([
            "remote",
            "add",
            "origin",
            "https://gitlab.com/acme/sub/proj.git",
        ])
        .output()
        .expect("git remote add");
    assert!(add_remote.status.success());

    let svc = ForgeService::new(dir.path().to_path_buf(), Arc::new(EventBus::new()));
    assert!(svc.handles_method("forgeGetRepository"));
    assert!(svc.handles_method("ghListPullRequests"));
    assert!(!svc.handles_method("unknownMethod"));

    let res = svc
        .dispatch(
            "forgeGetRepository",
            &json!({
                "projectLocation": {
                    "kind": "posix",
                    "path": repo_path.to_string_lossy()
                }
            }),
        )
        .expect("dispatch forgeGetRepository");

    let repository = &res["repository"];
    assert_eq!(repository["forge"], "gitlab");
    assert_eq!(repository["host"], "https://gitlab.com");
    assert_eq!(repository["repository"], "acme/sub/proj");
    assert_eq!(repository["remote"], "origin");
    assert_eq!(repository["capabilities"]["viewedFiles"], "host");
}
