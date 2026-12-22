#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::super::SkillsPluginsService;
use crate::events::EventBus;

fn plugin(root: &Path, name: &str, extension: Value) -> PathBuf {
    let folder = root.join(name).join("skills").join(format!("{name}-skill"));
    fs::create_dir_all(&folder).unwrap();
    let manifest = json!({ "name": name, "extensions": { "com.poracode.client": extension } });
    fs::write(root.join(name).join("plugin.json"), manifest.to_string()).unwrap();
    let file = folder.join("SKILL.md");
    let text = format!("---\nname: {name}-skill\ndescription: A skill\n---\nBody\n");
    fs::write(&file, text).unwrap();
    file
}

struct Host {
    dir: tempfile::TempDir,
    service: SkillsPluginsService,
}

impl Host {
    fn new(installed: Value) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let service = SkillsPluginsService::new(dir.path().join("data"), Arc::new(EventBus::new()))
            .with_installed_plugins(move || installed.clone());
        Self { dir, service }
    }

    fn plugins(&self) -> PathBuf {
        self.dir.path().join("data/plugins")
    }

    fn location(&self) -> Value {
        json!({ "kind": "posix", "path": self.dir.path().join("project") })
    }

    /// Plugin and whether its skill is enabled, of every listed plugin skill.
    fn listed(&self, overrides: Value) -> Vec<(String, bool)> {
        let scanned = self
            .service
            .dispatch(
                "scanSkills",
                &json!({ "projectLocation": self.location(), "pluginOverrides": overrides }),
            )
            .unwrap();
        scanned["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|skill| skill["origin"] == "plugin")
            .map(|skill| {
                let name = skill["pluginId"].as_str().unwrap();
                assert_eq!(skill["providerId"], format!("plugin:{name}"));
                (name.to_owned(), skill["enabled"] == true)
            })
            .collect()
    }

    fn permits(&self, file: &Path) -> bool {
        let segment = json!({ "kind": "skill", "name": "x", "path": file });
        let segments = json!([{ "kind": "text", "content": "go" }, segment]);
        let kept = self
            .service
            .permitted_segments(&self.location(), &json!({}), &segments);
        kept.as_array().unwrap().len() == 2
    }
}

#[test]
fn only_installed_plugins_contribute_skills() {
    let host = Host::new(json!({
        "on": { "enabled": true },
        "off": { "enabled": false },
        "partly": { "enabled": true, "disabledSkillIds": ["partly-skill"] },
        "elsewhere": { "enabled": true },
    }));
    let on = plugin(&host.plugins(), "on", json!({ "title": "On" }));
    let off = plugin(&host.plugins(), "off", json!({}));
    let partly = plugin(&host.plugins(), "partly", json!({}));
    let foreign = plugin(
        &host.plugins(),
        "elsewhere",
        json!({ "platforms": ["none"] }),
    );
    let unknown = plugin(&host.plugins(), "unknown", json!({}));
    // A repository cannot switch its own plugin on.
    let cloned = plugin(
        &host.dir.path().join("project/.poracode/plugins"),
        "cloned",
        json!({ "alwaysEnabled": true, "defaultEnabled": true }),
    );

    let states = |on: bool, off: bool| {
        vec![
            ("off".to_owned(), off),
            ("on".to_owned(), on),
            ("partly".to_owned(), false),
        ]
    };
    assert_eq!(host.listed(json!({})), states(true, false));
    assert_eq!(
        host.listed(json!({ "on": false, "off": true, "unknown": true })),
        states(false, true)
    );

    assert!(host.permits(&on));
    for refused in [&off, &partly, &foreign, &unknown, &cloned] {
        assert!(!host.permits(refused), "{}", refused.display());
    }
    // A file beside the skill is not the skill, and other folders are not judged.
    assert!(!host.permits(&on.parent().unwrap().join("refs").join("SKILL.md")));
    assert!(host.permits(&host.dir.path().join("mine/SKILL.md")));
}

#[cfg(windows)]
#[test]
fn a_distributions_own_path_is_opened_through_the_network() {
    let unc = |path| super::host_path(path, Some("Ubuntu"));
    assert_eq!(
        unc("/home/u/x"),
        PathBuf::from(r"\\wsl.localhost\Ubuntu\home\u\x")
    );
    assert_eq!(unc("/mnt/c/x"), PathBuf::from(r"C:\x"));
    assert_eq!(unc(r"D:\x"), PathBuf::from(r"D:\x"));
}
