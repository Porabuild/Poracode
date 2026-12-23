use std::path::Path;
use std::sync::Arc;

use super::*;
use crate::events::EventBus;

struct Host {
    dir: tempfile::TempDir,
    service: SkillsPluginsService,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let service = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()));
        Self { dir, service }
    }

    fn location(&self) -> Value {
        json!({"kind": "posix", "path": self.dir.path().join("project").to_string_lossy()})
    }

    /// A skill segment whose SKILL.md is under `root`, relative to the home.
    fn skill(&self, root: &str, name: &str, body: &str) -> Value {
        let folder = self.dir.path().join("data/home").join(root).join(name);
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("SKILL.md");
        fs::write(&file, body).unwrap();
        segment(name, &file)
    }
}

fn segment(name: &str, file: &Path) -> Value {
    json!({
        "kind": "skill", "name": name, "path": file.to_string_lossy(),
        "invocation": format!("/{name}"), "provider": "agents", "scope": "global",
    })
}

#[test]
fn a_skill_outside_the_providers_folders_is_inlined_once() {
    let host = Host::new();
    let shared = host.skill(
        ".agents/skills",
        "review",
        "---\nname: review\n---\nSteps\n",
    );
    let own = host.skill(".claude/skills", "local", "Native");
    let segments = json!([{"kind": "text", "content": "go "}, shared, own, shared]);
    let location = host.location();
    let text = host
        .service
        .inline_skills("claude", &location, &segments)
        .unwrap();
    let folder = host
        .dir
        .path()
        .join("data/home/.agents/skills/review")
        .to_string_lossy()
        .replace('\\', "/");
    assert!(text.starts_with(HEADER), "{text}");
    assert_eq!(
        text[HEADER.len()..],
        format!(
            "\n\n<skill name=\"review\" dir={}>\n---\nname: review\n---\nSteps\n</skill>",
            json!(folder)
        )
    );
    // Codex reads the shared folder itself; an unknown provider reads nothing.
    assert!(
        host.service
            .inline_skills("codex", &location, &json!([shared]))
            .is_none()
    );
    assert!(
        host.service
            .inline_skills("some-acp-agent", &location, &json!([own]))
            .unwrap()
            .contains("Native")
    );
}

#[test]
fn only_a_skill_file_of_bounded_size_is_inlined() {
    let host = Host::new();
    let secret = host.dir.path().join("secret.txt");
    fs::write(&secret, "do not send").unwrap();
    let location = host.location();
    let inline = |segment: Value| {
        host.service
            .inline_skills("mock", &location, &json!([segment]))
    };
    assert!(inline(segment("secret", &secret)).is_none());
    assert!(inline(segment("relative", Path::new("SKILL.md"))).is_none());
    let huge = host.skill(
        ".agents/skills",
        "huge",
        &"x".repeat(MAX_SKILL_FILE_BYTES as usize + 1),
    );
    assert!(inline(huge).is_none());
    let long = host.skill(".agents/skills", "long", &"é".repeat(MAX_SKILL_CHARS + 1));
    let text = inline(long).unwrap();
    assert!(text.ends_with("\n[skill content truncated]\n</skill>"));
    assert!(text.chars().count() < MAX_SKILL_CHARS + 500);
}

#[test]
fn a_terminal_gets_a_path_for_a_skill_its_cli_cannot_name() {
    let host = Host::new();
    let shared = host.skill(".agents/skills", "review", "body");
    let location = host.location();
    let rewrite = |agent: &str| {
        host.service
            .prompt_segments(agent, &location, true, &json!([shared]))[0]
            .clone()
    };
    let hint = rewrite("qoder-without-support");
    assert_eq!(hint["kind"], "text");
    assert!(
        hint["content"]
            .as_str()
            .unwrap()
            .starts_with("Use the \"review\" agent skill: read ")
    );
    // Codex reads the folder; Claude receives a copy of it.
    assert_eq!(rewrite("codex"), shared);
    assert_eq!(rewrite("claude"), shared);
    assert_eq!(
        host.service
            .prompt_segments("mock", &location, false, &json!([shared]))[0],
        shared
    );
}

#[test]
fn a_skill_that_is_not_user_invocable_becomes_a_plain_request() {
    let host = Host::new();
    let skill = host.skill(
        ".claude/skills",
        "hidden",
        "---\nname: hidden\nuser-invocable: false\n---\n",
    );
    let adapted = |agent: &str| {
        host.service
            .prompt_segments(agent, &host.location(), false, &json!([skill]))[0]["invocation"]
            .clone()
    };
    assert_eq!(adapted("claude:work"), "Use the hidden skill.");
    assert_eq!(adapted("copilot"), "/hidden");
}

#[test]
fn a_distro_agent_is_pointed_at_a_host_skill_through_the_drive_mount() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let mut service = SkillsPluginsService::new(data, Arc::new(EventBus::new()));
    let home = dir.path().join("home/dev");
    service.hosts.wsl_home = Arc::new(move |_| Some((home.clone(), "/home/dev".to_owned())));
    let location = json!({"kind": "wsl", "distro": "Ubuntu", "linuxPath": "/home/dev/app",
        "uncPath": dir.path().join("app")});
    let segments = json!([{"kind": "skill", "name": "shipped",
        "path": r"C:\Program Files\App\skills\shipped\SKILL.md"}]);

    let sent = service.prompt_segments("codex", &location, true, &segments);

    let content = sent[0]["content"].as_str().unwrap();
    assert!(
        content.contains("/mnt/c/Program Files/App/skills/shipped/SKILL.md"),
        "{content}"
    );
}
