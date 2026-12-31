//! What each provider contributes to an interactive (PTY) launch. The shared
//! launch code only composes these pieces; flags and file formats live in the
//! per-provider modules.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::Value;

use crate::native_supervisor::binary_exec::hidden_command;
use crate::native_supervisor::hook_plugins::{HookFile, UserHooks};
use crate::native_supervisor::providers::UserMcpServer;
use crate::native_supervisor::wsl_launch::WslTarget;

mod antigravity;
pub(super) use antigravity::antigravity_model_args;
pub(crate) use commandcode::is_project_directory;
mod attach;
mod claude;
mod codex;
pub(crate) use codex::codex_sidecar_overrides;
mod commandcode;
mod companion;
mod composer;
mod copilot;
mod devin;
mod fx;
mod gemini;
mod grok;
mod kimi;
mod muse;
mod opencode;
mod pi;
mod qoder;
mod qwen;
mod session;
mod status;

pub(crate) use attach::{HookCommand, TerminalAttach, TerminalAttachFn};
pub(crate) use companion::{
    PreparedTerminal, TerminalCompanion, TerminalPreparation, TerminalPrepareFn, TerminalReport,
    TerminalWatchFn,
};
pub(crate) use composer::{Composer, LaunchPrompt, Paste};
pub(crate) use session::{
    Distro, SessionIds, SessionScope, SessionStore, StoredSession, TerminalSession,
};

pub(crate) use status::{OscStatusFn, ScreenConfigFn, TerminalState, TerminalStatus};

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests;

/// The saved choices one launch has to honour.
pub(crate) struct TerminalLaunchRequest<'a> {
    /// The thread's saved composer config.
    pub(crate) config: &'a Value,
    /// `agentSettings.<provider>` from the host settings.
    pub(crate) agent_settings: &'a Value,
    /// Reads the version of the CLI about to run, for version-gated flags.
    pub(crate) cli_version: &'a dyn Fn() -> Option<String>,
    /// The launch carries the host's own `browser` tools.
    pub(crate) browser_tools: bool,
    /// The user's saved MCP servers this launch adds.
    pub(crate) user_servers: &'a [UserMcpServer],
    /// A profile already fixed the model (a local endpoint).
    pub(crate) model_pinned: bool,
    /// Status hooks are attached, so their settings carry the session flags.
    pub(crate) hooked: bool,
    pub(crate) session: TerminalSession<'a>,
    pub(crate) scope: &'a SessionScope,
}

impl<'a> TerminalLaunchRequest<'a> {
    fn text(&self, key: &str) -> Option<&'a str> {
        self.config[key]
            .as_str()
            .filter(|value| !value.trim().is_empty())
    }

    fn model(&self) -> Option<&'a str> {
        self.text("model").filter(|_| !self.model_pinned)
    }

    fn effort(&self) -> Option<&'a str> {
        self.text("effort").or_else(|| self.text("reasoningEffort"))
    }

    fn approval_policy(&self) -> Option<&'a str> {
        self.text("approvalPolicy")
    }

    fn plan_mode(&self) -> bool {
        self.config["mode"] == "plan"
    }
}

/// The provider's part of the command line.
#[derive(Default)]
pub(crate) struct TerminalArgv {
    /// Subcommand and options. Profile, MCP and user arguments follow them.
    pub(crate) options: Vec<String>,
    /// Arguments the CLI only accepts after all of those.
    pub(crate) trailing: Vec<String>,
    pub(crate) env: BTreeMap<String, String>,
}

impl TerminalArgv {
    fn push(&mut self, args: &[&str]) {
        self.options
            .extend(args.iter().map(|arg| (*arg).to_owned()));
    }

    fn flag(&mut self, flag: &str, value: Option<&str>) {
        if let Some(value) = value {
            self.push(&[flag, value]);
        }
    }

    /// The session flags of CLIs that take the id as an option value.
    fn session(&mut self, session: TerminalSession<'_>, assign: &str, resume: &str) {
        match session {
            TerminalSession::Fresh => {}
            TerminalSession::Assigned(id) => self.push(&[assign, id]),
            TerminalSession::Resume(id) => self.push(&[resume, id]),
        }
    }

    fn set_env(&mut self, key: &str, value: impl Into<String>) {
        self.env.insert(key.to_owned(), value.into());
    }

    /// The variables a provider's declared settings stand for, like
    /// `agentSettingsEnvironment`. Platforms are the host's, also for a
    /// launch routed into a distribution.
    fn setting_env(&mut self, definitions: &[Value], values: &Value) {
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            other => other,
        };
        for definition in definitions {
            if definition["platforms"]
                .as_array()
                .is_some_and(|platforms| !platforms.iter().any(|name| name == platform))
            {
                continue;
            }
            let value = Some(&values[definition["key"].as_str().unwrap_or_default()])
                .filter(|value| !value.is_null())
                .unwrap_or(&definition["default"]);
            if definition["type"] == "toggle" {
                if value == &Value::Bool(true) {
                    for (key, value) in definition["env"].as_object().into_iter().flatten() {
                        self.set_env(key, value.as_str().unwrap_or_default());
                    }
                }
            } else if let (Some(key), Some(value)) = (definition["envVar"].as_str(), value.as_str())
            {
                self.set_env(key, value);
            }
        }
    }
}

pub(crate) type WslEnvFn =
    fn(&BTreeMap<String, String>) -> Result<BTreeMap<String, String>, String>;

pub(crate) struct TerminalProvider {
    pub(crate) argv: fn(&TerminalLaunchRequest<'_>) -> TerminalArgv,
    pub(crate) session_ids: SessionIds,
    /// What the CLI prints when it cannot resume an id, lowercase without
    /// whitespace.
    pub(crate) invalid_resume: &'static [&'static str],
    /// How MCP servers and status hooks reach the CLI; `None` when it only
    /// reads its own configuration.
    pub(crate) attach: Option<TerminalAttachFn>,
    /// The CLI takes the saved choices, MCP servers included, only through a
    /// service it connects to, so its session is set up there before it opens.
    pub(crate) prepare: Option<TerminalPrepareFn>,
    /// Replaces the resolved executable, for shims that damage arguments.
    pub(crate) executable: Option<fn(PathBuf) -> PathBuf>,
    /// Narrows what the CLI may receive inside a WSL distribution; `None`
    /// passes everything the launch adds.
    pub(crate) wsl_env: Option<WslEnvFn>,
    /// Variables the CLI gets only inside a WSL distribution.
    pub(crate) wsl_defaults: &'static [(&'static str, &'static str)],
    pub(crate) wsl_mcp: WslMcp,
    pub(crate) status: TerminalStatus,
    /// The CLI accepts status hooks for one launch.
    pub(crate) takes_hooks: bool,
    /// Status hooks the CLI reads only from a file in the user's home.
    pub(crate) user_hooks: Option<&'static UserHooks>,
    pub(crate) launch_prompt: LaunchPrompt,
    pub(crate) composer: Composer,
}

/// How a CLI inside a WSL distribution is handed MCP servers. Those on the
/// host's side reach it through the Windows relay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WslMcp {
    /// It takes none at launch.
    None,
    /// Stdio servers it starts itself; the others are relayed.
    Relayed,
    /// Every server is relayed, so that nothing a server needs is written where
    /// another program can read it, such as a command line.
    AllRelayed,
}

/// A hidden `wsl.exe` command that runs `command` in the distribution, for
/// asking the CLI there about itself.
pub(crate) fn distro_command(
    wsl: &WslTarget,
    command: &str,
    args: &[&str],
    env: &BTreeMap<String, String>,
) -> Result<std::process::Command, String> {
    let args: Vec<String> = args.iter().map(|&arg| arg.to_owned()).collect();
    let launch = wsl.process(command, &args, env)?;
    let mut process = hidden_command(launch.program);
    process
        .env_clear()
        .args(launch.args)
        .envs(launch.env)
        .current_dir(launch.cwd);
    Ok(process)
}

/// Signing in from a distribution prints the address; without this the CLI
/// would try to open a browser there.
pub(crate) const NO_DISTRO_BROWSER: &[(&str, &str)] = &[("BROWSER", "/bin/true")];

impl TerminalProvider {
    /// Adds the distribution-only variables. A value the launch already has wins.
    pub(crate) fn add_wsl_defaults(&self, env: &mut BTreeMap<String, String>) {
        for &(key, value) in self.wsl_defaults {
            env.entry(key.to_owned())
                .or_insert_with(|| value.to_owned());
        }
    }

    /// Whether `output` of a resume launch says the conversation is gone.
    pub(crate) fn rejected_resume(&self, output: &str) -> bool {
        let text: String = output
            .chars()
            .filter(|c| !c.is_whitespace())
            .flat_map(char::to_lowercase)
            .collect();
        self.invalid_resume
            .iter()
            .any(|phrase| text.contains(phrase))
    }
}

/// The hooks files in the user's home that terminal providers have written.
pub(super) const HOOK_FILES: [(&str, &HookFile); 5] = [
    ("claude", &claude::LEFTOVER_HOOKS),
    ("codex", &codex::LEFTOVER_HOOKS),
    ("commandcode", &commandcode::USER_HOOKS.file),
    ("copilot", &copilot::USER_HOOKS.file),
    ("grok", &grok::USER_HOOKS.file),
];

/// Providers without an interactive CLI launch have no entry.
pub(crate) fn terminal_provider(provider: &str) -> Option<&'static TerminalProvider> {
    Some(match provider {
        "antigravity" => &antigravity::TERMINAL,
        "claude" => &claude::TERMINAL,
        "codex" => &codex::TERMINAL,
        "commandcode" => &commandcode::TERMINAL,
        "copilot" => &copilot::TERMINAL,
        "devin" => &devin::TERMINAL,
        "fx" => &fx::TERMINAL,
        "gemini" => &gemini::TERMINAL,
        "grok" => &grok::TERMINAL,
        "kimi" => &kimi::TERMINAL,
        "muse" => &muse::TERMINAL,
        "opencode" => &opencode::TERMINAL,
        "pi" => &pi::TERMINAL,
        "qoder" => &qoder::TERMINAL,
        "qwen" => &qwen::TERMINAL,
        _ => return None,
    })
}

/// Whether a saved id is safe on a command line: a Windows shim can hand it to
/// `cmd.exe`, and a leading dash would read as a flag.
pub(crate) fn is_session_id(id: &str) -> bool {
    !id.starts_with('-')
        && id
            .chars()
            .all(|c| c.is_alphanumeric() || "._:-".contains(c))
}
