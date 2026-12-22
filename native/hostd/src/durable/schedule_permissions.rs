//! The most permissive posture an agent advertises, from its status rows.
//! Mirrors `resolveUnrestrictedPermissionConfig` in
//! `src/shared/agents/unrestrictedPermissions.ts`.

use serde_json::{Map, Value, json};

/// The config keys that stop a GUI run from asking for approval. Empty when the
/// agent is unknown or advertises none; an error when the saved runtime is gone.
pub(super) fn unrestricted_permissions(
    statuses: &Value,
    agent_kind: &str,
    location: &Value,
    runtime_variant: Option<&str>,
) -> Result<Map<String, Value>, String> {
    let agent = agent_status(statuses, location, agent_kind);
    let capabilities = match runtime_variant {
        Some(variant) => agent
            .map(|status| &status["runtimeVariants"][variant])
            .filter(|found| found["presentationMode"] == "gui" && found["installed"] == true)
            .map(|found| found["capabilities"].clone())
            .ok_or_else(|| format!("Runtime {variant} is unavailable for {agent_kind} in gui."))?,
        None => agent.map_or(Value::Null, |status| {
            let base = &status["capabilities"];
            let mut merged = base.as_object().cloned().unwrap_or_default();
            if let Some(gui) = base["presentationCapabilities"]["gui"].as_object() {
                merged.extend(gui.clone());
            }
            Value::Object(merged)
        }),
    };
    Ok(unrestricted_from(&capabilities))
}

/// The most permissive posture that `capabilities` advertises.
pub(crate) fn unrestricted_from(capabilities: &Value) -> Map<String, Value> {
    let declared = &capabilities["bypassPermissions"];
    let approval = choose(
        &capabilities["approvalPolicies"],
        declared["approvalPolicy"].as_str(),
        &["bypassPermissions", "yolo", "never", "dontAsk"],
        declared["preferDeclaredApprovalPolicy"] == true,
    );
    let sandbox = choose(
        &capabilities["sandboxModes"],
        declared["sandboxMode"].as_str(),
        &["danger-full-access", "yolo"],
        false,
    );
    [("approvalPolicy", approval), ("sandboxMode", sandbox)]
        .into_iter()
        .filter_map(|(key, value)| Some((key.to_owned(), json!(value?))))
        .collect()
}

/// The status row of `agent_kind` in the environment `location` runs in.
pub(crate) fn agent_status<'a>(
    statuses: &'a Value,
    location: &Value,
    agent_kind: &str,
) -> Option<&'a Value> {
    project_statuses(statuses, location)
        .into_iter()
        .find(|status| status["kind"] == agent_kind)
}

/// Whether the agent is installed and signed in for native chat here.
pub(super) fn can_run_gui(
    statuses: &Value,
    agent_kind: &str,
    location: &Value,
    runtime_variant: Option<&str>,
) -> bool {
    let Some(agent) = project_statuses(statuses, location)
        .into_iter()
        .find(|status| status["kind"] == agent_kind)
    else {
        return false;
    };
    let (status, capabilities, auth) = match runtime_variant {
        Some(variant) => {
            let found = &agent["runtimeVariants"][variant];
            if found["presentationMode"] != "gui" {
                return false;
            }
            (found, &found["capabilities"], &found["authState"])
        }
        None => {
            let gui_auth = &agent["presentationAuthStates"]["gui"];
            let auth = if gui_auth.is_null() {
                &agent["authState"]
            } else {
                gui_auth
            };
            (agent, &agent["capabilities"], auth)
        }
    };
    let has_gui = match capabilities["presentationModes"].as_array() {
        Some(modes) => modes.iter().any(|mode| mode == "gui"),
        None => capabilities["presentationMode"] == "gui",
    };
    status["installed"] == true && auth != "missing" && has_gui
}

/// The status rows for the environment `location` runs in.
fn project_statuses<'a>(statuses: &'a Value, location: &Value) -> Vec<&'a Value> {
    let rows = |key: &str| statuses[key].as_array().into_iter().flatten();
    if location["kind"] != "wsl" {
        return rows("windows").collect();
    }
    let exact: Vec<_> = rows("wsl")
        .filter(|status| status["envDistro"] == location["distro"])
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    rows("wsl")
        .filter(|status| status["envDistro"].is_null())
        .collect()
}

/// A candidate counts only when the agent lists it among `options`.
fn choose<'a>(
    options: &'a Value,
    declared: Option<&'a str>,
    preferred: &[&'a str],
    prefer_declared: bool,
) -> Option<&'a str> {
    let options = options.as_array().map_or(&[][..], Vec::as_slice);
    let listed = |id: &str| options.iter().any(|option| option["id"] == id);
    let declared = declared.filter(|id| options.is_empty() || listed(id));
    if prefer_declared {
        return declared;
    }
    preferred.iter().copied().find(|id| listed(id)).or(declared)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(ids: &[&str]) -> Value {
        ids.iter().map(|id| json!({ "id": id })).collect()
    }

    fn resolve(capabilities: Value, variant: Option<&str>) -> Result<Value, String> {
        let statuses = json!({
            "windows": [{ "kind": "agent", "capabilities": capabilities }],
            "wsl": [],
        });
        let location = json!({ "kind": "posix", "path": "/p" });
        unrestricted_permissions(&statuses, "agent", &location, variant).map(Value::Object)
    }

    #[test]
    fn the_strongest_advertised_posture_is_chosen() {
        assert_eq!(
            resolve(
                json!({
                    "approvalPolicies": options(&["default", "never"]),
                    "sandboxModes": options(&["read-only", "danger-full-access"]),
                }),
                None
            ),
            Ok(json!({ "approvalPolicy": "never", "sandboxMode": "danger-full-access" }))
        );
        // The GUI runtime's own policies replace the shared ones.
        assert_eq!(
            resolve(
                json!({
                    "approvalPolicies": options(&["yolo"]),
                    "presentationCapabilities": {
                        "gui": { "approvalPolicies": options(&["ask", "auto"]),
                                 "bypassPermissions": { "approvalPolicy": "auto" } }
                    },
                }),
                None
            ),
            Ok(json!({ "approvalPolicy": "auto" }))
        );
        assert_eq!(
            resolve(
                json!({
                    "approvalPolicies": options(&["yolo", "auto"]),
                    "bypassPermissions": { "approvalPolicy": "auto",
                                           "preferDeclaredApprovalPolicy": true },
                }),
                None
            ),
            Ok(json!({ "approvalPolicy": "auto" }))
        );
    }

    #[test]
    fn unknown_agents_keep_their_defaults_but_a_missing_runtime_fails() {
        let location = json!({ "kind": "posix", "path": "/p" });
        assert!(
            unrestricted_permissions(&Value::Null, "agent", &location, None)
                .is_ok_and(|config| config.is_empty())
        );
        assert!(unrestricted_permissions(&Value::Null, "agent", &location, Some("sdk")).is_err());
        assert!(resolve(json!({}), Some("sdk")).is_err());
    }
}
