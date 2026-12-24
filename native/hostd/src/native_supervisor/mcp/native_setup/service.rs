//! `getNativeMcpSetup` and `applyNativeMcpSetup`.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use super::super::McpService;
use super::installation::Installation;
use super::private_write::Confine;
use super::{ConfigLocation, NativeMcpSupport, Selection, apply, inspect, status};
use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::providers::native_mcp_support::native_mcp_support;
use crate::native_supervisor::wsl::parse_wsl_unc_path;

const MAX_SELECTIONS: usize = 200;

/// The host the service runs on; tests describe their own.
pub(in super::super) struct HostEnvironment<'a> {
    pub(in super::super) windows: bool,
    pub(in super::super) variable: &'a dyn Fn(&str) -> Option<String>,
    pub(in super::super) wsl_home: &'a dyn Fn(&str) -> Option<String>,
}

fn with_host<T>(run: impl FnOnce(&HostEnvironment<'_>) -> T) -> T {
    run(&HostEnvironment {
        windows: cfg!(windows),
        variable: &|name| std::env::var(name).ok(),
        wsl_home: &|distro| super::super::resolve_wsl_home(distro),
    })
}

/// Modes set from Windows do not reach a distribution's files.
fn confine_in_distro(distro: String) -> impl Fn(&Path, &str) -> Result<(), String> {
    move |path, mode| {
        let (_, inside) = path
            .to_str()
            .and_then(parse_wsl_unc_path)
            .ok_or_else(|| "Cannot protect the native MCP configuration.".to_owned())?;
        AgentTarget::Wsl(distro.clone())
            .run(
                "chmod",
                &[mode, &inside],
                &BTreeMap::new(),
                Duration::from_secs(30),
            )
            .map(|_| ())
            .map_err(|_| "Cannot protect the native MCP configuration.".to_owned())
    }
}

fn names(params: &Value, field: &str) -> Result<Vec<String>, String> {
    params[field]
        .as_array()
        .filter(|items| items.len() <= MAX_SELECTIONS)
        .and_then(|items| {
            items
                .iter()
                .map(|item| {
                    item.as_str()
                        .filter(|text| !text.is_empty())
                        .map(str::to_owned)
                })
                .collect()
        })
        .ok_or_else(|| format!("{field} is invalid"))
}

struct Target<'a> {
    support: &'static NativeMcpSupport,
    installation: Installation<'a>,
}

impl McpService {
    pub(in super::super) fn get_native_mcp_setup(&self, params: &Value) -> Result<Value, String> {
        with_host(|host| self.native_mcp_status(params, host))
    }

    pub(in super::super) fn apply_native_mcp_setup(&self, params: &Value) -> Result<Value, String> {
        with_host(|host| self.change_native_mcp(params, host))
    }

    fn distro_confine(&self, params: &Value) -> Result<Option<Box<Confine>>, String> {
        Ok(match AgentTarget::from_env(&params["env"])? {
            AgentTarget::Native => None,
            AgentTarget::Wsl(distro) => Some(Box::new(confine_in_distro(distro))),
        })
    }

    /// `None` when the agent has no native setup in this environment.
    fn native_mcp_target<'a>(
        &self,
        params: &Value,
        host: &HostEnvironment<'_>,
        confine: Option<&'a Confine>,
    ) -> Result<Option<Target<'a>>, String> {
        let kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let target = AgentTarget::from_env(&params["env"])?;
        let distro = match &target {
            AgentTarget::Native => None,
            AgentTarget::Wsl(distro) if host.windows => Some(distro.as_str()),
            AgentTarget::Wsl(_) => return Ok(None),
        };
        let (driver, profile) = match kind.split_once(':') {
            Some((driver, profile)) => (driver, Some(profile)),
            None => (kind, None),
        };
        let Some(support) = native_mcp_support(driver) else {
            return Ok(None);
        };
        if let Some(profile) = profile {
            let Some(provider) = support.profiles else {
                return Ok(None);
            };
            let saved = &self.shared_settings()["agentInstances"][profile];
            let known = saved["driver"]
                .as_str()
                .is_some_and(|saved| saved == driver || provider.legacy_drivers.contains(&saved));
            if !known || !crate::agent_profiles::is_instance_id(profile) {
                return Ok(None);
            }
        }
        let path = (support.config_path)(&ConfigLocation {
            distro,
            profile,
            data_root: self.base_dir(),
            windows: host.windows,
            variable: host.variable,
            wsl_home: host.wsl_home,
        });
        path.map(|path| {
            let installation = Installation::new(path, &support.format, self.base_dir(), confine)?;
            Ok(Target {
                support,
                installation,
            })
        })
        .transpose()
    }

    pub(in super::super) fn native_mcp_status(
        &self,
        params: &Value,
        host: &HostEnvironment<'_>,
    ) -> Result<Value, String> {
        Ok(match self.native_mcp_target(params, host, None)? {
            Some(target) => inspect(
                target.support,
                &target.installation,
                &self.read_saved_mcp_servers(),
            ),
            None => status(false, None),
        })
    }

    pub(in super::super) fn change_native_mcp(
        &self,
        params: &Value,
        host: &HostEnvironment<'_>,
    ) -> Result<Value, String> {
        let selection = Selection {
            revision: params["revision"]
                .as_str()
                .ok_or_else(|| "revision is required".to_owned())?
                .to_owned(),
            install_ids: names(params, "installIds")?,
            remove_names: names(params, "removeNames")?,
        };
        let confine = self.distro_confine(params)?;
        // Two clients may save at once; each must see the other's result.
        let _guard = self
            .native_setup_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let target = self
            .native_mcp_target(params, host, confine.as_deref())?
            .ok_or_else(|| "Native MCP setup is unavailable".to_owned())?;
        let servers = self.read_saved_mcp_servers();
        let changed = apply(
            target.support,
            &target.installation,
            &servers,
            &selection,
            &|transport| self.open_transport_secrets(transport),
        )?;
        if changed {
            self.events.publish(json!({
                "type": "native-mcp-setup-changed",
                "agentKind": params["agentKind"],
            }));
        }
        Ok(inspect(target.support, &target.installation, &servers))
    }
}
