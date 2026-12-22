use serde_json::json;

use super::{
    SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalMcp, TerminalProvider, TerminalStatus,
    mcp::TerminalMcpArgs, status::iterm2_progress,
};
use crate::native_supervisor::user_mcp::UserMcpTransport;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["nosessionfoundwithid", "failedtoresumesession"],
    mcp: Some(mcp),
    executable: None,
    status: TerminalStatus {
        osc: Some(iterm2_progress),
        announce_iterm2: true,
        ..TerminalStatus::NONE
    },
};

const DEFAULT_MODEL: &str = "qwen3.8-max";

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.session(request.session, "--session-id", "--resume");
    launch.push(&["--model", request.model().unwrap_or(DEFAULT_MODEL)]);
    let approval = if request.plan_mode() {
        "plan"
    } else {
        match request.approval_policy() {
            None | Some("never" | "yolo" | "bypassPermissions") => "yolo",
            Some("auto_edit" | "auto-edit") => "auto-edit",
            Some("default") => "default",
            Some(_) => "auto",
        }
    };
    launch.push(&["--approval-mode", approval]);
    launch
}

/// Qwen reads the Gemini shape, which names the streamable HTTP URL `httpUrl`.
fn mcp(mut launch: TerminalMcp<'_>) -> Result<TerminalMcpArgs, String> {
    let mut servers = serde_json::Map::new();
    for server in launch.servers()? {
        let mut entry = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                let mut entry = json!({ "command": command, "args": args, "env": env });
                if let Some(cwd) = cwd {
                    entry["cwd"] = json!(cwd);
                }
                entry
            }
            UserMcpTransport::Http { url, headers } => {
                json!({ "httpUrl": url, "headers": headers })
            }
            UserMcpTransport::Sse { url, headers } => json!({ "url": url, "headers": headers }),
        };
        entry["timeout"] = server.timeout_ms.into();
        servers.insert(server.name, entry);
    }
    if servers.is_empty() {
        return Ok(Default::default());
    }
    let path = launch.stage(&json!({ "mcpServers": servers }).to_string())?;
    Ok((vec!["--mcp-config".to_owned(), path], Default::default()))
}
