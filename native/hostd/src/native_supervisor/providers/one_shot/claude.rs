use serde_json::json;

use super::{OneShotCall, OneShotCommand, OneShotLane, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: "haiku",
        effort: "low",
    }),
    effort: true,
    fast: true,
    text_only: true,
    read_only_workspace: true,
    resume: Some(|session| vec!["--resume".to_owned(), session.to_owned()]),
    ..OneShotProvider::command(Some("haiku"), command)
};

const NO_MCP: &str = r#"{"mcpServers":{}}"#;

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    // The prompt goes to stdin: the tool lists below would swallow a trailing
    // argument, and a long prompt does not fit a Windows command line.
    let mut command = OneShotCommand::new(["-p", "--model", call.model]);
    command.stdin = call.prompt.to_owned();
    if !call.pinned {
        command.push(["--fallback-model", "haiku"]);
    }
    command.push(["--no-session-persistence"]);
    match call.lane {
        OneShotLane::ReadOnlyWorkspace => command.push([
            "--safe-mode",
            "--restricted",
            "--disable-slash-commands",
            "--tools",
            "Read,Glob,Grep",
            "--permission-mode",
            "plan",
            "--allowedTools",
            "Read,Glob,Grep",
            "--disallowedTools",
            "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task,Skill,mcp__*",
            "--mcp-config",
            NO_MCP,
            "--strict-mcp-config",
        ]),
        OneShotLane::TextOnly => command.push([
            "--safe-mode",
            "--tools",
            "",
            "--mcp-config",
            NO_MCP,
            "--strict-mcp-config",
        ]),
        OneShotLane::Project | OneShotLane::Detached => {}
    }
    // Older selections saved ultracode as an effort; utility runs never start
    // its workflows.
    let effort = call.effort.map(|effort| match effort {
        "ultracode" | "xHigh" => "xhigh",
        effort => effort,
    });
    command.flag("--effort", effort);
    if call.fast == Some(true) {
        command.push(["--settings", &json!({"fastMode": true}).to_string()]);
    }
    Ok(command)
}
