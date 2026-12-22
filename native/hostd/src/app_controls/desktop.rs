//! Tools only the owning desktop can serve: the update check and local ports.
//! The desktop does the work and rechecks it, as for its own UI.

#[cfg(test)]
mod tests;

use std::sync::Arc;

use serde_json::{Value, json};

use super::arg_values::{only, opt_choice, opt_int, opt_str, page};
use super::{AppControlsMcpServer, ToolSpec, req_str, tool};
use crate::desktop_ipc::protocol::NativeRequestManager;
use crate::desktop_ipc::service_rpc::EmbeddedServiceSupport;

const PORT_TARGETS: [&str; 2] = ["app", "system"];
const DEFAULT_LIMIT: u64 = 30;
const NO_DESKTOP_PORTS: &str = "Local port controls require the owning desktop.";

type Request = dyn Fn(&str, Value) -> Result<Value, String> + Send + Sync;
type UpdateStatus = dyn Fn() -> Option<Value> + Send + Sync;

/// What a desktop host adds. The headless server has none.
pub(super) struct DesktopLink {
    request: Box<Request>,
    update_status: Box<UpdateStatus>,
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let port = json!({ "type": "integer", "minimum": 1, "maximum": 65_535 });
    let object = |required: &[&str], properties: Value| {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let spec = |name, description, read_only, schema| {
        tool(name, "settings", description, read_only, false, schema)
    };
    vec![
        spec(
            "check_for_update",
            "Trigger the desktop app's read-only update check and report the current version plus the most recent known update status. Does not download or install anything. Reports not-supported on a headless server or in dev.",
            false,
            object(&[], json!({})),
        ),
        spec(
            "list_local_ports",
            "List listening TCP sockets on this Poracode desktop, including the address, PID, process identity, URL and canClose. Filter by port for a specific dev server. Pass nextOffset as offset for the next page.",
            true,
            object(
                &[],
                json!({
                    "port": port,
                    "offset": { "type": "integer", "minimum": 0, "default": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": DEFAULT_LIMIT },
                }),
            ),
        ),
        spec(
            "open_local_port",
            "Open the address and port of a current listener from list_local_ports. target defaults to the Poracode browser. Use system for the default OS browser.",
            false,
            object(
                &["port", "address"],
                json!({
                    "port": port,
                    "address": text,
                    "target": { "type": "string", "enum": PORT_TARGETS, "default": "app" },
                }),
            ),
        ),
        spec(
            "close_local_port",
            "Stop the process that owns an exact listener on this Poracode desktop. Only call at the user's request. Pass port, address, pid and processStartedAt from a current list_local_ports row with canClose:true. The desktop rechecks ownership and reports closed only after that listener disappears. Closing can stop the process's other listeners.",
            false,
            object(
                &["port", "address", "pid", "processStartedAt"],
                json!({
                    "port": port,
                    "address": text,
                    "pid": { "type": "integer", "minimum": 5 },
                    "processStartedAt": text,
                }),
            ),
        ),
    ]
}

impl AppControlsMcpServer {
    /// Connects the tools that the desktop shell serves.
    pub fn with_desktop(
        mut self,
        requests: &Arc<NativeRequestManager>,
        support: &Arc<EmbeddedServiceSupport>,
    ) -> Self {
        let requests = Arc::downgrade(requests);
        let support = Arc::downgrade(support);
        self.desktop = Some(DesktopLink {
            request: Box::new(move |operation, payload| {
                requests
                    .upgrade()
                    .ok_or("The desktop is shutting down.")?
                    .request_operation(operation, payload)
                    .map_err(|error| error.to_string())
            }),
            update_status: Box::new(move || support.upgrade()?.update_status()),
        });
        self
    }

    pub(super) fn desktop_tool(&self, name: &str, args: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "check_for_update" => self.check_for_update(args),
            "list_local_ports" => self.list_local_ports(args),
            "open_local_port" => self.open_local_port(args),
            "close_local_port" => self.close_local_port(args),
            _ => return None,
        })
    }

    fn check_for_update(&self, args: &Value) -> Result<Value, String> {
        only(args, &[])?;
        let Some(desktop) = &self.desktop else {
            return Ok(json!({
                "supported": false,
                "currentVersion": self.app_version,
                "note": "Update checks are not available on the headless server; update the host from the desktop app.",
            }));
        };
        (desktop.request)("check-for-update", json!({}))?;
        let mut reply = json!({ "supported": true, "currentVersion": self.app_version });
        if let Some(status) = (desktop.update_status)()
            && let Some(kind) = status["type"].as_str()
        {
            reply["status"] = json!(kind);
            if matches!(kind, "update-available" | "downloaded") && status["version"].is_string() {
                reply["availableVersion"] = status["version"].clone();
            }
        }
        Ok(reply)
    }

    fn local_ports(&self, command: Value) -> Result<Value, String> {
        let desktop = self.desktop.as_ref().ok_or(NO_DESKTOP_PORTS)?;
        (desktop.request)("local-ports", json!({ "version": 1, "command": command }))
    }

    fn list_local_ports(&self, args: &Value) -> Result<Value, String> {
        only(args, &["port", "offset", "limit"])?;
        let port = opt_int(args, "port", 1, 65_535)?;
        let result = self.local_ports(json!({ "action": "list" }))?;
        let rows = result["ports"]
            .as_array()
            .ok_or("The desktop did not return a port snapshot.")?
            .iter()
            .filter(|row| port.is_none_or(|port| row["port"] == port))
            .cloned()
            .collect();
        page(args, "ports", rows, DEFAULT_LIMIT)
    }

    fn open_local_port(&self, args: &Value) -> Result<Value, String> {
        only(args, &["port", "address", "target"])?;
        self.local_ports(json!({
            "action": "open",
            "port": required_port(args)?,
            "address": req_str(args, "address")?,
            "target": opt_choice(args, "target", &PORT_TARGETS)?.unwrap_or("app"),
        }))
    }

    fn close_local_port(&self, args: &Value) -> Result<Value, String> {
        only(args, &["port", "address", "pid", "processStartedAt"])?;
        let pid = opt_int(args, "pid", 5, u64::from(u32::MAX))?.ok_or("pid is required")?;
        let started = opt_str(args, "processStartedAt")?.ok_or("processStartedAt is required")?;
        let result = self.local_ports(json!({
            "action": "close",
            "port": required_port(args)?,
            "address": req_str(args, "address")?,
            "pid": pid,
            "processStartedAt": started,
        }))?;
        let closed = result["closed"]
            .as_bool()
            .ok_or("The desktop did not confirm a close result.")?;
        Ok(json!({ "closed": closed }))
    }
}

fn required_port(args: &Value) -> Result<u64, String> {
    opt_int(args, "port", 1, 65_535)?.ok_or_else(|| "port is required".to_owned())
}
