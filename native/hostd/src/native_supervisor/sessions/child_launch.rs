//! What the host knows about a thread that asks to delegate, and the launch
//! settings for the child. A child opens the way a thread of the same agent
//! would, in the parent's folder, with no more permission than the parent has.

use super::super::providers::child_access::{self, Access, Parent};
use super::child_mcp::{BUILT_IN_SWITCHES, ChildAgent, ChildGrants};
use super::instance_launch::{InstanceLaunch, InstanceRequest, apply_instance};
use super::*;

/// A live thread that holds a delegation grant.
pub(crate) struct ParentThread {
    pub(crate) thread_id: String,
    pub(crate) agent_kind: String,
    pub(crate) provider_id: String,
    pub(crate) terminal: bool,
    /// Settings of the running turn.
    pub(crate) config: Value,
    pub(crate) cwd: String,
    /// The project folder, or the thread's worktree of it.
    pub(crate) location: Value,
    pub(crate) revoked: Arc<AtomicBool>,
    /// Built-in servers and tools this thread is not given.
    pub(crate) disabled_servers: Vec<String>,
    pub(crate) disabled_tools: HashMap<String, Vec<String>>,
}

impl ParentThread {
    /// A terminal can change its permissions without the host hearing of it,
    /// and cannot show a child's requests, so its children only read.
    pub(crate) fn access(&self) -> Access {
        if self.terminal {
            Access::ReadOnly
        } else {
            child_access::access(&self.provider_id, &self.config)
        }
    }
}

/// The agent and model a child was asked to run.
pub(crate) struct ChildRequest<'a> {
    /// Agent kind, `kind:profile` for a profile.
    pub(crate) provider: &'a str,
    pub(crate) model: &'a str,
    pub(crate) effort: Option<&'a str>,
    pub(crate) fast: Option<bool>,
    pub(crate) context_size: Option<&'a str>,
    /// Runtime of a provider that has more than one.
    pub(crate) runtime_variant: Option<&'a str>,
    /// What the child's tools are labelled with.
    pub(crate) title: Option<&'a str>,
    /// Provider session to pick up.
    pub(crate) resume: Option<&'a str>,
}

/// How to open a child and start its turn.
pub(crate) struct ChildLaunch {
    pub(crate) config: ProviderSessionConfig,
    pub(crate) turn: Value,
    pub(crate) access: Access,
    /// Kept while the child's session is open.
    pub(crate) mcp: ChildGrants,
}

impl ThreadSessionService {
    /// The thread behind a delegation grant, while it may use it.
    pub(crate) fn crossagent_parent(
        &self,
        thread_id: &str,
        grant_id: &str,
    ) -> Option<ParentThread> {
        let state = lock_unpoisoned(&self.inner.state);
        let session = state.sessions.get(thread_id)?;
        let grant = session.crossagent_access.as_ref()?;
        let terminal = session.presentation_mode == PresentationMode::Terminal;
        if grant.is_revoked()
            || grant.grant_id() != grant_id
            || (!terminal && session.active_turn_id.is_none())
            || session.persistence_failed
            || session.config["crossagentMcp"] != true
        {
            return None;
        }
        Some(ParentThread {
            thread_id: thread_id.to_owned(),
            agent_kind: session.agent_kind.clone(),
            provider_id: session.provider_id.clone(),
            terminal,
            config: session.config.clone(),
            cwd: session.cwd.clone(),
            location: session.skill_location.clone(),
            revoked: grant.revocation(),
            disabled_servers: session.disabled_built_in_mcp_servers.clone(),
            disabled_tools: session.disabled_built_in_mcp_tools.clone(),
        })
    }

    /// The thread's settings and the user's routing guide, for a lead that is
    /// connecting. It may not have a turn yet.
    pub(crate) fn crossagent_briefing(
        &self,
        thread_id: &str,
        grant_id: &str,
    ) -> (Value, Option<String>) {
        let config = lock_unpoisoned(&self.inner.state)
            .sessions
            .get(thread_id)
            .filter(|session| {
                session
                    .crossagent_access
                    .as_ref()
                    .is_some_and(|grant| grant.grant_id() == grant_id && !grant.is_revoked())
            })
            .map_or(Value::Null, |session| session.config.clone());
        let guide = crate::settings_authority::read_compat_shared_object(
            self.inner.settings.as_deref(),
            Some(&self.inner.db),
        )
        .ok()
        .and_then(|(settings, _)| {
            settings["crossagentRoutingGuide"]
                .as_str()
                .map(str::to_owned)
        });
        (config, guide)
    }

    pub(crate) fn child_launch(
        &self,
        parent: &ParentThread,
        child_id: &str,
        request: &ChildRequest<'_>,
    ) -> Result<ChildLaunch, String> {
        let plan = self
            .inner
            .backend
            .dispatcher()
            .resolve(request.provider)
            .map_err(|error| error.to_string())?;
        let ceiling = if parent.terminal {
            Access::ReadOnly
        } else {
            Access::Full
        };
        let (access, permissions) = child_access::child_settings(
            &Parent {
                provider: &parent.provider_id,
                config: &parent.config,
                ceiling,
            },
            &plan.provider_id,
            parent.agent_kind == request.provider,
        )?;
        let mut config = Value::Object(permissions);
        config["model"] = json!(request.model);
        if let Some(effort) = request.effort {
            config["effort"] = json!(effort);
        }
        if let Some(fast) = request.fast {
            config["fast"] = json!(fast);
        }
        if let Some(size) = request.context_size {
            config["contextSize"] = json!(size);
        }
        if let Some(variant) = request.runtime_variant {
            config["runtimeVariant"] = json!(variant);
        }
        let plan = super::super::providers::structured_session_plan(
            plan,
            request.runtime_variant,
            request.resume,
        );
        for key in [
            "executionEnvironment",
            "mcpServerOverrides",
            "pluginOverrides",
        ]
        .into_iter()
        .chain(BUILT_IN_SWITCHES)
        {
            if let Some(value) = parent.config.get(key) {
                config[key] = value.clone();
            }
        }
        let mut payload = json!({
            "projectLocation": parent.location,
            "presentationMode": "gui",
        });
        let (settings, _) = crate::settings_authority::read_compat_shared_object(
            self.inner.settings.as_deref(),
            Some(&self.inner.db),
        )
        .map_err(|error| error.to_string())?;
        let (driver, instance_id) = split_provider_instance_parts(request.provider);
        let instance = match instance_id {
            Some(id) => {
                payload["agentInstanceId"] = json!(id);
                super::launch_profile::sidecar_runs_in_wsl(
                    &plan,
                    &parent.location,
                    &config,
                    &parent.cwd,
                )?;
                self.resolve_profile_launch(
                    driver,
                    id,
                    &settings,
                    &parent.location,
                    &config,
                    false,
                )?
            }
            None => None,
        };
        let sdk_sign_in = self.sdk_sign_in(
            &plan,
            instance.as_ref(),
            &settings,
            &parent.location,
            &config,
            &parent.cwd,
        )?;
        let (servers, grants) = self.child_mcp(
            &settings,
            parent,
            &ChildAgent {
                thread_id: child_id,
                title: request.title,
                config: &config,
                plan: &plan,
            },
        )?;
        self.prepare_skills(
            request.provider,
            &parent.location,
            &payload,
            instance.as_ref(),
        );
        let InstanceLaunch {
            model,
            command_override,
            args_override,
            args_prefix,
            args_suffix,
            env,
            sidecar_profile_env,
            local_profile,
            local_claude,
        } = apply_instance(
            &mut config,
            InstanceRequest {
                instance,
                plan: &plan,
                thread_id: child_id,
                command_override: None,
                args_override: Vec::new(),
                collected_env: self.inner.collect_host_env(&parent.location),
                payload_env: BTreeMap::new(),
                sdk_sign_in,
            },
        )?;
        let mut extra = build_provider_extra(&payload, &config);
        let agent_settings = super::launch_profile::without_secrets(
            super::launch_profile::effective_agent_settings(
                &settings,
                driver,
                super::super::subagent_runs::wsl_distro(&parent.location, &config).as_deref(),
            ),
        );
        extra["agentSettings"] = agent_settings;
        let live_agent_settings = self.live_agent_settings(
            driver,
            super::super::subagent_runs::wsl_distro(&parent.location, &config),
        );
        extra["localClaude"] = json!(local_claude);
        if let Some(profile) = local_profile {
            extra["codexLocalProfile"] = profile;
        }
        let text = |key: &str| config[key].as_str().map(str::to_owned);
        let mut session = ProviderSessionConfig::new(&plan.provider_id, child_id, &parent.cwd);
        session.model = model;
        session.command_override = command_override;
        session.args_override = (!args_override.is_empty()).then_some(args_override);
        session.args_prefix = args_prefix;
        session.args_suffix = args_suffix;
        session.env = env;
        session.sidecar_profile_env = sidecar_profile_env;
        session.approval_mode = text("approvalPolicy");
        session.sandbox_mode = text("sandboxMode");
        session.reasoning_effort = text("effort");
        session.mcp_servers = servers.built_in;
        session.user_mcp_servers = servers.saved;
        session.launch_plan = Some(plan);
        session.extra = extra;
        session.live_agent_settings = Some(live_agent_settings);
        session.resume_session_id = request.resume.map(str::to_owned);
        Ok(ChildLaunch {
            config: session,
            turn: config,
            access,
            mcp: grants,
        })
    }
}
