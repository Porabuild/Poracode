//! What the host reads, writes and runs on behalf of an ACP agent stays inside
//! the thread's workspace.

use std::collections::BTreeMap;
use std::path::Path;

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

struct Sink;
impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, _: Value) {}
}

fn handler(state: &Path, project: &Path) -> HostAcpHandler {
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(state)).expect("execd");
    HostAcpHandler {
        services: AcpClientCapabilities::all(),
        broker: PendingRequestBroker::new("thread", Arc::new(Sink)),
        terminals: AcpTerminalRegistry::new(
            Arc::new(execd),
            project.to_string_lossy().into_owned(),
            None,
        ),
        auto_approve: false,
        agent_dirs: Vec::new(),
        call_args: Default::default(),
        normalize_request: None,
        normalize_call: None,
        elicitation: None,
        reply_watch: None,
        extension: None,
    }
}

fn link_dir(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("symlink");
    // A junction needs no privilege, unlike a symbolic link.
    #[cfg(windows)]
    assert!(
        std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .args([link, target])
            .output()
            .expect("mklink")
            .status
            .success()
    );
}

struct Workspace {
    _dir: tempfile::TempDir,
    project: std::path::PathBuf,
    outside: std::path::PathBuf,
    handler: HostAcpHandler,
}

fn workspace() -> Workspace {
    let dir = tempfile::tempdir().expect("temporary directory");
    let project = dir.path().join("project");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&project).expect("project");
    std::fs::create_dir_all(&outside).expect("outside");
    std::fs::write(outside.join("secret.txt"), "secret").expect("secret");
    let handler = handler(dir.path(), &project);
    Workspace {
        _dir: dir,
        project,
        outside,
        handler,
    }
}

impl Workspace {
    fn read(&mut self, path: &str) -> Result<Value, RpcError> {
        self.handler.fs_read_text_file(json!({ "path": path }))
    }

    fn write(&mut self, path: &str) -> Result<Value, RpcError> {
        self.handler
            .fs_write_text_file(json!({ "path": path, "content": "changed" }))
    }

    fn path(&self, base: &Path, rest: &str) -> String {
        format!("{}/{rest}", base.to_string_lossy())
    }

    fn assert_refused(&mut self, path: &str) {
        let read = self.read(path).expect_err("read must be refused");
        assert_eq!(read.code, -32602, "{path}: {}", read.message);
        let write = self.write(path).expect_err("write must be refused");
        assert_eq!(write.code, -32602, "{path}: {}", write.message);
    }
}

#[test]
fn files_inside_the_workspace_are_read_and_written() {
    let mut fixture = workspace();
    let nested = fixture.path(&fixture.project, "new/deeper/file.txt");
    fixture.write(&nested).expect("write a new file");
    assert_eq!(fixture.read(&nested).expect("read")["content"], "changed");
    assert_eq!(
        fixture.read("new/deeper/file.txt").expect("relative")["content"],
        "changed"
    );
    assert_eq!(
        fixture
            .read("new/../new/deeper/./file.txt")
            .expect("dot segments")["content"],
        "changed"
    );
    let missing = fixture.read("absent.txt").expect_err("missing file");
    assert_eq!(missing.code, -32002, "{}", missing.message);
}

#[test]
fn paths_outside_the_workspace_are_refused() {
    let mut fixture = workspace();
    let absolute = fixture.path(&fixture.outside, "secret.txt");
    let climbing = fixture.path(&fixture.project, "../outside/secret.txt");
    let sibling = format!("{}-sibling/file.txt", fixture.project.to_string_lossy());
    for path in [
        absolute.as_str(),
        climbing.as_str(),
        sibling.as_str(),
        "../outside/secret.txt",
        "sub/../../outside/secret.txt",
        "../outside/planted.txt",
    ] {
        fixture.assert_refused(path);
    }
    #[cfg(windows)]
    for path in [
        r"\\server\share\secret.txt",
        r"\\?\C:\Windows\win.ini",
        r"sub\..\..\outside\secret.txt",
        r".. \outside\secret.txt",
    ] {
        fixture.assert_refused(path);
    }
    assert!(!fixture.outside.join("planted.txt").exists());
    assert_eq!(
        std::fs::read_to_string(fixture.outside.join("secret.txt")).expect("secret"),
        "secret"
    );
}

#[test]
fn links_that_leave_the_workspace_are_refused() {
    let mut fixture = workspace();
    link_dir(&fixture.outside, &fixture.project.join("link"));
    fixture.assert_refused("link/secret.txt");
    fixture.assert_refused("link/planted.txt");
    fixture.assert_refused("link/new/planted.txt");
    assert!(!fixture.outside.join("planted.txt").exists());

    let gone = fixture.outside.join("gone");
    std::fs::create_dir(&gone).expect("target");
    link_dir(&gone, &fixture.project.join("dangling"));
    std::fs::remove_dir(&gone).expect("remove target");
    let refused = fixture
        .write("dangling/planted.txt")
        .expect_err("a dangling link is not a missing folder");
    assert_eq!(refused.code, -32602, "{}", refused.message);
    assert!(!gone.exists());

    // A link that stays inside is an ordinary path.
    std::fs::create_dir(fixture.project.join("real")).expect("inside");
    link_dir(
        &fixture.project.join("real"),
        &fixture.project.join("inside"),
    );
    fixture.write("inside/file.txt").expect("write through");
    assert!(fixture.project.join("real/file.txt").exists());
}

#[test]
fn terminals_start_only_inside_the_workspace() {
    let mut fixture = workspace();
    link_dir(&fixture.outside, &fixture.project.join("link"));
    std::fs::create_dir(fixture.project.join("sub")).expect("sub");
    std::fs::write(fixture.project.join("file.txt"), "text").expect("file");
    let outside = fixture.outside.to_string_lossy().into_owned();
    for cwd in [outside.as_str(), "..", "link", "file.txt", "absent"] {
        let refused = fixture
            .handler
            .terminal_create(json!({ "command": "git --version", "cwd": cwd }))
            .expect_err("cwd must be refused");
        assert!(
            matches!(refused.code, -32602 | -32002),
            "{cwd}: {refused:?}"
        );
    }
    for params in [
        json!({ "command": "git --version" }),
        json!({ "command": "git --version", "cwd": "sub" }),
    ] {
        let terminal = fixture
            .handler
            .terminal_create(params)
            .expect("cwd inside the workspace");
        fixture
            .handler
            .terminal_wait_for_exit(terminal.clone())
            .expect("exit");
        fixture.handler.terminal_release(terminal).expect("release");
    }
}

/// A user's home that does not exist, so the rules are tested without touching
/// a real one.
const HOME: &str = if cfg!(windows) {
    r"C:\Users\poracode-nobody"
} else {
    "/home/poracode-nobody"
};

fn allows(root: &str, agent_dirs: &[&str], rest: &str, access: AcpAccess) -> bool {
    let agent_dirs: Vec<String> = agent_dirs.iter().map(|dir| (*dir).to_owned()).collect();
    let workspace = AcpWorkspace {
        root,
        wsl: None,
        agent_dirs: &agent_dirs,
    };
    workspace
        .authorize(&format!("{HOME}/{rest}"), access)
        .is_ok()
}

#[test]
fn skill_folders_are_read_only_and_the_provider_folder_is_writable() {
    let dir = tempfile::tempdir().expect("temporary directory");
    let root = dir.path().to_string_lossy().into_owned();
    for (rest, read, write) in [
        (".agents/skills/review/SKILL.md", true, false),
        (".claude/commands/fix.md", true, false),
        (".provider/sessions/plan.md", true, true),
        (".agents/skills", false, false),
        (".agents/notes.md", false, false),
        (".agents/skills/../../.ssh/id_ed25519", false, false),
        (".ssh/id_ed25519", false, false),
        (".profile", false, false),
    ] {
        let dirs = [".provider"];
        assert_eq!(allows(&root, &dirs, rest, AcpAccess::Read), read, "{rest}");
        assert_eq!(
            allows(&root, &dirs, rest, AcpAccess::Write),
            write,
            "{rest}"
        );
        assert!(!allows(&root, &dirs, rest, AcpAccess::Terminal), "{rest}");
    }
}

#[test]
fn a_profile_folder_is_the_agents_in_place_of_the_home_one() {
    let dir = tempfile::tempdir().expect("temporary directory");
    let root = dir.path().to_string_lossy().into_owned();
    let env = BTreeMap::from([(
        "GROK_HOME".to_owned(),
        format!(
            "{HOME}{0}data{0}grok-profiles{0}ns{0}work",
            std::path::MAIN_SEPARATOR
        ),
    )]);
    let dirs = acp_profiles::home_dirs("grok", &env);
    let dirs: Vec<&str> = dirs.iter().map(String::as_str).collect();
    for (rest, open) in [
        ("data/grok-profiles/ns/work/sessions/plan.md", true),
        ("data/grok-profiles/ns/work", false),
        ("data/grok-profiles/ns/other/auth.json", false),
        (".grok/auth.json", false),
    ] {
        assert_eq!(allows(&root, &dirs, rest, AcpAccess::Write), open, "{rest}");
        assert!(!allows(&root, &dirs, rest, AcpAccess::Terminal), "{rest}");
    }
    // Any other `GROK_HOME` opens only the usual folder.
    let separator = std::path::MAIN_SEPARATOR;
    for home in [
        HOME.to_owned(),
        format!("{HOME}{separator}grok-profiles{separator}..{separator}.."),
    ] {
        let env = BTreeMap::from([("GROK_HOME".to_owned(), home)]);
        assert_eq!(acp_profiles::home_dirs("grok", &env), [".grok"]);
    }
    assert!(acp_profiles::home_dirs("kimi", &env).is_empty());
}

#[test]
fn a_thread_on_the_home_directory_is_not_restricted() {
    for access in [AcpAccess::Read, AcpAccess::Write, AcpAccess::Terminal] {
        assert!(allows(HOME, &[], ".ssh/config", access));
    }
}

#[test]
fn a_missing_project_skill_falls_back_to_the_users_copy() {
    let workspace = AcpWorkspace {
        root: if cfg!(windows) {
            r"C:\work\project"
        } else {
            "/work/project"
        },
        wsl: None,
        agent_dirs: &[],
    };
    let skill = workspace.global_skill(".agents/skills/review/SKILL.md");
    let home = std::env::home_dir().expect("home");
    let expected = home.join(".agents").join("skills").join("review");
    if let Some(skill) = skill {
        assert_eq!(Path::new(&skill), expected.join("SKILL.md"));
    } else {
        // A home outside the usual user folders has no fallback.
        assert!(!home.to_string_lossy().contains("Users"), "{home:?}");
    }
    for other in ["src/main.rs", ".agents/skills", "../.agents/skills/a/b"] {
        assert_eq!(workspace.global_skill(other), None, "{other}");
    }
}

#[test]
fn a_file_that_is_not_utf8_is_still_read() {
    let mut workspace = workspace();
    let file = workspace.project.join("latin.txt");
    std::fs::write(&file, b"caf\xe9\n").expect("file");
    let read = workspace.read(&file.to_string_lossy()).expect("read");
    assert_eq!(read["content"], "caf\u{fffd}\n");
}
