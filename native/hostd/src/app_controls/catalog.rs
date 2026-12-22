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
            "Discover extended Poracode app-control operations and input schemas.",
            true,
            true,
            json!({
                "type": "object",
                "properties": {
                    "domain": { "type": "string" },
                    "query": { "type": "string" },
                    "operations": { "type": "array", "items": { "type": "string" } }
                }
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
            "create_thread",
            "threads",
            "Create and launch a new thread.",
            false,
            true,
            json!({"type":"object"}),
        ),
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
        tool(
            "git_status",
            "git",
            "Read git status for a project or worktree.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_diff",
            "git",
            "Read git diff for a project or worktree.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_stage",
            "git",
            "Stage paths in git.",
            false,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_commit",
            "git",
            "Create a git commit.",
            false,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "git_sync",
            "git",
            "Sync git branch with upstream.",
            false,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "gh_list_prs",
            "reviews",
            "List pull requests.",
            true,
            true,
            json!({"type":"object"}),
        ),
        tool(
            "gh_get_pr",
            "reviews",
            "Get pull request details.",
            true,
            true,
            json!({"type":"object"}),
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
            "Read host version and platform metadata.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "get_usage",
            "settings",
            "Read token and usage summary.",
            true,
            false,
            json!({"type":"object"}),
        ),
        tool(
            "get_project_notes",
            "projects",
            "Read project notes and todos.",
            true,
            false,
            json!({"type":"object","required":["projectId"],"properties":{"projectId":{"type":"string"}}}),
        ),
        tool(
            "update_project_notes",
            "projects",
            "Update project notes and todos.",
            false,
            false,
            json!({"type":"object","required":["projectId"],"properties":{"projectId":{"type":"string"}}}),
        ),
        tool(
            "read_thread_history",
            "threads",
            "Read thread history.",
            true,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "steer_thread",
            "threads",
            "Set pending steer input on a thread.",
            false,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "thread_goal",
            "threads",
            "Set or clear a thread goal.",
            false,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "reopen_thread",
            "threads",
            "Ensure a thread runtime is running.",
            false,
            false,
            json!({"type":"object","required":["threadId"],"properties":{"threadId":{"type":"string"}}}),
        ),
        tool(
            "pr_watch",
            "schedules",
            "List, upsert, or delete PR watches.",
            false,
            false,
            json!({"type":"object"}),
        ),
    ];
    tools.extend(threads::specs());
    tools.extend(projects::specs());
    tools.extend(schedules::specs());
    tools.extend(memory::specs());
    tools
}
