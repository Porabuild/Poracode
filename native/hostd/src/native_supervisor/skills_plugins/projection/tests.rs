use std::sync::Arc;

use serde_json::{Value, json};

use super::*;
use crate::events::EventBus;
use crate::native_supervisor::skills_plugins::SkillsPluginsService;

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

    fn home(&self, relative: &str) -> PathBuf {
        native(self.dir.path().join("data").join("home"), relative)
    }

    fn project(&self, relative: &str) -> PathBuf {
        native(self.dir.path().join("project"), relative)
    }

    fn location(&self) -> Value {
        json!({"kind": "posix", "path": self.project("").to_string_lossy()})
    }

    fn launch(&self, agent_kind: &str) {
        self.service
            .prepare_launch(Some(&self.location()), agent_kind, &BTreeMap::new());
    }

    fn mutate(&self, method: &str, mut params: Value) {
        params["projectLocation"] = self.location();
        self.service.dispatch(method, &params).unwrap();
    }
}

/// `mklink` reads a forward slash as a switch.
fn native(mut base: PathBuf, relative: &str) -> PathBuf {
    base.extend(relative.split('/').filter(|part| !part.is_empty()));
    base
}

fn skill(folder: &Path, body: &str) {
    fs::create_dir_all(folder).unwrap();
    let name = folder.file_name().unwrap().to_str().unwrap();
    fs::write(
        folder.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: A skill\n---\n{body}"),
    )
    .unwrap();
}

fn body(folder: &Path) -> String {
    let text = fs::read_to_string(folder.join("SKILL.md")).unwrap();
    text.rsplit("---\n").next().unwrap().to_owned()
}

/// Windows needs a privilege for symlinks but not for junctions.
fn link(source: &Path, target: &Path) {
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(source, target).unwrap();
    #[cfg(windows)]
    assert!(
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(target)
            .arg(source)
            .output()
            .unwrap()
            .status
            .success()
    );
}

fn is_link(path: &Path) -> bool {
    plugin_link_or_reparse(&fs::symlink_metadata(path).unwrap())
}

#[test]
fn a_launch_copies_shared_skills_and_the_copies_follow_their_source() {
    let host = Host::new();
    let global = host.home(".agents/skills/review");
    let project = host.project(".agents/skills/deploy");
    skill(&global, "one");
    skill(&project, "two");
    let copy = host.home(".claude/skills/review");

    host.launch("claude:work");
    assert_eq!(body(&copy), "one");
    assert_eq!(body(&host.project(".claude/skills/deploy")), "two");
    let record = manifest::read(&copy).unwrap();
    assert_eq!(record.mode, "projection");
    assert_eq!(Path::new(&record.source_path), global);

    let scan = host
        .service
        .dispatch(
            "scanSkills",
            &json!({"agentKind": "claude", "projectLocation": host.location()}),
        )
        .unwrap();
    assert_eq!(scan["skills"].as_array().unwrap().len(), 2, "{scan}");

    skill(&global, "changed");
    host.launch("claude");
    assert_eq!(body(&copy), "changed");

    host.mutate(
        "setSkillEnabled",
        json!({"absolutePath": global.to_string_lossy(), "enabled": false}),
    );
    assert!(!copy.exists());
    let disabled = host.home(".agents/skills.poracode-disabled/review");
    host.mutate(
        "setSkillEnabled",
        json!({"absolutePath": disabled.to_string_lossy(), "enabled": true}),
    );
    assert_eq!(body(&copy), "changed");
    host.mutate(
        "deleteSkill",
        json!({"absolutePath": global.to_string_lossy()}),
    );
    assert!(!copy.exists());
}

#[test]
fn folders_and_links_poracode_did_not_create_are_left_alone() {
    let host = Host::new();
    for name in ["own", "linked", "off", "kept"] {
        skill(&host.home(&format!(".agents/skills/{name}")), "shared");
    }
    let claude = host.home(".claude/skills");
    skill(&claude.join("own"), "mine");
    skill(&claude.join(".disabled/off"), "switched off");
    let elsewhere = host.dir.path().join("elsewhere").join("linked");
    skill(&elsewhere, "theirs");
    link(&elsewhere, &claude.join("linked"));
    // A link the user made to a shared skill is theirs too.
    link(&host.home(".agents/skills/kept"), &claude.join("kept"));
    // Looks like a copy, but of another machine's skill.
    let foreign = claude.join("foreign");
    skill(&foreign, "foreign");
    manifest::write(
        &foreign,
        manifest::MODE_PROJECTION,
        "/another/home/.agents/skills/foreign".into(),
        "hash".into(),
    )
    .unwrap();

    host.launch("claude");
    host.mutate(
        "setSkillEnabled",
        json!({"absolutePath": host.home(".agents/skills/own").to_string_lossy(), "enabled": false}),
    );

    assert_eq!(body(&claude.join("own")), "mine");
    assert_eq!(body(&elsewhere), "theirs");
    assert!(is_link(&claude.join("linked")) && is_link(&claude.join("kept")));
    assert_eq!(body(&foreign), "foreign");
    assert!(!claude.join("off").exists());
}

#[test]
fn a_provider_folder_that_is_a_link_or_file_is_never_written_through() {
    let host = Host::new();
    let shared = host.project(".agents/skills/review");
    skill(&shared, "shared");
    link(
        &host.project(".agents/skills"),
        &host.project(".claude/skills"),
    );
    // Git without symlink support checks the tracked link out as a file.
    fs::create_dir_all(host.project(".factory")).unwrap();
    fs::write(host.project(".factory/skills"), "../.agents/skills").unwrap();

    host.launch("claude");
    host.launch("factory");

    assert!(is_link(&host.project(".claude/skills")));
    assert!(manifest::read(&shared).is_none());
    assert_eq!(body(&shared), "shared");
    assert_eq!(
        fs::read_to_string(host.project(".factory/skills")).unwrap(),
        "../.agents/skills"
    );
}

#[test]
fn stale_copies_are_removed_and_unused_folders_are_not_created() {
    let host = Host::new();
    host.launch("claude");
    assert!(!host.home(".claude").exists() && !host.project(".claude").exists());

    let source = host.home(".agents/skills/review");
    skill(&source, "shared");
    let retired = host.home(".grok/skills/review");
    skill(&retired, "old copy");
    manifest::write(
        &retired,
        manifest::MODE_PROJECTION,
        source.to_string_lossy().into_owned(),
        "old".into(),
    )
    .unwrap();
    host.launch("grok");
    assert!(!retired.exists());
    // Grok reads Claude's folder, which still receives copies for Claude.
    host.launch("claude");
    host.launch("grok");
    assert!(host.home(".claude/skills/review").is_dir());
}

#[test]
fn a_profile_launch_copies_into_its_configured_folder() {
    let host = Host::new();
    skill(&host.home(".agents/skills/review"), "shared");
    let config = host.dir.path().join("profile");
    host.service.prepare_launch(
        None,
        "claude",
        &BTreeMap::from([(
            "CLAUDE_CONFIG_DIR".to_owned(),
            config.to_string_lossy().into_owned(),
        )]),
    );
    assert_eq!(body(&config.join("skills/review")), "shared");
    assert!(!host.home(".claude").exists());
}

#[test]
fn a_provider_that_follows_links_is_linked_instead() {
    let mut host = Host::new();
    let source = host.project(".agents/skills/review");
    let global = host.home(".agents/skills/deploy");
    skill(&source, "one");
    skill(&global, "two");
    let linked = host.project(".claude/skills/review");
    host.launch("claude");
    assert!(manifest::read(&linked).is_some());

    // The copy an unknown version received becomes a link, for a profile too.
    host.service = host
        .service
        .with_agent_versions(|kind| (kind == "claude:work").then(|| "2.1.355".to_owned()));
    host.launch("claude:work");
    assert!(is_link(&linked) && is_link(&host.home(".claude/skills/deploy")));
    assert!(manifest::read(&source).is_none());
    skill(&source, "changed");
    assert_eq!(body(&linked), "changed");

    let scan = host
        .service
        .dispatch(
            "scanSkills",
            &json!({"agentKind": "claude", "projectLocation": host.location()}),
        )
        .unwrap();
    assert_eq!(scan["skills"].as_array().unwrap().len(), 2, "{scan}");
    // A version read later as unknown keeps a link that works.
    host.launch("claude");
    assert!(is_link(&linked));

    host.mutate(
        "setSkillEnabled",
        json!({"absolutePath": source.to_string_lossy(), "enabled": false}),
    );
    assert!(fs::symlink_metadata(&linked).is_err());
    host.mutate(
        "deleteSkill",
        json!({"absolutePath": global.to_string_lossy()}),
    );
    assert!(fs::symlink_metadata(host.home(".claude/skills/deploy")).is_err());
    assert_eq!(
        body(&host.project(".agents/skills.poracode-disabled/review")),
        "changed"
    );
}

#[test]
fn an_older_provider_receives_copies() {
    let mut host = Host::new();
    skill(&host.project(".agents/skills/review"), "shared");
    host.service = host
        .service
        .with_agent_versions(|_| Some("0.55.9".to_owned()));
    host.launch("factory");
    let copy = host.project(".factory/skills/review");
    assert!(!is_link(&copy) && manifest::read(&copy).is_some());
}

/// A project may track relative links to its shared skills.
#[cfg(unix)]
#[test]
fn a_relative_link_to_a_removed_skill_is_left_alone() {
    let mut host = Host::new();
    host.service = host
        .service
        .with_agent_versions(|_| Some("2.1.355".to_owned()));
    skill(&host.project(".agents/skills/other"), "shared");
    let tracked = host.project(".claude/skills/review");
    link(Path::new("../../.agents/skills/review"), &tracked);
    host.launch("claude");
    assert!(is_link(&tracked) && is_link(&host.project(".claude/skills/other")));
}
