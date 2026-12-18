//! Native skills & Agent Plugins service (`SkillsPluginsService`) for `poracode-hostd`.
//!
//! Replaces `SkillsService`, `PluginRegistry`, `PluginCatalogService`, and
//! `PluginAccountService`. Reuses `poracode_supervisor::skills_scanner`.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use poracode_forge_http::tls_config;
use poracode_supervisor::skills_scanner::{SKILL_FILE_NAME, scan_skills};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::events::EventBus;

const MAX_SKILL_FILE_BYTES: u64 = 1024 * 1024;
const MARKETPLACE_CACHE_TTL_SECS: u64 = 300;
const PLUGIN_CATALOG_STORE_VERSION: u32 = 3;
const PLUGIN_ACCOUNT_STORE_VERSION: u32 = 1;
const RECEIPT_FILE: &str = ".poracode-install.json";

const HANDLED_METHODS: &[&str] = &[
    "scanSkills",
    "setSkillEnabled",
    "deleteSkill",
    "importSkills",
    "listSkillMarketplace",
    "installMarketplaceSkill",
    "listPlugins",
    "pluginCatalog",
    "pluginAccounts",
    "refreshPlugins",
];

struct SkillRootSpec {
    provider_id: &'static str,
    provider_label: &'static str,
    rel_segments: &'static [&'static str],
    scope: &'static str,
    scope_label: &'static str,
    availability: Option<&'static str>,
    origin: &'static str,
    mutable: bool,
}

const USER_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        provider_id: "poracode-shared",
        provider_label: "Shared (~/.agents/skills)",
        rel_segments: &[".agents", "skills"],
        scope: "global",
        scope_label: "Global",
        availability: Some("shared"),
        origin: "managed",
        mutable: true,
    },
    SkillRootSpec {
        provider_id: "poracode",
        provider_label: "Poracode (~/.poracode/skills)",
        rel_segments: &[".poracode", "skills"],
        scope: "global",
        scope_label: "Global",
        availability: Some("poracode"),
        origin: "managed",
        mutable: true,
    },
    SkillRootSpec {
        provider_id: "claude",
        provider_label: "Claude Code",
        rel_segments: &[".claude", "skills"],
        scope: "global",
        scope_label: "Global",
        availability: None,
        origin: "external",
        mutable: false,
    },
    SkillRootSpec {
        provider_id: "codex",
        provider_label: "Codex CLI",
        rel_segments: &[".codex", "skills"],
        scope: "global",
        scope_label: "Global",
        availability: None,
        origin: "external",
        mutable: false,
    },
    SkillRootSpec {
        provider_id: "gemini",
        provider_label: "Gemini CLI",
        rel_segments: &[".gemini", "skills"],
        scope: "global",
        scope_label: "Global",
        availability: None,
        origin: "external",
        mutable: false,
    },
    SkillRootSpec {
        provider_id: "cursor",
        provider_label: "Cursor",
        rel_segments: &[".cursor", "skills"],
        scope: "global",
        scope_label: "Global",
        availability: None,
        origin: "external",
        mutable: false,
    },
];

const PROJECT_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        provider_id: "poracode-shared",
        provider_label: "Shared (.agents/skills)",
        rel_segments: &[".agents", "skills"],
        scope: "project",
        scope_label: "Project",
        availability: Some("shared"),
        origin: "managed",
        mutable: true,
    },
    SkillRootSpec {
        provider_id: "poracode",
        provider_label: "Poracode (.poracode/skills)",
        rel_segments: &[".poracode", "skills"],
        scope: "project",
        scope_label: "Project",
        availability: Some("poracode"),
        origin: "managed",
        mutable: true,
    },
    SkillRootSpec {
        provider_id: "claude",
        provider_label: "Claude Code",
        rel_segments: &[".claude", "skills"],
        scope: "project",
        scope_label: "Project",
        availability: None,
        origin: "external",
        mutable: false,
    },
    SkillRootSpec {
        provider_id: "cursor",
        provider_label: "Cursor",
        rel_segments: &[".cursor", "skills"],
        scope: "project",
        scope_label: "Project",
        availability: None,
        origin: "external",
        mutable: false,
    },
];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCatalogSnapshot {
    id: String,
    name: String,
    source: Value,
    #[serde(default)]
    root: String,
    revision: String,
    refreshed_at: u64,
    entries: Vec<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PluginCatalogStore {
    version: u32,
    catalogs: Vec<StoredCatalogSnapshot>,
}

impl Default for PluginCatalogStore {
    fn default() -> Self {
        Self {
            version: PLUGIN_CATALOG_STORE_VERSION,
            catalogs: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginAccountRecord {
    id: String,
    plugin_name: String,
    server_name: String,
    label: String,
    selected: bool,
    url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PluginAccountStore {
    version: u32,
    accounts: Vec<PluginAccountRecord>,
}

impl Default for PluginAccountStore {
    fn default() -> Self {
        Self {
            version: PLUGIN_ACCOUNT_STORE_VERSION,
            accounts: Vec::new(),
        }
    }
}

pub struct SkillsPluginsService {
    base_dir: PathBuf,
    events: Arc<EventBus>,
    http_agent: ureq::Agent,
    marketplace_cache: Mutex<HashMap<String, (Instant, Value)>>,
    marketplace_skills: Mutex<HashMap<String, Value>>,
    catalog_lock: Mutex<()>,
    accounts_lock: Mutex<()>,
}

impl SkillsPluginsService {
    pub fn new(base_dir: PathBuf, events: Arc<EventBus>) -> Self {
        let http_agent = match tls_config() {
            Ok(tls) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .max_redirects(3)
                .max_idle_connections(0)
                .tls_config(tls)
                .timeout_global(Some(Duration::from_secs(15)))
                .build()
                .into(),
            Err(_) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(15)))
                .build()
                .into(),
        };
        Self {
            base_dir,
            events,
            http_agent,
            marketplace_cache: Mutex::new(HashMap::new()),
            marketplace_skills: Mutex::new(HashMap::new()),
            catalog_lock: Mutex::new(()),
            accounts_lock: Mutex::new(()),
        }
    }

    pub fn handles_method(&self, method: &str) -> bool {
        HANDLED_METHODS.contains(&method)
    }

    pub fn clean_shutdown(&self) {
        if let Ok(mut c) = self.marketplace_cache.lock() {
            c.clear();
        }
        if let Ok(mut s) = self.marketplace_skills.lock() {
            s.clear();
        }
    }

    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value, String> {
        match method {
            "scanSkills" => self.scan_skills_rpc(params),
            "setSkillEnabled" => self.set_skill_enabled(params),
            "deleteSkill" => self.delete_skill(params),
            "importSkills" => self.import_skills(params),
            "listSkillMarketplace" => self.list_skill_marketplace(params),
            "installMarketplaceSkill" => self.install_marketplace_skill(params),
            "listPlugins" | "refreshPlugins" => self.list_plugins(params),
            "pluginCatalog" => self.plugin_catalog(params),
            "pluginAccounts" => self.plugin_accounts(params),
            _ => Err(format!("Unsupported skills/plugins method: {method}")),
        }
    }

    // ── Skills ─────────────────────────────────────────────────────────

    fn home_dir(&self) -> PathBuf {
        // When base_dir is `<home>/.poracode`, infer `<home>`; otherwise use $HOME.
        env::var_os("HOME")
            .or_else(|| env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                self.base_dir
                    .parent()
                    .map_or_else(|| self.base_dir.clone(), Path::to_path_buf)
            })
    }

    fn resolve_skill_roots(
        &self,
        project_location: Option<&Value>,
    ) -> Vec<(PathBuf, &'static SkillRootSpec)> {
        let home = self.home_dir();
        let mut out = Vec::new();
        let mut seen_paths: Vec<PathBuf> = Vec::new();
        let mut push_root = |root: PathBuf, spec: &'static SkillRootSpec| {
            let key = root.canonicalize().unwrap_or_else(|_| root.clone());
            if !seen_paths.iter().any(|existing| existing == &key) {
                seen_paths.push(key);
                out.push((root, spec));
            }
        };

        if let Some(loc) = project_location
            && let Some(project_path) = extract_project_path(loc)
        {
            for spec in PROJECT_SKILL_ROOTS {
                let mut p = project_path.clone();
                for seg in spec.rel_segments {
                    p.push(seg);
                }
                push_root(p, spec);
            }
        }
        for spec in USER_SKILL_ROOTS {
            let root = if spec.provider_id == "poracode" {
                self.base_dir.join("skills")
            } else {
                let mut p = home.clone();
                for seg in spec.rel_segments {
                    p.push(seg);
                }
                p
            };
            push_root(root, spec);
        }
        out
    }

    fn scan_skills_rpc(&self, params: &Value) -> Result<Value, String> {
        let project_loc = params.get("projectLocation").filter(|v| !v.is_null());
        let roots = self.resolve_skill_roots(project_loc);
        let disabled_state = self.read_disabled_skill_paths();
        let invocation_mode =
            skill_invocation_for_agent(params.get("agentKind").and_then(Value::as_str));

        let mut all_entries: Vec<Value> = Vec::new();
        let mut effective_ids: Vec<String> = Vec::new();
        let mut seen_effective_names: BTreeSet<String> = BTreeSet::new();
        let issues: Vec<Value> = Vec::new();

        for (root, spec) in &roots {
            if !root.is_dir() {
                continue;
            }
            // Enabled skills via poracode_supervisor::skills_scanner
            let discovered = scan_skills(&[root]);
            for skill in discovered {
                let Some(folder_dir) = skill.path.parent() else {
                    continue;
                };
                let folder_name = folder_dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&skill.name)
                    .to_owned();
                let abs_path = folder_dir.to_string_lossy().into_owned();
                let is_disabled_in_state = disabled_state.contains(&abs_path)
                    || folder_dir
                        .canonicalize()
                        .ok()
                        .is_some_and(|c| disabled_state.contains(&*c.to_string_lossy()));
                let enabled = !is_disabled_in_state;
                let (valid, invalid_reason, invocation) =
                    validate_skill_file(&skill.path, &folder_name, &skill.name, &skill.description);
                let id = format!("{}:{}:{}", spec.provider_id, spec.scope, abs_path);
                if enabled && valid && seen_effective_names.insert(skill.name.clone()) {
                    effective_ids.push(id.clone());
                }
                all_entries.push(build_skill_entry(
                    &id,
                    &skill.name,
                    &skill.description,
                    &folder_name,
                    &abs_path,
                    &skill.path.to_string_lossy(),
                    &root.to_string_lossy(),
                    spec,
                    enabled,
                    valid,
                    invalid_reason,
                    invocation.as_deref(),
                    None,
                    None,
                ));
            }

            // Disabled skills in `<root>/.disabled`
            let disabled_dir = root.join(".disabled");
            if disabled_dir.is_dir()
                && let Ok(children) = fs::read_dir(&disabled_dir)
            {
                let mut child_dirs: Vec<PathBuf> = children
                    .filter_map(Result::ok)
                    .map(|e| e.path())
                    .filter(|p| p.is_dir())
                    .collect();
                child_dirs.sort();
                for folder_dir in child_dirs {
                    let skill_md = folder_dir.join(SKILL_FILE_NAME);
                    let folder_name = folder_dir
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("skill")
                        .to_owned();
                    let abs_path = folder_dir.to_string_lossy().into_owned();
                    let (name, description) = read_skill_frontmatter(&skill_md, &folder_name);
                    let (valid, invalid_reason, invocation) =
                        validate_skill_file(&skill_md, &folder_name, &name, &description);
                    let id = format!("{}:{}:{}", spec.provider_id, spec.scope, abs_path);
                    all_entries.push(build_skill_entry(
                        &id,
                        &name,
                        &description,
                        &folder_name,
                        &abs_path,
                        &skill_md.to_string_lossy(),
                        &root.to_string_lossy(),
                        spec,
                        false,
                        valid,
                        invalid_reason,
                        invocation.as_deref(),
                        None,
                        None,
                    ));
                }
            }
        }

        // Compute `importState` for valid external skills against shared managed skills at the same scope.
        let external_keys: HashSet<(String, String)> = all_entries
            .iter()
            .filter(|entry| {
                entry["origin"].as_str() == Some("external")
                    && entry["valid"].as_bool() == Some(true)
            })
            .filter_map(|entry| {
                let scope = entry["scope"].as_str()?.to_owned();
                let name = entry["name"].as_str()?.to_ascii_lowercase();
                Some((scope, name))
            })
            .collect();

        if !external_keys.is_empty() {
            let mut managed_digests: HashMap<(String, String), String> = HashMap::new();
            let mut failed_managed_keys: HashSet<(String, String)> = HashSet::new();
            for entry in &all_entries {
                if entry["origin"].as_str() != Some("managed")
                    || entry["availability"].as_str() == Some("poracode")
                    || entry["valid"].as_bool() != Some(true)
                {
                    continue;
                }
                let (Some(scope), Some(name), Some(abs_path)) = (
                    entry["scope"].as_str(),
                    entry["name"].as_str(),
                    entry["absolutePath"].as_str(),
                ) else {
                    continue;
                };
                let key = (scope.to_owned(), name.to_ascii_lowercase());
                if !external_keys.contains(&key)
                    || managed_digests.contains_key(&key)
                    || failed_managed_keys.contains(&key)
                {
                    continue;
                }
                match compute_skill_digest(Path::new(abs_path)) {
                    Ok(digest) => {
                        managed_digests.insert(key, digest);
                    }
                    Err(_) => {
                        failed_managed_keys.insert(key);
                    }
                }
            }

            for entry in &mut all_entries {
                if entry["origin"].as_str() != Some("external")
                    || entry["valid"].as_bool() != Some(true)
                {
                    continue;
                }
                let (Some(scope), Some(name), Some(abs_path)) = (
                    entry["scope"].as_str(),
                    entry["name"].as_str(),
                    entry["absolutePath"].as_str(),
                ) else {
                    continue;
                };
                let key = (scope.to_owned(), name.to_ascii_lowercase());
                let import_state = if failed_managed_keys.contains(&key) {
                    "conflict"
                } else if let Some(managed_digest) = managed_digests.get(&key) {
                    match compute_skill_digest(Path::new(abs_path)) {
                        Ok(ext_digest) if ext_digest == *managed_digest => "already-imported",
                        _ => "conflict",
                    }
                } else {
                    "available"
                };
                if let Some(obj) = entry.as_object_mut() {
                    obj.insert("importState".into(), json!(import_state));
                }
            }
        }

        // Also include skills from loaded plugins
        let plugin_overrides = params["pluginOverrides"].as_object();
        let loaded_plugins =
            self.collect_loaded_plugins(project_loc.and_then(extract_project_path).as_deref());
        for plugin in &loaded_plugins {
            let plugin_name = plugin["name"].as_str().unwrap_or("");
            let plugin_enabled = plugin_overrides
                .and_then(|m| m.get(plugin_name))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if let Some(skills_arr) = plugin["skills"].as_array() {
                for ps in skills_arr {
                    let Some(folder) = ps["folder"].as_str() else {
                        continue;
                    };
                    let Some(dir_str) = ps["path"].as_str() else {
                        continue;
                    };
                    let skill_md = Path::new(dir_str).join(SKILL_FILE_NAME);
                    let (name, description) = read_skill_frontmatter(&skill_md, folder);
                    let (valid, invalid_reason, invocation) =
                        validate_skill_file(&skill_md, folder, &name, &description);
                    let id = format!("plugin:{plugin_name}:{folder}");
                    if plugin_enabled && valid && seen_effective_names.insert(name.clone()) {
                        effective_ids.push(id.clone());
                    }
                    let plugin_spec = SkillRootSpec {
                        provider_id: "plugin",
                        provider_label: "Plugin",
                        rel_segments: &[],
                        scope: "global",
                        scope_label: "Plugin",
                        availability: None,
                        origin: "plugin",
                        mutable: false,
                    };
                    all_entries.push(build_skill_entry(
                        &id,
                        &name,
                        &description,
                        folder,
                        dir_str,
                        &skill_md.to_string_lossy(),
                        plugin["root"].as_str().unwrap_or(dir_str),
                        &plugin_spec,
                        plugin_enabled,
                        valid,
                        invalid_reason,
                        invocation.as_deref(),
                        Some(plugin_name),
                        Some(plugin_name),
                    ));
                }
            }
        }

        Ok(json!({
            "skills": all_entries,
            "effectiveSkillIds": effective_ids,
            "invocation": invocation_mode,
            "issues": issues,
            "canLinkToGlobal": true,
        }))
    }

    fn set_skill_enabled(&self, params: &Value) -> Result<Value, String> {
        let abs_path = params["absolutePath"]
            .as_str()
            .ok_or_else(|| "absolutePath is required".to_owned())?;
        let enabled = params["enabled"]
            .as_bool()
            .ok_or_else(|| "enabled is required".to_owned())?;
        let path = PathBuf::from(abs_path);
        if !path.is_absolute() || !path.exists() {
            return Err("Skill directory does not exist".to_owned());
        }
        let project_loc = params.get("projectLocation").filter(|v| !v.is_null());
        let roots = self.resolve_skill_roots(project_loc);
        let canonical = path
            .canonicalize()
            .map_err(|e| format!("Cannot resolve skill path: {e}"))?;

        // Check if skill lives inside a mutable root (or its `.disabled` dir)
        for (root, spec) in &roots {
            if !spec.mutable || !root.exists() {
                continue;
            }
            let Ok(canon_root) = root.canonicalize() else {
                continue;
            };
            if !canonical.starts_with(&canon_root) {
                continue;
            }
            let disabled_dir = canon_root.join(".disabled");
            if canonical == canon_root || canonical == disabled_dir {
                return Err("Invalid skill directory".to_owned());
            }
            let folder_name = canonical
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| "Invalid skill folder".to_owned())?
                .to_owned();
            let active_target = canon_root.join(&folder_name);
            let disabled_target = disabled_dir.join(&folder_name);
            let currently_disabled = canonical.starts_with(&disabled_dir);

            if enabled && currently_disabled {
                if active_target.exists() {
                    return Err("An enabled skill with the same name already exists".to_owned());
                }
                fs::rename(&canonical, &active_target)
                    .map_err(|e| format!("Failed enabling skill: {e}"))?;
            } else if !enabled && !currently_disabled {
                fs::create_dir_all(&disabled_dir)
                    .map_err(|e| format!("Failed creating .disabled directory: {e}"))?;
                if disabled_target.exists() {
                    let _ = fs::remove_dir_all(&disabled_target);
                }
                fs::rename(&canonical, &disabled_target)
                    .map_err(|e| format!("Failed disabling skill: {e}"))?;
            }
            self.events.publish(json!({
                "type": "skills-changed",
                "absolutePath": abs_path,
                "enabled": enabled,
            }));
            return Ok(Value::Null);
        }

        // Fallback for non-relocatable roots: persist disabled state in `<base_dir>/skills-state.json`
        let mut disabled = self.read_disabled_skill_paths();
        let canonical_str = canonical.to_string_lossy().into_owned();
        if enabled {
            disabled.remove(abs_path);
            disabled.remove(&canonical_str);
        } else {
            disabled.insert(abs_path.to_owned());
        }
        self.write_disabled_skill_paths(&disabled)?;
        self.events.publish(json!({
            "type": "skills-changed",
            "absolutePath": abs_path,
            "enabled": enabled,
        }));
        Ok(Value::Null)
    }

    fn delete_skill(&self, params: &Value) -> Result<Value, String> {
        let abs_path = params["absolutePath"]
            .as_str()
            .ok_or_else(|| "absolutePath is required".to_owned())?;
        let path = PathBuf::from(abs_path);
        if !path.is_absolute() || !path.exists() {
            return Err("Skill directory does not exist".to_owned());
        }
        let project_loc = params.get("projectLocation").filter(|v| !v.is_null());
        let roots = self.resolve_skill_roots(project_loc);
        let canonical = path
            .canonicalize()
            .map_err(|e| format!("Cannot resolve skill path: {e}"))?;
        let mut allowed = false;
        for (root, spec) in &roots {
            if !spec.mutable || !root.exists() {
                continue;
            }
            if let Ok(canon_root) = root.canonicalize()
                && canonical.starts_with(&canon_root)
                && canonical != canon_root
                && canonical != canon_root.join(".disabled")
            {
                allowed = true;
                break;
            }
        }
        if !allowed {
            return Err(
                "Refusing to delete skill outside a mutable Poracode skill root".to_owned(),
            );
        }
        fs::remove_dir_all(&canonical).map_err(|e| format!("Failed deleting skill: {e}"))?;
        let mut disabled = self.read_disabled_skill_paths();
        let canonical_str = canonical.to_string_lossy().into_owned();
        if disabled.remove(abs_path) || disabled.remove(&canonical_str) {
            let _ = self.write_disabled_skill_paths(&disabled);
        }
        self.events.publish(json!({
            "type": "skills-changed",
            "absolutePath": abs_path,
            "deleted": true,
        }));
        Ok(Value::Null)
    }

    fn import_skills(&self, params: &Value) -> Result<Value, String> {
        let items = params["skills"]
            .as_array()
            .ok_or_else(|| "skills array is required".to_owned())?;
        let mut imported = Vec::new();
        for item in items {
            let source_path = PathBuf::from(
                item["sourcePath"]
                    .as_str()
                    .ok_or_else(|| "sourcePath is required".to_owned())?,
            );
            if !source_path.is_dir() || !source_path.join(SKILL_FILE_NAME).is_file() {
                return Err(format!("Invalid skill source: {}", source_path.display()));
            }
            let scope = item["destinationScope"].as_str().unwrap_or("global");
            let availability = item["availability"].as_str().unwrap_or("shared");
            let mode = item["mode"].as_str().unwrap_or("copy");
            let replace = item["replace"].as_bool().unwrap_or(false);

            let dest_root = if scope == "project" {
                let loc = item
                    .get("projectLocation")
                    .ok_or_else(|| "projectLocation is required for project scope".to_owned())?;
                let proj = extract_project_path(loc)
                    .ok_or_else(|| "Invalid projectLocation".to_owned())?;
                if availability == "poracode" {
                    proj.join(".poracode").join("skills")
                } else {
                    proj.join(".agents").join("skills")
                }
            } else if availability == "poracode" {
                self.base_dir.join("skills")
            } else {
                self.home_dir().join(".agents").join("skills")
            };

            fs::create_dir_all(&dest_root)
                .map_err(|e| format!("Failed creating skill root: {e}"))?;
            let folder_name = source_path
                .file_name()
                .ok_or_else(|| "Invalid source skill folder".to_owned())?;
            let destination = dest_root.join(folder_name);
            let disabled_destination = dest_root.join(".disabled").join(folder_name);
            if destination.symlink_metadata().is_ok()
                || disabled_destination.symlink_metadata().is_ok()
            {
                if !replace {
                    return Err(format!(
                        "Destination skill already exists: {}",
                        destination.display()
                    ));
                }
                if destination.symlink_metadata().is_ok() {
                    let _ = fs::remove_dir_all(&destination);
                }
                if disabled_destination.symlink_metadata().is_ok() {
                    let _ = fs::remove_dir_all(&disabled_destination);
                }
            }

            if mode == "link" {
                #[cfg(unix)]
                std::os::unix::fs::symlink(&source_path, &destination)
                    .map_err(|e| format!("Failed linking skill: {e}"))?;
                #[cfg(windows)]
                std::os::windows::fs::symlink_dir(&source_path, &destination)
                    .map_err(|e| format!("Failed linking skill: {e}"))?;
            } else {
                copy_dir_safely(&source_path, &destination)?;
            }
            imported.push(destination.to_string_lossy().into_owned());
        }
        Ok(json!({ "imported": imported }))
    }

    fn list_skill_marketplace(&self, params: &Value) -> Result<Value, String> {
        let marketplace = params["marketplace"].as_str().unwrap_or("skills-sh");
        let query = params["query"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let sort = params["sort"].as_str().unwrap_or("rank");

        let cached_all = {
            let guard = self
                .marketplace_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.get(marketplace).and_then(|(at, val)| {
                (at.elapsed() < Duration::from_secs(MARKETPLACE_CACHE_TTL_SECS))
                    .then(|| val.clone())
            })
        };

        let all_skills: Vec<Value> = if let Some(val) = cached_all {
            val.as_array().cloned().unwrap_or_default()
        } else {
            let url = if marketplace == "skills-directory" {
                "https://www.skillsdirectory.com/"
            } else {
                "https://www.skills.sh/"
            };
            let fetched = self.fetch_marketplace_entries(url, marketplace);
            if let Ok(mut guard) = self.marketplace_cache.lock() {
                guard.insert(
                    marketplace.to_owned(),
                    (Instant::now(), Value::Array(fetched.clone())),
                );
            }
            if let Ok(mut sguard) = self.marketplace_skills.lock() {
                for s in &fetched {
                    if let Some(id) = s["id"].as_str() {
                        sguard.insert(id.to_owned(), s.clone());
                    }
                }
            }
            fetched
        };

        let mut filtered: Vec<Value> = all_skills
            .into_iter()
            .filter(|s| {
                if query.is_empty() {
                    return true;
                }
                let name = s["name"].as_str().unwrap_or("").to_ascii_lowercase();
                let desc = s["description"].as_str().unwrap_or("").to_ascii_lowercase();
                let src = s["source"].as_str().unwrap_or("").to_ascii_lowercase();
                name.contains(&query) || desc.contains(&query) || src.contains(&query)
            })
            .collect();

        match sort {
            "stars" => filtered.sort_by(|a, b| {
                b["stars"]
                    .as_u64()
                    .unwrap_or(0)
                    .cmp(&a["stars"].as_u64().unwrap_or(0))
            }),
            "votes" => filtered.sort_by(|a, b| {
                b["votes"]
                    .as_u64()
                    .unwrap_or(0)
                    .cmp(&a["votes"].as_u64().unwrap_or(0))
            }),
            _ => filtered.sort_by(|a, b| {
                a["rank"]
                    .as_u64()
                    .unwrap_or(u64::MAX)
                    .cmp(&b["rank"].as_u64().unwrap_or(u64::MAX))
            }),
        }

        let total = filtered.len();
        Ok(json!({
            "marketplace": marketplace,
            "skills": filtered,
            "total": total,
        }))
    }

    fn fetch_marketplace_entries(&self, url: &str, marketplace: &str) -> Vec<Value> {
        let Ok(resp) = self.http_agent.get(url).call() else {
            return Vec::new();
        };
        if resp.status().as_u16() >= 400 {
            return Vec::new();
        }
        let mut raw = Vec::new();
        if resp
            .into_body()
            .as_reader()
            .take(5 * 1024 * 1024)
            .read_to_end(&mut raw)
            .is_err()
        {
            return Vec::new();
        }
        let body = String::from_utf8_lossy(&raw);
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&body) {
            return arr
                .into_iter()
                .enumerate()
                .filter_map(|(idx, item)| {
                    let name = item["name"].as_str()?.to_owned();
                    let source = item["source"].as_str().unwrap_or("unknown/repo").to_owned();
                    let skill_id = item["skillId"].as_str().unwrap_or(&name).to_owned();
                    let id = item["id"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("{marketplace}:{source}/{skill_id}"));
                    Some(json!({
                        "id": id,
                        "marketplace": marketplace,
                        "name": name,
                        "description": item["description"].as_str(),
                        "source": source,
                        "skillId": skill_id,
                        "official": item["official"].as_bool().unwrap_or(false),
                        "rank": item["rank"].as_u64().unwrap_or((idx + 1) as u64),
                    }))
                })
                .collect();
        }
        Vec::new()
    }

    fn install_marketplace_skill(&self, params: &Value) -> Result<Value, String> {
        let skill_id = params["marketplaceSkillId"]
            .as_str()
            .ok_or_else(|| "marketplaceSkillId is required".to_owned())?;
        let entry = self
            .marketplace_skills
            .lock()
            .ok()
            .and_then(|m| m.get(skill_id).cloned())
            .ok_or_else(|| {
                "Marketplace skill not found in cache; refresh marketplace first".to_owned()
            })?;
        let source = entry["source"]
            .as_str()
            .ok_or_else(|| "Marketplace skill missing source repository".to_owned())?;
        let skill_name = entry["skillId"]
            .as_str()
            .or_else(|| entry["name"].as_str())
            .ok_or_else(|| "Marketplace skill missing name".to_owned())?;
        let scope = params["destinationScope"].as_str().unwrap_or("global");
        let availability = params["availability"].as_str().unwrap_or("shared");
        let replace = params["replace"].as_bool().unwrap_or(false);

        let dest_root = if scope == "project" {
            let loc = params
                .get("projectLocation")
                .ok_or_else(|| "projectLocation is required".to_owned())?;
            let proj =
                extract_project_path(loc).ok_or_else(|| "Invalid projectLocation".to_owned())?;
            if availability == "poracode" {
                proj.join(".poracode").join("skills")
            } else {
                proj.join(".agents").join("skills")
            }
        } else if availability == "poracode" {
            self.base_dir.join("skills")
        } else {
            self.home_dir().join(".agents").join("skills")
        };

        fs::create_dir_all(&dest_root).map_err(|e| format!("Failed creating dest root: {e}"))?;
        let destination = dest_root.join(skill_name);
        if destination.exists() {
            if !replace {
                return Err("Skill already installed at destination".to_owned());
            }
            let _ = fs::remove_dir_all(&destination);
        }

        // Fetch SKILL.md from raw GitHub if source is owner/repo
        let raw_url =
            format!("https://raw.githubusercontent.com/{source}/HEAD/skills/{skill_name}/SKILL.md");
        let resp = self
            .http_agent
            .get(&raw_url)
            .call()
            .map_err(|e| format!("Failed downloading skill: {e}"))?;
        if resp.status().as_u16() >= 400 {
            return Err(format!(
                "Marketplace download failed with HTTP {}",
                resp.status()
            ));
        }
        let mut bytes = Vec::new();
        resp.into_body()
            .as_reader()
            .take(MAX_SKILL_FILE_BYTES)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("Failed reading downloaded skill: {e}"))?;
        fs::create_dir_all(&destination).map_err(|e| format!("Failed creating skill dir: {e}"))?;
        fs::write(destination.join(SKILL_FILE_NAME), &bytes)
            .map_err(|e| format!("Failed writing SKILL.md: {e}"))?;

        Ok(json!({ "installed": destination.to_string_lossy() }))
    }

    fn read_disabled_skill_paths(&self) -> BTreeSet<String> {
        let path = self.base_dir.join("skills-state.json");
        fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["disabledPaths"].as_array().cloned())
            .map(|arr| {
                arr.into_iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn write_disabled_skill_paths(&self, paths: &BTreeSet<String>) -> Result<(), String> {
        let path = self.base_dir.join("skills-state.json");
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let list: Vec<&String> = paths.iter().collect();
        let encoded = serde_json::to_string_pretty(&json!({ "disabledPaths": list }))
            .map_err(|e| e.to_string())?;
        fs::write(&path, encoded).map_err(|e| format!("Failed writing skills-state.json: {e}"))
    }

    // ── Plugins ────────────────────────────────────────────────────────

    fn user_plugins_dir(&self) -> PathBuf {
        let dir = self.base_dir.join("plugins");
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn resolve_bundled_plugins_dir(&self) -> Option<PathBuf> {
        if let Ok(bundled) = env::var("PORACODE_BUNDLED_PLUGINS_DIR") {
            let trimmed = bundled.trim();
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
        let exe = env::current_exe().ok();
        let cwd = env::current_dir().ok();
        resolve_bundled_plugins_dir_from(exe.as_deref(), cwd.as_deref())
    }

    fn collect_loaded_plugins(&self, project_path: Option<&Path>) -> Vec<Value> {
        let mut plugins = Vec::new();
        let mut seen_roots: Vec<PathBuf> = Vec::new();
        let mut seen_names: BTreeSet<String> = BTreeSet::new();

        let mut scan_root_once = |dir: &Path, source: &str| {
            let key = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
            if seen_roots.iter().any(|existing| existing == &key) {
                return;
            }
            seen_roots.push(key);
            let mut found = Vec::new();
            scan_plugins_root(dir, source, &mut found);
            for plugin in found {
                if let Some(name) = plugin["name"].as_str()
                    && seen_names.insert(name.to_owned())
                {
                    plugins.push(plugin);
                }
            }
        };

        if let Some(bundled) = self.resolve_bundled_plugins_dir() {
            scan_root_once(&bundled, "bundled");
        }
        let user_dir = self.user_plugins_dir();
        scan_root_once(&user_dir, "user");
        if let Some(proj) = project_path {
            let proj_plugins = proj.join(".poracode").join("plugins");
            scan_root_once(&proj_plugins, "project");
        }
        plugins.sort_by(|a, b| {
            a["name"]
                .as_str()
                .unwrap_or("")
                .cmp(b["name"].as_str().unwrap_or(""))
        });
        plugins
    }

    fn list_plugins(&self, params: &Value) -> Result<Value, String> {
        let project_path = params
            .get("projectLocation")
            .filter(|v| !v.is_null())
            .and_then(extract_project_path);
        let user_dir = self.user_plugins_dir();
        let plugins = self.collect_loaded_plugins(project_path.as_deref());
        Ok(json!({
            "plugins": plugins,
            "userPluginsDir": user_dir.to_string_lossy(),
        }))
    }

    // ── Plugin Catalog ─────────────────────────────────────────────────

    fn plugin_catalog(&self, params: &Value) -> Result<Value, String> {
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;
        let _lock = self.catalog_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut store = self.read_catalog_store()?;

        match action {
            "list" => Ok(self.catalog_result(&store.catalogs)),
            "artwork" => {
                let target = params
                    .get("target")
                    .ok_or_else(|| "target is required".to_owned())?;
                let data_url = self.resolve_artwork(target, &store.catalogs);
                let mut artwork = Map::new();
                artwork.insert("version".into(), json!(1));
                if let Some(du) = data_url {
                    artwork.insert("dataUrl".into(), json!(du));
                }
                Ok(json!({
                    "catalogs": [],
                    "installations": [],
                    "artwork": Value::Object(artwork),
                }))
            }
            "add" => {
                let source = params
                    .get("source")
                    .ok_or_else(|| "source is required".to_owned())?
                    .clone();
                let id = Uuid::new_v4().to_string();
                let snapshot_dir = self.base_dir.join("plugin-catalogs").join(&id);
                let (name, revision, entries) = load_catalog_source(&source, &snapshot_dir)?;
                store.catalogs.push(StoredCatalogSnapshot {
                    id,
                    name,
                    source,
                    root: snapshot_dir.to_string_lossy().into_owned(),
                    revision,
                    refreshed_at: now_secs(),
                    entries,
                });
                self.write_catalog_store(&store)?;
                Ok(self.catalog_result(&store.catalogs))
            }
            "refresh" => {
                let catalog_id = params["catalogId"]
                    .as_str()
                    .ok_or_else(|| "catalogId is required".to_owned())?;
                let cat = store
                    .catalogs
                    .iter_mut()
                    .find(|c| c.id == catalog_id)
                    .ok_or_else(|| "Catalog not found".to_owned())?;
                let snapshot_dir = PathBuf::from(&cat.root);
                let (name, revision, entries) = load_catalog_source(&cat.source, &snapshot_dir)?;
                cat.name = name;
                cat.revision = revision;
                cat.entries = entries;
                cat.refreshed_at = now_secs();
                self.write_catalog_store(&store)?;
                Ok(self.catalog_result(&store.catalogs))
            }
            "remove-source" => {
                let catalog_id = params["catalogId"]
                    .as_str()
                    .ok_or_else(|| "catalogId is required".to_owned())?;
                if let Some(pos) = store.catalogs.iter().position(|c| c.id == catalog_id) {
                    let removed = store.catalogs.remove(pos);
                    if !removed.root.is_empty() {
                        let _ = fs::remove_dir_all(&removed.root);
                    }
                    self.write_catalog_store(&store)?;
                }
                Ok(self.catalog_result(&store.catalogs))
            }
            "inspect" => {
                let catalog_id = params["catalogId"]
                    .as_str()
                    .ok_or_else(|| "catalogId is required".to_owned())?;
                let entry_name = params["entryName"]
                    .as_str()
                    .ok_or_else(|| "entryName is required".to_owned())?;
                let cat = store
                    .catalogs
                    .iter()
                    .find(|c| c.id == catalog_id)
                    .ok_or_else(|| "Catalog not found".to_owned())?;
                let entry = cat
                    .entries
                    .iter()
                    .find(|e| e["name"].as_str() == Some(entry_name))
                    .ok_or_else(|| "Catalog entry not found".to_owned())?;
                let pkg_dir = resolve_catalog_package_dir(cat, entry)?;
                let loaded = load_plugin_from_directory(&pkg_dir, "user", true)
                    .ok_or_else(|| "Catalog package failed validation".to_owned())?;
                let digest = compute_package_digest(&pkg_dir)?;
                let mut res = self.catalog_result(&store.catalogs);
                if let Some(obj) = res.as_object_mut() {
                    obj.insert(
                        "inspection".into(),
                        json!({
                            "plugin": loaded,
                            "digest": digest,
                            "revision": cat.revision,
                        }),
                    );
                }
                Ok(res)
            }
            "install" | "update" => {
                let catalog_id = params["catalogId"]
                    .as_str()
                    .ok_or_else(|| "catalogId is required".to_owned())?;
                let entry_name = params["entryName"]
                    .as_str()
                    .ok_or_else(|| "entryName is required".to_owned())?;
                let review_digest = params["reviewDigest"]
                    .as_str()
                    .ok_or_else(|| "reviewDigest is required".to_owned())?;
                let cat = store
                    .catalogs
                    .iter()
                    .find(|c| c.id == catalog_id)
                    .ok_or_else(|| "Catalog not found".to_owned())?;
                let entry = cat
                    .entries
                    .iter()
                    .find(|e| e["name"].as_str() == Some(entry_name))
                    .ok_or_else(|| "Catalog entry not found".to_owned())?;
                let pkg_dir = resolve_catalog_package_dir(cat, entry)?;
                let digest = compute_package_digest(&pkg_dir)?;
                if digest != review_digest {
                    return Err(
                        "Package digest changed since review; re-inspect before installing"
                            .to_owned(),
                    );
                }
                let loaded = load_plugin_from_directory(&pkg_dir, "user", true)
                    .ok_or_else(|| "Catalog package failed validation".to_owned())?;
                let plugin_name = loaded["name"].as_str().unwrap_or(entry_name);
                let user_dir = self.user_plugins_dir();
                let dest = user_dir.join(plugin_name);
                if dest.exists() {
                    let _ = fs::remove_dir_all(&dest);
                }
                copy_dir_safely(&pkg_dir, &dest)?;
                let receipt = json!({
                    "formatVersion": 1,
                    "pluginName": plugin_name,
                    "catalogId": cat.id,
                    "catalogName": cat.name,
                    "catalogSource": cat.source,
                    "packageSource": entry["source"],
                    "entryName": entry_name,
                    "revision": cat.revision,
                    "digest": digest,
                    "installedAt": now_secs(),
                });
                fs::write(
                    dest.join(RECEIPT_FILE),
                    serde_json::to_string_pretty(&receipt).map_err(|e| e.to_string())?,
                )
                .map_err(|e| format!("Failed writing install receipt: {e}"))?;
                Ok(self.catalog_result(&store.catalogs))
            }
            "remove-package" => {
                let plugin_name = params["pluginName"]
                    .as_str()
                    .ok_or_else(|| "pluginName is required".to_owned())?;
                if !is_valid_plugin_name(plugin_name) {
                    return Err("Invalid pluginName".to_owned());
                }
                let user_dir = self.user_plugins_dir();
                let target = user_dir.join(plugin_name);
                if target.exists() {
                    fs::remove_dir_all(&target)
                        .map_err(|e| format!("Failed removing plugin package: {e}"))?;
                }
                self.remove_plugin_accounts(plugin_name);
                Ok(self.catalog_result(&store.catalogs))
            }
            other => Err(format!("Unsupported pluginCatalog action: {other}")),
        }
    }

    fn read_catalog_store(&self) -> Result<PluginCatalogStore, String> {
        let path = self.base_dir.join("plugin-catalogs.json");
        let Ok(text) = fs::read_to_string(&path) else {
            return Ok(PluginCatalogStore::default());
        };
        let raw: Value = serde_json::from_str(&text)
            .map_err(|e| format!("Plugin catalog store is invalid: {e}"))?;
        let ver = raw["version"].as_u64().unwrap_or(0);
        if ver != 1 && ver != 2 && ver != u64::from(PLUGIN_CATALOG_STORE_VERSION) {
            return Err(format!(
                "Plugin catalog store version {ver} is not supported"
            ));
        }
        let catalogs: Vec<StoredCatalogSnapshot> = raw["catalogs"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| serde_json::from_value::<StoredCatalogSnapshot>(v.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();
        Ok(PluginCatalogStore {
            version: PLUGIN_CATALOG_STORE_VERSION,
            catalogs,
        })
    }

    fn write_catalog_store(&self, store: &PluginCatalogStore) -> Result<(), String> {
        let path = self.base_dir.join("plugin-catalogs.json");
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let encoded = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
        fs::write(&path, encoded).map_err(|e| format!("Failed writing plugin-catalogs.json: {e}"))
    }

    fn catalog_result(&self, catalogs: &[StoredCatalogSnapshot]) -> Value {
        let user_dir = self.user_plugins_dir();
        let mut installations = Vec::new();
        if let Ok(entries) = fs::read_dir(&user_dir) {
            for entry in entries.filter_map(Result::ok) {
                let receipt_path = entry.path().join(RECEIPT_FILE);
                if let Ok(text) = fs::read_to_string(&receipt_path)
                    && let Ok(val) = serde_json::from_str::<Value>(&text)
                {
                    installations.push(val);
                }
            }
        }
        let public_catalogs: Vec<Value> = catalogs
            .iter()
            .map(|c| {
                json!({
                    "id": c.id,
                    "name": c.name,
                    "source": c.source,
                    "revision": c.revision,
                    "refreshedAt": c.refreshed_at,
                    "entries": c.entries,
                })
            })
            .collect();
        json!({
            "catalogs": public_catalogs,
            "installations": installations,
        })
    }

    fn resolve_artwork(
        &self,
        target: &Value,
        catalogs: &[StoredCatalogSnapshot],
    ) -> Option<String> {
        let target_type = target["type"].as_str()?;
        let root = if target_type == "plugin" {
            let name = target["pluginName"].as_str()?;
            let proj = target["projectFsPath"].as_str().map(Path::new);
            let plugins = self.collect_loaded_plugins(proj);
            let found = plugins
                .into_iter()
                .find(|p| p["name"].as_str() == Some(name))?;
            PathBuf::from(found["root"].as_str()?)
        } else if target_type == "catalog" {
            let cat_id = target["catalogId"].as_str()?;
            let entry_name = target["entryName"].as_str()?;
            let cat = catalogs.iter().find(|c| c.id == cat_id)?;
            let entry = cat
                .entries
                .iter()
                .find(|e| e["name"].as_str() == Some(entry_name))?;
            resolve_catalog_package_dir(cat, entry).ok()?
        } else {
            return None;
        };
        let manifest_path = root.join("plugin.json");
        let text = fs::read_to_string(&manifest_path).ok()?;
        let manifest: Value = serde_json::from_str(&text).ok()?;
        let icon_rel = manifest["extensions"]["com.poracode.client"]["icon"].as_str()?;
        let canonical_root = root.canonicalize().ok()?;
        let candidate = canonical_root.join(icon_rel).canonicalize().ok()?;
        if !candidate.starts_with(&canonical_root) || !candidate.is_file() {
            return None;
        }
        let bytes = fs::read(&candidate).ok()?;
        if bytes.len() > 24 * 1024 {
            return None;
        }
        Some(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    }

    // ── Plugin Accounts ────────────────────────────────────────────────

    fn plugin_accounts(&self, params: &Value) -> Result<Value, String> {
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;
        let plugin_name = params["pluginName"]
            .as_str()
            .ok_or_else(|| "pluginName is required".to_owned())?;
        let _lock = self.accounts_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut store = self.read_account_store();
        let plugins = self.collect_loaded_plugins(None);
        let plugin = plugins
            .iter()
            .find(|p| p["name"].as_str() == Some(plugin_name))
            .ok_or_else(|| "Plugin not found.".to_owned())?;

        let list_accounts = |acc_store: &PluginAccountStore| -> Vec<Value> {
            acc_store
                .accounts
                .iter()
                .filter(|a| a.plugin_name == plugin_name)
                .map(|a| {
                    json!({
                        "id": a.id,
                        "pluginName": a.plugin_name,
                        "serverName": a.server_name,
                        "label": a.label,
                        "scopes": [],
                        "status": "disconnected",
                        "selected": a.selected,
                    })
                })
                .collect()
        };

        match action {
            "list" => Ok(json!({ "accounts": list_accounts(&store) })),
            "begin" => {
                let server_name = params["serverName"]
                    .as_str()
                    .ok_or_else(|| "serverName is required".to_owned())?;
                let label = params["label"]
                    .as_str()
                    .ok_or_else(|| "label is required".to_owned())?;
                let mcp_entry = plugin["mcpServers"]
                    .as_array()
                    .and_then(|arr| arr.iter().find(|s| s["name"].as_str() == Some(server_name)))
                    .ok_or_else(|| "This service does not support MCP OAuth sign-in.".to_owned())?;
                let url = mcp_entry["entry"]["url"]
                    .as_str()
                    .ok_or_else(|| "This service does not support MCP OAuth sign-in.".to_owned())?
                    .trim()
                    .to_owned();
                let id = params["accountId"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                if let Some(existing) = store.accounts.iter_mut().find(|a| a.id == id) {
                    existing.label = label.to_owned();
                } else {
                    let has_selected = store.accounts.iter().any(|a| {
                        a.plugin_name == plugin_name && a.server_name == server_name && a.selected
                    });
                    store.accounts.push(PluginAccountRecord {
                        id: id.clone(),
                        plugin_name: plugin_name.to_owned(),
                        server_name: server_name.to_owned(),
                        label: label.to_owned(),
                        selected: !has_selected,
                        url,
                    });
                }
                self.write_account_store(&store)?;
                Ok(json!({
                    "accounts": list_accounts(&store),
                    "accountId": id,
                }))
            }
            "select" => {
                let server_name = params["serverName"]
                    .as_str()
                    .ok_or_else(|| "serverName is required".to_owned())?;
                let account_id = params["accountId"]
                    .as_str()
                    .ok_or_else(|| "accountId is required".to_owned())?;
                if !store
                    .accounts
                    .iter()
                    .any(|a| a.id == account_id && a.plugin_name == plugin_name)
                {
                    return Err("Plugin account not found.".to_owned());
                }
                for acc in &mut store.accounts {
                    if acc.plugin_name == plugin_name && acc.server_name == server_name {
                        acc.selected = acc.id == account_id;
                    }
                }
                self.write_account_store(&store)?;
                Ok(json!({ "accounts": list_accounts(&store) }))
            }
            "logout" => {
                let account_id = params["accountId"]
                    .as_str()
                    .ok_or_else(|| "accountId is required".to_owned())?;
                store.accounts.retain(|a| a.id != account_id);
                self.write_account_store(&store)?;
                Ok(json!({ "accounts": list_accounts(&store) }))
            }
            other => Err(format!("Unsupported pluginAccounts action: {other}")),
        }
    }

    fn remove_plugin_accounts(&self, plugin_name: &str) {
        let _lock = self.accounts_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut store = self.read_account_store();
        store.accounts.retain(|a| a.plugin_name != plugin_name);
        let _ = self.write_account_store(&store);
    }

    fn read_account_store(&self) -> PluginAccountStore {
        let path = self.base_dir.join("plugin-accounts.json");
        let Ok(text) = fs::read_to_string(&path) else {
            return PluginAccountStore::default();
        };
        serde_json::from_str::<PluginAccountStore>(&text)
            .ok()
            .filter(|s| s.version == PLUGIN_ACCOUNT_STORE_VERSION)
            .unwrap_or_default()
    }

    fn write_account_store(&self, store: &PluginAccountStore) -> Result<(), String> {
        let path = self.base_dir.join("plugin-accounts.json");
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let encoded = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
        fs::write(&path, encoded).map_err(|e| format!("Failed writing plugin-accounts.json: {e}"))
    }
}

// ── Skill & Plugin Helpers ─────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
fn build_skill_entry(
    id: &str,
    name: &str,
    description: &str,
    folder_name: &str,
    abs_path: &str,
    skill_file_path: &str,
    root_path: &str,
    spec: &SkillRootSpec,
    enabled: bool,
    valid: bool,
    invalid_reason: Option<&'static str>,
    invocation: Option<&str>,
    plugin_id: Option<&str>,
    plugin_name: Option<&str>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("name".into(), json!(name));
    obj.insert("description".into(), json!(description));
    obj.insert("folderName".into(), json!(folder_name));
    obj.insert("absolutePath".into(), json!(abs_path));
    obj.insert("skillFilePath".into(), json!(skill_file_path));
    obj.insert("rootPath".into(), json!(root_path));
    obj.insert("providerId".into(), json!(spec.provider_id));
    obj.insert("providerLabel".into(), json!(spec.provider_label));
    obj.insert("scope".into(), json!(spec.scope));
    obj.insert("scopeLabel".into(), json!(spec.scope_label));
    if let Some(avail) = spec.availability {
        obj.insert("availability".into(), json!(avail));
    }
    obj.insert("origin".into(), json!(spec.origin));
    if let Some(pid) = plugin_id {
        obj.insert("pluginId".into(), json!(pid));
    }
    if let Some(pname) = plugin_name {
        obj.insert("pluginName".into(), json!(pname));
    }
    obj.insert("enabled".into(), json!(enabled));
    obj.insert("mutable".into(), json!(spec.mutable));
    obj.insert("valid".into(), json!(valid));
    obj.insert("linked".into(), json!(false));
    if let Some(reason) = invalid_reason {
        obj.insert("invalidReason".into(), json!(reason));
    }
    if let Some(inv) = invocation {
        obj.insert("invocation".into(), json!(inv));
    }
    Value::Object(obj)
}

fn read_skill_frontmatter(path: &Path, fallback_name: &str) -> (String, String) {
    let Ok(text) = fs::read_to_string(path) else {
        return (fallback_name.to_owned(), String::new());
    };
    let mut name = None;
    let mut desc = None;
    let mut lines = text.strip_prefix('\u{feff}').unwrap_or(&text).lines();
    if lines.next().is_some_and(|l| l.trim() == "---") {
        for line in lines {
            let trimmed = line.trim();
            if trimmed == "---" || trimmed == "..." {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let val = v.trim().trim_matches('"').trim_matches('\'').to_owned();
                match k.trim() {
                    "name" if !val.is_empty() => name = Some(val),
                    "description" => desc = Some(val),
                    _ => {}
                }
            }
        }
    }
    (
        name.unwrap_or_else(|| fallback_name.to_owned()),
        desc.unwrap_or_default(),
    )
}

fn validate_skill_file(
    path: &Path,
    folder_name: &str,
    name: &str,
    description: &str,
) -> (bool, Option<&'static str>, Option<String>) {
    let Ok(meta) = fs::metadata(path) else {
        return (false, Some("missing-file"), None);
    };
    if !meta.is_file() {
        return (false, Some("missing-file"), None);
    }
    if meta.len() > MAX_SKILL_FILE_BYTES {
        return (false, Some("too-large"), None);
    }
    if !is_valid_skill_name(name) {
        return (false, Some("invalid-name"), None);
    }
    if name != folder_name {
        return (false, Some("name-mismatch"), None);
    }
    if description.is_empty() {
        return (false, Some("missing-description"), None);
    }
    if description.len() > 1024 {
        return (false, Some("description-too-long"), None);
    }
    (true, None, None)
}

pub fn is_valid_skill_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("--")
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

pub fn is_valid_plugin_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || value.contains("--") || value.contains("..") {
        return false;
    }
    let first = bytes[0];
    let last = bytes[bytes.len() - 1];
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && (last.is_ascii_lowercase() || last.is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'.')
}

pub fn scan_plugins_root(root: &Path, source: &str, out: &mut Vec<Value>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    for dir in dirs {
        if let Some(plugin) = load_plugin_from_directory(&dir, source, false) {
            out.push(plugin);
        }
    }
}

pub fn load_plugin_from_directory(
    directory: &Path,
    source: &str,
    catalog_install: bool,
) -> Option<Value> {
    let root = directory.canonicalize().ok()?;
    if !root.is_dir() {
        return None;
    }
    let manifest_candidates = [
        root.join("plugin.json"),
        root.join(".agents").join("plugin.json"),
        root.join(".claude-plugin").join("plugin.json"),
        root.join(".cursor-plugin").join("plugin.json"),
    ];
    let manifest_path = manifest_candidates.into_iter().find(|p| p.is_file())?;
    let canonical_manifest = manifest_path.canonicalize().ok()?;
    if !canonical_manifest.starts_with(&root) {
        return None;
    }
    let manifest_text = fs::read_to_string(&canonical_manifest).ok()?;
    let manifest: Value = serde_json::from_str(&manifest_text).ok()?;
    let name = manifest["name"].as_str()?;
    if !is_valid_plugin_name(name) {
        return None;
    }
    let mut diagnostics: Vec<Value> = Vec::new();
    let mut skills: Vec<Value> = Vec::new();
    let skills_dir = root.join("skills");
    if skills_dir.is_dir()
        && let Ok(canon_skills) = skills_dir.canonicalize()
        && canon_skills.starts_with(&root)
        && let Ok(children) = fs::read_dir(&canon_skills)
    {
        let mut child_paths: Vec<PathBuf> = children
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        child_paths.sort();
        for folder_path in child_paths {
            let Ok(canon_folder) = folder_path.canonicalize() else {
                continue;
            };
            if !canon_folder.starts_with(&canon_skills) {
                diagnostics.push(json!({
                    "severity": "warning",
                    "scope": "skill",
                    "code": "path-escapes-root",
                    "message": "Skill directory escapes plugin root.",
                }));
                continue;
            }
            if canon_folder.join(SKILL_FILE_NAME).is_file()
                && let Some(folder) = canon_folder.file_name().and_then(|n| n.to_str())
            {
                skills.push(json!({
                    "folder": folder,
                    "path": canon_folder.to_string_lossy(),
                }));
            }
        }
    }

    let mut mcp_servers: Vec<Value> = Vec::new();
    let mcp_path = root.join("mcp.json");
    if mcp_path.is_file()
        && let Ok(canon_mcp) = mcp_path.canonicalize()
        && canon_mcp.starts_with(&root)
        && let Ok(mcp_text) = fs::read_to_string(&canon_mcp)
        && let Ok(mcp_json) = serde_json::from_str::<Value>(&mcp_text)
        && let Some(servers_obj) = mcp_json["mcpServers"]
            .as_object()
            .or_else(|| mcp_json.as_object())
    {
        for (srv_name, entry) in servers_obj {
            if srv_name != "$schema" && entry.is_object() {
                mcp_servers.push(json!({
                    "name": srv_name,
                    "entry": entry,
                }));
            }
        }
    }

    let mut poracode_ext = manifest["extensions"]["com.poracode.client"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    poracode_ext
        .entry("category")
        .or_insert_with(|| json!("developer-tools"));
    poracode_ext
        .entry("featured")
        .or_insert_with(|| json!(false));
    poracode_ext
        .entry("communityMaintained")
        .or_insert_with(|| json!(false));
    poracode_ext
        .entry("defaultEnabled")
        .or_insert_with(|| json!(true));
    poracode_ext
        .entry("alwaysEnabled")
        .or_insert_with(|| json!(false));
    poracode_ext
        .entry("nativePluginNames")
        .or_insert_with(|| json!([]));
    poracode_ext
        .entry("builtInMcpServerIds")
        .or_insert_with(|| json!([]));
    poracode_ext.entry("skills").or_insert_with(|| json!({}));
    if catalog_install || root.join(RECEIPT_FILE).is_file() {
        poracode_ext.insert("defaultEnabled".into(), json!(false));
        poracode_ext.insert("alwaysEnabled".into(), json!(false));
        poracode_ext.insert("nativePluginNames".into(), json!([]));
        poracode_ext.insert("builtInMcpServerIds".into(), json!([]));
    }

    Some(json!({
        "name": name,
        "source": source,
        "root": root.to_string_lossy(),
        "manifest": manifest,
        "poracode": Value::Object(poracode_ext),
        "skills": skills,
        "mcpServers": mcp_servers,
        "diagnostics": diagnostics,
    }))
}

fn load_catalog_source(
    source: &Value,
    snapshot_dir: &Path,
) -> Result<(String, String, Vec<Value>), String> {
    let source_type = source["type"].as_str().unwrap_or("");
    let (root, revision, default_name) = match source_type {
        "local" => {
            let p = PathBuf::from(
                source["path"]
                    .as_str()
                    .ok_or_else(|| "local source path is required".to_owned())?,
            );
            if !p.is_dir() {
                return Err("Local catalog directory does not exist".to_owned());
            }
            let rev = compute_package_digest(&p).unwrap_or_else(|_| "local".to_owned());
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Local Catalog")
                .to_owned();
            (p, rev, name)
        }
        "git" => {
            let url = source["url"]
                .as_str()
                .ok_or_else(|| "git url is required".to_owned())?;
            if snapshot_dir.join(".git").is_dir() {
                let _ = Command::new("git")
                    .current_dir(snapshot_dir)
                    .args(["fetch", "--depth", "1", "origin"])
                    .output();
                let _ = Command::new("git")
                    .current_dir(snapshot_dir)
                    .args(["reset", "--hard", "FETCH_HEAD"])
                    .output();
            } else {
                if let Some(parent) = snapshot_dir.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let mut args = vec!["clone", "--depth", "1"];
                if let Some(r) = source["ref"].as_str() {
                    args.push("--branch");
                    args.push(r);
                }
                args.push(url);
                let out = Command::new("git")
                    .args(&args)
                    .arg(snapshot_dir)
                    .output()
                    .map_err(|e| format!("Failed running git clone: {e}"))?;
                if !out.status.success() {
                    return Err(String::from_utf8_lossy(&out.stderr).trim().to_owned());
                }
            }
            let rev = Command::new("git")
                .current_dir(snapshot_dir)
                .args(["rev-parse", "HEAD"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
                .unwrap_or_else(|| "HEAD".to_owned());
            (snapshot_dir.to_path_buf(), rev, url.to_owned())
        }
        other => return Err(format!("Unsupported catalog source type: {other}")),
    };

    let manifest_paths = [
        "marketplace.json",
        ".agents/plugins/marketplace.json",
        ".claude-plugin/marketplace.json",
        ".cursor-plugin/marketplace.json",
    ];
    let manifest_file = manifest_paths
        .iter()
        .map(|rel| root.join(rel))
        .find(|p| p.is_file())
        .ok_or_else(|| "No marketplace.json found in catalog".to_owned())?;
    let text = fs::read_to_string(&manifest_file)
        .map_err(|e| format!("Failed reading marketplace.json: {e}"))?;
    let parsed: Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid marketplace.json: {e}"))?;
    let name = parsed["name"].as_str().unwrap_or(&default_name).to_owned();
    let entries: Vec<Value> = parsed["plugins"]
        .as_array()
        .or_else(|| parsed["entries"].as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let ename = item["name"].as_str()?;
                    let desc = item["description"].as_str().unwrap_or("");
                    let src = if let Some(p) = item["source"].as_str() {
                        json!({ "type": "path", "path": p })
                    } else if item["source"].is_object() {
                        item["source"].clone()
                    } else {
                        json!({ "type": "path", "path": format!("plugins/{ename}") })
                    };
                    let mut obj = Map::new();
                    obj.insert("name".into(), json!(ename));
                    obj.insert("description".into(), json!(desc));
                    if let Some(ver) = item["version"].as_str() {
                        obj.insert("version".into(), json!(ver));
                    }
                    if let Some(cat) = item["category"].as_str() {
                        obj.insert("category".into(), json!(cat));
                    }
                    obj.insert("source".into(), src);
                    obj.insert("unavailable".into(), json!([]));
                    Some(Value::Object(obj))
                })
                .collect()
        })
        .unwrap_or_default();

    Ok((name, revision, entries))
}

fn resolve_catalog_package_dir(
    catalog: &StoredCatalogSnapshot,
    entry: &Value,
) -> Result<PathBuf, String> {
    let base = if catalog.source["type"].as_str() == Some("local") {
        PathBuf::from(
            catalog.source["path"]
                .as_str()
                .ok_or_else(|| "Missing local catalog path".to_owned())?,
        )
    } else {
        PathBuf::from(&catalog.root)
    };
    let rel = entry["source"]["path"]
        .as_str()
        .ok_or_else(|| "Unsupported catalog entry source".to_owned())?;
    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("Catalog package path escapes its source.".to_owned());
    }
    let canon_base = base
        .canonicalize()
        .map_err(|_| "Catalog source directory is unavailable".to_owned())?;
    let target = canon_base
        .join(rel_path)
        .canonicalize()
        .map_err(|_| "Catalog package directory is unavailable".to_owned())?;
    if !target.starts_with(&canon_base) {
        return Err("Catalog package path escapes its source.".to_owned());
    }
    Ok(target)
}

fn skill_invocation_for_agent(agent_kind: Option<&str>) -> &'static str {
    match agent_kind {
        Some("codex") => "dollar",
        Some("pi") => "skill",
        Some("claude" | "copilot" | "commandcode" | "grok") | None => "slash",
        Some(_) => "prompt",
    }
}

fn resolve_bundled_plugins_dir_from(exe: Option<&Path>, cwd: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(exe_path) = exe
        && let Some(exe_dir) = exe_path.parent()
    {
        candidates.push(exe_dir.join("plugins"));
        if let Some(parent) = exe_dir.parent() {
            candidates.push(parent.join("plugins"));
            if let Some(grandparent) = parent.parent() {
                candidates.push(grandparent.join("plugins"));
            }
        }
        for ancestor in exe_dir.ancestors() {
            candidates.push(ancestor.join("resources").join("plugins"));
        }
    }
    if let Some(cwd_path) = cwd {
        for ancestor in cwd_path.ancestors().take(4) {
            candidates.push(ancestor.join("resources").join("plugins"));
        }
    }
    candidates.into_iter().find(|p| p.is_dir())
}

fn compute_skill_digest(root: &Path) -> Result<String, String> {
    compute_package_digest_excluding(root, &[RECEIPT_FILE, ".poracode-skill.json"])
}

fn compute_package_digest(root: &Path) -> Result<String, String> {
    compute_package_digest_excluding(root, &[RECEIPT_FILE])
}

fn compute_package_digest_excluding(root: &Path, excluded: &[&str]) -> Result<String, String> {
    let mut files: Vec<PathBuf> = Vec::new();
    collect_regular_files(root, &mut files)?;
    files.sort();
    let mut hasher = Sha256::new();
    for path in files {
        let rel = path
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if excluded.contains(&rel.as_str()) {
            continue;
        }
        hasher.update(rel.as_bytes());
        hasher.update([0u8]);
        let bytes =
            fs::read(&path).map_err(|e| format!("Failed hashing {}: {e}", path.display()))?;
        hasher.update(bytes);
        hasher.update([0u8]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok(hex)
}

fn collect_regular_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("Failed reading {}: {e}", dir.display()))?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_regular_files(&path, out)?;
        } else if ft.is_file() {
            out.push(path);
        }
    }
    Ok(())
}

fn copy_dir_safely(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst)
        .map_err(|e| format!("Failed creating directory {}: {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_safely(&src_path, &dst_path)?;
        } else if ft.is_file() {
            fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("Failed copying {}: {e}", src_path.display()))?;
        }
    }
    Ok(())
}

fn extract_project_path(loc: &Value) -> Option<PathBuf> {
    match loc["kind"].as_str() {
        Some("posix" | "windows") => loc["path"].as_str().map(PathBuf::from),
        Some("wsl") => loc["uncPath"]
            .as_str()
            .or_else(|| loc["linuxPath"].as_str())
            .map(PathBuf::from),
        _ => None,
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn scans_toggles_disabled_and_deletes_skills() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base_dir = dir.path().join("poracode");
        let skills_root = base_dir.join("skills");
        let skill_dir = skills_root.join("my-skill");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: my-skill\ndescription: A helpful skill\n---\nBody\n",
        )
        .unwrap();

        let svc = SkillsPluginsService::new(base_dir.clone(), Arc::new(EventBus::new()));
        let scan1 = svc.dispatch("scanSkills", &json!({})).expect("scanSkills");
        let skills1 = scan1["skills"].as_array().unwrap();
        let found = skills1
            .iter()
            .find(|s| s["name"] == "my-skill")
            .expect("my-skill found");
        assert_eq!(found["enabled"], true);
        assert_eq!(found["valid"], true);
        assert_eq!(found["mutable"], true);

        // Disable moves it into .disabled/my-skill
        let abs = found["absolutePath"].as_str().unwrap().to_owned();
        svc.dispatch(
            "setSkillEnabled",
            &json!({ "absolutePath": abs, "enabled": false }),
        )
        .expect("disable skill");
        assert!(!skill_dir.exists());
        assert!(skills_root.join(".disabled/my-skill/SKILL.md").is_file());

        let scan2 = svc.dispatch("scanSkills", &json!({})).expect("scan2");
        let found2 = scan2["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "my-skill")
            .expect("disabled skill still scanned");
        assert_eq!(found2["enabled"], false);
        assert!(
            !scan2["effectiveSkillIds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|id| id == &found2["id"])
        );

        // Re-enable moves it back
        let disabled_abs = found2["absolutePath"].as_str().unwrap().to_owned();
        svc.dispatch(
            "setSkillEnabled",
            &json!({ "absolutePath": disabled_abs, "enabled": true }),
        )
        .expect("enable skill");
        assert!(skill_dir.join("SKILL.md").is_file());

        // Delete removes it cleanly
        svc.dispatch(
            "deleteSkill",
            &json!({ "absolutePath": skill_dir.to_string_lossy() }),
        )
        .expect("delete skill");
        assert!(!skill_dir.exists());
    }

    #[test]
    fn lists_plugins_from_user_and_project_directories() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base_dir = dir.path().join("poracode");
        let user_plugin = base_dir.join("plugins/demo-plugin");
        fs::create_dir_all(user_plugin.join("skills/helper")).unwrap();
        fs::write(
            user_plugin.join("plugin.json"),
            r#"{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo-plugin","version":"1.0.0"}"#,
        )
        .unwrap();
        fs::write(
            user_plugin.join("skills/helper/SKILL.md"),
            "---\nname: helper\ndescription: Demo helper\n---\n",
        )
        .unwrap();
        fs::write(
            user_plugin.join("mcp.json"),
            r#"{"mcpServers":{"srv":{"command":"node","args":["index.js"]}}}"#,
        )
        .unwrap();

        let proj_dir = dir.path().join("project");
        let proj_plugin = proj_dir.join(".poracode/plugins/proj-plugin");
        fs::create_dir_all(&proj_plugin).unwrap();
        fs::write(
            proj_plugin.join("plugin.json"),
            r#"{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"proj-plugin"}"#,
        )
        .unwrap();

        let svc = SkillsPluginsService::new(base_dir.clone(), Arc::new(EventBus::new()));
        let res = svc
            .dispatch(
                "listPlugins",
                &json!({
                    "projectLocation": {
                        "kind": "posix",
                        "path": proj_dir.to_string_lossy()
                    }
                }),
            )
            .expect("listPlugins");
        let plugins = res["plugins"].as_array().unwrap();
        let non_bundled: Vec<&Value> = plugins
            .iter()
            .filter(|p| p["source"] != "bundled")
            .collect();
        assert_eq!(non_bundled.len(), 2);
        let demo = non_bundled
            .iter()
            .find(|p| p["name"] == "demo-plugin")
            .unwrap();
        assert_eq!(demo["source"], "user");
        assert_eq!(demo["skills"][0]["folder"], "helper");
        assert_eq!(demo["mcpServers"][0]["name"], "srv");

        let proj = non_bundled
            .iter()
            .find(|p| p["name"] == "proj-plugin")
            .unwrap();
        assert_eq!(proj["source"], "project");
    }

    #[test]
    fn loads_bundled_browser_plugin_with_built_in_mcp_server_ids() {
        let resources_plugins =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources/plugins");
        assert!(
            resources_plugins.is_dir(),
            "expected resources/plugins at {}",
            resources_plugins.display()
        );

        let mut plugins = Vec::new();
        scan_plugins_root(&resources_plugins, "bundled", &mut plugins);
        let browser = plugins
            .iter()
            .find(|p| p["name"] == "browser-tools")
            .expect("browser-tools bundled plugin loaded");
        assert_eq!(browser["source"], "bundled");
        assert_eq!(
            browser["poracode"]["builtInMcpServerIds"],
            json!(["browser"])
        );

        // Also verify bundled directory resolution across exe/cwd layouts.
        let tmp = tempfile::tempdir().expect("tempdir");
        let staged_root = tmp.path().join("staged");
        let staged_plugins = staged_root.join("plugins");
        let staged_exe = staged_root.join("hostd/darwin-universal/poracode-hostd");
        fs::create_dir_all(&staged_plugins).unwrap();
        fs::create_dir_all(staged_exe.parent().unwrap()).unwrap();
        assert_eq!(
            resolve_bundled_plugins_dir_from(Some(&staged_exe), None),
            Some(staged_plugins.clone())
        );

        let bin_exe = staged_root.join("bin/poracode-hostd");
        fs::create_dir_all(bin_exe.parent().unwrap()).unwrap();
        assert_eq!(
            resolve_bundled_plugins_dir_from(Some(&bin_exe), None),
            Some(staged_plugins)
        );

        let cwd_root = tmp.path().join("cwd-repo");
        let cwd_plugins = cwd_root.join("resources/plugins");
        fs::create_dir_all(&cwd_plugins).unwrap();
        assert_eq!(
            resolve_bundled_plugins_dir_from(None, Some(&cwd_root)),
            Some(cwd_plugins)
        );

        // Verify collect_loaded_plugins resolves bundled plugins automatically.
        let base_dir = tmp.path().join("poracode");
        let svc = SkillsPluginsService::new(base_dir, Arc::new(EventBus::new()));
        let res = svc
            .dispatch("listPlugins", &json!({}))
            .expect("listPlugins");
        let listed = res["plugins"].as_array().unwrap();
        let listed_browser = listed
            .iter()
            .find(|p| p["name"] == "browser-tools")
            .expect("browser-tools returned by listPlugins");
        assert_eq!(listed_browser["source"], "bundled");
        assert_eq!(
            listed_browser["poracode"]["builtInMcpServerIds"],
            json!(["browser"])
        );
    }

    #[test]
    fn scan_skills_returns_exact_invocation_for_all_nine_providers() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base_dir = dir.path().join("poracode");
        let proj_dir = dir.path().join("project");
        let skill_dir = proj_dir.join(".agents/skills/smoke-review");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: smoke-review\ndescription: Deterministic managed smoke skill\n---\n\n# Smoke review\n",
        )
        .unwrap();

        let svc = SkillsPluginsService::new(base_dir, Arc::new(EventBus::new()));
        let expected = [
            ("claude", "slash"),
            ("codex", "dollar"),
            ("gemini", "prompt"),
            ("opencode", "prompt"),
            ("copilot", "slash"),
            ("commandcode", "slash"),
            ("grok", "slash"),
            ("antigravity", "prompt"),
            ("pi", "skill"),
        ];

        for (agent_kind, invocation) in expected {
            let res = svc
                .dispatch(
                    "scanSkills",
                    &json!({
                        "projectLocation": {
                            "kind": "posix",
                            "path": proj_dir.to_string_lossy()
                        },
                        "agentKind": agent_kind,
                    }),
                )
                .expect("scanSkills");
            assert_eq!(
                res["invocation"].as_str(),
                Some(invocation),
                "unexpected invocation for {agent_kind}"
            );
            let effective = res["effectiveSkillIds"].as_array().unwrap();
            assert!(
                res["skills"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|s| s["name"] == "smoke-review" && effective.contains(&s["id"])),
                "{agent_kind} did not include smoke-review in effectiveSkillIds"
            );
        }

        let default_scan = svc
            .dispatch("scanSkills", &json!({}))
            .expect("default scan");
        assert_eq!(default_scan["invocation"], "slash");
    }

    #[test]
    fn skills_manager_smoke_sequence_round_trips() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base_dir = dir.path().join("poracode");
        let proj_dir = dir.path().join("project");
        let managed_skill_dir = proj_dir.join(".agents/skills/smoke-review");
        let external_skill_dir = proj_dir.join(".claude/skills/smoke-external");
        fs::create_dir_all(&managed_skill_dir).unwrap();
        fs::create_dir_all(&external_skill_dir).unwrap();
        fs::write(
            managed_skill_dir.join("SKILL.md"),
            "---\nname: smoke-review\ndescription: Deterministic managed smoke skill\n---\n\n# Smoke review\n",
        )
        .unwrap();
        fs::write(
            external_skill_dir.join("SKILL.md"),
            "---\nname: smoke-external\ndescription: Deterministic external smoke skill\n---\n\n# Smoke external\n",
        )
        .unwrap();

        let project_loc = json!({
            "kind": "posix",
            "path": proj_dir.to_string_lossy(),
        });
        let svc = SkillsPluginsService::new(base_dir, Arc::new(EventBus::new()));

        let initial = svc
            .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
            .expect("initial scanSkills");
        let initial_skills = initial["skills"].as_array().unwrap();
        let managed = initial_skills
            .iter()
            .find(|s| {
                s["name"] == "smoke-review" && s["scope"] == "project" && s["origin"] == "managed"
            })
            .expect("managed smoke-review discovered");
        let external = initial_skills
            .iter()
            .find(|s| {
                s["name"] == "smoke-external"
                    && s["scope"] == "project"
                    && s["origin"] == "external"
            })
            .expect("external smoke-external discovered");
        assert_eq!(managed["enabled"], true);
        assert_eq!(external["importState"], "available");

        // Disable and re-enable managed skill
        svc.dispatch(
            "setSkillEnabled",
            &json!({
                "absolutePath": managed["absolutePath"],
                "enabled": false,
                "projectLocation": project_loc,
            }),
        )
        .expect("disable managed skill");
        let disabled_scan = svc
            .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
            .expect("disabled scanSkills");
        let disabled_managed = disabled_scan["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "smoke-review" && s["origin"] == "managed")
            .expect("disabled managed skill scanned");
        assert_eq!(disabled_managed["enabled"], false);

        svc.dispatch(
            "setSkillEnabled",
            &json!({
                "absolutePath": disabled_managed["absolutePath"],
                "enabled": true,
                "projectLocation": project_loc,
            }),
        )
        .expect("re-enable managed skill");

        // Import external skill via copy into .agents/skills/smoke-external
        let imported = svc
            .dispatch(
                "importSkills",
                &json!({
                    "skills": [{
                        "sourcePath": external["absolutePath"],
                        "destinationScope": "project",
                        "mode": "copy",
                        "replace": false,
                        "projectLocation": project_loc,
                    }]
                }),
            )
            .expect("importSkills");
        let imported_paths = imported["imported"].as_array().unwrap();
        assert_eq!(imported_paths.len(), 1);
        let imported_dest = imported_paths[0].as_str().unwrap().to_owned();
        assert_eq!(
            PathBuf::from(&imported_dest),
            proj_dir.join(".agents/skills/smoke-external")
        );

        // External skill now reports already-imported and enabled
        let imported_scan = svc
            .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
            .expect("post-import scanSkills");
        let imported_external = imported_scan["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| {
                s["name"] == "smoke-external"
                    && s["scope"] == "project"
                    && s["origin"] == "external"
            })
            .expect("external skill still present");
        assert_eq!(imported_external["enabled"], true);
        assert_eq!(imported_external["importState"], "already-imported");

        // Disable and re-enable external skill
        svc.dispatch(
            "setSkillEnabled",
            &json!({
                "absolutePath": imported_external["absolutePath"],
                "enabled": false,
                "projectLocation": project_loc,
            }),
        )
        .expect("disable external skill");
        let disabled_ext_scan = svc
            .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
            .expect("disabled external scanSkills");
        let disabled_ext = disabled_ext_scan["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| {
                s["name"] == "smoke-external"
                    && s["scope"] == "project"
                    && s["origin"] == "external"
            })
            .expect("disabled external skill scanned");
        assert_eq!(disabled_ext["enabled"], false);

        svc.dispatch(
            "setSkillEnabled",
            &json!({
                "absolutePath": disabled_ext["absolutePath"],
                "enabled": true,
                "projectLocation": project_loc,
            }),
        )
        .expect("re-enable external skill");

        // Modify managed copy to verify conflict detection
        fs::write(
            Path::new(&imported_dest).join("SKILL.md"),
            "---\nname: smoke-external\ndescription: Modified managed copy\n---\n",
        )
        .unwrap();
        let conflict_scan = svc
            .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
            .expect("conflict scanSkills");
        let conflict_ext = conflict_scan["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| {
                s["name"] == "smoke-external"
                    && s["scope"] == "project"
                    && s["origin"] == "external"
            })
            .expect("conflict external skill scanned");
        assert_eq!(conflict_ext["importState"], "conflict");

        // Delete imported managed copy without breaking external skill
        svc.dispatch(
            "deleteSkill",
            &json!({
                "absolutePath": imported_dest,
                "projectLocation": project_loc,
            }),
        )
        .expect("delete imported skill");
        let final_scan = svc
            .dispatch("scanSkills", &json!({ "projectLocation": project_loc }))
            .expect("final scanSkills");
        let final_skills = final_scan["skills"].as_array().unwrap();
        assert!(!final_skills.iter().any(|s| s["name"] == "smoke-external"
            && s["scope"] == "project"
            && s["origin"] == "managed"));
        let remaining_ext = final_skills
            .iter()
            .find(|s| {
                s["name"] == "smoke-external"
                    && s["scope"] == "project"
                    && s["origin"] == "external"
            })
            .expect("external skill intact after deleteSkill");
        assert_eq!(remaining_ext["enabled"], true);
        assert_eq!(remaining_ext["importState"], "available");
    }
}
