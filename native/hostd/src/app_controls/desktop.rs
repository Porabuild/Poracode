//! Tools only the owning desktop can serve: the update check, local ports,
//! focusing a thread and OS notifications. The desktop does the work and
//! rechecks it, as for its own UI.

#[cfg(test)]
mod tests;

use std::sync::Arc;

use serde_json::{Value, json};

use super::arg_values::page;
use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, tool};
use crate::desktop_ipc::protocol::NativeRequestManager;
use crate::desktop_ipc::service_rpc::EmbeddedServiceSupport;

const PORT_TARGETS: [&str; 2] = ["app", "system"];
const DEFAULT_LIMIT: u64 = 30;
const NO_DESKTOP_PORTS: &str = "Local port controls require the owning desktop.";
const NO_DESKTOP_WINDOW: &str = "No Poracode UI is connected, so the thread could not be opened.";
const NO_DESKTOP_NOTIFICATION: &str =
    "No Poracode desktop app is connected, so no OS notification could be shown.";
const NOTIFICATION_NOT_SHOWN: &str = "The operating system did not show the notification.";

type Request = dyn Fn(&str, Value) -> Result<Value, String> + Send + Sync;
type UpdateStatus = dyn Fn() -> Option<Value> + Send + Sync;

/// What a desktop host adds. The headless server has none.
pub(super) struct DesktopLink {
    request: Box<Request>,
    update_status: Box<UpdateStatus>,
}

impl DesktopLink {
    pub(super) fn send(&self, operation: &str, payload: Value) -> Result<Value, String> {
        (self.request)(operation, payload)
    }

    #[cfg(test)]
    pub(super) fn answering(
        request: impl Fn(&str, Value) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            request: Box::new(request),
            update_status: Box::new(|| None),
        }
    }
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
        tool(
            "open_thread",
            "threads",
            "Open and focus a thread in the Poracode UI for the user.",
            false,
            false,
            object(&["threadId"], json!({ "threadId": text })),
        ),
        spec(
            "notify_user",
            "Show the user a native OS notification (e.g. to flag that a long task needs their attention). Clicking it focuses the app on the calling thread. Desktop-only: on a headless server the response reports that nothing was shown.",
            false,
            object(
                &["title"],
                json!({
                    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "body": { "type": "string", "minLength": 1, "maxLength": 2000 },
                }),
            ),
        ),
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
                    "pid": { "type": "integer", "minimum": 5, "maximum": u32::MAX },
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

    pub(super) fn desktop_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "open_thread" => self.open_thread(args),
            "notify_user" => self.notify_user(args, identity),
            "check_for_update" => self.check_for_update(),
            "list_local_ports" => self.list_local_ports(args),
            "open_local_port" => self.open_local_port(args),
            "close_local_port" => self.close_local_port(args),
            _ => return None,
        })
    }

    /// `opened` is true only once the desktop says it focused the thread.
    fn open_thread(&self, args: &Value) -> Result<Value, String> {
        let id = args["threadId"].as_str().ok_or("threadId is required")?;
        self.require_thread(id)?;
        let note = match &self.desktop {
            None => NO_DESKTOP_WINDOW.to_owned(),
            Some(desktop) => match desktop.send("open-thread", json!({ "threadId": id })) {
                Ok(Value::Bool(true)) => {
                    return Ok(json!({ "threadId": id, "opened": true }));
                }
                Ok(_) => "The desktop did not open the thread.".to_owned(),
                Err(error) => format!("The desktop did not open the thread: {error}"),
            },
        };
        Ok(json!({ "threadId": id, "opened": false, "note": note }))
    }

    fn notify_user(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let title = args["title"].as_str().map_or("", str::trim);
        if title.is_empty() {
            return Err("title must not be blank.".to_owned());
        }
        let body = args["body"].as_str().map_or("", str::trim);
        let note = match &self.desktop {
            None => NO_DESKTOP_NOTIFICATION.to_owned(),
            Some(desktop) => {
                let payload = json!({
                    "title": title,
                    "body": body,
                    "threadId": identity.thread_id.as_deref().unwrap_or_default(),
                });
                match desktop.send("notify-user", payload) {
                    Ok(Value::Bool(true)) => return Ok(json!({ "delivered": true })),
                    Ok(_) => NOTIFICATION_NOT_SHOWN.to_owned(),
                    Err(error) => {
                        format!("The desktop did not confirm the notification: {error}")
                    }
                }
            }
        };
        Ok(json!({ "delivered": false, "note": note }))
    }

    fn check_for_update(&self) -> Result<Value, String> {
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
        let port = args["port"].as_u64();
        let result = self.local_ports(json!({ "action": "list" }))?;
        let rows = result["ports"]
            .as_array()
            .ok_or("The desktop did not return a port snapshot.")?
            .iter()
            .filter(|row| port.is_none_or(|port| row["port"] == port))
            .collect::<Vec<_>>();
        Ok(page(args, "ports", &rows, Some(DEFAULT_LIMIT), |row| {
            Value::clone(row)
        }))
    }

    fn open_local_port(&self, args: &Value) -> Result<Value, String> {
        self.local_ports(json!({
            "action": "open",
            "port": args["port"],
            "address": args["address"],
            "target": args["target"].as_str().unwrap_or("app"),
        }))
    }

    fn close_local_port(&self, args: &Value) -> Result<Value, String> {
        let result = self.local_ports(json!({
            "action": "close",
            "port": args["port"],
            "address": args["address"],
            "pid": args["pid"],
            "processStartedAt": args["processStartedAt"],
        }))?;
        let closed = result["closed"]
            .as_bool()
            .ok_or("The desktop did not confirm a close result.")?;
        Ok(json!({ "closed": closed }))
    }
}
