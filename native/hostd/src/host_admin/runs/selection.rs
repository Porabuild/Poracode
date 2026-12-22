//! Which project, provider profile and configuration one run uses. Preparation
//! records the selection and the launch refuses when any of it changed since.

use poracode_hostdb_writer::writer::normalize_thread_selection;
use serde_json::{Map, Value, json};

use super::*;
use crate::agent_profiles;

/// Runs are structured (native chat) only.
const PRESENTATION: &str = "gui";
const SELECTION_CHANGED: &str =
    "The selected project or provider profile changed. Prepare the run again.";
const SESSION_CHANGED: &str =
    "The saved session's execution selection changed. Prepare the continuation again.";
const GENERIC_ACP_DRIVER: &str = "acp-generic";

#[derive(Clone)]
pub(super) struct Selection {
    pub(super) project_id: String,
    pub(super) agent_kind: String,
    pub(super) instance_id: Option<String>,
    pub(super) config: Value,
    /// The saved thread row when this run continues a session.
    pub(super) resume: Option<Value>,
    revision: Revision,
}

/// Everything about the target that a launch depends on.
#[derive(Clone, PartialEq)]
struct Revision {
    project: [Value; 3],
    instance: Value,
    agent_settings: [Value; 2],
}

pub(super) struct Target {
    agent_kind: String,
    capabilities: Value,
    runtime_variant: Option<String>,
    instance_id: Option<String>,
    revision: Revision,
    project: Value,
}

#[derive(Default)]
pub(super) struct Requested<'a> {
    pub(super) model: &'a str,
    pub(super) effort: Option<&'a str>,
    pub(super) approval_policy: Option<&'a str>,
    pub(super) sandbox_mode: Option<&'a str>,
}

impl HostAdminService {
    /// Resolve the exact structured runtime a run would use on this host.
    pub(super) fn run_target(
        &self,
        project_id: &str,
        agent_kind: &str,
        wsl_distro: Option<&str>,
        session_ref: Option<&Value>,
        runtime_variant: Option<&str>,
    ) -> Result<Target, String> {
        let selected = normalize_thread_selection(&json!({
            "agentKind": agent_kind,
            "config": match runtime_variant {
                Some(variant) => json!({ "runtimeVariant": variant }),
                None => json!({}),
            },
            "sessionRef": session_ref,
            "presentationMode": PRESENTATION,
        }));
        let agent_kind = selected["agentKind"].as_str().unwrap_or(agent_kind);
        let runtime_variant = selected["config"]["runtimeVariant"].as_str();
        let project = self.run_project(project_id)?;
        let instance_id = profile_instance_id(agent_kind);
        let revision = self.run_revision(&project, agent_kind, instance_id)?;

        let distro = wsl_distro.or_else(|| {
            (project["location"]["kind"] == "wsl")
                .then(|| project["location"]["distro"].as_str())
                .flatten()
        });
        if let Some(distro) = distro {
            return Err(format!(
                "Controlled runs in WSL distro {distro} are not qualified for joined cancellation. Use that provider's supported terminal workflow in the selected distro; no native fallback was attempted."
            ));
        }
        let native_kind = if cfg!(windows) { "windows" } else { "posix" };
        if project["location"]["kind"] != native_kind {
            return Err(
                "The selected project's location is not native to this server. Select its owning environment; no path or account fallback was attempted."
                    .to_owned(),
            );
        }

        let probe = self.call_bridge(
            "probeSelectedAgent",
            json!({ "version": 1, "agentKind": agent_kind }),
        )?;
        let status = &probe["status"];
        if probe["agentKind"] != agent_kind
            || status["kind"] != agent_kind
            || status["envKind"] == "wsl"
        {
            return Err(
                "The exact provider is unavailable or ambiguous on this host. Run providers list."
                    .to_owned(),
            );
        }
        let runtime = structured_runtime(status, session_ref, runtime_variant)?;
        Ok(Target {
            agent_kind: agent_kind.to_owned(),
            capabilities: runtime.capabilities,
            runtime_variant: runtime.variant,
            instance_id: instance_id.map(str::to_owned),
            revision,
            project,
        })
    }

    /// An enabled project whose files this host owns.
    fn run_project(&self, project_id: &str) -> Result<Value, String> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|err| err.message)?;
        if project.is_null()
            || project["disabled"] == true
            || !project["remoteServerId"].is_null()
            || !project["location"]["remoteServerId"].is_null()
        {
            return Err(
                "Select an enabled project owned by this server. Run projects list.".to_owned(),
            );
        }
        Ok(project)
    }

    /// Refuse a disabled provider or profile and return what the run depends on.
    fn run_revision(
        &self,
        project: &Value,
        agent_kind: &str,
        instance_id: Option<&str>,
    ) -> Result<Revision, String> {
        let settings = self.read_settings_map()?;
        if provider_disabled(&settings, agent_kind) {
            return Err(
                "The selected provider is disabled. Enable it explicitly before running a task."
                    .to_owned(),
            );
        }
        let mut instance = Value::Null;
        if let Some(id) = instance_id {
            let saved = settings
                .get("agentInstances")
                .and_then(|instances| instances.get(id));
            let owns_kind = |saved: &Value| {
                let driver = saved["driver"].as_str().unwrap_or_default();
                match agent_profiles::profile_driver(driver) {
                    Some(profile) => profile.owned_kinds(id).iter().any(|k| k == agent_kind),
                    None => driver == GENERIC_ACP_DRIVER && agent_kind == format!("{driver}:{id}"),
                }
            };
            match saved {
                Some(saved) if saved["enabled"] != false && owns_kind(saved) => {
                    instance = saved.clone();
                }
                _ => {
                    return Err(
                        "The selected provider profile is missing or disabled. Run providers list."
                            .to_owned(),
                    );
                }
            }
        }
        let agent_settings = [
            settings
                .get("agentSettings")
                .map_or(Value::Null, |all| all[agent_kind].clone()),
            settings.get("machineSettings").map_or(Value::Null, |all| {
                all["local"]["agentSettings"][agent_kind].clone()
            }),
        ];
        Ok(Revision {
            project: [
                project["location"].clone(),
                project["pluginOverrides"].clone(),
                project["mcpServers"].clone(),
            ],
            instance,
            agent_settings,
        })
    }

    /// Choose the configuration of a new run from what the runtime advertises.
    pub(super) fn run_selection(
        &self,
        project_id: &str,
        target: Target,
        requested: &Requested<'_>,
    ) -> Result<Selection, String> {
        if let Some(error) = model_error(&target.capabilities, requested.model, requested.effort) {
            return Err(format!(
                "{error}. Run run --options with the same project and provider."
            ));
        }
        for (value, key, label) in [
            (
                requested.approval_policy,
                "approvalPolicies",
                "approval policy",
            ),
            (requested.sandbox_mode, "sandboxModes", "sandbox mode"),
        ] {
            if !advertised(&target.capabilities, key, value) {
                return Err(format!(
                    "Select an explicit advertised {label}. Run run --options with the same project and provider. No task was launched."
                ));
            }
        }
        let mut config = Map::new();
        config.insert("model".to_owned(), json!(requested.model));
        for (key, value) in [
            ("runtimeVariant", target.runtime_variant.as_deref()),
            ("effort", requested.effort),
            ("approvalPolicy", requested.approval_policy),
            ("sandboxMode", requested.sandbox_mode),
        ] {
            if let Some(value) = value {
                config.insert(key.to_owned(), json!(value));
            }
        }
        for flag in default_mcp_flags(
            &self.read_settings_map()?,
            &target.capabilities,
            &target.project["location"],
        ) {
            config.insert(flag.to_owned(), json!(true));
        }
        Ok(Selection {
            project_id: project_id.to_owned(),
            agent_kind: target.agent_kind,
            instance_id: target.instance_id,
            config: Value::Object(config),
            resume: None,
            revision: target.revision,
        })
    }

    /// Continue a saved session with exactly the configuration it has.
    pub(super) fn resume_selection(&self, thread_id: &str) -> Result<Selection, String> {
        let saved = self.read_run_thread(thread_id)?;
        if saved.is_null() {
            return Err(
                "Saved session not found in this profile. Run sessions list with the same --base-dir."
                    .to_owned(),
            );
        }
        if !saved["remoteServerId"].is_null()
            || !saved["remoteId"].is_null()
            || saved["presentationMode"] != PRESENTATION
        {
            return Err(
                "Select a structured session on its owning host. Terminal and remote projections cannot be continued here."
                    .to_owned(),
            );
        }
        if saved["archived"] == true || saved["done"] == true {
            return Err(
                "Unarchive or reopen the saved session explicitly before continuing it. Run sessions --help."
                    .to_owned(),
            );
        }
        if !saved["sessionRef"]["providerSessionId"].is_string() {
            return Err(
                "The saved session has no provider resume reference. Start a new run explicitly; no replacement session was created."
                    .to_owned(),
            );
        }
        if !saved["config"].is_object() {
            return Err(
                "The saved configuration contains unsupported fields. No configuration fallback was applied."
                    .to_owned(),
            );
        }
        let selected = normalize_thread_selection(&saved);
        let config = &selected["config"];
        let project_id = saved["projectId"].as_str().unwrap_or_default();
        let target = self.run_target(
            project_id,
            saved["agentKind"].as_str().unwrap_or_default(),
            config["executionEnvironment"]["distro"].as_str(),
            Some(&saved["sessionRef"]),
            config["runtimeVariant"].as_str(),
        )?;
        if saved["agentInstanceId"]
            .as_str()
            .is_some_and(|id| Some(id) != target.instance_id.as_deref())
        {
            return Err(
                "The saved provider profile does not match its execution identity. No default account or provider was selected."
                    .to_owned(),
            );
        }
        if target.capabilities["supportsResume"] != true {
            return Err(
                "The selected structured runtime does not support saved-session continuation. No new session was created."
                    .to_owned(),
            );
        }
        let model = config["model"].as_str().unwrap_or_default();
        if let Some(error) = model_error(&target.capabilities, model, config["effort"].as_str()) {
            return Err(format!(
                "{error}. The saved configuration was not changed; inspect this session in a client."
            ));
        }
        for (value, key, label) in [
            (
                config["approvalPolicy"].as_str(),
                "approvalPolicies",
                "approval policy",
            ),
            (
                config["sandboxMode"].as_str(),
                "sandboxModes",
                "sandbox mode",
            ),
        ] {
            if !advertised(&target.capabilities, key, value) {
                return Err(format!(
                    "The saved {label} is unavailable on the selected runtime. Inspect the session in a client; no configuration fallback was applied."
                ));
            }
        }
        let mut config = config.clone();
        if let Some(variant) = &target.runtime_variant {
            config["runtimeVariant"] = json!(variant);
        }
        Ok(Selection {
            project_id: project_id.to_owned(),
            agent_kind: target.agent_kind,
            instance_id: target.instance_id,
            config,
            resume: Some(saved),
            revision: target.revision,
        })
    }

    /// Refuse to launch when the prepared target is no longer the same.
    pub(super) fn assert_run_selection(&self, selection: &Selection) -> Result<(), String> {
        let current = self.run_project(&selection.project_id).and_then(|project| {
            self.run_revision(
                &project,
                &selection.agent_kind,
                selection.instance_id.as_deref(),
            )
        });
        if current.is_ok_and(|current| current == selection.revision) {
            let Some(saved) = &selection.resume else {
                return Ok(());
            };
            let thread = self.read_run_thread(saved["id"].as_str().unwrap_or_default())?;
            let unchanged = [
                "agentKind",
                "agentInstanceId",
                "config",
                "sessionRef",
                "remoteServerId",
                "remoteId",
            ]
            .iter()
            .all(|key| thread[*key] == saved[*key]);
            if unchanged && thread["archived"] != true && thread["done"] != true {
                return Ok(());
            }
            return Err(SESSION_CHANGED.to_owned());
        }
        Err(SELECTION_CHANGED.to_owned())
    }

    pub(super) fn read_run_thread(&self, thread_id: &str) -> Result<Value, String> {
        self.db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|err| err.message)
    }
}

impl Target {
    /// The reply of `run-options`; `requested_variant` asks the host to confirm
    /// the runtime it resolved.
    pub(super) fn options_reply(
        &self,
        project_id: &str,
        agent_kind: &str,
        requested_variant: bool,
    ) -> Value {
        let choices = |key: &str| -> Vec<Value> {
            self.capabilities[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| {
                    let id = entry["id"].as_str().filter(|id| !id.is_empty())?;
                    let label = entry["label"].as_str().filter(|label| !label.is_empty());
                    Some(json!({ "id": id, "label": label.unwrap_or(id) }))
                })
                .collect()
        };
        let mut models = choices("models");
        for model in &mut models {
            let efforts = model_efforts(&self.capabilities, model["id"].as_str().unwrap_or(""));
            model["efforts"] = json!(efforts);
        }
        let mut reply = json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-run-options",
            "projectId": project_id,
            "agentKind": agent_kind,
            "models": models,
            "approvalPolicies": choices("approvalPolicies"),
            "sandboxModes": choices("sandboxModes"),
        });
        if requested_variant && let Some(variant) = &self.runtime_variant {
            reply["runtimeVariant"] = json!(variant);
        }
        reply
    }
}

fn profile_instance_id(agent_kind: &str) -> Option<&str> {
    let (driver, id) = agent_kind.split_once(':')?;
    let registered =
        driver == GENERIC_ACP_DRIVER || agent_profiles::profile_driver(driver).is_some();
    (registered && !id.is_empty()).then_some(id)
}

fn provider_disabled(settings: &Map<String, Value>, agent_kind: &str) -> bool {
    let synced = settings
        .get("machineScopeModes")
        .is_none_or(|modes| modes["disabledAgents"] != "machine");
    let local = settings
        .get("machineSettings")
        .map(|all| &all["local"]["disabledAgents"])
        .filter(|value| !synced && value.is_array());
    local
        .or_else(|| settings.get("disabledAgents"))
        .and_then(Value::as_array)
        .is_some_and(|agents| agents.iter().any(|agent| agent == agent_kind))
}

struct StructuredRuntime {
    capabilities: Value,
    variant: Option<String>,
}

/// The provider status as it applies to a structured (chat) thread.
fn structured_runtime(
    status: &Value,
    session_ref: Option<&Value>,
    requested: Option<&str>,
) -> Result<StructuredRuntime, String> {
    let source = &status["capabilities"];
    let selected = runtime_variant(status, session_ref, requested);
    if (requested.is_some() || status["runtimeVariants"].is_object()) && selected.is_none() {
        return Err(
            "This provider has no unique structured runtime. Select a supported provider profile."
                .to_owned(),
        );
    }
    let installed = selected.map_or(&status["installed"], |(_, variant)| &variant["installed"]);
    let structured = match source["presentationModes"].as_array() {
        Some(modes) => modes.iter().any(|mode| mode == PRESENTATION),
        None => source["presentationMode"] == PRESENTATION,
    };
    if installed != &json!(true) || !structured {
        return Err(
            "This provider has no installed structured runtime. Terminal runs are not supported by this command."
                .to_owned(),
        );
    }
    let auth_state = match selected {
        Some((_, variant)) => &variant["authState"],
        None => match &status["presentationAuthStates"][PRESENTATION] {
            Value::Null => &status["authState"],
            state => state,
        },
    };
    if auth_state == "missing" {
        return Err(
            "The selected structured runtime requires authentication. Run auth methods for this exact provider or configure its profile credentials."
                .to_owned(),
        );
    }
    Ok(StructuredRuntime {
        capabilities: match selected {
            Some((_, variant)) => variant["capabilities"].clone(),
            None => structured_capabilities(source),
        },
        variant: requested
            .map(str::to_owned)
            .or_else(|| selected.map(|(id, _)| id.to_owned())),
    })
}

/// `runtimeVariantForSession` of the shared provider contract.
fn runtime_variant<'a>(
    status: &'a Value,
    session_ref: Option<&Value>,
    requested: Option<&str>,
) -> Option<(&'a str, &'a Value)> {
    let variants = status["runtimeVariants"].as_object()?;
    let routing = &status["sessionRuntimeRouting"];
    let entry = |id: &str| {
        variants
            .get_key_value(id)
            .filter(|(_, variant)| variant["presentationMode"] == PRESENTATION)
            .map(|(id, variant)| (id.as_str(), variant))
    };
    let structured = || {
        variants
            .iter()
            .filter(|(_, variant)| variant["presentationMode"] == PRESENTATION)
            .map(|(id, variant)| (id.as_str(), variant))
    };
    let only = |mut candidates: Vec<(&'a str, &'a Value)>| {
        (candidates.len() == 1).then(|| candidates.remove(0))
    };
    let session_id = session_ref
        .and_then(|session| session["providerSessionId"].as_str())
        .filter(|id| !id.is_empty());
    let (Some(session_id), Some(prefixes)) = (session_id, routing["prefixes"].as_object()) else {
        let preferred = requested.or_else(|| routing["fallbackRuntime"].as_str());
        if let Some((id, variant)) = preferred.and_then(entry) {
            if requested.is_some() || variant["installed"] == true {
                return Some((id, variant));
            }
            let installed = structured()
                .filter(|(_, candidate)| candidate["installed"] == true)
                .collect();
            return only(installed).or(Some((id, variant)));
        }
        if requested.is_some() {
            return None;
        }
        return only(structured().collect());
    };
    let matched = prefixes
        .iter()
        .filter_map(|(prefix, runtime)| {
            let runtime = runtime.as_str()?;
            (session_id.starts_with(prefix.as_str()) && entry(runtime).is_some())
                .then_some((prefix.len(), runtime))
        })
        .max_by_key(|(length, _)| *length)
        .map(|(_, runtime)| runtime);
    if matched
        .zip(requested)
        .is_some_and(|(matched, requested)| matched != requested)
    {
        return None;
    }
    matched
        .or(requested)
        .or_else(|| routing["fallbackRuntime"].as_str())
        .and_then(entry)
}

/// `capabilitiesForPresentation` of the shared provider contract.
fn structured_capabilities(capabilities: &Value) -> Value {
    let (Some(base), Some(overrides)) = (
        capabilities.as_object(),
        capabilities["presentationCapabilities"][PRESENTATION].as_object(),
    ) else {
        return capabilities.clone();
    };
    let mut merged = base.clone();
    for key in [
        "defaultEffort",
        "modelDefaultEfforts",
        "defaultHiddenModels",
        "contextSizes",
        "modelContextSizes",
        "defaultContextSize",
        "fastModels",
        "thinkingModels",
        "workflowModels",
        "workflowLabel",
        "subProviders",
        "modelSubProvider",
        "modelFamilies",
    ] {
        merged.remove(key);
    }
    merged.insert("models".to_owned(), json!([]));
    merged.insert("efforts".to_owned(), json!([]));
    merged.insert("modelEfforts".to_owned(), json!({}));
    for (key, value) in overrides {
        if !value.is_null() {
            merged.insert(key.clone(), value.clone());
        }
    }
    Value::Object(merged)
}

fn model_efforts<'a>(capabilities: &'a Value, model: &str) -> Vec<&'a str> {
    let efforts = match &capabilities["modelEfforts"][model] {
        Value::Null => &capabilities["efforts"],
        efforts => efforts,
    };
    efforts
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

fn model_error(capabilities: &Value, model: &str, effort: Option<&str>) -> Option<String> {
    let known = capabilities["models"]
        .as_array()
        .is_some_and(|models| models.iter().any(|entry| entry["id"] == model));
    if !known {
        return Some(format!("Unknown model: {model}"));
    }
    effort
        .filter(|effort| !effort.is_empty())
        .filter(|effort| !model_efforts(capabilities, model).contains(effort))
        .map(|effort| format!("Unsupported reasoning for {model}: {effort}"))
}

/// A choice the runtime advertises must be named, and only an advertised one.
fn advertised(capabilities: &Value, key: &str, value: Option<&str>) -> bool {
    let choices = capabilities[key].as_array();
    match value {
        Some(value) => choices.is_some_and(|all| all.iter().any(|entry| entry["id"] == value)),
        None => choices.is_none_or(Vec::is_empty),
    }
}

/// The standing built-in MCP servers a new chat thread gets (`resolveNewThreadMcpConfig`).
fn default_mcp_flags(
    settings: &Map<String, Value>,
    capabilities: &Value,
    location: &Value,
) -> Vec<&'static str> {
    if capabilities["mcpScope"][PRESENTATION] == "none" {
        return Vec::new();
    }
    let wsl = location["kind"] == "wsl";
    let enabled = |id: &str| {
        let wanted = match settings.get("enabledMcpServers") {
            Some(servers) => servers[id] == true,
            None => id == "crossagents",
        };
        let disabled = settings
            .get("disabledBuiltInMcpServers")
            .is_some_and(|servers| servers[id] == true);
        wanted && !disabled
    };
    [
        ("browser", "browserMcp", true),
        ("crossagents", "crossagentMcp", true),
        ("chrome", "chromeMcp", !wsl),
        ("computer-use", "computerUse", !wsl),
    ]
    .into_iter()
    .filter(|(id, _, available)| *available && enabled(id))
    .map(|(_, flag, _)| flag)
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gui_variant(installed: bool) -> Value {
        json!({ "presentationMode": "gui", "installed": installed, "authState": "authenticated",
            "capabilities": { "models": [{ "id": "m", "label": "M" }] } })
    }

    #[test]
    fn runtime_variants_follow_the_session_prefix_and_the_installed_runtime() {
        let status = json!({
            "installed": true,
            "capabilities": { "presentationModes": ["gui"] },
            "runtimeVariants": { "a": gui_variant(false), "b": gui_variant(true) },
            "sessionRuntimeRouting": { "fallbackRuntime": "a", "prefixes": { "b:": "b" } },
        });
        let pick = |session: Option<Value>, requested: Option<&str>| {
            runtime_variant(&status, session.as_ref(), requested).map(|(id, _)| id.to_owned())
        };
        // The fallback is not installed and exactly one other runtime is.
        assert_eq!(pick(None, None).as_deref(), Some("b"));
        assert_eq!(pick(None, Some("a")).as_deref(), Some("a"));
        assert_eq!(pick(None, Some("missing")), None);
        let session = json!({ "providerSessionId": "b:1" });
        assert_eq!(pick(Some(session.clone()), None).as_deref(), Some("b"));
        assert_eq!(pick(Some(session), Some("a")), None);
    }

    #[test]
    fn a_structured_override_replaces_the_terminal_model_list() {
        let capabilities = json!({
            "models": [{ "id": "terminal" }], "efforts": ["low"], "defaultEffort": "low",
            "sandboxModes": [{ "id": "s" }],
            "presentationCapabilities": { "gui": { "models": [{ "id": "chat" }] } },
        });
        let merged = structured_capabilities(&capabilities);
        assert_eq!(merged["models"], json!([{ "id": "chat" }]));
        assert_eq!(merged["efforts"], json!([]));
        assert_eq!(merged["sandboxModes"], json!([{ "id": "s" }]));
        assert!(merged.get("defaultEffort").is_none());
        assert_eq!(
            model_error(&merged, "terminal", None).as_deref(),
            Some("Unknown model: terminal")
        );
        assert!(advertised(&merged, "approvalPolicies", None));
        assert!(!advertised(&merged, "sandboxModes", None));
        assert!(advertised(&merged, "sandboxModes", Some("s")));
    }

    #[test]
    fn a_machine_override_decides_which_providers_are_disabled() {
        let settings = json!({
            "disabledAgents": ["one"],
            "machineScopeModes": { "disabledAgents": "machine" },
            "machineSettings": { "local": { "disabledAgents": ["two"] } },
        });
        let settings = settings.as_object().cloned().unwrap_or_default();
        assert!(!provider_disabled(&settings, "one"));
        assert!(provider_disabled(&settings, "two"));
    }
}
