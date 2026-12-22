//! Import of MCP servers configured in other agents and editors.

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{Scope, check_name, parse, summary};
use crate::app_controls::arg_values::{only, opt_choice, opt_str};
use crate::app_controls::{
    AppControlsMcpServer, McpThreadIdentity, ToolSpec, redact_mcp_server, req_str, tool,
};

const SOURCES: [&str; 3] = ["user", "wsl-user", "workspace"];

pub(super) fn specs() -> [ToolSpec; 2] {
    let text = json!({ "type": "string", "minLength": 1 });
    let source = json!({ "type": "string", "enum": SOURCES, "default": "user" });
    [
        tool(
            "discover_mcp_servers",
            "mcp",
            "Read import candidates from external agent and editor MCP configuration. Choose user, workspace, or wsl-user sourceScope. For workspace or WSL, supply sourceProjectId or use the calling project. Credentials are redacted and unsupported entries carry a reason. Use a candidateId and reviewDigest with import_mcp_server.",
            true,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": { "sourceScope": source, "sourceProjectId": text },
            }),
        ),
        tool(
            "import_mcp_server",
            "mcp",
            "Import a reviewed external MCP server from discover_mcp_servers into global settings or a project. Pass the same sourceScope and sourceProjectId, plus candidateId and reviewDigest. A name override can resolve conflicts. Requires user authorization. Sign in separately if needed and reopen the thread to pick up the new server.",
            false,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["candidateId", "reviewDigest"],
                "properties": {
                    "sourceScope": source,
                    "sourceProjectId": text,
                    "candidateId": text,
                    "reviewDigest": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
                    "name": text,
                    "scope": { "type": "string", "enum": ["global", "project"] },
                    "projectId": text,
                },
            }),
        ),
    ]
}

/// Ties an import to the definition the caller was shown.
fn review_digest(candidate: &Value) -> String {
    Sha256::digest(candidate.to_string().as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn candidate_view(candidate: &Value) -> Value {
    let mut view = Map::new();
    view.insert("candidateId".to_owned(), candidate["id"].clone());
    match candidate.get("unsupportedReason") {
        Some(reason) => view.insert("unsupportedReason".to_owned(), reason.clone()),
        None => view.insert("reviewDigest".to_owned(), json!(review_digest(candidate))),
    };
    for key in ["name", "enabled", "timeoutMs"] {
        view.insert(key.to_owned(), candidate[key].clone());
    }
    view.insert(
        "transport".to_owned(),
        redact_mcp_server(candidate)["transport"].clone(),
    );
    Value::Object(view)
}

impl AppControlsMcpServer {
    fn external_mcp_groups(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Vec<Value>, String> {
        let source = opt_choice(args, "sourceScope", &SOURCES)?.unwrap_or("user");
        let project_id = opt_str(args, "sourceProjectId")?;
        let payload = if source == "user" {
            if project_id.is_some() {
                return Err("sourceProjectId applies to workspace and wsl-user.".to_owned());
            }
            json!({ "sourceScope": source })
        } else {
            let scope = match project_id {
                Some(id) => self.project_scope(id)?,
                None => self.required_project(identity)?,
            };
            let location = self
                .scope_owner(&scope)?
                .remove("projectLocation")
                .ok_or_else(|| "The selected source has no project location.".to_owned())?;
            if source == "workspace" {
                json!({ "sourceScope": source, "projectLocation": location })
            } else if location["kind"] == "wsl" {
                json!({ "sourceScope": source, "distro": location["distro"] })
            } else {
                return Err("wsl-user needs a project in the target distro.".to_owned());
            }
        };
        let mut result = self.call_supervisor("discoverExternalMcpServers", payload)?;
        Ok(result["groups"]
            .as_array_mut()
            .map(std::mem::take)
            .unwrap_or_default())
    }

    pub(super) fn discover_mcp_servers(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        only(args, &["sourceScope", "sourceProjectId"])?;
        let mut groups = self.external_mcp_groups(args, identity)?;
        for group in &mut groups {
            if let Some(servers) = group["servers"].as_array_mut() {
                for server in servers {
                    *server = candidate_view(server);
                }
            }
        }
        Ok(json!({ "groups": groups }))
    }

    pub(super) fn import_mcp_server(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        only(
            args,
            &[
                "sourceScope",
                "sourceProjectId",
                "candidateId",
                "reviewDigest",
                "name",
                "scope",
                "projectId",
            ],
        )?;
        let id = req_str(args, "candidateId")?;
        let digest = req_str(args, "reviewDigest")?;
        let name = opt_str(args, "name")?;
        let scope = self.scope_arg(args, identity)?.unwrap_or(Scope::Global);
        let candidate = self
            .external_mcp_groups(args, identity)?
            .iter()
            .filter_map(|group| group["servers"].as_array())
            .flatten()
            .find(|candidate| candidate["id"] == id)
            .filter(|candidate| {
                candidate.get("unsupportedReason").is_none() && review_digest(candidate) == digest
            })
            .cloned()
            .ok_or_else(|| {
                "The candidate is unavailable or has changed. Call discover_mcp_servers again."
                    .to_owned()
            })?;
        let name = name.or_else(|| candidate["name"].as_str()).unwrap_or("");
        check_name(name).map_err(|_| {
            "Choose a valid MCP server name that is not reserved by a built-in server.".to_owned()
        })?;
        let server = parse(&json!({
            "id": Uuid::new_v4().to_string(),
            "name": name,
            "enabled": candidate["enabled"],
            "timeoutMs": candidate["timeoutMs"],
            "transport": candidate["transport"],
        }))?;
        self.insert_mcp_server(&scope, &server)?;
        Ok(json!({ "imported": true, "server": summary(&server, &scope, None) }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_are_redacted_and_only_supported_ones_can_be_reviewed() {
        let mut candidate = json!({ "id": "external-1", "name": "docs", "enabled": true,
            "timeoutMs": 1000, "transport": { "type": "http", "url": "https://example.test/",
                "headers": { "X-Key": "candidate-secret" } } });
        let view = candidate_view(&candidate);
        assert_eq!(view["reviewDigest"], review_digest(&candidate));
        assert!(!view.to_string().contains("candidate-secret"), "{view}");
        candidate["unsupportedReason"] = json!("authentication");
        let view = candidate_view(&candidate);
        assert!(view.get("reviewDigest").is_none());
        assert_eq!(view["unsupportedReason"], "authentication");
    }
}
