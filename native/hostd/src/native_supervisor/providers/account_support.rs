//! Each provider's account operations. Shared account code asks these tables
//! and names no provider itself. Profiles (`name:profile`) are separate
//! accounts with their own support, so kinds match exactly.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

use super::{
    claude_account, codex_account, deepseek_model_providers, devin_profile, fx_account,
    gemini_account, kimi_account, opencode_account, opencode_packages,
};
use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::detection::providers::ConfiguredAgentInstance;

/// Agent settings that hold a sealed secret (`sensitiveAgentSettingKeys`).
pub(crate) const SENSITIVE_AGENT_SETTINGS: [(&str, &str); 2] =
    [("grok", "sdkApiKey"), ("grok-sdk", "sdkApiKey")];

/// A secret only older builds saved. Nothing reads it, and it may still be in
/// a settings file.
pub(crate) const RETIRED_AGENT_SECRETS: [(&str, &str); 1] = [("cursor", "sdkApiKey")];

/// Lists the upstream accounts a provider has signed in, after signing out
/// `remove` if given. Providers change their own stores; the host edits no
/// sign-in file.
pub(crate) type ManageCredentials =
    fn(target: &AgentTarget, remove: Option<&str>) -> Result<Vec<Value>, String>;

const CREDENTIALS: &[(&str, ManageCredentials)] = &[
    ("fx", fx_account::manage_credentials),
    ("opencode", opencode_account::manage_credentials),
];

pub(crate) fn credential_support(agent_kind: &str) -> Option<ManageCredentials> {
    CREDENTIALS
        .iter()
        .find(|(kind, _)| *kind == agent_kind)
        .map(|&(_, manage)| manage)
}

/// How a provider's CLI signs in and out. Its binary and spawn environment come
/// from the detection spec.
pub(crate) struct SignInSupport {
    kind: &'static str,
    /// Arguments that start the CLI's ACP server, for `authenticate`.
    pub(crate) acp: Option<&'static [&'static str]>,
    pub(crate) logout: Logout,
    /// Points the CLI at a profile's own account store. Profiles of a provider
    /// without one are refused: running against the base account would change
    /// the wrong sign-in.
    pub(crate) profile_env: Option<ProfileEnv>,
    /// As `profile_env`, for a provider whose profile account depends on the
    /// saved settings.
    pub(crate) settings_env: Option<SettingsEnv>,
}

#[derive(Clone, Copy)]
pub(crate) enum Logout {
    /// The CLI's own sign-out command.
    Command(&'static [&'static str]),
    /// The ACP `logout` RPC.
    Acp,
    /// The RPC where the CLI has it, then a cleanup that signs out the others.
    AcpThen(fn(&AgentTarget) -> Result<(), String>),
}

pub(crate) struct ProfileContext<'a> {
    pub(crate) data_root: &'a Path,
    pub(crate) instance: &'a ConfiguredAgentInstance,
    pub(crate) wsl: bool,
}

pub(crate) type ProfileEnv =
    fn(profile: &ProfileContext<'_>) -> Result<BTreeMap<String, String>, String>;

pub(crate) type SettingsEnv =
    fn(profile: &ProfileContext<'_>, settings: &Value) -> Result<BTreeMap<String, String>, String>;

const fn sign_in(
    kind: &'static str,
    acp: Option<&'static [&'static str]>,
    logout: Logout,
) -> SignInSupport {
    SignInSupport {
        kind,
        acp,
        logout,
        profile_env: None,
        settings_env: None,
    }
}

const SIGN_IN: &[SignInSupport] = &[
    SignInSupport {
        profile_env: Some(claude_account::profile_env),
        ..sign_in("claude", None, Logout::Command(&["auth", "logout"]))
    },
    SignInSupport {
        profile_env: Some(codex_account::profile_env),
        ..sign_in("codex", None, Logout::Command(&["logout"]))
    },
    sign_in("copilot", Some(&["--acp", "--stdio"]), Logout::Acp),
    SignInSupport {
        settings_env: Some(devin_profile::sign_in_env),
        ..sign_in(
            "devin",
            Some(&["acp"]),
            Logout::Command(&["auth", "logout"]),
        )
    },
    sign_in(
        "factory",
        Some(&["exec", "--output-format", "acp"]),
        Logout::Acp,
    ),
    sign_in("fx", None, Logout::Command(&["logout"])),
    SignInSupport {
        profile_env: Some(gemini_account::profile_env),
        ..sign_in("gemini", Some(&["--acp", "--skip-trust"]), Logout::Acp)
    },
    sign_in(
        "grok",
        Some(&["--no-auto-update", "agent", "stdio"]),
        Logout::Command(&["logout"]),
    ),
    sign_in(
        "kimi",
        Some(&["acp"]),
        Logout::AcpThen(kimi_account::remove_token),
    ),
    sign_in("muse", None, Logout::Command(&["logout"])),
    sign_in("qoder", Some(&["--acp"]), Logout::Acp),
    sign_in("qwen", Some(&["--acp"]), Logout::Acp),
];

/// Support for a base kind. A profile (`name:profile`) asks for its name.
pub(crate) fn sign_in_support(kind: &str) -> Option<&'static SignInSupport> {
    SIGN_IN.iter().find(|support| support.kind == kind)
}

/// Runs one validated model route operation against the store the provider's
/// launches read.
pub(crate) type ManageModelProviders =
    fn(target: &AgentTarget, request: &Value) -> Result<Value, String>;

const MODEL_PROVIDERS: &[(&str, ManageModelProviders)] =
    &[("deepseek", deepseek_model_providers::manage)];

pub(crate) fn model_provider_support(agent_kind: &str) -> Option<ManageModelProviders> {
    MODEL_PROVIDERS
        .iter()
        .find(|(kind, _)| *kind == agent_kind)
        .map(|&(_, manage)| manage)
}

/// Lists or changes the provider's own packages. `latest_version` looks a
/// package name up in the npm registry.
pub(crate) type ManagePackages = fn(
    target: &AgentTarget,
    action: &str,
    package: Option<&str>,
    latest_version: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<Value>, String>;

const PACKAGES: &[(&str, ManagePackages)] = &[("opencode", opencode_packages::manage)];

pub(crate) fn package_support(agent_kind: &str) -> Option<ManagePackages> {
    PACKAGES
        .iter()
        .find(|(kind, _)| *kind == agent_kind)
        .map(|&(_, manage)| manage)
}
