//! Tool names, descriptions and input schemas.

use super::*;

/// Tool metadata returned by `tools/list` and `poracode_discover`.
#[derive(Clone, Debug)]
pub struct ToolSpec {
    pub name: &'static str,
    pub domain: &'static str,
    pub description: &'static str,
    pub read_only: bool,
    pub direct: bool,
    pub input_schema: Value,
}

pub(super) fn tool(
    name: &'static str,
    domain: &'static str,
    description: &'static str,
    read_only: bool,
    direct: bool,
    input_schema: Value,
) -> ToolSpec {
    ToolSpec {
        name,
        domain,
        description,
        read_only,
        direct,
        input_schema,
    }
}

pub(super) fn build_tool_catalog() -> Vec<ToolSpec> {
    let mut tools = vec![
        // 3 discovery gateway tools
        tool(
            "poracode_discover",
            "gateway",
            "Discover extended Poracode app-control operations and input schemas. Call without arguments for operation names, pass domain or query for summaries, or operations:[...] for full schemas before calling poracode_read/poracode_run.",
            true,
            true,
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "domain": {
                        "type": "string",
                        "enum": dispatch::DISCOVERY_DOMAINS,
                        "description": "Filter operations by domain.",
                    },
                    "query": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 120,
                        "description": "Keyword filter across operation names, domains, and descriptions.",
                    },
                    "operations": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 10,
                        "items": { "type": "string", "minLength": 1 },
                        "description": "Fetch full parameter schemas for specific operation names.",
                    },
                },
            }),
        ),
        tool(
            "poracode_read",
            "gateway",
            "Execute a read-only Poracode operation discovered via poracode_discover.",
            true,
            true,
            json!({
                "type": "object",
                "required": ["operation"],
                "properties": {
                    "operation": { "type": "string" },
                    "params": { "type": "object" }
                }
            }),
        ),
        tool(
            "poracode_run",
            "gateway",
            "Execute a Poracode operation discovered via poracode_discover.",
            false,
            true,
            json!({
                "type": "object",
                "required": ["operation"],
                "properties": {
                    "operation": { "type": "string" },
                    "params": { "type": "object" }
                }
            }),
        ),
        // Direct hot-path tools (matching DIRECT_TOOL_NAMES)
        tool(
            "search",
            "settings",
            "Search across the app. 'threads' matches titles; 'messages' searches saved user text and final assistant replies, including archived and unopened chats (excludes delegated threads and subagent/tool/reasoning content). 'projects' matches names/paths; 'files' requires projectId. 'all' includes titles, messages, projects and optional files. Message pages contain excerpts and threadId/itemId, at most 50 hits; pass their nextCursor with the same query/filter and scope 'messages' or 'all'. A cursor returns only messages, without repeating other search results. indexing=true means saved text is still being indexed; repeat the first page to finish indexing.",
            true,
            true,
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "minLength": 1, "maxLength": 500 },
                    "scope": { "type": "string", "enum": ["threads", "messages", "projects", "files", "all"] },
                    "projectId": { "type": "string" },
                    "cursor": { "type": "string", "maxLength": 1024 },
                    "includeArchived": { "type": "boolean" },
                },
            }),
        ),
        // Extended operations discovered via poracode_discover
        tool(
            "get_settings",
            "settings",
            "Read redacted shared settings.",
            true,
            false,
            json!({"type":"object","properties":{"section":{"type":"string"}}}),
        ),
        tool(
            "update_settings",
            "settings",
            "Patch non-protected shared settings.",
            false,
            false,
            json!({"type":"object","required":["patch"],"properties":{"patch":{"type":"object"}}}),
        ),
        tool(
            "get_app_info",
            "settings",
            "Read-only overview of the running Poracode app: version, platform, UI locale setting, project and thread counts, and this MCP server's name and version.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "get_usage",
            "settings",
            "Get provider usage/quota snapshots (plan limits, remaining, reset windows). Optionally restrict to one providerId, and set refresh=true to force a live refresh instead of serving the cached snapshot.",
            true,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "providerId": { "type": "string", "minLength": 1 },
                    "refresh": { "type": "boolean" },
                },
            }),
        ),
    ];
    tools.extend(threads::specs());
    tools.extend(thread_runtime::specs());
    tools.extend(thread_launch::specs());
    tools.extend(thread_lifecycle::specs());
    tools.extend(handoff::specs());
    tools.extend(catalog_order::specs());
    tools.extend(git::specs());
    tools.extend(repositories::specs());
    tools.extend(git_remote::specs());
    tools.extend(worktrees::specs());
    tools.extend(git_text::specs());
    tools.extend(files::specs());
    tools.extend(terminals::specs());
    tools.extend(project_actions::specs());
    tools.extend(workspaces::specs());
    tools.extend(experiments::specs());
    tools.extend(projects::specs());
    tools.extend(notes::specs());
    tools.extend(mcp_servers::specs());
    tools.extend(plugins::specs());
    tools.extend(skills::specs());
    tools.extend(agents::specs());
    tools.extend(provider_installation::specs());
    tools.extend(provider_hooks::specs());
    tools.extend(provider_profiles::specs());
    tools.extend(provider_auth::specs());
    tools.extend(provider_settings::specs());
    tools.extend(desktop::specs());
    tools.extend(devices::specs());
    tools.extend(transfer::specs());
    tools.extend(schedules::specs());
    tools.extend(memory::specs());
    tools.extend(reviews::specs());
    tools.extend(pr_watches::specs());
    tools
}
