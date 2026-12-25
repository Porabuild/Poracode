//! Provider profiles for one launch.

use super::super::providers::profile_launch::{ProfileContext, ProfileSettings, profile_provider};
use super::*;

pub(super) struct CodexProfileLaunch {
    pub(super) env: BTreeMap<String, String>,
    pub(super) args: Vec<String>,
    pub(super) model: Option<String>,
}

pub(super) struct AgentInstanceLaunch {
    pub(super) binary: Option<String>,
    pub(super) args: Vec<String>,
    pub(super) env: BTreeMap<String, String>,
    /// The folder the profile pins the agent's own process to.
    pub(super) fixed_cwd: Option<String>,
    pub(super) claude_config: Value,
    pub(super) claude: Option<super::super::claude_profile::ClaudeProfileLaunch>,
    pub(super) codex: Option<CodexProfileLaunch>,
    pub(super) codex_home: Option<String>,
    pub(super) codex_local: Option<Value>,
    /// The account home and arguments the agent's profile support adds.
    pub(super) profile: ProfileSettings,
}

/// `agentSettings[kind]` with this machine's overrides on top, like
/// `effectiveAgentSettings`. Model-training consent is one choice per host.
pub(crate) fn effective_agent_settings(
    settings: &Value,
    kind: &str,
    distro: Option<&str>,
) -> Value {
    let machine = distro.map_or_else(
        || "local".to_owned(),
        |distro| format!("local/wsl:{distro}"),
    );
    let mut values = settings["agentSettings"][kind]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(overrides) =
        settings["machineSettings"][&machine]["agentSettings"][kind].as_object()
    {
        values.extend(
            overrides
                .iter()
                .filter(|(key, _)| *key != "allowModelTraining")
                .map(|(key, value)| (key.clone(), value.clone())),
        );
    }
    Value::Object(values)
}

impl ThreadSessionService {
    /// Reads [`effective_agent_settings`] again each time it is asked, for a
    /// running process that must keep honouring a choice. Settings that cannot
    /// be read read as none, which opts out of everything.
    pub(super) fn live_agent_settings(
        &self,
        kind: &str,
        distro: Option<String>,
    ) -> super::super::providers::LiveAgentSettings {
        let inner = Arc::downgrade(&self.inner);
        let kind = kind.to_owned();
        Arc::new(move || {
            inner
                .upgrade()
                .and_then(|inner| {
                    crate::settings_authority::read_compat_shared_object(
                        inner.settings.as_deref(),
                        Some(&inner.db),
                    )
                    .ok()
                })
                .map_or(Value::Null, |(settings, _)| {
                    effective_agent_settings(&settings, &kind, distro.as_deref())
                })
        })
    }
}

/// Saved secrets reach a provider through its environment, never its settings.
pub(super) fn without_secrets(mut settings: Value) -> Value {
    if let Some(values) = settings.as_object_mut() {
        for (_, key) in super::super::providers::account_support::SENSITIVE_AGENT_SETTINGS {
            values.remove(key);
        }
    }
    settings
}

/// The sidecar SDK sign-in of a launch, when it runs in the sidecar.
fn plan_sidecar_account(
    plan: &RuntimeLaunchPlan,
) -> Option<&'static super::super::providers::SidecarAccount> {
    if plan.lane != RuntimeLane::NodeSidecar {
        return None;
    }
    super::super::providers::sidecar_account(super::super::providers::sidecar_provider_id(
        &plan.provider_id,
    ))
}

/// Whether `plan` runs its sidecar inside WSL. That sidecar accepts no host
/// environment, so a host profile is refused. Ask before the profile is
/// prepared: preparing one creates its home in the distribution.
pub(super) fn sidecar_runs_in_wsl(
    plan: &RuntimeLaunchPlan,
    location: &Value,
    config: &Value,
    cwd: &str,
) -> Result<bool, String> {
    if plan_sidecar_account(plan).is_none() {
        return Ok(false);
    }
    let wsl = super::super::providers::sidecar_wsl_location(
        location,
        &config["executionEnvironment"],
        cwd,
    )?
    .is_some();
    if wsl && plan.instance_id.is_some() {
        return Err(
            "WSL cannot use a host SDK profile. Select the SDK configured in the distribution."
                .to_owned(),
        );
    }
    Ok(wsl)
}

impl ThreadSessionService {
    /// How a session on a sidecar SDK signs in, as the environment that carries
    /// the key. A profile uses its own key alone: the saved and inherited ones
    /// belong to another account. A WSL sidecar accepts no host environment:
    /// the sidecar lane passes a saved key on in its settings.
    pub(super) fn sdk_sign_in(
        &self,
        plan: &RuntimeLaunchPlan,
        profile: Option<&AgentInstanceLaunch>,
        settings: &Value,
        location: &Value,
        config: &Value,
        cwd: &str,
    ) -> Result<Option<BTreeMap<String, String>>, String> {
        let Some(account) = plan_sidecar_account(plan) else {
            return Ok(None);
        };
        // Refuses a host profile for a distribution.
        sidecar_runs_in_wsl(plan, location, config, cwd)?;
        if plan.instance_id.is_some() {
            let key = profile
                .and_then(|profile| account.profile_key(&profile.env))
                .ok_or_else(|| format!("The selected SDK profile requires {}.", account.key_env))?;
            return Ok(Some(BTreeMap::from([(
                account.key_env.to_owned(),
                key.to_owned(),
            )])));
        }
        let Some(saved) = account.saved_key(settings) else {
            return Ok(None);
        };
        let mut env = BTreeMap::from([(account.key_env.to_owned(), saved.to_owned())]);
        self.inner.secrets.open_all(&mut env)?;
        Ok(Some(env))
    }

    pub(super) fn resolve_agent_instance_launch(
        &self,
        provider: &str,
        instance_id: &str,
        settings: &Value,
        wsl_distro: Option<&str>,
    ) -> Result<Option<AgentInstanceLaunch>, String> {
        let legacy = if settings.get("agentInstances").is_none()
            && !self
                .inner
                .settings
                .as_deref()
                .is_some_and(|auth| auth.sequence() > 0 || auth.persisted_contents().is_some())
        {
            std::fs::read_to_string(self.inner.base_dir.join("settings.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        } else {
            None
        };
        let root = legacy.as_ref().unwrap_or(settings);
        let instances = root
            .get("agentInstances")
            .or_else(|| root.pointer("/settings/shared-settings/agentInstances"))
            .or_else(|| root.pointer("/shared-settings/agentInstances"));
        // These keep an account per profile: a profile that cannot be read must
        // not become the default account.
        let support = profile_provider(provider);
        let strict = matches!(provider, "codex" | "claude") || support.is_some();
        let Some(instance) = instances.and_then(|map| map.get(instance_id)) else {
            if strict {
                return Err(format!("The selected {provider} profile is unavailable."));
            }
            return Ok(None);
        };
        let legacy_driver = support.is_some_and(|support| {
            support
                .legacy_drivers
                .iter()
                .any(|driver| instance["driver"] == *driver)
        });
        if strict && instance["driver"] != provider && !legacy_driver {
            return Err("The selected profile belongs to another provider.".into());
        }

        if instance.get("enabled").and_then(Value::as_bool) == Some(false) {
            return Err(format!("agent instance '{instance_id}' is disabled"));
        }

        // An agent installed per environment keeps one command for each
        // distribution; its root command is the host's.
        let distro_command = match (
            instance
                .pointer("/config/environmentCommands")
                .filter(|commands| commands.is_object()),
            wsl_distro,
        ) {
            (Some(commands), Some(distro)) => Some(
                commands["wsl"]
                    .get(distro)
                    .filter(|command| command.is_object())
                    .ok_or_else(|| {
                        format!(
                            "Agent '{instance_id}' is not installed in WSL distribution {distro}."
                        )
                    })?,
            ),
            _ => None,
        };
        let command = distro_command.unwrap_or(&instance["config"]);

        let mut env = BTreeMap::new();
        if let Some(vars) = instance.get("environment").and_then(Value::as_object) {
            for (key, entry) in vars {
                if let Some(value) = entry.get("value").and_then(Value::as_str) {
                    env.insert(key.clone(), value.to_owned());
                }
            }
        }
        if let Some(cfg_env) = instance.pointer("/config/env").and_then(Value::as_object) {
            for (key, val) in cfg_env {
                if let Some(value) = val.as_str() {
                    env.insert(key.clone(), value.to_owned());
                }
            }
        }
        if let Some(distro_env) = distro_command.and_then(|command| command["env"].as_object()) {
            for (key, val) in distro_env {
                if let Some(value) = val.as_str() {
                    env.insert(key.clone(), value.to_owned());
                }
            }
        }
        // Launching without the saved key could silently use another account.
        self.inner.secrets.open_all(&mut env)?;

        let binary = command["binary"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let args = parse_string_array(command.get("args"));

        let codex_home = instance
            .pointer("/config/homeDir")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let codex_local = instance
            .pointer("/config/local")
            .filter(|v| !v.is_null())
            .cloned();
        let profile = match support {
            Some(support) => (support.launch)(&ProfileContext {
                data_root: &self.inner.base_dir,
                id: instance_id,
                config: &instance["config"],
                env: &env,
                distro: wsl_distro,
                instances: instances.unwrap_or(&Value::Null),
                resolve_home: &|home| resolve_profile_home(home, wsl_distro),
            })?,
            None => ProfileSettings::default(),
        };
        let fixed_cwd = instance
            .pointer("/config/fixedCwd")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .filter(|_| instance["config"]["cwd"] == "fixed")
            .map(str::to_owned);
        Ok(Some(AgentInstanceLaunch {
            fixed_cwd,
            claude_config: if provider == "claude" {
                instance["config"].clone()
            } else {
                Value::Null
            },
            claude: None,
            codex: None,
            binary,
            args,
            env,
            codex_home,
            codex_local,
            profile,
        }))
    }

    pub(super) fn prepare_codex_profile(
        &self,
        id: &str,
        instance: &AgentInstanceLaunch,
        location: &Value,
        config: &Value,
    ) -> Result<CodexProfileLaunch, String> {
        let local = instance.codex_local.as_ref();
        let home = codex_profile_home(
            &self.inner.base_dir,
            id,
            local.is_some(),
            instance.codex_home.as_deref(),
        )?;
        let mut distro: Option<&str> = None;
        for value in [location, &config["executionEnvironment"]] {
            if value["kind"] != "wsl" {
                continue;
            }
            let selected = super::super::wsl::validate_distro_name(
                value["distro"].as_str().unwrap_or_default(),
            )?;
            if distro.is_some_and(|prior| !prior.eq_ignore_ascii_case(selected)) {
                return Err("Codex project and execution distributions disagree".into());
            }
            distro = Some(selected);
        }
        codex_profile_launch(local, resolve_profile_home(&home, distro)?)
    }
}

pub(super) fn codex_profile_launch(
    local: Option<&Value>,
    home: String,
) -> Result<CodexProfileLaunch, String> {
    let mut env = BTreeMap::new();
    for key in ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
        env.insert(key.into(), String::new());
    }
    let (args, model) = if let Some(local) = local {
        env.insert("CODEX_OAUTH_TOKEN".into(), String::new());
        codex_local_profile_args(local)?
    } else {
        (Vec::new(), None)
    };
    env.insert("CODEX_HOME".into(), home);
    Ok(CodexProfileLaunch { env, args, model })
}

pub(crate) fn codex_profile_home(
    data_root: &std::path::Path,
    id: &str,
    local: bool,
    home: Option<&str>,
) -> Result<String, String> {
    if !local {
        return home
            .map(str::to_owned)
            .ok_or_else(|| "Codex profile home is required".into());
    }
    if matches!(id, "" | "." | "..") {
        return Err("Invalid Codex profile ID".into());
    }
    managed_profile_home(data_root, "codex", id)
}

pub(crate) fn managed_profile_home(
    data_root: &std::path::Path,
    family: &str,
    id: &str,
) -> Result<String, String> {
    let namespace = managed_profile_namespace(data_root)?;
    let encoded: String = id
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    Ok(format!(
        "~/.poracode/{family}-profiles/{}/{encoded}",
        namespace
    ))
}

pub(super) fn managed_profile_namespace(data_root: &std::path::Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let root = std::path::absolute(data_root).map_err(|e| e.to_string())?;
    let namespace: String = Sha256::digest(root.to_string_lossy().as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(namespace[..16].to_owned())
}

pub(crate) fn native_profile_home(home: &str) -> Result<PathBuf, String> {
    let home = home.trim();
    if home.is_empty() || home.contains('\0') {
        return Err("Invalid Codex profile home".into());
    }
    let resolved = if home == "~" || home.starts_with("~/") {
        let base = super::super::binary_exec::user_home_dir().ok_or("Cannot resolve user home")?;
        base.join(home.strip_prefix("~/").unwrap_or(""))
    } else {
        PathBuf::from(home)
    };
    if !resolved.is_absolute() {
        return Err("Codex profile home must be absolute".into());
    }
    Ok(resolved)
}

pub(super) fn validate_codex_wsl_overrides(env: &BTreeMap<String, String>) -> Result<(), String> {
    if env
        .keys()
        .any(|key| !matches!(key.as_str(), "LANG" | "LC_ALL" | "TERM"))
    {
        return Err("Codex WSL launch does not support custom environment variables".into());
    }
    Ok(())
}

pub(super) fn codex_wsl_profile_path(
    home: &str,
    distro_home: Option<&str>,
) -> Result<String, String> {
    let home = home.trim();
    let resolved = if home == "~" || home.starts_with("~/") {
        let base = distro_home.ok_or("Unable to resolve the profile home in WSL")?;
        if !base.starts_with('/') || base.ends_with('/') {
            return Err("Invalid WSL home".into());
        }
        format!("{base}{}", &home[1..])
    } else {
        home.to_owned()
    };
    if !resolved.starts_with('/')
        || resolved == "/"
        || resolved == "/mnt"
        || resolved.starts_with("/mnt/")
        || resolved
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '\\' | ':'))
        || resolved
            .split('/')
            .skip(1)
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return Err("Codex profile home must be an absolute WSL path".into());
    }
    Ok(resolved)
}

pub(crate) fn resolve_profile_home(home: &str, distro: Option<&str>) -> Result<String, String> {
    let home = home.trim();
    if home.is_empty() || home.contains('\0') {
        return Err("Invalid Codex profile home".into());
    }
    if let Some(distro) = distro {
        let distro = super::super::wsl::validate_distro_name(distro)?;
        let run = |args: &[&str]| {
            let system = super::super::binary_exec::wsl_system_directory()?;
            let root = system.parent().ok_or("Missing Windows system root")?;
            let mut command = std::process::Command::new(system.join("wsl.exe"));
            command
                .env_clear()
                .env("SystemRoot", root)
                .env("WINDIR", root)
                .current_dir(&system);
            command.args(super::super::wsl::exec_args(
                distro,
                None,
                args.iter().copied(),
            ));
            super::super::binary_exec::run_command_with_output_limit(
                command,
                std::time::Duration::from_secs(10),
                4096,
            )
            .map_err(|_| "Unable to resolve the profile home in WSL".to_owned())
            .and_then(|output| {
                if output.status.success() {
                    String::from_utf8(output.stdout)
                        .map(|value| value.trim_end_matches(['\r', '\n']).to_owned())
                        .map_err(|_| "Unable to resolve the profile home in WSL".to_owned())
                } else {
                    Err("Unable to resolve the profile home in WSL".to_owned())
                }
            })
        };
        let base = if home == "~" || home.starts_with("~/") {
            Some(run(&["/usr/bin/printenv", "HOME"])?)
        } else {
            None
        };
        let resolved = codex_wsl_profile_path(home, base.as_deref())?;
        run(&["/bin/mkdir", "-p", "--", &resolved])?;
        return Ok(resolved);
    }
    let resolved = native_profile_home(home)?;
    std::fs::create_dir_all(&resolved)
        .map_err(|e| format!("Cannot create the profile home: {e}"))?;
    resolved
        .into_os_string()
        .into_string()
        .map_err(|_| "Invalid Codex profile home".into())
}

pub(super) fn codex_local_profile_args(
    route: &Value,
) -> Result<(Vec<String>, Option<String>), String> {
    let endpoint = route["endpoint"]
        .as_str()
        .ok_or("Invalid local Codex endpoint")?
        .trim();
    let url = url::Url::parse(endpoint).map_err(|_| "Invalid local Codex endpoint")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || endpoint.len() > 2048
    {
        return Err("Invalid local Codex endpoint".into());
    }
    let model = route["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
        .ok_or("Invalid local Codex model")?;
    let quoted = serde_json::to_string(endpoint).map_err(|e| e.to_string())?;
    let mut args: Vec<String> = [
        "model_provider=\"poracode_local\"".into(),
        "model_providers.poracode_local.name=\"Local\"".into(),
        format!("model_providers.poracode_local.base_url={quoted}"),
        "model_providers.poracode_local.wire_api=\"responses\"".into(),
        "model_providers.poracode_local.requires_openai_auth=false".into(),
    ]
    .into_iter()
    .flat_map(|arg| ["-c".to_owned(), arg])
    .collect();
    match (route.get("contextLength"), route.get("baseModel")) {
        (None, None) => {}
        (Some(length), Some(base)) => {
            let length = length
                .as_u64()
                .filter(|n| (1000..=10_000_000).contains(n))
                .ok_or("Invalid local Codex context length")?;
            if base.as_str().is_none_or(|s| s.trim().is_empty()) {
                return Err("Invalid local Codex base model".into());
            }
            args.extend([
                "-c".into(),
                format!("model_context_window={length}"),
                "-c".into(),
                format!("model_auto_compact_token_limit={}", length * 95 / 100),
            ]);
        }
        _ => return Err("Invalid local Codex context configuration".into()),
    }
    Ok((args, Some(model.to_owned())))
}

impl AgentInstanceLaunch {
    /// What this profile changes about a command of the agent's own.
    pub(super) fn provider_profile(self) -> super::super::providers::one_shot::ProviderProfile {
        let mut env = self.env;
        let mut args = Vec::new();
        let mut model = self.profile.model;
        if let Some(codex) = self.codex {
            env.extend(codex.env);
            args = codex.args;
            model = codex.model;
        }
        if let Some(claude) = self.claude {
            env.extend(claude.env);
            model = claude.model;
        }
        env.extend(self.profile.env);
        args.extend(self.profile.args);
        super::super::providers::one_shot::ProviderProfile {
            env,
            args,
            command: self.binary,
            model,
        }
    }
}
