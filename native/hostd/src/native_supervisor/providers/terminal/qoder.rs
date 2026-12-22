use super::{
    SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalMcp, TerminalProvider, TerminalStatus,
    mcp::TerminalMcpArgs,
};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["invalidsessionidentifier", "errorresumingsession"],
    mcp: Some(mcp),
    executable: None,
    status: TerminalStatus::NONE,
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.session(request.session, "--session-id", "--resume");
    launch.push(&["--model", request.model().unwrap_or("auto")]);
    // The aliases cover configs carried over from another provider's thread.
    let permission = if request.plan_mode() {
        "plan"
    } else {
        match request.approval_policy() {
            Some("acceptEdits" | "auto_edit" | "auto-edit") => "accept_edits",
            Some("bypassPermissions" | "never" | "yolo") => "bypass_permissions",
            Some("auto") => "auto",
            Some("dont_ask") => "dont_ask",
            _ => "default",
        }
    };
    launch.push(&["--permission-mode", permission]);
    launch.flag("--reasoning-effort", request.effort());
    launch
}

fn mcp(mut launch: TerminalMcp<'_>) -> Result<TerminalMcpArgs, String> {
    let mut servers = serde_json::Map::new();
    for server in launch.servers()? {
        let mut entry = serde_json::to_value(&server.transport).map_err(|e| e.to_string())?;
        entry["timeout"] = server.timeout_ms.into();
        servers.insert(server.name, entry);
    }
    if servers.is_empty() {
        return Ok(Default::default());
    }
    let path = launch.stage(&serde_json::json!({ "mcpServers": servers }).to_string())?;
    Ok((vec!["--mcp-config".to_owned(), path], Default::default()))
}
