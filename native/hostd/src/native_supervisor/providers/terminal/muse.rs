use super::session::{entries_at_depth, is_uuid, name, read_text_prefix};
use regex::Regex;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::Duration;

use serde_json::json;

use super::attach::env_references;
use super::{
    Composer, LaunchPrompt, NO_DISTRO_BROWSER, SessionIds, SessionScope, SessionStore,
    StoredSession, TerminalArgv, TerminalAttach, TerminalLaunchRequest, TerminalProvider,
    TerminalSession, TerminalStatus, WslMcp, attach::TerminalAttachment, distro_command,
    status::StatusRule, status::approval, status::idle, status::reply, status::working,
};
use crate::native_supervisor::binary_exec::{
    command_for_binary, resolve_binary, run_command_with_timeout,
};
use crate::native_supervisor::detection::capabilities::strip_ansi;
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider {
    argv,
    session_ids: SessionIds::Stored(SessionStore { list, claim }),
    invalid_resume: &[],
    attach: Some(attach),
    prepare: None,
    executable: Some(executable),
    wsl_env: None,
    wsl_defaults: NO_DISTRO_BROWSER,
    wsl_mcp: WslMcp::Relayed,
    status: TerminalStatus {
        rules: STATUS,
        ..TerminalStatus::NONE
    },
    takes_hooks: false,
    user_hooks: None,
    launch_prompt: LaunchPrompt::Typed,
    composer: Composer {
        ready: Some(ready),
        pause_ms: 200,
        enter: ENTER,
        ..Composer::DEFAULT
    },
};

/// Only the composer's own hints count. The workspace trust dialog also shows the
/// product name and the `⟩` marker, and there Enter grants trust.
fn ready(output: &str) -> bool {
    static READY: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"(?i)Voice\s+input|@\s+to\s+search\s+and\s+insert").ok());
    READY.as_ref().is_some_and(|re| re.is_match(output))
}

/// Outside Windows the composer only submits the Kitty-protocol Enter.
const ENTER: &str = if cfg!(windows) { "\r" } else { "\x1b[13;1u" };

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    let opted_in = request.agent_settings["allowModelTraining"] == true;
    let model = request.model().unwrap_or_default();
    let standard = model
        .strip_suffix("-contributor")
        .filter(|_| model.starts_with("muse-"))
        .unwrap_or(model);
    let contributor =
        opted_in && poracode_supervisor::muse_client::MUSE_CONTRIBUTOR_MODELS.contains(&standard);
    // Without consent a saved contributor alias is downgraded.
    let model = if contributor { model } else { standard };
    if let TerminalSession::Resume(id) = request.session {
        launch.push(&["resume", id]);
    }
    launch.push(&["--trust-workspace"]);
    launch.flag("--model", Some(model).filter(|model| !model.is_empty()));
    launch.flag("--reasoning-effort", request.effort());
    match request.approval_policy() {
        Some("bypassPermissions" | "yolo") => launch.push(&["--yolo"]),
        Some("read-only") => launch.push(&["--permission-profile", ":read-only"]),
        Some(policy @ ("untrusted" | "on-request" | "never")) => {
            launch.push(&["--approval-mode", policy]);
        }
        _ => {}
    }
    // Always explicit, so an inherited value can never opt a thread in.
    launch.set_env("MUSE_CONTRIBUTOR_MODE", if contributor { "1" } else { "0" });
    launch
}

/// Sessions live in `sessions/YYYY/MM/DD/<id>/`; nested sub-agent sessions are
/// deeper and never listed.
fn list(scope: &SessionScope) -> Result<Vec<StoredSession>, String> {
    let Some(data) = scope.dir("XDG_DATA_HOME", ".local/share") else {
        return Ok(Vec::new());
    };
    let mut sessions = entries_at_depth(&data.join("muse/sessions"), 4)?;
    sessions.retain(|entry| entry.path.is_dir() && is_uuid(name(&entry.path)));
    Ok(sessions)
}

fn claim(scope: &SessionScope, session: &StoredSession) -> Option<String> {
    let log = read_text_prefix(&session.path.join("session.jsonl"), 512_000)?;
    log.lines()
        .filter(|line| line.contains("\"runtime.session.metadata\""))
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|line| line["payload_type"] == "runtime.session.metadata")
        .filter(|line| {
            line["payload"]["record"]["workspace_root"]
                .as_str()
                .is_some_and(|root| scope.is_cwd(root))
        })
        .map(|_| name(&session.path).to_owned())
}

/// Muse takes one `-c mcpServers.<name>=<json>` per server and refuses literal
/// secrets there. It has no SSE transport.
fn mcp_flags(servers: &[UserMcpServer]) -> TerminalAttachment {
    let mut args = Vec::new();
    let mut env = BTreeMap::new();
    for server in servers {
        let mut entry = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env: values,
                ..
            } => json!({
                "transport": "stdio",
                "command": command,
                "args": args,
                "env": env_references(&mut env, values),
            }),
            UserMcpTransport::Http { url, headers } => json!({
                "transport": "streamable_http",
                "url": url,
                "headers": env_references(&mut env, headers),
            }),
            UserMcpTransport::Sse { .. } => continue,
        };
        entry["enabled"] = json!(true);
        entry["mode"] = json!("optional");
        // The name is one segment of the settings path.
        let name = server
            .settings_name()
            .replace(|c: char| !(c.is_ascii_alphanumeric() || c == '-'), "_");
        args.extend(["-c".to_owned(), format!("mcpServers.{name}={entry}")]);
    }
    (args, env)
}

fn attach(launch: TerminalAttach<'_>) -> Result<TerminalAttachment, String> {
    let servers = launch.servers()?;
    if servers.is_empty() {
        return Ok(Default::default());
    }
    let help = match launch.wsl {
        // A distribution that cannot be asked must not stop the terminal.
        Some(wsl) => distro_command(wsl, launch.command, &["--help"], &BTreeMap::new())
            .and_then(|command| run_command_with_timeout(command, Duration::from_secs(10)))
            .inspect_err(|error| eprintln!("Muse in WSL could not be asked for its help: {error}"))
            .ok(),
        None => {
            let binary = executable(
                resolve_binary(launch.command).unwrap_or_else(|| PathBuf::from(launch.command)),
            );
            Some(run_command_with_timeout(
                command_for_binary(&binary, &["--help".to_owned()]),
                Duration::from_secs(8),
            )?)
        }
    };
    let help = help.map_or_else(String::new, |help| {
        strip_ansi(&String::from_utf8_lossy(
            &[help.stdout, help.stderr].concat(),
        ))
    });
    if !help.contains("--config <KEY=VALUE>") {
        eprintln!("This Muse version takes no MCP servers at launch.");
        return Ok(Default::default());
    }
    Ok(mcp_flags(&servers))
}

/// The Windows shim forwards through PowerShell 5.1, which strips JSON quotes,
/// so run the versioned executable its marker file names.
fn executable(binary: PathBuf) -> PathBuf {
    let is_shim = binary
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("muse.cmd"));
    if !is_shim {
        return binary;
    }
    let installed = std::fs::read_to_string(binary.with_file_name(".muse-version"))
        .ok()
        .map(|version| version.trim().to_owned())
        .filter(|version| {
            !version.is_empty()
                && version
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        })
        .map(|version| binary.with_file_name(format!("muse-bin-{version}.exe")))
        .filter(|versioned| versioned.is_file());
    installed.unwrap_or(binary)
}

const STATUS: &[StatusRule] = &[
    reply(
        "muse-needs-reply-select",
        40,
        "(?i)Enter to select|Choose an option",
    ),
    approval(
        "muse-needs-approval",
        40,
        r"(?i)\[y/n\]|\(y/N\)|Allow\s+.*\?|Do you want to proceed|Continue\?|Approve\??",
    ),
    working(
        "muse-working-interrupt",
        30,
        r"(?i)\besc\s+to\s+interrupt\b",
    ),
    working(
        "muse-working-state",
        30,
        r"(?i)[◆◇]\s*(?:Working|Finishing|Thinking|Double\s+checking)\b",
    ),
    idle(
        "muse-idle-composer",
        10,
        r"(?i)Voice\s+input|@\s+to\s+search\s+and\s+insert",
    ),
    idle("muse-idle-header", 10, r"(?i)\bMuse\s+Code\b"),
];

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use poracode_supervisor::acp_client::McpServer;

    use serde_json::Value;

    use super::*;

    #[test]
    fn servers_become_config_flags_with_secrets_in_the_environment() {
        let server = |name: &str, transport| UserMcpServer {
            id: name.to_owned(),
            name: name.to_owned(),
            timeout_ms: 1,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport,
        };
        let secrets = || BTreeMap::from([("Authorization".to_owned(), "secret".to_owned())]);
        let url = "http://127.0.0.1/mcp".to_owned();
        let (args, env) = mcp_flags(&[
            server(
                "my docs",
                UserMcpTransport::Http {
                    url: url.clone(),
                    headers: secrets(),
                },
            ),
            server(
                "old",
                UserMcpTransport::Sse {
                    url,
                    headers: secrets(),
                },
            ),
        ]);
        assert_eq!(args.len(), 2, "{args:?}");
        assert_eq!(args[0], "-c");
        assert!(args[1].starts_with("mcpServers.my_docs="), "{}", args[1]);
        assert!(!args[1].contains("secret"), "{}", args[1]);
        let (variable, value) = env.iter().next().expect("secret variable");
        assert_eq!(value, "secret");
        assert!(args[1].contains(&format!("${{{variable}}}")), "{}", args[1]);
    }

    #[test]
    fn servers_are_only_passed_to_a_cli_that_advertises_the_config_flag() {
        let dir = tempfile::TempDir::new().expect("install");
        for (help, expected) in [("--config <KEY=VALUE>", 2), ("--model <MODEL>", 0)] {
            #[cfg(windows)]
            let (name, body) = (
                "fake.cmd",
                format!(
                    "@echo off\r\necho   {}\r\n",
                    help.replace('<', "^<").replace('>', "^>")
                ),
            );
            #[cfg(unix)]
            let (name, body) = ("fake.sh", format!("#!/bin/sh\necho '  {help}'\n"));
            let cli = dir.path().join(name);
            #[cfg(windows)]
            std::fs::write(&cli, body).expect("fake CLI");
            #[cfg(unix)]
            crate::test_script::write_executable(&cli, &body);
            let builtin = McpServer::Http {
                name: "poracode".to_owned(),
                url: "http://127.0.0.1/mcp".to_owned(),
                headers: Vec::new(),
            };
            let (args, _) = attach(TerminalAttach {
                builtins: std::slice::from_ref(&builtin),
                users: &mut Vec::new(),
                files: &mut Vec::new(),
                command: cli.to_str().expect("path"),
                cwd: ".",
                env: &BTreeMap::new(),
                config: &Value::Null,
                hooks: None,
                wsl: None,
            })
            .expect("MCP launch");
            assert_eq!(args.len(), expected, "{help}: {args:?}");
        }
    }

    #[test]
    fn the_windows_shim_is_replaced_by_the_installed_executable() {
        let dir = tempfile::TempDir::new().expect("install");
        let shim = dir.path().join("muse.cmd");
        assert_eq!(executable(shim.clone()), shim);
        std::fs::write(dir.path().join(".muse-version"), "1.5.1-R2\n").expect("marker");
        let versioned = dir.path().join("muse-bin-1.5.1-R2.exe");
        std::fs::write(&versioned, "").expect("executable");
        assert_eq!(executable(shim), versioned);
    }
}
