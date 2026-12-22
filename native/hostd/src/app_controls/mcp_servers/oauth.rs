//! OAuth sign-in for a saved server, through the supervisor's flow.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::{Scope, summary};
use crate::app_controls::arg_values::{choice, opt_int, opt_str};
use crate::app_controls::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, tool};

/// Stays under common MCP client tool timeouts; a flow itself lasts 5 minutes.
const MAX_WAIT_SECONDS: u64 = 280;
const DEFAULT_WAIT_SECONDS: u64 = 60;
/// How long a finished sign-in stays readable by a late `wait`.
const SETTLED_RETENTION: Duration = Duration::from_secs(10 * 60);

/// Sign-ins being waited on, by flow id. `None` until the flow ends.
#[derive(Default)]
pub(in crate::app_controls) struct OauthWaits {
    flows: Mutex<HashMap<String, Option<(Instant, Value)>>>,
    settled: Condvar,
}

impl OauthWaits {
    fn finish(&self, flow_id: &str, result: Value) {
        self.flows
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(flow_id.to_owned(), Some((Instant::now(), result)));
        self.settled.notify_all();
    }

    fn result(&self, flow_id: &str, wait: Duration) -> Option<Value> {
        let flows = self.flows.lock().unwrap_or_else(PoisonError::into_inner);
        let (flows, _) = self
            .settled
            .wait_timeout_while(flows, wait, |flows| {
                matches!(flows.get(flow_id), Some(None))
            })
            .unwrap_or_else(PoisonError::into_inner);
        flows
            .get(flow_id)
            .and_then(|flow| flow.as_ref())
            .map(|(_, result)| result.clone())
    }
}

pub(super) fn properties() -> Value {
    json!({
        "action": { "type": "string", "enum": ["begin", "wait", "sign-out"] },
        "id": { "type": "string" },
        "flowId": { "type": "string" },
        "waitSeconds": { "type": "integer", "minimum": 1, "maximum": MAX_WAIT_SECONDS },
    })
}

pub(super) fn spec(schema: Value) -> ToolSpec {
    tool(
        "authenticate_mcp_server",
        "mcp",
        "OAuth sign-in for a saved HTTP/SSE MCP server. action=begin (default) starts sign-in for `id` and returns either authorized or an authorizationUrl plus flowId: give the user that URL to open in their browser, then call again with action=wait and the flowId (waitSeconds, default 60, up to 280) until it reports authorized or an error; pending means keep waiting. action=sign-out forgets the stored OAuth credential for `id` (confirm with the user first). Project scope uses the project's runtime token store (for example its WSL distro). Tokens are never returned.",
        false,
        false,
        schema,
    )
}

impl AppControlsMcpServer {
    pub(super) fn authenticate_mcp_server(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let action = if args["action"].is_null() {
            "begin"
        } else {
            choice(args, "action", &["begin", "wait", "sign-out"])?
        };
        let wait = opt_int(args, "waitSeconds", 1, MAX_WAIT_SECONDS)?;
        let scope = self.scope_arg(args, identity)?;
        if action == "wait" {
            let flow_id = opt_str(args, "flowId")?
                .ok_or_else(|| "action=wait requires the flowId returned by begin.".to_owned())?;
            return Ok(self.wait_for_sign_in(flow_id, wait.unwrap_or(DEFAULT_WAIT_SECONDS)));
        }
        let id = opt_str(args, "id")?
            .ok_or_else(|| format!("action={action} requires the MCP server id."))?;
        let (server, scope): (Value, Scope) = self.locate_mcp_server(id, scope, identity)?;
        if server["transport"]["type"] == "stdio" {
            return Err(
                "OAuth sign-in applies only to HTTP/SSE MCP servers; stdio servers authenticate through their own env or args."
                    .to_owned(),
            );
        }
        let mut payload = self.scope_owner(&scope)?;
        let view = summary(&server, &scope, None);
        if action == "sign-out" {
            payload.insert("url".to_owned(), server["transport"]["url"].clone());
            self.call_supervisor("clearMcpServerOauth", Value::Object(payload))?;
            return Ok(json!({ "signedOut": true, "server": view }));
        }
        payload.insert("server".to_owned(), server);
        let mut result = self.call_supervisor("beginMcpServerOauth", Value::Object(payload))?;
        if result["status"] != "redirect" {
            result["server"] = view;
            return Ok(result);
        }
        // Wait from now, so the flow completes even if the next call is late.
        if let Some(flow_id) = result["flowId"].as_str() {
            self.watch_sign_in(flow_id);
        }
        Ok(json!({
            "status": "redirect",
            "flowId": result["flowId"],
            "authorizationUrl": result["authorizationUrl"],
            "server": view,
            "note": "Give the user the authorizationUrl to open in their browser, then call authenticate_mcp_server with action=wait and this flowId. The sign-in expires after 5 minutes.",
        }))
    }

    /// Starts one wait per flow; later callers share its result.
    fn watch_sign_in(&self, flow_id: &str) {
        {
            let mut flows = self
                .oauth_waits
                .flows
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            flows.retain(|_, flow| {
                flow.as_ref()
                    .is_none_or(|(at, _)| at.elapsed() < SETTLED_RETENTION)
            });
            if flows.contains_key(flow_id) {
                return;
            }
            flows.insert(flow_id.to_owned(), None);
        }
        let native = self.native_supervisor.as_ref().and_then(Weak::upgrade);
        let bridge = self.supervisor_bridge.clone();
        let waits = Arc::clone(&self.oauth_waits);
        let id = flow_id.to_owned();
        let spawned = std::thread::Builder::new()
            .name("mcp-sign-in".to_owned())
            .spawn(move || {
                let result = crate::native_supervisor::dispatch_native_or_bridge(
                    native.as_deref(),
                    bridge.as_deref(),
                    "waitMcpServerOauth",
                    json!({ "flowId": id }),
                )
                .unwrap_or_else(|error| json!({ "status": "error", "message": error.to_string() }));
                waits.finish(&id, result);
            });
        if let Err(error) = spawned {
            self.oauth_waits.finish(
                flow_id,
                json!({ "status": "error", "message": format!("Sign-in failed: {error}") }),
            );
        }
    }

    fn wait_for_sign_in(&self, flow_id: &str, seconds: u64) -> Value {
        self.watch_sign_in(flow_id);
        self.oauth_waits
            .result(flow_id, Duration::from_secs(seconds))
            .unwrap_or_else(|| {
                json!({
                    "status": "pending",
                    "flowId": flow_id,
                    "note": "Still waiting for the user to finish.",
                })
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wait_reports_the_result_once_the_flow_ends() {
        let waits = OauthWaits::default();
        waits
            .flows
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert("flow".to_owned(), None);
        assert_eq!(waits.result("flow", Duration::ZERO), None);
        waits.finish("flow", json!({ "status": "authorized" }));
        assert_eq!(
            waits.result("flow", Duration::ZERO),
            Some(json!({ "status": "authorized" }))
        );
    }
}
