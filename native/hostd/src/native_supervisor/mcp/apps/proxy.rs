//! The MCP server an agent sees on a route: the upstream's tools as the model
//! may use them, and the app a result shows. The texts match the relay's filter
//! proxy, which agents on other paths get.

use std::sync::atomic::AtomicBool;

use serde_json::{Value, json};

use super::{Upstream, app_resource, declared_resource, enabled_tools, visible_to};

const UNAVAILABLE_TOOL: &str = "poracode_mcp_unavailable";

fn unavailable_message(server: &str) -> String {
    format!(
        "MCP server \"{server}\" could not connect. Its tools are unavailable for this session. Fix its connection or sign-in, then start a new session to use them."
    )
}

fn tool_error(text: String) -> Value {
    json!({ "isError": true, "content": [{ "type": "text", "text": text }] })
}

/// The `tools/list` result: what the model may call.
pub(super) fn list_tools(upstream: &Upstream, server: &str, cancelled: &AtomicBool) -> Value {
    let tools = match enabled_tools(upstream, cancelled) {
        Some(mut tools) => {
            tools.retain(|tool| visible_to(tool, "model"));
            tools
        }
        None if upstream
            .disabled_tools
            .iter()
            .any(|tool| tool == UNAVAILABLE_TOOL) =>
        {
            Vec::new()
        }
        None => vec![json!({
            "name": UNAVAILABLE_TOOL,
            "description": unavailable_message(server),
            "inputSchema": { "type": "object" },
        })],
    };
    json!({ "tools": tools })
}

/// The `tools/call` result, and the tool and resource of the app it shows.
pub(super) fn call_tool(
    upstream: &Upstream,
    server: &str,
    params: &Value,
    cancelled: &AtomicBool,
) -> (Value, Option<(String, String)>) {
    let name = params["name"].as_str().unwrap_or_default();
    let refused = |text: String| (tool_error(text), None);
    if upstream.disabled_tools.iter().any(|tool| tool == name) {
        return refused(format!("Tool disabled by Poracode: {name}"));
    }
    let Some(connection) = upstream.connection.as_ref() else {
        return refused(unavailable_message(server));
    };
    let failed = || format!("MCP server \"{server}\" could not complete this tool call.");
    let Some(tools) = enabled_tools(upstream, cancelled) else {
        return refused(failed());
    };
    let Some(tool) = tools
        .iter()
        .find(|tool| tool["name"] == name && visible_to(tool, "model"))
    else {
        return refused(format!("Tool is not visible to the model: {name}"));
    };
    let Some(mut result) =
        connection.request("tools/call", params.clone(), upstream.timeout, cancelled)
    else {
        return refused(failed());
    };
    let Some(uri) = declared_resource(tool) else {
        return (result, None);
    };
    if result["isError"] == true {
        return (result, None);
    }
    let embedded = |content: &Value| {
        content["type"] == "resource" && app_resource(&content["resource"]).is_some()
    };
    let content = result["content"].as_array();
    // A server may only declare the resource: fetch it for the result.
    if !content.is_some_and(|content| content.iter().any(embedded))
        && let Some(read) = connection.request(
            "resources/read",
            json!({ "uri": uri }),
            upstream.timeout,
            cancelled,
        )
        && let Some(resource) = read["contents"].as_array().and_then(|contents| {
            contents
                .iter()
                .filter(|content| content["uri"] == uri)
                .find_map(app_resource)
        })
        && let Some(content) = result["content"].as_array_mut()
    {
        content.push(json!({ "type": "resource", "resource": resource }));
    }
    let shows = result["content"].as_array().is_some_and(|content| {
        content
            .iter()
            .any(|content| embedded(content) && content["resource"]["uri"] == uri)
    });
    (result, shows.then(|| (name.to_owned(), uri.to_owned())))
}
