//! MCP servers for one launch.

use super::super::mcp::{AppRouteLease, RouteClient, RoutePlace};
use super::super::providers::{HookCommand, TerminalAttach, WslMcp, terminal_provider};
use super::super::wsl_launch::WslTarget;
use super::*;

/// Who the servers are resolved for.
#[derive(Clone, Copy)]
pub(super) struct McpAgent<'a> {
    pub(super) provider_id: &'a str,
    /// Set when the agent runs inside this distribution.
    pub(super) wsl_distro: Option<&'a str>,
}

/// Whether a structured launch in a distribution can be given MCP servers
/// through the Windows relay.
pub(super) fn supports_wsl_relay(lane: RuntimeLane, provider: &str) -> bool {
    match lane {
        RuntimeLane::CodexJsonRpc => true,
        RuntimeLane::NodeSidecar => super::super::providers::sidecar_reaches_wsl_mcp(provider),
        lane => takes_stdio_at_open(lane),
    }
}

/// Where a launch's MCP servers run. `lane` and `provider` describe a chat;
/// `terminal` is how the provider's CLI takes them, for a terminal.
pub(super) fn launch_scope(
    wsl: bool,
    in_distro: bool,
    terminal: Option<WslMcp>,
    lane: RuntimeLane,
    provider: &str,
) -> McpScope {
    let relayed = match terminal {
        Some(takes) => takes != WslMcp::None,
        None => supports_wsl_relay(lane, provider),
    };
    if !wsl {
        McpScope::Local
    } else if cfg!(windows) && relayed && in_distro {
        McpScope::WslRelay
    } else {
        McpScope::WslUnsupported
    }
}

/// A relay of `builtins` followed by the saved servers keeps the built-in ones
/// that run without asking.
pub(super) fn keep_builtins_approved(
    relayed: &mut [super::super::user_mcp::UserMcpServer],
    builtins: &[McpServer],
) {
    for (server, builtin) in relayed.iter_mut().zip(builtins) {
        let name = super::super::user_mcp::UserMcpServer::from_builtin(builtin).name;
        if super::super::providers::builtin_mcp_is_approved(&name) {
            server.approval_mode = Some(super::super::user_mcp::McpApprovalMode::Approve);
        }
    }
}

/// Protocols that receive stdio MCP servers when the session opens and keep
/// them: the host hands these every server as a relay. The others change
/// servers between turns, which the relay does not do yet.
pub(super) fn takes_stdio_at_open(lane: RuntimeLane) -> bool {
    matches!(
        lane,
        RuntimeLane::Acp
            | RuntimeLane::AntigravityAcp
            | RuntimeLane::GrokAcp
            | RuntimeLane::DevinAcp
            | RuntimeLane::MuseMsp
            | RuntimeLane::PiJsonl
    )
}

/// Protocols whose agent keeps one connection per server for every thread of a
/// folder, in a terminal too, so those threads share its MCP routes.
pub(super) fn shares_mcp_connections(lane: RuntimeLane) -> bool {
    lane == RuntimeLane::OpenCodeHttpSse
}

/// How an agent of `lane` takes a route. One with its own connections gets a
/// stdio relay, which every agent accepts; inside a distribution
/// `relay_into_wsl` provides it. `None` when the relay it needs is missing.
pub(super) fn route_client(lane: RuntimeLane, in_distro: bool) -> Option<RouteClient> {
    let shared = shares_mcp_connections(lane);
    let relay = if shared || in_distro {
        None
    } else {
        Some(super::super::mcp::launch_relay_path().ok()?)
    };
    Some(RouteClient { shared, relay })
}

#[derive(Default)]
pub(super) struct LaunchMcp {
    pub(super) access: Option<ComputerUseSessionAccess>,
    pub(super) app_controls_access: Option<AppControlsSessionAccess>,
    pub(super) crossagent_access: Option<CrossagentSessionAccess>,
    pub(super) browser_access: Vec<(&'static str, super::super::browser_mcp::BrowserAccess)>,
    pub(super) builtins: Vec<McpServer>,
    pub(super) users: Vec<super::super::user_mcp::UserMcpServer>,
    /// The loopback routes of the saved servers, held while the session lives.
    pub(super) app_routes: Option<AppRouteLease>,
    /// Relay configurations, which live as long as the session.
    pub(super) files: Vec<super::super::private_mcp::PrivateMcpFile>,
    /// Why the session starts without servers it asked for.
    pub(super) warning: Option<String>,
    /// Saved servers the session cannot be given, already reported.
    pub(super) omitted: Vec<String>,
    /// The distribution the servers were relayed into, for a terminal.
    pub(super) wsl: Option<WslTarget>,
}

impl LaunchMcp {
    /// Resolve the built-in to a timed descriptor after routing saved servers
    /// and before GUI, terminal or WSL serialization. Keep its grant alive.
    pub(super) fn limit_app_controls(&mut self, limit_ms: u64) {
        let Some(index) = self
            .builtins
            .iter()
            .position(|server| matches!(server, McpServer::Http {name, ..} if name == "poracode"))
        else {
            return;
        };
        let mut server =
            super::super::user_mcp::UserMcpServer::from_builtin(&self.builtins.remove(index));
        server.timeout_ms = server.timeout_ms.min(limit_ms);
        if let Some(access) = &self.app_controls_access {
            access.limit_blocking_call(server.timeout_ms);
        }
        self.users.insert(0, server);
    }

    /// Replace every server with one the agent in `distro` can start: a relay
    /// for those on the host's side, and for `every` server when asked. Where
    /// that fails the session starts without them and says so.
    pub(super) fn relay_into_wsl(
        &mut self,
        distro: &str,
        linux_cwd: &str,
        every: bool,
        agent: &str,
        surface: &str,
    ) {
        match super::super::wsl_mcp::relay_as_stdio(
            distro,
            &self.builtins,
            &self.users,
            linux_cwd,
            every,
        ) {
            Ok((mut users, files)) => {
                keep_builtins_approved(&mut users, &self.builtins);
                self.users = users;
                self.files = files;
            }
            Err(error) => {
                let names: Vec<_> = self
                    .builtins
                    .iter()
                    .map(|server| super::super::user_mcp::UserMcpServer::from_builtin(server).name)
                    .chain(self.users.iter().map(|server| server.name.clone()))
                    .collect();
                let unreachable =
                    super::super::providers::unreachable_in_wsl(agent, surface, &names, &error);
                self.warning = Some(match self.warning.take() {
                    Some(first) => format!("{first} {unreachable}"),
                    None => unreachable,
                });
                self.users.clear();
            }
        }
        self.builtins.clear();
    }
}

#[derive(Default)]
pub(super) struct TerminalMcpLaunch {
    pub(super) access: Option<ComputerUseSessionAccess>,
    pub(super) app_controls_access: Option<AppControlsSessionAccess>,
    pub(super) crossagent_access: Option<CrossagentSessionAccess>,
    pub(super) browser_access: Vec<(&'static str, super::super::browser_mcp::BrowserAccess)>,
    pub(super) args: Vec<String>,
    pub(super) env: BTreeMap<String, String>,
    pub(super) files: Vec<super::super::private_mcp::PrivateMcpFile>,
    /// The servers, for a provider whose `prepare` registers them itself.
    pub(super) builtins: Vec<McpServer>,
    pub(super) users: Vec<super::super::user_mcp::UserMcpServer>,
    pub(super) app_routes: Option<AppRouteLease>,
    /// Status hooks are part of this launch.
    pub(super) hooked: bool,
}

impl TerminalMcpLaunch {
    /// `command` is the CLI about to be launched, in the folder and with the
    /// variables that follow it.
    pub(super) fn prepare(
        provider: &str,
        command: &str,
        (cwd, env): (&str, &BTreeMap<String, String>),
        config: &Value,
        hooks: Option<(HookCommand, BTreeMap<String, String>)>,
        mut mcp: LaunchMcp,
    ) -> Result<Self, String> {
        let mut launch = Self {
            access: mcp.access,
            app_controls_access: mcp.app_controls_access,
            crossagent_access: mcp.crossagent_access,
            browser_access: mcp.browser_access,
            // A prepared session's relay configurations, too.
            files: mcp.files,
            app_routes: mcp.app_routes,
            ..Self::default()
        };
        if let Some(connect) = terminal_provider(provider).and_then(|terminal| terminal.attach) {
            (launch.args, launch.env) = connect(TerminalAttach {
                builtins: &mcp.builtins,
                users: &mut mcp.users,
                files: &mut launch.files,
                command,
                cwd,
                env,
                config,
                hooks: hooks.as_ref().map(|(command, _)| command),
                wsl: mcp.wsl.as_ref(),
            })?;
        }
        launch.builtins = mcp.builtins;
        launch.users = mcp.users;
        if let Some((_, env)) = hooks {
            launch.env.extend(env);
            launch.hooked = true;
        }
        Ok(launch)
    }
}

/// A warning clients put in front of the user; without the presentation they
/// drop it.
pub(super) fn notice_warning(thread_id: &str, message: &str) -> Value {
    json!({"type":"warning", "threadId":thread_id, "message":message, "presentation":"notice"})
}

/// `surface` is what the user started: a chat or a terminal session.
pub(super) fn locked_secret_warning(surface: &str, servers: &[String]) -> String {
    format!(
        "A saved secret could not be opened, so this {surface} runs without these MCP servers: {}. Enter the secret again in Settings.",
        servers.join(", ")
    )
}

impl ThreadSessionInner {
    /// Puts the launch's saved servers behind the host's loopback routes, so a
    /// tool result can show an app.
    pub(super) fn route_apps(
        &self,
        mcp: &mut LaunchMcp,
        thread_id: &str,
        lane: RuntimeLane,
        place: RoutePlace,
    ) {
        let Some(service) = lock_unpoisoned(&self.mcp).clone() else {
            return;
        };
        let Some(client) = route_client(lane, place.wsl_distro.is_some()) else {
            return;
        };
        let lease = service.app_routes().lease(thread_id, place, client);
        lease.share().sync(&mut mcp.users);
        mcp.app_routes = Some(lease);
    }

    /// The state the thread's MCP apps last asked the model to know.
    pub(super) fn app_model_context(&self, thread_id: &str) -> Option<String> {
        lock_unpoisoned(&self.mcp)
            .clone()?
            .app_model_context(thread_id)
    }

    /// The thread's saved servers by name, for a session that can be given none.
    pub(super) fn saved_mcp_names(
        &self,
        settings: &Value,
        thread_id: &str,
        config: &Value,
    ) -> Result<Vec<String>, String> {
        let (servers, _) = super::super::user_mcp::resolve(
            &self.db,
            settings,
            thread_id,
            &config["mcpServerOverrides"],
        )?;
        Ok(servers.into_iter().map(|server| server.name).collect())
    }

    pub(super) fn resolve_mcp_servers(
        &self,
        settings: &Value,
        thread_id: &str,
        config: &Value,
        scope: McpScope,
        agent: McpAgent<'_>,
        // Receives the servers left out because a secret could not be opened.
        locked: &mut Vec<String>,
    ) -> Result<Vec<super::super::user_mcp::UserMcpServer>, String> {
        let (mut servers, project) = super::super::user_mcp::resolve(
            &self.db,
            settings,
            thread_id,
            &config["mcpServerOverrides"],
        )?;
        if scope == McpScope::WslUnsupported {
            if !servers.is_empty() {
                return Err(
                    "Saved MCP servers require a launch inside the selected WSL distribution."
                        .to_owned(),
                );
            }
            return Ok(servers);
        }
        *locked = super::super::user_mcp::open_secrets(&self.secrets, &mut servers);
        let mcp = lock_unpoisoned(&self.mcp).clone();
        if let Some(mcp) = mcp {
            let in_distro = scope == McpScope::WslRelay;
            if super::super::providers::relays_mcp_oauth(agent.provider_id)
                && in_distro == agent.wsl_distro.is_some()
            {
                mcp.relay_authorization(&mut servers, agent.wsl_distro);
            }
            super::super::user_mcp::apply_cached_tokens(&mcp, &mut servers);
        }
        if let Some(plugins) = self.plugins.get()
            && let Some(kind @ ("windows" | "posix" | "wsl")) = project["location"]["kind"].as_str()
            && let Some(path) =
                project["location"][if kind == "wsl" { "linuxPath" } else { "path" }].as_str()
        {
            let kind = if scope == McpScope::WslRelay {
                "wsl"
            } else {
                kind
            };
            let mut overrides = project["pluginOverrides"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            if let Some(thread) = config["pluginOverrides"].as_object() {
                overrides.extend(thread.clone());
            }
            let platform = match std::env::consts::OS {
                "windows" => "win32",
                "macos" => "darwin",
                os => os,
            };
            let contributions = plugins.mcp_contributions(
                Some(std::path::Path::new(path)),
                settings,
                &Value::Object(overrides),
                platform,
                kind,
            );
            super::super::plugin_mcp::resolve(
                &contributions,
                &self.base_dir.join("plugin-data"),
                kind,
                &mut servers,
            )?;
            let mcp = lock_unpoisoned(&self.mcp).clone();
            super::super::skills_plugins::accounts::authorize_launch(
                &self.base_dir,
                &mut servers,
                |keys| mcp.map_or_else(Default::default, |mcp| mcp.valid_tokens_for_keys(keys)),
            );
        }
        Ok(servers)
    }
}

impl ThreadSessionInner {
    pub(super) fn add_missing_builtins(
        &self,
        mcp: &mut LaunchMcp,
        thread_id: &str,
        title: Option<&str>,
        config: &Value,
        policies: &ExtractedMcpPolicies,
        wsl: bool,
    ) -> Result<(), String> {
        if config["crossagentMcp"] == true
            && !policies.0.iter().any(|id| id == "crossagents")
            && !mcp
                .builtins
                .iter()
                .any(|server| matches!(server,McpServer::Http{name,..} if name=="crossagents"))
            && let Some(server) = { lock_unpoisoned(&self.app_controls).clone() }
        {
            let access = server.crossagent_session_access(
                thread_id,
                policies
                    .1
                    .get("crossagents")
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            )?;
            mcp.builtins.push(access.server());
            mcp.crossagent_access = Some(access);
        }
        if !policies.0.iter().any(|id| id == "app-controls")
            && !mcp
                .builtins
                .iter()
                .any(|server| matches!(server,McpServer::Http{name,..} if name=="poracode"))
            && let Some(server) = { lock_unpoisoned(&self.app_controls).clone() }
        {
            let access = server.session_access(
                thread_id,
                title,
                policies
                    .1
                    .get("app-controls")
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            )?;
            mcp.builtins.push(access.server());
            mcp.app_controls_access = Some(access);
        }
        for (name, flag, url_key, token_key) in [
            (
                "browser",
                "browserMcp",
                "PORACODE_BROWSER_MCP_URL",
                "PORACODE_BROWSER_MCP_TOKEN",
            ),
            (
                "chrome",
                "chromeMcp",
                "PORACODE_CHROME_MCP_URL",
                "PORACODE_CHROME_MCP_TOKEN",
            ),
        ] {
            if (wsl && name == "chrome")
                || mcp
                    .builtins
                    .iter()
                    .any(|server| matches!(server, McpServer::Http {name: id, ..} if id == name))
                || config[flag] != true
                || policies.0.iter().any(|id| id == name)
            {
                continue;
            }
            let endpoint = {
                let env = lock_unpoisoned(&self.extra_env);
                env.get(url_key).cloned().zip(env.get(token_key).cloned())
            };
            if let Some((url, token)) = endpoint {
                let access = super::super::browser_mcp::acquire(
                    name,
                    &url,
                    &token,
                    thread_id,
                    title,
                    policies.1.get(name).map(Vec::as_slice).unwrap_or_default(),
                )?;
                mcp.builtins.push(access.server.clone());
                mcp.browser_access.push((flag, access));
            }
        }

        if !mcp
            .builtins
            .iter()
            .any(|server| matches!(server, McpServer::Http { name, .. } if name == "computer_use"))
            && !wsl
            && computer_use_allowed(&Value::Null, config, &policies.0)
            && let Some(cu) = lock_unpoisoned(&self.computer_use).clone()
        {
            mcp.access = cu.session_access(
                thread_id,
                policies
                    .1
                    .get("computer-use")
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            )?;
            if let Some(access) = &mcp.access {
                mcp.builtins.push(computer_use_server(access));
            }
        }
        Ok(())
    }

    /// What every agent at `location` gets from Poracode itself.
    pub(super) fn collect_host_env(&self, location: &Value) -> BTreeMap<String, String> {
        use super::super::terminal::project_root::{PROJECT_ROOT, project_root};
        let mut env = lock_unpoisoned(&self.extra_env).clone();
        env.retain(|key, _| !super::super::host_only_env(key));
        let distro = location["distro"].as_str();
        let folder = location["linuxPath"].as_str();
        if let Some(folder) = folder.or_else(|| location["path"].as_str())
            && let Some(root) = project_root(Some(&self.db), distro, folder)
        {
            env.insert(PROJECT_ROOT.to_owned(), root);
        }
        env
    }
}

pub(super) type ExtractedMcpPolicies = (Vec<String>, HashMap<String, Vec<String>>);

pub(super) fn computer_use_server(access: &ComputerUseSessionAccess) -> McpServer {
    McpServer::Http {
        name: "computer_use".to_owned(),
        url: access.url.clone(),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: format!("Bearer {}", access.token),
        }],
    }
}

pub(super) fn computer_use_allowed(
    payload: &Value,
    config: &Value,
    disabled_servers: &[String],
) -> bool {
    config["computerUse"] == true
        && payload["projectLocation"]["kind"] != "wsl"
        && config["executionEnvironment"]["kind"] != "wsl"
        && !disabled_servers.iter().any(|id| id == "computer-use")
}

pub(super) fn extract_mcp_policies(payload: &Value, settings: &Value) -> ExtractedMcpPolicies {
    let mut disabled_servers = parse_string_array(payload.get("disabledBuiltInMcpServerIds"));
    if let Some(disabled) = settings["disabledBuiltInMcpServers"].as_object() {
        for (id, value) in disabled {
            if id != "app-controls" && value == true && !disabled_servers.contains(id) {
                disabled_servers.push(id.clone());
            }
        }
    }
    for invariant in parse_string_array(payload.get("invariantDisabledBuiltInMcpServerIds")) {
        if !disabled_servers.contains(&invariant) {
            disabled_servers.push(invariant);
        }
    }
    let mut disabled_tools = HashMap::<String, Vec<String>>::new();
    for source in [settings, payload] {
        if let Some(obj) = source["disabledBuiltInMcpTools"].as_object() {
            for (id, list) in obj {
                for name in parse_string_array(Some(list)) {
                    let tools = disabled_tools.entry(id.clone()).or_default();
                    if !tools.contains(&name) {
                        tools.push(name);
                    }
                }
            }
        }
    }
    (disabled_servers, disabled_tools)
}

pub(super) fn build_provider_extra(payload: &Value, config: &Value) -> Value {
    let mut extra = payload
        .get("extra")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    extra.remove("codexLocalProfile");
    extra.insert("config".to_owned(), config.clone());
    for key in [
        "projectLocation",
        "presentationMode",
        "agentInstanceId",
        "mcpServers",
        "projectPluginOverrides",
        "initialInstructions",
        "clientContext",
    ]
    .into_iter()
    .chain(crate::http_v3::threads::LAUNCH_RESTRICTIONS)
    {
        if let Some(val) = payload.get(key) {
            extra.insert(key.to_owned(), val.clone());
        }
    }
    Value::Object(extra)
}
