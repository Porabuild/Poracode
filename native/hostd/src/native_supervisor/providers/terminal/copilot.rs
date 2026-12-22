use std::collections::BTreeMap;

use serde_json::json;

use super::mcp::env_references;
use super::{
    SessionIds, TerminalArgv, TerminalLaunchRequest, TerminalMcp, TerminalProvider,
    TerminalSession, mcp::TerminalMcpArgs,
};
use crate::native_supervisor::user_mcp::UserMcpTransport;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Assigned,
    invalid_resume: &["failedtoresumesession:", "sessionnotfound:"],
    mcp: Some(mcp),
    executable: None,
};

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--allow-all-paths"]);
    // One flag both names a new session and resumes a stored one.
    if let TerminalSession::Assigned(id) | TerminalSession::Resume(id) = request.session {
        launch.push(&[&format!("--session-id={id}")]);
    }
    // Saved models scraped from the status line can carry overlay glyphs.
    launch.flag(
        "--model",
        request.model().filter(|model| is_model_name(model)),
    );
    launch.flag("--effort", request.effort());
    if request.plan_mode() {
        launch.push(&["--plan"]);
    }
    if request.approval_policy() == Some("never") {
        launch.push(&["--yolo"]);
    }
    launch
}

fn is_model_name(model: &str) -> bool {
    let model = model.trim();
    model.len() <= 80
        && model.chars().any(|c| c.is_ascii_alphanumeric())
        && !model.chars().any(|c| {
            // Box drawing, geometric shapes, symbols and dingbats.
            c.is_control()
                || ('\u{2500}'..='\u{25ff}').contains(&c)
                || ('\u{2600}'..='\u{27bf}').contains(&c)
        })
}

/// Secrets stay in the environment; the file only names them.
fn mcp(mut launch: TerminalMcp<'_>) -> Result<TerminalMcpArgs, String> {
    let mut env = BTreeMap::new();
    let mut servers = serde_json::Map::new();
    for server in launch.servers()? {
        let mut entry = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env: values,
                cwd,
            } => {
                let mut entry = json!({ "type": "stdio", "command": command, "args": args });
                if !values.is_empty() {
                    entry["env"] = json!(env_references(&mut env, values));
                }
                if let Some(cwd) = cwd {
                    entry["cwd"] = json!(cwd);
                }
                entry
            }
            UserMcpTransport::Http { url, headers } | UserMcpTransport::Sse { url, headers } => {
                let kind = if matches!(server.transport, UserMcpTransport::Http { .. }) {
                    "http"
                } else {
                    "sse"
                };
                let mut entry = json!({ "type": kind, "url": url });
                if !headers.is_empty() {
                    entry["headers"] = json!(env_references(&mut env, headers));
                }
                entry
            }
        };
        entry["tools"] = json!(["*"]);
        entry["timeout"] = server.timeout_ms.into();
        servers.insert(server.name, entry);
    }
    if servers.is_empty() {
        return Ok(Default::default());
    }
    let path = launch.stage(&json!({ "mcpServers": servers }).to_string())?;
    let args = vec!["--additional-mcp-config".to_owned(), format!("@{path}")];
    Ok((args, env))
}
