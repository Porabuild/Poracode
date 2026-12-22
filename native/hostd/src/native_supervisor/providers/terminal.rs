//! What each provider contributes to an interactive (PTY) launch. The shared
//! launch code only composes these pieces; flags and file formats live in the
//! per-provider modules.

use std::collections::BTreeMap;

use serde_json::Value;

mod antigravity;
mod claude;
mod codex;
mod commandcode;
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

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests;

/// The saved choices one launch has to honour.
pub(crate) struct TerminalLaunchRequest<'a> {
    /// The thread's saved composer config.
    pub(crate) config: &'a Value,
    /// `agentSettings.<provider>` from the host settings.
    pub(crate) agent_settings: &'a Value,
    /// A profile already fixed the model (a local endpoint).
    pub(crate) model_pinned: bool,
    /// The project is the user's home directory.
    pub(crate) home_scope: bool,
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

    fn set_env(&mut self, key: &str, value: impl Into<String>) {
        self.env.insert(key.to_owned(), value.into());
    }
}

pub(crate) struct TerminalProvider {
    pub(crate) argv: fn(&TerminalLaunchRequest<'_>) -> TerminalArgv,
}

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

pub(crate) fn waits_for_composer(provider: &str) -> bool {
    provider == "claude"
}

pub(crate) fn composer_ready(provider: &str, output: &str) -> bool {
    match provider {
        "claude" => claude::ready(output),
        _ => false,
    }
}
