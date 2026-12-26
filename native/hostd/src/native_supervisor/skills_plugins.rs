//! Native skills & Agent Plugins service (`SkillsPluginsService`) for `poracode-hostd`.
//!
//! Replaces `SkillsService`, `PluginRegistry`, `PluginCatalogService`, and
//! `PluginAccountService`. Reuses `poracode_supervisor::skills_scanner`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use poracode_forge_http::tls_config;
use poracode_supervisor::skills_scanner::{SKILL_FILE_NAME, frontmatter_fields};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::events::EventBus;
use crate::native_supervisor::git_workspace::exec_git_untrusted;
use crate::native_supervisor::mcp::McpService;

pub(super) mod accounts;
mod artwork;
mod catalog_sources;
mod compat;
mod import;
mod listing;
mod manifest;
mod marketplace;
mod native_plugins;
mod plugin_skills;
mod profiles;
mod projection;
mod prompt;
mod roots;
mod toggle;

#[cfg(test)]
use artwork::package_artwork;
use artwork::{
    ARTWORK_CACHE_VERSION, clear_disk_cache_misses, marketplace_entry_artwork,
    package_artwork_cached, vendor_fallback_artwork,
};
use roots::Environment;

pub(crate) const MAX_SKILL_FILE_BYTES: u64 = 1024 * 1024;
const PLUGIN_CATALOG_STORE_VERSION: u32 = 3;
const RECEIPT_FILE: &str = ".poracode-install.json";
const MAX_ARTWORK_MEMORY_CACHE_ENTRIES: usize = 512;
const MAX_MARKETPLACE_META_CACHE_CATALOGS: usize = 16;
const MAX_CATALOG_OP_LOCKS: usize = 64;

const MARKETPLACE_MANIFEST_PATHS: [&str; 5] = [
    "marketplace.json",
    ".agents/plugins/marketplace.json",
    ".claude-plugin/marketplace.json",
    ".cursor-plugin/marketplace.json",
    ".zcode-plugin/marketplace.json",
];

type StoreCacheEntry = (Option<[u8; 32]>, Arc<PluginCatalogStore>);

#[derive(Default)]
struct BoundedArtworkCache {
    entries: HashMap<String, Option<String>>,
}

impl BoundedArtworkCache {
    fn get(&self, key: &str) -> Option<Option<String>> {
        self.entries.get(key).cloned()
    }

    fn insert(&mut self, key: String, value: Option<String>) {
        if self.entries.len() >= MAX_ARTWORK_MEMORY_CACHE_ENTRIES
            && !self.entries.contains_key(&key)
        {
            // Keep memory bounded; artwork is cheap to re-read from disk cache.
            self.entries.clear();
        }
        self.entries.insert(key, value);
    }

    fn clear(&mut self) {
        self.entries.clear();
    }
}

type MarketplaceEntryIndex = HashMap<String, Value>;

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

/// Same list as `RECOMMENDED_PLUGIN_CATALOGS`. Nothing is fetched until the user
/// refreshes one.
const RECOMMENDED_CATALOGS: [(&str, &str); 4] = [
    (
        "Claude",
        "https://github.com/anthropics/claude-plugins-official.git",
    ),
    ("Codex", "https://github.com/openai/plugins.git"),
    ("Cursor", "https://github.com/cursor/plugins.git"),
    ("ZCode", "https://github.com/zai-org/zcode-plugins.git"),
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

pub(super) struct TrustedPluginMcp {
    pub(super) plugin_name: String,
    pub(super) root: PathBuf,
    pub(super) name: String,
    pub(super) entry: Value,
}

type DisabledSkillNames = dyn Fn(&str, Option<&str>) -> Vec<String> + Send + Sync;

pub struct SkillsPluginsService {
    base_dir: PathBuf,
    hosts: roots::SkillHosts,
    configured_plugins_dir: Option<PathBuf>,
    configured_skills_dir: Option<PathBuf>,
    /// The `installedPlugins` setting; null when it cannot be read.
    installed_plugins: Arc<dyn Fn() -> Value + Send + Sync>,
    native_plugins: native_plugins::NativePlugins,
    /// The `agentInstances` setting; null when it cannot be read.
    agent_instances: Arc<dyn Fn() -> Value + Send + Sync>,
    disabled_skill_names: Arc<DisabledSkillNames>,
    agent_versions: Arc<projection::AgentVersion>,
    events: Arc<EventBus>,
    http: Arc<dyn marketplace::Fetch>,
    marketplace: marketplace::Marketplace,
    projection_lock: Mutex<()>,
    /// Per-catalog serialization lock for operations touching a catalog's
    /// snapshot/checkout directories. Always acquired before `catalog_lock`.
    catalog_op_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    catalog_lock: Mutex<()>,
    accounts_lock: Mutex<()>,
    store_cache_epoch: AtomicU64,
    catalog_store_cache: Mutex<Option<StoreCacheEntry>>,
    artwork_cache_epoch: AtomicU64,
    artwork_cache: Mutex<BoundedArtworkCache>,
    marketplace_meta_cache: Mutex<HashMap<(String, String), Arc<MarketplaceEntryIndex>>>,
    mcp: Option<Arc<McpService>>,
}

impl SkillsPluginsService {
    pub fn new(base_dir: PathBuf, events: Arc<EventBus>) -> Self {
        let http_agent: ureq::Agent = match tls_config() {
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
        let service = Self {
            hosts: roots::SkillHosts::new(base_dir.clone()),
            base_dir,
            configured_plugins_dir: env::var_os("PORACODE_BUNDLED_PLUGINS_DIR").map(PathBuf::from),
            configured_skills_dir: env::var_os("PORACODE_BUNDLED_SKILLS_DIR").map(PathBuf::from),
            installed_plugins: Arc::new(|| Value::Null),
            agent_instances: Arc::new(|| Value::Null),
            native_plugins: Default::default(),
            disabled_skill_names: Arc::new(|_, _| Vec::new()),
            agent_versions: Arc::new(|_| None),
            events,
            http: Arc::new(http_agent),
            marketplace: marketplace::Marketplace::default(),
            projection_lock: Mutex::new(()),
            catalog_op_locks: Mutex::new(HashMap::new()),
            catalog_lock: Mutex::new(()),
            accounts_lock: Mutex::new(()),
            store_cache_epoch: AtomicU64::new(0),
            catalog_store_cache: Mutex::new(None),
            artwork_cache_epoch: AtomicU64::new(0),
            artwork_cache: Mutex::new(BoundedArtworkCache::default()),
            marketplace_meta_cache: Mutex::new(HashMap::new()),
            mcp: None,
        };
        let _ = service.recover_plugin_replacement();
        service
    }

    /// The MCP OAuth service that holds plugin account tokens.
    #[must_use]
    pub(super) fn with_mcp(mut self, mcp: Arc<McpService>) -> Self {
        self.mcp = Some(mcp);
        self
    }

    /// Where to read which plugins are installed and switched on.
    #[must_use]
    pub(super) fn with_installed_plugins(
        mut self,
        read: impl Fn() -> Value + Send + Sync + 'static,
    ) -> Self {
        self.installed_plugins = Arc::new(read);
        self
    }

    #[must_use]
    pub(super) fn with_agent_instances(
        mut self,
        read: impl Fn() -> Value + Send + Sync + 'static,
    ) -> Self {
        self.agent_instances = Arc::new(read);
        self
    }

    fn skill_profiles(&self) -> Vec<profiles::SkillProfile> {
        profiles::skill_profiles(&self.base_dir, &(self.agent_instances)())
    }

    /// Where to read the skill names an agent reports as switched off in its
    /// own settings, on this host or in a WSL distribution.
    #[must_use]
    pub(super) fn with_disabled_skill_names(
        mut self,
        read: impl Fn(&str, Option<&str>) -> Vec<String> + Send + Sync + 'static,
    ) -> Self {
        self.disabled_skill_names = Arc::new(read);
        self
    }

    /// Where to read the version of an agent installed on this host.
    #[must_use]
    pub(super) fn with_agent_versions(
        mut self,
        read: impl Fn(&str) -> Option<String> + Send + Sync + 'static,
    ) -> Self {
        self.agent_versions = Arc::new(read);
        self
    }

    pub fn handles_method(&self, method: &str) -> bool {
        HANDLED_METHODS.contains(&method)
    }

    pub fn clean_shutdown(&self) {
        self.marketplace.clear();
    }

    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value, String> {
        match method {
            "scanSkills" => self.scan_skills_rpc(params),
            "setSkillEnabled" => self.synced(params, self.set_skill_enabled(params)),
            "deleteSkill" => self.synced(params, self.delete_skill(params)),
            "importSkills" => self.import_skills(params),
            "listSkillMarketplace" => self.marketplace.list(self.http.as_ref(), params),
            "installMarketplaceSkill" => {
                self.synced(params, self.install_marketplace_skill(params))
            }
            "listPlugins" => self.list_plugins(params),
            "refreshPlugins" => {
                self.invalidate_artwork_caches();
                self.list_plugins(params)
            }
            "pluginCatalog" => self.plugin_catalog(params),
            "pluginAccounts" => self.plugin_accounts(params),
            _ => Err(format!("Unsupported skills/plugins method: {method}")),
        }
    }

    // --- Skills ---

    /// Replaces the user's home for skill folders. Tests use it so they never
    /// touch the developer's own.
    #[doc(hidden)]
    pub fn set_user_home(&self, home: PathBuf) {
        self.hosts.set_home(home);
    }

    /// Refreshes provider copies after a change to the skills `params` selects.
    fn synced(&self, params: &Value, changed: Result<Value, String>) -> Result<Value, String> {
        if changed.is_ok() {
            self.sync_copies(&self.environment(params)?, None, &BTreeMap::new());
        }
        changed
    }

    /// Readies the shared skills of a thread's machine for its provider, before
    /// it launches with `launch_env`.
    pub(super) fn prepare_launch(
        &self,
        project_location: Option<&Value>,
        agent_kind: &str,
        launch_env: &BTreeMap<String, String>,
    ) {
        match self.hosts.environment(project_location, None) {
            Ok(environment) => self.sync_copies(&environment, Some(agent_kind), launch_env),
            Err(error) => eprintln!("[skills] {error}"),
        }
    }

    fn sync_copies(
        &self,
        environment: &Environment,
        agent_kind: Option<&str>,
        launch_env: &BTreeMap<String, String>,
    ) {
        let _guard = self
            .projection_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let disabled_state = self.read_disabled_skill_paths();
        projection::sync(
            environment,
            agent_kind,
            self.agent_versions.as_ref(),
            &|name| {
                launch_env
                    .get(name)
                    .cloned()
                    .or_else(|| environment.variable(name, self.hosts.variable.as_ref()))
            },
            &|folder| {
                disabled_state.contains(&*folder.to_string_lossy())
                    || folder
                        .canonicalize()
                        .is_ok_and(|path| disabled_state.contains(&*path.to_string_lossy()))
            },
        );
    }

    fn environment(&self, params: &Value) -> Result<Environment, String> {
        self.hosts
            .environment(params.get("projectLocation"), params["wslDistro"].as_str())
    }

    fn delete_skill(&self, params: &Value) -> Result<Value, String> {
        let abs_path = params["absolutePath"]
            .as_str()
            .ok_or_else(|| "absolutePath is required".to_owned())?;
        let path = existing_skill_path(abs_path)?;
        let (entry, _) = self.changeable_skill(&self.environment(params)?, &path)?;
        let canonical_str = entry.path().to_string_lossy().into_owned();
        entry.delete()?;
        let mut disabled = self.read_disabled_skill_paths();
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

    fn install_marketplace_skill(&self, params: &Value) -> Result<Value, String> {
        let marketplace = params["marketplace"].as_str().unwrap_or("skills-sh");
        let skill_id = params["marketplaceSkillId"]
            .as_str()
            .ok_or_else(|| "marketplaceSkillId is required".to_owned())?;
        let entry = self
            .marketplace
            .listed(marketplace, skill_id)
            .ok_or_else(|| {
                "Marketplace skill not found in cache; refresh marketplace first".to_owned()
            })?;
        let skill_name = marketplace::install_name(&entry)?;
        let scope = params["destinationScope"].as_str().unwrap_or("global");
        let availability = params["availability"].as_str().unwrap_or("shared");
        let replace = params["replace"].as_bool().unwrap_or(false);

        let dest_root = self
            .environment(params)?
            .managed_root(scope, availability)?
            .path;

        let destination =
            super::skill_entries::install(&dest_root, skill_name.as_ref(), replace, |staged| {
                marketplace::download(self.http.as_ref(), &entry, staged)
            })?;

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

    // --- Plugins ---

    fn user_plugins_dir(&self) -> PathBuf {
        let dir = self.base_dir.join("plugins");
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn resolve_bundled_plugins_dir(&self) -> Option<PathBuf> {
        let exe = env::current_exe().ok();
        trusted_bundled_dir(
            exe.as_deref(),
            self.configured_plugins_dir.as_deref(),
            "plugins",
        )
    }

    /// The skills shipped with the app.
    fn bundled_skills_dir(&self) -> Option<PathBuf> {
        let exe = env::current_exe().ok();
        trusted_bundled_dir(
            exe.as_deref(),
            self.configured_skills_dir.as_deref(),
            "skills",
        )
    }

    pub(super) fn mcp_contributions(
        &self,
        project: Option<&Path>,
        settings: &Value,
        overrides: &Value,
        host_platform: &str,
        project_kind: &str,
    ) -> Vec<TrustedPluginMcp> {
        let user_root = self.base_dir.join("plugins");
        let bundled_root = self.resolve_bundled_plugins_dir();
        let mut roots = Vec::new();
        if let Some(root) = bundled_root {
            roots.push((root, "bundled"));
        }
        roots.push((user_root, "user"));
        if !matches!(
            fs::symlink_metadata(self.base_dir.join("plugin-install-transaction.json")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        ) {
            roots.retain(|(_, source)| *source != "user");
        }
        collect_trusted_plugin_mcp(
            &roots,
            project,
            settings,
            overrides,
            host_platform,
            project_kind,
        )
    }

    fn plugin_roots(&self, project_path: Option<&Path>) -> Vec<(PathBuf, &'static str)> {
        let mut roots = Vec::with_capacity(3);
        if let Some(bundled) = self.resolve_bundled_plugins_dir() {
            roots.push((bundled, "bundled"));
        }
        let user_dir = self.user_plugins_dir();
        if matches!(
            fs::symlink_metadata(self.plugin_replacement_path()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        ) {
            roots.push((user_dir, "user"));
        }
        if let Some(proj) = project_path {
            roots.push((proj.join(".poracode").join("plugins"), "project"));
        }
        roots
    }

    fn collect_loaded_plugins(&self, project_path: Option<&Path>) -> Vec<Value> {
        let mut plugins = Vec::new();
        let mut seen_roots: Vec<PathBuf> = Vec::new();
        let mut seen_names: BTreeSet<String> = BTreeSet::new();

        for (dir, source) in self.plugin_roots(project_path) {
            let key = dir.canonicalize().unwrap_or_else(|_| dir.clone());
            if seen_roots.iter().any(|existing| existing == &key) {
                continue;
            }
            seen_roots.push(key);
            let mut found = Vec::new();
            scan_plugins_root(&dir, source, &mut found);
            for plugin in found {
                if let Some(name) = plugin["name"].as_str()
                    && seen_names.insert(name.to_owned())
                {
                    plugins.push(plugin);
                }
            }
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

    // --- Plugin Catalog ---

    fn catalog_op_lock(&self, catalog_id: &str) -> Arc<Mutex<()>> {
        let mut guard = self
            .catalog_op_locks
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.len() >= MAX_CATALOG_OP_LOCKS && !guard.contains_key(catalog_id) {
            guard.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        Arc::clone(
            guard
                .entry(catalog_id.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    fn plugin_catalog(&self, params: &Value) -> Result<Value, String> {
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;

        // Fast lock-free path for read-only artwork queries so concurrent icon
        // requests never queue behind catalog refreshes or re-parse the store.
        if action == "artwork" {
            let target = params
                .get("target")
                .ok_or_else(|| "target is required".to_owned())?;
            let data_url = self.resolve_artwork_cached(target);
            let mut artwork = Map::new();
            artwork.insert("version".into(), json!(1));
            if let Some(du) = data_url {
                artwork.insert("dataUrl".into(), json!(du));
            }
            return Ok(json!({
                "catalogs": [],
                "installations": [],
                "artwork": Value::Object(artwork),
            }));
        }

        // Run network/disk catalog fetches outside `catalog_lock` so `list` and
        // other catalogs stay responsive while a repository clones or fetches.
        if action == "add" {
            let source = params
                .get("source")
                .ok_or_else(|| "source is required".to_owned())?
                .clone();
            let id = Uuid::new_v4().to_string();
            let snapshot_dir = {
                let _lock = self.catalog_lock.lock().unwrap_or_else(|p| p.into_inner());
                self.recover_plugin_replacement()?;
                let _ = self.read_catalog_store()?;
                self.managed_catalog_root(&id, "")?
            };
            let (name, revision, entries) = load_catalog_source(&source, &snapshot_dir)?;
            let commit = (|| -> Result<Value, String> {
                let _lock = self.catalog_lock.lock().unwrap_or_else(|p| p.into_inner());
                let mut store = (*self.read_catalog_store()?).clone();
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
                self.invalidate_artwork_caches();
                Ok(self.catalog_result(&store.catalogs))
            })();
            if commit.is_err() {
                let _ = fs::remove_dir_all(&snapshot_dir);
            }
            return commit;
        }

        if action == "refresh" {
            let catalog_id = params["catalogId"]
                .as_str()
                .ok_or_else(|| "catalogId is required".to_owned())?;
            let op_lock = self.catalog_op_lock(catalog_id);
            let _op_guard = op_lock.lock().unwrap_or_else(|p| p.into_inner());
            let (source, snapshot_dir) = {
                let _lock = self.catalog_lock.lock().unwrap_or_else(|p| p.into_inner());
                self.recover_plugin_replacement()?;
                let store = self.read_catalog_store()?;
                let cat = store
                    .catalogs
                    .iter()
                    .find(|c| c.id == catalog_id)
                    .ok_or_else(|| "Catalog not found".to_owned())?;
                let snapshot_dir = self.managed_catalog_root(&cat.id, &cat.root)?;
                (cat.source.clone(), snapshot_dir)
            };
            let (name, revision, entries) = load_catalog_source(&source, &snapshot_dir)?;
            let _lock = self.catalog_lock.lock().unwrap_or_else(|p| p.into_inner());
            let mut store = (*self.read_catalog_store()?).clone();
            let cat = store
                .catalogs
                .iter_mut()
                .find(|c| c.id == catalog_id)
                .ok_or_else(|| "Catalog not found".to_owned())?;
            cat.name = name;
            cat.revision = revision;
            cat.entries = entries;
            cat.refreshed_at = now_secs();
            let checkouts = self.catalog_checkouts(&cat.id)?;
            self.write_catalog_store(&store)?;
            self.invalidate_artwork_caches();
            clear_disk_cache_misses(&self.artwork_disk_cache_dir());
            // Entries are fetched again at the new reading.
            let _ = fs::remove_dir_all(checkouts);
            return Ok(self.catalog_result(&store.catalogs));
        }

        // Actions that touch a catalog's snapshot or checkouts serialize with
        // concurrent `refresh` on that catalog before taking `catalog_lock`.
        let op_lock = if matches!(action, "remove-source" | "inspect" | "install" | "update") {
            params["catalogId"]
                .as_str()
                .map(|catalog_id| self.catalog_op_lock(catalog_id))
        } else {
            None
        };
        let _op_guard = op_lock
            .as_ref()
            .map(|lock| lock.lock().unwrap_or_else(|p| p.into_inner()));

        let _lock = self.catalog_lock.lock().unwrap_or_else(|p| p.into_inner());
        self.recover_plugin_replacement()?;
        let mut store = (*self.read_catalog_store()?).clone();

        match action {
            "list" => Ok(self.catalog_result(&store.catalogs)),
            "remove-source" => {
                let catalog_id = params["catalogId"]
                    .as_str()
                    .ok_or_else(|| "catalogId is required".to_owned())?;
                if let Some(pos) = store.catalogs.iter().position(|c| c.id == catalog_id) {
                    let removed = store.catalogs.remove(pos);
                    let root = self.managed_catalog_root(&removed.id, &removed.root)?;
                    let checkouts = self.catalog_checkouts(&removed.id)?;
                    self.write_catalog_store(&store)?;
                    self.invalidate_artwork_caches();
                    let _ = fs::remove_dir_all(checkouts);
                    if root.exists() {
                        fs::remove_dir_all(&root).map_err(|e| {
                            format!("Catalog removed; failed removing its snapshot: {e}")
                        })?;
                    }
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
                let (pkg_dir, revision) = self.catalog_package(cat, entry, &exec_git_untrusted)?;
                let loaded = load_plugin_from_directory(&pkg_dir, "user", true)
                    .filter(|loaded| loaded["name"] == entry_name)
                    .ok_or_else(|| {
                        "Package manifest does not match its catalog entry.".to_owned()
                    })?;
                let digest = compute_package_digest(&pkg_dir)?;
                let mut res = self.catalog_result(&store.catalogs);
                if let Some(obj) = res.as_object_mut() {
                    obj.insert(
                        "inspection".into(),
                        json!({
                            "plugin": loaded,
                            "digest": digest,
                            "revision": revision,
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
                let (pkg_dir, revision) = self.catalog_package(cat, entry, &exec_git_untrusted)?;
                let digest = compute_package_digest(&pkg_dir)?;
                if digest != review_digest {
                    return Err(
                        "Package digest changed since review; re-inspect before installing"
                            .to_owned(),
                    );
                }
                let loaded = load_plugin_from_directory(&pkg_dir, "user", true)
                    .ok_or_else(|| "Catalog package failed validation".to_owned())?;
                let plugin_name = loaded["name"]
                    .as_str()
                    .filter(|name| *name == entry_name && is_valid_plugin_name(name))
                    .ok_or_else(|| {
                        "Package manifest does not match its catalog entry.".to_owned()
                    })?;
                if loaded["skills"].as_array().is_none_or(Vec::is_empty)
                    && loaded["mcpServers"].as_array().is_none_or(Vec::is_empty)
                {
                    return Err("This package has no compatible skills or MCP servers.".to_owned());
                }
                let receipt = json!({
                    "formatVersion": 1,
                    "pluginName": plugin_name,
                    "catalogId": cat.id,
                    "catalogName": cat.name,
                    "catalogSource": cat.source,
                    "packageSource": entry["source"],
                    "entryName": entry_name,
                    "revision": revision,
                    "digest": digest,
                    "installedAt": now_secs().saturating_mul(1000),
                });
                self.replace_catalog_plugin(
                    plugin_name,
                    &pkg_dir,
                    &digest,
                    &receipt,
                    action == "update",
                )?;
                self.invalidate_artwork_caches();
                Ok(self.catalog_result(&store.catalogs))
            }
            "remove-package" => {
                let plugin_name = params["pluginName"]
                    .as_str()
                    .ok_or_else(|| "pluginName is required".to_owned())?;
                let target = self.owned_catalog_plugin(plugin_name)?;
                // First, so unreadable accounts leave the package in place.
                self.remove_plugin_accounts(plugin_name)?;
                fs::remove_dir_all(&target)
                    .map_err(|e| format!("Failed removing plugin package: {e}"))?;
                self.invalidate_artwork_caches();
                Ok(self.catalog_result(&store.catalogs))
            }
            other => Err(format!("Unsupported pluginCatalog action: {other}")),
        }
    }

    /// Where the entries of one catalog that live elsewhere are checked out.
    fn catalog_checkouts(&self, catalog_id: &str) -> Result<PathBuf, String> {
        // Validates the identity before it becomes a path.
        self.managed_catalog_root(catalog_id, "")?;
        Ok(self
            .base_dir
            .join("plugin-catalogs")
            .join("packages")
            .join(catalog_id))
    }

    /// The folder of one entry's package, and the commit it came from.
    fn catalog_package(
        &self,
        catalog: &StoredCatalogSnapshot,
        entry: &Value,
        git: catalog_sources::Git<'_>,
    ) -> Result<(PathBuf, String), String> {
        if entry["unavailable"]
            .as_array()
            .is_some_and(|reasons| !reasons.is_empty())
        {
            return Err(
                "This catalog entry requires unsupported installation capabilities.".to_owned(),
            );
        }
        if entry["source"]["type"] != "git" {
            let folder = resolve_catalog_package_dir(catalog, entry)?;
            return Ok((folder, catalog.revision.clone()));
        }
        let (checkout, revision) = catalog_sources::checkout(
            &self.catalog_checkouts(&catalog.id)?,
            &entry["source"],
            catalog.refreshed_at,
            git,
        )?;
        let path = entry["source"]["path"].as_str().unwrap_or(".");
        Ok((contained_package_dir(&checkout, path)?, revision))
    }

    fn plugin_replacement_path(&self) -> PathBuf {
        self.base_dir.join("plugin-install-transaction.json")
    }

    fn owned_catalog_plugin(&self, name: &str) -> Result<PathBuf, String> {
        if !is_valid_plugin_name(name) {
            return Err("Invalid plugin name.".to_owned());
        }
        let root = self.user_plugins_dir();
        validate_plugin_directory(&root)?;
        let target = root.join(name);
        validate_plugin_directory(&target)?;
        let receipt = read_plugin_receipt(&target)?;
        if receipt["pluginName"] != name
            || load_plugin_from_directory(&target, "user", true)
                .is_none_or(|plugin| plugin["name"].as_str() != Some(name))
        {
            return Err("Plugin is not owned by this catalog installer.".to_owned());
        }
        if receipt["digest"].as_str() != Some(installed_package_digest(&target)?.as_str()) {
            return Err("Plugin files differ from their catalog receipt. Preserve local changes and re-install from a reviewed package.".to_owned());
        }
        Ok(target)
    }

    fn replace_catalog_plugin(
        &self,
        name: &str,
        source: &Path,
        digest: &str,
        receipt: &Value,
        update: bool,
    ) -> Result<(), String> {
        if !is_valid_plugin_name(name) || !valid_plugin_digest(digest) {
            return Err("Invalid catalog package identity.".to_owned());
        }
        let root = self.user_plugins_dir();
        validate_plugin_directory(&root)?;
        let target = root.join(name);
        let previous = if update {
            let owned = self.owned_catalog_plugin(name)?;
            Some(installed_package_digest(&owned)?)
        } else {
            if fs::symlink_metadata(&target).is_ok()
                || self
                    .collect_loaded_plugins(None)
                    .iter()
                    .any(|plugin| plugin["name"] == name)
            {
                return Err("A plugin with this name is already present.".to_owned());
            }
            None
        };
        let id = Uuid::new_v4();
        let staging_name = format!(".install-{id}");
        let backup_name = format!(".previous-{id}");
        let staging = root.join(&staging_name);
        let backup = root.join(&backup_name);
        fs::create_dir(&staging)
            .map_err(|e| format!("Failed creating plugin staging directory: {e}"))?;
        let result = (|| {
            copy_plugin_package(source, &staging)?;
            if installed_package_digest(&staging)? != digest {
                return Err("Package contents changed during installation.".to_owned());
            }
            fs::write(
                staging.join(RECEIPT_FILE),
                serde_json::to_vec_pretty(receipt).map_err(|e| e.to_string())?,
            )
            .map_err(|e| format!("Failed writing plugin receipt: {e}"))?;
            if update {
                let owned = self.owned_catalog_plugin(name)?;
                if Some(installed_package_digest(&owned)?) != previous {
                    return Err("Installed plugin changed during update.".to_owned());
                }
            } else if fs::symlink_metadata(&target).is_ok() {
                return Err("A plugin with this name is already present.".to_owned());
            }
            let journal = json!({
                "version": 1, "pluginName": name, "staging": staging_name, "backup": backup_name,
                "digest": digest, "previousDigest": previous,
            });
            write_plugin_journal(&self.plugin_replacement_path(), &journal)?;
            if update {
                fs::rename(&target, &backup)
                    .map_err(|e| format!("Failed retaining previous plugin: {e}"))?;
            }
            fs::rename(&staging, &target)
                .map_err(|e| format!("Failed installing staged plugin: {e}"))?;
            self.recover_plugin_replacement()
        })();
        if result.is_err() {
            if self.plugin_replacement_path().exists() {
                let _ = self.recover_plugin_replacement();
            } else {
                let _ = fs::remove_dir_all(&staging);
            }
        }
        result
    }

    fn recover_plugin_replacement(&self) -> Result<(), String> {
        let path = self.plugin_replacement_path();
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(format!("Cannot inspect plugin recovery journal: {error}")),
        };
        if plugin_link_or_reparse(&metadata) || !metadata.is_file() || metadata.len() > 16_384 {
            return Err("Invalid plugin recovery journal.".to_owned());
        }
        let journal: Value = serde_json::from_slice(&fs::read(&path).map_err(|e| e.to_string())?)
            .map_err(|_| "Invalid plugin recovery journal.".to_owned())?;
        let name = journal["pluginName"]
            .as_str()
            .filter(|name| is_valid_plugin_name(name))
            .ok_or_else(|| "Invalid plugin recovery identity.".to_owned())?;
        let staging_name = journal["staging"]
            .as_str()
            .ok_or_else(|| "Invalid plugin staging identity.".to_owned())?;
        let backup_name = journal["backup"]
            .as_str()
            .ok_or_else(|| "Invalid plugin backup identity.".to_owned())?;
        let stage_id = staging_name
            .strip_prefix(".install-")
            .and_then(|id| Uuid::parse_str(id).ok())
            .filter(|id| {
                staging_name == format!(".install-{id}") && backup_name == format!(".previous-{id}")
            })
            .ok_or_else(|| "Invalid plugin recovery paths.".to_owned())?;
        let _ = stage_id;
        let digest = journal["digest"]
            .as_str()
            .filter(|digest| valid_plugin_digest(digest))
            .ok_or_else(|| "Invalid plugin recovery digest.".to_owned())?;
        let previous = journal["previousDigest"].as_str();
        if journal["version"] != 1 || previous.is_some_and(|digest| !valid_plugin_digest(digest)) {
            return Err("Invalid plugin recovery journal.".to_owned());
        }
        let root = self.user_plugins_dir();
        validate_plugin_directory(&root)?;
        let target = root.join(name);
        let staging = root.join(staging_name);
        let backup = root.join(backup_name);
        let present = |path: &Path| -> Result<bool, String> {
            match fs::symlink_metadata(path) {
                Ok(_) => {
                    validate_plugin_directory(path)?;
                    Ok(true)
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(format!("Cannot inspect plugin recovery directory: {error}")),
            }
        };
        let has_target = present(&target)?;
        let has_staging = present(&staging)?;
        let has_backup = present(&backup)?;
        let verify = |dir: &Path, expected: Option<&str>| -> Result<(), String> {
            let receipt = read_plugin_receipt(dir)?;
            if expected.is_none()
                || receipt["pluginName"] != name
                || receipt["digest"].as_str() != expected
                || Some(installed_package_digest(dir)?.as_str()) != expected
            {
                return Err("Preserving modified plugin recovery files.".to_owned());
            }
            Ok(())
        };
        if has_staging {
            verify(&staging, Some(digest))?;
        }
        if has_backup {
            verify(&backup, previous)?;
        }
        if has_target {
            let target_digest = installed_package_digest(&target)?;
            let expected = if !has_backup && Some(target_digest.as_str()) == previous {
                previous
            } else {
                Some(digest)
            };
            verify(&target, expected)?;
        }
        if !has_target && has_backup {
            fs::rename(&backup, &target)
                .map_err(|e| format!("Failed restoring plugin backup: {e}"))?;
        } else if has_backup {
            fs::remove_dir_all(&backup)
                .map_err(|e| format!("Failed removing plugin backup: {e}"))?;
        }
        if has_staging {
            fs::remove_dir_all(&staging)
                .map_err(|e| format!("Failed removing plugin staging: {e}"))?;
        }
        fs::remove_file(path).map_err(|e| format!("Failed removing plugin journal: {e}"))
    }

    fn managed_catalog_root(&self, id: &str, stored_root: &str) -> Result<PathBuf, String> {
        let valid_id = Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id);
        if !valid_id {
            return Err("Invalid managed catalog identity.".to_owned());
        }
        let base = self.base_dir.join("plugin-catalogs");
        let root = base.join(id);
        if !stored_root.is_empty() && Path::new(stored_root) != root {
            return Err("Catalog snapshot is outside its managed location.".to_owned());
        }
        let canonical_base = match fs::symlink_metadata(&base) {
            Ok(metadata) if metadata.file_type().is_dir() => {
                let parent = self
                    .base_dir
                    .canonicalize()
                    .map_err(|_| "Cannot resolve managed catalog parent.".to_owned())?;
                let resolved = base
                    .canonicalize()
                    .map_err(|_| "Cannot resolve managed catalog directory.".to_owned())?;
                if resolved != parent.join("plugin-catalogs") {
                    return Err("Catalog directory escapes its managed location.".to_owned());
                }
                Some(resolved)
            }
            Ok(_) => return Err("Catalog directory is not a managed directory.".to_owned()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("Cannot inspect managed catalog directory.".to_owned()),
        };
        match fs::symlink_metadata(&root) {
            Ok(metadata) => {
                if !metadata.file_type().is_dir() {
                    return Err("Catalog snapshot is not a managed directory.".to_owned());
                }
                let canonical_root = root
                    .canonicalize()
                    .map_err(|_| "Cannot resolve catalog snapshot.".to_owned())?;
                if canonical_base.as_ref().map(|base| base.join(id)) != Some(canonical_root) {
                    return Err("Catalog snapshot escapes its managed directory.".to_owned());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("Cannot inspect catalog snapshot.".to_owned()),
        }
        Ok(root)
    }

    fn add_recommended_catalogs(&self, catalogs: &mut Vec<StoredCatalogSnapshot>) {
        for (name, url) in RECOMMENDED_CATALOGS {
            if catalogs
                .iter()
                .any(|known| known.source["type"] == "git" && known.source["url"] == url)
            {
                continue;
            }
            let digest: String = Sha256::digest(url)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            let id = format!(
                "{}-{}-4{}-8{}-{}",
                &digest[..8],
                &digest[8..12],
                &digest[13..16],
                &digest[17..20],
                &digest[20..32]
            );
            let root = self.base_dir.join("plugin-catalogs").join(&id);
            catalogs.push(StoredCatalogSnapshot {
                id,
                name: name.to_owned(),
                source: json!({ "type": "git", "url": url }),
                root: root.to_string_lossy().into_owned(),
                revision: String::new(),
                refreshed_at: 0,
                entries: Vec::new(),
            });
        }
    }

    fn read_catalog_store(&self) -> Result<Arc<PluginCatalogStore>, String> {
        let path = self.base_dir.join("plugin-catalogs.json");
        let epoch = self.store_cache_epoch.load(Ordering::Acquire);
        let raw_bytes = match fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("Cannot read the plugin catalog store.".to_owned()),
        };
        let digest: Option<[u8; 32]> = raw_bytes
            .as_deref()
            .map(|bytes| Sha256::digest(bytes).into());
        {
            let guard = self
                .catalog_store_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some((cached_digest, cached_store)) = guard.as_ref()
                && *cached_digest == digest
            {
                return Ok(Arc::clone(cached_store));
            }
        }
        let raw: Value = match raw_bytes {
            Some(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| format!("Plugin catalog store is invalid: {e}"))?,
            None => json!({ "version": 1 }),
        };
        let ver = raw["version"].as_u64().unwrap_or(0);
        if ver != 1 && ver != 2 && ver != u64::from(PLUGIN_CATALOG_STORE_VERSION) {
            return Err(format!(
                "Plugin catalog store version {ver} is not supported"
            ));
        }
        let mut catalogs: Vec<StoredCatalogSnapshot> = raw["catalogs"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| serde_json::from_value::<StoredCatalogSnapshot>(v.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();
        // A later version keeps the catalogs the user removed out of the list.
        if ver == 1 {
            self.add_recommended_catalogs(&mut catalogs);
        }
        for catalog in &mut catalogs {
            for entry in &mut catalog.entries {
                catalog_sources::normalize_stored(entry);
            }
            if let Some(root) = catalog_snapshot_root(catalog) {
                enrich_local_catalog_entries(&root, &mut catalog.entries);
            }
        }
        let store = Arc::new(PluginCatalogStore {
            version: PLUGIN_CATALOG_STORE_VERSION,
            catalogs,
        });
        let mut guard = self
            .catalog_store_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if self.store_cache_epoch.load(Ordering::Acquire) == epoch {
            *guard = Some((digest, Arc::clone(&store)));
        }
        Ok(store)
    }

    fn write_catalog_store(&self, store: &PluginCatalogStore) -> Result<(), String> {
        let path = self.base_dir.join("plugin-catalogs.json");
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let encoded = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
        self.store_cache_epoch.fetch_add(1, Ordering::AcqRel);
        crate::private_file::replace(&path, &encoded)
            .map_err(|e| format!("Failed writing plugin-catalogs.json: {e}"))?;
        let digest: [u8; 32] = Sha256::digest(encoded.as_bytes()).into();
        *self
            .catalog_store_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some((Some(digest), Arc::new(store.clone())));
        Ok(())
    }

    fn invalidate_artwork_caches(&self) {
        self.artwork_cache_epoch.fetch_add(1, Ordering::AcqRel);
        self.artwork_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.marketplace_meta_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }

    fn artwork_disk_cache_dir(&self) -> PathBuf {
        self.base_dir
            .join("plugin-catalogs")
            .join("artwork-cache")
            .join(ARTWORK_CACHE_VERSION)
    }

    fn catalog_result(&self, catalogs: &[StoredCatalogSnapshot]) -> Value {
        let user_dir = self.user_plugins_dir();
        let mut installations = Vec::new();
        if let Ok(entries) = fs::read_dir(&user_dir) {
            for entry in entries.filter_map(Result::ok) {
                let receipt_path = entry.path().join(RECEIPT_FILE);
                if let Ok(text) = fs::read_to_string(&receipt_path)
                    && let Ok(mut val) = serde_json::from_str::<Value>(&text)
                {
                    // A receipt may hold the source as the marketplace wrote it.
                    if !val["packageSource"]["type"].is_string() {
                        val["packageSource"] = catalog_sources::source(&val["packageSource"], "").0;
                    }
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

    fn resolve_artwork_cached(&self, target: &Value) -> Option<String> {
        let cache_key = target.to_string();
        let epoch = self.artwork_cache_epoch.load(Ordering::Acquire);
        if let Some(cached) = self
            .artwork_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&cache_key)
        {
            return cached;
        }
        let resolved = self.resolve_artwork_uncached(target);
        let mut guard = self.artwork_cache.lock().unwrap_or_else(|p| p.into_inner());
        if self.artwork_cache_epoch.load(Ordering::Acquire) == epoch {
            guard.insert(cache_key, resolved.clone());
        }
        resolved
    }

    fn resolve_artwork_uncached(&self, target: &Value) -> Option<String> {
        let target_type = target["type"].as_str()?;
        let disk_cache = self.artwork_disk_cache_dir();
        if target_type == "plugin" {
            let name = target["pluginName"].as_str()?;
            if !is_valid_plugin_name(name) {
                return None;
            }
            let proj = target["projectFsPath"].as_str().map(Path::new);
            let root = self.find_plugin_root_fast(name, proj)?;
            return package_artwork_cached(&root, Some(&disk_cache), true);
        }
        if target_type == "catalog" {
            let cat_id = target["catalogId"].as_str()?;
            let entry_name = target["entryName"].as_str()?;
            let store = self.read_catalog_store().ok()?;
            let cat = store.catalogs.iter().find(|c| c.id == cat_id)?;
            let entry = cat
                .entries
                .iter()
                .find(|e| e["name"].as_str() == Some(entry_name))?;
            // 1. Local package manifest artwork (e.g. Codex `./assets/logo.png`).
            if let Ok(pkg_dir) = resolve_catalog_package_dir(cat, entry)
                && let Some(data_url) = package_artwork_cached(&pkg_dir, Some(&disk_cache), true)
            {
                return Some(data_url);
            }
            // 2. Entry-level icon in `marketplace.json` (e.g. ZCode CDN icons).
            let raw_entry = self.cached_marketplace_entry(cat, entry_name);
            let cat_root = catalog_snapshot_root(cat);
            if let Some(raw) = raw_entry.as_ref()
                && let Some(data_url) =
                    marketplace_entry_artwork(cat_root.as_deref(), raw, Some(&disk_cache))
            {
                return Some(data_url);
            }
            // 3. Cross-catalog local artwork for the same connector name
            //    (e.g. reuse Codex's local PNG for Claude's `linear`/`slack`/`figma`).
            if let Some(data_url) =
                self.cross_catalog_local_artwork(&store.catalogs, cat_id, entry_name, &disk_cache)
            {
                return Some(data_url);
            }
            // 4. Safe vendor fallback from homepage or vendor GitHub org avatar.
            let homepage = raw_entry
                .as_ref()
                .and_then(|raw| raw["homepage"].as_str())
                .or_else(|| {
                    raw_entry
                        .as_ref()
                        .and_then(|raw| raw["repository"].as_str())
                });
            let git_url = entry["source"]["url"].as_str();
            let catalog_git_url = cat.source["url"].as_str();
            return vendor_fallback_artwork(homepage, git_url, catalog_git_url, Some(&disk_cache));
        }
        None
    }

    /// Locates one plugin's directory without scanning every plugin and skill.
    fn find_plugin_root_fast(&self, name: &str, project_path: Option<&Path>) -> Option<PathBuf> {
        for (root, _) in self.plugin_roots(project_path) {
            let direct = root.join(name);
            if direct.is_dir()
                && let Ok(canonical) = direct.canonicalize()
                && let Some(manifest) = read_package_manifest(&canonical)
                && manifest["name"].as_str() == Some(name)
            {
                return Some(canonical);
            }
        }
        // Fall back to full scan only if folder name differs from manifest name.
        let plugins = self.collect_loaded_plugins(project_path);
        plugins
            .into_iter()
            .find(|p| p["name"].as_str() == Some(name))
            .and_then(|p| p["root"].as_str().map(PathBuf::from))
    }

    fn cached_marketplace_entry(
        &self,
        catalog: &StoredCatalogSnapshot,
        entry_name: &str,
    ) -> Option<Value> {
        let key = (catalog.id.clone(), catalog.revision.clone());
        let epoch = self.artwork_cache_epoch.load(Ordering::Acquire);
        let cached = {
            self.marketplace_meta_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&key)
                .cloned()
        };
        let index = match cached {
            Some(index) => index,
            None => {
                let built = Arc::new(read_raw_marketplace_entries(catalog));
                let mut guard = self
                    .marketplace_meta_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if self.artwork_cache_epoch.load(Ordering::Acquire) == epoch {
                    if guard.len() >= MAX_MARKETPLACE_META_CACHE_CATALOGS {
                        guard.clear();
                    }
                    guard.insert(key, Arc::clone(&built));
                }
                built
            }
        };
        index.get(entry_name).cloned()
    }

    fn cross_catalog_local_artwork(
        &self,
        catalogs: &[StoredCatalogSnapshot],
        skip_catalog_id: &str,
        entry_name: &str,
        disk_cache: &Path,
    ) -> Option<String> {
        let prefix = (entry_name.len() >= 4).then(|| format!("{entry_name}-"));
        let try_entry = |catalog: &StoredCatalogSnapshot, candidate: &Value| {
            let pkg_dir = resolve_catalog_package_dir(catalog, candidate).ok()?;
            package_artwork_cached(&pkg_dir, Some(disk_cache), false)
        };
        for other in catalogs {
            if other.id == skip_catalog_id {
                continue;
            }
            if let Some(data_url) = other
                .entries
                .iter()
                .filter(|candidate| candidate["name"].as_str() == Some(entry_name))
                .find_map(|candidate| try_entry(other, candidate))
            {
                return Some(data_url);
            }
            if let Some(prefix) = prefix.as_deref()
                && let Some(data_url) = other
                    .entries
                    .iter()
                    .filter(|candidate| {
                        candidate["name"]
                            .as_str()
                            .is_some_and(|name| name.starts_with(prefix))
                    })
                    .find_map(|candidate| try_entry(other, candidate))
            {
                return Some(data_url);
            }
        }
        None
    }

    // --- Plugin Accounts ---
}

/// The start of a file, up to one byte past the size limit.
fn read_head(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_SKILL_FILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Reads a SKILL.md or manifest without buffering one over the size limit, for
/// which it is `None`.
pub(crate) fn read_bounded(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    let bytes = read_head(path)?;
    Ok((bytes.len() as u64 <= MAX_SKILL_FILE_BYTES).then_some(bytes))
}

/// The text frontmatter is read from. The head of an oversized SKILL.md still
/// names and describes the skill.
fn read_frontmatter_text(path: &Path) -> Option<String> {
    let mut bytes = read_head(path).ok()?;
    if bytes.len() as u64 > MAX_SKILL_FILE_BYTES
        && let Err(error) = std::str::from_utf8(&bytes)
        && error.error_len().is_none()
    {
        // The limit cut the last character in two.
        bytes.truncate(error.valid_up_to());
    }
    String::from_utf8(bytes).ok()
}

fn frontmatter_value(path: &Path, key: &str) -> Option<String> {
    let text = read_frontmatter_text(path)?;
    frontmatter_fields(&text)
        .into_iter()
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value)
}

/// Whether `text` opens a frontmatter block and closes it.
fn has_frontmatter(text: &str) -> bool {
    let mut lines = text.strip_prefix('\u{feff}').unwrap_or(text).lines();
    lines.next().is_some_and(|line| line.trim() == "---")
        && lines.any(|line| matches!(line.trim(), "---" | "..."))
}

struct SkillFrontmatter {
    /// The folder's name when the file names none.
    name: String,
    description: String,
    /// The invalid reason when the block or its name is absent.
    missing: Option<&'static str>,
}

fn read_skill_frontmatter(path: &Path, fallback_name: &str) -> SkillFrontmatter {
    let read = read_frontmatter_text(path);
    let text = read.as_deref().unwrap_or_default();
    let (mut name, mut description) = (None, String::new());
    for (key, value) in frontmatter_fields(text) {
        match key {
            "name" if !value.is_empty() => name = Some(value),
            "description" => description = value,
            _ => {}
        }
    }
    // A file that cannot be read says nothing about what it lacks.
    let missing = if read.is_none() {
        None
    } else if !has_frontmatter(text) {
        Some("missing-frontmatter")
    } else if name.is_none() {
        Some("missing-name")
    } else {
        None
    };
    SkillFrontmatter {
        name: name.unwrap_or_else(|| fallback_name.to_owned()),
        description,
        missing,
    }
}

fn validate_skill_file(
    path: &Path,
    folder_name: &str,
    metadata: &SkillFrontmatter,
) -> (bool, Option<&'static str>) {
    let SkillFrontmatter {
        name,
        description,
        missing,
    } = metadata;
    let Ok(meta) = fs::metadata(path) else {
        return (false, Some("missing-file"));
    };
    if !meta.is_file() {
        return (false, Some("missing-file"));
    }
    if meta.len() > MAX_SKILL_FILE_BYTES {
        return (false, Some("too-large"));
    }
    if missing.is_some() {
        return (false, *missing);
    }
    if !is_valid_skill_name(name) {
        return (false, Some("invalid-name"));
    }
    if name != folder_name {
        return (false, Some("name-mismatch"));
    }
    if description.is_empty() {
        return (false, Some("missing-description"));
    }
    if description.len() > 1024 {
        return (false, Some("description-too-long"));
    }
    (true, None)
}

/// The home directory that holds shared user skills.
pub(crate) fn user_home(base_dir: &Path) -> PathBuf {
    // When base_dir is `<home>/.poracode`, infer `<home>`; otherwise use $HOME.
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            base_dir
                .parent()
                .map_or_else(|| base_dir.to_path_buf(), Path::to_path_buf)
        })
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

fn read_plugin_json(root: &Path, relative: &str) -> Option<Value> {
    let path = root.join(relative).canonicalize().ok()?;
    if !path.starts_with(root) || !path.is_file() {
        return None;
    }
    serde_json::from_slice(&read_bounded(&path).ok()??).ok()
}

/// Reads the first recognized package manifest contained within `canonical_root`.
pub(super) fn read_package_manifest(canonical_root: &Path) -> Option<Value> {
    compat::MANIFEST_PATHS
        .iter()
        .find_map(|rel| read_plugin_json(canonical_root, rel))
}

fn collect_trusted_plugin_mcp(
    roots: &[(PathBuf, &str)],
    project: Option<&Path>,
    settings: &Value,
    overrides: &Value,
    host_platform: &str,
    project_kind: &str,
) -> Vec<TrustedPluginMcp> {
    let installed = settings["installedPlugins"].as_object();
    let mut discovered = HashMap::new();
    for (root, source) in roots {
        let Ok(metadata) = fs::symlink_metadata(root) else {
            continue;
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                continue;
            }
        }
        let Ok(root) = root.canonicalize() else {
            continue;
        };
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        let mut candidates: Vec<_> = entries
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .collect();
        candidates.sort();
        for candidate in candidates {
            if candidate
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with('.'))
            {
                continue;
            }
            let Ok(metadata) = fs::symlink_metadata(&candidate) else {
                continue;
            };
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                continue;
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 {
                    continue;
                }
            }
            let Ok(candidate) = candidate.canonicalize() else {
                continue;
            };
            if candidate.parent() != Some(root.as_path()) {
                continue;
            }
            let Some((path, raw)) = compat::MANIFEST_PATHS
                .into_iter()
                .find_map(|path| Some((path, read_plugin_json(&candidate, path)?)))
            else {
                continue;
            };
            let Some(name) = raw["name"]
                .as_str()
                .filter(|name| is_valid_plugin_name(name))
                .map(str::to_owned)
            else {
                continue;
            };
            let (manifest, adapted) = if compat::is_native(path) {
                (raw, None)
            } else {
                let adapted = compat::adapt(&candidate, &raw);
                (adapted.manifest, Some(adapted.mcp_servers))
            };
            discovered
                .entry(name)
                .or_insert((candidate, *source, manifest, adapted));
        }
    }
    let mut names: BTreeSet<String> = installed
        .into_iter()
        .flat_map(|map| map.keys().cloned())
        .collect();
    for (name, (_, source, manifest, _)) in &discovered {
        if *source == "bundled"
            && manifest["extensions"]["com.poracode.client"]["alwaysEnabled"] == true
        {
            names.insert(name.clone());
        }
    }
    let mut contributions = Vec::new();
    for name in names {
        let Some((plugin_root, source, manifest, adapted)) = discovered.get(&name) else {
            continue;
        };
        let state = installed.and_then(|map| map.get(&name));
        if state.is_some_and(|state| {
            !state.is_object()
                || state
                    .get("enabled")
                    .is_some_and(|value| !value.is_boolean())
        }) {
            continue;
        }
        let read_json = |relative: &str| read_plugin_json(plugin_root, relative);
        let receipt_path = plugin_root.join(RECEIPT_FILE);
        match fs::symlink_metadata(&receipt_path) {
            Ok(_) => {
                let Some(receipt) = read_json(RECEIPT_FILE) else {
                    continue;
                };
                if receipt["formatVersion"] != 1 || receipt["pluginName"] != name {
                    continue;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => continue,
        }
        let extension = &manifest["extensions"]["com.poracode.client"];
        let always =
            *source == "bundled" && !receipt_path.exists() && extension["alwaysEnabled"] == true;
        let enabled = if always {
            true
        } else if let Some(value) = overrides.get(&name) {
            value.as_bool() == Some(true)
        } else {
            state.is_some_and(|state| {
                state
                    .get("enabled")
                    .is_none_or(|value| value.as_bool() == Some(true))
            })
        };
        if !enabled
            || !plugin_allows(&extension["platforms"], host_platform)
            || (project.is_some() && !plugin_allows(&extension["projectKinds"], project_kind))
        {
            continue;
        }
        let disabled = if always {
            None
        } else {
            match state.and_then(|state| state.get("disabledMcpServerNames")) {
                Some(value) => match value.as_array() {
                    Some(names)
                        if names
                            .iter()
                            .all(|name| name.as_str().is_some_and(|s| !s.is_empty())) =>
                    {
                        Some(names)
                    }
                    _ => continue,
                },
                None => None,
            }
        };
        let servers: Vec<(String, Value)> = match adapted {
            Some(servers) => servers.clone(),
            None => {
                let Some(mcp) = read_json("mcp.json") else {
                    continue;
                };
                let Some(servers) = mcp["mcpServers"].as_object().or_else(|| mcp.as_object())
                else {
                    continue;
                };
                servers
                    .iter()
                    .map(|(name, entry)| (name.clone(), entry.clone()))
                    .collect()
            }
        };
        for (server_name, entry) in &servers {
            if server_name == "$schema"
                || !entry.is_object()
                || !valid_plugin_mcp_name(server_name)
                || disabled.is_some_and(|names| {
                    names.iter().any(|name| name.as_str() == Some(server_name))
                })
            {
                continue;
            }
            contributions.push(TrustedPluginMcp {
                plugin_name: name.clone(),
                root: plugin_root.clone(),
                name: format!("{name}.{server_name}"),
                entry: entry.clone(),
            });
        }
    }
    contributions
}

fn plugin_allows(allowed: &Value, value: &str) -> bool {
    allowed.is_null()
        || allowed
            .as_array()
            .is_some_and(|values| values.iter().any(|item| item.as_str() == Some(value)))
}

fn valid_plugin_mcp_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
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
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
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
    let manifest_path = compat::MANIFEST_PATHS
        .into_iter()
        .find(|path| root.join(path).is_file())?;
    let canonical_manifest = root.join(manifest_path).canonicalize().ok()?;
    if !canonical_manifest.starts_with(&root) {
        return None;
    }
    let manifest_text = fs::read_to_string(&canonical_manifest).ok()?;
    let mut manifest: Value = serde_json::from_str(&manifest_text).ok()?;
    let name = manifest["name"].as_str()?.to_owned();
    if !is_valid_plugin_name(&name) {
        return None;
    }
    let mut diagnostics: Vec<Value> = Vec::new();
    let mut skills: Vec<Value> = Vec::new();
    let mut mcp_servers: Vec<Value> = Vec::new();
    let server = |name: &str, entry: &Value| json!({ "name": name, "entry": entry });
    if compat::is_native(manifest_path) {
        compat::discover_skills(&root, "skills", &mut skills, &mut diagnostics);
        if let Some(document) = read_plugin_json(&root, "mcp.json")
            && let Some(servers) = document["mcpServers"]
                .as_object()
                .or_else(|| document.as_object())
        {
            for (server_name, entry) in servers {
                if server_name != "$schema" && entry.is_object() {
                    mcp_servers.push(server(server_name, entry));
                }
            }
        }
    } else {
        let adapted = compat::adapt(&root, &manifest);
        manifest = adapted.manifest;
        diagnostics = adapted.diagnostics;
        for folder in &adapted.skill_folders {
            compat::discover_skills(&root, folder, &mut skills, &mut diagnostics);
        }
        mcp_servers = adapted
            .mcp_servers
            .iter()
            .map(|(name, entry)| server(name, entry))
            .collect();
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

    let display_root = super::git_workspace::strip_windows_verbatim(&root);
    Some(json!({
        "name": name,
        "source": source,
        "root": display_root.to_string_lossy(),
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
            if !catalog_sources::is_public_repository(url) {
                return Err(
                    "Catalog repositories require credential-free HTTPS without query or fragment."
                        .to_owned(),
                );
            }
            let reference = source["ref"].as_str().unwrap_or("HEAD");
            if !catalog_sources::is_plain_reference(reference) {
                return Err("Invalid catalog Git reference.".to_owned());
            }
            if snapshot_dir.join(".git").is_dir() {
                exec_git_untrusted(
                    snapshot_dir,
                    &["fetch", "--depth", "1", "--", url, reference],
                )
                .map_err(|_| "Failed to fetch catalog repository.".to_owned())?;
                exec_git_untrusted(snapshot_dir, &["reset", "--hard", "FETCH_HEAD"])
                    .map_err(|_| "Failed to update catalog snapshot.".to_owned())?;
            } else {
                let parent = snapshot_dir
                    .parent()
                    .ok_or_else(|| "Failed to clone catalog repository.".to_owned())?;
                let _ = fs::create_dir_all(parent);
                let target = snapshot_dir.to_string_lossy();
                let mut args = vec!["clone", "--depth", "1", "--no-recurse-submodules"];
                if let Some(r) = source["ref"].as_str() {
                    args.push("--branch");
                    args.push(r);
                }
                args.extend(["--", url, &target]);
                let existed = snapshot_dir.exists();
                if exec_git_untrusted(parent, &args).is_err() {
                    // A stopped clone leaves a partial one that would be fetched into.
                    if !existed {
                        let _ = fs::remove_dir_all(snapshot_dir);
                    }
                    return Err("Failed to clone catalog repository.".to_owned());
                }
            }
            let rev = exec_git_untrusted(snapshot_dir, &["rev-parse", "--verify", "HEAD"])
                .ok()
                .map(|out| out.trim().to_owned())
                .filter(|rev| {
                    matches!(rev.len(), 40 | 64) && rev.bytes().all(|b| b.is_ascii_hexdigit())
                })
                .ok_or_else(|| "Cannot verify catalog revision.".to_owned())?;
            (snapshot_dir.to_path_buf(), rev, url.to_owned())
        }
        other => return Err(format!("Unsupported catalog source type: {other}")),
    };

    let canonical_root = root
        .canonicalize()
        .map_err(|_| "Cannot resolve catalog root.".to_owned())?;
    let parsed = read_marketplace_manifest(&canonical_root)?;
    let mut marketplace = catalog_sources::parse(&parsed);
    enrich_local_catalog_entries(&canonical_root, &mut marketplace.entries);
    let name = marketplace.name.unwrap_or(default_name);

    Ok((name, revision, marketplace.entries))
}

fn read_marketplace_manifest(canonical_root: &Path) -> Result<Value, String> {
    let manifest_file = MARKETPLACE_MANIFEST_PATHS
        .iter()
        .map(|rel| canonical_root.join(rel))
        .find(|p| p.is_file())
        .ok_or_else(|| "No marketplace.json found in catalog".to_owned())?;
    let manifest_file = manifest_file
        .canonicalize()
        .map_err(|_| "Cannot resolve marketplace.json.".to_owned())?;
    if !manifest_file.starts_with(canonical_root) {
        return Err("Catalog manifest escapes its source.".to_owned());
    }
    let bytes = read_bounded(&manifest_file)
        .map_err(|e| format!("Failed reading marketplace.json: {e}"))?
        .ok_or("Catalog manifest exceeds the size limit.")?;
    serde_json::from_slice(&bytes).map_err(|e| format!("Invalid marketplace.json: {e}"))
}

fn catalog_base_dir(catalog: &StoredCatalogSnapshot) -> Option<PathBuf> {
    if catalog.source["type"].as_str() == Some("local") {
        catalog.source["path"].as_str().map(PathBuf::from)
    } else if !catalog.root.is_empty() {
        Some(PathBuf::from(&catalog.root))
    } else {
        None
    }
}

fn catalog_snapshot_root(catalog: &StoredCatalogSnapshot) -> Option<PathBuf> {
    let base = catalog_base_dir(catalog)?;
    base.is_dir().then_some(base)
}

fn read_raw_marketplace_entries(catalog: &StoredCatalogSnapshot) -> MarketplaceEntryIndex {
    let Some(root) = catalog_snapshot_root(catalog) else {
        return HashMap::new();
    };
    let Some(canonical_root) = root.canonicalize().ok() else {
        return HashMap::new();
    };
    let Ok(parsed) = read_marketplace_manifest(&canonical_root) else {
        return HashMap::new();
    };
    let listed = parsed["plugins"]
        .as_array()
        .or_else(|| parsed["entries"].as_array());
    listed
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let name = item["name"].as_str()?.to_owned();
            Some((name, item.clone()))
        })
        .collect()
}

/// Fills missing descriptions and versions on `path`-sourced catalog entries
/// from each package's local manifest (for example Codex catalogs whose
/// `marketplace.json` leaves metadata inside `.codex-plugin/plugin.json`).
fn enrich_local_catalog_entries(catalog_root: &Path, entries: &mut [Value]) {
    let Ok(canonical_root) = catalog_root.canonicalize() else {
        return;
    };
    for entry in entries {
        if entry["source"]["type"].as_str() != Some("path") {
            continue;
        }
        let needs_desc = entry["description"]
            .as_str()
            .is_none_or(|value| value.trim().is_empty());
        let needs_ver = entry.get("version").is_none();
        if !needs_desc && !needs_ver {
            continue;
        }
        let Some(rel) = entry["source"]["path"].as_str() else {
            continue;
        };
        let Ok(pkg_dir) = contained_package_dir(&canonical_root, rel) else {
            continue;
        };
        let Some(manifest) = read_package_manifest(&pkg_dir) else {
            continue;
        };
        if needs_desc {
            let desc = [
                &manifest["interface"]["shortDescription"],
                &manifest["description"],
                &manifest["interface"]["longDescription"],
            ]
            .into_iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .find(|s| !s.is_empty());
            if let Some(desc) = desc {
                let bounded: String = desc.chars().take(1000).collect();
                entry["description"] = json!(bounded);
            }
        }
        if needs_ver
            && let Some(ver) = manifest["version"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 64)
        {
            entry["version"] = json!(ver);
        }
    }
}

fn resolve_catalog_package_dir(
    catalog: &StoredCatalogSnapshot,
    entry: &Value,
) -> Result<PathBuf, String> {
    let base = catalog_base_dir(catalog)
        .ok_or_else(|| "Catalog source directory is unavailable".to_owned())?;
    let rel = entry["source"]["path"]
        .as_str()
        .filter(|_| entry["source"]["type"] == "path")
        .ok_or_else(|| "Unsupported catalog entry source".to_owned())?;
    contained_package_dir(&base, rel)
}

/// `relative` inside `base`, however either is spelled.
fn contained_package_dir(base: &Path, relative: &str) -> Result<PathBuf, String> {
    let rel_path = Path::new(relative);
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

fn trusted_bundled_dir(
    exe: Option<&Path>,
    configured: Option<&Path>,
    name: &str,
) -> Option<PathBuf> {
    let path = if let Some(configured) = configured {
        configured.to_owned()
    } else {
        crate::packaged_assets::resources_dir(exe?)?.join(name)
    };
    if !path.is_absolute() {
        return None;
    }
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    // Clients show these paths and open folders by them.
    path.canonicalize()
        .ok()
        .map(|path| super::git_workspace::strip_windows_verbatim(&path))
}

fn compute_skill_digest(root: &Path) -> Result<String, String> {
    compute_package_digest_excluding(root, &[RECEIPT_FILE, ".poracode-skill.json"])
}

fn plugin_link_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn validate_plugin_directory(path: &Path) -> Result<(), String> {
    let metadata =
        fs::symlink_metadata(path).map_err(|e| format!("Cannot inspect plugin directory: {e}"))?;
    if plugin_link_or_reparse(&metadata) || !metadata.is_dir() {
        return Err("Linked plugin directories are not supported.".to_owned());
    }
    Ok(())
}

fn valid_plugin_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn read_plugin_receipt(root: &Path) -> Result<Value, String> {
    let path = root.join(RECEIPT_FILE);
    let metadata = fs::symlink_metadata(&path)
        .map_err(|_| "Plugin is not owned by this catalog installer.".to_owned())?;
    if plugin_link_or_reparse(&metadata) || !metadata.is_file() || metadata.len() > 65_536 {
        return Err("Invalid plugin installation receipt.".to_owned());
    }
    let receipt: Value = serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|_| "Invalid plugin installation receipt.".to_owned())?;
    if receipt["formatVersion"] != 1
        || !receipt["digest"].as_str().is_some_and(valid_plugin_digest)
        || !receipt["pluginName"]
            .as_str()
            .is_some_and(is_valid_plugin_name)
    {
        return Err("Invalid plugin installation receipt.".to_owned());
    }
    Ok(receipt)
}

struct PluginPackageFile {
    relative: PathBuf,
    size: u64,
    executable: u32,
}

fn plugin_package_files(root: &Path, installed: bool) -> Result<Vec<PluginPackageFile>, String> {
    fn visit(
        directory: &Path,
        relative: &Path,
        files: &mut Vec<PluginPackageFile>,
        bytes: &mut u64,
        entries: &mut usize,
        depth: usize,
        installed: bool,
    ) -> Result<(), String> {
        if depth > 128 {
            return Err("Plugin package exceeds installation limits.".to_owned());
        }
        let mut children = fs::read_dir(directory)
            .map_err(|e| format!("Cannot read plugin directory: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        children.sort_by_key(|entry| entry.file_name());
        for child in children {
            let name = child.file_name();
            if name == ".git" || name == RECEIPT_FILE {
                if installed && (name == ".git" || !relative.as_os_str().is_empty()) {
                    return Err("Plugin contains local files that must be preserved.".to_owned());
                }
                continue;
            }
            *entries = entries.saturating_add(1);
            if *entries > 20_000 {
                return Err("Plugin package exceeds installation limits.".to_owned());
            }
            let metadata = fs::symlink_metadata(child.path()).map_err(|e| e.to_string())?;
            if plugin_link_or_reparse(&metadata) {
                return Err("Linked plugin package files are not supported.".to_owned());
            }
            let rel = relative.join(&name);
            if metadata.is_dir() {
                visit(
                    &child.path(),
                    &rel,
                    files,
                    bytes,
                    entries,
                    depth + 1,
                    installed,
                )?;
            } else if metadata.is_file() {
                *bytes = bytes.saturating_add(metadata.len());
                if *bytes > 100 * 1024 * 1024 || files.len() >= 10_000 || rel.to_str().is_none() {
                    return Err("Plugin package exceeds installation limits.".to_owned());
                }
                #[cfg(unix)]
                let executable = {
                    use std::os::unix::fs::PermissionsExt;
                    metadata.permissions().mode() & 0o111
                };
                #[cfg(not(unix))]
                let executable = 0;
                files.push(PluginPackageFile {
                    relative: rel,
                    size: metadata.len(),
                    executable,
                });
            } else {
                return Err("Unsupported plugin package file type.".to_owned());
            }
        }
        Ok(())
    }
    validate_plugin_directory(root)?;
    let mut files = Vec::new();
    visit(
        root,
        Path::new(""),
        &mut files,
        &mut 0,
        &mut 0,
        0,
        installed,
    )?;
    Ok(files)
}

fn compute_package_digest(root: &Path) -> Result<String, String> {
    plugin_package_digest(root, false)
}

fn installed_package_digest(root: &Path) -> Result<String, String> {
    plugin_package_digest(root, true)
}

fn plugin_package_digest(root: &Path, installed: bool) -> Result<String, String> {
    let files = plugin_package_files(root, installed)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    for file in files {
        let path = file
            .relative
            .to_str()
            .ok_or_else(|| "Invalid plugin path.".to_owned())?
            .replace('\\', "/");
        hasher.update(
            json!([path, file.size, file.executable])
                .to_string()
                .as_bytes(),
        );
        let source = fs::File::open(root.join(&file.relative)).map_err(|e| e.to_string())?;
        let mut source = source.take(file.size.saturating_add(1));
        let mut size = 0u64;
        loop {
            let count = source.read(&mut buffer).map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            size = size.saturating_add(count as u64);
            hasher.update(&buffer[..count]);
        }
        if size != file.size {
            return Err("Plugin package changed while hashing.".to_owned());
        }
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    Ok(hex)
}

fn copy_plugin_package(source: &Path, target: &Path) -> Result<(), String> {
    for file in plugin_package_files(source, false)? {
        let src = source.join(&file.relative);
        let dst = target.join(&file.relative);
        let metadata = fs::symlink_metadata(&src).map_err(|e| e.to_string())?;
        if plugin_link_or_reparse(&metadata) || !metadata.is_file() || metadata.len() != file.size {
            return Err("Plugin package changed while copying.".to_owned());
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let input = fs::File::open(src).map_err(|e| e.to_string())?;
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dst)
            .map_err(|e| e.to_string())?;
        let copied = std::io::copy(&mut input.take(file.size.saturating_add(1)), &mut output)
            .map_err(|e| e.to_string())?;
        if copied != file.size {
            return Err("Plugin package changed while copying.".to_owned());
        }
        fs::set_permissions(dst, metadata.permissions()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn write_plugin_journal(path: &Path, value: &Value) -> Result<(), String> {
    use std::io::Write;
    let temp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| e.to_string())?;
        file.write_all(&serde_json::to_vec(value).map_err(|e| e.to_string())?)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        if fs::symlink_metadata(path).is_ok() {
            return Err("Plugin recovery is already pending.".to_owned());
        }
        crate::private_file::rename(&temp, path).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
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

/// A broken link still counts: it must be possible to delete one.
fn existing_skill_path(path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    if path.is_absolute() && path.symlink_metadata().is_ok() {
        Ok(path)
    } else {
        Err("Skill directory does not exist".to_owned())
    }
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
mod tests;
