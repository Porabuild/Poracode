//! MCP servers for one launch.

use super::*;

pub(super) fn supports_wsl_relay(lane: RuntimeLane, provider: &str) -> bool {
    matches!(
        (lane, provider),
        (RuntimeLane::CodexJsonRpc, "codex") | (RuntimeLane::NodeSidecar, "claude")
    )
}

#[derive(Default)]
pub(super) struct LaunchMcp {
    pub(super) access: Option<ComputerUseSessionAccess>,
    pub(super) app_controls_access: Option<AppControlsSessionAccess>,
    pub(super) crossagent_access: Option<CrossagentSessionAccess>,
    pub(super) browser_access: Vec<(&'static str, super::super::browser_mcp::BrowserAccess)>,
    pub(super) builtins: Vec<McpServer>,
    pub(super) users: Vec<super::super::user_mcp::UserMcpServer>,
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
}

impl TerminalMcpLaunch {
    pub(super) fn prepare(provider: &str, mut mcp: LaunchMcp) -> Result<Self, String> {
        let mut launch = Self {
            access: mcp.access,
            app_controls_access: mcp.app_controls_access,
            crossagent_access: mcp.crossagent_access,
            browser_access: mcp.browser_access,
            ..Self::default()
        };
        match provider {
            "codex" => {
                (launch.args, launch.env) = super::super::terminal_mcp::prepare(
                    &mut mcp.users,
                    &mcp.builtins,
                    &mut launch.files,
                )?
            }
            "pi" => {
                (launch.args, launch.env) = super::super::pi_mcp::pi_mcp_launch(
                    &mcp.builtins,
                    &mcp.users,
                    &mut launch.files,
                )?
            }
            "claude" => {
                if let Some(config) =
                    super::super::claude_mcp::ClaudeMcpConfig::stage(&mcp.builtins, &mcp.users)?
                {
                    launch.args.extend([
                        "--mcp-config".to_owned(),
                        config.path().to_string_lossy().into_owned(),
                    ]);
                    launch.files.push(config);
                }
            }
            _ => {}
        }
        Ok(launch)
    }
}

impl ThreadSessionInner {
    pub(super) fn resolve_mcp_servers(
        &self,
        settings: &Value,
        thread_id: &str,
        config: &Value,
        scope: McpScope,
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
        super::super::user_mcp::open_secrets(&self.secrets, &mut servers);
        let mcp = lock_unpoisoned(&self.mcp).clone();
        if let Some(mcp) = mcp {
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
                super::super::subagent_runs::SubagentParentPolicy::allows_spawn(config),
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

    pub(super) fn collect_mcp_env(&self) -> BTreeMap<String, String> {
        let mut env = lock_unpoisoned(&self.extra_env).clone();
        env.retain(|key, _| !super::super::host_only_env(key));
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
        "disabledBuiltInMcpServerIds",
        "invariantDisabledBuiltInMcpServerIds",
        "disabledBuiltInMcpTools",
        "projectPluginOverrides",
        "initialInstructions",
        "clientContext",
    ] {
        if let Some(val) = payload.get(key) {
            extra.insert(key.to_owned(), val.clone());
        }
    }
    Value::Object(extra)
}
