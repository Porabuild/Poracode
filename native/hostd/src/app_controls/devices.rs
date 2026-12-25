//! The device tools. They act on the calling thread's own device lease, so
//! they need a session token bound to that thread.

#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use super::arg_values::req_str;
use super::plugins::merged_overrides;
use super::projects::thread_project;
use super::{AppControlsMcpServer, HostRoot, McpThreadIdentity, ToolSpec, tool};
use crate::auth::AuthStore;
use crate::db::EmbeddedDb;
use crate::device_workspace::{DeviceAgent, ThreadExists};

const PLUGIN_ID: &str = "devices";
const UNAVAILABLE: &str = "Device workspace is unavailable for this caller.";
const PLUGIN_DISABLED: &str = "The Devices plugin is disabled for this thread. Enable it in Plugins (or in this project's Plugins settings) to use device tools.";

pub(super) fn specs() -> Vec<ToolSpec> {
    let none = || json!({ "type": "object", "additionalProperties": false, "properties": {} });
    let spec = |name, description, read_only, schema| {
        tool(name, "devices", description, read_only, false, schema)
    };
    vec![
        spec(
            "list_devices",
            "Discover this thread host's iOS Simulators and Android Emulators and prerequisites. iOS requires macOS/Xcode; simulator input and accessibility also require Meta idb and idb_companion. Android requires Android SDK Emulator/platform-tools and an AVD. Devices flagged foldable are iPhone Duo simulators; the iOS platform entry reports foldableRuntimeAvailable/foldableDeviceExists plus a diagnostic when no Duo-capable runtime is installed. Does not attach or grant access; use open_device to attach. Physical phones and desktop OS automation are not this device workspace.",
            true,
            none(),
        ),
        spec(
            "open_device",
            "Attach a device from list_devices to this thread in Poracode's device workspace, starting it first when it is stopped and access is control (the default). Call list_devices first and pass one of its device ids. The attached device opens in the Poracode panel; screenshot_device, inspect_device, and control_device then act on it. iPhone Duo requires Xcode 27.1+ and its own iOS runtime; if no Duo exists, the user can create one from the device panel when a Duo-capable runtime is installed. An Android emulator takes a while to boot; if a later call says it is not running yet, wait and retry. Never launch the standalone Simulator app or a separate emulator window.",
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["deviceId"],
                "properties": {
                    "deviceId": { "type": "string", "minLength": 1, "maxLength": 256 },
                    "access": { "type": "string", "enum": ["view", "control"] },
                },
            }),
        ),
        spec(
            "screenshot_device",
            "Capture the device attached to this thread in Poracode's device workspace. The Devices plugin must be enabled; no separate agent-consent prompt is needed. Returns a bounded screenshot and frameId. Coordinates in control_device use normalized 0..1 image coordinates and this frameId. Access expires and is host/thread scoped.",
            true,
            none(),
        ),
        spec(
            "inspect_device",
            "Inspect the accessibility hierarchy of the device attached to this thread while the Devices plugin is enabled. Returns Android UIAutomator XML or iOS idb JSON; app accessibility exposure determines completeness.",
            true,
            none(),
        ),
        spec(
            "control_device",
            "Start or send tap/swipe/text/hardware-key input to this thread's attached control-mode device while the Devices plugin is enabled. No separate agent-consent prompt, host-desktop input, shell commands, device shutdown, arbitrary targets, or permission elevation. For coordinates capture a fresh screenshot first; on a stale-frame error capture again. ADB text accepts printable ASCII; iOS has no Back key. On a foldable iPhone Duo, kind \"fold\" sets the hinge angle: 0 is closed (outer display), 90 is half-open, 180 is open (inner display). A fold takes seconds to settle and returns controls.hingeAngle/controls.activeDisplay; afterwards call screenshot_device again because earlier frameIds are stale. iOS accessibility frames may keep the outer display's coordinate space while unfolded, so prefer fresh screenshots after folding.",
            false,
            action_schema(),
        ),
    ]
}

fn action_schema() -> Value {
    let point = json!({ "type": "number", "minimum": 0, "maximum": 1 });
    let frame = json!({ "type": "string", "minLength": 1 });
    let variant = |kind: &str, mut properties: Value| {
        properties["kind"] = json!({ "type": "string", "const": kind });
        let required: Vec<&String> = properties
            .as_object()
            .map(|properties| properties.keys().collect())
            .unwrap_or_default();
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    json!({ "type": "object", "oneOf": [
        variant("tap", json!({ "frameId": frame, "x": point, "y": point })),
        variant("swipe", json!({
            "frameId": frame, "x": point, "y": point, "endX": point, "endY": point,
            "durationMs": { "type": "integer", "minimum": 100, "maximum": 2000 },
        })),
        variant("text", json!({
            "text": { "type": "string", "minLength": 1, "maxLength": 2000 },
        })),
        variant("key", json!({
            "key": { "type": "string", "enum": ["home", "back", "enter", "backspace"] },
        })),
        variant("start", json!({})),
        variant("fold", json!({
            "angle": { "type": "integer", "minimum": 0, "maximum": 180 },
        })),
    ] })
}

/// Whether the thread may use devices: it exists and its Devices plugin, as
/// its next launch would apply it, is on.
fn devices_allowed(server: &AppControlsMcpServer, thread_id: &str) -> Result<(), String> {
    let thread = server.read_op("read_thread", json!({ "id": thread_id }))?;
    if thread.is_null() {
        return Err("The owning thread is unavailable.".to_owned());
    }
    let project = match thread_project(&thread) {
        Some(id) => Some(server.read_op("read_project", json!({ "id": id }))?),
        None => None,
    };
    let enabled = match merged_overrides(project.as_ref(), Some(&thread)).get(PLUGIN_ID) {
        Some(choice) => choice.as_bool(),
        None => server.settings.read_field("installedPlugins")?[PLUGIN_ID]["enabled"].as_bool(),
    };
    if enabled == Some(false) {
        return Err(PLUGIN_DISABLED.to_owned());
    }
    Ok(())
}

fn thread_exists(db: &Arc<EmbeddedDb>) -> ThreadExists {
    let db = Arc::downgrade(db);
    // A database that cannot answer keeps the lease until it lapses.
    Arc::new(move |thread_id| {
        db.upgrade().is_some_and(|db| {
            db.execute_op("read_thread", &json!({ "id": thread_id }))
                .map_or(true, |thread| !thread.is_null())
        })
    })
}

impl AppControlsMcpServer {
    /// Connects the tools to the host's data root: its device workspace, the
    /// same one its clients use, and its identity.
    pub fn with_host_root(mut self, base_dir: PathBuf, auth: Arc<AuthStore>) -> Self {
        self.host = Some(HostRoot { base_dir, auth });
        self
    }

    pub(super) fn device_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        if !matches!(
            name,
            "list_devices"
                | "open_device"
                | "screenshot_device"
                | "inspect_device"
                | "control_device"
        ) {
            return None;
        }
        Some(self.as_device_agent(identity, |agent| match name {
            "list_devices" => agent.list(),
            "open_device" => agent.open(
                req_str(args, "deviceId")?,
                args["access"].as_str().unwrap_or("control"),
            ),
            "screenshot_device" => agent.screenshot(),
            "inspect_device" => agent.inspect(),
            _ => agent.control(args),
        }))
    }

    fn as_device_agent(
        &self,
        identity: &McpThreadIdentity,
        run: impl FnOnce(&DeviceAgent<'_>) -> Result<Value, String>,
    ) -> Result<Value, String> {
        let host = self
            .host
            .as_ref()
            .ok_or("Device workspace is unavailable on this host.")?;
        // A thread id the caller only claimed would hand it another's device.
        let thread_id = identity
            .thread_id
            .as_deref()
            .filter(|_| identity.verified)
            .ok_or(UNAVAILABLE)?;
        let allowed = || devices_allowed(self, thread_id);
        allowed()?;
        run(&DeviceAgent {
            base_dir: &host.base_dir,
            thread_id,
            auth: &host.auth,
            allowed: &allowed,
            thread_exists: thread_exists(&self.db),
        })
    }
}
