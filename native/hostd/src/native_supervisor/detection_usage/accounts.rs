//! Account operations. What each provider supports comes from
//! `providers::account_support`; registry agents are described by their
//! saved instance.

use super::super::acp_sign_in::{self, CANCELLED, LOGOUT_UNSUPPORTED};
use super::super::agent_cli::AgentTarget;
use super::super::providers::account_support::{
    Logout, ProfileContext, credential_support, sign_in_support,
};
use super::*;

const LOGOUT_COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_ACTIVE_LOGINS: usize = 8;
const MAX_RETIRED_LOGINS: usize = 128;
/// Keeps the agent's own browser helper from being a no-op inside WSL.
const WSL_HOST_BROWSER: &str = "cmd.exe /c start \"\"";

/// The CLI that signs one agent in and out.
struct AgentCli {
    label: String,
    binary: String,
    env: BTreeMap<String, String>,
    acp_args: Option<Vec<String>>,
    logout: Logout,
    /// Registry agents have no signed-in query, so this host records theirs.
    instance_id: Option<String>,
}

impl AgentCli {
    fn acp_command(&self, target: &AgentTarget) -> Result<Command, String> {
        let args = self
            .acp_args
            .as_ref()
            .ok_or_else(|| format!("{} has no in-app sign-in.", self.label))?;
        let args: Vec<_> = args.iter().map(String::as_str).collect();
        let mut env = self.env.clone();
        env.entry("TERM".to_owned())
            .or_insert_with(|| "xterm-256color".to_owned());
        if matches!(target, AgentTarget::Wsl(_)) {
            env.insert("BROWSER".to_owned(), WSL_HOST_BROWSER.to_owned());
        }
        target.command(&self.binary, &args, &env)
    }
}

impl DetectionUsageService {
    pub(super) fn manage_agent_credentials(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let remove = match params["action"].as_str() {
            Some("list") => None,
            Some("remove") => Some(
                params["credentialId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| "A credential is required.".to_owned())?,
            ),
            _ => return Err("action is required".to_owned()),
        };
        let manage = credential_support(agent_kind)
            .ok_or_else(|| "This provider does not support credential management.".to_owned())?;
        let target = AgentTarget::from_env(&params["env"])?;
        Self::refuse_account_change_in_mock_mode()?;
        let providers = manage(&target, remove);
        if remove.is_some() {
            self.forget_account_status();
        }
        Ok(json!({ "providers": providers? }))
    }

    pub(super) fn authenticate_acp_agent(&self, params: &Value) -> Result<Value, String> {
        self.authenticate(params, &AtomicBool::new(false))
    }

    pub(super) fn control_acp_authentication(&self, params: &Value) -> Result<Value, String> {
        if params["version"].as_u64() != Some(1) {
            return Err("Unsupported ACP authentication control version".to_owned());
        }
        let op_id = params["operationId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 64)
            .ok_or_else(|| "operationId is required".to_owned())?;
        let lock = || self.acp_auth_ops.lock().unwrap_or_else(|p| p.into_inner());
        match params["action"].as_str() {
            Some("start") => {
                if params["envKind"] == "wsl" || !params["wslDistro"].is_null() {
                    return Err("Cancellable ACP login is unavailable in WSL. Run provider login directly in the selected distro, or choose a terminal authentication method.".to_owned());
                }
                let flag = Arc::new(AtomicBool::new(false));
                {
                    let mut ops = lock();
                    if ops.contains_key(op_id) || self.login_is_retired(op_id) {
                        return Err(
                            "Authentication operation ID was already used; start a new login."
                                .to_owned(),
                        );
                    }
                    if ops.len() >= MAX_ACTIVE_LOGINS {
                        return Err("Too many active provider logins.".to_owned());
                    }
                    insert_acp_auth_op(&mut ops, op_id.to_owned(), now_ms(), Arc::clone(&flag));
                }
                let result = self.authenticate(params, &flag);
                lock().remove(op_id);
                self.retire_login(op_id);
                result
            }
            Some("cancel") => {
                match lock().get(op_id) {
                    Some((_, flag)) => flag.store(true, Ordering::Release),
                    // A cancel can overtake the start it belongs to.
                    None => self.retire_login(op_id),
                }
                Ok(Value::Null)
            }
            _ => Err("Unsupported controlAcpAuthentication action".to_owned()),
        }
    }

    fn login_is_retired(&self, op_id: &str) -> bool {
        self.retired_logins
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .any(|retired| retired == op_id)
    }

    fn retire_login(&self, op_id: &str) {
        let mut retired = self
            .retired_logins
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        retired.push_back(op_id.to_owned());
        if retired.len() > MAX_RETIRED_LOGINS {
            retired.pop_front();
        }
    }

    fn authenticate(&self, params: &Value, cancel: &AtomicBool) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let method_id = params["methodId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "methodId is required".to_owned())?;
        let target = account_target(params)?;
        let cli = self.agent_cli(agent_kind, &target)?;
        let command = cli.acp_command(&target)?;
        Self::refuse_account_change_in_mock_mode()?;
        acp_sign_in::authenticate(command, method_id, cancel)?;
        if cancel.load(Ordering::Acquire) {
            return Err(CANCELLED.to_owned());
        }
        let verified = self.sign_in_took_effect(&cli, agent_kind, &target);
        self.forget_account_status();
        if let Some(instance_id) = &cli.instance_id {
            self.record_sign_in(instance_id, &target, verified)?;
        }
        if !verified {
            return Err(format!(
                "{} did not report a signed-in session after login.",
                cli.label
            ));
        }
        Ok(Value::Null)
    }

    pub(super) fn logout_acp_agent(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let target = account_target(params)?;
        let cli = self.agent_cli(agent_kind, &target)?;
        Self::refuse_account_change_in_mock_mode()?;
        let result = self.run_logout(&cli, &target);
        self.forget_account_status();
        // A registry agent without the RPC is signed out as far as this host
        // can tell once its record is cleared.
        match (result, &cli.instance_id) {
            (Ok(()), Some(id)) => self.record_sign_in(id, &target, false)?,
            (Err(error), Some(id)) if error == LOGOUT_UNSUPPORTED => {
                self.record_sign_in(id, &target, false)?;
            }
            (result, _) => result?,
        }
        Ok(Value::Null)
    }

    fn run_logout(&self, cli: &AgentCli, target: &AgentTarget) -> Result<(), String> {
        match cli.logout {
            Logout::Command(args) => target
                .run(&cli.binary, args, &cli.env, LOGOUT_COMMAND_TIMEOUT)
                .map(|_| ())
                .map_err(|error| format!("{} logout failed: {error}", cli.label)),
            Logout::Acp => acp_sign_in::logout(cli.acp_command(target)?),
            Logout::AcpThen(cleanup) => {
                // The cleanup alone signs out releases without the RPC, so a
                // failed or missing RPC does not stop it.
                if let Err(error) = cli.acp_command(target).and_then(acp_sign_in::logout)
                    && error != LOGOUT_UNSUPPORTED
                {
                    eprintln!("[hostd] {} ACP logout failed: {error}", cli.label);
                }
                cleanup(target)
            }
        }
    }

    /// The CLI, environment and sign-out of a built-in agent, a profile, or a
    /// registry agent.
    fn agent_cli(&self, agent_kind: &str, target: &AgentTarget) -> Result<AgentCli, String> {
        let (base, profile) = match agent_kind.split_once(':') {
            Some((base, id)) => (base, Some(id)),
            None => (agent_kind, None),
        };
        if base == "acp-generic" {
            return self.registry_agent_cli(agent_kind, target);
        }
        let spec =
            find_detection_spec(base).ok_or_else(|| format!("Unknown agent: {agent_kind}"))?;
        let support = sign_in_support(base).ok_or_else(|| {
            format!(
                "Signing in to {} from Poracode is not supported. Use its command line.",
                spec.label
            )
        })?;
        let mut env: BTreeMap<String, String> = spec
            .base_spawn_env
            .iter()
            .map(|&(key, value)| (key.to_owned(), value.to_owned()))
            .collect();
        if profile.is_some() {
            if support.profile_env.is_none() && support.settings_env.is_none() {
                return Err(format!(
                    "{} profiles sign in with the key saved in their settings.",
                    spec.label
                ));
            }
            let instance = self.configured_instance(agent_kind, target)?;
            let context = ProfileContext {
                data_root: &self.base_dir,
                instance: &instance,
                wsl: matches!(target, AgentTarget::Wsl(_)),
            };
            if let Some(profile_env) = support.profile_env {
                env.extend(profile_env(&context)?);
            }
            if let Some(settings_env) = support.settings_env {
                let (settings, _) = crate::settings_authority::read_compat_shared_object(
                    self.settings.as_deref(),
                    Some(&self.db),
                )?;
                env.extend(settings_env(&context, &settings)?);
            }
        }
        Ok(AgentCli {
            label: spec.label.to_owned(),
            binary: spec.binaries.first().copied().unwrap_or(base).to_owned(),
            env,
            acp_args: support
                .acp
                .map(|args| args.iter().map(|&arg| arg.to_owned()).collect()),
            logout: support.logout,
            instance_id: None,
        })
    }

    fn registry_agent_cli(
        &self,
        agent_kind: &str,
        target: &AgentTarget,
    ) -> Result<AgentCli, String> {
        let instance = self.configured_instance(agent_kind, target)?;
        let binary = instance
            .binary
            .clone()
            .ok_or_else(|| format!("{} has no command configured.", instance.label))?;
        Ok(AgentCli {
            label: instance.label,
            binary,
            env: instance.env,
            acp_args: Some(instance.args),
            logout: Logout::Acp,
            instance_id: Some(instance.id),
        })
    }

    /// The instance as `target` runs it: a distro has its own command.
    fn configured_instance(
        &self,
        agent_kind: &str,
        target: &AgentTarget,
    ) -> Result<ConfiguredAgentInstance, String> {
        let distro = match target {
            AgentTarget::Native => None,
            AgentTarget::Wsl(distro) => Some(distro.as_str()),
        };
        let (settings, _) = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            Some(&self.db),
        )?;
        configured_agent_instances_in(&self.base_dir, &settings, distro)
            .into_iter()
            .find(|instance| instance.kind == agent_kind)
            .ok_or_else(|| format!("Unknown agent: {agent_kind}"))
    }

    /// `authenticate` can succeed without leaving a usable session, so ask the
    /// agent again. A distro offers no such check.
    fn sign_in_took_effect(&self, cli: &AgentCli, agent_kind: &str, target: &AgentTarget) -> bool {
        if *target != AgentTarget::Native {
            return true;
        }
        let Some(binary) = resolve_binary(&cli.binary) else {
            return false;
        };
        if cli.instance_id.is_some() {
            let args: Vec<_> = cli.acp_args.iter().flatten().map(String::as_str).collect();
            return probe_acp_capabilities(
                &binary,
                &AcpProbeOptions {
                    args: &args,
                    env: cli.env.clone(),
                    ..AcpProbeOptions::default()
                },
            )
            .is_some_and(|probe| probe.auth_state.as_deref() == Some("authenticated"));
        }
        let base = agent_kind
            .split_once(':')
            .map_or(agent_kind, |(base, _)| base);
        probe_provider_runtime(base, Some(&binary), None, Some(&cli.env))
            .is_none_or(|status| status.auth_state.as_deref() != Some("missing"))
    }

    fn record_sign_in(
        &self,
        instance_id: &str,
        target: &AgentTarget,
        signed_in: bool,
    ) -> Result<(), String> {
        let distro = match target {
            AgentTarget::Native => None,
            AgentTarget::Wsl(distro) => Some(distro.as_str()),
        };
        super::super::acp_registry::set_auth_acknowledged(
            &self.acp_registry_ctx(),
            instance_id,
            distro,
            signed_in,
        )
    }

    /// The next status read must not repeat a sign-in state from before.
    pub(super) fn forget_account_status(&self) {
        if let Ok(mut cache) = self.account_cache.lock() {
            cache.clear();
        }
    }

    /// Mock agents never sign in or out of a real account.
    pub(super) fn refuse_account_change_in_mock_mode() -> Result<(), String> {
        if Self::is_mock_agents_mode() {
            return Err(
                "Sign-in changes are unavailable while mock agents are enabled.".to_owned(),
            );
        }
        Ok(())
    }
}

/// The `envKind` / `wslDistro` pair of the sign-in payloads.
fn account_target(params: &Value) -> Result<AgentTarget, String> {
    match params["envKind"].as_str() {
        Some("wsl") => AgentTarget::from_env(&json!({
            "kind": "wsl",
            "distro": params["wslDistro"],
        })),
        _ => Ok(AgentTarget::Native),
    }
}

#[cfg(test)]
#[path = "accounts/tests.rs"]
mod tests;
