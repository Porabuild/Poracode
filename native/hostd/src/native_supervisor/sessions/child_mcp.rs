//! MCP servers of a delegated child: the parent's saved and built-in servers,
//! under the parent's switches, and never Crossagents itself.

use super::super::mcp::RoutePlace;
use super::child_launch::ParentThread;
use super::*;

/// Grants and relay files a child's servers need while its session is open.
/// Dropping them revokes the grants.
#[derive(Default)]
pub(crate) struct ChildGrants {
    _computer_use: Option<ComputerUseSessionAccess>,
    _app_controls: Option<AppControlsSessionAccess>,
    _browser: Vec<(&'static str, super::super::browser_mcp::BrowserAccess)>,
    _relay_files: Vec<super::super::private_mcp::PrivateMcpFile>,
}

/// The parent's switches that add built-in servers.
pub(super) const BUILT_IN_SWITCHES: [&str; 3] = ["browserMcp", "chromeMcp", "computerUse"];

/// The child being opened.
pub(super) struct ChildAgent<'a> {
    pub(super) thread_id: &'a str,
    pub(super) title: Option<&'a str>,
    /// The child's own turn settings.
    pub(super) config: &'a Value,
    pub(super) plan: &'a RuntimeLaunchPlan,
}

impl ThreadSessionService {
    pub(super) fn child_mcp(
        &self,
        settings: &Value,
        parent: &ParentThread,
        child: &ChildAgent<'_>,
    ) -> Result<(LaunchMcpServers, ChildGrants), String> {
        let ChildAgent {
            thread_id,
            title,
            config,
            plan,
        } = *child;
        let mut servers = parent.disabled_servers.clone();
        servers.push("crossagents".to_owned());
        // The parent drops a server switched off since its launch at its next
        // turn, so a child opened now does not get it either.
        for name in ["browser", "chrome", "computer-use", "app-controls"] {
            if settings["disabledBuiltInMcpServers"][name] == true {
                servers.push(name.to_owned());
            }
        }
        let policies = (servers, parent.disabled_tools.clone());
        let wsl =
            parent.location["kind"] == "wsl" || config["executionEnvironment"]["kind"] == "wsl";
        let distro = super::super::subagent_runs::wsl_distro(&parent.location, config);
        let scope = if !wsl {
            McpScope::Local
        } else if cfg!(windows)
            && supports_wsl_relay(plan.lane, &plan.provider_id)
            && distro.is_some()
        {
            McpScope::WslRelay
        } else {
            McpScope::WslUnsupported
        };
        let mut mcp = LaunchMcp::default();
        if scope != McpScope::WslUnsupported {
            mcp.users = self.inner.resolve_mcp_servers(
                settings,
                &parent.thread_id,
                config,
                scope,
                McpAgent {
                    provider_id: &plan.provider_id,
                    wsl_distro: distro.as_deref().filter(|_| scope == McpScope::WslRelay),
                },
                &mut mcp.omitted,
            )?;
            let relayed_target = if scope == McpScope::WslRelay && takes_stdio_at_open(plan.lane) {
                super::super::wsl_launch::WslTarget::select(&parent.location, config, &parent.cwd)?
            } else {
                None
            };
            // A child of a routed chat shows its apps in that chat.
            let parent_routes = lock_unpoisoned(&self.inner.state)
                .sessions
                .get(&parent.thread_id)
                .and_then(|session| session.app_routes.as_ref())
                .map(|routes| routes.share());
            if let Some(routes) = parent_routes
                && (scope == McpScope::Local || relayed_target.is_some())
                && let Some(client) = route_client(plan.lane, relayed_target.is_some())
            {
                let place = match &relayed_target {
                    Some(target) => RoutePlace {
                        cwd: target.cwd.clone(),
                        wsl_distro: Some(target.distro.clone()),
                    },
                    None => RoutePlace {
                        cwd: parent.cwd.clone(),
                        wsl_distro: None,
                    },
                };
                routes.add(place, &client, &mut mcp.users);
            }
            if !wsl {
                super::super::user_mcp::prepare_relays(&mut mcp.users, plan.lane)?;
            }
            self.inner
                .add_missing_builtins(&mut mcp, thread_id, title, config, &policies, wsl)?;
            if let Some(limit) =
                super::super::detection_usage::find_detection_spec(&plan.provider_id)
                    .and_then(|spec| spec.app_controls_timeout_ms)
            {
                mcp.limit_app_controls(limit);
            }
            if let Some(target) = relayed_target {
                mcp.relay_into_wsl(
                    &target.distro,
                    &target.cwd,
                    false,
                    &plan.provider_id,
                    "chat",
                );
            }
        }
        let grants = ChildGrants {
            _computer_use: mcp.access,
            _app_controls: mcp.app_controls_access,
            _browser: mcp.browser_access,
            _relay_files: mcp.files,
        };
        Ok((
            LaunchMcpServers {
                built_in: mcp.builtins,
                saved: mcp.users,
            },
            grants,
        ))
    }
}

/// What a child's session opens with.
pub(super) struct LaunchMcpServers {
    pub(super) built_in: Vec<McpServer>,
    pub(super) saved: Vec<super::super::user_mcp::UserMcpServer>,
}
