//! Computer Use MCP tool specifications, schema projection, argument validation,
//! result trimming, and content formatting.
//!
//! Mirrors the TypeScript MCP layer in `src/main/computer-use-host/mcp/`
//! (`toolSpecs.ts`, `toolRegistry.ts`, `toolArgs.ts`, `resultTrim.ts`,
//! `instructions.ts`) and `src/main/hostServices/publishToolInputSchema.ts`.

use std::collections::HashSet;
use std::sync::OnceLock;

use serde_json::{Map, Value, json};

use super::types::{
    COMPUTER_USE_INVOKABLE_ELEMENT_ACTIONS, ComputerUseDeliveryReport, ComputerUseDeliveryTarget,
    ComputerUseInteractiveResult, ComputerUseObservation, ComputerUsePerformStep,
    ComputerUseWindow,
};

const COMPUTER_USE_PLUGIN_JSON: &str =
    include_str!("../../../../resources/plugins/computer-use/plugin.json");

/// Fallback core skill name for the bundled Computer Use plugin.
pub const COMPUTER_USE_CORE_SKILL: &str = "computer-use";

/// Error returned when `window` is missing or not a `{ app, id }` object.
pub const WINDOW_SHAPE_ERROR: &str = "window is the whole window object from list_windows or get_window, not an id. It needs { app, id } from the window you already hold.";

/// All fields that may appear on a returned window object (used for inlined-window diagnostics).
pub const WINDOW_FIELD_NAMES: &[&str] = &[
    "app",
    "id",
    "title",
    "x",
    "y",
    "width",
    "height",
    "pid",
    "displayName",
    "minimized",
    "source",
];

const READ_ONLY_TOOL_NAMES: &[&str] = &[
    "api",
    "list_apps",
    "list_windows",
    "get_window",
    "get_window_state",
    "find_elements",
];

const SESSION_TOOL_NAMES: &[&str] = &["enable", "disable"];

const INTERACTIVE_TOOL_NAMES: &[&str] = &[
    "launch_app",
    "invoke_element",
    "set_element_value",
    "activate_window",
    "perform",
    "click",
    "press_key",
    "type_text",
    "scroll",
    "drag",
];

const TOOL_NAMES: &[&str] = &[
    "api",
    "enable",
    "disable",
    "list_apps",
    "list_windows",
    "launch_app",
    "get_window",
    "get_window_state",
    "find_elements",
    "invoke_element",
    "set_element_value",
    "activate_window",
    "perform",
    "click",
    "press_key",
    "type_text",
    "scroll",
    "drag",
];

const ADVERTISED_SCHEMA_KEYS: &[&str] = &[
    "type",
    "format",
    "description",
    "nullable",
    "enum",
    "maxItems",
    "minItems",
    "properties",
    "required",
    "items",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "pattern",
    "title",
    "default",
];

const UNION_SCHEMA_KEYS: &[&str] = &["oneOf", "anyOf", "allOf"];
const PREFERRED_DISCRIMINATORS: &[&str] = &["action", "kind"];

/// Specification for a single advertised Computer Use MCP tool.
#[derive(Clone, Debug)]
pub struct ComputerUseToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
    pub published_input_schema: Value,
    pub annotations: Value,
}

/// Returns the Computer Use plugin's `coreSkill` from `plugin.json`, keeping
/// instructions and `api` output in sync with the manifest.
pub fn computer_use_core_skill() -> &'static str {
    static CORE_SKILL: OnceLock<String> = OnceLock::new();
    CORE_SKILL
        .get_or_init(|| {
            serde_json::from_str::<Value>(COMPUTER_USE_PLUGIN_JSON)
                .ok()
                .and_then(|value| {
                    value
                        .get("extensions")?
                        .get("com.poracode.client")?
                        .get("coreSkill")?
                        .as_str()
                        .filter(|skill| !skill.is_empty())
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| COMPUTER_USE_CORE_SKILL.to_owned())
        })
        .as_str()
}

/// Returns the MCP `initialize` instructions string for the Computer Use server.
pub fn computer_use_mcp_instructions() -> String {
    let skill = computer_use_core_skill();
    format!(
        "Use computer_use to inspect and control native Windows, macOS, or Linux apps. \
         Before the first control action, load the {skill} skill by name if your provider lists it. \
         If it is missing or the lookup fails, use poracode_read on the Poracode MCP to run list_skills with query \"Computer Use\", \
         then read_skill with the enabled {skill} plugin skill's ID. \
         If you still cannot load it, follow these instructions and check desktop access with list_windows. \
         Work in the background: Background is the only mode you may choose on your own. \
         mode:\"foreground\" and activate_window are takeovers; use them only when the user asked for a takeover, and tell them first. \
         Never activate or raise a window to make an action land, and never alternate between background and foreground. \
         Start with list_apps or list_windows, then get_window_state (include_text:true, include_screenshot:false for semantic tasks); \
         call api only when capability or permission details are needed. Prefer invoke_element or set_element_value over coordinates. \
         Call computer_use.enable before the first control action and computer_use.disable before pausing, waiting, or finishing. \
         Input tools use mode:\"background\" by default. Use perform for a short deterministic sequence of background actions, read delivery or refused, and verify effects with get_window_state. \
         A browser or Electron window ignores raw background mouse events; recover with find_elements plus invoke_element or set_element_value, or use the browser MCP server. \
         That refusal is not a reason to take the window over. \
         If no background route can do the job, stop and ask the user for a takeover instead of taking one. \
         If locked, call enable once before inspection; if still screen_locked or a locked_use_ note, stop and ask the user to unlock. \
         The user's Prevent screen lock setting only stops idle locking; never change it yourself. \
         Prefer the browser MCP server for web pages. Secure prompts, permission prompts, and password surfaces require the user."
    )
}

fn window_schema() -> Value {
    json!({
        "type": "object",
        "required": ["app", "id"],
        "description": "Window object returned by list_windows or get_window_state.",
        "properties": {
            "app": { "type": "string" },
            "id": { "type": "number" }
        }
    })
}

fn mode_schema() -> Value {
    json!({
        "type": "string",
        "enum": ["background", "foreground"],
        "default": "background",
        "description": "\"background\" (default) or \"foreground\" (takeover; ask user first)."
    })
}

fn verify_schema() -> Value {
    json!({
        "type": "string",
        "enum": ["none", "fast", "effect"],
        "default": "fast"
    })
}

fn observe_schema() -> Value {
    json!({
        "type": "string",
        "enum": ["none", "text", "screenshot", "both"],
        "default": "none",
        "description": "Post-action observation (\"none\", \"text\", \"screenshot\", or \"both\")."
    })
}

fn perform_step_schema() -> Value {
    json!({
        "oneOf": [
            {
                "type": "object",
                "additionalProperties": false,
                "required": ["action", "element_id", "element_action"],
                "properties": {
                    "action": { "const": "invoke_element" },
                    "element_id": { "type": "string", "minLength": 1 },
                    "element_action": {
                        "type": "string",
                        "enum": COMPUTER_USE_INVOKABLE_ELEMENT_ACTIONS
                    }
                }
            },
            {
                "type": "object",
                "additionalProperties": false,
                "required": ["action", "element_id", "value"],
                "properties": {
                    "action": { "const": "set_element_value" },
                    "element_id": { "type": "string", "minLength": 1 },
                    "value": { "type": "string" }
                }
            },
            {
                "type": "object",
                "additionalProperties": false,
                "required": ["action", "key"],
                "properties": {
                    "action": { "const": "press_key" },
                    "key": { "type": "string", "minLength": 1 }
                }
            },
            {
                "type": "object",
                "additionalProperties": false,
                "required": ["action", "text"],
                "properties": {
                    "action": { "const": "type_text" },
                    "text": { "type": "string" }
                }
            }
        ]
    })
}

fn tool(name: &'static str, description: &'static str, input_schema: Value) -> ComputerUseToolSpec {
    let annotations = if READ_ONLY_TOOL_NAMES.contains(&name) {
        json!({
            "readOnlyHint": true,
            "destructiveHint": false,
            "idempotentHint": true,
            "openWorldHint": false
        })
    } else if SESSION_TOOL_NAMES.contains(&name) {
        json!({
            "readOnlyHint": false,
            "destructiveHint": false,
            "idempotentHint": true,
            "openWorldHint": false
        })
    } else {
        json!({
            "readOnlyHint": false,
            "destructiveHint": true,
            "openWorldHint": true
        })
    };
    let published_input_schema = publish_tool_input_schema(&input_schema);
    ComputerUseToolSpec {
        name,
        description,
        input_schema,
        published_input_schema,
        annotations,
    }
}

/// Shared static Computer Use MCP tool catalog (constructed once per process).
pub fn shared_tool_catalog() -> &'static [ComputerUseToolSpec] {
    static CATALOG: OnceLock<Vec<ComputerUseToolSpec>> = OnceLock::new();
    CATALOG.get_or_init(build_tool_catalog)
}

/// Builds the full Computer Use MCP tool catalog.
pub fn build_tool_catalog() -> Vec<ComputerUseToolSpec> {
    vec![
        tool(
            "api",
            "Return helper status, capabilities, permissions, and platform.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {}
            }),
        ),
        tool(
            "enable",
            "Begin a Computer Use session and show the background-control badge.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {}
            }),
        ),
        tool(
            "disable",
            "End the Computer Use session. Call before pausing or finishing.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {}
            }),
        ),
        tool(
            "list_apps",
            "List apps with targetable windows, or pass query to search installed apps.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "query": { "type": "string" }
                }
            }),
        ),
        tool(
            "list_windows",
            "List targetable windows without changing focus.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {}
            }),
        ),
        tool(
            "launch_app",
            "Launch an app by list_apps id, name, or path. Defaults to mode:\"background\".",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["app"],
                "properties": {
                    "app": { "type": "string" },
                    "mode": mode_schema(),
                    "observe": observe_schema()
                }
            }),
        ),
        tool(
            "get_window",
            "Refresh a window object after a stale-window error or move/resize.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["app", "id"],
                "properties": {
                    "app": { "type": "string" },
                    "id": { "type": "number" },
                    "title": { "type": "string" }
                }
            }),
        ),
        tool(
            "get_window_state",
            "Inspect a window (use include_text:true, include_screenshot:false for semantic tasks; screenshot for visuals/coordinates).",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window"],
                "properties": {
                    "window": window_schema(),
                    "include_screenshot": { "type": "boolean", "default": true },
                    "include_text": { "type": "boolean", "default": false },
                    "max_dimension": { "type": "number", "minimum": 0 },
                    "tree_max_nodes": { "type": "integer", "minimum": 1, "maximum": 20_000 },
                    "format": { "type": "string", "enum": ["png", "jpeg"] }
                }
            }),
        ),
        tool(
            "find_elements",
            "Find accessibility elements by role, name, text, or automation_id. Reuse snapshot_id to filter without rebuilding the tree.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window"],
                "properties": {
                    "window": window_schema(),
                    "role": { "type": "string" },
                    "name": { "type": "string" },
                    "text": { "type": "string" },
                    "automation_id": { "type": "string" },
                    "max_results": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 },
                    "snapshot_id": { "type": "string" }
                }
            }),
        ),
        tool(
            "invoke_element",
            "Invoke an accessibility action on element_id in the background.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "element_id", "action"],
                "properties": {
                    "window": window_schema(),
                    "element_id": { "type": "string" },
                    "action": {
                        "type": "string",
                        "enum": COMPUTER_USE_INVOKABLE_ELEMENT_ACTIONS
                    },
                    "observe": observe_schema()
                }
            }),
        ),
        tool(
            "set_element_value",
            "Set an accessibility element's text value in the background.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "element_id", "value"],
                "properties": {
                    "window": window_schema(),
                    "element_id": { "type": "string" },
                    "value": { "type": "string" },
                    "observe": observe_schema()
                }
            }),
        ),
        tool(
            "activate_window",
            "Bring a window to foreground (takeover — interrupts user; ask first, never use as a workaround).",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window"],
                "properties": {
                    "window": window_schema(),
                    "observe": observe_schema()
                }
            }),
        ),
        tool(
            "perform",
            "Run 1-32 deterministic background element/value/key/text steps on one window; stops on refusal/error.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "steps"],
                "properties": {
                    "window": window_schema(),
                    "steps": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 32,
                        "items": perform_step_schema()
                    },
                    "observe": observe_schema()
                }
            }),
        ),
        tool(
            "click",
            "Click frame-relative coordinates (background default; follow any refused hint).",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "x", "y"],
                "properties": {
                    "window": window_schema(),
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "click_count": { "type": "integer", "minimum": 1, "maximum": 2 },
                    "mouse_button": {
                        "type": "string",
                        "enum": ["left", "right", "middle", "l", "r", "m"]
                    },
                    "mode": mode_schema(),
                    "observe": observe_schema(),
                    "verify": verify_schema()
                }
            }),
        ),
        tool(
            "press_key",
            "Press a key or + chord in the target window (background default).",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "key"],
                "properties": {
                    "window": window_schema(),
                    "key": { "type": "string" },
                    "mode": mode_schema(),
                    "observe": observe_schema(),
                    "verify": verify_schema()
                }
            }),
        ),
        tool(
            "type_text",
            "Type literal Unicode text into the target window (background default).",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "text"],
                "properties": {
                    "window": window_schema(),
                    "text": { "type": "string" },
                    "mode": mode_schema(),
                    "observe": observe_schema(),
                    "verify": verify_schema()
                }
            }),
        ),
        tool(
            "scroll",
            "Scroll at coordinates (background default; on macOS browsers use invoke_element action \"scroll\").",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "x", "y", "scrollX", "scrollY"],
                "properties": {
                    "window": window_schema(),
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "scrollX": { "type": "number" },
                    "scrollY": { "type": "number" },
                    "mode": mode_schema(),
                    "observe": observe_schema(),
                    "verify": verify_schema()
                }
            }),
        ),
        tool(
            "drag",
            "Drag between frame-relative coordinates (background default).",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["window", "from_x", "from_y", "to_x", "to_y"],
                "properties": {
                    "window": window_schema(),
                    "from_x": { "type": "number" },
                    "from_y": { "type": "number" },
                    "to_x": { "type": "number" },
                    "to_y": { "type": "number" },
                    "steps": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "mode": mode_schema(),
                    "observe": observe_schema(),
                    "verify": verify_schema()
                }
            }),
        ),
    ]
}

// ---------------------------------------------------------------------------
// Schema publication (mirrors src/main/hostServices/publishToolInputSchema.ts)
// ---------------------------------------------------------------------------

fn unique_json_values(values: &[Value]) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(values.len());
    for value in values {
        if let Ok(key) = serde_json::to_string(value) {
            if seen.insert(key) {
                result.push(value.clone());
            }
        } else {
            result.push(value.clone());
        }
    }
    result
}

fn is_truthy_schema_field(value: Option<&Value>) -> bool {
    matches!(value, Some(v) if !v.is_null() && !matches!(v, Value::Bool(false)))
}

fn closed_values(schema: &Map<String, Value>) -> Option<Vec<Value>> {
    if is_truthy_schema_field(schema.get("properties"))
        || is_truthy_schema_field(schema.get("items"))
    {
        return None;
    }
    if let Some(constant) = schema.get("const") {
        return Some(vec![constant.clone()]);
    }
    if let Some(Value::Array(items)) = schema.get("enum") {
        return Some(items.clone());
    }
    None
}

fn is_object_schema(schema: &Map<String, Value>) -> bool {
    schema.get("type").and_then(Value::as_str) == Some("object")
        || schema.get("properties").is_some_and(Value::is_object)
}

fn required_of(schema: &Map<String, Value>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut required = Vec::new();
    if let Some(Value::Array(items)) = schema.get("required") {
        for item in items {
            if let Some(name) = item.as_str()
                && seen.insert(name.to_owned())
            {
                required.push(name.to_owned());
            }
        }
    }
    required
}

fn union_branches(schema: &Map<String, Value>) -> Option<(&'static str, Vec<Map<String, Value>>)> {
    for &key in UNION_SCHEMA_KEYS {
        let Some(Value::Array(items)) = schema.get(key) else {
            continue;
        };
        if items.is_empty() {
            continue;
        }
        let branches: Vec<Map<String, Value>> = items
            .iter()
            .filter_map(|item| item.as_object().cloned())
            .collect();
        if branches.len() == items.len() {
            return Some((key, branches));
        }
    }
    None
}

fn is_json_integer(value: &Value) -> bool {
    value.as_i64().is_some()
        || value.as_u64().is_some()
        || value
            .as_f64()
            .is_some_and(|number| number.is_finite() && number.fract() == 0.0)
}

fn enum_type(values: &[Value]) -> &'static str {
    if values.iter().all(Value::is_string) {
        return "string";
    }
    if values.iter().all(Value::is_boolean) {
        return "boolean";
    }
    if values.iter().all(is_json_integer) {
        return "integer";
    }
    if values.iter().all(Value::is_number) {
        return "number";
    }
    "string"
}

fn copy_text(from: &Map<String, Value>, key: &str, onto: &mut Map<String, Value>) {
    if onto.get(key).is_some_and(Value::is_string) {
        return;
    }
    if let Some(value) = from.get(key)
        && value.is_string()
    {
        onto.insert(key.to_owned(), value.clone());
    }
}

fn merge_property(left: &Value, right: &Value) -> Value {
    let (Some(left_obj), Some(right_obj)) = (left.as_object(), right.as_object()) else {
        return left.clone();
    };
    if serde_json::to_string(left).ok() == serde_json::to_string(right).ok() {
        return left.clone();
    }
    if let (Some(left_closed), Some(right_closed)) =
        (closed_values(left_obj), closed_values(right_obj))
    {
        let mut combined = Vec::with_capacity(left_closed.len() + right_closed.len());
        combined.extend(left_closed);
        combined.extend(right_closed);
        let values = unique_json_values(&combined);
        let mut merged = left_obj.clone();
        merged.remove("const");
        merged.remove("enum");
        merged.insert(
            "type".to_owned(),
            Value::String(enum_type(&values).to_owned()),
        );
        merged.insert("enum".to_owned(), Value::Array(values));
        return Value::Object(merged);
    }
    if is_object_schema(left_obj) && is_object_schema(right_obj) {
        return Value::Object(merge_objects(
            &[left_obj.clone(), right_obj.clone()],
            "intersection",
        ));
    }
    left.clone()
}

fn merge_objects(branches: &[Map<String, Value>], required_mode: &str) -> Map<String, Value> {
    let mut properties = Map::new();
    for branch in branches {
        if let Some(Value::Object(props)) = branch.get("properties") {
            for (name, schema) in props {
                if let Some(existing) = properties.get(name) {
                    let merged = merge_property(existing, schema);
                    properties.insert(name.clone(), merged);
                } else {
                    properties.insert(name.clone(), schema.clone());
                }
            }
        }
    }

    let closed_on_every_branch: Vec<String> = properties
        .keys()
        .filter(|name| {
            branches.iter().all(|branch| {
                branch
                    .get("properties")
                    .and_then(Value::as_object)
                    .and_then(|props| props.get(name.as_str()))
                    .and_then(Value::as_object)
                    .is_some_and(|prop| closed_values(prop).is_some())
            })
        })
        .cloned()
        .collect();

    let discriminator = PREFERRED_DISCRIMINATORS
        .iter()
        .find(|&&name| {
            closed_on_every_branch
                .iter()
                .any(|candidate| candidate == name)
        })
        .copied()
        .or_else(|| closed_on_every_branch.first().map(String::as_str));

    if let Some(discriminator_name) = discriminator {
        let mut values = Vec::new();
        for branch in branches {
            if let Some(prop) = branch
                .get("properties")
                .and_then(Value::as_object)
                .and_then(|props| props.get(discriminator_name))
                .and_then(Value::as_object)
                && let Some(closed) = closed_values(prop)
            {
                values.extend(closed);
            }
        }
        let mut entry = Map::new();
        if let Some(description) = properties
            .get(discriminator_name)
            .and_then(Value::as_object)
            .and_then(|current| current.get("description"))
            .and_then(Value::as_str)
        {
            entry.insert(
                "description".to_owned(),
                Value::String(description.to_owned()),
            );
        }
        entry.insert(
            "type".to_owned(),
            Value::String(enum_type(&values).to_owned()),
        );
        entry.insert("enum".to_owned(), Value::Array(unique_json_values(&values)));
        properties.insert(discriminator_name.to_owned(), Value::Object(entry));
    }

    let first_required = branches.first().map(required_of).unwrap_or_default();
    let mut required: Vec<String> = first_required
        .into_iter()
        .filter(|name| {
            branches
                .iter()
                .all(|branch| required_of(branch).iter().any(|req| req == name))
        })
        .collect();

    if required_mode == "union" {
        for branch in branches {
            for name in required_of(branch) {
                if !required.contains(&name) && properties.contains_key(&name) {
                    required.push(name);
                }
            }
        }
    }

    required.retain(|name| properties.contains_key(name));

    let mut merged = Map::new();
    merged.insert("type".to_owned(), Value::String("object".to_owned()));
    merged.insert("properties".to_owned(), Value::Object(properties));
    if !required.is_empty() {
        merged.insert(
            "required".to_owned(),
            Value::Array(required.into_iter().map(Value::String).collect()),
        );
    }
    merged
}

fn scalar_type(schema: &Map<String, Value>) -> Option<&str> {
    schema.get("type").and_then(Value::as_str)
}

fn collapse_scalars(branches: &[Map<String, Value>]) -> Option<Map<String, Value>> {
    if branches.iter().any(is_object_schema) {
        return None;
    }
    if branches
        .iter()
        .all(|branch| closed_values(branch).is_some())
    {
        let mut values = Vec::new();
        for branch in branches {
            if let Some(closed) = closed_values(branch) {
                values.extend(closed);
            }
        }
        let mut collapsed = Map::new();
        collapsed.insert(
            "type".to_owned(),
            Value::String(enum_type(&values).to_owned()),
        );
        collapsed.insert("enum".to_owned(), Value::Array(unique_json_values(&values)));
        return Some(collapsed);
    }

    let valued: Vec<&Map<String, Value>> = branches
        .iter()
        .filter(|branch| scalar_type(branch) != Some("null"))
        .collect();
    let includes_null = branches
        .iter()
        .any(|branch| scalar_type(branch) == Some("null"));
    if includes_null
        && valued.len() == 1
        && let Some(only) = valued.first()
    {
        let mut collapsed = (*only).clone();
        collapsed.insert("nullable".to_owned(), Value::Bool(true));
        return Some(collapsed);
    }

    let mut seen_types = HashSet::new();
    let mut types = Vec::new();
    for branch in branches {
        if let Some(kind) = scalar_type(branch)
            && seen_types.insert(kind)
        {
            types.push(kind);
        }
    }
    let non_null: Vec<&str> = types
        .iter()
        .copied()
        .filter(|&kind| kind != "null")
        .collect();
    if non_null.len() != 1 {
        return None;
    }
    let mut collapsed = Map::new();
    if let Some(&only) = non_null.first() {
        collapsed.insert("type".to_owned(), Value::String(only.to_owned()));
    }
    if types.contains(&"null") {
        collapsed.insert("nullable".to_owned(), Value::Bool(true));
    }
    Some(collapsed)
}

fn collapse_union(
    node: &Map<String, Value>,
    key: &str,
    branches: &[Map<String, Value>],
) -> Map<String, Value> {
    let mut collapsed = if branches.iter().all(is_object_schema) {
        merge_objects(
            branches,
            if key == "allOf" {
                "union"
            } else {
                "intersection"
            },
        )
    } else if let Some(scalars) = collapse_scalars(branches) {
        scalars
    } else {
        branches
            .iter()
            .find(|branch| is_object_schema(branch))
            .or_else(|| branches.first())
            .cloned()
            .unwrap_or_default()
    };
    copy_text(node, "description", &mut collapsed);
    copy_text(node, "title", &mut collapsed);
    collapsed
}

fn number_value_from_f64(number: f64) -> Option<Value> {
    if !number.is_finite() {
        return None;
    }
    if number.fract() == 0.0 && number >= (i64::MIN as f64) && number <= (i64::MAX as f64) {
        return Some(Value::from(number as i64));
    }
    serde_json::Number::from_f64(number).map(Value::Number)
}

fn normalize_bounds(node: &mut Map<String, Value>) {
    if node.get("type").and_then(Value::as_str) != Some("integer") {
        return;
    }
    if !node.get("minimum").is_some_and(Value::is_number)
        && let Some(excl_min) = node.get("exclusiveMinimum").and_then(Value::as_f64)
        && let Some(bound) = number_value_from_f64(excl_min.floor() + 1.0)
    {
        node.insert("minimum".to_owned(), bound);
    }
    if !node.get("maximum").is_some_and(Value::is_number)
        && let Some(excl_max) = node.get("exclusiveMaximum").and_then(Value::as_f64)
        && let Some(bound) = number_value_from_f64(excl_max.ceil() - 1.0)
    {
        node.insert("maximum".to_owned(), bound);
    }
}

fn normalize_type(node: &mut Map<String, Value>) {
    let Some(Value::Array(raw_types)) = node.get("type").cloned() else {
        return;
    };
    let includes_null = raw_types.iter().any(|item| item.as_str() == Some("null"));
    let non_null: Vec<Value> = raw_types
        .into_iter()
        .filter(|item| item.as_str() != Some("null"))
        .collect();
    if includes_null {
        node.insert("nullable".to_owned(), Value::Bool(true));
    }
    if non_null.len() == 1
        && let Some(only) = non_null.into_iter().next()
    {
        node.insert("type".to_owned(), only);
    } else {
        node.remove("type");
    }
}

fn flatten_schema(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(flatten_schema).collect()),
        Value::Object(map) => {
            let mut node = Map::new();
            for (key, child) in map {
                node.insert(key.clone(), flatten_schema(child));
            }
            if let Some((key, branches)) = union_branches(&node) {
                return Value::Object(collapse_union(&node, key, &branches));
            }
            normalize_bounds(&mut node);
            normalize_type(&mut node);
            Value::Object(node)
        }
        _ => value.clone(),
    }
}

fn rewrite_const(node: &mut Map<String, Value>) {
    let Some(value) = node.remove("const") else {
        return;
    };
    if let Some(text) = value.as_str() {
        node.insert("type".to_owned(), Value::String("string".to_owned()));
        node.insert("enum".to_owned(), json!([text]));
        return;
    }
    if value.is_number() {
        let kind = if is_json_integer(&value) {
            "integer"
        } else {
            "number"
        };
        node.insert("type".to_owned(), Value::String(kind.to_owned()));
        node.insert("minimum".to_owned(), value.clone());
        node.insert("maximum".to_owned(), value);
    }
}

fn project_schema(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(project_schema).collect()),
        Value::Object(map) => {
            let mut source = map.clone();
            rewrite_const(&mut source);
            let mut next = Map::new();
            for (key, child) in &source {
                if !ADVERTISED_SCHEMA_KEYS.contains(&key.as_str()) {
                    continue;
                }
                if key == "properties"
                    && let Some(props) = child.as_object()
                {
                    let mut projected_props = Map::new();
                    for (prop_name, prop_schema) in props {
                        projected_props.insert(prop_name.clone(), project_schema(prop_schema));
                    }
                    next.insert("properties".to_owned(), Value::Object(projected_props));
                    continue;
                }
                if key == "items" {
                    next.insert("items".to_owned(), project_schema(child));
                    continue;
                }
                if key == "required"
                    && let Some(req_items) = child.as_array()
                {
                    let strings: Vec<Value> = req_items
                        .iter()
                        .filter(|item| item.is_string())
                        .cloned()
                        .collect();
                    next.insert("required".to_owned(), Value::Array(strings));
                    continue;
                }
                next.insert(key.clone(), child.clone());
            }

            if let (Some(Value::Array(req_items)), Some(Value::Object(props))) =
                (next.get("required").cloned(), next.get("properties"))
            {
                let filtered: Vec<Value> = req_items
                    .into_iter()
                    .filter(|item| item.as_str().is_some_and(|name| props.contains_key(name)))
                    .collect();
                if filtered.is_empty() {
                    next.remove("required");
                } else {
                    next.insert("required".to_owned(), Value::Array(filtered));
                }
            }
            Value::Object(next)
        }
        _ => value.clone(),
    }
}

/// Projects a tool input schema onto the subset of JSON Schema keywords
/// accepted by structured-tool providers (e.g., Gemini function declarations).
pub fn publish_tool_input_schema(schema: &Value) -> Value {
    let mut projected = project_schema(&flatten_schema(schema));
    let Some(obj) = projected.as_object_mut() else {
        return json!({ "type": "object", "properties": {} });
    };
    if obj.get("type").and_then(Value::as_str) != Some("object") {
        obj.insert("type".to_owned(), Value::String("object".to_owned()));
    }
    if !obj.get("properties").is_some_and(Value::is_object) {
        obj.insert("properties".to_owned(), Value::Object(Map::new()));
    }
    projected
}

// ---------------------------------------------------------------------------
// Tool names, aliases, and argument validation
// ---------------------------------------------------------------------------

/// Maps legacy/short tool aliases onto their canonical MCP tool name.
pub fn normalize_tool_name(name: &str) -> &str {
    match name {
        "apps" => "list_apps",
        "windows" => "list_windows",
        "screenshot" => "get_window_state",
        "key" => "press_key",
        "type" => "type_text",
        _ => name,
    }
}

/// Returns true if `name` (or its normalized alias) is a known Computer Use tool.
pub fn is_known_tool_name(name: &str) -> bool {
    TOOL_NAMES.contains(&normalize_tool_name(name))
}

/// Returns true if `name` (or its normalized alias) drives desktop state
/// (`destructiveHint: true`).
pub fn is_interactive_tool_name(name: &str) -> bool {
    INTERACTIVE_TOOL_NAMES.contains(&normalize_tool_name(name))
}

/// Returns true if `name` (or its normalized alias) only operates as a foreground takeover.
pub fn is_foreground_only_tool_name(name: &str) -> bool {
    normalize_tool_name(name) == "activate_window"
}

/// Resolves whether a tool call's desktop activity is `"foreground"` or `"background"`.
pub fn resolve_activity_delivery(name: &str, args: &Map<String, Value>) -> &'static str {
    if is_foreground_only_tool_name(name) {
        return "foreground";
    }
    if args.get("mode").and_then(Value::as_str) == Some("foreground") {
        return "foreground";
    }
    "background"
}

fn tool_arg_aliases(name: &str) -> &'static [(&'static str, &'static str)] {
    match name {
        "click" => &[
            ("button", "mouse_button"),
            ("mouseButton", "mouse_button"),
            ("count", "click_count"),
            ("clickCount", "click_count"),
        ],
        "invoke_element" => &[("elementId", "element_id"), ("element_action", "action")],
        "set_element_value" => &[("elementId", "element_id")],
        "find_elements" => &[
            ("snapshotId", "snapshot_id"),
            ("maxResults", "max_results"),
            ("automationId", "automation_id"),
        ],
        "get_window_state" => &[
            ("includeScreenshot", "include_screenshot"),
            ("includeText", "include_text"),
            ("maxDimension", "max_dimension"),
            ("treeMaxNodes", "tree_max_nodes"),
        ],
        "scroll" => &[("scroll_x", "scrollX"), ("scroll_y", "scrollY")],
        "drag" => &[
            ("fromX", "from_x"),
            ("fromY", "from_y"),
            ("toX", "to_x"),
            ("toY", "to_y"),
        ],
        _ => &[],
    }
}

fn json_values_equal(left: &Value, right: &Value) -> bool {
    if left == right {
        return true;
    }
    if let (Some(a), Some(b)) = (left.as_f64(), right.as_f64()) {
        return a == b;
    }
    false
}

/// Rewrites recognized argument aliases onto their canonical schema keys,
/// rejecting conflicting alias+canonical pairs.
pub fn rewrite_argument_aliases(name: &str, args: &mut Map<String, Value>) -> Result<(), String> {
    let canonical_name = normalize_tool_name(name);
    for &(from, to) in tool_arg_aliases(canonical_name) {
        let Some(from_val) = args.get(from).cloned() else {
            continue;
        };
        if let Some(to_val) = args.get(to) {
            if !json_values_equal(&from_val, to_val) {
                return Err(format!(
                    "{canonical_name} takes {to}, not both {to} and {from}."
                ));
            }
        } else {
            args.insert(to.to_owned(), from_val);
        }
        args.remove(from);
    }
    Ok(())
}

/// Rejects arguments not accepted by `name` in `catalog`, ignoring `_`-prefixed
/// MCP metadata keys and diagnosing inlined window fields.
pub fn reject_unknown_arguments(
    name: &str,
    args: &Map<String, Value>,
    catalog: &[ComputerUseToolSpec],
) -> Result<(), String> {
    let canonical_name = normalize_tool_name(name);
    let Some(properties) = catalog
        .iter()
        .find(|spec| spec.name == canonical_name)
        .and_then(|spec| spec.input_schema.get("properties"))
        .and_then(Value::as_object)
    else {
        return Ok(());
    };

    let mut accepted: Vec<&str> = properties.keys().map(String::as_str).collect();
    let unknown: Vec<&str> = args
        .keys()
        .map(String::as_str)
        .filter(|key| !key.starts_with('_') && !properties.contains_key(*key))
        .collect();
    if unknown.is_empty() {
        return Ok(());
    }

    let inlined_window = properties.contains_key("window")
        && unknown.iter().all(|key| WINDOW_FIELD_NAMES.contains(key));
    accepted.sort_unstable();
    let suffix = if inlined_window {
        format!(" {WINDOW_SHAPE_ERROR}")
    } else {
        String::new()
    };
    Err(format!(
        "{canonical_name} does not take {}. It accepts: {}.{suffix}",
        unknown.join(", "),
        accepted.join(", ")
    ))
}

/// Reads a required finite number from a JSON number or strictly-numeric string.
pub fn read_number(value: Option<&Value>, name: &str) -> Result<f64, String> {
    match value {
        Some(Value::Number(num)) => num
            .as_f64()
            .filter(|n| n.is_finite())
            .ok_or_else(|| format!("{name} is required")),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Err(format!("{name} is required"));
            }
            trimmed
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite())
                .ok_or_else(|| format!("{name} is required"))
        }
        _ => Err(format!("{name} is required")),
    }
}

/// Reads a required non-empty string argument.
pub fn read_string(value: Option<&Value>, name: &str) -> Result<String, String> {
    match value.and_then(Value::as_str) {
        Some(text) if !text.is_empty() => Ok(text.to_owned()),
        _ => Err(format!("{name} is required")),
    }
}

/// Reads and validates a `{ app, id, ... }` target window object.
pub fn read_window(value: Option<&Value>) -> Result<ComputerUseWindow, String> {
    let Some(obj) = value.and_then(Value::as_object) else {
        return Err(WINDOW_SHAPE_ERROR.to_owned());
    };
    let id = match obj.get("id") {
        Some(Value::Number(num)) => num.as_f64().filter(|n| n.is_finite()),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse::<f64>().ok().filter(|n| n.is_finite())
            }
        }
        _ => None,
    };
    let app = obj
        .get("app")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty());
    let (Some(id), Some(app)) = (id, app) else {
        return Err(WINDOW_SHAPE_ERROR.to_owned());
    };
    Ok(ComputerUseWindow {
        app: app.to_owned(),
        id,
        title: obj.get("title").and_then(Value::as_str).map(str::to_owned),
        x: obj
            .get("x")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite()),
        y: obj
            .get("y")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite()),
        width: obj
            .get("width")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite()),
        height: obj
            .get("height")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite()),
        minimized: None,
        extra: Map::new(),
    })
}

/// Best-effort window reader used as a baseline for result trimming.
pub fn read_optional_window(value: Option<&Value>) -> Option<ComputerUseWindow> {
    read_window(value).ok()
}

/// Reads and validates delivery `mode` (`"background"` default or `"foreground"`).
pub fn read_mode(value: Option<&Value>) -> Result<&'static str, String> {
    match value {
        None => Ok("background"),
        Some(Value::String(text)) if text == "background" => Ok("background"),
        Some(Value::String(text)) if text == "foreground" => Ok("foreground"),
        _ => Err("mode must be \"background\" or \"foreground\"".to_owned()),
    }
}

/// Reads and validates input verification level (`"fast"` default, `"none"`, or `"effect"`).
pub fn read_verify(value: Option<&Value>) -> Result<&'static str, String> {
    match value {
        None => Ok("fast"),
        Some(Value::String(text)) if text == "none" => Ok("none"),
        Some(Value::String(text)) if text == "fast" => Ok("fast"),
        Some(Value::String(text)) if text == "effect" => Ok("effect"),
        _ => Err("verify must be \"none\", \"fast\", or \"effect\"".to_owned()),
    }
}

/// Reads and validates post-action `observe` mode (`"none"` default, `"text"`, `"screenshot"`, or `"both"`).
pub fn read_observe(value: Option<&Value>) -> Result<&'static str, String> {
    match value {
        None => Ok("none"),
        Some(Value::String(text)) if text == "none" => Ok("none"),
        Some(Value::String(text)) if text == "text" => Ok("text"),
        Some(Value::String(text)) if text == "screenshot" => Ok("screenshot"),
        Some(Value::String(text)) if text == "both" => Ok("both"),
        _ => Err("observe must be \"none\", \"text\", \"screenshot\", or \"both\"".to_owned()),
    }
}

/// Reads and validates an invocable accessibility element action.
pub fn read_element_action(value: Option<&Value>) -> Result<&'static str, String> {
    if let Some(action) = value.and_then(Value::as_str)
        && let Some(&matched) = COMPUTER_USE_INVOKABLE_ELEMENT_ACTIONS
            .iter()
            .find(|&&candidate| candidate == action)
    {
        return Ok(matched);
    }
    Err("action is not a supported accessibility element action".to_owned())
}

fn step_accepted_keys(action: &str) -> Option<&'static [&'static str]> {
    match action {
        "invoke_element" => Some(&["action", "element_id", "element_action"]),
        "set_element_value" => Some(&["action", "element_id", "value"]),
        "press_key" => Some(&["action", "key"]),
        "type_text" => Some(&["action", "text"]),
        _ => None,
    }
}

fn read_required_step_string(
    value: Option<&Value>,
    index: usize,
    name: &str,
    allow_empty: bool,
) -> Result<String, String> {
    match value.and_then(Value::as_str) {
        Some(text) if allow_empty || !text.is_empty() => Ok(text.to_owned()),
        _ => Err(format!("steps[{index}].{name} must be a string")),
    }
}

/// Reads and validates 1..=32 deterministic steps for `perform`.
pub fn read_perform_steps(value: Option<&Value>) -> Result<Vec<ComputerUsePerformStep>, String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Err("steps must contain 1 to 32 actions".to_owned());
    };
    if items.is_empty() || items.len() > 32 {
        return Err("steps must contain 1 to 32 actions".to_owned());
    }

    let mut steps = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let Some(record) = item.as_object() else {
            return Err(format!("steps[{index}] must be an object"));
        };
        let action = record.get("action").and_then(Value::as_str);
        if let Some(action_name) = action
            && let Some(accepted) = step_accepted_keys(action_name)
        {
            let unknown: Vec<&str> = record
                .keys()
                .map(String::as_str)
                .filter(|key| !accepted.contains(key))
                .collect();
            if !unknown.is_empty() {
                return Err(format!(
                    "steps[{index}] does not take {}. {action_name} accepts: {}.",
                    unknown.join(", "),
                    accepted.join(", ")
                ));
            }
        }

        let step = match action {
            Some("invoke_element") => ComputerUsePerformStep::InvokeElement {
                element_id: read_required_step_string(
                    record.get("element_id"),
                    index,
                    "element_id",
                    false,
                )?,
                element_action: read_element_action(record.get("element_action"))?.to_owned(),
            },
            Some("set_element_value") => ComputerUsePerformStep::SetElementValue {
                element_id: read_required_step_string(
                    record.get("element_id"),
                    index,
                    "element_id",
                    false,
                )?,
                value: read_required_step_string(record.get("value"), index, "value", true)?,
            },
            Some("press_key") => ComputerUsePerformStep::PressKey {
                key: read_required_step_string(record.get("key"), index, "key", false)?,
            },
            Some("type_text") => ComputerUsePerformStep::TypeText {
                text: read_required_step_string(record.get("text"), index, "text", true)?,
            },
            _ => return Err(format!("steps[{index}].action is not supported")),
        };
        steps.push(step);
    }
    Ok(steps)
}

/// Reads an optional integer bounded to `[minimum, maximum]`.
pub fn read_bounded_integer(
    value: Option<&Value>,
    name: &str,
    minimum: i64,
    maximum: i64,
) -> Result<Option<i64>, String> {
    if value.is_none() {
        return Ok(None);
    }
    let number = read_number(value, name)?;
    if !number.is_finite()
        || number.fract() != 0.0
        || number < (minimum as f64)
        || number > (maximum as f64)
    {
        return Err(format!(
            "{name} must be an integer from {minimum} to {maximum}"
        ));
    }
    let integer = number as i64;
    if integer < minimum || integer > maximum {
        return Err(format!(
            "{name} must be an integer from {minimum} to {maximum}"
        ));
    }
    Ok(Some(integer))
}

/// Reads an optional `click_count` (must be `1` or `2`).
pub fn read_click_count(value: Option<&Value>) -> Result<Option<i64>, String> {
    if value.is_none() {
        return Ok(None);
    }
    let count = read_number(value, "click_count")?;
    if !count.is_finite() || count.fract() != 0.0 || count < 1.0 || count > 2.0 {
        return Err("click_count must be 1 or 2".to_owned());
    }
    Ok(Some(count as i64))
}

/// Reads an optional `mouse_button` (`left`, `right`, `middle`, `l`, `r`, or `m`).
pub fn read_mouse_button(value: Option<&Value>) -> Result<Option<String>, String> {
    let Some(val) = value else {
        return Ok(None);
    };
    match val.as_str() {
        Some(button @ ("left" | "right" | "middle" | "l" | "r" | "m")) => {
            Ok(Some(button.to_owned()))
        }
        _ => Err("mouse_button must be left, right, or middle".to_owned()),
    }
}

// ---------------------------------------------------------------------------
// Result trimming and MCP content formatting (mirrors resultTrim.ts + toolRegistry.ts)
// ---------------------------------------------------------------------------

fn is_minimized(window: &ComputerUseWindow) -> bool {
    window.minimized == Some(true)
}

/// Returns true when `actual` adds no new identity, title, geometry, or
/// minimized-state information beyond `known`.
pub fn window_adds_nothing(
    known: Option<&ComputerUseWindow>,
    actual: Option<&ComputerUseWindow>,
) -> bool {
    let Some(actual) = actual else {
        return true;
    };
    let Some(known) = known else {
        return false;
    };
    if is_minimized(known) != is_minimized(actual) {
        return false;
    }
    known.app == actual.app
        && known.id == actual.id
        && known.title == actual.title
        && known.x == actual.x
        && known.y == actual.y
        && known.width == actual.width
        && known.height == actual.height
}

/// Returns true when an interactive result should echo `actual` instead of
/// omitting it.
pub fn should_echo_window(
    requested: Option<&ComputerUseWindow>,
    actual: Option<&ComputerUseWindow>,
) -> bool {
    let Some(actual) = actual else {
        return false;
    };
    !window_adds_nothing(requested, Some(actual))
}

/// Returns true when `target` adds no role/name and merely restates `window.id`.
pub fn delivery_target_adds_nothing(
    target: Option<&ComputerUseDeliveryTarget>,
    window: Option<&ComputerUseWindow>,
) -> bool {
    let Some(target) = target else {
        return true;
    };
    if target.role.is_some() || target.name.is_some() {
        return false;
    }
    window.is_some_and(|win| target.id == win.id.to_string())
}

fn trim_delivery(
    delivery: &ComputerUseDeliveryReport,
    window: Option<&ComputerUseWindow>,
) -> Value {
    let mut map = match serde_json::to_value(delivery) {
        Ok(Value::Object(obj)) => obj,
        _ => Map::new(),
    };
    if delivery_target_adds_nothing(delivery.target.as_ref(), window) {
        map.remove("target");
    }
    Value::Object(map)
}

/// Strips the internal `"mode"` lane label (`"passive"` / `"interactive"`) from a JSON object.
pub fn omit_lane_mode(value: &Value) -> Value {
    match value {
        Value::Object(obj) => {
            let mut cloned = obj.clone();
            cloned.remove("mode");
            Value::Object(cloned)
        }
        _ => value.clone(),
    }
}

/// Trims an observation, dropping its nested `window` when it repeats `window`
/// and stripping the internal lane `mode`.
pub fn trim_observation(
    observation: ComputerUseObservation,
    window: Option<&ComputerUseWindow>,
) -> Value {
    match observation {
        ComputerUseObservation::Err { ok, error } => json!({ "ok": ok, "error": error }),
        ComputerUseObservation::Ok { ok, state } => {
            let drop_window = window_adds_nothing(window, Some(&state.window));
            let state_value = serde_json::to_value(&*state).unwrap_or(Value::Null);
            let mut stripped = omit_lane_mode(&state_value);
            if drop_window && let Some(obj) = stripped.as_object_mut() {
                obj.remove("window");
            }
            json!({ "ok": ok, "state": stripped })
        }
    }
}

/// Emits an interactive result with redundant window echoes, id-restating
/// delivery targets, and nested observation windows removed.
pub fn trim_interactive_result(
    result: ComputerUseInteractiveResult,
    requested_window: Option<&ComputerUseWindow>,
    always_echo_window: bool,
) -> Value {
    let known = result.window.as_ref().or(requested_window);
    let echo = if always_echo_window {
        result.window.is_some()
    } else {
        should_echo_window(requested_window, result.window.as_ref())
    };

    let mut trimmed = Map::new();
    trimmed.insert("ok".to_owned(), Value::Bool(result.ok));
    if echo
        && let Some(ref win) = result.window
        && let Ok(win_val) = serde_json::to_value(win)
    {
        trimmed.insert("window".to_owned(), win_val);
    }
    if result.ok {
        if let Some(ref delivery) = result.delivery {
            trimmed.insert("delivery".to_owned(), trim_delivery(delivery, known));
        }
        if let Some(observation) = result.observation {
            trimmed.insert(
                "observation".to_owned(),
                trim_observation(observation, known),
            );
        }
    } else if let Some(ref refused) = result.refused
        && let Ok(refused_val) = serde_json::to_value(refused)
    {
        trimmed.insert("refused".to_owned(), refused_val);
    }
    Value::Object(trimmed)
}

/// Emits a `perform` batch result with the window stated once at the top level
/// and per-step entries trimmed to their outcome detail.
pub fn trim_perform_result(
    ok: bool,
    window: &ComputerUseWindow,
    steps: &[Value],
    failed: Option<Value>,
    observation: Option<ComputerUseObservation>,
) -> Value {
    let mut trimmed_steps = Vec::with_capacity(steps.len());
    for (fallback_index, step) in steps.iter().enumerate() {
        let Some(step_obj) = step.as_object() else {
            trimmed_steps.push(step.clone());
            continue;
        };
        let Some(result_val) = step_obj.get("result") else {
            trimmed_steps.push(step.clone());
            continue;
        };
        let index = step_obj
            .get("index")
            .cloned()
            .unwrap_or_else(|| Value::from(fallback_index));
        let action = step_obj.get("action").cloned().unwrap_or(Value::Null);

        if let Ok(result) =
            serde_json::from_value::<ComputerUseInteractiveResult>(result_val.clone())
        {
            let mut entry = Map::new();
            entry.insert("index".to_owned(), index);
            entry.insert("action".to_owned(), action);
            entry.insert("ok".to_owned(), Value::Bool(result.ok));
            if result.ok {
                if let Some(ref delivery) = result.delivery {
                    entry.insert(
                        "delivery".to_owned(),
                        trim_delivery(delivery, result.window.as_ref().or(Some(window))),
                    );
                }
            } else if let Some(ref refused) = result.refused
                && let Ok(refused_val) = serde_json::to_value(refused)
            {
                entry.insert("refused".to_owned(), refused_val);
            }
            trimmed_steps.push(Value::Object(entry));
        } else {
            trimmed_steps.push(step.clone());
        }
    }

    let mut trimmed = Map::new();
    trimmed.insert("ok".to_owned(), Value::Bool(ok));
    trimmed.insert("mode".to_owned(), Value::String("batch".to_owned()));
    trimmed.insert(
        "window".to_owned(),
        serde_json::to_value(window).unwrap_or(Value::Null),
    );
    trimmed.insert("steps".to_owned(), Value::Array(trimmed_steps));
    if let Some(failed_val) = failed {
        trimmed.insert("failed".to_owned(), failed_val);
    }
    if let Some(obs) = observation {
        trimmed.insert(
            "observation".to_owned(),
            trim_observation(obs, Some(window)),
        );
    }
    Value::Object(trimmed)
}

fn parse_scale_prefix(after_divide: &str) -> Option<&str> {
    let bytes = after_divide.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        let mut j = i + 1;
        while j < bytes.len() && bytes[j].is_ascii_digit() {
            j += 1;
        }
        if j > i + 1 {
            return Some(&after_divide[..j]);
        }
    }
    if i > 0 {
        Some(&after_divide[..i])
    } else {
        None
    }
}

/// Compacts verbose capture downscale prose to the coordinate rule and scale factor.
pub fn compact_screenshot_note(note: &str) -> String {
    let rest = if let Some(after) = note.strip_prefix("Screenshot was downscaled") {
        after
    } else if let Some(after) = note.strip_prefix("Screenshot is") {
        after
    } else {
        return note.to_owned();
    };
    if let Some(first) = rest.chars().next()
        && (first.is_ascii_alphanumeric() || first == '_')
    {
        return note.to_owned();
    }

    let first_line = rest
        .split(['\n', '\r', '\u{2028}', '\u{2029}'])
        .next()
        .unwrap_or("");
    const MARKER: &str = "DIVIDE it by ";
    for (idx, _) in first_line.rmatch_indices(MARKER) {
        let after_marker = &first_line[idx + MARKER.len()..];
        if let Some(scale) = parse_scale_prefix(after_marker) {
            return format!(
                "Screenshot downscaled: divide screenshot x/y by {scale} for window coordinates."
            );
        }
    }
    note.to_owned()
}

fn format_text(text: String, notes: &[String]) -> String {
    if notes.is_empty() {
        return text;
    }
    let joined = notes
        .iter()
        .map(|note| format!("- {note}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!("{text}\n\nComputer Use backend notes:\n{joined}")
}

fn compact_window_state(state: &Map<String, Value>) -> (Value, Vec<Value>) {
    let mut compact = Map::with_capacity(state.len());
    for (key, value) in state {
        if key == "mode" || key == "screenshots" || key == "notes" {
            continue;
        }
        compact.insert(key.clone(), value.clone());
    }

    let mut screenshot_metadata = Vec::new();
    let mut images = Vec::new();
    if let Some(Value::Array(shots)) = state.get("screenshots") {
        for shot in shots {
            if let Some(shot_obj) = shot.as_object() {
                let mut meta = shot_obj.clone();
                meta.remove("data");
                screenshot_metadata.push(Value::Object(meta));
                images.push(json!({
                    "type": "image",
                    "data": shot_obj.get("data").cloned().unwrap_or(Value::Null),
                    "mimeType": shot_obj.get("mimeType").cloned().unwrap_or(Value::Null),
                }));
            } else {
                screenshot_metadata.push(shot.clone());
            }
        }
    }
    compact.insert("screenshots".to_owned(), Value::Array(screenshot_metadata));

    if let Some(Value::Array(notes)) = state.get("notes") {
        let compacted_notes: Vec<Value> = notes
            .iter()
            .map(|item| match item.as_str() {
                Some(text) => Value::String(compact_screenshot_note(text)),
                None => item.clone(),
            })
            .collect();
        compact.insert("notes".to_owned(), Value::Array(compacted_notes));
    }

    (Value::Object(compact), images)
}

/// Formats a tool result into MCP `content` blocks, moving screenshot payloads
/// to `image` items, compacting downscale notes, and appending backend notes.
pub fn format_tool_result(name: &str, result: &Value, notes: &[String]) -> Value {
    let canonical = normalize_tool_name(name);
    let direct_state = if canonical == "get_window_state" {
        result.as_object()
    } else {
        None
    };
    let observed_state = if direct_state.is_none() {
        result
            .get("observation")
            .and_then(Value::as_object)
            .filter(|obs| obs.get("ok").and_then(Value::as_bool) == Some(true))
            .and_then(|obs| obs.get("state"))
            .and_then(Value::as_object)
    } else {
        None
    };

    if let Some(state) = direct_state.or(observed_state) {
        let (compact_state, images) = compact_window_state(state);
        let metadata = if direct_state.is_some() {
            compact_state
        } else {
            let mut wrapper = result.as_object().cloned().unwrap_or_default();
            wrapper.insert(
                "observation".to_owned(),
                json!({
                    "ok": true,
                    "state": compact_state,
                }),
            );
            Value::Object(wrapper)
        };
        let text = serde_json::to_string(&metadata).unwrap_or_else(|_| "null".to_owned());
        let mut content = Vec::with_capacity(1 + images.len());
        content.push(json!({
            "type": "text",
            "text": format_text(text, notes),
        }));
        content.extend(images);
        return json!({ "content": content });
    }

    let text = serde_json::to_string(result).unwrap_or_else(|_| "null".to_owned());
    json!({
        "content": [
            {
                "type": "text",
                "text": format_text(text, notes),
            }
        ]
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::*;
    use crate::computer_use::types::{
        ComputerUseDeliveryTarget, ComputerUseRefusal, ComputerUseScreenshot,
        ComputerUseWindowState,
    };

    fn sample_window() -> ComputerUseWindow {
        ComputerUseWindow {
            app: "/Applications/Editor.app".to_owned(),
            id: 1265.0,
            title: Some("Untitled".to_owned()),
            x: Some(0.0),
            y: Some(38.0),
            width: Some(1200.0),
            height: Some(800.0),
            minimized: None,
            extra: Map::new(),
        }
    }

    fn sample_state(window: ComputerUseWindow) -> ComputerUseWindowState {
        ComputerUseWindowState {
            accessibility: Value::Null,
            mode: Some("passive".to_owned()),
            notes: None,
            screenshots: Vec::new(),
            window,
            extra: Map::new(),
        }
    }

    #[test]
    fn catalog_matches_expected_tools_and_annotations() {
        let catalog = build_tool_catalog();
        let names: Vec<&str> = catalog.iter().map(|spec| spec.name).collect();
        assert_eq!(names, TOOL_NAMES);
        assert_eq!(catalog.len(), 18);

        let interactive_names: Vec<&str> = catalog
            .iter()
            .filter(|spec| is_interactive_tool_name(spec.name))
            .map(|spec| spec.name)
            .collect();
        assert_eq!(interactive_names, INTERACTIVE_TOOL_NAMES);

        for spec in &catalog {
            assert_eq!(
                spec.input_schema.get("additionalProperties"),
                Some(&Value::Bool(false)),
                "tool {} missing additionalProperties: false",
                spec.name
            );
            assert!(
                spec.input_schema
                    .get("properties")
                    .is_some_and(Value::is_object),
                "tool {} missing properties",
                spec.name
            );
            let expected_destructive = !READ_ONLY_TOOL_NAMES.contains(&spec.name)
                && !SESSION_TOOL_NAMES.contains(&spec.name);
            assert_eq!(
                spec.annotations
                    .get("destructiveHint")
                    .and_then(Value::as_bool),
                Some(expected_destructive)
            );
            assert!(
                spec.published_input_schema
                    .get("additionalProperties")
                    .is_none()
            );
        }

        // Verify perform union collapsed into an enum discriminator with shared required=["action"].
        let perform = catalog
            .iter()
            .find(|spec| spec.name == "perform")
            .expect("perform tool");
        let step_items = &perform.published_input_schema["properties"]["steps"]["items"];
        assert_eq!(step_items["type"], json!("object"));
        assert_eq!(step_items["required"], json!(["action"]));
        assert_eq!(
            step_items["properties"]["action"]["enum"],
            json!([
                "invoke_element",
                "set_element_value",
                "press_key",
                "type_text"
            ])
        );
        assert!(step_items.get("oneOf").is_none());
    }

    #[test]
    fn core_skill_and_instructions_stay_in_sync_with_plugin_json() {
        assert_eq!(computer_use_core_skill(), COMPUTER_USE_CORE_SKILL);
        let instructions = computer_use_mcp_instructions();
        assert!(instructions.contains("load the computer-use skill by name"));
        assert!(instructions.contains("Work in the background:"));
        assert!(instructions.contains("computer_use.enable"));
    }

    #[test]
    fn tool_name_normalization_and_classification() {
        assert_eq!(normalize_tool_name("apps"), "list_apps");
        assert_eq!(normalize_tool_name("windows"), "list_windows");
        assert_eq!(normalize_tool_name("screenshot"), "get_window_state");
        assert_eq!(normalize_tool_name("key"), "press_key");
        assert_eq!(normalize_tool_name("type"), "type_text");
        assert_eq!(normalize_tool_name("click"), "click");

        assert!(is_known_tool_name("type"));
        assert!(!is_known_tool_name("unknown_tool"));
        assert!(is_interactive_tool_name("type"));
        assert!(!is_interactive_tool_name("screenshot"));
        assert!(is_foreground_only_tool_name("activate_window"));
        assert!(!is_foreground_only_tool_name("launch_app"));

        let mut args = Map::new();
        assert_eq!(
            resolve_activity_delivery("activate_window", &args),
            "foreground"
        );
        assert_eq!(resolve_activity_delivery("launch_app", &args), "background");
        args.insert("mode".to_owned(), json!("foreground"));
        assert_eq!(resolve_activity_delivery("launch_app", &args), "foreground");
    }

    #[test]
    fn argument_aliases_rewrite_and_detect_collisions() {
        let mut args = json!({
            "window": { "app": "calc", "id": 1 },
            "x": 10,
            "y": 20,
            "button": "right"
        })
        .as_object()
        .cloned()
        .expect("object");
        rewrite_argument_aliases("click", &mut args).expect("rewrite");
        assert_eq!(args.get("mouse_button"), Some(&json!("right")));
        assert!(!args.contains_key("button"));

        let mut colliding = json!({
            "window": { "app": "calc", "id": 1 },
            "x": 1,
            "y": 2,
            "button": "right",
            "mouse_button": "left"
        })
        .as_object()
        .cloned()
        .expect("object");
        let err = rewrite_argument_aliases("click", &mut colliding).expect_err("collision");
        assert_eq!(
            err,
            "click takes mouse_button, not both mouse_button and button."
        );

        let mut invoke_args = json!({
            "window": { "app": "calc", "id": 1 },
            "elementId": "s1:2",
            "element_action": "scroll"
        })
        .as_object()
        .cloned()
        .expect("object");
        rewrite_argument_aliases("invoke_element", &mut invoke_args).expect("rewrite");
        assert_eq!(invoke_args.get("element_id"), Some(&json!("s1:2")));
        assert_eq!(invoke_args.get("action"), Some(&json!("scroll")));

        // Validate every alias points to a canonical schema property and does not shadow one.
        let catalog = build_tool_catalog();
        for spec in &catalog {
            let props = spec.input_schema["properties"]
                .as_object()
                .expect("properties");
            for &(alias, canonical) in tool_arg_aliases(spec.name) {
                assert!(
                    props.contains_key(canonical),
                    "{} missing canonical {canonical}",
                    spec.name
                );
                assert!(
                    !props.contains_key(alias),
                    "{} alias {alias} shadows schema property",
                    spec.name
                );
            }
        }
    }

    #[test]
    fn unknown_arguments_rejection_and_meta_keys() {
        let catalog = build_tool_catalog();

        let scroll_args = json!({
            "window": { "app": "Brave", "id": 7 },
            "x": 1,
            "y": 2,
            "scrollX": 0,
            "scrollY": 100,
            "direction": "down"
        })
        .as_object()
        .cloned()
        .expect("object");
        let err = reject_unknown_arguments("scroll", &scroll_args, &catalog).expect_err("unknown");
        assert!(err.starts_with("scroll does not take direction. It accepts: "));
        assert!(err.contains("scrollY"));
        assert!(!err.contains("whole window object"));

        // Inlined window fields trigger WINDOW_SHAPE_ERROR.
        let inlined_args = json!({
            "app": "Brave",
            "id": 7
        })
        .as_object()
        .cloned()
        .expect("object");
        let inlined_err = reject_unknown_arguments("get_window_state", &inlined_args, &catalog)
            .expect_err("inlined window");
        assert!(inlined_err.contains(WINDOW_SHAPE_ERROR));

        // `_`-prefixed metadata keys are tolerated.
        let meta_args = json!({
            "window": { "app": "Brave", "id": 7 },
            "element_id": "s1:2",
            "action": "invoke",
            "_meta": { "trace": "abc" }
        })
        .as_object()
        .cloned()
        .expect("object");
        reject_unknown_arguments("invoke_element", &meta_args, &catalog).expect("meta tolerated");
    }

    #[test]
    fn argument_readers_validate_inputs() {
        assert_eq!(read_mode(None), Ok("background"));
        assert_eq!(read_mode(Some(&json!("foreground"))), Ok("foreground"));
        assert_eq!(
            read_mode(Some(&json!("automatic"))),
            Err("mode must be \"background\" or \"foreground\"".to_owned())
        );

        assert_eq!(read_verify(None), Ok("fast"));
        assert_eq!(read_verify(Some(&json!("effect"))), Ok("effect"));
        assert_eq!(
            read_verify(Some(&json!("full"))),
            Err("verify must be \"none\", \"fast\", or \"effect\"".to_owned())
        );

        assert_eq!(read_observe(None), Ok("none"));
        assert_eq!(read_observe(Some(&json!("both"))), Ok("both"));
        assert_eq!(
            read_observe(Some(&json!("texts"))),
            Err("observe must be \"none\", \"text\", \"screenshot\", or \"both\"".to_owned())
        );

        assert_eq!(read_element_action(Some(&json!("invoke"))), Ok("invoke"));
        assert_eq!(
            read_element_action(Some(&json!("set_value"))),
            Err("action is not a supported accessibility element action".to_owned())
        );

        assert_eq!(read_bounded_integer(None, "steps", 1, 200), Ok(None));
        assert_eq!(
            read_bounded_integer(Some(&json!(200)), "steps", 1, 200),
            Ok(Some(200))
        );
        assert_eq!(
            read_bounded_integer(Some(&json!(0)), "steps", 1, 200),
            Err("steps must be an integer from 1 to 200".to_owned())
        );
        assert_eq!(
            read_bounded_integer(Some(&json!(1.5)), "steps", 1, 200),
            Err("steps must be an integer from 1 to 200".to_owned())
        );

        assert_eq!(read_click_count(None), Ok(None));
        assert_eq!(read_click_count(Some(&json!(2))), Ok(Some(2)));
        assert_eq!(
            read_click_count(Some(&json!(3))),
            Err("click_count must be 1 or 2".to_owned())
        );

        assert_eq!(read_mouse_button(None), Ok(None));
        assert_eq!(
            read_mouse_button(Some(&json!("m"))),
            Ok(Some("m".to_owned()))
        );
        assert_eq!(
            read_mouse_button(Some(&json!("primary"))),
            Err("mouse_button must be left, right, or middle".to_owned())
        );

        assert_eq!(read_number(Some(&json!(" 42.5 ")), "x"), Ok(42.5));
        assert_eq!(
            read_number(Some(&json!("")), "x"),
            Err("x is required".to_owned())
        );
        assert_eq!(
            read_string(Some(&json!("")), "app"),
            Err("app is required".to_owned())
        );

        let win = read_window(Some(&json!({
            "app": "calc",
            "id": 1,
            "source": "atspi"
        })))
        .expect("valid window");
        assert_eq!(win.app, "calc");
        assert_eq!(win.id, 1.0);
        assert!(win.extra.is_empty());
        assert!(read_window(Some(&json!(7159))).is_err());
        assert!(read_optional_window(Some(&json!({ "id": 1 }))).is_none());
    }

    #[test]
    fn perform_steps_validation() {
        let valid = json!([
            { "action": "invoke_element", "element_id": "s1:2", "element_action": "invoke" },
            { "action": "set_element_value", "element_id": "s1:3", "value": "" },
            { "action": "press_key", "key": "Enter" },
            { "action": "type_text", "text": "" }
        ]);
        let parsed = read_perform_steps(Some(&valid)).expect("valid steps");
        assert_eq!(parsed.len(), 4);

        let unknown_key = json!([
            { "action": "invoke_element", "element_id": "s1:2", "element_action": "invoke", "dy": 1 }
        ]);
        let err = read_perform_steps(Some(&unknown_key)).expect_err("unknown step key");
        assert_eq!(
            err,
            "steps[0] does not take dy. invoke_element accepts: action, element_id, element_action."
        );

        let bad_action = json!([{ "action": "constructor" }]);
        assert_eq!(
            read_perform_steps(Some(&bad_action)),
            Err("steps[0].action is not supported".to_owned())
        );

        let empty = json!([]);
        assert_eq!(
            read_perform_steps(Some(&empty)),
            Err("steps must contain 1 to 32 actions".to_owned())
        );
    }

    #[test]
    fn result_trimming_and_downscale_compaction() {
        let win = sample_window();

        // Drops unchanged window echo and id-restating delivery target.
        let interactive = ComputerUseInteractiveResult {
            ok: true,
            mode: Some("interactive".to_owned()),
            window: Some(win.clone()),
            delivery: Some(ComputerUseDeliveryReport {
                delivered: "background".to_owned(),
                route: "event".to_owned(),
                target: Some(ComputerUseDeliveryTarget {
                    kind: "cg".to_owned(),
                    id: "1265".to_owned(),
                    role: None,
                    name: None,
                }),
                verified: "unverified".to_owned(),
                notes: None,
            }),
            refused: None,
            observation: None,
        };
        let trimmed = trim_interactive_result(interactive, Some(&win), false);
        assert_eq!(
            trimmed,
            json!({
                "ok": true,
                "delivery": {
                    "delivered": "background",
                    "route": "event",
                    "verified": "unverified"
                }
            })
        );

        // Always echo window on takeover.
        let takeover = ComputerUseInteractiveResult {
            ok: true,
            mode: Some("interactive".to_owned()),
            window: Some(win.clone()),
            delivery: Some(ComputerUseDeliveryReport {
                delivered: "foreground".to_owned(),
                route: "input".to_owned(),
                target: None,
                verified: "confirmed".to_owned(),
                notes: None,
            }),
            refused: None,
            observation: None,
        };
        let takeover_trimmed = trim_interactive_result(takeover, Some(&win), true);
        assert!(takeover_trimmed.get("window").is_some());

        // Refusal keeps changed window.
        let mut minimized_win = win.clone();
        minimized_win.minimized = Some(true);
        let refused = ComputerUseInteractiveResult {
            ok: false,
            mode: Some("interactive".to_owned()),
            window: Some(minimized_win),
            delivery: None,
            refused: Some(ComputerUseRefusal {
                code: "window_minimized".to_owned(),
                reason: "minimized".to_owned(),
                hint: "activate it".to_owned(),
            }),
            observation: None,
        };
        let refused_trimmed = trim_interactive_result(refused, Some(&win), false);
        assert_eq!(refused_trimmed["ok"], json!(false));
        assert_eq!(refused_trimmed["window"]["minimized"], json!(true));

        // Batch perform trimming states window once.
        let steps = vec![
            json!({
                "index": 0,
                "action": "set_element_value",
                "result": {
                    "ok": true,
                    "mode": "interactive",
                    "window": win,
                    "delivery": {
                        "delivered": "background",
                        "route": "accessibility",
                        "verified": "confirmed",
                        "target": { "kind": "ax", "id": "s1:4", "role": "AXTextField" }
                    }
                }
            }),
            json!({
                "index": 1,
                "action": "press_key",
                "result": {
                    "ok": true,
                    "mode": "interactive",
                    "window": win,
                    "delivery": {
                        "delivered": "background",
                        "route": "event",
                        "verified": "unverified",
                        "target": { "kind": "cg", "id": "1265" }
                    }
                }
            }),
        ];
        let batch = trim_perform_result(
            true,
            &win,
            &steps,
            None,
            Some(ComputerUseObservation::Ok {
                ok: true,
                state: Box::new(sample_state(win.clone())),
            }),
        );
        assert_eq!(batch["mode"], json!("batch"));
        assert!(batch["steps"][0]["delivery"]["target"].is_object());
        assert!(batch["steps"][1]["delivery"].get("target").is_none());
        assert_eq!(
            batch["observation"],
            json!({ "ok": true, "state": { "accessibility": null, "screenshots": [] } })
        );

        // Downscale note compaction.
        let verbose = "Screenshot was downscaled to 557x371 px (scale 0.4644) from the 1200x800 window to shrink the payload. To convert a coordinate you read from this screenshot into the window-relative coordinate for click/scroll/drag, DIVIDE it by 0.4644 (both x and y).";
        assert_eq!(
            compact_screenshot_note(verbose),
            "Screenshot downscaled: divide screenshot x/y by 0.4644 for window coordinates."
        );
        assert_eq!(
            compact_screenshot_note("Window is occluded; captured with Windows Graphics Capture."),
            "Window is occluded; captured with Windows Graphics Capture."
        );
    }

    #[test]
    fn format_tool_result_extracts_images_and_compacts_notes() {
        let state = ComputerUseWindowState {
            accessibility: Value::Null,
            mode: Some("passive".to_owned()),
            notes: Some(vec![
                "Screenshot was downscaled to 557x371 px (scale 0.4644) from the 1200x800 window to shrink the payload. To convert a coordinate you read from this screenshot into the window-relative coordinate for click/scroll/drag, DIVIDE it by 0.4644 (both x and y).".to_owned(),
            ]),
            screenshots: vec![ComputerUseScreenshot {
                data: "encoded".to_owned(),
                mime_type: "image/jpeg".to_owned(),
                extra: Map::from_iter([
                    ("id".to_owned(), json!("shot")),
                    ("zIndex".to_owned(), json!(0)),
                ]),
            }],
            window: ComputerUseWindow {
                app: "editor".to_owned(),
                id: 1.0,
                title: None,
                x: None,
                y: None,
                width: None,
                height: None,
                minimized: None,
                extra: Map::new(),
            },
            extra: Map::new(),
        };
        let state_val = serde_json::to_value(&state).expect("serialize state");
        let formatted = format_tool_result(
            "get_window_state",
            &state_val,
            &["Native helper unavailable.".to_owned()],
        );
        let content = formatted["content"].as_array().expect("content array");
        assert_eq!(content.len(), 2);
        let text = content[0]["text"].as_str().expect("text");
        assert!(text.contains(
            "Screenshot downscaled: divide screenshot x/y by 0.4644 for window coordinates."
        ));
        assert!(!text.contains("shrink the payload"));
        assert!(!text.contains("\"data\""));
        assert!(text.contains("Computer Use backend notes:\n- Native helper unavailable."));
        assert_eq!(
            content[1],
            json!({
                "type": "image",
                "data": "encoded",
                "mimeType": "image/jpeg"
            })
        );

        // Observed screenshot inside a perform batch is also extracted.
        let batch_val = json!({
            "ok": false,
            "mode": "batch",
            "window": { "app": "calc", "id": 1 },
            "steps": [],
            "failed": { "index": 0, "effect": "unknown" },
            "observation": {
                "ok": true,
                "state": {
                    "accessibility": null,
                    "mode": "passive",
                    "screenshots": [{ "data": "encoded2", "id": "shot", "mimeType": "image/png", "zIndex": 0 }],
                    "window": { "app": "calc", "id": 1 }
                }
            }
        });
        let batch_formatted = format_tool_result("perform", &batch_val, &[]);
        let batch_content = batch_formatted["content"].as_array().expect("content");
        assert_eq!(batch_content.len(), 2);
        assert!(
            !batch_content[0]["text"]
                .as_str()
                .expect("text")
                .contains("encoded2")
        );
        assert_eq!(
            batch_content[1],
            json!({
                "type": "image",
                "data": "encoded2",
                "mimeType": "image/png"
            })
        );
    }
}
