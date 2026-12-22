//! `manage_provider_auth`: sign-in status, sign-in and sign-out through the
//! same supervisor commands as Settings.

#[cfg(test)]
mod tests;

use serde_json::{Map, Value, json};

use super::arg_values::{agent_env, env_schema, only, opt_str};
use super::{AppControlsMcpServer, ToolSpec, req_str, tool};

const ACTIONS: [&str; 3] = ["status", "sign_in", "sign_out"];
/// The login fields a runtime variant replaces.
const LOGIN_FIELDS: [&str; 4] = [
    "loginCommand",
    "authMethods",
    "preferTerminalLogin",
    "authLogoutSupported",
];

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    vec![tool(
        "manage_provider_auth",
        "providers",
        "Inspect sign-in methods and authentication status for a provider in its native or WSL environment. status returns method IDs, terminal availability and sign-out support. At the user's request, sign_in uses a provider-owned method. Set terminal:true to use an available private desktop login panel. Submit passwords and codes in that panel. sign_out signs the provider out of the selected environment. Set runtime for a named provider runtime.",
        false,
        false,
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["action", "agentKind", "env"],
            "properties": {
                "action": { "type": "string", "enum": ACTIONS },
                "agentKind": text,
                "env": env_schema(),
                "runtime": text,
                "methodId": text,
                "terminal": { "type": "boolean" },
            },
        }),
    )]
}

impl AppControlsMcpServer {
    pub(super) fn provider_auth_tool(
        &self,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, String>> {
        (name == "manage_provider_auth").then(|| self.manage_provider_auth(args))
    }

    fn manage_provider_auth(&self, args: &Value) -> Result<Value, String> {
        let action = req_str(args, "action")?;
        let sign_in = [
            "action",
            "agentKind",
            "env",
            "runtime",
            "methodId",
            "terminal",
        ];
        only(
            args,
            if action == "sign_in" {
                &sign_in
            } else {
                &sign_in[..4]
            },
        )?;
        let agent_kind = req_str(args, "agentKind")?;
        let env = agent_env(&args["env"], "env")?;
        let runtime = opt_str(args, "runtime")?;
        let status = self.provider_status(agent_kind, &env, runtime)?;
        if action == "status" {
            return Ok(public_status(&status));
        }
        let mut target = json!({ "agentKind": agent_kind });
        if env["kind"] == "wsl" {
            target["envKind"] = json!("wsl");
            target["wslDistro"] = env["distro"].clone();
        } else {
            target["envKind"] = json!(if cfg!(windows) { "windows" } else { "posix" });
        }
        if action == "sign_out" {
            if status["authLogoutSupported"] != true {
                return Err(
                    "This provider does not support sign-out in this environment.".to_owned(),
                );
            }
            self.call_supervisor("logoutAcpAgent", target)?;
            return Ok(json!({ "loggedOut": true }));
        }
        let method_id = opt_str(args, "methodId")?;
        let terminal = args["terminal"].as_bool();
        let Some(method_id) = sign_in_method(&status, method_id, terminal == Some(true))? else {
            let mut input = json!({ "agentKind": agent_kind, "env": env });
            for (key, value) in [("runtime", runtime), ("methodId", method_id)] {
                if let Some(value) = value {
                    input[key] = json!(value);
                }
            }
            if let Some(terminal) = terminal {
                input["terminal"] = json!(terminal);
            }
            return self.open_provider_login(input);
        };
        target["methodId"] = json!(method_id);
        self.call_supervisor("authenticateAcpAgent", target)
            .map_err(|_| {
                "Provider sign-in was not confirmed. Check provider auth status before retrying."
                    .to_owned()
            })?;
        Ok(json!({ "authenticated": true }))
    }

    /// The discovered status of one installed provider, with a named runtime's
    /// own login fields when asked for.
    fn provider_status(
        &self,
        agent_kind: &str,
        env: &Value,
        runtime: Option<&str>,
    ) -> Result<Value, String> {
        let wsl = env["kind"] == "wsl";
        let distros: Vec<&Value> = wsl.then(|| &env["distro"]).into_iter().collect();
        let response = self.call_supervisor(
            "refreshAgentStatuses",
            json!({
                "wslDistros": distros,
                "scope": { "agentKinds": [agent_kind], "envs": [env] },
            }),
        )?;
        let status = response[if wsl { "wsl" } else { "windows" }]
            .as_array()
            .into_iter()
            .flatten()
            .find(|status| {
                status["kind"] == agent_kind
                    && if wsl {
                        status["envDistro"] == env["distro"]
                    } else {
                        status["envKind"] != "wsl"
                    }
            })
            .filter(|status| status["installed"] == true)
            .ok_or("Provider is not installed in this environment.")?;
        match runtime {
            Some(runtime) => runtime_status(status, runtime),
            None => Ok(status.clone()),
        }
    }

    fn open_provider_login(&self, input: Value) -> Result<Value, String> {
        let desktop = self
            .desktop
            .as_ref()
            .ok_or("Terminal sign-in requires the owning desktop window.")?;
        let reply = desktop.send("provider-login", json!({ "version": 1, "input": input }))?;
        if reply["type"] == "not-started" {
            return Err(reply["message"]
                .as_str()
                .unwrap_or("The desktop did not open the sign-in panel.")
                .to_owned());
        }
        let opened = reply["opened"]
            .as_bool()
            .ok_or("The desktop did not confirm the sign-in panel.")?;
        Ok(json!({ "opened": opened, "interaction": "desktop" }))
    }
}

/// `selectProviderAuthStatus`: a runtime keeps the provider's login only when it
/// signs in the same way.
fn runtime_status(status: &Value, runtime: &str) -> Result<Value, String> {
    let variant = &status["runtimeVariants"][runtime];
    if variant["installed"] != true {
        return Err("The selected provider runtime is unavailable.".to_owned());
    }
    let mut selected: Map<String, Value> = status.as_object().cloned().unwrap_or_default();
    for field in LOGIN_FIELDS {
        selected.remove(field);
    }
    selected.insert("authState".to_owned(), variant["authState"].clone());
    if variant["authUsesProviderLogin"] == true {
        let own = LOGIN_FIELDS.iter().any(|field| !variant[*field].is_null());
        let login = if own { variant } else { status };
        for field in LOGIN_FIELDS {
            if !login[field].is_null() {
                selected.insert(field.to_owned(), login[field].clone());
            }
        }
    } else if let Some(methods) = variant["authMethods"].as_array() {
        let keys: Vec<&Value> = methods
            .iter()
            .filter(|method| method["type"] == "env_var")
            .collect();
        selected.insert("authMethods".to_owned(), json!(keys));
    }
    Ok(Value::Object(selected))
}

fn public_status(status: &Value) -> Value {
    let methods: Vec<Value> = status["authMethods"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|method| {
            let kind = method["type"].as_str().unwrap_or("agent");
            let mut public = json!({ "id": method["id"], "name": method["name"], "type": kind });
            if kind == "env_var" {
                public["variables"] = method["vars"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|variable| variable["name"].clone())
                    .collect();
            }
            public
        })
        .collect();
    let runtimes: Vec<&String> = status["runtimeVariants"]
        .as_object()
        .into_iter()
        .flat_map(Map::keys)
        .collect();
    json!({
        "authState": status["authState"],
        "terminalLogin": status["loginCommand"].is_string(),
        "terminalPreferred": status["preferTerminalLogin"] == true,
        "signOutSupported": status["authLogoutSupported"] == true,
        "runtimes": runtimes,
        "methods": methods,
    })
}

/// `selectProviderSignIn`: the method to authenticate with, or `None` for the
/// desktop's terminal panel.
fn sign_in_method<'a>(
    status: &'a Value,
    method_id: Option<&str>,
    terminal: bool,
) -> Result<Option<&'a str>, String> {
    let methods: &[Value] = status["authMethods"].as_array().map_or(&[], Vec::as_slice);
    let has_terminal_login = status["loginCommand"].is_string();
    let open_terminal = || {
        has_terminal_login
            .then_some(None)
            .ok_or_else(|| "This provider has no terminal sign-in for this environment.".to_owned())
    };
    if terminal && method_id.is_none() {
        return open_terminal();
    }
    let choose = "Choose a sign-in method from provider auth status.";
    let method = match method_id {
        Some(id) => Some(
            methods
                .iter()
                .find(|method| method["id"] == id)
                .ok_or(choose)?,
        ),
        None => methods.first().filter(|_| methods.len() == 1),
    };
    let kind = method.and_then(|method| method["type"].as_str());
    if terminal && kind != Some("terminal") {
        return Err(
            "Choose an advertised terminal method or omit methodId for terminal sign-in."
                .to_owned(),
        );
    }
    if kind == Some("env_var") {
        return Err(
            "Enter this method's environment credentials in the provider settings.".to_owned(),
        );
    }
    if status["preferTerminalLogin"] == true && has_terminal_login {
        return Ok(None);
    }
    if method.is_none() && methods.len() > 1 {
        return Err(choose.to_owned());
    }
    match method {
        Some(method) if kind != Some("terminal") => method["id"]
            .as_str()
            .map(Some)
            .ok_or_else(|| choose.to_owned()),
        _ => open_terminal(),
    }
}
