//! What an inline MCP app may ask of the server that produced it. The app's
//! HTML is untrusted: it reaches only tools the server offers to apps and the
//! user has not disabled, and only the one resource its tool declares.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Map, Value, json};

use super::client::McpClient;
use crate::native_supervisor::user_mcp::UserMcpTransport;

const MIME_TYPE: &str = "text/html;profile=mcp-app";
const MAX_RESOURCE_BYTES: usize = 256 * 1024;
const MAX_TOOL_PAGES: usize = 100;

/// One live upstream connection; an app never supplies a server or a command.
pub struct McpAppSession {
    pub session_id: String,
    pub thread_id: String,
    /// The resource each tool's result showed, which is all its app may name.
    pub apps: HashMap<String, String>,
    pub(super) upstream: Arc<Upstream>,
    pub(super) requests: HashMap<String, Arc<AtomicBool>>,
    pub(super) model_context: HashMap<String, Value>,
}

pub(super) struct Upstream {
    client: Mutex<McpClient>,
    disabled_tools: Vec<String>,
    timeout: Duration,
}

impl McpAppSession {
    /// Starts a stdio server and tells it that the host can show apps.
    pub fn connect(
        session_id: &str,
        thread_id: &str,
        command: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        disabled_tools: &[String],
        timeout: Duration,
    ) -> Result<Self, String> {
        let transport = UserMcpTransport::Stdio {
            command: command.to_owned(),
            args: args.to_vec(),
            env: env.clone(),
            cwd: None,
        };
        let capabilities = json!({
            "extensions": { "io.modelcontextprotocol/ui": { "mimeTypes": [MIME_TYPE] } },
        });
        let client = McpClient::start(&transport)
            .and_then(|mut client| {
                client.initialize("poracode-mcp-apps", &capabilities, Instant::now() + timeout)?;
                Some(client)
            })
            .ok_or("MCP App connection failed.")?;
        Ok(Self {
            session_id: session_id.to_owned(),
            thread_id: thread_id.to_owned(),
            apps: HashMap::new(),
            upstream: Arc::new(Upstream {
                client: Mutex::new(client),
                disabled_tools: disabled_tools.to_vec(),
                timeout,
            }),
            requests: HashMap::new(),
            model_context: HashMap::new(),
        })
    }
}

/// `readResource`, `listTools` and `callTool`, each against the server's current
/// tools so a removed one cannot be called from a stale list.
pub(super) fn perform(
    upstream: &Upstream,
    tool_name: &str,
    resource_uri: &str,
    action: &Value,
    cancelled: &AtomicBool,
) -> Option<Value> {
    let mut client = upstream.client.lock().ok()?;
    let mut request = |method: &str, params: Value| {
        client.request_unless(method, params, Instant::now() + upstream.timeout, cancelled)
    };
    let mut tools = Vec::new();
    let mut params = json!({});
    for _ in 0..MAX_TOOL_PAGES {
        let mut page = request("tools/list", params)?;
        match page["tools"].take() {
            Value::Array(found) => tools.extend(found),
            _ => return None,
        }
        let Some(cursor) = page["nextCursor"].as_str() else {
            break;
        };
        params = json!({ "cursor": cursor });
    }
    tools.retain(|tool| {
        tool["name"].as_str().is_some_and(|name| {
            !upstream
                .disabled_tools
                .iter()
                .any(|disabled| disabled == name)
        })
    });
    match action["type"].as_str()? {
        "listTools" => {
            tools.retain(|tool| visible_to(tool, "app"));
            Some(json!({ "tools": tools }))
        }
        "callTool" => {
            let name = action["name"].as_str()?;
            tools
                .iter()
                .find(|tool| tool["name"] == name && visible_to(tool, "app"))?;
            let mut params = json!({ "name": name });
            if let Some(arguments) = action.get("arguments").filter(|value| value.is_object()) {
                params["arguments"] = arguments.clone();
            }
            request("tools/call", params)
        }
        "readResource" => {
            tools
                .iter()
                .find(|tool| {
                    tool["name"] == tool_name
                        && (visible_to(tool, "model") || visible_to(tool, "app"))
                })
                .filter(|tool| declared_resource(tool) == Some(resource_uri))?;
            let read = request("resources/read", json!({ "uri": resource_uri }))?;
            let mut resource = read["contents"]
                .as_array()?
                .iter()
                .filter(|content| content["uri"] == resource_uri)
                .find_map(app_resource)?;
            // The content's own policy wins; a server may also list it.
            if resource["_meta"]["ui"].is_null()
                && let Some(listing) = request("resources/list", json!({}))
                && let Some(entry) = listing["resources"]
                    .as_array()
                    .and_then(|entries| entries.iter().find(|entry| entry["uri"] == resource_uri))
                && !entry["_meta"]["ui"].is_null()
            {
                resource["_meta"]["ui"] = entry["_meta"]["ui"].clone();
            }
            Some(json!({ "contents": [resource] }))
        }
        _ => None,
    }
}

/// Visibility is enforced separately for the model and the app.
fn visible_to(tool: &Value, audience: &str) -> bool {
    let Some(ui) = tool["_meta"].get("ui") else {
        return true;
    };
    let Some(ui) = ui.as_object() else {
        return false;
    };
    ui.get("visibility").is_none_or(|visibility| {
        visibility.as_array().is_some_and(|audiences| {
            audiences
                .iter()
                .all(|entry| entry == "model" || entry == "app")
                && audiences.iter().any(|entry| entry == audience)
        })
    })
}

fn declared_resource(tool: &Value) -> Option<&str> {
    let meta = &tool["_meta"];
    meta["ui"]
        .get("resourceUri")
        .unwrap_or(&meta["ui/resourceUri"])
        .as_str()
        .filter(|uri| uri.starts_with("ui://"))
}

/// An embedded app resource within the size limit, or nothing.
fn app_resource(content: &Value) -> Option<Value> {
    let uri = content["uri"]
        .as_str()
        .filter(|uri| uri.starts_with("ui://"))?;
    let mime: String = content["mimeType"]
        .as_str()?
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if !mime.eq_ignore_ascii_case(MIME_TYPE) {
        return None;
    }
    let text = match content["text"].as_str() {
        Some(text) => text.to_owned(),
        None => {
            let blob = content["blob"]
                .as_str()
                .filter(|blob| blob.len() <= MAX_RESOURCE_BYTES.div_ceil(3) * 4)?;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(blob)
                .ok()?;
            String::from_utf8(bytes).ok()?
        }
    };
    if text.trim().is_empty() || text.len() > MAX_RESOURCE_BYTES {
        return None;
    }
    let meta = content["_meta"]
        .as_object()
        .cloned()
        .unwrap_or_else(Map::new);
    let mut resource = json!({ "uri": uri, "mimeType": MIME_TYPE, "text": text });
    if !meta.is_empty() {
        resource["_meta"] = Value::Object(meta);
    }
    Some(resource)
}
