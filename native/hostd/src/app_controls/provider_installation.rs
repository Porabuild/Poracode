//! `manage_provider_installation`: ACP Registry installs and provider updates,
//! through the same supervisor commands as Settings.

#[cfg(test)]
mod tests;

use serde_json::{Map, Value, json};

use super::arg_values::{opt_str, page};
use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, req_str, tool};

const ACTIONS: [&str; 7] = [
    "registry",
    "installed",
    "install",
    "update_registry",
    "remove",
    "latest_version",
    "update_binary",
];
const DEFAULT_LIMIT: u64 = 30;
const REGISTRY_FIELDS: [&str; 6] = [
    "id",
    "name",
    "version",
    "description",
    "repository",
    "website",
];

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let env = json!({
        "type": "object",
        "required": ["kind"],
        "properties": {
            "kind": { "type": "string", "enum": ["native", "wsl"] },
            "distro": text,
        },
    });
    vec![tool(
        "manage_provider_installation",
        "providers",
        "Manage provider installations using the app's ACP Registry and updater. registry searches the registry by query. installed lists saved registry installations without a network lookup. Use nextOffset as offset for the next page. install and update_registry take an exact registry agentId and optional native or WSL target. remove removes a registry agent across its environments. latest_version and update_binary use the detected agentKind. Request user authorization before installing, updating, or removing a provider.",
        false,
        false,
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action"],
            "properties": {
                "action": { "type": "string", "enum": ACTIONS },
                "query": text,
                "offset": { "type": "integer", "minimum": 0, "default": 0 },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": DEFAULT_LIMIT },
                "agentId": text,
                "target": env,
                "agentKind": text,
                "wslDistro": text,
                "npmPackage": {
                    "type": "object",
                    "required": ["name"],
                    "properties": {
                        "name": text,
                        "minVersion": text,
                        "maxExclusiveMajor": { "type": "integer", "minimum": 1 },
                    },
                },
                "env": env,
            },
        }),
    )]
}

impl AppControlsMcpServer {
    pub(super) fn provider_installation_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        (name == "manage_provider_installation")
            .then(|| self.manage_provider_installation(args, identity))
    }

    fn manage_provider_installation(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        match req_str(args, "action")? {
            "registry" => {
                only(args, &["action", "query", "offset", "limit"])?;
                let query = opt_str(args, "query")?.map(|query| query.trim().to_lowercase());
                let registry = self.call_supervisor("listAcpRegistry", json!({}))?;
                Ok(registry_page(args, &registry, query.as_deref()))
            }
            "installed" => {
                only(args, &["action", "offset", "limit"])?;
                let installed = self.installed_registry_agents()?;
                let installed: Vec<Value> = installed.into_values().collect();
                Ok(page(
                    args,
                    "installed",
                    &installed,
                    Some(DEFAULT_LIMIT),
                    Value::clone,
                ))
            }
            action @ ("install" | "update_registry") => {
                only(args, &["action", "agentId", "target"])?;
                let mut payload = json!({ "agentId": req_str(args, "agentId")? });
                if !args["target"].is_null() {
                    payload["target"] = agent_env(&args["target"], "target")?;
                }
                let method = if action == "install" {
                    "installAcpRegistryAgent"
                } else {
                    "updateAcpRegistryAgent"
                };
                self.call_supervisor(method, payload)
            }
            "remove" => {
                only(args, &["action", "agentId"])?;
                let agent_id = req_str(args, "agentId")?;
                let installed = self.installed_registry_agents()?;
                let record = installed
                    .get(agent_id)
                    .ok_or("No registry installation has this agentId.")?;
                let caller = self.caller_thread(identity)?;
                if caller.is_some_and(|thread| thread["agentKind"] == record["adapterKind"]) {
                    return Err(
                        "Remove this installation from a thread using a different provider."
                            .to_owned(),
                    );
                }
                self.call_supervisor("removeAcpRegistryAgent", json!({ "agentId": agent_id }))
            }
            "latest_version" => {
                only(args, &["action", "agentKind", "wslDistro", "npmPackage"])?;
                let mut payload = json!({ "agentKind": req_str(args, "agentKind")? });
                if let Some(distro) = opt_str(args, "wslDistro")? {
                    payload["wslDistro"] = json!(distro);
                }
                if !args["npmPackage"].is_null() {
                    req_str(&args["npmPackage"], "name")?;
                    payload["npmPackage"] = args["npmPackage"].clone();
                }
                self.call_supervisor("getLatestAgentVersion", payload)
            }
            _ => {
                only(args, &["action", "agentKind", "env"])?;
                let env = agent_env(&args["env"], "env")?;
                let mut payload = json!({ "agentKind": req_str(args, "agentKind")? });
                if env["kind"] == "wsl" {
                    payload["envKind"] = json!("wsl");
                    payload["wslDistro"] = env["distro"].clone();
                } else {
                    payload["envKind"] = json!(if cfg!(windows) { "windows" } else { "posix" });
                }
                let result = self.call_supervisor("updateAgentBinary", payload)?;
                // The updater's console output stays on the host.
                Ok(json!({ "ok": result["ok"], "strategy": result["strategy"] }))
            }
        }
    }

    fn installed_registry_agents(&self) -> Result<Map<String, Value>, String> {
        match self.settings.read_field("acpRegistryInstalledAgents")? {
            Value::Object(installed) => Ok(installed),
            _ => Ok(Map::new()),
        }
    }
}

/// The schema lists the arguments of every action; each takes only its own.
fn only(args: &Value, allowed: &[&str]) -> Result<(), String> {
    let unknown = args
        .as_object()
        .and_then(|args| args.keys().find(|key| !allowed.contains(&key.as_str())));
    match unknown {
        Some(key) => Err(format!("Unknown argument: {key}")),
        None => Ok(()),
    }
}

/// `{kind:"native"}` or `{kind:"wsl",distro}`, rebuilt from the known fields.
fn agent_env(value: &Value, key: &str) -> Result<Value, String> {
    match value["kind"].as_str() {
        Some("native") => Ok(json!({ "kind": "native" })),
        Some("wsl") => Ok(json!({ "kind": "wsl", "distro": req_str(value, "distro")? })),
        _ => Err(format!("{key}.kind must be native or wsl.")),
    }
}

fn registry_page(args: &Value, registry: &Value, query: Option<&str>) -> Value {
    let matches = |agent: &Value| {
        query.is_none_or(|query| {
            ["id", "name", "description"].iter().any(|field| {
                agent[field]
                    .as_str()
                    .is_some_and(|text| text.to_lowercase().contains(query))
            })
        })
    };
    let agents: Vec<Value> = registry["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|agent| matches(agent))
        .map(|agent| {
            let fields = REGISTRY_FIELDS
                .iter()
                .filter_map(|field| Some(((*field).to_owned(), agent.get(field)?.clone())))
                .collect();
            Value::Object(fields)
        })
        .collect();
    let mut reply = page(args, "agents", &agents, Some(DEFAULT_LIMIT), Value::clone);
    reply["version"] = registry["version"].clone();
    reply
}
