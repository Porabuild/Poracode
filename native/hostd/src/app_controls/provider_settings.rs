//! `manage_model_providers`, `manage_provider_credentials` and
//! `manage_provider_plugins`, through the same supervisor commands as Settings.

#[cfg(test)]
mod tests;

use serde_json::{Map, Value, json};
use url::Url;

use super::arg_values::{agent_env, env_schema, only, opt_str};
use super::{AppControlsMcpServer, ToolSpec, req_str, tool};

const ROUTE_ACTIONS: [&str; 3] = ["list", "save", "remove"];
const ACCOUNT_ACTIONS: [&str; 2] = ["list", "remove"];
const PACKAGE_ACTIONS: [&str; 5] = ["list", "check", "install", "update", "remove"];
const PROTOCOLS: [&str; 3] = [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
];

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let id = json!({ "type": "string", "minLength": 1, "maxLength": 128 });
    let object = |properties: Value| {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action", "agentKind", "env"],
            "properties": properties,
        })
    };
    vec![
        tool(
            "manage_model_providers",
            "providers",
            "List, save, or remove model routes for a provider that supports the app's Model Provider settings. Supply agentKind and env (native or a specific WSL distro). List returns routes, templates, credential presence, and the revision required by save and remove. Save uses create:true for a new route and false to edit. API keys are write-only. Endpoint replies omit query and fragment text. Omit baseURL on an edit to preserve the stored URL and omit apiKey to preserve the key. Change settings only at the user's request.",
            false,
            false,
            object(json!({
                "action": { "type": "string", "enum": ROUTE_ACTIONS },
                "agentKind": text,
                "env": env_schema(),
                "create": { "type": "boolean" },
                "revision": id,
                "providerId": id,
                "apiKey": { "type": "string", "maxLength": 16384, "writeOnly": true },
                "provider": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "name", "protocol", "modelIds"],
                    "properties": {
                        "id": id,
                        "name": { "type": "string", "maxLength": 256 },
                        "baseURL": { "type": "string", "maxLength": 2048 },
                        "protocol": { "type": "string", "enum": PROTOCOLS },
                        "modelIds": {
                            "type": "array",
                            "maxItems": 200,
                            "items": { "type": "string", "minLength": 1, "maxLength": 512 },
                        },
                    },
                },
            })),
        ),
        tool(
            "manage_provider_credentials",
            "providers",
            "List connected upstream accounts or sign out of one for a provider that supports the app's account settings. Supply agentKind and env (native or a WSL distro). List returns account labels and removable IDs. At the user's request, remove uses the exact credentialId from the list.",
            false,
            false,
            object(json!({
                "action": { "type": "string", "enum": ACCOUNT_ACTIONS },
                "agentKind": text,
                "env": env_schema(),
                "credentialId": text,
            })),
        ),
        tool(
            "manage_provider_plugins",
            "providers",
            "Manage the agent's native plugin packages in a specific native or WSL environment. list shows configured packages and check discovers updates. At the user's request, install, update, or remove an exact package target. Use list_plugins for Poracode's own plugins.",
            false,
            false,
            object(json!({
                "action": { "type": "string", "enum": PACKAGE_ACTIONS },
                "agentKind": text,
                "env": env_schema(),
                "target": { "type": "string", "minLength": 1, "maxLength": 512 },
            })),
        ),
    ]
}

impl AppControlsMcpServer {
    pub(super) fn provider_settings_tool(
        &self,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "manage_model_providers" => self.manage_model_providers(args),
            "manage_provider_credentials" => self.manage_provider_credentials(args),
            "manage_provider_plugins" => self.manage_provider_plugins(args),
            _ => return None,
        })
    }

    fn manage_model_providers(&self, args: &Value) -> Result<Value, String> {
        let action = req_str(args, "action")?;
        only(
            args,
            match action {
                "list" => &["action", "agentKind", "env"],
                "save" => &[
                    "action",
                    "agentKind",
                    "env",
                    "create",
                    "revision",
                    "provider",
                    "apiKey",
                ],
                _ => &["action", "agentKind", "env", "revision", "providerId"],
            },
        )?;
        let mut command = provider_target(args)?;
        command.insert("action".to_owned(), json!(action));
        let api_key = opt_str(args, "apiKey")?;
        if action == "save" {
            if api_key.is_some() {
                crate::secret_keyring::SecretKeyring::for_root(self.settings.data_root())
                    .assert_can_persist()?;
            }
            let create = args["create"].as_bool().ok_or("create is required")?;
            let revision = req_str(args, "revision")?;
            let mut provider = args["provider"]
                .as_object()
                .cloned()
                .ok_or("provider is required")?;
            if !provider.contains_key("baseURL") {
                let id = provider.get("id").cloned().unwrap_or_default();
                let base_url = if create {
                    json!("")
                } else {
                    // An edit without a URL keeps the saved one.
                    let mut list = command.clone();
                    list.insert("action".to_owned(), json!("list"));
                    let current =
                        self.call_supervisor("manageModelProviders", Value::Object(list))?;
                    if current["ok"] != true {
                        return Ok(current);
                    }
                    let saved = current["providers"]
                        .as_array()
                        .and_then(|saved| saved.iter().find(|saved| saved["id"] == id))
                        .filter(|_| current["revision"] == revision);
                    match saved {
                        Some(saved) => saved["baseURL"].clone(),
                        None => return Ok(json!({ "ok": false, "reason": "conflict" })),
                    }
                };
                provider.insert("baseURL".to_owned(), base_url);
            }
            command.insert("create".to_owned(), json!(create));
            command.insert("revision".to_owned(), json!(revision));
            command.insert("provider".to_owned(), Value::Object(provider));
            if let Some(api_key) = api_key {
                command.insert("apiKey".to_owned(), json!(api_key));
            }
        } else if action == "remove" {
            for key in ["revision", "providerId"] {
                command.insert(key.to_owned(), json!(req_str(args, key)?));
            }
        }
        let mut result = self
            .call_supervisor("manageModelProviders", Value::Object(command))
            .map_err(|error| {
                if api_key.is_some() {
                    "Model provider save could not be confirmed. List the routes and credential status before retrying."
                        .to_owned()
                } else {
                    error
                }
            })?;
        if result["ok"] != true {
            return Ok(result);
        }
        for list in ["catalog", "providers"] {
            for entry in result[list].as_array_mut().into_iter().flatten() {
                entry["baseURL"] = json!(public_base_url(&entry["baseURL"]));
            }
        }
        if action != "list" {
            self.refresh_provider(args, &mut result);
        }
        Ok(result)
    }

    fn manage_provider_credentials(&self, args: &Value) -> Result<Value, String> {
        let action = req_str(args, "action")?;
        let fields = ["action", "agentKind", "env", "credentialId"];
        only(
            args,
            if action == "list" {
                &fields[..3]
            } else {
                &fields
            },
        )?;
        let mut command = provider_target(args)?;
        command.insert("action".to_owned(), json!(action));
        if action == "remove" {
            command.insert(
                "credentialId".to_owned(),
                json!(req_str(args, "credentialId")?),
            );
        }
        let result = self.call_supervisor("manageAgentCredentials", Value::Object(command))?;
        let providers = result["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|provider| public_fields(provider, &["id", "label", "detail"]))
            .collect::<Vec<_>>();
        let mut reply = json!({ "providers": providers });
        if action == "remove" {
            self.refresh_provider(args, &mut reply);
        }
        Ok(reply)
    }

    fn manage_provider_plugins(&self, args: &Value) -> Result<Value, String> {
        let action = req_str(args, "action")?;
        only(args, &["action", "agentKind", "env", "target"])?;
        let mut command = provider_target(args)?;
        command.insert("action".to_owned(), json!(action));
        let target = opt_str(args, "target")?;
        if target.is_none() && !matches!(action, "list" | "check") {
            return Err("target is required".to_owned());
        }
        if let Some(target) = target {
            command.insert("target".to_owned(), json!(target));
        }
        let result = self.call_supervisor("manageAgentPlugins", Value::Object(command))?;
        let fields = [
            "target", "id", "version", "status", "outdated", "server", "terminal",
        ];
        let packages: Vec<Value> = result["packages"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|package| public_fields(package, &fields))
            .collect();
        Ok(json!({ "packages": packages }))
    }

    /// Rediscover the changed provider. A failure is reported beside the
    /// change, which has already happened.
    fn refresh_provider(&self, args: &Value, reply: &mut Value) {
        let env = &args["env"];
        let distros: Vec<&Value> = (env["kind"] == "wsl")
            .then(|| &env["distro"])
            .into_iter()
            .collect();
        let refreshed = self.call_supervisor(
            "refreshAgentStatuses",
            json!({
                "wslDistros": distros,
                "scope": { "agentKinds": [args["agentKind"]], "envs": [env] },
            }),
        );
        if refreshed.is_err() {
            reply["refreshWarning"] = json!(
                "Settings changed. Use list_installed_agents with refresh:true to refresh discovery."
            );
        }
    }
}

fn provider_target(args: &Value) -> Result<Map<String, Value>, String> {
    Ok(Map::from_iter([
        ("agentKind".to_owned(), json!(req_str(args, "agentKind")?)),
        ("env".to_owned(), agent_env(&args["env"], "env")?),
    ]))
}

fn public_fields(value: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|field| Some(((*field).to_owned(), value.get(field)?.clone())))
            .collect(),
    )
}

/// An endpoint without its userinfo, query and fragment.
fn public_base_url(value: &Value) -> String {
    let Some(mut url) = value.as_str().and_then(|value| Url::parse(value).ok()) else {
        return String::new();
    };
    if !matches!(url.scheme(), "http" | "https") {
        return String::new();
    }
    // Both only fail for schemes that cannot hold userinfo.
    if url.set_username("").is_err() || url.set_password(None).is_err() {
        return String::new();
    }
    url.set_query(None);
    url.set_fragment(None);
    url.to_string()
}
