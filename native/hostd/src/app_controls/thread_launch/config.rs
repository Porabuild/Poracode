//! The launch config a host-started thread gets: permission and MCP defaults
//! for the agent in that location, then whatever the caller chose.

use serde_json::{Map, Value, json};

/// What the caller asked for.
pub(super) struct LaunchRequest<'a> {
    pub(super) agent_kind: &'a str,
    pub(super) mode: Option<&'a str>,
    pub(super) unattended: bool,
    /// The config keys that were chosen; they win over every default.
    pub(super) selection: Map<String, Value>,
}

const PERMISSION_KEYS: [&str; 3] = ["approvalPolicy", "approvalsReviewer", "sandboxMode"];

/// The presentation mode and the full launch config.
pub(super) fn launch_defaults(
    statuses: &Value,
    location: &Value,
    settings: &Value,
    plugin_defaults: &[(String, bool)],
    request: &LaunchRequest<'_>,
) -> Result<(String, Value), String> {
    let agent = crate::durable::agent_status(statuses, location, request.agent_kind);
    let mode = match request.mode {
        Some(mode) => mode,
        None if request.unattended => "gui",
        None => composer_mode(agent, settings, request.agent_kind),
    }
    .to_owned();
    let variant = request
        .selection
        .get("runtimeVariant")
        .and_then(Value::as_str);
    let runtime = match variant {
        Some(variant) => Some(
            agent
                .map(|status| &status["runtimeVariants"][variant])
                .filter(|found| {
                    found["presentationMode"] == mode.as_str() && found["installed"] == true
                })
                .ok_or_else(|| {
                    format!(
                        "Runtime {variant} is unavailable for {} in {mode}.",
                        request.agent_kind
                    )
                })?,
        ),
        None => None,
    };
    let mut config = Map::new();
    if agent.is_some() {
        let capabilities = match runtime {
            Some(runtime) => runtime["capabilities"].clone(),
            None => agent.map_or(Value::Null, |status| {
                let base = &status["capabilities"];
                let mut merged = base.as_object().cloned().unwrap_or_default();
                if let Some(own) = base["presentationCapabilities"][mode.as_str()].as_object() {
                    merged.extend(own.clone());
                }
                Value::Object(merged)
            }),
        };
        let explicit = PERMISSION_KEYS
            .iter()
            .any(|key| request.selection.contains_key(*key));
        if !explicit {
            config = if request.unattended {
                crate::durable::unrestricted_from(&capabilities)
            } else {
                declared_permissions(&capabilities)
            };
        }
        mcp_defaults(
            &mut config,
            &capabilities,
            settings,
            plugin_defaults,
            location,
            &mode,
        );
    }
    config.extend(request.selection.clone());
    Ok((mode, Value::Object(config)))
}

/// The last mode used for the agent, then chat where it has one.
fn composer_mode<'a>(agent: Option<&'a Value>, settings: &'a Value, kind: &str) -> &'a str {
    let Some(agent) = agent else { return "gui" };
    let capabilities = &agent["capabilities"];
    let supported: Vec<&str> = match capabilities["presentationModes"].as_array() {
        Some(modes) => modes.iter().filter_map(Value::as_str).collect(),
        None => capabilities["presentationMode"]
            .as_str()
            .into_iter()
            .collect(),
    };
    settings["lastPresentationModeByAgent"][kind]
        .as_str()
        .filter(|last| supported.contains(last))
        .or_else(|| supported.iter().copied().find(|mode| *mode == "gui"))
        .or_else(|| supported.first().copied())
        .unwrap_or("gui")
}

fn declared_permissions(capabilities: &Value) -> Map<String, Value> {
    [
        ("approvalPolicy", "defaultApprovalPolicy"),
        ("approvalsReviewer", "defaultApprovalsReviewer"),
        ("sandboxMode", "defaultSandboxMode"),
    ]
    .into_iter()
    .filter_map(|(key, declared)| {
        let value = capabilities[declared].as_str().filter(|v| !v.is_empty())?;
        Some((key.to_owned(), json!(value)))
    })
    .collect()
}

/// The built-in tools a new thread starts with (`resolveNewThreadMcpConfig`).
fn mcp_defaults(
    config: &mut Map<String, Value>,
    capabilities: &Value,
    settings: &Value,
    plugin_defaults: &[(String, bool)],
    location: &Value,
    mode: &str,
) {
    let fallback = if mode == "gui" { "launch" } else { "none" };
    if capabilities["mcpScope"][mode].as_str().unwrap_or(fallback) == "none" {
        return;
    }
    let wsl = location["kind"] == "wsl";
    for (id, key, available) in [
        ("browser", "browserMcp", true),
        ("crossagents", "crossagentMcp", true),
        ("chrome", "chromeMcp", !wsl),
        ("computer-use", "computerUse", !wsl),
    ] {
        let chosen = plugin_defaults
            .iter()
            .find(|(plugin, _)| plugin == id)
            .map_or(settings["enabledMcpServers"][id] == true, |(_, on)| *on);
        if available && chosen && settings["disabledBuiltInMcpServers"][id] != true {
            config.insert(key.to_owned(), json!(true));
        }
    }
}
