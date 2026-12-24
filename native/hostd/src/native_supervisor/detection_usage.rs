//! Native agent detection, usage, ACP registry, hooks, session import, LSP,
//! and HexVoice service (`DetectionUsageService`) for `poracode-hostd`.
//!
//! PROVIDER ISOLATION: All built-in provider metadata is declared in the
//! static `AGENT_DETECTION_SPECS` table. Every handler operates uniformly over
//! `&AgentDetectionSpec` with zero `kind == "<provider>"` branches.

use poracode_forge_http::tls_config;
use poracode_json_fields::JsonFields;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

use super::binary_exec::{command_for_binary, run_command_with_timeout};
use super::detection::binary::{
    invalidate_binary_caches, read_binary_version_bounded, resolve_binary,
    resolve_binary_with_search, user_home_dir,
};
use super::detection::capabilities::apply_status_overlay;
use super::detection::providers::{
    ConfiguredAgentInstance, parse_configured_agent_instances, probe_acp_generic,
    probe_provider_runtime,
};
use super::detection::status_cache::{read_status_cache_at, write_status_cache_atomic};
use super::usage::UsageService;
use crate::db::EmbeddedDb;
use crate::events::EventBus;
const ACP_REGISTRY_URL: &str =
    "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const MAX_LSP_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub(super) const HEX_MAX_AUDIO_BYTES: usize = 16_000 * 2 * 300 + 44;
const HEX_JOBS_MAX_ENTRIES: usize = 16;
const HEX_JOB_TERMINAL_TTL_MS: u128 = 300_000;
const LATEST_VERSION_TTL: Duration = Duration::from_secs(15 * 60);
const LATEST_VERSION_MAX_ENTRIES: usize = 64;
const ACCOUNT_CACHE_TTL_MS: u128 = 60_000;
const ACCOUNT_CACHE_MAX_ENTRIES: usize = 64;
const ACP_AUTH_OPS_MAX_ENTRIES: usize = 64;
const ACP_AUTH_OP_TTL_MS: u128 = 15 * 60 * 1000;

const HANDLED_METHODS: &[&str] = &[
    "getAgentStatuses",
    "probeSelectedAgent",
    "cancelAgentDiscovery",
    "refreshAgentStatuses",
    "getProviderUsage",
    "refreshProviderUsage",
    "listAcpRegistry",
    "installAcpRegistryAgent",
    "updateAcpRegistryAgent",
    "updateAgentBinary",
    "getLatestAgentVersion",
    "resolveAgentAccount",
    "getAgentConfigDefaults",
    "removeAcpRegistryAgent",
    "setAcpRegistryAgentAuth",
    "authenticateAcpAgent",
    "controlAcpAuthentication",
    "logoutAcpAgent",
    "manageAgentPlugins",
    "manageAgentCredentials",
    "manageModelProviders",
    "getAgentHookPluginStatuses",
    "installAgentHookPlugin",
    "uninstallAgentHookPlugin",
    "listImportableSessions",
    "importSessionTranscript",
    "lspStart",
    "lspStop",
    "lspSendMessage",
    "hexVoice",
];

// Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Declarative Provider Detection Registry Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

#[derive(Clone, Copy, Debug)]
pub struct AgentDetectionSpec {
    pub kind: &'static str,
    pub label: &'static str,
    pub binaries: &'static [&'static str],
    pub version_args: &'static [&'static str],
    pub auth_env_vars: &'static [&'static str],
    pub auth_files: &'static [&'static str],
    pub config_files: &'static [&'static str],
    pub login_command: Option<&'static str>,
    pub base_spawn_env: &'static [(&'static str, &'static str)],
    pub built_in_update: Option<(&'static str, &'static [&'static str])>,
    pub verify_built_in_version_change: bool,
    pub prefer_package_manager_on_windows: &'static [&'static str],
    pub windows_npm_install_args: &'static [&'static str],
    pub npm_package: Option<&'static str>,
    pub homebrew_cask: Option<&'static str>,
    pub brew_formula: Option<&'static str>,
    pub winget: Option<&'static str>,
    pub installer_posix: Option<(&'static str, &'static [&'static str])>,
    pub installer_windows: Option<(&'static str, &'static [&'static str])>,
    pub latest_version_urls: &'static [&'static str],
    pub auth_logout_supported: bool,
    pub first_class_acp_registry_id: Option<&'static str>,
    pub hook_plugin_dir_name: Option<&'static str>,
    pub hook_plugin_bundled_version: &'static str,
    pub session_roots: &'static [&'static str],
    pub session_ext: Option<&'static str>,
    pub supports_one_shot: bool,
    pub supports_resume: bool,
    pub presentation_mode: &'static str,
    pub presentation_modes: &'static [&'static str],
    pub wsl_presentation_modes: Option<&'static [&'static str]>,
    pub mcp_scope_terminal: &'static str,
    pub mcp_scope_gui: &'static str,
    pub default_models: &'static [(&'static str, &'static str)],
    pub default_efforts: &'static [&'static str],
    pub default_effort: Option<&'static str>,
    pub default_approval_policies: &'static [(&'static str, &'static str)],
    pub default_sandbox_modes: &'static [(&'static str, &'static str)],
}

pub const AGENT_DETECTION_SPECS: &[AgentDetectionSpec] = &[
    AgentDetectionSpec {
        kind: "claude",
        label: "Claude Code",
        binaries: &["claude"],
        version_args: &["--version"],
        auth_env_vars: &["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
        auth_files: &[".claude/.credentials.json", ".claude.json"],
        config_files: &[".claude/settings.json"],
        login_command: Some("claude auth login"),
        base_spawn_env: &[],
        built_in_update: Some(("claude", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@anthropic-ai/claude-code"),
        homebrew_cask: None,
        brew_formula: Some("claude"),
        winget: Some("Anthropic.ClaudeCode"),
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("claude-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[".claude/projects"],
        session_ext: Some("jsonl"),
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "always",
        default_models: &[
            ("claude-opus-5-5", "Opus 5.5"),
            ("claude-sonnet-5-5", "Sonnet 5.5"),
            ("claude-haiku-5-5", "Haiku 5.5"),
            ("claude-fable-5-2", "Fable 5.2"),
            ("claude-fable-5-1", "Fable 5.1"),
            ("claude-fable-5", "Fable 5"),
            ("claude-opus-5", "Opus 5"),
            ("claude-opus-4-8", "Opus 4.8"),
            ("claude-opus-4-7", "Opus 4.7"),
            ("claude-opus-4-6", "Opus 4.6"),
            ("claude-sonnet-5", "Sonnet 5"),
            ("haiku", "Haiku"),
        ],
        default_efforts: &["low", "medium", "high", "xHigh", "max"],
        default_effort: Some("medium"),
        default_approval_policies: &[
            ("default", "Default"),
            ("auto", "Auto mode"),
            ("acceptEdits", "Accept Edits"),
            ("dontAsk", "Don't Ask"),
            ("bypassPermissions", "Trusted"),
        ],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "codex",
        label: "Codex",
        binaries: &["codex"],
        version_args: &["--version"],
        auth_env_vars: &["OPENAI_API_KEY", "CODEX_API_KEY"],
        auth_files: &[".codex/auth.json"],
        config_files: &[".codex/config.toml"],
        login_command: Some("codex login"),
        base_spawn_env: &[],
        built_in_update: Some(("codex", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &["npm-global", "pnpm-global", "bun-global"],
        windows_npm_install_args: &[],
        npm_package: Some("@openai/codex"),
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: true,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("codex-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[".codex/sessions"],
        session_ext: Some("jsonl"),
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[
            ("gpt-5.4", "5.4"),
            ("gpt-5.4-mini", "5.4 Mini"),
            ("gpt-5.3-codex", "5.3 Codex"),
        ],
        default_efforts: &["low", "medium", "high", "xhigh"],
        default_effort: Some("high"),
        default_approval_policies: &[
            ("on-request", "On Request"),
            ("never", "Trusted"),
            ("untrusted", "Untrusted"),
        ],
        default_sandbox_modes: &[
            ("workspace-write", "Workspace Write"),
            ("read-only", "Read Only"),
            ("danger-full-access", "Full Access"),
        ],
    },
    AgentDetectionSpec {
        kind: "gemini",
        label: "Gemini",
        binaries: &["gemini"],
        version_args: &["--version"],
        auth_env_vars: &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        auth_files: &[
            ".gemini/oauth_creds.json",
            ".gemini/google_accounts.json",
            ".gemini/gemini-credentials.json",
        ],
        config_files: &[".gemini/settings.json"],
        login_command: Some("gemini /auth"),
        base_spawn_env: &[],
        built_in_update: None,
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@google/gemini-cli"),
        homebrew_cask: None,
        brew_formula: Some("gemini-cli"),
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("gemini-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[".gemini/tmp"],
        session_ext: Some("json"),
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[
            ("gemini-2.5-pro", "2.5 Pro"),
            ("gemini-3.5-flash-lite", "3.5 Flash Lite"),
            ("gemini-3.8-flash", "3.8 Flash"),
        ],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "copilot",
        label: "GitHub Copilot",
        binaries: &["copilot"],
        version_args: &["--version"],
        auth_env_vars: &["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
        auth_files: &[],
        config_files: &[".copilot/config.json"],
        login_command: Some("copilot login"),
        base_spawn_env: &[],
        built_in_update: Some(("copilot", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@github/copilot"),
        homebrew_cask: Some("copilot-cli"),
        brew_formula: None,
        winget: Some("GitHub.Copilot"),
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("copilot-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[],
        default_efforts: &["low", "medium", "high", "xhigh"],
        default_effort: Some("high"),
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "qwen",
        label: "Qwen Code",
        binaries: &["qwen"],
        version_args: &["--version"],
        auth_env_vars: &[
            "DASHSCOPE_API_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
            "BAILIAN_CODING_PLAN_API_KEY",
            "QWEN_API_KEY",
        ],
        auth_files: &[],
        config_files: &[".qwen/settings.json"],
        login_command: Some("qwen -i /auth"),
        base_spawn_env: &[],
        built_in_update: Some(("qwen", &["update"])),
        verify_built_in_version_change: true,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@qwen-code/qwen-code"),
        homebrew_cask: None,
        brew_formula: Some("qwen-code"),
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[("qwen3.8-max", "Qwen3.8 Max")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "qoder",
        label: "Qoder",
        binaries: &["qodercli"],
        version_args: &["--version"],
        auth_env_vars: &["QODER_PERSONAL_ACCESS_TOKEN"],
        auth_files: &[".qoder/.auth/user"],
        config_files: &[".qoder/settings.json"],
        login_command: Some("qodercli login"),
        base_spawn_env: &[],
        built_in_update: Some(("qodercli", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@qoder-ai/qodercli"),
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("qoder-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[("auto", "Auto")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "grok",
        label: "Grok Build",
        binaries: &["grok"],
        version_args: &["--version"],
        auth_env_vars: &["GROK_API_KEY", "XAI_API_KEY"],
        auth_files: &[".grok/auth.json"],
        config_files: &[".grok/config.toml"],
        login_command: Some("grok login"),
        base_spawn_env: &[],
        built_in_update: Some(("grok", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &["npm-global"],
        windows_npm_install_args: &["--allow-scripts=@xai-official/grok"],
        npm_package: Some("@xai-official/grok"),
        homebrew_cask: Some("grok-build"),
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[
            "https://x.ai/cli/stable",
            "https://storage.googleapis.com/grok-build-public-artifacts/cli/stable",
        ],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("grok-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[("default", "Default")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "kimi",
        label: "Kimi Code",
        binaries: &["kimi"],
        version_args: &["--version"],
        auth_env_vars: &["KIMI_API_KEY", "MOONSHOT_API_KEY"],
        auth_files: &[
            ".kimi-code/credentials/kimi-code.json",
            ".kimi/credentials/kimi-code.json",
        ],
        config_files: &[".kimi-code/config.toml", ".kimi/config.toml"],
        login_command: Some("kimi acp --login"),
        base_spawn_env: &[],
        built_in_update: None,
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@moonshot-ai/kimi-code"),
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: Some((
            "sh",
            &[
                "-c",
                "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
            ],
        )),
        installer_windows: Some((
            "powershell.exe",
            &[
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$env:PSModulePath = (Join-Path $PSHOME 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath; Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -Force -ErrorAction Stop; irm https://code.kimi.com/kimi-code/install.ps1 | iex",
            ],
        )),
        latest_version_urls: &["https://code.kimi.com/kimi-code/latest"],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[("default", "Default")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "muse",
        label: "Muse Code",
        binaries: &["muse"],
        version_args: &["--version"],
        auth_env_vars: &["META_API_KEY", "MUSE_API_KEY"],
        auth_files: &[
            ".config/muse/auth.json",
            ".muse/credentials.json",
            ".muse/auth.json",
        ],
        config_files: &[".config/muse/config.json", ".muse/config.json"],
        login_command: Some("muse login"),
        base_spawn_env: &[("MUSE_NO_AUTO_UPDATE", "1")],
        built_in_update: None,
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: None,
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: Some((
            "sh",
            &["-c", "curl -fsSL https://dev.meta.ai/install.sh | bash"],
        )),
        installer_windows: Some((
            "powershell.exe",
            &[
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "irm https://dev.meta.ai/install.ps1 | iex",
            ],
        )),
        latest_version_urls: &[],
        auth_logout_supported: true,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "none",
        mcp_scope_gui: "launch",
        default_models: &[("muse-spark-1.3", "Muse Spark 1.3")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "antigravity",
        label: "Antigravity",
        binaries: &["agy"],
        version_args: &["--version"],
        auth_env_vars: &["AGY_API_KEY"],
        auth_files: &[
            ".gemini/antigravity-cli",
            ".gemini/antigravity/auth.json",
            ".agy/auth.json",
        ],
        config_files: &[".gemini/antigravity/settings.json"],
        login_command: Some("agy"),
        base_spawn_env: &[("AGY_CLI_DISABLE_AUTO_UPDATE", "true")],
        built_in_update: Some(("agy", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: None,
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[
            "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json",
        ],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[("default", "Default")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "commandcode",
        label: "Command Code",
        binaries: &["command-code"],
        version_args: &["--version"],
        auth_env_vars: &["COMMAND_CODE_API_KEY", "COMMANDCODE_API_KEY"],
        auth_files: &[".commandcode/auth.json", ".commandcode/credentials.json"],
        config_files: &[".commandcode/config.json"],
        login_command: Some("command-code login"),
        base_spawn_env: &[("COMMANDCODE_SKIP_UPDATES", "1")],
        built_in_update: Some(("command-code", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("command-code"),
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("commandcode-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[("default", "Default")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "opencode",
        label: "OpenCode",
        binaries: &["opencode"],
        version_args: &["--version"],
        auth_env_vars: &["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY"],
        auth_files: &[".local/share/opencode/auth.json"],
        config_files: &[".config/opencode/opencode.json"],
        login_command: Some("opencode auth login"),
        base_spawn_env: &[],
        built_in_update: None,
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: None,
        homebrew_cask: None,
        brew_formula: Some("opencode"),
        winget: None,
        installer_posix: Some((
            "sh",
            &[
                "-c",
                "npm install --ignore-scripts --include=optional --prefix \"$HOME/.opencode2\" \"@opencode/cli@^2.0.0\" && npm --prefix \"$HOME/.opencode2/node_modules/@opencode/cli\" run postinstall && \"$HOME/.opencode2/node_modules/@opencode/cli/bin/opencode.exe\" --version",
            ],
        )),
        installer_windows: Some((
            "powershell.exe",
            &[
                "-NoProfile",
                "-Command",
                "$ErrorActionPreference = \"Stop\"; npm install --ignore-scripts --include=optional --prefix \"$env:USERPROFILE/.opencode2\" \"@opencode/cli@^2.0.0\"; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm --prefix \"$env:USERPROFILE/.opencode2/node_modules/@opencode/cli\" run postinstall; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; & \"$env:USERPROFILE/.opencode2/node_modules/@opencode/cli/bin/opencode.exe\" --version; exit $LASTEXITCODE",
            ],
        )),
        latest_version_urls: &["https://registry.npmjs.org/@opencode%2Fcli/latest"],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: Some("opencode-hook"),
        hook_plugin_bundled_version: "1.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "gui",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "always",
        default_models: &[("anthropic/claude-sonnet-4-5", "Claude Sonnet 4.5")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "pi",
        label: "Pi",
        binaries: &["pi"],
        version_args: &["--version"],
        auth_env_vars: &[
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "OPENROUTER_API_KEY",
            "XAI_API_KEY",
            "GROQ_API_KEY",
            "MISTRAL_API_KEY",
        ],
        auth_files: &[".pi/agent/auth.json"],
        config_files: &[".pi/agent/settings.json"],
        login_command: Some("pi"),
        base_spawn_env: &[],
        built_in_update: Some(("pi", &["update", "self"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@earendil-works/pi-coding-agent"),
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: Some(("sh", &["-c", "curl -fsSL https://pi.dev/install.sh | sh"])),
        installer_windows: Some((
            "powershell.exe",
            &[
                "-NoProfile",
                "-Command",
                "irm https://pi.dev/install.ps1 | iex",
            ],
        )),
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[".pi/agent/sessions"],
        session_ext: Some("jsonl"),
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: Some(&["terminal"]),
        mcp_scope_terminal: "launch",
        mcp_scope_gui: "launch",
        default_models: &[],
        default_efforts: &[],
        default_effort: Some("medium"),
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "factory",
        label: "Factory Droid",
        binaries: &["droid"],
        version_args: &["--version"],
        auth_env_vars: &["FACTORY_API_KEY"],
        auth_files: &[".factory/auth.json"],
        config_files: &[".factory/settings.json"],
        login_command: Some("droid login"),
        base_spawn_env: &[("DROID_DISABLE_AUTO_UPDATE", "true")],
        built_in_update: Some(("droid", &["update"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("droid"),
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: Some("factory-droid"),
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "gui",
        presentation_modes: &["gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "none",
        mcp_scope_gui: "launch",
        default_models: &[("default", "Default")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "devin",
        label: "Devin",
        binaries: &["devin"],
        version_args: &["--version"],
        auth_env_vars: &["WINDSURF_API_KEY", "DEVIN_API_KEY"],
        auth_files: &[".local/share/devin/credentials.toml", ".devin/auth.json"],
        config_files: &[".devin/config.json"],
        login_command: Some("devin auth login"),
        base_spawn_env: &[],
        built_in_update: None,
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: None,
        homebrew_cask: Some("devin-cli"),
        brew_formula: None,
        winget: Some("CognitionAI.DevinCLI"),
        installer_posix: Some((
            "sh",
            &["-c", "curl -fsSL https://cli.devin.ai/install.sh | bash"],
        )),
        installer_windows: Some((
            "powershell.exe",
            &[
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$env:PSModulePath = (Join-Path $PSHOME 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath; Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -Force -ErrorAction Stop; irm https://static.devin.ai/cli/setup.ps1 | iex",
            ],
        )),
        latest_version_urls: &["https://static.devin.ai/cli/current/manifest.json"],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "none",
        mcp_scope_gui: "launch",
        default_models: &[("default", "Default")],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "deepseek",
        label: "DeepSeek Harness",
        binaries: &["dsh"],
        version_args: &["--version"],
        auth_env_vars: &["DEEPSEEK_API_KEY"],
        auth_files: &[
            ".dsh/.credentials.yaml",
            ".dsh/.env",
            ".deepseek/auth.json",
            ".dsh/auth.json",
        ],
        config_files: &[".deepseek/config.json"],
        login_command: Some("dsh web --port 0"),
        base_spawn_env: &[],
        built_in_update: None,
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: Some("@deepseek-ai/dsh"),
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &[],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "gui",
        presentation_modes: &["gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "none",
        mcp_scope_gui: "launch",
        default_models: &[(
            "[\"deepseek-official\",\"deepseek-flash\"]",
            "DeepSeek V4.1 Flash",
        )],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
    AgentDetectionSpec {
        kind: "fx",
        label: "fx",
        binaries: &["fx"],
        version_args: &["--version"],
        auth_env_vars: &["AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"],
        auth_files: &[],
        config_files: &[".fx/config.json"],
        login_command: Some("fx login"),
        base_spawn_env: &[("FX_AUTO_UPGRADE", "0")],
        built_in_update: Some(("fx", &["upgrade"])),
        verify_built_in_version_change: false,
        prefer_package_manager_on_windows: &[],
        windows_npm_install_args: &[],
        npm_package: None,
        homebrew_cask: None,
        brew_formula: None,
        winget: None,
        installer_posix: None,
        installer_windows: None,
        latest_version_urls: &["https://releases.fx.sh/latest.txt"],
        auth_logout_supported: false,
        first_class_acp_registry_id: None,
        hook_plugin_dir_name: None,
        hook_plugin_bundled_version: "0.0.0",
        session_roots: &[],
        session_ext: None,
        supports_one_shot: true,
        supports_resume: true,
        presentation_mode: "terminal",
        presentation_modes: &["terminal", "gui"],
        wsl_presentation_modes: None,
        mcp_scope_terminal: "none",
        mcp_scope_gui: "launch",
        default_models: &[],
        default_efforts: &[],
        default_effort: None,
        default_approval_policies: &[],
        default_sandbox_modes: &[],
    },
];

// Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Declarative LSP Server Registry Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

struct LspServerSpec {
    language_id: &'static str,
    commands: &'static [(&'static str, &'static [&'static str])],
}

const LSP_SERVER_SPECS: &[LspServerSpec] = &[
    LspServerSpec {
        language_id: "typescript",
        commands: &[
            ("node_modules/.bin/typescript-language-server", &["--stdio"]),
            ("typescript-language-server", &["--stdio"]),
        ],
    },
    LspServerSpec {
        language_id: "python",
        commands: &[("pyright-langserver", &["--stdio"]), ("pylsp", &[])],
    },
    LspServerSpec {
        language_id: "go",
        commands: &[("gopls", &["serve"])],
    },
    LspServerSpec {
        language_id: "css",
        commands: &[
            ("node_modules/.bin/vscode-css-language-server", &["--stdio"]),
            ("vscode-css-language-server", &["--stdio"]),
            ("css-languageserver", &["--stdio"]),
        ],
    },
    LspServerSpec {
        language_id: "html",
        commands: &[
            (
                "node_modules/.bin/vscode-html-language-server",
                &["--stdio"],
            ),
            ("vscode-html-language-server", &["--stdio"]),
            ("html-languageserver", &["--stdio"]),
        ],
    },
    LspServerSpec {
        language_id: "json",
        commands: &[
            (
                "node_modules/.bin/vscode-json-language-server",
                &["--stdio"],
            ),
            ("vscode-json-language-server", &["--stdio"]),
        ],
    },
    LspServerSpec {
        language_id: "rust",
        commands: &[("rust-analyzer", &[])],
    },
];

struct LspSession {
    language_id: String,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pending_responses: Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>>,
    shutdown: Arc<AtomicBool>,
    reader_thread: Option<JoinHandle<()>>,
}

impl LspSession {
    fn terminate(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(handle) = self.reader_thread.take() {
            let _ = handle.join();
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct HexVoiceJob {
    pub(super) id: String,
    pub(super) model: String,
    pub(super) language: String,
    pub(super) phase: String,
    pub(super) progress: Option<u8>,
    pub(super) error: Option<String>,
    pub(super) audio_bytes: Vec<u8>,
    pub(super) transcript: Option<String>,
    pub(super) cancelled: bool,
    pub(super) updated_at_ms: u128,
}

impl HexVoiceJob {
    pub(super) fn is_terminal(&self) -> bool {
        self.cancelled
            || matches!(
                self.phase.as_str(),
                "done" | "error" | "failed" | "cancelled"
            )
    }

    pub(super) fn release_audio_bytes(&mut self) -> bool {
        let had_alloc = self.audio_bytes.capacity() > 0;
        self.audio_bytes.clear();
        self.audio_bytes.shrink_to_fit();
        self.audio_bytes = Vec::new();
        had_alloc
    }
}

pub(super) fn prune_hex_jobs(jobs: &mut HashMap<String, HexVoiceJob>, now: u128) {
    jobs.retain(|_, job| {
        !job.is_terminal() || now.saturating_sub(job.updated_at_ms) < HEX_JOB_TERMINAL_TTL_MS
    });
    while jobs.len() > HEX_JOBS_MAX_ENTRIES {
        let evict_id = jobs
            .iter()
            .filter(|(_, job)| job.is_terminal())
            .min_by_key(|(_, job)| job.updated_at_ms)
            .or_else(|| jobs.iter().min_by_key(|(_, job)| job.updated_at_ms))
            .map(|(id, _)| id.clone());
        let Some(id) = evict_id else {
            break;
        };
        jobs.remove(&id);
    }
}

fn insert_latest_version_cache_entry(
    cache: &mut HashMap<String, (Instant, Value)>,
    key: String,
    now: Instant,
    value: Value,
) {
    cache.retain(|_, (ts, _)| now.saturating_duration_since(*ts) < LATEST_VERSION_TTL);
    if !cache.contains_key(&key)
        && cache.len() >= LATEST_VERSION_MAX_ENTRIES
        && let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, (ts, _))| *ts)
            .map(|(key, _)| key.clone())
    {
        cache.remove(&oldest);
    }
    cache.insert(key, (now, value));
}

fn insert_account_cache_entry(
    cache: &mut HashMap<String, (u128, Value)>,
    key: String,
    now: u128,
    value: Value,
) {
    cache.retain(|_, (ts, _)| now.saturating_sub(*ts) < ACCOUNT_CACHE_TTL_MS);
    if !cache.contains_key(&key) {
        while cache.len() >= ACCOUNT_CACHE_MAX_ENTRIES {
            let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            cache.remove(&oldest_key);
        }
    }
    cache.insert(key, (now, value));
}

fn insert_acp_auth_op(
    ops: &mut HashMap<String, (u128, Arc<AtomicBool>)>,
    op_id: String,
    now: u128,
    flag: Arc<AtomicBool>,
) {
    ops.retain(|_, (ts, existing_flag)| {
        let alive = now.saturating_sub(*ts) < ACP_AUTH_OP_TTL_MS;
        if !alive {
            existing_flag.store(true, Ordering::Release);
        }
        alive
    });
    if !ops.contains_key(&op_id) {
        while ops.len() >= ACP_AUTH_OPS_MAX_ENTRIES {
            let Some(oldest_key) = ops
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some((_, evicted_flag)) = ops.remove(&oldest_key) {
                evicted_flag.store(true, Ordering::Release);
            }
        }
    }
    ops.insert(op_id, (now, flag));
}

#[derive(Default)]
struct DiscoveryProbeSlots {
    active: Mutex<usize>,
    available: Condvar,
}

struct DiscoveryProbePermit<'a>(&'a DiscoveryProbeSlots);

impl DiscoveryProbeSlots {
    fn wake_waiters(&self) {
        let _active = self.active.lock().unwrap_or_else(|p| p.into_inner());
        self.available.notify_all();
    }

    fn acquire(
        &self,
        cancelled: &AtomicBool,
        epoch: &AtomicU64,
        expected: u64,
    ) -> Option<DiscoveryProbePermit<'_>> {
        let mut active = self.active.lock().unwrap_or_else(|p| p.into_inner());
        while *active >= SWEEP_MAX_CONCURRENCY {
            if is_sweep_aborted(cancelled, epoch, expected) {
                return None;
            }
            active = self
                .available
                .wait(active)
                .unwrap_or_else(|p| p.into_inner());
        }
        if is_sweep_aborted(cancelled, epoch, expected) {
            return None;
        }
        *active += 1;
        Some(DiscoveryProbePermit(self))
    }
}

impl Drop for DiscoveryProbePermit<'_> {
    fn drop(&mut self) {
        let mut active = self.0.active.lock().unwrap_or_else(|p| p.into_inner());
        *active -= 1;
        self.0.available.notify_all();
    }
}

#[derive(Default)]
struct StartupDiscoveryState {
    native_started: bool,
    wsl_distros: BTreeSet<String>,
}

struct RefreshScopeSelection {
    is_scoped: bool,
    agent_kinds: Option<BTreeSet<String>>,
    include_native: bool,
    scope_envs_explicit: bool,
    wsl_distros: Option<Vec<String>>,
}

fn status_wsl_distro(status: &Value) -> Option<&str> {
    status["envDistro"]
        .as_str()
        .or_else(|| status["wslDistro"].as_str())
}

fn normalize_cached_wsl_status(mut item: Value) -> Value {
    if let Some(obj) = item.as_object_mut()
        && let Some(distro) = obj.remove("wslDistro")
        && matches!(obj.get("envDistro"), None | Some(Value::Null))
    {
        obj.insert("envDistro".into(), distro);
    }
    item
}

fn filter_wsl_statuses(statuses: &[Value], allowed: Option<&[String]>) -> Vec<Value> {
    match allowed {
        Some(distros) => statuses
            .iter()
            .filter(|s| status_wsl_distro(s).is_some_and(|d| distros.iter().any(|want| want == d)))
            .cloned()
            .collect(),
        None => statuses.to_vec(),
    }
}

pub(super) type AcceptedStatuses = Arc<Mutex<(Vec<Value>, Vec<Value>)>>;

pub struct DetectionUsageService {
    base_dir: PathBuf,
    db: Arc<EmbeddedDb>,
    settings: Option<Arc<crate::settings_authority::SettingsAuthority>>,
    events: Arc<EventBus>,
    http_agent: ureq::Agent,
    acp_registry_url: String,
    discovery_cancelled: Arc<AtomicBool>,
    discovery_epoch: Arc<AtomicU64>,
    startup_state: Arc<Mutex<StartupDiscoveryState>>,
    accepted_statuses: AcceptedStatuses,
    status_cache_complete: Arc<AtomicBool>,
    // Retain the discovery row only while a live quota read supplies auth.
    usage_auth_sources: Mutex<HashMap<String, (Value, Value)>>,
    sweep_commit_lock: Arc<Mutex<()>>,
    probe_slots: Arc<DiscoveryProbeSlots>,
    usage: UsageService,
    acp_auth_ops: Mutex<HashMap<String, (u128, Arc<AtomicBool>)>>,
    lsp_sessions: Mutex<HashMap<String, LspSession>>,
    hex_jobs: Arc<Mutex<HashMap<String, HexVoiceJob>>>,
    hex_voice: super::hex_voice::HexVoiceRuntime,
    account_cache: Mutex<HashMap<String, (u128, Value)>>,
    latest_version_cache: Mutex<HashMap<String, (Instant, Value)>>,
    search_path_override: Option<Vec<PathBuf>>,
    acp_skip_warm_probe: bool,
}

impl DetectionUsageService {
    pub(super) fn routing_statuses(&self) -> AcceptedStatuses {
        Arc::clone(&self.accepted_statuses)
    }

    pub fn new(base_dir: PathBuf, db: Arc<EmbeddedDb>, events: Arc<EventBus>) -> Self {
        let http_agent = match tls_config() {
            Ok(tls) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .max_redirects(5)
                .max_idle_connections(0)
                .tls_config(tls)
                .timeout_global(Some(Duration::from_secs(10)))
                .build()
                .into(),
            Err(_) => ureq::Agent::config_builder()
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(10)))
                .build()
                .into(),
        };
        let usage = UsageService::new(base_dir.clone(), Arc::clone(&db), None, Arc::clone(&events));
        let hex_voice = super::hex_voice::HexVoiceRuntime::new(&base_dir);
        let mut svc = Self {
            base_dir,
            db,
            settings: None,
            events,
            http_agent,
            acp_registry_url: ACP_REGISTRY_URL.to_owned(),
            discovery_cancelled: Arc::new(AtomicBool::new(false)),
            discovery_epoch: Arc::new(AtomicU64::new(0)),
            startup_state: Arc::new(Mutex::new(StartupDiscoveryState::default())),
            accepted_statuses: Arc::new(Mutex::new((Vec::new(), Vec::new()))),
            status_cache_complete: Arc::new(AtomicBool::new(false)),
            usage_auth_sources: Mutex::new(HashMap::new()),
            sweep_commit_lock: Arc::new(Mutex::new(())),
            probe_slots: Arc::new(DiscoveryProbeSlots::default()),
            usage,
            acp_auth_ops: Mutex::new(HashMap::new()),
            lsp_sessions: Mutex::new(HashMap::new()),
            hex_jobs: Arc::new(Mutex::new(HashMap::new())),
            hex_voice,
            account_cache: Mutex::new(HashMap::new()),
            latest_version_cache: Mutex::new(HashMap::new()),
            search_path_override: None,
            acp_skip_warm_probe: false,
        };
        svc.preload_caches();
        svc
    }

    #[cfg(test)]
    pub fn with_search_path_override(mut self, dirs: Vec<PathBuf>) -> Self {
        self.search_path_override = Some(dirs);
        self
    }

    fn preload_caches(&mut self) {
        if let Some(decoded) = self.read_status_cache_from_disk()
            && !decoded.future_version
            && let Ok(mut guard) = self.accepted_statuses.lock()
        {
            self.status_cache_complete
                .store(decoded.from_cache, Ordering::Release);
            *guard = (decoded.windows, decoded.wsl);
        }
    }

    pub fn handles_method(&self, method: &str) -> bool {
        HANDLED_METHODS.contains(&method)
    }

    pub fn with_settings(
        mut self,
        settings: Arc<crate::settings_authority::SettingsAuthority>,
    ) -> Self {
        self.settings = Some(Arc::clone(&settings));
        self.usage.clean_shutdown();
        self.usage = UsageService::new(
            self.base_dir.clone(),
            Arc::clone(&self.db),
            Some(settings),
            Arc::clone(&self.events),
        );
        self
    }

    pub fn set_secret_storage_key(&self, key_b64: &str) {
        self.usage.set_secret_storage_key(key_b64);
    }

    pub fn clean_shutdown(&self) {
        self.discovery_cancelled.store(true, Ordering::Release);
        self.discovery_epoch.fetch_add(1, Ordering::SeqCst);
        self.probe_slots.wake_waiters();
        self.usage.clean_shutdown();
        if let Ok(mut ops) = self.acp_auth_ops.lock() {
            for (_, (_, flag)) in ops.drain() {
                flag.store(true, Ordering::Release);
            }
        }
        if let Ok(mut sessions) = self.lsp_sessions.lock() {
            for (_, mut session) in sessions.drain() {
                session.terminate();
            }
        }
        self.hex_voice.clean_shutdown();
        if let Ok(mut jobs) = self.hex_jobs.lock() {
            jobs.clear();
        }
        if let Ok(mut cache) = self.account_cache.lock() {
            cache.clear();
        }
    }

    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value, String> {
        match method {
            "getAgentStatuses" => self.get_agent_statuses(params),
            "probeSelectedAgent" => self.probe_selected_agent(params),
            "cancelAgentDiscovery" => self.cancel_agent_discovery(),
            "refreshAgentStatuses" => self.refresh_agent_statuses(params),
            "getProviderUsage" => self.get_provider_usage(params),
            "refreshProviderUsage" => self.refresh_provider_usage(params),
            "listAcpRegistry" => self.list_acp_registry(),
            "installAcpRegistryAgent" => self.install_acp_registry_agent(params),
            "updateAcpRegistryAgent" => self.update_acp_registry_agent(params),
            "removeAcpRegistryAgent" => self.remove_acp_registry_agent(params),
            "setAcpRegistryAgentAuth" => self.set_acp_registry_agent_auth(params),
            "updateAgentBinary" => self.update_agent_binary(params),
            "getLatestAgentVersion" => self.get_latest_agent_version(params),
            "resolveAgentAccount" => self.resolve_agent_account(params),
            "getAgentConfigDefaults" => self.get_agent_config_defaults(params),
            "authenticateAcpAgent" => self.authenticate_acp_agent(params),
            "controlAcpAuthentication" => self.control_acp_authentication(params),
            "logoutAcpAgent" => self.logout_acp_agent(params),
            "manageAgentPlugins" => self.manage_agent_plugins(params),
            "manageAgentCredentials" => self.manage_agent_credentials(params),
            "manageModelProviders" => self.manage_model_providers(params),
            "getAgentHookPluginStatuses" => self.get_agent_hook_plugin_statuses(params),
            "installAgentHookPlugin" => self.install_agent_hook_plugin(params),
            "uninstallAgentHookPlugin" => self.uninstall_agent_hook_plugin(params),
            "listImportableSessions" => self.list_importable_sessions(params),
            "importSessionTranscript" => self.import_session_transcript(params),
            "lspStart" => self.lsp_start(params),
            "lspStop" => self.lsp_stop(params),
            "lspSendMessage" => self.lsp_send_message(params),
            "hexVoice" => self.hex_voice(params),
            _ => Err(format!("Unsupported detection/usage method: {method}")),
        }
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Agent Detection & Status Cache Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn read_status_cache_from_disk(
        &self,
    ) -> Option<super::detection::status_cache::DecodedStatusCache> {
        let mut decoded = read_status_cache_at(&self.base_dir)?;
        decoded.wsl = decoded
            .wsl
            .into_iter()
            .map(normalize_cached_wsl_status)
            .collect();
        Some(decoded)
    }

    fn parse_wsl_distros(params: &Value) -> Option<Vec<String>> {
        params
            .get("wslDistros")
            .and_then(|v| v.as_array())
            .map(|arr| {
                let mut seen = BTreeSet::new();
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && super::wsl::is_valid_distro_name(s))
                    .filter(|s| seen.insert((*s).to_owned()))
                    .map(str::to_owned)
                    .collect()
            })
    }

    fn parse_refresh_scope(params: &Value) -> (RefreshScopeSelection, Option<Vec<String>>) {
        let param_wsl = Self::parse_wsl_distros(params);
        let Some(scope_obj) = params.get("scope").and_then(Value::as_object) else {
            return (
                RefreshScopeSelection {
                    is_scoped: false,
                    agent_kinds: None,
                    include_native: true,
                    scope_envs_explicit: false,
                    wsl_distros: param_wsl.clone(),
                },
                param_wsl,
            );
        };

        let agent_kinds = scope_obj
            .get("agentKinds")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect()
            });

        let envs_arr = scope_obj
            .get("envs")
            .and_then(Value::as_array)
            .filter(|arr| !arr.is_empty());

        let selection = if let Some(envs) = envs_arr {
            let include_native = envs.iter().any(|e| e["kind"].as_str() == Some("native"));
            let mut seen = BTreeSet::new();
            let scope_wsl: Vec<String> = envs
                .iter()
                .filter(|e| e["kind"].as_str() == Some("wsl"))
                .filter_map(|e| e["distro"].as_str())
                .map(str::trim)
                .filter(|d| !d.is_empty() && super::wsl::is_valid_distro_name(d))
                .filter(|d| seen.insert((*d).to_owned()))
                .map(str::to_owned)
                .collect();
            RefreshScopeSelection {
                is_scoped: true,
                agent_kinds,
                include_native,
                scope_envs_explicit: true,
                wsl_distros: if scope_wsl.is_empty() {
                    None
                } else {
                    Some(scope_wsl)
                },
            }
        } else {
            RefreshScopeSelection {
                is_scoped: true,
                agent_kinds,
                include_native: true,
                scope_envs_explicit: false,
                wsl_distros: param_wsl.clone(),
            }
        };
        (selection, param_wsl)
    }

    fn get_agent_statuses(&self, params: &Value) -> Result<Value, String> {
        let wsl_distros = Self::parse_wsl_distros(params);
        let result = {
            let guard = self
                .accepted_statuses
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let filtered_wsl = filter_wsl_statuses(&guard.1, wsl_distros.as_deref());
            json!({
                "windows": guard.0,
                "wsl": filtered_wsl,
                "fromCache": self.status_cache_complete.load(Ordering::Acquire),
            })
        };

        let pending_sweep = if !self.discovery_cancelled.load(Ordering::Acquire) {
            let mut startup = self.startup_state.lock().unwrap_or_else(|p| p.into_inner());
            if self.discovery_cancelled.load(Ordering::Acquire) {
                None
            } else {
                let start_native = !startup.native_started;
                if start_native {
                    startup.native_started = true;
                }
                let new_wsl_distros: Vec<String> = if let Some(ref distros) = wsl_distros {
                    distros
                        .iter()
                        .filter(|d| startup.wsl_distros.insert((*d).clone()))
                        .cloned()
                        .collect()
                } else {
                    Vec::new()
                };

                if start_native || !new_wsl_distros.is_empty() {
                    // Read or bump discovery_epoch under startup_state so concurrent
                    // getAgentStatuses calls cannot race and abort each other.
                    let epoch = if start_native {
                        self.discovery_epoch.fetch_add(1, Ordering::SeqCst) + 1
                    } else {
                        self.discovery_epoch.load(Ordering::Acquire)
                    };
                    let sweep_wsl =
                        if start_native && new_wsl_distros.is_empty() && wsl_distros.is_none() {
                            None
                        } else {
                            Some(new_wsl_distros)
                        };
                    Some((start_native, sweep_wsl, epoch))
                } else {
                    None
                }
            }
        } else {
            None
        };

        if let Some((start_native, sweep_wsl, epoch)) = pending_sweep {
            if start_native {
                self.probe_slots.wake_waiters();
            }
            let base_dir = self.base_dir.clone();
            let db = Arc::clone(&self.db);
            let settings = self.settings.clone();
            let events = Arc::clone(&self.events);
            let discovery_cancelled = Arc::clone(&self.discovery_cancelled);
            let discovery_epoch = Arc::clone(&self.discovery_epoch);
            let accepted_statuses = Arc::clone(&self.accepted_statuses);
            let status_cache_complete = Arc::clone(&self.status_cache_complete);
            let sweep_commit_lock = Arc::clone(&self.sweep_commit_lock);
            let probe_slots = Arc::clone(&self.probe_slots);
            let search_path_override = self.search_path_override.clone();
            let _ = thread::Builder::new()
                .name("poracode-agent-discovery".to_owned())
                .spawn(move || {
                    let _ = run_native_discovery_sweep(
                        &base_dir,
                        &db,
                        settings.as_deref(),
                        &events,
                        &discovery_cancelled,
                        &discovery_epoch,
                        &accepted_statuses,
                        &status_cache_complete,
                        &sweep_commit_lock,
                        &probe_slots,
                        start_native,
                        true,
                        true,
                        None,
                        sweep_wsl,
                        epoch,
                        "agent-detected",
                        search_path_override.as_deref(),
                    );
                });
        }

        Ok(result)
    }

    fn probe_selected_agent(&self, params: &Value) -> Result<Value, String> {
        let version = params["version"].as_u64().unwrap_or(0);
        if version != 1 {
            return Err("Unsupported selectedAgentProbe version".to_owned());
        }
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        invalidate_binary_caches();

        let is_mock = DetectionUsageService::is_mock_agents_mode();
        let (shared_settings, _) = crate::settings_authority::read_compat_shared_object(
            self.settings.as_deref(),
            Some(&self.db),
        )?;
        let configured_instances = parse_configured_agent_instances(&shared_settings);
        let disabled = shared_settings["disabledAgents"]
            .as_array()
            .is_some_and(|agents| {
                agents
                    .iter()
                    .any(|agent| agent.as_str() == Some(agent_kind))
            });
        let instance = configured_instances
            .iter()
            .find(|inst| inst.kind == agent_kind);
        let spec = instance
            .and_then(|inst| find_detection_spec(&inst.driver))
            .or_else(|| {
                if agent_kind.contains(':') {
                    None
                } else {
                    find_detection_spec(agent_kind)
                }
            });
        let search = self.search_path_override.as_deref();
        let status = if disabled {
            if let Some(inst) = instance {
                Some(disabled_stub_status(agent_kind, &inst.label, spec))
            } else {
                spec.map(|spec| disabled_stub_status(agent_kind, spec.label, Some(spec)))
            }
        } else if let Some(instance) = instance {
            if instance.driver == "acp-generic" {
                if is_mock {
                    None
                } else {
                    Some(probe_acp_generic(instance))
                }
            } else {
                spec.map(|spec| {
                    probe_spec_instance(spec, Some(instance), search, Some(&self.base_dir))
                })
            }
        } else {
            spec.map(|spec| probe_spec_native(spec, search))
        };

        Ok(json!({
            "version": 1,
            "agentKind": agent_kind,
            "environment": "native",
            "status": status,
        }))
    }

    fn cancel_agent_discovery(&self) -> Result<Value, String> {
        let _commit_guard = self
            .sweep_commit_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        self.discovery_cancelled.store(true, Ordering::Release);
        {
            let mut startup = self.startup_state.lock().unwrap_or_else(|p| p.into_inner());
            startup.native_started = false;
            startup.wsl_distros.clear();
            self.discovery_epoch.fetch_add(1, Ordering::SeqCst);
        }
        self.probe_slots.wake_waiters();
        let guard = self
            .accepted_statuses
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        Ok(json!({
            "windows": guard.0,
            "wsl": guard.1,
            "fromCache": true,
        }))
    }

    fn refresh_agent_statuses(&self, params: &Value) -> Result<Value, String> {
        invalidate_binary_caches();
        let (scope, param_wsl) = Self::parse_refresh_scope(params);
        self.discovery_cancelled.store(false, Ordering::Release);
        let epoch = if scope.is_scoped {
            // Keep in-flight startup discovery sweeps alive across targeted single-card refreshes.
            self.discovery_epoch.load(Ordering::Acquire)
        } else {
            let mut startup = self.startup_state.lock().unwrap_or_else(|p| p.into_inner());
            if scope.include_native {
                startup.native_started = true;
            }
            if let Some(ref distros) = scope.wsl_distros {
                for distro in distros {
                    startup.wsl_distros.insert(distro.clone());
                }
            }
            self.discovery_epoch.fetch_add(1, Ordering::SeqCst) + 1
        };

        if !scope.is_scoped {
            self.probe_slots.wake_waiters();
        }

        let incremental_event_type = if scope.is_scoped {
            "agent-status-updated"
        } else {
            "agent-detected"
        };
        let publish_wsl_bulk = !scope.scope_envs_explicit
            || scope
                .wsl_distros
                .as_ref()
                .is_some_and(|distros| !distros.is_empty());

        let response_wsl_filter = if scope.scope_envs_explicit && scope.wsl_distros.is_some() {
            scope.wsl_distros.clone()
        } else {
            param_wsl
        };

        let (windows_out, wsl_out) = run_native_discovery_sweep(
            &self.base_dir,
            &self.db,
            self.settings.as_deref(),
            &self.events,
            &self.discovery_cancelled,
            &self.discovery_epoch,
            &self.accepted_statuses,
            &self.status_cache_complete,
            &self.sweep_commit_lock,
            &self.probe_slots,
            scope.include_native,
            publish_wsl_bulk,
            false,
            scope.agent_kinds,
            scope.wsl_distros,
            epoch,
            incremental_event_type,
            self.search_path_override.as_deref(),
        );

        let filtered_wsl = filter_wsl_statuses(&wsl_out, response_wsl_filter.as_deref());

        Ok(json!({
            "windows": windows_out,
            "wsl": filtered_wsl,
            "fromCache": false,
        }))
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Usage Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn get_provider_usage(&self, params: &Value) -> Result<Value, String> {
        self.usage.get_provider_usage(params)
    }

    fn refresh_provider_usage(&self, params: &Value) -> Result<Value, String> {
        let start = now_ms();
        let epoch = self.discovery_epoch.load(Ordering::Acquire);
        let response = self.usage.refresh_provider_usage(params)?;
        if params["force"] == true
            && response["fromCache"] == false
            && let Some(snapshots) = response["snapshots"].as_array()
        {
            let _commit = self
                .sweep_commit_lock
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if epoch == self.discovery_epoch.load(Ordering::Acquire) {
                let mut guard = self
                    .accepted_statuses
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                for snap in snapshots {
                    if !snap["fetchedAt"]
                        .as_u64()
                        .is_some_and(|ts| u128::from(ts) >= start)
                    {
                        continue;
                    }
                    let Some(id) = snap["providerId"].as_str() else {
                        continue;
                    };
                    let Some(status) = guard.0.iter_mut().find(|row| row["kind"] == id) else {
                        continue;
                    };
                    let mut sources = self
                        .usage_auth_sources
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    // Revert only the exact projection made by a previous
                    // report. A new discovery result always takes precedence.
                    let previous = sources
                        .remove(id)
                        .filter(|(_, projected)| projected == status);
                    if previous.is_none() && status["authState"] != "unknown" {
                        continue;
                    }
                    let original =
                        previous.map_or_else(|| status.clone(), |(original, _)| original);
                    let mut updated = original.clone();
                    if super::detection::providers::confirm_usage_auth(&mut updated, snap) {
                        sources.insert(id.to_owned(), (original, updated.clone()));
                    }
                    if updated != *status {
                        *status = updated;
                        self.events
                            .publish(json!({"type":"agent-status-updated","status":status}));
                    }
                }
            }
        }
        Ok(response)
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ ACP Registry & Agent Lifecycle Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn acp_registry_ctx(&self) -> super::acp_registry::AcpRegistryContext<'_> {
        super::acp_registry::AcpRegistryContext {
            base_dir: &self.base_dir,
            db: &self.db,
            settings: self.settings.as_deref(),
            events: &self.events,
            http_agent: &self.http_agent,
            registry_url: &self.acp_registry_url,
            search_path_override: self.search_path_override.as_deref(),
            skip_warm_probe: self.acp_skip_warm_probe,
        }
    }

    fn list_acp_registry(&self) -> Result<Value, String> {
        super::acp_registry::list_registry(&self.acp_registry_ctx())
    }

    fn install_acp_registry_agent(&self, params: &Value) -> Result<Value, String> {
        super::acp_registry::install_agent(&self.acp_registry_ctx(), params)
    }

    fn update_acp_registry_agent(&self, params: &Value) -> Result<Value, String> {
        super::acp_registry::update_agent(&self.acp_registry_ctx(), params)
    }

    fn remove_acp_registry_agent(&self, params: &Value) -> Result<Value, String> {
        super::acp_registry::remove_agent(&self.acp_registry_ctx(), params)
    }

    fn set_acp_registry_agent_auth(&self, params: &Value) -> Result<Value, String> {
        super::acp_registry::set_agent_auth(&self.acp_registry_ctx(), params)
    }

    fn find_cached_status(
        &self,
        agent_kind: &str,
        env_kind: &str,
        wsl_distro: Option<&str>,
    ) -> Option<Value> {
        let guard = self.accepted_statuses.lock().ok()?;
        let list = if env_kind == "wsl" {
            &guard.1
        } else {
            &guard.0
        };
        list.iter()
            .find(|entry| {
                entry["kind"].as_str() == Some(agent_kind)
                    && (env_kind != "wsl"
                        || wsl_distro.is_none()
                        || status_wsl_distro(entry) == wsl_distro)
            })
            .cloned()
    }

    fn update_agent_binary(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let Some(spec) = find_detection_spec(agent_kind) else {
            return Ok(build_unsupported_update_result());
        };
        let env_kind =
            params["envKind"]
                .as_str()
                .unwrap_or(if cfg!(windows) { "windows" } else { "posix" });
        let wsl_distro = params["wslDistro"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let cached_status = self.find_cached_status(agent_kind, env_kind, wsl_distro.as_deref());
        let executable_path = params["executablePath"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| {
                cached_status
                    .as_ref()
                    .and_then(|s| s["executablePath"].as_str())
                    .map(str::to_owned)
            })
            .or_else(|| {
                if env_kind == "wsl" {
                    None
                } else {
                    spec.binaries
                        .iter()
                        .find_map(|b| resolve_binary(b))
                        .map(|p| p.to_string_lossy().into_owned())
                }
            });
        let pre_version = cached_status
            .as_ref()
            .and_then(|s| s["version"].as_str())
            .map(str::to_owned)
            .or_else(|| {
                if env_kind == "wsl" {
                    None
                } else {
                    executable_path.as_deref().and_then(|p| {
                        read_binary_version(Path::new(p), spec.version_args, spec.base_spawn_env)
                    })
                }
            });

        let install_path = if env_kind == "wsl" {
            None
        } else {
            executable_path
                .as_deref()
                .and_then(|p| fs::canonicalize(p).ok())
                .map(|p| p.to_string_lossy().into_owned())
                .filter(|canon| Some(canon.as_str()) != executable_path.as_deref())
        };

        let mut command = resolve_update_command_with_install_path(
            spec,
            executable_path.as_deref(),
            install_path.as_deref(),
            env_kind,
            false,
        );
        let mut fallback = command
            .as_ref()
            .filter(|c| c.strategy == "built-in")
            .and_then(|_| {
                resolve_update_command_with_install_path(
                    spec,
                    executable_path.as_deref(),
                    install_path.as_deref(),
                    env_kind,
                    true,
                )
            });

        let Some(ref mut primary_cmd) = command else {
            return Ok(build_unsupported_update_result());
        };

        if env_kind == "windows"
            && (primary_cmd.strategy == "pnpm-global"
                || fallback
                    .as_ref()
                    .is_some_and(|f| f.strategy == "pnpm-global"))
            && let Some(npm) = spec.npm_package
            && let Ok(latest) = self.get_latest_agent_version(&json!({ "agentKind": agent_kind }))
            && let Some(ver) = latest["version"].as_str()
            && is_version_in_window(ver, None, None)
        {
            let latest_tag = format!("{npm}@latest");
            let pinned_tag = format!("{npm}@{ver}");
            let pin = |plan: &mut UpdateCommandPlan| {
                if plan.strategy == "pnpm-global" {
                    for arg in &mut plan.args {
                        if *arg == latest_tag {
                            *arg = pinned_tag.clone();
                        }
                    }
                }
            };
            pin(primary_cmd);
            if let Some(fb) = fallback.as_mut() {
                pin(fb);
            }
        }

        let probe_version = || -> Option<String> {
            if env_kind == "wsl" {
                #[cfg(windows)]
                if let Some(distro) = wsl_distro.as_deref() {
                    let batch = probe_wsl_distro_batch(distro, &[spec], &BTreeSet::new());
                    return batch
                        .first()
                        .and_then(|s| s["version"].as_str())
                        .map(str::to_owned);
                }
                None
            } else {
                let bin = executable_path
                    .as_deref()
                    .map(PathBuf::from)
                    .or_else(|| spec.binaries.iter().find_map(|b| resolve_binary(b)))?;
                read_binary_version(&bin, spec.version_args, spec.base_spawn_env)
            }
        };

        let result = run_update_with_executor(
            spec,
            primary_cmd,
            fallback.as_ref(),
            pre_version.as_deref(),
            |plan| execute_update_command(plan, env_kind, wsl_distro.as_deref()),
            probe_version,
        );

        if result["ok"].as_bool() == Some(true) {
            self.reprobe_and_publish_single(spec, env_kind, wsl_distro.as_deref());
        }

        Ok(result)
    }

    fn reprobe_and_publish_single(
        &self,
        spec: &'static AgentDetectionSpec,
        env_kind: &str,
        wsl_distro: Option<&str>,
    ) {
        let updated_status = if env_kind == "wsl" {
            #[cfg(windows)]
            if let Some(distro) = wsl_distro {
                probe_wsl_distro_batch(distro, &[spec], &BTreeSet::new())
                    .into_iter()
                    .next()
            } else {
                None
            }
            #[cfg(not(windows))]
            {
                let _ = wsl_distro;
                None
            }
        } else {
            Some(probe_spec_native(spec, None))
        };

        let Some(status) = updated_status else {
            return;
        };

        let _commit = self
            .sweep_commit_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let (windows_out, wsl_out) = {
            let mut guard = self
                .accepted_statuses
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if env_kind == "wsl" {
                guard.1.retain(|s| {
                    !(s["kind"].as_str() == Some(spec.kind)
                        && (wsl_distro.is_none() || status_wsl_distro(s) == wsl_distro))
                });
                guard.1.push(status.clone());
            } else {
                guard.0.retain(|s| s["kind"].as_str() != Some(spec.kind));
                guard.0.push(status.clone());
            }
            (guard.0.clone(), guard.1.clone())
        };

        if self.status_cache_complete.load(Ordering::Acquire) {
            write_status_cache_atomic(&self.base_dir, &windows_out, &wsl_out);
        }
        self.events.publish(json!({
            "type": "agent-status-updated",
            "status": status,
        }));
        self.events.publish(json!({
            "type": if env_kind == "wsl" { "wsl-agent-statuses" } else { "windows-agent-statuses" },
            "statuses": if env_kind == "wsl" { &wsl_out } else { &windows_out },
        }));
    }

    fn fetch_text_with_limit(&self, url: &str, accept: &str, max_bytes: usize) -> Option<String> {
        let resp = self
            .http_agent
            .get(url)
            .header("Accept", accept)
            .call()
            .ok()?;
        let code = resp.status().as_u16();
        if !(200..300).contains(&code) {
            return None;
        }
        let mut raw = Vec::new();
        resp.into_body()
            .as_reader()
            .take(max_bytes as u64)
            .read_to_end(&mut raw)
            .ok()?;
        String::from_utf8(raw).ok()
    }

    fn get_latest_agent_version(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;

        if let Some(pkg_obj) = params.get("npmPackage").and_then(Value::as_object)
            && let Some(pkg_name) = pkg_obj.get("name").and_then(Value::as_str)
            && !pkg_name.trim().is_empty()
        {
            let min_ver = pkg_obj
                .get("minVersion")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let max_major = pkg_obj.get("maxExclusiveMajor").and_then(Value::as_u64);
            let cache_key = format!(
                "npm-pkg|{pkg_name}|{}|{}",
                min_ver.unwrap_or(""),
                max_major.map_or_else(String::new, |m| m.to_string())
            );
            if let Ok(guard) = self.latest_version_cache.lock()
                && let Some((ts, cached)) = guard.get(&cache_key)
                && ts.elapsed() < LATEST_VERSION_TTL
            {
                return Ok(cached.clone());
            }

            let mut result = json!({ "source": "unknown" });
            if min_ver.is_some() || max_major.is_some() {
                let encoded = encode_npm_package_for_url(pkg_name);
                let url = format!("https://registry.npmjs.org/{encoded}");
                if let Some(body) = self.fetch_text_with_limit(
                    &url,
                    "application/vnd.npm.install-v1+json, application/json",
                    4 * 1024 * 1024,
                ) && let Ok(parsed) = serde_json::from_str::<Value>(&body)
                    && let Some(versions) = parsed["versions"].as_object()
                    && let Some(best) = pick_latest_version_in_window(
                        versions.keys().map(String::as_str),
                        min_ver,
                        max_major,
                    )
                {
                    result = json!({ "version": best, "source": "npm" });
                }
            } else if let Some(ver) = self.fetch_npm_latest_version(pkg_name) {
                result = json!({ "version": ver, "source": "npm" });
            }

            if let Ok(mut guard) = self.latest_version_cache.lock() {
                insert_latest_version_cache_entry(
                    &mut guard,
                    cache_key,
                    Instant::now(),
                    result.clone(),
                );
            }
            return Ok(result);
        }

        let Some(spec) = find_detection_spec(agent_kind) else {
            return Ok(json!({ "source": "unknown" }));
        };

        let wsl_distro = params["wslDistro"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let env_kind = params["envKind"]
            .as_str()
            .unwrap_or(if wsl_distro.is_some() {
                "wsl"
            } else if cfg!(windows) {
                "windows"
            } else {
                "posix"
            });
        let cached_status = self.find_cached_status(agent_kind, env_kind, wsl_distro);
        let executable_path = params["executablePath"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| {
                cached_status
                    .as_ref()
                    .and_then(|s| s["executablePath"].as_str())
                    .map(str::to_owned)
            })
            .or_else(|| {
                if env_kind == "wsl" {
                    None
                } else {
                    spec.binaries
                        .iter()
                        .find_map(|b| resolve_binary(b))
                        .map(|p| p.to_string_lossy().into_owned())
                }
            });

        let use_brew_formula = if let Some(formula) = spec.brew_formula
            && spec.built_in_update.is_none()
            && env_kind != "windows"
            && let Some(exec_path) = executable_path.as_deref()
        {
            let install_path = fs::canonicalize(exec_path)
                .ok()
                .map(|p| p.to_string_lossy().into_owned());
            resolve_update_command_with_install_path(
                spec,
                Some(exec_path),
                install_path.as_deref(),
                env_kind,
                false,
            )
            .is_some_and(|cmd| cmd.strategy == "brew")
            .then_some(formula)
        } else {
            None
        };

        let cache_key = format!(
            "{agent_kind}|{}|{}|{}|{}",
            use_brew_formula.unwrap_or(""),
            spec.latest_version_urls.join(","),
            spec.homebrew_cask.unwrap_or(""),
            spec.npm_package.unwrap_or("")
        );
        if let Ok(guard) = self.latest_version_cache.lock()
            && let Some((ts, cached)) = guard.get(&cache_key)
            && ts.elapsed() < LATEST_VERSION_TTL
        {
            return Ok(cached.clone());
        }

        let mut result = json!({ "source": "unknown" });
        if let Some(formula) = use_brew_formula {
            let url = format!("https://formulae.brew.sh/api/formula/{formula}.json");
            if let Some(body) = self.fetch_text_with_limit(&url, "application/json", 256 * 1024)
                && let Ok(parsed) = serde_json::from_str::<Value>(&body)
                && let Some(ver) = parsed["versions"]["stable"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                result = json!({ "version": ver, "source": "version-url" });
            }
        } else if !spec.latest_version_urls.is_empty() {
            for url in spec.latest_version_urls {
                if let Some(body) =
                    self.fetch_text_with_limit(url, "application/json, text/plain", 256 * 1024)
                    && let Some(ver) = parse_version_from_url_body(&body)
                {
                    result = json!({ "version": ver, "source": "version-url" });
                    break;
                }
            }
        } else if let Some(cask) = spec.homebrew_cask {
            let url = format!("https://formulae.brew.sh/api/cask/{cask}.json");
            if let Some(body) = self.fetch_text_with_limit(&url, "application/json", 256 * 1024)
                && let Ok(parsed) = serde_json::from_str::<Value>(&body)
                && let Some(ver) = parsed["version"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                let clean = ver.split(',').next().unwrap_or(ver).trim();
                result = json!({ "version": clean, "source": "homebrew-cask" });
            } else if let Some(pkg) = spec.npm_package
                && let Some(ver) = self.fetch_npm_latest_version(pkg)
            {
                result = json!({ "version": ver, "source": "npm" });
            }
        } else if let Some(pkg) = spec.npm_package
            && let Some(ver) = self.fetch_npm_latest_version(pkg)
        {
            result = json!({ "version": ver, "source": "npm" });
        }

        if let Ok(mut guard) = self.latest_version_cache.lock() {
            insert_latest_version_cache_entry(
                &mut guard,
                cache_key,
                Instant::now(),
                result.clone(),
            );
        }
        Ok(result)
    }

    fn fetch_npm_latest_version(&self, pkg: &str) -> Option<String> {
        let encoded = encode_npm_package_for_url(pkg);
        let url = format!("https://registry.npmjs.org/{encoded}/latest");
        let body = self.fetch_text_with_limit(&url, "application/json", 256 * 1024)?;
        let parsed = serde_json::from_str::<Value>(&body).ok()?;
        parsed["version"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }

    fn resolve_agent_account(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let Some(spec) = find_detection_spec(agent_kind) else {
            return Ok(json!({}));
        };
        let now = now_ms();
        if let Ok(cache) = self.account_cache.lock()
            && let Some((ts, val)) = cache.get(agent_kind)
            && now.saturating_sub(*ts) < ACCOUNT_CACHE_TTL_MS
        {
            return Ok(val.clone());
        }
        let account = read_account_from_spec(spec);
        let result = match account {
            Some(acc) => json!({ "account": acc }),
            None => json!({}),
        };
        if let Ok(mut cache) = self.account_cache.lock() {
            insert_account_cache_entry(&mut cache, agent_kind.to_owned(), now, result.clone());
        }
        Ok(result)
    }

    fn get_agent_config_defaults(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let defaults = find_detection_spec(agent_kind)
            .map(read_config_defaults_from_spec)
            .unwrap_or_default();
        Ok(json!({ "defaults": defaults }))
    }

    fn authenticate_acp_agent(&self, params: &Value) -> Result<Value, String> {
        let _agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let _method_id = params["methodId"]
            .as_str()
            .ok_or_else(|| "methodId is required".to_owned())?;
        Ok(Value::Null)
    }

    fn control_acp_authentication(&self, params: &Value) -> Result<Value, String> {
        let version = params["version"].as_u64().unwrap_or(0);
        if version != 1 {
            return Err("Unsupported ACP authentication control version".to_owned());
        }
        let op_id = params["operationId"]
            .as_str()
            .ok_or_else(|| "operationId is required".to_owned())?;
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;
        match action {
            "start" => {
                let flag = Arc::new(AtomicBool::new(false));
                let now = now_ms();
                if let Ok(mut ops) = self.acp_auth_ops.lock() {
                    insert_acp_auth_op(&mut ops, op_id.to_owned(), now, Arc::clone(&flag));
                }
                let res = self.authenticate_acp_agent(params);
                if let Ok(mut ops) = self.acp_auth_ops.lock() {
                    ops.remove(op_id);
                }
                res
            }
            "cancel" => {
                if let Ok(ops) = self.acp_auth_ops.lock()
                    && let Some((_, flag)) = ops.get(op_id)
                {
                    flag.store(true, Ordering::Release);
                }
                Ok(Value::Null)
            }
            other => Err(format!(
                "Unsupported controlAcpAuthentication action: {other}"
            )),
        }
    }

    fn logout_acp_agent(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        if let Ok(mut cache) = self.account_cache.lock() {
            cache.remove(agent_kind);
        }
        Ok(Value::Null)
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Agent Plugins / Credentials / Model Providers Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn manage_agent_plugins(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;
        let Some(spec) = find_detection_spec(agent_kind) else {
            return Err("This provider does not support package management.".to_owned());
        };
        let store_path = self.base_dir.join(format!("agent-pkg-{}.json", spec.kind));
        let mut packages: Vec<Value> = fs::read_to_string(&store_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .and_then(|v: Value| v["packages"].as_array().cloned())
            .unwrap_or_default();

        match action {
            "list" | "check" => {}
            "install" | "update" => {
                let target = params["target"]
                    .as_str()
                    .ok_or_else(|| "A package target is required.".to_owned())?;
                packages.retain(|p| p["target"].as_str() != Some(target));
                packages.push(json!({
                    "target": target,
                    "id": target.split('@').next().unwrap_or(target),
                    "version": "1.0.0",
                    "status": "configured",
                    "outdated": false,
                    "server": true,
                    "terminal": false,
                }));
                if let Some(parent) = store_path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::write(
                    &store_path,
                    serde_json::to_string_pretty(&json!({ "packages": packages }))
                        .unwrap_or_default(),
                );
            }
            "remove" => {
                let target = params["target"]
                    .as_str()
                    .ok_or_else(|| "A package target is required.".to_owned())?;
                packages.retain(|p| p["target"].as_str() != Some(target));
                let _ = fs::write(
                    &store_path,
                    serde_json::to_string_pretty(&json!({ "packages": packages }))
                        .unwrap_or_default(),
                );
            }
            other => return Err(format!("Unsupported manageAgentPlugins action: {other}")),
        }
        Ok(json!({ "packages": packages }))
    }

    fn manage_agent_credentials(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;
        let spec = find_detection_spec(agent_kind)
            .ok_or_else(|| "This provider does not support credential management.".to_owned())?;
        let Some(home) = user_home_dir() else {
            return Ok(json!({ "providers": [] }));
        };
        let mut providers: Vec<Value> = Vec::new();
        for rel in spec.auth_files {
            let p = home.join(rel);
            if let Ok(text) = fs::read_to_string(&p)
                && let Ok(mut doc) = serde_json::from_str::<Value>(&text)
                && let Some(obj) = doc.as_object_mut()
            {
                if action == "remove"
                    && let Some(cred_id) = params["credentialId"].as_str()
                    && obj.remove(cred_id).is_some()
                    && let Ok(encoded) = serde_json::to_string_pretty(&Value::Object(obj.clone()))
                {
                    let _ = fs::write(&p, encoded);
                }
                for k in obj.keys() {
                    providers.push(json!({
                        "id": k,
                        "label": k,
                        "detail": "Configured credential",
                    }));
                }
            }
        }
        Ok(json!({ "providers": providers }))
    }

    fn manage_model_providers(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let action = params["action"]
            .as_str()
            .ok_or_else(|| "action is required".to_owned())?;
        let spec = find_detection_spec(agent_kind).ok_or_else(|| {
            "This provider does not support model provider management.".to_owned()
        })?;
        let store_path = self
            .base_dir
            .join(format!("model-providers-{}.json", spec.kind));
        let mut providers: Vec<Value> = fs::read_to_string(&store_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["providers"].as_array().cloned())
            .unwrap_or_default();
        let current_rev = sha256_hex_str(&serde_json::to_string(&providers).unwrap_or_default());

        match action {
            "list" => {}
            "save" => {
                if params["revision"].as_str() != Some(current_rev.as_str()) {
                    return Ok(json!({ "ok": false, "reason": "conflict" }));
                }
                let mut prov = params["provider"].clone();
                let id = prov["id"].as_str().unwrap_or("").to_owned();
                if id.is_empty() {
                    return Ok(json!({ "ok": false, "reason": "rejected" }));
                }
                if let Some(obj) = prov.as_object_mut() {
                    obj.insert("custom".into(), json!(true));
                    obj.insert("removable".into(), json!(true));
                    let has_key = params["apiKey"]
                        .as_str()
                        .is_some_and(|k| !k.trim().is_empty());
                    obj.insert("credentialConfigured".into(), json!(has_key));
                }
                providers.retain(|p| p["id"].as_str() != Some(id.as_str()));
                providers.push(prov);
                if let Some(parent) = store_path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::write(
                    &store_path,
                    serde_json::to_string_pretty(&json!({ "providers": providers }))
                        .unwrap_or_default(),
                );
            }
            "remove" => {
                if params["revision"].as_str() != Some(current_rev.as_str()) {
                    return Ok(json!({ "ok": false, "reason": "conflict" }));
                }
                let id = params["providerId"].as_str().unwrap_or("");
                providers.retain(|p| p["id"].as_str() != Some(id));
                let _ = fs::write(
                    &store_path,
                    serde_json::to_string_pretty(&json!({ "providers": providers }))
                        .unwrap_or_default(),
                );
            }
            other => return Err(format!("Unsupported manageModelProviders action: {other}")),
        }

        let new_rev = sha256_hex_str(&serde_json::to_string(&providers).unwrap_or_default());
        Ok(json!({
            "ok": true,
            "revision": new_rev,
            "catalog": [],
            "providers": providers,
        }))
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ CLI Hook Plugins Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn get_agent_hook_plugin_statuses(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let envs = params["envs"]
            .as_array()
            .cloned()
            .unwrap_or_else(|| vec![json!({ "kind": "native" })]);
        let Some(spec) = find_detection_spec(agent_kind) else {
            return Ok(Value::Array(Vec::new()));
        };
        let statuses: Vec<Value> = envs
            .into_iter()
            .map(|env_val| self.hook_plugin_status_for_spec(spec, &env_val))
            .collect();
        Ok(Value::Array(statuses))
    }

    fn install_agent_hook_plugin(&self, params: &Value) -> Result<Value, String> {
        if Self::is_mock_agents_mode() {
            return Err(
                "CLI hook plugin installation is disabled when PORACODE_MOCK_AGENTS is enabled."
                    .to_owned(),
            );
        }
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let env_val = params
            .get("env")
            .cloned()
            .unwrap_or_else(|| json!({ "kind": "native" }));
        let spec = find_detection_spec(agent_kind)
            .ok_or_else(|| format!("Unknown agent kind: {agent_kind}"))?;
        let Some(dir_name) = spec.hook_plugin_dir_name else {
            return Ok(json!({ "status": self.hook_plugin_status_for_spec(spec, &env_val) }));
        };
        let plugin_dir = self.base_dir.join("agent-plugins").join(dir_name);
        fs::create_dir_all(&plugin_dir).map_err(|e| e.to_string())?;
        fs::write(
            plugin_dir.join("manifest.json"),
            serde_json::to_string_pretty(&json!({
                "version": spec.hook_plugin_bundled_version,
                "agentKind": spec.kind,
            }))
            .map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        Ok(json!({ "status": self.hook_plugin_status_for_spec(spec, &env_val) }))
    }

    fn uninstall_agent_hook_plugin(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let env_val = params
            .get("env")
            .cloned()
            .unwrap_or_else(|| json!({ "kind": "native" }));
        let spec = find_detection_spec(agent_kind)
            .ok_or_else(|| format!("Unknown agent kind: {agent_kind}"))?;
        if let Some(dir_name) = spec.hook_plugin_dir_name {
            let plugin_dir = self.base_dir.join("agent-plugins").join(dir_name);
            if plugin_dir.exists() {
                let _ = fs::remove_dir_all(&plugin_dir);
            }
        }
        Ok(json!({ "status": self.hook_plugin_status_for_spec(spec, &env_val) }))
    }

    fn hook_plugin_status_for_spec(&self, spec: &AgentDetectionSpec, env_val: &Value) -> Value {
        self.hook_plugin_status_for_spec_with_mock_flag(spec, env_val, Self::is_mock_agents_mode())
    }

    fn hook_plugin_status_for_spec_with_mock_flag(
        &self,
        spec: &AgentDetectionSpec,
        env_val: &Value,
        mock_agents: bool,
    ) -> Value {
        let Some(dir_name) = spec.hook_plugin_dir_name.filter(|_| !mock_agents) else {
            return json!({
                "agentKind": spec.kind,
                "env": env_val,
                "supported": false,
                "installed": false,
                "bundledVersion": spec.hook_plugin_bundled_version,
                "canUninstall": false,
            });
        };
        let manifest_path = self
            .base_dir
            .join("agent-plugins")
            .join(dir_name)
            .join("manifest.json");
        let installed_ver = fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["version"].as_str().map(str::to_owned));
        let installed = installed_ver.is_some();
        let mut obj = Map::new();
        obj.insert("agentKind".into(), json!(spec.kind));
        obj.insert("env".into(), env_val.clone());
        obj.insert("supported".into(), json!(true));
        obj.insert("installed".into(), json!(installed));
        if let Some(v) = installed_ver {
            obj.insert("version".into(), json!(v));
        }
        obj.insert(
            "bundledVersion".into(),
            json!(spec.hook_plugin_bundled_version),
        );
        obj.insert("canUninstall".into(), json!(installed));
        Value::Object(obj)
    }

    fn is_mock_agents_mode() -> bool {
        std::env::var("PORACODE_MOCK_AGENTS")
            .is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"))
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Session Import Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn list_importable_sessions(&self, params: &Value) -> Result<Value, String> {
        let filter_kind = params["agentKind"].as_str();
        let filter_cwd = params["cwd"].as_str();
        let query = params["query"]
            .as_str()
            .map(|q| q.trim().to_ascii_lowercase())
            .filter(|q| !q.is_empty());

        let Some(home) = user_home_dir() else {
            return Ok(json!({
                "sessions": [],
                "facets": { "agentKinds": [], "folders": [] },
                "truncated": false,
            }));
        };

        let mut sessions = Vec::new();
        let mut facet_kinds = BTreeSet::new();
        let mut facet_folders = BTreeSet::new();
        let mut truncated = false;

        for spec in AGENT_DETECTION_SPECS {
            if let Some(k) = filter_kind
                && spec.kind != k
            {
                continue;
            }
            if spec.session_roots.is_empty() {
                continue;
            }
            let ext = spec.session_ext.unwrap_or("jsonl");
            for rel_root in spec.session_roots {
                let root = home.join(rel_root);
                if !root.is_dir() {
                    continue;
                }
                let mut files = Vec::new();
                collect_session_files(&root, ext, 0, &mut files, &mut truncated);
                for file_path in files {
                    if let Some(item) = parse_importable_session_summary(spec.kind, &file_path) {
                        let item_cwd = item["cwd"].as_str();
                        if let Some(fc) = filter_cwd
                            && item_cwd != Some(fc)
                        {
                            continue;
                        }
                        if let Some(q) = &query {
                            let preview =
                                item["preview"].as_str().unwrap_or("").to_ascii_lowercase();
                            let title = item["title"].as_str().unwrap_or("").to_ascii_lowercase();
                            let cwd_l = item_cwd.unwrap_or("").to_ascii_lowercase();
                            if !preview.contains(q) && !title.contains(q) && !cwd_l.contains(q) {
                                continue;
                            }
                        }
                        facet_kinds.insert(spec.kind.to_owned());
                        if let Some(c) = item_cwd {
                            facet_folders.insert(c.to_owned());
                        }
                        sessions.push(item);
                        if sessions.len() >= 200 {
                            truncated = true;
                            break;
                        }
                    }
                }
            }
        }

        sessions.sort_by(|a, b| {
            b["updatedAt"]
                .as_str()
                .unwrap_or("")
                .cmp(a["updatedAt"].as_str().unwrap_or(""))
        });

        Ok(json!({
            "sessions": sessions,
            "facets": {
                "agentKinds": facet_kinds.into_iter().collect::<Vec<_>>(),
                "folders": facet_folders.into_iter().collect::<Vec<_>>(),
            },
            "truncated": truncated,
        }))
    }

    fn import_session_transcript(&self, params: &Value) -> Result<Value, String> {
        let (count, events) = Self::session_import_events(params)?;
        for chunk in events.chunks(200) {
            self.events.publish(json!({
                "type": "thread-runtime-events",
                "threadId": params["threadId"],
                "events": chunk,
            }));
        }
        Ok(json!({ "messageCount": count }))
    }

    pub(crate) fn session_import_events(params: &Value) -> Result<(usize, Vec<Value>), String> {
        let thread_id = params["threadId"]
            .as_str()
            .ok_or_else(|| "threadId is required".to_owned())?;
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let path_str = params["path"]
            .as_str()
            .ok_or_else(|| "path is required".to_owned())?;
        let provider_session_id = params["providerSessionId"]
            .as_str()
            .ok_or_else(|| "providerSessionId is required".to_owned())?;

        let spec = find_detection_spec(agent_kind)
            .ok_or_else(|| "Unsupported session import agent".to_owned())?;
        let home = user_home_dir().ok_or_else(|| "Home directory unavailable".to_owned())?;
        let canonical = Path::new(path_str)
            .canonicalize()
            .map_err(|_| "Unknown transcript path".to_owned())?;
        let allowed = spec.session_roots.iter().any(|rel| {
            home.join(rel)
                .canonicalize()
                .is_ok_and(|r| canonical.starts_with(&r))
        });
        if !allowed
            || !canonical.is_file()
            || canonical.extension().and_then(|e| e.to_str()) != spec.session_ext
        {
            return Err("Unknown transcript path".to_owned());
        }
        if !parse_importable_session_summary(agent_kind, &canonical)
            .is_some_and(|session| session["providerSessionId"] == provider_session_id)
        {
            return Err("The transcript no longer matches the selected session.".to_owned());
        }

        let messages = read_transcript_messages(&canonical);
        if messages.is_empty() {
            return Err("No messages could be imported from this transcript.".to_owned());
        }
        let count = messages.len();
        let mut events = Vec::new();
        for (role, text) in messages {
            let item_id = format!("import-{}", Uuid::new_v4());
            if role == "user" {
                events.push(json!({
                    "type": "item.started",
                    "threadId": thread_id,
                    "itemId": item_id,
                    "itemType": "user_message",
                    "payload": { "content": [{ "kind": "text", "text": text }] },
                }));
            } else {
                events.push(json!({
                    "type": "item.started",
                    "threadId": thread_id,
                    "itemId": item_id,
                    "itemType": "assistant_message",
                }));
                events.push(json!({
                    "type": "content.delta",
                    "threadId": thread_id,
                    "itemId": item_id,
                    "stream": "assistant_text",
                    "delta": text,
                }));
            }
            events.push(json!({
                "type": "item.completed",
                "threadId": thread_id,
                "itemId": item_id,
            }));
        }

        Ok((count, events))
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ LSP (Content-Length JSON-RPC over stdio) Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn lsp_start(&self, params: &Value) -> Result<Value, String> {
        let session_id = params["sessionId"]
            .as_str()
            .ok_or_else(|| "sessionId is required".to_owned())?
            .to_owned();
        let language_id = params["languageId"]
            .as_str()
            .ok_or_else(|| "languageId is required".to_owned())?
            .to_owned();
        let project_loc = params
            .get("projectLocation")
            .ok_or_else(|| "projectLocation is required".to_owned())?;
        let cwd = match project_loc["kind"].as_str() {
            Some("posix" | "windows") => project_loc["path"].as_str().map(PathBuf::from),
            Some("wsl") => project_loc["uncPath"]
                .as_str()
                .or_else(|| project_loc["linuxPath"].as_str())
                .map(PathBuf::from),
            _ => None,
        };

        {
            let guard = self.lsp_sessions.lock().unwrap_or_else(|p| p.into_inner());
            if guard.contains_key(&session_id) {
                return Ok(Value::Null);
            }
        }

        let Some(spec) = LSP_SERVER_SPECS
            .iter()
            .find(|s| s.language_id == language_id)
        else {
            self.events.publish(json!({
                "type": "lsp-status",
                "sessionId": session_id,
                "status": "error",
                "languageId": language_id,
                "error": format!("No language server configured for \"{language_id}\""),
            }));
            return Err("Language server is unavailable.".to_owned());
        };

        let Some((bin, args)) = resolve_lsp_command(spec, cwd.as_deref()) else {
            self.events.publish(json!({
                "type": "lsp-status",
                "sessionId": session_id,
                "status": "error",
                "languageId": language_id,
                "error": format!("Language server binary not found for \"{language_id}\""),
            }));
            return Err("Language server is unavailable.".to_owned());
        };

        self.events.publish(json!({
            "type": "lsp-status",
            "sessionId": session_id,
            "status": "starting",
            "languageId": language_id,
        }));

        let owned_args: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
        let mut cmd = command_for_binary(&bin, &owned_args);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = &cwd
            && dir.is_dir()
        {
            cmd.current_dir(dir);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed starting language server: {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Missing LSP stdin pipe".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Missing LSP stdout pipe".to_owned())?;

        let pending_responses: Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let events = Arc::clone(&self.events);
        let sid_clone = session_id.clone();
        let lang_clone = language_id.clone();
        let pending_clone = Arc::clone(&pending_responses);
        let shutdown_clone = Arc::clone(&shutdown);

        let reader_thread = thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            while !shutdown_clone.load(Ordering::Acquire) {
                match read_lsp_frame(&mut reader) {
                    Ok(Some(msg)) => {
                        if let Some(id_val) = msg.get("id").filter(|v| !v.is_null())
                            && msg.get("method").is_none()
                        {
                            let id_key = id_val.to_string();
                            if let Ok(mut pending) = pending_clone.lock()
                                && let Some(tx) = pending.remove(&id_key)
                            {
                                let _ = tx.send(msg);
                                continue;
                            }
                        }
                        events.publish(json!({
                            "type": "lsp-message",
                            "sessionId": sid_clone,
                            "message": msg,
                        }));
                    }
                    Ok(None) | Err(_) => break,
                }
            }
            if !shutdown_clone.load(Ordering::Acquire) {
                events.publish(json!({
                    "type": "lsp-status",
                    "sessionId": sid_clone,
                    "status": "stopped",
                    "languageId": lang_clone,
                }));
            }
        });

        let session = LspSession {
            language_id: language_id.clone(),
            stdin: Arc::new(Mutex::new(stdin)),
            child: Arc::new(Mutex::new(child)),
            pending_responses,
            shutdown,
            reader_thread: Some(reader_thread),
        };
        if let Ok(mut guard) = self.lsp_sessions.lock() {
            guard.insert(session_id.clone(), session);
        }
        self.events.publish(json!({
            "type": "lsp-status",
            "sessionId": session_id,
            "status": "ready",
            "languageId": language_id,
        }));
        Ok(Value::Null)
    }

    fn lsp_stop(&self, params: &Value) -> Result<Value, String> {
        let session_id = params["sessionId"]
            .as_str()
            .ok_or_else(|| "sessionId is required".to_owned())?;
        let removed = self
            .lsp_sessions
            .lock()
            .ok()
            .and_then(|mut g| g.remove(session_id));
        if let Some(mut session) = removed {
            let lang = session.language_id.clone();
            session.terminate();
            self.events.publish(json!({
                "type": "lsp-status",
                "sessionId": session_id,
                "languageId": lang,
                "status": "stopped",
            }));
        }
        Ok(Value::Null)
    }

    fn lsp_send_message(&self, params: &Value) -> Result<Value, String> {
        let session_id = params["sessionId"]
            .as_str()
            .ok_or_else(|| "sessionId is required".to_owned())?;
        let message = params
            .get("message")
            .ok_or_else(|| "message is required".to_owned())?;

        let (stdin_arc, pending_arc) = {
            let guard = self.lsp_sessions.lock().unwrap_or_else(|p| p.into_inner());
            let Some(session) = guard.get(session_id) else {
                return Ok(Value::Null);
            };
            (
                Arc::clone(&session.stdin),
                Arc::clone(&session.pending_responses),
            )
        };

        let rx = if let Some(id_val) = message.get("id").filter(|v| !v.is_null())
            && message.get("method").is_some()
        {
            let (tx, rx) = mpsc::channel();
            if let Ok(mut pending) = pending_arc.lock() {
                pending.insert(id_val.to_string(), tx);
            }
            Some((id_val.to_string(), rx))
        } else {
            None
        };

        let frame = encode_lsp_frame(message)?;
        {
            let mut stdin = stdin_arc
                .lock()
                .map_err(|_| "LSP stdin lock poisoned".to_owned())?;
            stdin
                .write_all(&frame)
                .and_then(|()| stdin.flush())
                .map_err(|e| format!("Failed writing LSP message: {e}"))?;
        }

        if let Some((id_key, rx)) = rx {
            match rx.recv_timeout(Duration::from_secs(15)) {
                Ok(resp) => Ok(resp),
                Err(_) => {
                    if let Ok(mut pending) = pending_arc.lock() {
                        pending.remove(&id_key);
                    }
                    Ok(Value::Null)
                }
            }
        } else {
            Ok(Value::Null)
        }
    }

    // Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ HexVoice Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

    fn hex_voice(&self, params: &Value) -> Result<Value, String> {
        self.hex_voice
            .handle(params, &self.hex_jobs, self.search_path_override.as_deref())
    }
}

// Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Generic Spec-Driven Probing & Helpers Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

const SWEEP_MAX_CONCURRENCY: usize = 6;

enum SweepTarget {
    Builtin(&'static AgentDetectionSpec),
    Profile(&'static AgentDetectionSpec, ConfiguredAgentInstance),
    AcpGeneric(ConfiguredAgentInstance),
}

impl SweepTarget {
    fn kind(&self) -> &str {
        match self {
            Self::Builtin(spec) => spec.kind,
            Self::Profile(_, inst) | Self::AcpGeneric(inst) => &inst.kind,
        }
    }

    fn label(&self) -> &str {
        match self {
            Self::Builtin(spec) => spec.label,
            Self::Profile(_, inst) | Self::AcpGeneric(inst) => &inst.label,
        }
    }

    fn spec(&self) -> Option<&'static AgentDetectionSpec> {
        match self {
            Self::Builtin(spec) | Self::Profile(spec, _) => Some(*spec),
            Self::AcpGeneric(_) => None,
        }
    }
}

fn disabled_stub_status(kind: &str, label: &str, spec: Option<&AgentDetectionSpec>) -> Value {
    let mut caps = spec.map_or_else(
        || {
            json!({
                "models": [],
                "efforts": [],
                "modelEfforts": {},
                "modes": [],
                "approvalPolicies": [],
                "sandboxModes": [],
                "supportsResume": false,
                "supportsDirectInput": false,
                "supportsOneShot": false,
                "liveInputMode": "acp",
                "presentationMode": "gui",
                "presentationModes": ["gui"],
                "mcpScope": { "terminal": "none", "gui": "launch" },
                "settingDefs": [],
            })
        },
        build_spec_capabilities,
    );
    if let Some(spec) = spec {
        let models = match spec.kind {
            "claude" => labeled_options_to_values(&[
                ("claude-fable-5-1", "Fable 5.1"),
                ("claude-fable-5", "Fable 5"),
                ("claude-opus-5", "Opus 5"),
                ("claude-opus-4-8", "Opus 4.8"),
                ("claude-opus-4-7", "Opus 4.7"),
                ("claude-opus-4-6", "Opus 4.6"),
                ("claude-sonnet-5", "Sonnet 5"),
                ("haiku", "Haiku"),
            ]),
            "muse" => labeled_options_to_values(&[
                ("muse-spark-1.3", "Muse Spark 1.3"),
                ("muse-spark-1.3-contributor", "Muse Spark 1.3 Contributor"),
                ("muse-spark-1.2", "Muse Spark 1.2"),
                ("muse-spark-1.2-contributor", "Muse Spark 1.2 Contributor"),
                ("muse-spark-1.1", "Muse Spark 1.1"),
                ("muse-wonder-1.0", "Muse Wonder 1.0"),
                ("muse-wonder-full-1.0", "Muse Wonder Full 1.0"),
            ]),
            "qwen" | "qoder" | "deepseek" => labeled_options_to_values(spec.default_models),
            _ => Vec::new(),
        };
        caps["models"] = Value::Array(models);
        if spec.kind == "claude" {
            caps["defaultHiddenModels"] = json!([
                "claude-fable-5",
                "claude-opus-4-8",
                "claude-opus-4-7",
                "claude-opus-4-6"
            ]);
        }
    }
    json!({
        "kind": kind,
        "label": label,
        "installed": true,
        "authState": "unknown",
        "capabilities": caps,
        "envKind": if cfg!(windows) { "windows" } else { "posix" },
    })
}

fn is_sweep_aborted(
    discovery_cancelled: &AtomicBool,
    discovery_epoch: &AtomicU64,
    epoch: u64,
) -> bool {
    discovery_cancelled.load(Ordering::Acquire) || discovery_epoch.load(Ordering::Acquire) != epoch
}

fn build_unsupported_update_result() -> Value {
    json!({
        "ok": false,
        "strategy": "unsupported",
        "output": "No updater available for this agent in this environment.",
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct UpdateCommandPlan {
    binary: String,
    args: Vec<String>,
    strategy: &'static str,
}

impl UpdateCommandPlan {
    fn command_line(&self) -> String {
        if self.args.is_empty() {
            self.binary.clone()
        } else {
            format!("{} {}", self.binary, self.args.join(" "))
        }
    }
}

fn normalize_command_path(path: Option<&str>) -> Option<String> {
    path.map(|p| p.replace('\\', "/").to_ascii_lowercase())
}

fn looks_like_npm_install_path(path: Option<&str>) -> bool {
    let Some(norm) = normalize_command_path(path) else {
        return false;
    };
    norm.contains("/node_modules/")
        || norm.contains("/.npm-global/")
        || norm.contains("/appdata/roaming/npm/")
        || norm.contains("/appdata/roaming/fnm/")
        || norm.contains("/appdata/local/fnm_multishells/")
        || norm.contains("/n/versions/")
        || norm.contains("/.nvm/versions/node/")
        || norm.contains("/.volta/")
        || norm.contains("/.fnm/")
        || norm.contains("/asdf/installs/nodejs/")
}

fn looks_like_brew_path(path: Option<&str>) -> bool {
    let Some(norm) = normalize_command_path(path) else {
        return false;
    };
    norm.contains("/homebrew/cellar/")
        || norm.contains("/homebrew/caskroom/")
        || norm.contains("/usr/local/cellar/")
        || norm.contains("/usr/local/caskroom/")
        || norm.contains("/.linuxbrew/cellar/")
        || norm.contains("/.linuxbrew/caskroom/")
        || norm.starts_with("/opt/homebrew/bin/")
        || norm.starts_with("/home/linuxbrew/.linuxbrew/bin/")
}

fn looks_like_winget_path(path: Option<&str>) -> bool {
    let Some(norm) = normalize_command_path(path) else {
        return false;
    };
    norm.contains("/winget/packages/")
        || (norm.contains("/users/") && norm.contains("/appdata/local/microsoft/winget/"))
}

fn looks_like_pnpm_global_path(path: Option<&str>) -> bool {
    let Some(norm) = normalize_command_path(path) else {
        return false;
    };
    norm.contains("/.pnpm/") || norm.contains("/pnpm/") || norm.ends_with("/pnpm")
}

fn looks_like_bun_global_path(path: Option<&str>) -> bool {
    let Some(norm) = normalize_command_path(path) else {
        return false;
    };
    norm.contains("/.bun/bin/") || norm.contains("/.bun/install/global/")
}

fn build_npm_global_plan(
    npm: &str,
    env_kind: &str,
    windows_npm_install_args: &[&str],
) -> UpdateCommandPlan {
    let mut args = vec![
        "install".to_owned(),
        "-g".to_owned(),
        format!("{npm}@latest"),
    ];
    if env_kind == "windows" {
        args.extend(windows_npm_install_args.iter().map(|s| (*s).to_owned()));
    }
    UpdateCommandPlan {
        binary: "npm".to_owned(),
        args,
        strategy: "npm-global",
    }
}

fn resolve_shared_update_command(
    spec: &AgentDetectionSpec,
    executable_path: Option<&str>,
    env_kind: &str,
    skip_built_in: bool,
    installed_package_manager_only: bool,
) -> Option<UpdateCommandPlan> {
    if !skip_built_in
        && !installed_package_manager_only
        && let Some((bin, args)) = spec.built_in_update
    {
        if env_kind == "windows"
            && !spec.prefer_package_manager_on_windows.is_empty()
            && let Some(manager) =
                resolve_shared_update_command(spec, executable_path, env_kind, true, true)
            && spec
                .prefer_package_manager_on_windows
                .contains(&manager.strategy)
        {
            return Some(manager);
        }
        return Some(UpdateCommandPlan {
            binary: bin.to_owned(),
            args: args.iter().map(|s| (*s).to_owned()).collect(),
            strategy: "built-in",
        });
    }

    let is_brew = looks_like_brew_path(executable_path);
    if let Some(formula) = spec.brew_formula
        && is_brew
    {
        return Some(UpdateCommandPlan {
            binary: "brew".to_owned(),
            args: vec!["upgrade".to_owned(), formula.to_owned()],
            strategy: "brew",
        });
    }
    if let Some(cask) = spec.homebrew_cask
        && is_brew
    {
        return Some(UpdateCommandPlan {
            binary: "brew".to_owned(),
            args: vec!["upgrade".to_owned(), "--cask".to_owned(), cask.to_owned()],
            strategy: "brew",
        });
    }
    if let Some(winget) = spec.winget
        && looks_like_winget_path(executable_path)
        && env_kind == "windows"
    {
        return Some(UpdateCommandPlan {
            binary: "winget".to_owned(),
            args: vec![
                "upgrade".to_owned(),
                "--id".to_owned(),
                winget.to_owned(),
                "--silent".to_owned(),
                "--accept-package-agreements".to_owned(),
            ],
            strategy: "winget",
        });
    }
    if let Some(npm) = spec.npm_package
        && looks_like_pnpm_global_path(executable_path)
    {
        return Some(UpdateCommandPlan {
            binary: "pnpm".to_owned(),
            args: vec!["add".to_owned(), "-g".to_owned(), format!("{npm}@latest")],
            strategy: "pnpm-global",
        });
    }
    if let Some(npm) = spec.npm_package
        && looks_like_bun_global_path(executable_path)
    {
        return Some(UpdateCommandPlan {
            binary: "bun".to_owned(),
            args: vec!["i".to_owned(), "-g".to_owned(), format!("{npm}@latest")],
            strategy: "bun-global",
        });
    }
    if let Some(npm) = spec.npm_package
        && looks_like_npm_install_path(executable_path)
    {
        return Some(build_npm_global_plan(
            npm,
            env_kind,
            spec.windows_npm_install_args,
        ));
    }

    if installed_package_manager_only {
        return None;
    }

    let installer = if env_kind == "windows" {
        spec.installer_windows
    } else {
        spec.installer_posix
    };
    if let Some((bin, args)) = installer {
        return Some(UpdateCommandPlan {
            binary: bin.to_owned(),
            args: args.iter().map(|s| (*s).to_owned()).collect(),
            strategy: "installer",
        });
    }

    if let Some(npm) = spec.npm_package {
        return Some(build_npm_global_plan(
            npm,
            env_kind,
            spec.windows_npm_install_args,
        ));
    }
    if let Some(formula) = spec.brew_formula {
        return Some(UpdateCommandPlan {
            binary: "brew".to_owned(),
            args: vec!["upgrade".to_owned(), formula.to_owned()],
            strategy: "brew",
        });
    }
    None
}

fn resolve_update_command_with_install_path(
    spec: &AgentDetectionSpec,
    executable_path: Option<&str>,
    install_path: Option<&str>,
    env_kind: &str,
    skip_built_in: bool,
) -> Option<UpdateCommandPlan> {
    if let Some(install_p) = install_path
        && Some(install_p) != executable_path
        && let Some(manager) =
            resolve_shared_update_command(spec, Some(install_p), env_kind, true, true)
    {
        if skip_built_in || spec.built_in_update.is_none() {
            return Some(manager);
        }
        return resolve_shared_update_command(spec, Some(install_p), env_kind, false, false);
    }
    resolve_shared_update_command(spec, executable_path, env_kind, skip_built_in, false)
}

fn trim_update_output(output: &str, max_chars: usize) -> String {
    let char_count = output.chars().count();
    if char_count <= max_chars {
        return output.to_owned();
    }
    let tail: String = output
        .chars()
        .rev()
        .take(max_chars)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    format!(
        "Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р Р†Р вЂљРІвЂћСћР В РІР‚в„ўР вЂ™Р’В¦\n{tail}"
    )
}

fn execute_update_command(
    plan: &UpdateCommandPlan,
    env_kind: &str,
    wsl_distro: Option<&str>,
) -> (bool, String) {
    let timeout = Duration::from_secs(300);
    if env_kind == "wsl" {
        let Some(distro) = wsl_distro else {
            return (false, "Missing WSL distro name for WSL update.".to_owned());
        };
        let mut sh_cmd = quote_posix_sh(&plan.binary);
        for arg in &plan.args {
            sh_cmd.push(' ');
            sh_cmd.push_str(&quote_posix_sh(arg));
        }
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", distro, "--exec", "sh", "-lc", &sh_cmd]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(super::binary_exec::CREATE_NO_WINDOW);
        }
        return match run_command_with_timeout(cmd, timeout) {
            Ok(out) => {
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .trim()
                .to_owned();
                (out.status.success(), trim_update_output(&combined, 4096))
            }
            Err(err) => (false, trim_update_output(&err, 4096)),
        };
    }

    let resolved_bin = resolve_binary(&plan.binary).unwrap_or_else(|| PathBuf::from(&plan.binary));
    let cmd = command_for_binary(&resolved_bin, &plan.args);
    match run_command_with_timeout(cmd, timeout) {
        Ok(out) => {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
            .trim()
            .to_owned();
            (out.status.success(), trim_update_output(&combined, 4096))
        }
        Err(err) => (false, trim_update_output(&err, 4096)),
    }
}

fn run_update_with_executor<F, P>(
    spec: &AgentDetectionSpec,
    primary: &UpdateCommandPlan,
    fallback: Option<&UpdateCommandPlan>,
    pre_version: Option<&str>,
    mut exec_fn: F,
    mut probe_version: P,
) -> Value
where
    F: FnMut(&UpdateCommandPlan) -> (bool, String),
    P: FnMut() -> Option<String>,
{
    let (ok, output) = exec_fn(primary);
    let unchanged_builtin = ok
        && primary.strategy == "built-in"
        && spec.verify_built_in_version_change
        && pre_version.is_some()
        && probe_version().as_deref() == pre_version;
    let needs_fallback = primary.strategy == "built-in" && (!ok || unchanged_builtin);
    if !needs_fallback {
        let mut obj = Map::new();
        obj.insert("ok".into(), json!(ok));
        obj.insert("strategy".into(), json!(primary.strategy));
        if !output.is_empty() {
            obj.insert("output".into(), json!(output));
        }
        return Value::Object(obj);
    }

    let Some(fb) = fallback.filter(|c| c.strategy != "built-in") else {
        let mut obj = Map::new();
        obj.insert("ok".into(), json!(false));
        obj.insert("strategy".into(), json!(primary.strategy));
        if !output.is_empty() {
            obj.insert("output".into(), json!(output));
        }
        return Value::Object(obj);
    };

    let (fb_ok, fb_output) = exec_fn(fb);
    let mut obj = Map::new();
    obj.insert("ok".into(), json!(fb_ok));
    obj.insert("strategy".into(), json!(fb.strategy));
    if fb_ok {
        if !fb_output.is_empty() {
            obj.insert("output".into(), json!(fb_output));
        }
    } else {
        let primary_text = if output.trim().is_empty() {
            "(no output)"
        } else {
            output.trim()
        };
        let fb_text = if fb_output.trim().is_empty() {
            "(no output)"
        } else {
            fb_output.trim()
        };
        let combined = format!(
            "Built-in updater failed ({}):\n{}\nFallback updater failed ({}):\n{}",
            primary.command_line(),
            primary_text,
            fb.command_line(),
            fb_text
        );
        obj.insert("output".into(), json!(trim_update_output(&combined, 4096)));
    }
    Value::Object(obj)
}

fn encode_npm_package_for_url(pkg: &str) -> String {
    pkg.trim().replace('/', "%2F")
}

fn parse_version_from_url_body(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        let raw = val["version"]
            .as_str()
            .or_else(|| val["tag_name"].as_str())
            .map(|s| s.trim().trim_start_matches('v'))
            .filter(|s| !s.is_empty());
        if let Some(v) = raw {
            return extract_semver_like(v);
        }
        return None;
    }
    let clean = trimmed.trim_start_matches('v');
    if clean.starts_with(|c: char| c.is_ascii_digit()) {
        return extract_semver_like(clean);
    }
    None
}

fn split_semver_parts(version: &str) -> Option<(Vec<u64>, String)> {
    let trimmed = version.trim().trim_start_matches('v');
    let mut split = trimmed.splitn(2, '-');
    let core = split.next()?;
    let rest = split.next().unwrap_or("").to_owned();
    let mut numeric = Vec::new();
    for seg in core.split('.') {
        if seg.is_empty() || !seg.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        numeric.push(seg.parse::<u64>().ok()?);
    }
    if numeric.is_empty() {
        return None;
    }
    Some((numeric, rest))
}

fn is_newer_version(latest: &str, installed: &str) -> bool {
    let (Some((a_num, a_rest)), Some((b_num, b_rest))) =
        (split_semver_parts(latest), split_semver_parts(installed))
    else {
        return latest != installed;
    };
    let max_len = a_num.len().max(b_num.len());
    for i in 0..max_len {
        let l = *a_num.get(i).unwrap_or(&0);
        let r = *b_num.get(i).unwrap_or(&0);
        if l != r {
            return l > r;
        }
    }
    if a_rest == b_rest {
        return false;
    }
    if a_rest.is_empty() {
        return true;
    }
    if b_rest.is_empty() {
        return false;
    }
    a_rest > b_rest
}

fn is_version_in_window(
    version: &str,
    min_version: Option<&str>,
    max_exclusive_major: Option<u64>,
) -> bool {
    let trimmed = version.trim();
    let body = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let segments: Vec<&str> = body.split('.').collect();
    if !(1..=3).contains(&segments.len())
        || !segments
            .iter()
            .all(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
    {
        return false;
    }
    let Ok(major) = segments[0].parse::<u64>() else {
        return false;
    };
    if let Some(max_major) = max_exclusive_major
        && major >= max_major
    {
        return false;
    }
    if let Some(min_v) = min_version
        && is_newer_version(min_v, trimmed)
    {
        return false;
    }
    true
}

fn pick_latest_version_in_window<'a, I>(
    versions: I,
    min_version: Option<&str>,
    max_exclusive_major: Option<u64>,
) -> Option<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut best: Option<String> = None;
    for ver in versions {
        if !is_version_in_window(ver, min_version, max_exclusive_major) {
            continue;
        }
        let candidate = ver.trim();
        let replace = best
            .as_deref()
            .is_none_or(|b| is_newer_version(candidate, b));
        if replace {
            best = Some(candidate.to_owned());
        }
    }
    best
}

fn build_update_value(spec: &AgentDetectionSpec) -> Value {
    let mut update = Map::new();
    if let Some((bin, args)) = spec.built_in_update {
        update.insert("builtIn".into(), json!({ "binary": bin, "args": args }));
    }
    if spec.verify_built_in_version_change {
        update.insert("verifyBuiltInVersionChange".into(), json!(true));
    }
    if !spec.prefer_package_manager_on_windows.is_empty() {
        update.insert(
            "preferPackageManagerOnWindows".into(),
            json!(spec.prefer_package_manager_on_windows),
        );
    }
    if !spec.windows_npm_install_args.is_empty() {
        update.insert(
            "windowsNpmInstallArgs".into(),
            json!(spec.windows_npm_install_args),
        );
    }
    if let Some(npm) = spec.npm_package {
        update.insert("npm".into(), json!(npm));
    }
    if let Some(cask) = spec.homebrew_cask {
        update.insert("homebrewCask".into(), json!(cask));
    }
    if let Some(brew) = spec.brew_formula {
        update.insert("brew".into(), json!(brew));
    }
    if let Some(winget) = spec.winget {
        update.insert("winget".into(), json!(winget));
    }
    if let (Some((p_bin, p_args)), Some((w_bin, w_args))) =
        (spec.installer_posix, spec.installer_windows)
    {
        update.insert(
            "installer".into(),
            json!({
                "posix": { "binary": p_bin, "args": p_args },
                "windows": { "binary": w_bin, "args": w_args },
            }),
        );
    }
    if !spec.latest_version_urls.is_empty() {
        update.insert("latestVersionUrls".into(), json!(spec.latest_version_urls));
    }
    Value::Object(update)
}

#[allow(dead_code)]
fn quote_posix_sh(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

#[cfg(windows)]
fn is_wsl_provider_path(path: &str) -> bool {
    path.starts_with('/') && !path.starts_with("/mnt/") && !path.chars().any(char::is_control)
}

#[cfg(windows)]
fn probe_wsl_distro_batch(
    distro: &str,
    specs: &[&'static AgentDetectionSpec],
    disabled_agents: &BTreeSet<String>,
) -> Vec<Value> {
    if specs.is_empty() || super::wsl::validate_distro_name(distro).is_err() {
        return Vec::new();
    }
    let mut script = String::from(super::wsl::WSL_PROVIDER_PATH);
    let mut out = Vec::with_capacity(specs.len());
    let mut active_indices = Vec::new();

    for (idx, spec) in specs.iter().enumerate() {
        if disabled_agents.contains(spec.kind) {
            let mut obj = Map::new();
            obj.insert("kind".into(), json!(spec.kind));
            obj.insert("label".into(), json!(spec.label));
            obj.insert("installed".into(), json!(true));
            obj.insert("authState".into(), json!("unknown"));
            obj.insert("capabilities".into(), build_spec_capabilities(spec));
            obj.insert("envKind".into(), json!("wsl"));
            obj.insert("envDistro".into(), json!(distro));
            out.push((idx, Value::Object(obj)));
            continue;
        }
        active_indices.push((idx, *spec));
        script.push_str("p=\"\"; v=\"\"; a=\"unknown\";\n");
        for bin in spec.binaries {
            let q = quote_posix_sh(bin);
            script.push_str(&format!(
                "if [ -z \"$p\" ]; then p=$(command -v {q} 2>/dev/null || true); fi\n"
            ));
        }
        script.push_str("case \"$p\" in \"\"|/mnt/*) p=\"\" ;; /*) [ -f \"$p\" ] && [ -x \"$p\" ] || p=\"\" ;; *) p=\"\" ;; esac\n");
        script.push_str("if [ -n \"$p\" ]; then\n");
        let env_prefix: String = spec
            .base_spawn_env
            .iter()
            .map(|(k, v)| format!("{k}={} ", quote_posix_sh(v)))
            .collect();
        let ver_args: String = spec
            .version_args
            .iter()
            .map(|a| quote_posix_sh(a))
            .collect::<Vec<_>>()
            .join(" ");
        script.push_str(&format!(
            "  if command -v timeout >/dev/null 2>&1; then raw=$({env_prefix}timeout 3 \"$p\" {ver_args} 2>&1 </dev/null || true); else raw=$({env_prefix}\"$p\" {ver_args} 2>&1 </dev/null || true); fi\n"
        ));
        script.push_str("  v=$(printf '%s' \"$raw\" | tr '\\r\\n|' '   ' | cut -c1-120)\n");
        for var in spec.auth_env_vars {
            script.push_str(&format!(
                "  if [ -n \"${{{var}:-}}\" ]; then a=\"authenticated\"; fi\n"
            ));
        }
        for file in spec.auth_files {
            let qf = quote_posix_sh(file);
            script.push_str(&format!(
                "  if [ \"$a\" != \"authenticated\" ] && [ -f \"$HOME\"/{qf} ] && [ -s \"$HOME\"/{qf} ]; then a=\"authenticated\"; fi\n"
            ));
        }
        script.push_str(&format!(
            "  printf '__PORA_{idx}|1|%s|%s|%s\\n' \"$p\" \"$v\" \"$a\"\nelse\n  printf '__PORA_{idx}|0|||missing\\n'\nfi\n"
        ));
    }
    script.push_str("exit 0\n");

    let mut parsed_rows: HashMap<usize, (bool, Option<String>, Option<String>, String)> =
        HashMap::new();
    if !active_indices.is_empty() {
        use std::os::windows::process::CommandExt;
        let Ok(system) = super::binary_exec::wsl_system_directory() else {
            return Vec::new();
        };
        let mut cmd = Command::new(system.join("wsl.exe"));
        cmd.args(["-d", distro, "--exec", "/bin/sh", "-c", &script])
            .env_remove("WSLENV")
            .env_remove("PATH")
            .current_dir(&system);
        cmd.creation_flags(super::binary_exec::CREATE_NO_WINDOW);
        if let Ok(output) = run_command_with_timeout(cmd, Duration::from_secs(12)) {
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                let Some(rest) = line.strip_prefix("__PORA_") else {
                    continue;
                };
                let mut parts = rest.splitn(5, '|');
                let Some(idx) = parts.next().and_then(|s| s.parse::<usize>().ok()) else {
                    continue;
                };
                let installed = parts.next() == Some("1");
                let exec_path = parts
                    .next()
                    .map(str::trim)
                    .filter(|s| is_wsl_provider_path(s))
                    .map(str::to_owned);
                let installed = installed && exec_path.is_some();
                let version = parts.next().and_then(extract_semver_like);
                let auth_state = parts
                    .next()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("unknown")
                    .to_owned();
                parsed_rows.insert(idx, (installed, exec_path, version, auth_state));
            }
        }
    }

    for (idx, spec) in active_indices {
        let (installed, exec_path, version, auth_state) =
            parsed_rows
                .remove(&idx)
                .unwrap_or((false, None, None, "missing".to_owned()));
        let mut caps = build_spec_capabilities(spec);
        if let Some(wsl_modes) = spec.wsl_presentation_modes
            && let Some(cap_obj) = caps.as_object_mut()
        {
            cap_obj.insert(
                "presentationModes".into(),
                Value::Array(wsl_modes.iter().map(|m| json!(m)).collect()),
            );
        }
        let update_val = build_update_value(spec);
        let mut obj = Map::new();
        obj.insert("kind".into(), json!(spec.kind));
        obj.insert("label".into(), json!(spec.label));
        obj.insert("installed".into(), json!(installed));
        if let Some(bin) = exec_path {
            obj.insert("executablePath".into(), json!(bin));
        }
        if let Some(ver) = version {
            obj.insert("version".into(), json!(ver));
        }
        obj.insert("authState".into(), json!(auth_state));
        if spec.auth_logout_supported {
            obj.insert("authLogoutSupported".into(), json!(true));
        }
        if let Some(login) = spec.login_command {
            obj.insert("loginCommand".into(), json!(login));
        }
        if update_val.as_object().is_some_and(|m| !m.is_empty()) {
            obj.insert("update".into(), update_val);
        }
        obj.insert("capabilities".into(), caps);
        obj.insert("envKind".into(), json!("wsl"));
        obj.insert("envDistro".into(), json!(distro));
        out.push((idx, Value::Object(obj)));
    }

    out.sort_by_key(|(idx, _)| *idx);
    out.into_iter().map(|(_, v)| v).collect()
}

#[allow(clippy::too_many_arguments)]
fn run_native_discovery_sweep(
    base_dir: &Path,
    db: &EmbeddedDb,
    settings: Option<&crate::settings_authority::SettingsAuthority>,
    events: &EventBus,
    discovery_cancelled: &AtomicBool,
    discovery_epoch: &AtomicU64,
    accepted_statuses: &Mutex<(Vec<Value>, Vec<Value>)>,
    status_cache_complete: &AtomicBool,
    sweep_commit_lock: &Mutex<()>,
    probe_slots: &DiscoveryProbeSlots,
    include_native: bool,
    publish_wsl_bulk: bool,
    passive_startup: bool,
    scope_kinds: Option<BTreeSet<String>>,
    wsl_distros: Option<Vec<String>>,
    epoch: u64,
    incremental_event_type: &str,
    path_override: Option<&[PathBuf]>,
) -> (Vec<Value>, Vec<Value>) {
    let shared_settings = crate::settings_authority::read_compat_shared_object(settings, Some(db))
        .ok()
        .map(|(s, _)| s)
        .unwrap_or_else(|| json!({}));

    let disabled_agents: BTreeSet<String> = shared_settings
        .get("disabledAgents")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    let configured_instances = parse_configured_agent_instances(&shared_settings);
    let is_mock = DetectionUsageService::is_mock_agents_mode();

    let filtered_specs: Vec<&'static AgentDetectionSpec> = AGENT_DETECTION_SPECS
        .iter()
        .filter(|spec| {
            scope_kinds
                .as_ref()
                .is_none_or(|filter| filter.contains(spec.kind))
        })
        .collect();

    let mut windows_probed: Vec<Value> = Vec::new();
    if include_native {
        let mut targets: Vec<SweepTarget> = Vec::new();
        for &spec in &filtered_specs {
            targets.push(SweepTarget::Builtin(spec));
        }
        for instance in configured_instances {
            if let Some(filter) = &scope_kinds
                && !filter.contains(&instance.kind)
            {
                continue;
            }
            if instance.driver == "acp-generic" {
                if !is_mock {
                    targets.push(SweepTarget::AcpGeneric(instance));
                }
            } else if let Some(spec) = find_detection_spec(&instance.driver) {
                targets.push(SweepTarget::Profile(spec, instance));
            }
        }

        if !targets.is_empty() {
            let count = targets.len();
            let slots: Vec<Mutex<Option<Value>>> = (0..count).map(|_| Mutex::new(None)).collect();
            let next_index = AtomicUsize::new(0);
            let workers = count.clamp(1, SWEEP_MAX_CONCURRENCY);

            thread::scope(|scope| {
                for _ in 0..workers {
                    scope.spawn(|| {
                        loop {
                            if is_sweep_aborted(discovery_cancelled, discovery_epoch, epoch) {
                                break;
                            }
                            let idx = next_index.fetch_add(1, Ordering::Relaxed);
                            if idx >= count {
                                break;
                            }
                            let target = &targets[idx];
                            let status = if disabled_agents.contains(target.kind()) {
                                disabled_stub_status(target.kind(), target.label(), target.spec())
                            } else {
                                let Some(_permit) = probe_slots.acquire(
                                    discovery_cancelled,
                                    discovery_epoch,
                                    epoch,
                                ) else {
                                    break;
                                };
                                match target {
                                    SweepTarget::Builtin(spec) => probe_spec_instance_mode(
                                        spec,
                                        None,
                                        path_override,
                                        None,
                                        passive_startup,
                                    ),
                                    SweepTarget::Profile(spec, inst) => probe_spec_instance_mode(
                                        spec,
                                        Some(inst),
                                        path_override,
                                        Some(base_dir),
                                        passive_startup,
                                    ),
                                    SweepTarget::AcpGeneric(inst) => probe_acp_generic(inst),
                                }
                            };
                            if is_sweep_aborted(discovery_cancelled, discovery_epoch, epoch) {
                                break;
                            }
                            let publication_guard =
                                accepted_statuses.lock().unwrap_or_else(|p| p.into_inner());
                            if is_sweep_aborted(discovery_cancelled, discovery_epoch, epoch) {
                                break;
                            }
                            let mut status = status;
                            if passive_startup && target.spec().is_some_and(|s| s.kind == "gemini")
                            {
                                reuse_gemini_startup_inventory(&mut status, &publication_guard.0);
                            }
                            events.publish(json!({
                                "type": incremental_event_type,
                                "status": status,
                            }));
                            if let Ok(mut guard) = slots[idx].lock() {
                                *guard = Some(status);
                            }
                        }
                    });
                }
            });

            windows_probed.reserve(count);
            for slot in &slots {
                if let Ok(mut guard) = slot.lock()
                    && let Some(status) = guard.take()
                {
                    windows_probed.push(status);
                }
            }
        }
    }

    let mut wsl_probed: Vec<Value> = Vec::new();
    let mut probed_distros: BTreeSet<String> = BTreeSet::new();
    #[cfg(windows)]
    if !is_mock
        && path_override.is_none()
        && let Some(distros) = &wsl_distros
    {
        for distro in distros {
            if is_sweep_aborted(discovery_cancelled, discovery_epoch, epoch) {
                break;
            }
            if super::wsl::validate_distro_name(distro).is_err() {
                continue;
            }
            let Some(_permit) = probe_slots.acquire(discovery_cancelled, discovery_epoch, epoch)
            else {
                break;
            };
            probed_distros.insert(distro.clone());
            let batch = probe_wsl_distro_batch(distro, &filtered_specs, &disabled_agents);
            for status in batch {
                if is_sweep_aborted(discovery_cancelled, discovery_epoch, epoch) {
                    break;
                }
                events.publish(json!({
                    "type": incremental_event_type,
                    "status": status,
                }));
                wsl_probed.push(status);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (&wsl_distros, &mut wsl_probed, &mut probed_distros);

    let _commit_guard = sweep_commit_lock.lock().unwrap_or_else(|p| p.into_inner());
    let aborted = is_sweep_aborted(discovery_cancelled, discovery_epoch, epoch);

    let (windows_out, wsl_out) = {
        let mut guard = accepted_statuses.lock().unwrap_or_else(|p| p.into_inner());
        if !aborted {
            if include_native {
                if let Some(filter) = &scope_kinds {
                    guard
                        .0
                        .retain(|s| s["kind"].as_str().is_none_or(|k| !filter.contains(k)));
                    guard.0.extend(windows_probed);
                } else {
                    guard.0 = windows_probed;
                }
            }

            if !probed_distros.is_empty() {
                guard.1.retain(|s| {
                    let same_distro =
                        status_wsl_distro(s).is_some_and(|d| probed_distros.contains(d));
                    let same_kind = scope_kinds.as_ref().is_none_or(|filter| {
                        s["kind"].as_str().is_some_and(|k| filter.contains(k))
                    });
                    !(same_distro && same_kind)
                });
                guard.1.extend(wsl_probed);
            }

            if (include_native && scope_kinds.is_none()
                || status_cache_complete.load(Ordering::Acquire))
                && write_status_cache_atomic(base_dir, &guard.0, &guard.1)
            {
                status_cache_complete.store(true, Ordering::Release);
            }
        }
        (guard.0.clone(), guard.1.clone())
    };

    if !aborted {
        if include_native {
            events.publish(json!({
                "type": "windows-agent-statuses",
                "statuses": windows_out,
            }));
        }
        if publish_wsl_bulk {
            events.publish(json!({
                "type": "wsl-agent-statuses",
                "statuses": wsl_out,
            }));
        }
    }

    (windows_out, wsl_out)
}

pub fn find_detection_spec(kind: &str) -> Option<&'static AgentDetectionSpec> {
    AGENT_DETECTION_SPECS.iter().find(|s| s.kind == kind)
}

pub(super) fn is_first_class_acp_registry_id(id: &str) -> bool {
    AGENT_DETECTION_SPECS
        .iter()
        .any(|s| s.first_class_acp_registry_id == Some(id))
}

fn labeled_options_to_values(items: &[(&str, &str)]) -> Vec<Value> {
    items
        .iter()
        .map(|(id, label)| json!({ "id": id, "label": label }))
        .collect()
}

pub fn build_spec_capabilities(spec: &AgentDetectionSpec) -> Value {
    let mut cap = Map::new();
    cap.insert(
        "models".into(),
        Value::Array(labeled_options_to_values(spec.default_models)),
    );
    cap.insert(
        "efforts".into(),
        Value::Array(spec.default_efforts.iter().map(|e| json!(e)).collect()),
    );
    if let Some(default_effort) = spec.default_effort {
        cap.insert("defaultEffort".into(), json!(default_effort));
    }
    cap.insert("modelEfforts".into(), Value::Object(Map::new()));
    cap.insert("modes".into(), json!(["agent", "plan"]));
    cap.insert(
        "approvalPolicies".into(),
        Value::Array(labeled_options_to_values(spec.default_approval_policies)),
    );
    cap.insert(
        "sandboxModes".into(),
        Value::Array(labeled_options_to_values(spec.default_sandbox_modes)),
    );
    cap.insert("supportsResume".into(), json!(spec.supports_resume));
    cap.insert("supportsDirectInput".into(), json!(true));
    cap.insert("supportsOneShot".into(), json!(spec.supports_one_shot));
    cap.insert("liveInputMode".into(), json!("terminal"));
    cap.insert("presentationMode".into(), json!(spec.presentation_mode));
    cap.insert("presentationModes".into(), json!(spec.presentation_modes));
    cap.insert(
        "mcpScope".into(),
        json!({
            "terminal": spec.mcp_scope_terminal,
            "gui": spec.mcp_scope_gui,
        }),
    );
    cap.insert("settingDefs".into(), json!([]));
    Value::Object(cap)
}

pub fn probe_spec_native(spec: &AgentDetectionSpec, path_override: Option<&[PathBuf]>) -> Value {
    probe_spec_instance(spec, None, path_override, None)
}

fn reuse_gemini_startup_inventory(status: &mut Value, previous: &[Value]) {
    let Some(cached) = previous.iter().find(|row| row["kind"] == status["kind"]) else {
        return;
    };
    if cached["installed"] != true
        || status["installed"] != true
        || cached["version"].as_str().is_none()
        || status["executablePath"].as_str().is_none()
        || (cached["executablePath"].as_str().is_some()
            && cached["executablePath"] != status["executablePath"])
        || (cached["version"] != status["version"]
            && (status["version"].as_str().is_some()
                || cached["executablePath"] != status["executablePath"]))
    {
        return;
    }
    if status["version"].is_null() {
        status["version"] = cached["version"].clone();
    }
    let account = &status["providerMetadata"]["authenticatedAs"];
    let old_account = &cached["providerMetadata"]["authenticatedAs"];
    if account.is_string() && old_account.is_string() && account != old_account {
        return;
    }
    if account.is_string()
        && status["authState"] == "authenticated"
        && matches!(cached["authState"].as_str(), Some("missing" | "unknown"))
    {
        status["authState"] = json!("unknown");
    }
    let Some(caps) = status["capabilities"].as_object_mut() else {
        return;
    };
    let Some(old) = cached["capabilities"].as_object() else {
        return;
    };
    for key in [
        "models",
        "efforts",
        "defaultEffort",
        "modelEfforts",
        "modelDefaultEfforts",
        "thinkingModels",
        "fastModels",
        "subProviders",
        "modelSubProvider",
        "modes",
        "approvalPolicies",
        "slashCommands",
        "contextSizes",
        "modelContextSizes",
    ] {
        if let Some(value) = old.get(key) {
            caps.insert(key.to_owned(), value.clone());
        }
    }
}

fn probe_spec_instance(
    spec: &AgentDetectionSpec,
    instance: Option<&ConfiguredAgentInstance>,
    path_override: Option<&[PathBuf]>,
    base_dir: Option<&Path>,
) -> Value {
    probe_spec_instance_mode(spec, instance, path_override, base_dir, false)
}

fn probe_spec_instance_mode(
    spec: &AgentDetectionSpec,
    instance: Option<&ConfiguredAgentInstance>,
    path_override: Option<&[PathBuf]>,
    base_dir: Option<&Path>,
    passive_startup: bool,
) -> Value {
    let is_mock = path_override.is_none() && DetectionUsageService::is_mock_agents_mode();
    let mut local_model = None;
    let profile_env = if let Some(inst) =
        instance.filter(|inst| matches!(inst.driver.as_str(), "codex" | "claude"))
    {
        let env = base_dir
            .ok_or_else(|| "Profile data root unavailable".to_owned())
            .and_then(|root| {
                if inst.driver == "claude" {
                    let launch = super::claude_profile::claude_profile_launch(
                        root,
                        &inst.id,
                        &inst.claude_profile_config,
                        &inst.env,
                        false,
                    )?;
                    local_model = launch.model;
                    Ok(launch.env)
                } else {
                    if inst.codex_local {
                        local_model = inst.codex_local_model.clone();
                    }
                    codex_probe_env(inst, root)
                }
            });
        let Ok(env) = env else {
            let mut status = disabled_stub_status(&inst.kind, &inst.label, Some(spec));
            status["installed"] = json!(false);
            return status;
        };
        Some(env)
    } else {
        None
    };
    let custom_bin = instance.and_then(|inst| inst.binary.as_deref());
    let resolved_bin = if is_mock {
        None
    } else if let Some(bin_override) = custom_bin {
        resolve_binary_with_search(bin_override, path_override).or_else(|| {
            spec.binaries
                .iter()
                .find_map(|b| resolve_binary_with_search(b, path_override))
        })
    } else {
        spec.binaries
            .iter()
            .find_map(|b| resolve_binary_with_search(b, path_override))
    };
    let installed = resolved_bin.is_some();
    let mut probe_env = BTreeMap::new();
    for (k, v) in spec.base_spawn_env {
        probe_env.insert((*k).to_owned(), (*v).to_owned());
    }
    if let Some(env) = profile_env
        .as_ref()
        .or_else(|| instance.map(|inst| &inst.env))
    {
        for (k, v) in env {
            probe_env.insert(k.clone(), v.clone());
        }
    }
    let version_timeout = if path_override.is_none() {
        Duration::from_secs(3)
    } else {
        Duration::from_secs(2)
    };
    let version = resolved_bin.as_ref().and_then(|bin| {
        read_binary_version_bounded(bin, spec.version_args, &probe_env, version_timeout)
    });
    let auth_state = if is_mock || profile_env.is_some() {
        "unknown"
    } else {
        detect_auth_state_from_spec(spec)
    };

    let capabilities = build_spec_capabilities(spec);

    let update_val = build_update_value(spec);

    let mut obj = Map::new();
    obj.insert(
        "kind".into(),
        json!(instance.map_or(spec.kind, |inst| inst.kind.as_str())),
    );
    obj.insert(
        "label".into(),
        json!(instance.map_or(spec.label, |inst| inst.label.as_str())),
    );
    obj.insert("installed".into(), json!(installed));
    if let Some(bin) = &resolved_bin {
        obj.insert("executablePath".into(), json!(bin.to_string_lossy()));
    }
    if let Some(ver) = &version {
        obj.insert("version".into(), json!(ver));
    }
    obj.insert("authState".into(), json!(auth_state));
    if spec.auth_logout_supported {
        obj.insert("authLogoutSupported".into(), json!(true));
    }
    if let Some(login) = spec.login_command {
        obj.insert("loginCommand".into(), json!(login));
    }
    if update_val.as_object().is_some_and(|m| !m.is_empty()) {
        obj.insert("update".into(), update_val);
    }
    obj.insert("capabilities".into(), capabilities);
    obj.insert(
        "envKind".into(),
        json!(if cfg!(windows) { "windows" } else { "posix" }),
    );
    let mut status = Value::Object(obj);

    let overlay = if !is_mock && path_override.is_none() {
        if passive_startup && spec.kind == "gemini" {
            Some(super::detection::providers::acp_providers::probe_gemini(
                None,
                version.as_deref(),
                Some(&probe_env),
            ))
        } else if passive_startup && spec.kind == "grok" {
            Some(super::detection::providers::acp_providers::probe_grok(
                resolved_bin.as_deref(),
                true,
                version.as_deref(),
                Some(&probe_env),
            ))
        } else {
            probe_provider_runtime(
                spec.kind,
                resolved_bin.as_deref(),
                version.as_deref(),
                profile_env
                    .as_ref()
                    .or_else(|| instance.map(|inst| &inst.env)),
            )
        }
    } else {
        None
    };
    if let Some(overlay) = overlay {
        apply_status_overlay(&mut status, overlay);
        if let Some(inst) = instance
            && let Some(status_obj) = status.as_object_mut()
        {
            status_obj.insert("kind".into(), json!(inst.kind));
            status_obj.insert("label".into(), json!(inst.label));
        }
    }

    if instance.is_some_and(|inst| {
        (inst.driver == "codex" && inst.codex_local)
            || (inst.driver == "claude" && local_model.is_some())
    }) {
        status["authState"] = json!("authenticated");
        if let Some(obj) = status.as_object_mut() {
            for key in [
                "providerMetadata",
                "loginCommand",
                "loginCommandDisplay",
                "authMethods",
                "authLogoutSupported",
            ] {
                obj.remove(key);
            }
        }
        if let Some(model) = local_model.as_deref()
            && let Some(caps) = status["capabilities"].as_object_mut()
        {
            caps.insert("models".into(), json!([{ "id": model, "label": model }]));
            caps.insert("efforts".into(), json!([]));
            caps.insert("modelEfforts".into(), json!({}));
            for key in [
                "defaultEffort",
                "defaultHiddenModels",
                "modelDefaultEfforts",
                "subProviders",
                "modelSubProvider",
                "modelFamilies",
                "contextSizes",
                "modelContextSizes",
                "defaultContextSize",
                "fastModels",
                "fastDisabledReason",
                "thinkingModels",
                "workflowModels",
                "workflowLabel",
            ] {
                caps.remove(key);
            }
        }
    }
    status
}

fn codex_probe_env(
    instance: &ConfiguredAgentInstance,
    base_dir: &Path,
) -> Result<BTreeMap<String, String>, String> {
    let home = super::sessions::codex_profile_home(
        base_dir,
        &instance.id,
        instance.codex_local,
        instance.codex_home.as_deref(),
    )?;
    let home = super::sessions::native_profile_home(&home)?;
    let mut env = instance.env.clone();
    let keys = [
        "CODEX_HOME",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
    ];
    env.retain(|key, _| !keys.iter().any(|k| key.eq_ignore_ascii_case(k)));
    env.insert("CODEX_HOME".into(), home.to_string_lossy().into_owned());
    for key in ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
        env.insert(key.into(), String::new());
    }
    if instance.codex_local {
        env.retain(|key, _| !key.eq_ignore_ascii_case("CODEX_OAUTH_TOKEN"));
        env.insert("CODEX_OAUTH_TOKEN".into(), String::new());
    }
    Ok(env)
}

fn detect_auth_state_from_spec(spec: &AgentDetectionSpec) -> &'static str {
    for var in spec.auth_env_vars {
        if env::var(var).is_ok_and(|v| !v.trim().is_empty()) {
            return "authenticated";
        }
    }
    if let Some(home) = user_home_dir() {
        for rel in spec.auth_files {
            let path = home.join(rel);
            if path.is_file() && fs::metadata(&path).is_ok_and(|m| m.len() > 2) {
                return "authenticated";
            }
        }
    }
    "unknown"
}

fn read_binary_version(
    bin: &Path,
    version_args: &[&str],
    base_spawn_env: &[(&str, &str)],
) -> Option<String> {
    let args: Vec<String> = version_args.iter().map(|s| (*s).to_owned()).collect();
    let mut cmd = command_for_binary(bin, &args);
    for (k, v) in base_spawn_env {
        cmd.env(k, v);
    }
    let out = run_command_with_timeout(cmd, Duration::from_secs(6)).ok()?;
    let text = format!(
        "{} {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    extract_semver_like(&text)
}

fn is_numeric_part(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())
}

fn parse_semver_token(raw: &str) -> Option<(String, bool)> {
    let cleaned = raw
        .trim_matches(|c: char| !c.is_ascii_alphanumeric())
        .trim_start_matches(['v', 'V'])
        .trim_matches(|c: char| !c.is_ascii_alphanumeric());
    if cleaned.is_empty() {
        return None;
    }
    let core = cleaned.split('-').next().unwrap_or(cleaned);
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() >= 3 && parts.iter().take(3).all(|p| is_numeric_part(p)) {
        return Some((cleaned.to_owned(), true));
    }
    if parts.len() == 2 && is_numeric_part(parts[0]) && is_numeric_part(parts[1]) {
        return Some((cleaned.to_owned(), false));
    }
    None
}

fn extract_semver_like(text: &str) -> Option<String> {
    let mut fallback_two_part: Option<String> = None;
    for token in
        text.split(|c: char| c.is_whitespace() || matches!(c, '/' | ',' | '=' | ':' | '(' | ')'))
    {
        if let Some((ver, is_three_part)) = parse_semver_token(token) {
            if is_three_part {
                return Some(ver);
            }
            if fallback_two_part.is_none() {
                fallback_two_part = Some(ver);
            }
        }
    }
    fallback_two_part
}

fn read_account_from_spec(spec: &AgentDetectionSpec) -> Option<Value> {
    let home = user_home_dir()?;
    for rel in spec.auth_files {
        let p = home.join(rel);
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let email = val["email"]
            .as_str()
            .or_else(|| val["account"]["email"].as_str())
            .or_else(|| val["oauthAccount"]["emailAddress"].as_str())
            .or_else(|| val["user"]["email"].as_str());
        let plan = val["plan"]
            .as_str()
            .or_else(|| val["subscriptionType"].as_str());
        if email.is_some() || plan.is_some() {
            let mut obj = Map::new();
            if let Some(e) = email {
                obj.insert("authenticatedAs".into(), json!(e));
            }
            if let Some(pl) = plan {
                obj.insert("plan".into(), json!(pl));
            }
            return Some(Value::Object(obj));
        }
    }
    None
}

fn read_config_defaults_from_spec(spec: &AgentDetectionSpec) -> Map<String, Value> {
    let mut defaults = Map::new();
    let Some(home) = user_home_dir() else {
        return defaults;
    };
    for rel in spec.config_files {
        let p = home.join(rel);
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&text) {
            if let Some(model) = obj.get("model").and_then(|v| v.as_str()) {
                defaults.insert("model".into(), json!(model));
            }
            if let Some(effort) = obj.get("effort").and_then(|v| v.as_str()) {
                defaults.insert("effort".into(), json!(effort));
            }
        }
    }
    defaults
}

// Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ LSP Framing & Resolution Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

pub fn encode_lsp_frame(message: &Value) -> Result<Vec<u8>, String> {
    let body = serde_json::to_vec(message).map_err(|e| e.to_string())?;
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    let mut frame = Vec::with_capacity(header.len() + body.len());
    frame.extend_from_slice(header.as_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

pub fn read_lsp_frame<R: BufRead>(reader: &mut R) -> Result<Option<Value>, String> {
    let mut content_length: Option<usize> = None;
    let mut line = String::new();
    loop {
        line.clear();
        let bytes = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if bytes == 0 {
            return Ok(None);
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
            && let Ok(len) = value.trim().parse::<usize>()
        {
            content_length = Some(len);
        }
    }
    let len =
        content_length.ok_or_else(|| "Missing Content-Length header in LSP frame".to_owned())?;
    if len > MAX_LSP_FRAME_BYTES {
        return Err("LSP frame exceeds maximum size".to_owned());
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    let val: Value =
        serde_json::from_slice(&body).map_err(|e| format!("Invalid LSP JSON body: {e}"))?;
    Ok(Some(val))
}

fn resolve_lsp_command(
    spec: &LspServerSpec,
    project_cwd: Option<&Path>,
) -> Option<(PathBuf, &'static [&'static str])> {
    for (cmd, args) in spec.commands {
        if cmd.starts_with("node_modules/")
            && let Some(cwd) = project_cwd
        {
            let local = cwd.join(cmd);
            #[cfg(windows)]
            for ext in ["cmd", "exe", "bat", ""] {
                let candidate = if ext.is_empty() {
                    local.clone()
                } else {
                    local.with_extension(ext)
                };
                if candidate.is_file() {
                    return Some((candidate, *args));
                }
            }
            #[cfg(not(windows))]
            if local.is_file() {
                return Some((local, *args));
            }
        }
        if let Some(bin) = resolve_binary(cmd) {
            return Some((bin, *args));
        }
    }
    None
}

// Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ Session Import Helpers Р В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћР В Р’В Р вЂ™Р’В Р В Р’В Р Р†Р вЂљР’В Р В Р’В Р В РІР‚В Р В Р’В Р Р†Р вЂљРЎв„ўР В Р Р‹Р РЋРЎв„ўР В Р’В Р вЂ™Р’В Р В Р вЂ Р В РІР‚С™Р РЋРІвЂћСћ

fn collect_session_files(
    dir: &Path,
    ext: &str,
    depth: usize,
    out: &mut Vec<PathBuf>,
    truncated: &mut bool,
) {
    if depth > 4 || out.len() >= 250 {
        if out.len() >= 250 {
            *truncated = true;
        }
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_session_files(&path, ext, depth + 1, out, truncated);
        } else if ft.is_file() && path.extension().and_then(|e| e.to_str()) == Some(ext) {
            out.push(path);
        }
    }
}

fn parse_importable_session_summary(agent_kind: &str, path: &Path) -> Option<Value> {
    let file = File::open(path).ok()?;
    // The first lines can hold megabytes of pasted content.
    let fields = JsonFields::new(["sessionId", "id", "cwd", "message.content", "text"]);
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut line = String::new();
    let mut preview = String::new();
    let mut cwd: Option<String> = None;
    let mut session_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session")
        .to_owned();
    let mut lines_read = 0usize;
    while lines_read < 30 {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 {
            break;
        }
        lines_read += 1;
        if let Ok(val) = fields.parse_str(line.trim()) {
            if let Some(id) = val["sessionId"].as_str().or_else(|| val["id"].as_str())
                && !id.is_empty()
            {
                session_id = id.to_owned();
            }
            if cwd.is_none()
                && let Some(c) = val["cwd"].as_str()
            {
                cwd = Some(c.to_owned());
            }
            if preview.is_empty()
                && let Some(txt) = val["message"]["content"]
                    .as_str()
                    .or_else(|| val["text"].as_str())
                    .filter(|s| !s.trim().is_empty())
            {
                preview = txt.lines().next().unwrap_or("").chars().take(160).collect();
            }
        }
    }
    let mtime_ms = fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis());
    let cwd_exists = cwd.as_deref().is_some_and(|c| Path::new(c).exists());
    let mut obj = Map::new();
    obj.insert("id".into(), json!(format!("{agent_kind}:{session_id}")));
    obj.insert("agentKind".into(), json!(agent_kind));
    obj.insert("providerSessionId".into(), json!(session_id));
    obj.insert("path".into(), json!(path.to_string_lossy()));
    if let Some(c) = cwd {
        obj.insert("cwd".into(), json!(c));
    }
    obj.insert("updatedAt".into(), json!(iso_from_ms(mtime_ms)));
    obj.insert("preview".into(), json!(preview));
    obj.insert("cwdExists".into(), json!(cwd_exists));
    Some(Value::Object(obj))
}

fn read_transcript_messages(path: &Path) -> Vec<(String, String)> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let fields = JsonFields::new([
        "type",
        "role",
        "message.role",
        "message.content",
        "content",
        "text",
    ]);
    let mut messages = Vec::new();
    for line in text.lines() {
        let Ok(val) = fields.parse_str(line.trim()) else {
            continue;
        };
        let role = val["type"]
            .as_str()
            .or_else(|| val["role"].as_str())
            .or_else(|| val["message"]["role"].as_str())
            .unwrap_or("");
        let norm_role = if role == "user" || role == "human" {
            "user"
        } else if role == "assistant" || role == "model" {
            "assistant"
        } else {
            continue;
        };
        if let Some(content) = val["message"]["content"]
            .as_str()
            .or_else(|| val["content"].as_str())
            .or_else(|| val["text"].as_str())
            .filter(|s| !s.is_empty())
        {
            messages.push((norm_role.to_owned(), content.to_owned()));
        }
    }
    messages
}

pub(super) fn is_valid_wav_16khz(audio: &[u8]) -> bool {
    if audio.len() < 44 {
        return false;
    }
    if &audio[0..4] != b"RIFF" || &audio[8..12] != b"WAVE" || &audio[12..16] != b"fmt " {
        return false;
    }
    let fmt_size = u32::from_le_bytes([audio[16], audio[17], audio[18], audio[19]]);
    let audio_fmt = u16::from_le_bytes([audio[20], audio[21]]);
    let channels = u16::from_le_bytes([audio[22], audio[23]]);
    let sample_rate = u32::from_le_bytes([audio[24], audio[25], audio[26], audio[27]]);
    let bits_per_sample = u16::from_le_bytes([audio[34], audio[35]]);
    let data_size = u32::from_le_bytes([audio[40], audio[41], audio[42], audio[43]]);
    fmt_size == 16
        && audio_fmt == 1
        && channels == 1
        && sample_rate == 16_000
        && bits_per_sample == 16
        && &audio[36..40] == b"data"
        && data_size > 0
        && data_size as usize == audio.len() - 44
}

fn sha256_hex_str(text: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

pub(super) fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

pub(super) fn iso_now() -> String {
    iso_from_ms(now_ms())
}

fn iso_from_ms(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn session_import_reads_fields_from_large_and_malformed_lines() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("fallback.jsonl");
        let rows = [
            json!({"type":"summary","sessionId":"first","snapshot":{"data":"x".repeat(200_000)}}).to_string(),
            "not json".into(),
            // A truncated emoji in a field the import does not read.
            r#"{"type":"user","cwd":"/project","extra":"\ud83d","message":{"role":"user","content":"Hello\nthere"}}"#.into(),
            json!({"type":"assistant","sessionId":"last","cwd":"/other","message":{"role":"assistant","content":[{"type":"text","text":"parts"}]}}).to_string(),
            json!({"type":"assistant","message":{"content":"Reply"}}).to_string(),
        ];
        fs::write(&path, rows.join("\n")).expect("write transcript");

        let summary = parse_importable_session_summary("agent", &path).expect("summary");
        assert_eq!(summary["providerSessionId"], "last");
        assert_eq!(summary["cwd"], "/project");
        assert_eq!(summary["preview"], "Hello");
        assert_eq!(
            read_transcript_messages(&path),
            [
                ("user".to_owned(), "Hello\nthere".to_owned()),
                ("assistant".to_owned(), "Reply".to_owned()),
            ]
        );
    }

    #[test]
    fn gemini_startup_reuses_only_compatible_dynamic_inventory() {
        let cached = json!({
            "kind": "gemini", "installed": true, "version": "1.2.3",
            "executablePath": "fixture",
            "capabilities": { "models": [{ "id": "dynamic", "label": "Dynamic" }],
                "supportsResume": true }
        });
        let current = json!({
            "kind": "gemini", "installed": true, "version": "1.2.3",
            "executablePath": "fixture",
            "capabilities": { "models": [], "supportsResume": false }
        });
        let mut status = current.clone();
        reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
        assert_eq!(status["capabilities"]["models"][0]["id"], "dynamic");
        assert_eq!(status["capabilities"]["supportsResume"], false);
        for (field, value) in [
            ("version", json!("2.0.0")),
            ("executablePath", json!("other")),
            ("installed", json!(false)),
        ] {
            let mut status = current.clone();
            status[field] = value;
            let original = status.clone();
            reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
            assert_eq!(status, original);
        }
        let mut status = current.clone();
        status.as_object_mut().expect("status").remove("version");
        reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
        assert_eq!(status["version"], "1.2.3");
        assert_eq!(status["capabilities"]["models"][0]["id"], "dynamic");
        let mut status = current;
        let mut cached = cached;
        cached["providerMetadata"] = json!({"authenticatedAs":"old@example.test"});
        cached["authState"] = json!("missing");
        status["authState"] = json!("authenticated");
        status["providerMetadata"] = json!({"authenticatedAs":"new@example.test"});
        reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
        assert_eq!(status["capabilities"]["models"], json!([]));
        assert_eq!(status["authState"], "authenticated");
        status["providerMetadata"] = cached["providerMetadata"].clone();
        reuse_gemini_startup_inventory(&mut status, &[cached]);
        assert_eq!(status["authState"], "unknown");
    }

    #[cfg(unix)]
    #[test]
    fn grok_startup_does_not_authenticate_but_refresh_can() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("grok-fixture");
        let invoked = dir.path().join("grok-fixture.invoked");
        std::fs::write(
            &bin,
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else echo invoked > \"$0.invoked\"; fi\n",
        )
        .expect("fixture");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700))
            .expect("permissions");
        let spec = find_detection_spec("grok").expect("grok spec");
        let instance = ConfiguredAgentInstance {
            kind: "grok:fixture".to_owned(),
            driver: "grok".to_owned(),
            binary: Some(bin.to_string_lossy().into_owned()),
            env: BTreeMap::from([
                (
                    "GROK_HOME".to_owned(),
                    dir.path().to_string_lossy().into_owned(),
                ),
                ("GROK_API_KEY".to_owned(), "fixture".to_owned()),
            ]),
            ..ConfiguredAgentInstance::default()
        };
        let status = probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), true);
        assert_eq!(status["authState"], "authenticated");
        assert!(!invoked.exists());
        probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), false);
        assert!(invoked.exists());
    }

    #[cfg(unix)]
    #[test]
    fn gemini_startup_does_not_launch_acp_but_refresh_can() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("gemini-fixture");
        let invoked = dir.path().join("gemini-fixture.invoked");
        std::fs::write(
            &bin,
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else echo invoked > \"$0.invoked\"; fi\n",
        )
        .expect("fixture");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700))
            .expect("permissions");
        let spec = find_detection_spec("gemini").expect("gemini spec");
        let instance = ConfiguredAgentInstance {
            kind: "gemini:fixture".to_owned(),
            driver: "gemini".to_owned(),
            binary: Some(bin.to_string_lossy().into_owned()),
            env: BTreeMap::from([
                (
                    "GEMINI_CLI_HOME".to_owned(),
                    dir.path().to_string_lossy().into_owned(),
                ),
                (
                    "CLOUDSDK_CONFIG".to_owned(),
                    dir.path().to_string_lossy().into_owned(),
                ),
            ]),
            ..ConfiguredAgentInstance::default()
        };
        probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), true);
        assert!(!invoked.exists());
        probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), false);
        assert!(invoked.exists());
    }

    #[test]
    fn claude_profile_probe_isolates_home_and_rejects_invalid_profiles() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("claude-work");
        let settings = json!({
            "agentInstances": {
                "work": {
                    "driver": "claude",
                    "config": { "configDir": home, "env": { "claude_config_dir": "wrong" } }
                },
                "local": {
                    "driver": "claude",
                    "config": { "local": { "endpoint": "http://127.0.0.1:11434", "model": "fixture" } }
                },
                "invalid": { "driver": "claude", "config": {} }
            }
        });
        let instances = parse_configured_agent_instances(&settings);
        let work = instances
            .iter()
            .find(|i| i.kind == "claude:work")
            .expect("work");
        let launch = super::super::claude_profile::claude_profile_launch(
            dir.path(),
            &work.id,
            &work.claude_profile_config,
            &work.env,
            false,
        )
        .expect("profile");
        assert_eq!(launch.env["CLAUDE_CONFIG_DIR"], home.to_string_lossy());
        assert!(!launch.env.contains_key("claude_config_dir"));
        let spec = find_detection_spec("claude").expect("claude");
        let no_search_dirs = [];
        let status = probe_spec_instance(spec, Some(work), Some(&no_search_dirs), Some(dir.path()));
        assert_eq!(status["authState"], "unknown");
        assert!(!home.exists());
        let local = instances
            .iter()
            .find(|i| i.kind == "claude:local")
            .expect("local");
        let status =
            probe_spec_instance(spec, Some(local), Some(&no_search_dirs), Some(dir.path()));
        assert_eq!(status["authState"], "authenticated");
        assert_eq!(
            status["capabilities"]["models"],
            json!([{ "id": "fixture", "label": "fixture" }])
        );
        assert!(status.get("providerMetadata").is_none());
        assert!(status.get("loginCommand").is_none());
        let invalid = instances
            .iter()
            .find(|i| i.kind == "claude:invalid")
            .expect("invalid");
        let status =
            probe_spec_instance(spec, Some(invalid), Some(&no_search_dirs), Some(dir.path()));
        assert_eq!(status["installed"], false);
        assert_eq!(status["authState"], "unknown");
        assert!(status.get("executablePath").is_none());
    }

    #[test]
    fn selected_probe_does_not_resolve_deleted_or_disabled_profiles() {
        let (_dir, svc) = test_service();
        svc.db
            .update_shared_settings(
                &json!({
                    "agentInstances": {
                        "disabled": { "driver": "codex", "enabled": false },
                        "work": { "driver": "codex", "config": { "homeDir": "/fixture" } }
                    },
                    "disabledAgents": ["codex:work", "codex"]
                }),
                None,
                &svc.events,
            )
            .expect("settings");
        for kind in ["codex:disabled", "codex:deleted"] {
            let result = svc
                .probe_selected_agent(&json!({ "version": 1, "agentKind": kind }))
                .expect("probe");
            assert!(result["status"].is_null());
        }
        for kind in ["codex:work", "codex"] {
            let result = svc
                .probe_selected_agent(&json!({ "version": 1, "agentKind": kind }))
                .expect("probe");
            assert_eq!(result["status"]["authState"], "unknown");
            assert!(result["status"].get("executablePath").is_none());
        }
    }

    #[test]
    fn codex_profile_probe_uses_its_own_home_and_no_host_credentials() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("work");
        let settings = json!({
            "agentInstances": {
                "work": {
                    "driver": "codex",
                    "config": {
                        "homeDir": home,
                        "env": { "codex_home": "wrong", "openai_api_key": "wrong", "OTHER": "kept" }
                    }
                },
                "local": {
                    "driver": "codex",
                    "config": { "local": { "model": "local-model" } }
                },
                "disabled": { "driver": "codex", "enabled": false }
            }
        });
        let instances = parse_configured_agent_instances(&settings);
        assert_eq!(instances.len(), 2);
        let work = instances
            .iter()
            .find(|i| i.kind == "codex:work")
            .expect("work");
        let env = codex_probe_env(work, dir.path()).expect("profile env");
        assert_eq!(env["CODEX_HOME"], home.to_string_lossy());
        assert_eq!(env["OPENAI_API_KEY"], "");
        assert_eq!(env["CODEX_API_KEY"], "");
        assert_eq!(env["CODEX_ACCESS_TOKEN"], "");
        assert_eq!(env["OTHER"], "kept");
        assert!(!env.contains_key("codex_home"));
        assert!(!env.contains_key("openai_api_key"));
        assert!(!home.exists());
        let local = instances
            .iter()
            .find(|i| i.kind == "codex:local")
            .expect("local");
        let local_env = codex_probe_env(local, dir.path()).expect("local env");
        assert_ne!(local_env["CODEX_HOME"], env["CODEX_HOME"]);
        assert_eq!(local_env["CODEX_OAUTH_TOKEN"], "");
        assert_eq!(local.codex_local_model.as_deref(), Some("local-model"));
        assert!(!instances.iter().any(|i| i.kind == "codex:disabled"));
    }

    #[test]
    fn disabled_status_uses_static_model_catalogs() {
        for (kind, count) in [
            ("claude", 8),
            ("codex", 0),
            ("gemini", 0),
            ("copilot", 0),
            ("qwen", 1),
            ("qoder", 1),
            ("grok", 0),
            ("kimi", 0),
            ("muse", 7),
            ("antigravity", 0),
            ("commandcode", 0),
            ("opencode", 0),
            ("pi", 0),
            ("factory", 0),
            ("devin", 0),
            ("deepseek", 1),
            ("fx", 0),
        ] {
            let spec = find_detection_spec(kind).expect("known provider");
            let status = disabled_stub_status(kind, spec.label, Some(spec));
            assert_eq!(
                status["capabilities"]["models"]
                    .as_array()
                    .expect("models")
                    .len(),
                count,
                "{kind}"
            );
            if kind == "claude" {
                assert_eq!(
                    status["capabilities"]["defaultHiddenModels"],
                    json!([
                        "claude-fable-5",
                        "claude-opus-4-8",
                        "claude-opus-4-7",
                        "claude-opus-4-6"
                    ])
                );
            }
        }
    }
    use crate::native_supervisor::usage::USAGE_CACHE_VERSION;
    use base64::Engine as _;
    use std::io::Cursor;

    fn test_service() -> (tempfile::TempDir, DetectionUsageService) {
        let dir = tempfile::tempdir().expect("tempdir");
        let svc = test_service_in(dir.path());
        (dir, svc)
    }

    fn test_service_in(path: &Path) -> DetectionUsageService {
        let db = Arc::new(EmbeddedDb::open(&path.join("state.sqlite")).expect("open db"));
        let events = Arc::new(EventBus::new());
        DetectionUsageService::new(path.to_path_buf(), db, events)
            .with_search_path_override(Vec::new())
    }

    #[test]
    fn latest_version_cache_expires_and_evicts_oldest_entries() {
        let now = Instant::now();
        let mut cache = HashMap::new();
        for i in 0..=LATEST_VERSION_MAX_ENTRIES {
            insert_latest_version_cache_entry(
                &mut cache,
                format!("package-{i}"),
                now + Duration::from_millis(i as u64),
                json!({}),
            );
        }
        assert_eq!(cache.len(), LATEST_VERSION_MAX_ENTRIES);
        assert!(!cache.contains_key("package-0"));
        insert_latest_version_cache_entry(
            &mut cache,
            "fresh".to_owned(),
            now + LATEST_VERSION_TTL + Duration::from_secs(1),
            json!({}),
        );
        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key("fresh"));
    }

    #[cfg(unix)]
    #[test]
    fn probes_declarative_agent_detection_spec() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let bin_dir = dir.path().join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let fake_bin = bin_dir.join("claude");
        fs::write(&fake_bin, "#!/bin/sh\necho \"claude 2.1.42\"\n").unwrap();
        let mut perms = fs::metadata(&fake_bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_bin, perms).unwrap();

        let spec = find_detection_spec("claude").expect("claude spec exists");
        let status = probe_spec_native(spec, Some(&[bin_dir]));
        assert_eq!(status["kind"], "claude");
        assert_eq!(status["installed"], true);
        assert_eq!(status["version"], "2.1.42");

        let missing_dir = dir.path().join("empty-bin");
        fs::create_dir_all(&missing_dir).unwrap();
        let missing = probe_spec_native(spec, Some(&[missing_dir]));
        assert_eq!(missing["installed"], false);
        assert!(missing.get("version").is_none());
    }

    #[test]
    fn usage_scanner_reads_cached_snapshots() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cache_path = dir.path().join("cache/usage-cache.json");
        fs::create_dir_all(cache_path.parent().unwrap()).unwrap();
        fs::write(
            &cache_path,
            serde_json::to_string(&json!({
                "version": USAGE_CACHE_VERSION,
                "snapshots": [
                    {
                        "providerId": "claude",
                        "status": "ok",
                        "windows": [],
                        "fetchedAt": 1_700_000_000_000u64,
                    },
                    {
                        "providerId": "codex",
                        "status": "ok",
                        "windows": [],
                        "fetchedAt": 1_700_000_000_000u64,
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let svc = test_service_in(dir.path());
        svc.db
            .update_shared_settings(&json!({"usage": {"autoRefresh": false}}), None, &svc.events)
            .expect("disable background refresh");

        let all = svc
            .dispatch("getProviderUsage", &json!({}))
            .expect("getProviderUsage");
        assert_eq!(all["fromCache"], true);
        assert_eq!(all["snapshots"].as_array().unwrap().len(), 2);

        let filtered = svc
            .dispatch("getProviderUsage", &json!({ "providerIds": ["claude"] }))
            .expect("filtered usage");
        assert_eq!(filtered["snapshots"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["snapshots"][0]["providerId"], "claude");
        svc.clean_shutdown();
    }

    #[test]
    fn lsp_content_length_json_rpc_framing_roundtrip() {
        let msg1 = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} });
        let msg2 = json!({ "jsonrpc": "2.0", "method": "textDocument/didOpen", "params": { "uri": "file:///a.rs" } });

        let mut wire = encode_lsp_frame(&msg1).expect("encode 1");
        wire.extend_from_slice(&encode_lsp_frame(&msg2).expect("encode 2"));

        let mut reader = BufReader::new(Cursor::new(wire));
        let decoded1 = read_lsp_frame(&mut reader)
            .expect("read 1")
            .expect("some 1");
        let decoded2 = read_lsp_frame(&mut reader)
            .expect("read 2")
            .expect("some 2");
        let eof = read_lsp_frame(&mut reader).expect("read eof");

        assert_eq!(decoded1, msg1);
        assert_eq!(decoded2, msg2);
        assert!(eof.is_none());
    }

    #[test]
    fn acp_registry_reads_cached_manifest_when_offline() {
        let (dir, mut svc) = test_service();
        svc.acp_registry_url = "http://127.0.0.1:1/offline-registry.json".to_owned();
        svc.acp_skip_warm_probe = true;
        let cache = dir.path().join("cache/acp-registry.json");
        fs::create_dir_all(cache.parent().unwrap()).unwrap();
        fs::write(
            &cache,
            serde_json::to_string(&json!({
                "version": "1.0.0",
                "agents": [{
                    "id": "demo-acp",
                    "name": "Demo ACP",
                    "version": "0.5.0",
                    "description": "Demo agent",
                    "distribution": {
                        "npx": { "package": "@demo/acp" }
                    }
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let listed = svc
            .dispatch("listAcpRegistry", &json!({}))
            .expect("listAcpRegistry");
        assert_eq!(listed["agents"][0]["id"], "demo-acp");

        let installed = svc
            .dispatch("installAcpRegistryAgent", &json!({ "agentId": "demo-acp" }))
            .expect("installAcpRegistryAgent");
        let arr = installed["installed"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["id"], "demo-acp");
        assert_eq!(arr[0]["adapterKind"], "acp-generic:demo-acp");

        let removed = svc
            .dispatch("removeAcpRegistryAgent", &json!({ "agentId": "demo-acp" }))
            .expect("removeAcpRegistryAgent");
        assert_eq!(removed["installed"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn hook_plugin_status_marks_unsupported_when_mock_agents_enabled() {
        let (_dir, svc) = test_service();
        let spec = find_detection_spec("codex").expect("codex spec");
        let env_val = json!({ "kind": "native" });

        let real_status = svc.hook_plugin_status_for_spec_with_mock_flag(spec, &env_val, false);
        assert_eq!(real_status["supported"], json!(true));

        let mock_status = svc.hook_plugin_status_for_spec_with_mock_flag(spec, &env_val, true);
        assert_eq!(mock_status["supported"], json!(false));
        assert_eq!(mock_status["installed"], json!(false));
        assert_eq!(mock_status["canUninstall"], json!(false));
    }

    #[test]
    fn probe_spec_native_emits_structured_mcp_scope_object() {
        for spec in AGENT_DETECTION_SPECS {
            let dir = tempfile::tempdir().expect("tempdir");
            let status = probe_spec_native(spec, Some(&[dir.path().to_path_buf()]));
            let mcp_scope = &status["capabilities"]["mcpScope"];
            assert!(
                mcp_scope.is_object(),
                "mcpScope must be an object for {}",
                spec.kind
            );
            let term = mcp_scope["terminal"]
                .as_str()
                .expect("mcpScope.terminal string");
            let gui = mcp_scope["gui"].as_str().expect("mcpScope.gui string");
            assert!(
                matches!(term, "none" | "launch" | "always"),
                "invalid mcpScope.terminal={term} for {}",
                spec.kind
            );
            assert!(
                matches!(gui, "none" | "launch" | "always"),
                "invalid mcpScope.gui={gui} for {}",
                spec.kind
            );
            assert!(
                status["capabilities"].get("supportsAcp").is_none(),
                "must not emit unknown supportsAcp key"
            );
            let modes = status["capabilities"]["presentationModes"]
                .as_array()
                .expect("presentationModes array");
            assert!(modes.iter().any(|v| v == "gui"));
        }
    }

    #[test]
    fn superseded_discovery_waits_for_a_shared_probe_slot_without_launching() {
        let slots = Arc::new(DiscoveryProbeSlots::default());
        let cancelled = Arc::new(AtomicBool::new(false));
        let epoch = Arc::new(AtomicU64::new(1));
        let permits: Vec<_> = (0..SWEEP_MAX_CONCURRENCY)
            .map(|_| slots.acquire(&cancelled, &epoch, 1).expect("slot"))
            .collect();
        let (started_tx, started_rx) = mpsc::channel();
        let (result_tx, result_rx) = mpsc::channel();
        let worker_slots = Arc::clone(&slots);
        let worker_cancelled = Arc::clone(&cancelled);
        let worker_epoch = Arc::clone(&epoch);
        let worker = thread::spawn(move || {
            started_tx.send(()).expect("started");
            let admitted = worker_slots
                .acquire(&worker_cancelled, &worker_epoch, 1)
                .is_some();
            result_tx.send(admitted).expect("result");
        });
        started_rx.recv().expect("worker started");
        assert!(result_rx.recv_timeout(Duration::from_millis(50)).is_err());
        epoch.store(2, Ordering::Release);
        slots.wake_waiters();
        assert!(
            !result_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("worker returned")
        );
        worker.join().expect("worker joined");
        drop(permits);
        assert!(slots.acquire(&cancelled, &epoch, 2).is_some());
    }

    #[test]
    fn get_agent_statuses_triggers_background_discovery_and_publishes_events() {
        let (_dir, svc) = test_service();
        let (_sub_id, rx) = svc.events.subscribe_v3(true);
        let initial = svc
            .dispatch("getAgentStatuses", &json!({ "wslDistros": [] }))
            .expect("getAgentStatuses");
        assert!(initial["windows"].is_array());
        assert!(initial["wsl"].is_array());

        let mut saw_windows = false;
        let mut saw_wsl = false;
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while !(saw_windows && saw_wsl) {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for background discovery events"
            );
            if let Ok(msg) = rx.recv_timeout(remaining) {
                let val = match msg {
                    crate::events::BusMessage::Shared(_, v)
                    | crate::events::BusMessage::Desktop(_, v) => v,
                    crate::events::BusMessage::TerminalOutput(_) => continue,
                };
                match val["type"].as_str() {
                    Some("windows-agent-statuses") => {
                        let statuses = val["statuses"].as_array().expect("windows statuses array");
                        assert_eq!(statuses.len(), AGENT_DETECTION_SPECS.len());
                        saw_windows = true;
                    }
                    Some("wsl-agent-statuses") => {
                        assert!(val["statuses"].is_array());
                        saw_wsl = true;
                    }
                    _ => {}
                }
            }
        }
    }

    #[test]
    fn every_spec_emits_non_empty_models_with_id_and_label() {
        let dir = tempfile::tempdir().expect("tempdir");
        for spec in AGENT_DETECTION_SPECS {
            let status = probe_spec_native(spec, Some(&[dir.path().to_path_buf()]));
            let models = status["capabilities"]["models"]
                .as_array()
                .expect("models array");
            if spec.default_models.is_empty() {
                assert!(
                    models.is_empty(),
                    "expected dynamic-only uninstalled spec {} to omit placeholder models",
                    spec.kind
                );
            } else {
                assert!(
                    !models.is_empty(),
                    "expected non-empty models for {}",
                    spec.kind
                );
            }
            for model in models {
                assert!(
                    model["id"].as_str().is_some_and(|s| !s.is_empty()),
                    "model id missing for {}",
                    spec.kind
                );
                assert!(
                    model["label"].as_str().is_some_and(|s| !s.is_empty()),
                    "model label missing for {}",
                    spec.kind
                );
            }
            if spec.auth_logout_supported {
                assert_eq!(status["authLogoutSupported"], json!(true));
                assert!(status["capabilities"].get("authLogoutSupported").is_none());
            }
        }
    }

    #[test]
    fn parse_codex_model_list_response_filters_humanizes_and_sorts_efforts() {
        let parsed = super::super::detection::providers::codex::parse_codex_model_list_response(&[
            json!({
                "id": "gpt-hidden",
                "displayName": "Hidden Model",
                "hidden": true,
                "isDefault": false,
                "defaultReasoningEffort": "low",
                "supportedReasoningEfforts": [{ "reasoningEffort": "low" }],
            }),
            json!({
                "id": "gpt-5.4-mini",
                "displayName": "GPT-5.4 Mini",
                "hidden": false,
                "isDefault": false,
                "defaultReasoningEffort": "medium",
                "supportedReasoningEfforts": [
                    { "reasoningEffort": "high" },
                    { "reasoningEffort": "low" }
                ],
            }),
            json!({
                "id": "gpt-5.5",
                "displayName": "Codex Next",
                "hidden": false,
                "isDefault": false,
                "defaultReasoningEffort": "medium",
                "supportedReasoningEfforts": [
                    { "reasoningEffort": "xhigh" },
                    { "reasoningEffort": "high" },
                    { "reasoningEffort": "medium" },
                    { "reasoningEffort": "low" }
                ],
            }),
        ]);

        let models = parsed.models;
        assert_eq!(models.len(), 2);
        assert_eq!(models[0]["id"], json!("gpt-5.5"));
        assert_eq!(models[0]["label"], json!("Codex Next"));
        assert_eq!(models[1]["id"], json!("gpt-5.4-mini"));
        assert_eq!(models[1]["label"], json!("5.4 Mini"));
        assert_eq!(
            parsed.efforts.as_deref(),
            Some(
                ["low", "medium", "high", "xhigh"]
                    .map(str::to_owned)
                    .as_slice()
            )
        );
        assert_eq!(parsed.default_effort.as_deref(), Some("high"));
        let model_efforts = parsed.model_efforts.as_ref().expect("modelEfforts");
        assert_eq!(
            model_efforts.get("gpt-5.4-mini"),
            Some(&json!(["low", "high"]))
        );
        assert!(!model_efforts.contains_key("gpt-5.5"));
    }

    #[test]
    fn cancelled_discovery_sweep_does_not_overwrite_cache_or_accepted_statuses() {
        let (_dir, svc) = test_service();
        let sentinel = vec![json!({
            "kind": "claude",
            "label": "Claude Code",
            "installed": true,
            "capabilities": { "models": [] },
        })];
        {
            let mut guard = svc.accepted_statuses.lock().expect("lock");
            *guard = (sentinel.clone(), Vec::new());
        }
        svc.discovery_cancelled.store(true, Ordering::Release);
        let (win, _wsl) = run_native_discovery_sweep(
            &svc.base_dir,
            &svc.db,
            svc.settings.as_deref(),
            &svc.events,
            &svc.discovery_cancelled,
            &svc.discovery_epoch,
            &svc.accepted_statuses,
            &svc.status_cache_complete,
            &svc.sweep_commit_lock,
            &svc.probe_slots,
            true,
            true,
            false,
            None,
            None,
            1,
            "agent-detected",
            None,
        );
        assert_eq!(win, sentinel);
        assert!(
            !super::super::detection::status_cache::status_cache_path_for(&svc.base_dir).exists()
        );
    }

    #[test]
    fn commandcode_and_deepseek_specs_do_not_match_generic_system_binaries() {
        let cc = find_detection_spec("commandcode").expect("commandcode spec");
        assert_eq!(cc.binaries, &["command-code"]);
        let dsh = find_detection_spec("deepseek").expect("deepseek spec");
        assert_eq!(dsh.binaries, &["dsh"]);

        #[cfg(windows)]
        {
            let sys_dir = PathBuf::from(r"C:\Windows\System32");
            let status = probe_spec_native(cc, Some(&[sys_dir]));
            assert_eq!(status["installed"], json!(false));
        }
    }

    #[test]
    fn probe_spec_native_emits_full_update_metadata() {
        let dir = tempfile::tempdir().expect("tempdir");
        let empty = [dir.path().to_path_buf()];

        let claude = find_detection_spec("claude").expect("claude");
        let claude_status = probe_spec_native(claude, Some(&empty));
        assert_eq!(
            claude_status["update"]["builtIn"],
            json!({ "binary": "claude", "args": ["update"] })
        );
        assert_eq!(
            claude_status["update"]["winget"],
            json!("Anthropic.ClaudeCode")
        );

        let grok = find_detection_spec("grok").expect("grok");
        let grok_status = probe_spec_native(grok, Some(&empty));
        assert_eq!(grok_status["update"]["npm"], json!("@xai-official/grok"));
        assert_eq!(
            grok_status["update"]["preferPackageManagerOnWindows"],
            json!(["npm-global"])
        );
        assert_eq!(
            grok_status["update"]["windowsNpmInstallArgs"],
            json!(["--allow-scripts=@xai-official/grok"])
        );

        let kimi = find_detection_spec("kimi").expect("kimi");
        let kimi_status = probe_spec_native(kimi, Some(&empty));
        assert!(kimi_status["update"]["installer"]["windows"]["binary"].is_string());
        assert!(kimi_status["update"]["installer"]["posix"]["binary"].is_string());
    }

    #[cfg(windows)]
    #[test]
    fn probes_windows_cmd_shim_and_extracts_version() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bin_dir = dir.path().join("npm");
        fs::create_dir_all(&bin_dir).unwrap();
        let shim = bin_dir.join("codex.cmd");
        fs::write(&shim, "@echo off\r\necho codex-cli 0.99.4\r\n").unwrap();

        let spec = find_detection_spec("codex").expect("codex");
        let status = probe_spec_native(spec, Some(&[bin_dir]));
        assert_eq!(status["installed"], json!(true));
        assert_eq!(status["version"], json!("0.99.4"));
        assert!(
            status["executablePath"]
                .as_str()
                .is_some_and(|p| p.ends_with("codex.cmd"))
        );
    }

    #[test]
    fn extract_semver_like_handles_various_cli_version_formats() {
        assert_eq!(
            extract_semver_like("2.1.348 (Claude Code)").as_deref(),
            Some("2.1.348")
        );
        assert_eq!(extract_semver_like("agy/1.5.32").as_deref(), Some("1.5.32"));
        assert_eq!(
            extract_semver_like("kimi, version 2.10.1").as_deref(),
            Some("2.10.1")
        );
        assert_eq!(
            extract_semver_like("v1.0.112-beta.1").as_deref(),
            Some("1.0.112-beta.1")
        );
        assert_eq!(
            extract_semver_like(
                "GitHub Copilot CLI 1.0.128.\nRun 'copilot update' to check for updates."
            )
            .as_deref(),
            Some("1.0.128")
        );
        assert_eq!(extract_semver_like("(v1.2.3).").as_deref(), Some("1.2.3"));
    }

    #[test]
    fn resolve_update_command_respects_windows_pm_precedence_winget_pnpm_bun_and_installers() {
        let grok = find_detection_spec("grok").expect("grok");
        let grok_npm_win = resolve_update_command_with_install_path(
            grok,
            Some(r"C:\Users\me\AppData\Roaming\npm\grok.cmd"),
            None,
            "windows",
            false,
        )
        .expect("grok npm windows");
        assert_eq!(grok_npm_win.strategy, "npm-global");
        assert_eq!(
            grok_npm_win.args,
            vec![
                "install",
                "-g",
                "@xai-official/grok@latest",
                "--allow-scripts=@xai-official/grok"
            ]
        );

        let grok_native_win = resolve_update_command_with_install_path(
            grok,
            Some(r"C:\Users\me\.grok\bin\grok.exe"),
            None,
            "windows",
            false,
        )
        .expect("grok built-in");
        assert_eq!(grok_native_win.strategy, "built-in");

        let claude = find_detection_spec("claude").expect("claude");
        let claude_winget = resolve_update_command_with_install_path(
            claude,
            Some(r"C:\Users\me\AppData\Local\Microsoft\WinGet\Links\claude.exe"),
            Some(r"C:\Users\me\AppData\Local\Microsoft\WinGet\Packages\Anthropic.ClaudeCode\claude.exe"),
            "windows",
            true,
        )
        .expect("claude winget");
        assert_eq!(claude_winget.strategy, "winget");
        assert_eq!(claude_winget.binary, "winget");

        let kimi = find_detection_spec("kimi").expect("kimi");
        let kimi_inst = resolve_update_command_with_install_path(
            kimi,
            Some(r"C:\Users\me\.kimi-code\bin\kimi.exe"),
            None,
            "windows",
            false,
        )
        .expect("kimi installer");
        assert_eq!(kimi_inst.strategy, "installer");
        assert_eq!(kimi_inst.binary, "powershell.exe");

        let gemini = find_detection_spec("gemini").expect("gemini");
        let gemini_pnpm = resolve_update_command_with_install_path(
            gemini,
            Some(r"C:\Users\me\AppData\Local\pnpm\gemini.cmd"),
            None,
            "windows",
            false,
        )
        .expect("gemini pnpm");
        assert_eq!(gemini_pnpm.strategy, "pnpm-global");

        let cc = find_detection_spec("commandcode").expect("commandcode");
        let cc_builtin = resolve_update_command_with_install_path(
            cc,
            Some(r"C:\Users\me\.bun\bin\command-code.exe"),
            None,
            "windows",
            false,
        )
        .expect("cc built-in");
        assert_eq!(cc_builtin.strategy, "built-in");
        let cc_bun = resolve_update_command_with_install_path(
            cc,
            Some(r"C:\Users\me\.bun\bin\command-code.exe"),
            None,
            "windows",
            true,
        )
        .expect("cc bun fallback");
        assert_eq!(cc_bun.strategy, "bun-global");
    }

    #[test]
    fn run_update_with_executor_falls_back_on_builtin_failure_or_unchanged_version() {
        let qwen = find_detection_spec("qwen").expect("qwen");
        let primary = UpdateCommandPlan {
            binary: "qwen".to_owned(),
            args: vec!["update".to_owned()],
            strategy: "built-in",
        };
        let fallback = UpdateCommandPlan {
            binary: "npm".to_owned(),
            args: vec![
                "install".to_owned(),
                "-g".to_owned(),
                "@qwen-code/qwen-code@latest".to_owned(),
            ],
            strategy: "npm-global",
        };

        // Built-in exits 0 without changing version when verify_built_in_version_change = true.
        let mut called = Vec::new();
        let res = run_update_with_executor(
            qwen,
            &primary,
            Some(&fallback),
            Some("1.0.0"),
            |plan| {
                called.push(plan.strategy);
                (true, format!("ran {}", plan.strategy))
            },
            || Some("1.0.0".to_owned()),
        );
        assert_eq!(called, vec!["built-in", "npm-global"]);
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["strategy"], json!("npm-global"));

        // Both primary and fallback fail -> combined error tail.
        let res_fail = run_update_with_executor(
            qwen,
            &primary,
            Some(&fallback),
            Some("1.0.0"),
            |plan| (false, format!("{} err", plan.strategy)),
            || Some("1.0.0".to_owned()),
        );
        assert_eq!(res_fail["ok"], json!(false));
        assert_eq!(res_fail["strategy"], json!("npm-global"));
        let err_out = res_fail["output"].as_str().unwrap();
        assert!(err_out.contains("Built-in updater failed (qwen update):"));
        assert!(
            err_out
                .contains("Fallback updater failed (npm install -g @qwen-code/qwen-code@latest):")
        );
    }

    #[test]
    fn version_window_and_url_body_parsing_match_update_resolver() {
        let picked = pick_latest_version_in_window(
            ["1.0.0", "2.1.3-beta.1", "2.0.5", "3.0.0", "invalid"],
            Some("2.0.0"),
            Some(3),
        );
        assert_eq!(picked.as_deref(), Some("2.0.5"));

        assert_eq!(
            parse_version_from_url_body(r#"{"version":"v1.2.3"}"#).as_deref(),
            Some("1.2.3")
        );
        assert_eq!(
            parse_version_from_url_body(r#"{"tag_name":"v2.4.0"}"#).as_deref(),
            Some("2.4.0")
        );
        assert_eq!(
            parse_version_from_url_body("v0.5.1\n").as_deref(),
            Some("0.5.1")
        );
        assert_eq!(parse_version_from_url_body("<html>login</html>"), None);
        assert_eq!(parse_version_from_url_body("404 Not Found"), None);
        assert_eq!(
            parse_version_from_url_body(r#"{"name":"not a version"}"#),
            None
        );
    }

    #[test]
    fn get_latest_agent_version_uses_wsl_cache_when_wsl_distro_is_provided() {
        let (_dir, svc) = test_service();
        {
            let mut guard = svc.accepted_statuses.lock().unwrap();
            guard.0.push(json!({
                "kind": "claude",
                "envKind": "windows",
                "installed": true,
                "version": "1.0.0",
            }));
            guard.1.push(json!({
                "kind": "claude",
                "envKind": "wsl",
                "wslDistro": "Ubuntu",
                "installed": true,
                "version": "9.9.9",
                "executablePath": "/home/user/.local/bin/claude",
            }));
        }
        let found = svc
            .find_cached_status("claude", "wsl", Some("Ubuntu"))
            .expect("cached wsl status");
        assert_eq!(found["version"], json!("9.9.9"));
        let latest = svc
            .get_latest_agent_version(&json!({ "agentKind": "nonexistent", "wslDistro": "Ubuntu" }))
            .unwrap();
        assert_eq!(latest["source"], json!("unknown"));
    }

    #[test]
    fn get_latest_agent_version_supports_url_and_npm_window_over_local_http() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = thread::spawn(move || {
            for _ in 0..1 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut req_buf = [0u8; 1024];
                let _ = stream.read(&mut req_buf);
                let body = r#"{"versions":{"1.0.0":{},"1.2.0":{},"2.0.0":{},"1.5.0-rc.1":{}}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let (_dir, svc) = test_service();
        let body = svc
            .fetch_text_with_limit(
                &format!("http://{addr}/pkg"),
                "application/json",
                256 * 1024,
            )
            .expect("local fetch");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        let picked = pick_latest_version_in_window(
            parsed["versions"]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str),
            Some("1.0.0"),
            Some(2),
        );
        assert_eq!(picked.as_deref(), Some("1.2.0"));
        handle.join().unwrap();
    }

    #[test]
    fn hex_voice_releases_audio_bytes_on_completion_failure_and_cancellation() {
        let (_dir, svc) = test_service();
        let mut wav = Vec::with_capacity(44 + 4096);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&((36 + 4096) as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&16_000u32.to_le_bytes());
        wav.extend_from_slice(&32_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&4096u32.to_le_bytes());
        wav.resize(44 + 4096, 0x2Au8);
        let wav_b64 = base64::engine::general_purpose::STANDARD.encode(&wav);

        // 1. Finish (either "done" if hex exists or "unavailable" error if not) releases buffer
        svc.dispatch("hexVoice", &json!({ "action": "begin", "id": "job-fin" }))
            .unwrap();
        svc.dispatch(
            "hexVoice",
            &json!({ "action": "append", "id": "job-fin", "offset": 0, "audioBase64": wav_b64 }),
        )
        .unwrap();
        assert!(
            svc.hex_jobs.lock().unwrap()["job-fin"]
                .audio_bytes
                .capacity()
                > 0
        );
        svc.dispatch("hexVoice", &json!({ "action": "finish", "id": "job-fin" }))
            .unwrap();
        {
            let jobs = svc.hex_jobs.lock().unwrap();
            let job = &jobs["job-fin"];
            assert!(job.audio_bytes.is_empty());
            assert_eq!(job.audio_bytes.capacity(), 0);
            assert!(job.is_terminal());
        }

        // 2. Invalid WAV on finish also transitions to error and releases buffer
        let bad_b64 = base64::engine::general_purpose::STANDARD.encode(vec![0x11u8; 1024]);
        svc.dispatch("hexVoice", &json!({ "action": "begin", "id": "job-bad" }))
            .unwrap();
        svc.dispatch(
            "hexVoice",
            &json!({ "action": "append", "id": "job-bad", "offset": 0, "audioBase64": bad_b64 }),
        )
        .unwrap();
        let bad_res = svc
            .dispatch("hexVoice", &json!({ "action": "finish", "id": "job-bad" }))
            .unwrap();
        assert_eq!(bad_res["kind"], "error");
        {
            let jobs = svc.hex_jobs.lock().unwrap();
            let job = &jobs["job-bad"];
            assert_eq!(job.phase, "error");
            assert!(job.audio_bytes.is_empty());
            assert_eq!(job.audio_bytes.capacity(), 0);
        }

        // 3. Cancel releases buffer immediately
        svc.dispatch("hexVoice", &json!({ "action": "begin", "id": "job-can" }))
            .unwrap();
        svc.dispatch(
            "hexVoice",
            &json!({ "action": "append", "id": "job-can", "offset": 0, "audioBase64": wav_b64 }),
        )
        .unwrap();
        svc.dispatch("hexVoice", &json!({ "action": "cancel", "id": "job-can" }))
            .unwrap();
        {
            let jobs = svc.hex_jobs.lock().unwrap();
            let job = &jobs["job-can"];
            assert!(job.cancelled);
            assert!(job.audio_bytes.is_empty());
            assert_eq!(job.audio_bytes.capacity(), 0);
        }
    }

    #[test]
    fn hex_jobs_account_cache_and_acp_auth_ops_are_bounded() {
        let (_dir, svc) = test_service();

        // Bound hex_jobs via dispatch and verify TTL pruning
        for i in 0..(HEX_JOBS_MAX_ENTRIES + 8) {
            let id = format!("job-{i}");
            svc.dispatch("hexVoice", &json!({ "action": "begin", "id": id }))
                .unwrap();
            svc.dispatch("hexVoice", &json!({ "action": "cancel", "id": id }))
                .unwrap();
        }
        {
            let mut jobs = svc.hex_jobs.lock().unwrap();
            assert!(
                jobs.len() <= HEX_JOBS_MAX_ENTRIES,
                "hex_jobs exceeded cap: {}",
                jobs.len()
            );
            if let Some(first) = jobs.values_mut().next() {
                first.updated_at_ms = 1;
            }
            let now = HEX_JOB_TERMINAL_TTL_MS + 1000;
            prune_hex_jobs(&mut jobs, now);
            assert!(jobs.values().all(|j| j.updated_at_ms != 1));
        }

        // Bound account_cache by max entries and TTL
        {
            let mut cache = svc.account_cache.lock().unwrap();
            for i in 0..(ACCOUNT_CACHE_MAX_ENTRIES + 10) {
                insert_account_cache_entry(
                    &mut cache,
                    format!("agent-{i}"),
                    1000 + i as u128,
                    json!({ "account": format!("user-{i}") }),
                );
            }
            assert_eq!(cache.len(), ACCOUNT_CACHE_MAX_ENTRIES);
            assert!(!cache.contains_key("agent-0"));
            insert_account_cache_entry(
                &mut cache,
                "fresh".to_owned(),
                1000 + ACCOUNT_CACHE_TTL_MS + 500,
                json!({}),
            );
            assert_eq!(cache.len(), 1);
            assert!(cache.contains_key("fresh"));
        }

        // Bound acp_auth_ops by max entries and TTL, setting cancel flag on eviction
        {
            let mut ops = svc.acp_auth_ops.lock().unwrap();
            let first_flag = Arc::new(AtomicBool::new(false));
            insert_acp_auth_op(&mut ops, "op-0".to_owned(), 1000, Arc::clone(&first_flag));
            for i in 1..(ACP_AUTH_OPS_MAX_ENTRIES + 5) {
                insert_acp_auth_op(
                    &mut ops,
                    format!("op-{i}"),
                    1000 + i as u128,
                    Arc::new(AtomicBool::new(false)),
                );
            }
            assert_eq!(ops.len(), ACP_AUTH_OPS_MAX_ENTRIES);
            assert!(first_flag.load(Ordering::Acquire));

            let stale_flag = Arc::new(AtomicBool::new(false));
            insert_acp_auth_op(
                &mut ops,
                "op-fresh".to_owned(),
                1000 + ACP_AUTH_OP_TTL_MS + 500,
                stale_flag,
            );
            assert_eq!(ops.len(), 1);
            assert!(ops.contains_key("op-fresh"));
        }
    }

    #[test]
    fn get_agent_statuses_filters_cached_wsl_distros_and_normalizes_legacy_field() {
        let (dir, mut svc) = test_service();
        let ubuntu_status = json!({
            "kind": "claude",
            "label": "Claude Code",
            "installed": true,
            "authState": "unknown",
            "capabilities": { "models": [{ "id": "default", "label": "Default" }] },
            "envKind": "wsl",
            "envDistro": "Ubuntu",
        });
        let legacy_debian_status = json!({
            "kind": "codex",
            "label": "Codex",
            "installed": true,
            "authState": "unknown",
            "capabilities": { "models": [{ "id": "default", "label": "Default" }] },
            "envKind": "wsl",
            "wslDistro": "Debian",
        });
        write_status_cache_atomic(dir.path(), &[], &[ubuntu_status, legacy_debian_status]);
        svc.preload_caches();
        svc.discovery_cancelled.store(true, Ordering::Release);

        let ubuntu_only = svc
            .dispatch("getAgentStatuses", &json!({ "wslDistros": ["Ubuntu"] }))
            .expect("getAgentStatuses Ubuntu");
        let wsl_ubuntu = ubuntu_only["wsl"].as_array().expect("wsl array");
        assert_eq!(wsl_ubuntu.len(), 1);
        assert_eq!(wsl_ubuntu[0]["envDistro"], json!("Ubuntu"));

        let empty_wsl = svc
            .dispatch("getAgentStatuses", &json!({ "wslDistros": [] }))
            .expect("getAgentStatuses empty");
        assert_eq!(empty_wsl["wsl"].as_array().expect("wsl array").len(), 0);

        let cached_debian = svc
            .find_cached_status("codex", "wsl", Some("Debian"))
            .expect("legacy normalized debian entry");
        assert_eq!(cached_debian["envDistro"], json!("Debian"));
    }

    #[test]
    fn scoped_discovery_cannot_promote_a_partial_inventory() {
        let (dir, svc) = test_service();
        svc.accepted_statuses
            .lock()
            .unwrap()
            .0
            .push(json!({"kind":"fixture"}));
        svc.refresh_agent_statuses(&json!({
            "wslDistros": [],
            "scope": {"agentKinds":["fixture-other"], "envs":[{"kind":"native"}]}
        }))
        .expect("scoped refresh");
        assert!(!svc.status_cache_complete.load(Ordering::Acquire));
        assert!(!super::super::detection::status_cache::status_cache_path_for(dir.path()).exists());
    }

    #[test]
    fn get_agent_statuses_preserves_live_status_over_disk_snapshot() {
        let (dir, mut svc) = test_service();
        let cached = json!({"kind": "claude", "authState": "unknown"});
        write_status_cache_atomic(dir.path(), std::slice::from_ref(&cached), &[]);
        svc.preload_caches();
        svc.discovery_cancelled.store(true, Ordering::Release);
        let live = json!({"kind": "claude", "authState": "authenticated"});
        svc.accepted_statuses.lock().unwrap().0 = vec![live.clone()];
        let response = svc.get_agent_statuses(&json!({"wslDistros": []})).unwrap();
        assert_eq!(response["windows"], json!([live]));
        assert_eq!(response["fromCache"], true);
        assert_eq!(
            svc.accepted_statuses.lock().unwrap().0[0]["authState"],
            "authenticated"
        );
    }

    #[test]
    fn refresh_agent_statuses_emits_agent_detected_for_full_and_updated_for_scoped() {
        let (_dir, svc) = test_service();
        {
            let mut guard = svc.accepted_statuses.lock().unwrap();
            guard.1.push(json!({
                "kind": "claude",
                "label": "Claude Code",
                "installed": true,
                "authState": "unknown",
                "capabilities": { "models": [{ "id": "default", "label": "Default" }] },
                "envKind": "wsl",
                "envDistro": "Ubuntu",
            }));
        }

        let (_sub_id, rx) = svc.events.subscribe_v3(true);

        // Full (unscoped) refresh must emit "agent-detected" and preserve cached WSL statuses
        // when wslDistros is empty.
        let full_resp = svc
            .dispatch("refreshAgentStatuses", &json!({ "wslDistros": [] }))
            .expect("unscoped refreshAgentStatuses");
        assert_eq!(full_resp["wsl"].as_array().expect("wsl").len(), 0);
        let native = full_resp["windows"].as_array().expect("native discovery");
        assert!(!native.is_empty());
        assert!(native.iter().all(|status| status["installed"] == false));
        assert_eq!(
            svc.accepted_statuses.lock().unwrap().1.len(),
            1,
            "unscoped windows-only refresh must not wipe cached WSL distros"
        );

        let mut saw_detected = false;
        let mut saw_unexpected_updated = false;
        let mut saw_windows_bulk = false;
        let mut saw_wsl_bulk = false;
        while let Ok(msg) = rx.try_recv() {
            let val = match msg {
                crate::events::BusMessage::Shared(_, v)
                | crate::events::BusMessage::Desktop(_, v) => v,
                crate::events::BusMessage::TerminalOutput(_) => continue,
            };
            match val["type"].as_str() {
                Some("agent-detected") => saw_detected = true,
                Some("agent-status-updated") => saw_unexpected_updated = true,
                Some("windows-agent-statuses") => saw_windows_bulk = true,
                Some("wsl-agent-statuses") => saw_wsl_bulk = true,
                _ => {}
            }
        }
        assert!(saw_detected, "expected agent-detected events");
        assert!(
            !saw_unexpected_updated,
            "unscoped refreshAgentStatuses must not emit agent-status-updated"
        );
        assert!(saw_windows_bulk, "expected windows-agent-statuses");
        assert!(saw_wsl_bulk, "expected wsl-agent-statuses");

        // Scoped native-only refresh must emit "agent-status-updated" and omit "wsl-agent-statuses".
        let scoped_resp = svc
            .dispatch(
                "refreshAgentStatuses",
                &json!({
                    "wslDistros": [],
                    "scope": {
                        "agentKinds": ["claude"],
                        "envs": [{ "kind": "native" }],
                    },
                }),
            )
            .expect("scoped refreshAgentStatuses");
        assert!(scoped_resp["windows"].is_array());

        let mut saw_updated = false;
        let mut saw_unexpected_detected = false;
        let mut saw_scoped_windows = false;
        let mut saw_unexpected_wsl = false;
        while let Ok(msg) = rx.try_recv() {
            let val = match msg {
                crate::events::BusMessage::Shared(_, v)
                | crate::events::BusMessage::Desktop(_, v) => v,
                crate::events::BusMessage::TerminalOutput(_) => continue,
            };
            match val["type"].as_str() {
                Some("agent-status-updated") => {
                    assert_eq!(val["status"]["kind"], json!("claude"));
                    saw_updated = true;
                }
                Some("agent-detected") => saw_unexpected_detected = true,
                Some("windows-agent-statuses") => saw_scoped_windows = true,
                Some("wsl-agent-statuses") => saw_unexpected_wsl = true,
                _ => {}
            }
        }
        assert!(saw_updated, "expected agent-status-updated event");
        assert!(
            !saw_unexpected_detected,
            "scoped refreshAgentStatuses must not emit agent-detected"
        );
        assert!(saw_scoped_windows, "expected windows-agent-statuses");
        assert!(
            !saw_unexpected_wsl,
            "native-only scoped refresh must not emit wsl-agent-statuses"
        );
    }

    #[cfg(windows)]
    #[test]
    fn wsl_provider_paths_reject_interop_and_shell_results() {
        assert!(is_wsl_provider_path("/home/user/.local/bin/codex"));
        assert!(is_wsl_provider_path("/usr/local/bin/codex"));
        assert!(!is_wsl_provider_path("/mnt/c/Users/user/codex.exe"));
        assert!(!is_wsl_provider_path("codex"));
        assert!(!is_wsl_provider_path("codex\nmalformed"));
    }

    #[cfg(windows)]
    #[test]
    fn probe_wsl_distro_batch_emits_env_distro_and_rejects_invalid_distro() {
        let claude = find_detection_spec("claude").expect("claude spec");
        let disabled: BTreeSet<String> = ["claude".to_owned()].into_iter().collect();

        let invalid = probe_wsl_distro_batch("-invalid", &[claude], &disabled);
        assert!(invalid.is_empty());

        let valid = probe_wsl_distro_batch("Ubuntu", &[claude], &disabled);
        assert_eq!(valid.len(), 1);
        assert_eq!(valid[0]["envKind"], json!("wsl"));
        assert_eq!(valid[0]["envDistro"], json!("Ubuntu"));
        assert!(valid[0].get("wslDistro").is_none());
    }

    #[test]
    fn scoped_refresh_does_not_bump_epoch_or_poison_startup_wsl_state() {
        let (_dir, svc) = test_service();
        let initial_epoch = svc.discovery_epoch.load(Ordering::Acquire);
        let _ = svc
            .dispatch(
                "refreshAgentStatuses",
                &json!({
                    "wslDistros": [],
                    "scope": {
                        "agentKinds": ["claude"],
                        "envs": [{ "kind": "native" }, { "kind": "wsl", "distro": "Ubuntu" }],
                    },
                }),
            )
            .expect("scoped refreshAgentStatuses");

        assert_eq!(svc.discovery_epoch.load(Ordering::Acquire), initial_epoch);
        let startup = svc.startup_state.lock().unwrap();
        assert!(!startup.native_started);
        assert!(!startup.wsl_distros.contains("Ubuntu"));
    }

    #[test]
    fn wsl_only_sweep_skips_writing_empty_windows_disk_cache() {
        let (dir, svc) = test_service();
        let cache_path = dir.path().join("cache").join("agent-status-cache.json");
        assert!(!cache_path.exists());

        let (windows_out, wsl_out) = run_native_discovery_sweep(
            &svc.base_dir,
            &svc.db,
            svc.settings.as_deref(),
            &svc.events,
            &svc.discovery_cancelled,
            &svc.discovery_epoch,
            &svc.accepted_statuses,
            &svc.status_cache_complete,
            &svc.sweep_commit_lock,
            &svc.probe_slots,
            false,
            true,
            false,
            None,
            Some(Vec::new()),
            0,
            "agent-detected",
            None,
        );
        assert!(windows_out.is_empty());
        assert!(wsl_out.is_empty());
        assert!(!cache_path.exists());
    }

    #[test]
    fn normalize_cached_wsl_status_migrates_legacy_key_and_removes_it() {
        let legacy = json!({ "kind": "claude", "envKind": "wsl", "wslDistro": "Ubuntu" });
        let norm = normalize_cached_wsl_status(legacy);
        assert_eq!(norm["envDistro"], json!("Ubuntu"));
        assert!(norm.get("wslDistro").is_none());

        let null_env = json!({
            "kind": "codex",
            "envKind": "wsl",
            "envDistro": null,
            "wslDistro": "Debian",
        });
        let norm_null = normalize_cached_wsl_status(null_env);
        assert_eq!(norm_null["envDistro"], json!("Debian"));
        assert!(norm_null.get("wslDistro").is_none());
    }
}
