//! `manage_provider_hooks`: the status hooks of a provider's CLI, through the
//! same supervisor commands as Settings.

#[cfg(test)]
mod tests;

use serde_json::{Value, json};

use super::arg_values::{agent_env, env_schema, only};
use super::{AppControlsMcpServer, ToolSpec, req_str, tool};

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let env = env_schema();
    vec![tool(
        "manage_provider_hooks",
        "providers",
        "Inspect or manage the app's bundled hook integration for a provider. status takes agentKind and an array of native or WSL environments. At the user's request, install or uninstall takes agentKind and one environment. Installing can edit the provider's own hook settings in the user's home directory and keeps everything else there. Returns the owning provider's hook status.",
        false,
        false,
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action", "agentKind"],
            "properties": {
                "action": { "type": "string", "enum": ["status", "install", "uninstall"] },
                "agentKind": text,
                "envs": { "type": "array", "items": env },
                "env": env,
            },
        }),
    )]
}

impl AppControlsMcpServer {
    pub(super) fn provider_hooks_tool(
        &self,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, String>> {
        (name == "manage_provider_hooks").then(|| self.manage_provider_hooks(args))
    }

    fn manage_provider_hooks(&self, args: &Value) -> Result<Value, String> {
        let action = req_str(args, "action")?;
        let agent_kind = req_str(args, "agentKind")?;
        let method = match action {
            "status" => {
                only(args, &["action", "agentKind", "envs"])?;
                let envs = args["envs"]
                    .as_array()
                    .ok_or("envs is required.")?
                    .iter()
                    .map(|env| agent_env(env, "envs"))
                    .collect::<Result<Vec<_>, _>>()?;
                let payload = json!({ "agentKind": agent_kind, "envs": envs });
                let statuses = self.call_supervisor("getAgentHookPluginStatuses", payload)?;
                return Ok(json!({ "statuses": statuses }));
            }
            "install" => "installAgentHookPlugin",
            _ => "uninstallAgentHookPlugin",
        };
        only(args, &["action", "agentKind", "env"])?;
        let env = agent_env(&args["env"], "env")?;
        self.call_supervisor(method, json!({ "agentKind": agent_kind, "env": env }))
    }
}
