//! Shared wire types, error types, and driver trait for Computer Use.

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Helper wire protocol version supported by this host.
pub const COMPUTER_USE_HELPER_PROTOCOL_VERSION: u32 = 4;

/// All refusal codes accepted on the helper wire contract.
pub const COMPUTER_USE_REFUSAL_CODES: &[&str] = &[
    "background_unavailable",
    "background_occluded_unsupported",
    "wayland_raw_input_unsupported",
    "window_minimized",
    "elevated_target",
    "secure_desktop",
    "target_not_responding",
    "decoration_target",
    "permission_denied",
    "stale_snapshot",
    "element_action_unsupported",
    "unsupported_button",
    "capability_unavailable",
    "screen_locked",
];

/// All invocable accessibility element actions.
pub const COMPUTER_USE_INVOKABLE_ELEMENT_ACTIONS: &[&str] = &[
    "invoke",
    "toggle",
    "select",
    "expand",
    "collapse",
    "scroll",
    "context_menu",
    "click",
];

/// Stage reported by host when helper is unavailable for `locked_use_begin`.
pub const LOCKED_USE_HELPER_UNAVAILABLE_STAGE: &str = "helper_unavailable";

/// Locked Computer Use constants (macOS only; read-only status inspection).
pub const LOCKED_USE_PLUGIN_BUNDLE_PATH: &str =
    "/Library/Security/SecurityAgentPlugins/PoracodeLockedUse.bundle";
pub const LOCKED_USE_SUPPORT_DIR: &str = "/Library/Application Support/Poracode/LockedComputerUse";
pub const LOCKED_USE_STATE_PATH: &str =
    "/Library/Application Support/Poracode/LockedComputerUse/state.json";
pub const LOCKED_USE_RESOURCES_DIR_NAME: &str = "locked-computer-use";
pub const LOCKED_USE_INSTALLER_NAME: &str = "locked-computer-use-installer";
pub const LOCKED_USE_AUDIT_FILE_NAME: &str = "locked-use-audit.jsonl";
pub const LOCKED_USE_OVERLAY_TITLE: &str = "Poracode is using this Mac";
pub const LOCKED_USE_OVERLAY_SUBTITLE: &str = "Press any key to stop and lock it again";

/// Host-side configuration for starting [`crate::computer_use::ComputerUseService`].
#[derive(Clone, Debug)]
pub struct ComputerUseConfig {
    /// Directory containing `manifest.json` and per-target helper binaries.
    pub helper_root_dir: PathBuf,
    /// Persistent computer-use state directory (passed via `--state-dir`, also stores audit JSONL).
    pub state_dir: PathBuf,
    /// Sibling or explicit `locked-computer-use` installer resources directory.
    pub locked_use_resources_dir: Option<PathBuf>,
    /// Override for post-action observation settle wait in milliseconds (`None` -> 500 ms).
    pub observation_settle_ms: Option<u64>,
}

/// Bound loopback Streamable HTTP `/mcp` info published to agent sessions.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseMcpInfo {
    pub url: String,
    pub token: String,
    pub port: u16,
}

/// The helper lists windows with whole numbers; an agent should not see the same
/// window as `2807` in one result and `2807.0` in the next.
fn whole_number<S: serde::Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    // Every whole number of this size is exact in an `f64`.
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        serializer.serialize_i64(*value as i64)
    } else {
        serializer.serialize_f64(*value)
    }
}

fn optional_whole_number<S: serde::Serializer>(
    value: &Option<f64>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(value) => whole_number(value, serializer),
        None => serializer.serialize_none(),
    }
}

/// Target window object passed from discovery calls (`list_windows` / `get_window`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComputerUseWindow {
    pub app: String,
    #[serde(serialize_with = "whole_number")]
    pub id: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_whole_number"
    )]
    pub x: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_whole_number"
    )]
    pub y: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_whole_number"
    )]
    pub width: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_whole_number"
    )]
    pub height: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimized: Option<bool>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Positive-area target bounds for desktop overlay badge placement.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComputerUseTargetBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl ComputerUseTargetBounds {
    pub fn from_window(window: &ComputerUseWindow) -> Option<Self> {
        let (Some(x), Some(y), Some(width), Some(height)) =
            (window.x, window.y, window.width, window.height)
        else {
            return None;
        };
        if !x.is_finite()
            || !y.is_finite()
            || !width.is_finite()
            || !height.is_finite()
            || width <= 0.0
            || height <= 0.0
        {
            return None;
        }
        Some(Self {
            x,
            y,
            width,
            height,
        })
    }
}

/// Screenshot frame returned inside `get_window_state`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseScreenshot {
    pub data: String,
    pub mime_type: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Passive or post-action window state snapshot returned by `get_window_state`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComputerUseWindowState {
    #[serde(default)]
    pub accessibility: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<Vec<String>>,
    #[serde(default)]
    pub screenshots: Vec<ComputerUseScreenshot>,
    pub window: ComputerUseWindow,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Target descriptor nested inside [`ComputerUseDeliveryReport`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComputerUseDeliveryTarget {
    pub kind: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Delivery receipt returned when an interactive input succeeds.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComputerUseDeliveryReport {
    pub delivered: String,
    pub route: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ComputerUseDeliveryTarget>,
    pub verified: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<Vec<String>>,
}

/// Refusal payload returned when an interactive input refuses cleanly.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComputerUseRefusal {
    pub code: String,
    pub reason: String,
    pub hint: String,
}

/// Post-action observation wrapper attached to interactive results when `observe != "none"`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ComputerUseObservation {
    Ok {
        ok: bool,
        state: Box<ComputerUseWindowState>,
    },
    Err {
        ok: bool,
        error: String,
    },
}

/// Interactive tool result from driver calls (`click`, `press_key`, `activate_window`, etc.).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComputerUseInteractiveResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<ComputerUseWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<ComputerUseDeliveryReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused: Option<ComputerUseRefusal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation: Option<ComputerUseObservation>,
}

impl ComputerUseInteractiveResult {
    pub fn refused(window: ComputerUseWindow, code: &str, reason: impl Into<String>) -> Self {
        Self {
            ok: false,
            mode: Some("interactive".to_owned()),
            window: Some(window),
            delivery: None,
            refused: Some(ComputerUseRefusal {
                code: code.to_owned(),
                reason: reason.into(),
                hint: "Restore the bundled native helper and restart the host.".to_owned(),
            }),
            observation: None,
        }
    }
}

/// Locked-use status subsection in helper `hello`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseHelperLockedUseHello {
    pub supported: bool,
    pub signed: bool,
    pub paused: bool,
    pub active: bool,
}

/// Handshake returned by `poracode-computer-use` on `hello`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseHelperHello {
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_client_protocol_version: Option<u32>,
    pub helper_version: String,
    pub platform: String,
    pub arch: String,
    #[serde(default)]
    pub display_server: Value,
    pub capabilities: Value,
    pub permissions: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_locked: Option<bool>,
    #[serde(default)]
    pub notes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked_use: Option<ComputerUseHelperLockedUseHello>,
}

/// Host status returned by `api` tool and `describeStatus`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseDriverStatus {
    pub backend: String,
    pub helper: Option<ComputerUseHelperHello>,
    pub capabilities: Value,
    pub permissions: Value,
    pub notes: Vec<String>,
}

/// Helper `locked_use_status` wire payload.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseLockedUseLastEnd {
    pub at_ms: u64,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseLockedUseStatus {
    pub supported: bool,
    pub signed: bool,
    pub paused: bool,
    pub active: bool,
    pub screen_locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_end: Option<ComputerUseLockedUseLastEnd>,
}

impl ComputerUseLockedUseStatus {
    pub fn unavailable() -> Self {
        Self {
            supported: false,
            signed: false,
            paused: false,
            active: false,
            screen_locked: false,
            last_end: None,
        }
    }
}

/// Helper `locked_use_begin` request input.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseLockedUseBeginInput {
    pub thread_id: String,
    pub overlay_title: String,
    pub overlay_subtitle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dim_display: Option<bool>,
}

/// Helper `locked_use_begin` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseLockedUseBeginResult {
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
}

/// Helper `locked_use_end` request input.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseLockedUseEndInput {
    pub reason: String,
}

/// Helper `locked_use_end` response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseLockedUseEndResult {
    pub outcome: String,
}

/// Settings-facing Locked Computer Use status served over desktop RPC.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedComputerUseStatus {
    pub platform_supported: bool,
    pub installed: bool,
    pub needs_repair: bool,
    pub signed: bool,
    pub paused: bool,
    pub active: bool,
}

impl LockedComputerUseStatus {
    pub fn unsupported() -> Self {
        Self {
            platform_supported: false,
            installed: false,
            needs_repair: false,
            signed: false,
            paused: false,
            active: false,
        }
    }
}

/// Desktop activity event forwarded to `ComputerUseDesktopOverlay`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ComputerUseActivityEvent {
    #[serde(rename_all = "camelCase")]
    Session { thread_id: String, active: bool },
    #[serde(rename_all = "camelCase")]
    Action {
        thread_id: String,
        tool_name: String,
        delivery: String,
        active: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_bounds: Option<ComputerUseTargetBounds>,
    },
}

/// Callback receiving Computer Use desktop activity events.
pub type ActivitySink = Arc<dyn Fn(ComputerUseActivityEvent) + Send + Sync>;

/// Resolved MCP thread identity for pooled Streamable HTTP requests.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpThreadIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    #[serde(default)]
    pub pooled: bool,
}

/// Bounded worker/I/O thread stack size matching the rest of `hostd`.
pub(crate) const COMPUTER_USE_THREAD_STACK_BYTES: usize = 512 * 1024;

/// Spawn a named Computer Use background/I/O thread with a bounded 512 KiB stack.
pub(crate) fn spawn_computer_use_thread<T, F>(
    name: &str,
    f: F,
) -> std::io::Result<std::thread::JoinHandle<T>>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    std::thread::Builder::new()
        .name(name.to_owned())
        .stack_size(COMPUTER_USE_THREAD_STACK_BYTES)
        .spawn(f)
}

/// Callback resolving a `?pooled=1` MCP session identity against live threads.
pub type PooledIdentityResolver =
    Arc<dyn Fn(&Value, &str) -> Result<Option<McpThreadIdentity>, String> + Send + Sync>;

/// Validated `perform` batch step.
#[derive(Clone, Debug, PartialEq)]
pub enum ComputerUsePerformStep {
    InvokeElement {
        element_action: String,
        element_id: String,
    },
    SetElementValue {
        element_id: String,
        value: String,
    },
    PressKey {
        key: String,
    },
    TypeText {
        text: String,
    },
}

impl ComputerUsePerformStep {
    pub fn action_name(&self) -> &'static str {
        match self {
            Self::InvokeElement { .. } => "invoke_element",
            Self::SetElementValue { .. } => "set_element_value",
            Self::PressKey { .. } => "press_key",
            Self::TypeText { .. } => "type_text",
        }
    }
}

/// Failure from a Computer Use driver call.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ComputerUseDriverError {
    Unavailable {
        code: String,
        message: String,
    },
    Action {
        code: Option<String>,
        message: String,
    },
    Cancelled,
}

impl ComputerUseDriverError {
    pub fn wire_code(&self) -> Option<&str> {
        match self {
            Self::Unavailable { code, .. } => Some(code.as_str()),
            Self::Action { code, .. } => code.as_deref(),
            Self::Cancelled => Some("cancelled"),
        }
    }
}

impl fmt::Display for ComputerUseDriverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable { message, .. } | Self::Action { message, .. } => {
                f.write_str(message)
            }
            Self::Cancelled => f.write_str("Aborted"),
        }
    }
}

impl std::error::Error for ComputerUseDriverError {}

/// Helper driver abstraction used by MCP dispatch and Locked Computer Use.
pub trait ComputerUseDriver: Send + Sync {
    fn describe_status(&self) -> Result<ComputerUseDriverStatus, ComputerUseDriverError>;
    fn list_apps(&self, input: &Value) -> Result<Value, ComputerUseDriverError>;
    fn list_windows(&self) -> Result<Value, ComputerUseDriverError>;
    fn get_window(&self, input: &Value) -> Result<ComputerUseWindow, ComputerUseDriverError>;
    fn get_window_state(
        &self,
        input: &Value,
    ) -> Result<ComputerUseWindowState, ComputerUseDriverError>;
    fn find_elements(&self, input: &Value) -> Result<Value, ComputerUseDriverError>;
    fn invoke_element(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn set_element_value(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn activate_window(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn launch_app(&self, input: &Value) -> Result<Value, ComputerUseDriverError>;
    fn click(&self, input: &Value) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn press_key(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn type_text(
        &self,
        input: &Value,
    ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn scroll(&self, input: &Value)
    -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn drag(&self, input: &Value) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>;
    fn locked_use_begin(
        &self,
        input: &ComputerUseLockedUseBeginInput,
    ) -> Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError>;
    fn locked_use_end(
        &self,
        input: &ComputerUseLockedUseEndInput,
    ) -> Result<ComputerUseLockedUseEndResult, ComputerUseDriverError>;
    fn locked_use_status(&self) -> Result<ComputerUseLockedUseStatus, ComputerUseDriverError>;
    fn dispose(&self);
    fn close(&self);
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn a_window_reads_the_same_in_every_result() {
        let listed = r#"{"app":"demo","id":2807,"title":"Demo","x":-80,"y":685,"width":420.5}"#;
        let window: ComputerUseWindow = serde_json::from_str(listed).unwrap();
        assert_eq!(serde_json::to_string(&window).unwrap(), listed);
    }
}
