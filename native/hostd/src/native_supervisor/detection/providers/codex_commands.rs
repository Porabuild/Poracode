//! The commands the Codex CLI builds in. The app-server does not list them, so
//! the terminal composer suggests them from here.

use serde_json::{Map, Value, json};

const BUILT_IN_COMMANDS: &[(&str, &str)] = &[
    ("model", "Choose what model and reasoning effort to use"),
    (
        "presets",
        "Choose a collaboration mode and reasoning effort preset",
    ),
    ("daybreak", "Turn Daybreak on or off"),
    ("ide", "Manage IDE context integration"),
    ("permissions", "Set what Codex can do without asking first"),
    ("keymap", "List active keybindings and keymap diagnostics"),
    ("vim", "Toggle Vim composer navigation"),
    ("setup-default-sandbox", "Set up elevated agent sandbox"),
    ("experimental", "Toggle experimental features"),
    ("approve", "Configure tool call approval mode"),
    ("memories", "Manage memory usage and reset stored memories"),
    (
        "skills",
        "Use skills to improve how Codex performs specific tasks",
    ),
    (
        "import",
        "Import setup, this project, and recent chats from Claude Code",
    ),
    ("hooks", "Inspect configured lifecycle hooks"),
    ("review", "Review my current changes and find issues"),
    ("rename", "Rename the current thread"),
    ("new", "Start a new chat during a conversation"),
    ("archive", "Archive the current thread and start a new one"),
    (
        "delete",
        "Permanently delete the current thread and start a new one",
    ),
    ("resume", "Resume a saved chat"),
    ("fork", "Fork the current chat"),
    (
        "worktree",
        "Manage Git worktrees, start a detached session, or configure auto-clean",
    ),
    ("app", "Open this thread in the Codex desktop app"),
    (
        "init",
        "Create an AGENTS.md file with instructions for Codex",
    ),
    (
        "compact",
        "Summarize conversation to prevent hitting the context limit",
    ),
    ("config", "Edit configuration settings"),
    (
        "recap",
        "Summarize where this session stands after returning",
    ),
    ("plan", "Switch to Plan mode"),
    ("voice", "Start or stop voice mode"),
    ("goal", "Set, edit, pause, resume, or clear the thread goal"),
    ("agents", "Switch the active agent thread"),
    (
        "side",
        "Open an ephemeral side conversation, or return to the parent thread",
    ),
    (
        "btw",
        "Open an ephemeral side conversation, or return to the parent thread",
    ),
    ("copy", "Copy the latest Codex output to your clipboard"),
    ("export", "Save the current conversation to a markdown file"),
    ("raw", "Toggle raw profile and raw prompt submission"),
    ("tui", "Switch between the classic and scrollable TUI"),
    ("diff", "Show git diff (including untracked files)"),
    ("mention", "Mention a file"),
    (
        "status",
        "Show current session configuration and token usage",
    ),
    ("daemon", "Manage the background subagent daemon"),
    ("warnings", "Toggle model warnings for this session"),
    ("cd", "Change the working directory for future commands"),
    ("pwd", "Show the current working directory"),
    ("usage", "Show rate limit usage"),
    (
        "debug-config",
        "Show config layers and requirement sources for debugging",
    ),
    (
        "title",
        "Configure which items appear in the terminal title",
    ),
    (
        "statusline",
        "Configure which items appear in the status line",
    ),
    ("theme", "Choose a syntax highlighting theme"),
    ("pets", "Adopt a terminal companion"),
    ("mcp", "List configured MCP tools"),
    ("apps", "Manage apps"),
    ("plugins", "Browse plugins"),
    ("logout", "Log out of Codex"),
    ("quit", "Exit Codex"),
    ("exit", "Exit Codex"),
    ("feedback", "Send logs to maintainers"),
    ("ps", "List background terminals"),
    ("stop", "Stop all background terminals"),
    ("clear", "Clear the terminal and start a new chat"),
    ("subagents", "View running and completed subagents"),
];

pub(super) fn built_in_slash_commands() -> Vec<Value> {
    BUILT_IN_COMMANDS
        .iter()
        .map(|(id, description)| {
            json!({
                "id": id,
                "label": format!("{id} - {description}"),
                "description": description,
            })
        })
        .collect()
}

/// The commands an `initialize` result names, for a CLI that reports its own.
fn reported_commands(initialize: &Value) -> Vec<Value> {
    initialize["commands"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|command| {
            let text = |key: &str| command[key].as_str().map(str::trim).unwrap_or_default();
            let id = command["name"]
                .as_str()
                .or_else(|| command["id"].as_str())
                .map(str::trim)
                .filter(|id| !id.is_empty())?;
            let description = text("description");
            let mut entry = Map::new();
            entry.insert("id".into(), json!(id));
            if description.is_empty() {
                entry.insert("label".into(), json!(id));
            } else {
                entry.insert(
                    "label".into(),
                    json!(format!("{id} \u{2014} {description}")),
                );
                entry.insert("description".into(), json!(description));
            }
            let hint = text("argumentHint");
            if !hint.is_empty() {
                entry.insert("argumentHint".into(), json!(hint));
            }
            Some(Value::Object(entry))
        })
        .collect()
}

/// The CLI's own commands when it reports them, the built-in list otherwise,
/// with the enabled skills after either.
pub(super) fn slash_commands(initialize: &Value, skills: Vec<Value>) -> Vec<Value> {
    let mut commands = reported_commands(initialize);
    if commands.is_empty() {
        commands = built_in_slash_commands();
    }
    commands.extend(skills);
    commands
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skills_follow_the_built_in_commands_unless_the_cli_reports_its_own() {
        let skill = json!({"id": "review-me", "section": "skills"});

        let built_in = slash_commands(&json!({}), vec![skill.clone()]);
        assert_eq!(built_in.len(), BUILT_IN_COMMANDS.len() + 1);
        assert_eq!(built_in[0]["id"], "model");
        assert_eq!(
            built_in[0]["label"],
            "model - Choose what model and reasoning effort to use"
        );
        assert_eq!(built_in.last(), Some(&skill));

        let initialize = json!({"commands": [
            {"name": " goal ", "description": "Set a goal", "argumentHint": "<objective>"},
            {"name": ""},
        ]});
        assert_eq!(
            slash_commands(&initialize, vec![skill.clone()]),
            [
                json!({
                    "id": "goal",
                    "label": "goal \u{2014} Set a goal",
                    "description": "Set a goal",
                    "argumentHint": "<objective>",
                }),
                skill,
            ]
        );
    }
}
