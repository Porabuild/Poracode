use std::collections::BTreeMap;
#[cfg(any(windows, test))]
use std::collections::HashSet;

#[cfg(any(windows, test))]
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use poracode_supervisor::acp_client::McpServer;
use serde_json::Value;
#[cfg(any(windows, test))]
use serde_json::json;
#[cfg(any(windows, test))]
use uuid::Uuid;

use super::private_mcp::PrivateMcpFile;
use super::user_mcp::UserMcpServer;
#[cfg(any(windows, test))]
use super::user_mcp::UserMcpTransport;

/// Prepare built-in and saved MCP servers using one verified relay identity.
pub(super) fn prepare(
    distro: &str,
    builtins: &[McpServer],
    users: &mut [UserMcpServer],
    files: &mut Vec<PrivateMcpFile>,
    force_stdio: bool,
    default_cwd: &str,
) -> Result<(Option<Value>, BTreeMap<String, String>), String> {
    if builtins.is_empty() && users.is_empty() {
        return Ok((None, BTreeMap::new()));
    }
    #[cfg(windows)]
    {
        let relay = if !builtins.is_empty()
            || users.iter().any(|server| {
                !matches!(server.transport, UserMcpTransport::Stdio { .. })
                    || force_stdio
                    || !server.disabled_tools.is_empty()
            }) {
            Some(resolve_relay(distro)?)
        } else {
            None
        };
        let mut staged = Vec::new();
        let config = match relay.as_deref() {
            Some(relay) if !builtins.is_empty() => {
                prepare_with_relay(relay, builtins, &mut staged)?
            }
            _ => (None, BTreeMap::new()),
        };
        let wsl = if users.iter().any(|server| {
            matches!(server.transport, UserMcpTransport::Stdio { .. })
                && (force_stdio || !server.disabled_tools.is_empty())
        }) {
            let distro = super::wsl::validate_distro_name(distro)?;
            let executable = super::binary_exec::wsl_system_directory()?.join("wsl.exe");
            let executable = executable
                .to_str()
                .ok_or("Invalid WSL executable path.")?
                .to_owned();
            Some((distro, executable))
        } else {
            None
        };
        prepare_users_with_relay(
            relay.as_deref(),
            wsl.as_ref()
                .map(|(distro, executable)| (*distro, executable.as_str())),
            users,
            &mut staged,
            force_stdio,
            default_cwd,
        )?;
        files.extend(staged);
        Ok(config)
    }
    #[cfg(not(windows))]
    {
        let _ = (distro, files, force_stdio, default_cwd);
        Err("WSL MCP relay is available only on Windows.".to_owned())
    }
}

/// Every server as a stdio one an agent inside `distro` can start, for agents
/// that take their servers when the session opens. HTTP servers, built-in ones
/// included, go through the Windows relay, which reaches the host's loopback.
pub(super) fn relay_as_stdio(
    distro: &str,
    builtins: &[McpServer],
    users: &[UserMcpServer],
    default_cwd: &str,
    every: bool,
) -> Result<(Vec<UserMcpServer>, Vec<PrivateMcpFile>), String> {
    let mut servers = with_builtins(builtins, users);
    // Only the relay can start a server in a directory of its own.
    let force_stdio = every
        || servers.iter().any(|server| {
            matches!(
                server.transport,
                super::user_mcp::UserMcpTransport::Stdio { cwd: Some(_), .. }
            )
        });
    let mut files = Vec::new();
    prepare(
        distro,
        &[],
        &mut servers,
        &mut files,
        force_stdio,
        default_cwd,
    )?;
    Ok((servers, files))
}

fn with_builtins(builtins: &[McpServer], users: &[UserMcpServer]) -> Vec<UserMcpServer> {
    builtins
        .iter()
        .map(UserMcpServer::from_builtin)
        .chain(users.iter().cloned())
        .collect()
}

/// The shell script and the variables that start a stdio server inside a
/// distribution, so that no value of the server's reaches a command line.
#[cfg(any(windows, test))]
fn stdio_script(
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    cwd: &str,
) -> Result<(String, BTreeMap<String, String>), String> {
    let valid_key = |key: &str| {
        let mut bytes = key.bytes();
        bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
            && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && !key.starts_with("PORACODE_WSL_MCP_")
    };
    if env.keys().any(|key| !valid_key(key))
        || args.iter().any(|arg| arg.contains('\0'))
        || env.values().any(|value| value.contains('\0'))
        || !cwd.starts_with('/')
        || cwd.starts_with("//")
        || cwd.contains('\\')
        || cwd.chars().any(char::is_control)
        || cwd.split('/').any(|part| matches!(part, "." | ".."))
    {
        return Err("Invalid WSL MCP stdio environment or working directory.".to_owned());
    }
    // Prefix carried values so WSLENV also preserves empty strings.
    let mut values = vec![cwd.to_owned(), command.to_owned()];
    values.extend(args.iter().cloned());
    let mut exports = Vec::new();
    for (key, value) in env {
        exports.push((values.len(), values.len() + 1));
        values.push(key.clone());
        values.push(value.clone());
    }
    let mut carried = BTreeMap::new();
    let mut names = Vec::new();
    for (index, value) in values.iter().enumerate() {
        let name = format!("PORACODE_WSL_MCP_V{index}");
        names.push(name.clone());
        carried.insert(name, format!("x{value}"));
    }
    let wslenv = names
        .iter()
        .map(|name| format!("{name}/u"))
        .collect::<Vec<_>>()
        .join(":");
    let size: usize = carried
        .iter()
        .map(|(key, value)| key.encode_utf16().count() + value.encode_utf16().count() + 2)
        .sum();
    if size + wslenv.encode_utf16().count() > 24_000 {
        return Err("WSL MCP stdio configuration exceeds the environment limit.".to_owned());
    }
    let mut script = format!(
        "{}\ncd \"${{PORACODE_WSL_MCP_V0#x}}\" || exit 1\n",
        super::wsl::WSL_PROVIDER_PATH
    );
    for (key, value) in exports {
        script.push_str(&format!(
            "export \"${{PORACODE_WSL_MCP_V{key}#x}}=${{PORACODE_WSL_MCP_V{value}#x}}\"\n"
        ));
    }
    script.push_str("set --");
    for name in &names[1..=args.len() + 1] {
        script.push_str(&format!(" \"${{{name}#x}}\""));
    }
    script.push_str("\nunset");
    for name in &names {
        script.push(' ');
        script.push_str(name);
    }
    script.push_str("\nexec \"$@\"");
    if script.encode_utf16().count() > 24_000 {
        return Err("WSL MCP stdio configuration exceeds the command limit.".to_owned());
    }
    carried.insert("WSLENV".to_owned(), wslenv);
    Ok((script, carried))
}

/// A saved stdio server as the host starts it inside `distro`, for a server the
/// host connects to itself. `None` for a command the distribution cannot run.
pub(super) fn stdio_in_distro(
    distro: &str,
    transport: &super::user_mcp::UserMcpTransport,
    default_cwd: &str,
) -> Option<super::user_mcp::UserMcpTransport> {
    #[cfg(windows)]
    {
        let super::user_mcp::UserMcpTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } = transport
        else {
            return None;
        };
        if !(bare_command(command) || linux_path(command))
            || cwd.as_deref().is_some_and(|path| !linux_path(path))
        {
            return None;
        }
        let distro = super::wsl::validate_distro_name(distro).ok()?;
        let executable = super::binary_exec::wsl_system_directory()
            .ok()?
            .join("wsl.exe")
            .into_os_string()
            .into_string()
            .ok()?;
        let (script, env) =
            stdio_script(command, args, env, cwd.as_deref().unwrap_or(default_cwd)).ok()?;
        Some(super::user_mcp::UserMcpTransport::Stdio {
            command: executable,
            args: ["-d", distro, "--exec", "/bin/sh", "-c", &script]
                .map(str::to_owned)
                .to_vec(),
            env,
            cwd: None,
        })
    }
    #[cfg(not(windows))]
    {
        let _ = (distro, transport, default_cwd);
        None
    }
}

#[cfg(any(windows, test))]
fn windows_executable(path: &str) -> bool {
    [".exe", ".cmd", ".bat"].iter().any(|suffix| {
        path.get(path.len().saturating_sub(suffix.len())..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix))
    })
}

#[cfg(any(windows, test))]
fn linux_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.starts_with("/mnt/")
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && !path.split('/').any(|part| matches!(part, "." | ".."))
        && !windows_executable(path)
}

#[cfg(any(windows, test))]
fn bare_command(command: &str) -> bool {
    !command.is_empty()
        && !command.starts_with('-')
        && command
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        && !matches!(command, "." | "..")
        && !windows_executable(command)
}

#[cfg(any(windows, test))]
fn prepare_users_with_relay(
    relay: Option<&str>,
    wsl: Option<(&str, &str)>,
    servers: &mut [UserMcpServer],
    files: &mut Vec<PrivateMcpFile>,
    force_stdio: bool,
    default_cwd: &str,
) -> Result<(), String> {
    let mut prepared = servers.to_vec();
    let mut staged = Vec::new();
    for server in &mut prepared {
        let envelope = match &server.transport {
            UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                if !(bare_command(command) || linux_path(command))
                    || cwd.as_deref().is_some_and(|path| !linux_path(path))
                {
                    return Err(
                        "WSL MCP stdio requires a Linux command and working directory.".to_owned(),
                    );
                }
                if !force_stdio && server.disabled_tools.is_empty() {
                    continue;
                }
                let (distro, executable) = wsl.ok_or("Missing WSL MCP executable.")?;
                let distro = super::wsl::validate_distro_name(distro)?;
                let (script, carried) =
                    stdio_script(command, args, env, cwd.as_deref().unwrap_or(default_cwd))?;
                json!({
                    "version": 3,
                    "server": {"name": server.name, "timeoutMs": server.timeout_ms, "transport": {
                        "type": "stdio", "command": executable,
                        "args": ["-d", distro, "--exec", "/bin/sh", "-c", script],
                        "env": carried
                    }},
                    "disabledTools": server.disabled_tools,
                })
            }
            UserMcpTransport::Http { url, headers } => json!({
                "version": 1, "kind": "httpRelay", "url": url, "headers": headers,
                "timeoutMs": server.timeout_ms, "disabledTools": server.disabled_tools,
            }),
            UserMcpTransport::Sse { .. } => json!({
                "version": 3,
                "server": {"name": server.name, "timeoutMs": server.timeout_ms, "transport": server.transport},
                "disabledTools": server.disabled_tools,
            }),
        };
        let relay = relay.ok_or("Missing WSL MCP relay.")?;
        let encoded = URL_SAFE_NO_PAD.encode(envelope.to_string());
        if encoded.len() > 1024 * 1024 {
            return Err("MCP relay configuration exceeds the 1 MiB launch limit.".to_owned());
        }
        let file = PrivateMcpFile::stage(encoded.as_bytes())?;
        let path = file
            .path()
            .to_str()
            .ok_or("Invalid private MCP path.")?
            .to_owned();
        server.transport = UserMcpTransport::Stdio {
            command: relay.to_owned(),
            args: vec!["--launch-file".to_owned(), path],
            env: BTreeMap::new(),
            cwd: None,
        };
        server.disabled_tools.clear();
        staged.push(file);
    }
    servers.clone_from_slice(&prepared);
    files.extend(staged);
    Ok(())
}

#[cfg(windows)]
fn resolve_relay(distro: &str) -> Result<String, String> {
    use std::time::Duration;

    let distro = super::wsl::validate_distro_name(distro)?;
    let system = super::binary_exec::wsl_system_directory()?;
    let root = system.parent().ok_or("Missing Windows system root")?;
    let relay = super::mcp::launch_relay_path()?;
    let relay = relay.strip_prefix(r"\\?\").unwrap_or(&relay);
    let bytes = relay.as_bytes();
    if bytes.len() < 4
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || bytes[2] != b'\\'
        || relay.chars().any(char::is_control)
    {
        return Err("MCP relay must be on a Windows drive.".to_owned());
    }
    let run = |args: &[&str]| -> Result<Vec<u8>, String> {
        let mut command = super::binary_exec::hidden_command(system.join("wsl.exe"));
        command
            .env_clear()
            .env("SystemRoot", root)
            .env("WINDIR", root)
            .current_dir(&system)
            .args(["-d", distro, "--exec"])
            .args(args);
        let output = super::binary_exec::run_command_with_output_limit(
            command,
            Duration::from_secs(10),
            4096,
        )
        .map_err(|_| "Cannot verify WSL MCP interop.".to_owned())?;
        if !output.status.success() {
            return Err("Cannot verify WSL MCP interop.".to_owned());
        }
        Ok(output.stdout)
    };
    let path = String::from_utf8(run(&["/usr/bin/wslpath", "-a", "-u", relay])?)
        .map_err(|_| "Invalid WSL MCP relay path.".to_owned())?;
    let path = path.trim_end_matches(['\r', '\n']);
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .skip(1)
            .any(|part| matches!(part, "" | "." | ".."))
        || !path.to_ascii_lowercase().ends_with(".exe")
    {
        return Err("Invalid WSL MCP relay path.".to_owned());
    }
    let hello: Value = serde_json::from_slice(&run(&[path, "--hello"])?)
        .map_err(|_| "Invalid WSL MCP relay identity.".to_owned())?;
    if hello["helper"] != "poracode-mcp-relay"
        || hello["platform"] != "win32"
        || hello["relayConfigVersion"] != 1
        || hello["scopedLaunch"] != true
        || hello["httpRelay"] != true
        || hello["arch"]
            != if cfg!(target_arch = "aarch64") {
                "arm64"
            } else {
                "x64"
            }
    {
        return Err("Invalid WSL MCP relay identity.".to_owned());
    }
    Ok(path.to_owned())
}

#[cfg(any(windows, test))]
fn prepare_with_relay(
    relay: &str,
    builtins: &[McpServer],
    files: &mut Vec<PrivateMcpFile>,
) -> Result<(Option<Value>, BTreeMap<String, String>), String> {
    let mut names = HashSet::new();
    let mut config = serde_json::Map::new();
    let mut staged = Vec::new();
    let scope = Uuid::new_v4().simple().to_string();
    for server in builtins {
        let (name, url, token) = super::providers::builtin_mcp_http(server)?;
        if !names.insert(name) {
            return Err("Conflicting built-in MCP server names.".to_owned());
        }
        let timeout_secs = super::providers::builtin_mcp_timeout_ms(name) / 1000;
        let envelope = json!({
            "version": 3,
            "server": {
                "name": name,
                "timeoutMs": timeout_secs * 1000,
                "transport": {
                    "type": "http",
                    "url": url,
                    "headers": {"Authorization": format!("Bearer {token}")}
                }
            },
            "disabledTools": []
        });
        let encoded = URL_SAFE_NO_PAD.encode(envelope.to_string());
        if encoded.len() > 1024 * 1024 {
            return Err("MCP relay configuration exceeds the 1 MiB launch limit.".to_owned());
        }
        let file = PrivateMcpFile::stage(encoded.as_bytes())?;
        let path = file.path().to_str().ok_or("Invalid private MCP path.")?;
        let mut entry = json!({
            "command": relay,
            "args": ["--launch-file", path],
            "tool_timeout_sec": timeout_secs,
            "startup_timeout_sec": 30
        });
        if super::providers::builtin_mcp_is_approved(name) {
            entry["default_tools_approval_mode"] = json!("approve");
        }
        config.insert(
            format!("mcp_servers.poracode_{name}_{}", &scope[..16]),
            entry,
        );
        staged.push(file);
    }
    files.extend(staged);
    Ok((
        (!config.is_empty()).then_some(Value::Object(config)),
        BTreeMap::new(),
    ))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use poracode_supervisor::acp_client::HttpHeader;

    fn server(name: &str, url: &str) -> McpServer {
        McpServer::Http {
            name: name.to_owned(),
            url: url.to_owned(),
            headers: vec![HttpHeader {
                name: "Authorization".to_owned(),
                value: "Bearer fixture-token".to_owned(),
            }],
        }
    }

    #[test]
    fn built_in_servers_become_relayed_stdio_servers() {
        let builtins = [
            server("poracode", "http://127.0.0.1:4001/mcp"),
            server("crossagents", "http://127.0.0.1:4002/mcp"),
        ];
        let mut servers = with_builtins(&builtins, &[]);
        assert_eq!(servers[1].timeout_ms, 600_000);
        let mut files = Vec::new();
        prepare_users_with_relay(
            Some("/mnt/c/relay.exe"),
            None,
            &mut servers,
            &mut files,
            false,
            "/home/test",
        )
        .expect("relay built-ins");
        assert_eq!(files.len(), 2);
        for (server, file) in servers.iter().zip(&files) {
            let UserMcpTransport::Stdio { command, args, .. } = &server.transport else {
                panic!("{} is not a stdio server", server.name);
            };
            assert_eq!(command, "/mnt/c/relay.exe");
            assert_eq!(args[0], "--launch-file");
            assert_eq!(args[1], file.path().to_string_lossy());
            assert!(!args.iter().any(|arg| arg.contains("fixture-token")));
        }
    }

    #[test]
    fn saved_servers_use_private_launch_files_and_preserve_linux_stdio() {
        let saved = |name: &str, transport| UserMcpServer {
            id: name.to_owned(),
            name: name.to_owned(),
            timeout_ms: 5000,
            approval_mode: None,
            disabled_tools: vec!["write".to_owned()],
            transport,
        };
        let headers = BTreeMap::from([("Authorization".to_owned(), "Bearer fixture".to_owned())]);
        let mut servers = vec![
            saved(
                "http",
                UserMcpTransport::Http {
                    url: "https://example.test/mcp".to_owned(),
                    headers: headers.clone(),
                },
            ),
            saved(
                "sse",
                UserMcpTransport::Sse {
                    url: "https://example.test/sse".to_owned(),
                    headers,
                },
            ),
            UserMcpServer {
                id: "local".to_owned(),
                name: "local".to_owned(),
                timeout_ms: 5000,
                approval_mode: None,
                disabled_tools: Vec::new(),
                transport: UserMcpTransport::Stdio {
                    command: "/usr/bin/tool".to_owned(),
                    args: vec!["--stdio".to_owned()],
                    env: BTreeMap::new(),
                    cwd: Some("/home/test".to_owned()),
                },
            },
        ];
        let mut files = Vec::new();
        prepare_users_with_relay(
            Some("/mnt/c/relay.exe"),
            None,
            &mut servers,
            &mut files,
            false,
            "/home/test",
        )
        .expect("stage saved servers");
        assert_eq!(files.len(), 2);
        for (index, file) in files.iter().enumerate() {
            assert!(matches!(
                &servers[index].transport,
                UserMcpTransport::Stdio { .. }
            ));
            if let UserMcpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } = &servers[index].transport
            {
                assert_eq!(command, "/mnt/c/relay.exe");
                assert_eq!(args[0], "--launch-file");
                assert_eq!(args[1], file.path().to_str().expect("path"));
                assert!(
                    env.is_empty() && cwd.is_none() && servers[index].disabled_tools.is_empty()
                );
            }
            let bytes = std::fs::read(file.path()).expect("read launch file");
            let decoded = URL_SAFE_NO_PAD.decode(bytes).expect("decode launch file");
            let envelope: Value = serde_json::from_slice(&decoded).expect("parse launch file");
            assert_eq!(envelope["disabledTools"], json!(["write"]));
            if index == 0 {
                assert_eq!(envelope["kind"], "httpRelay");
                assert_eq!(envelope["headers"]["Authorization"], "Bearer fixture");
            } else {
                assert_eq!(envelope["version"], 3);
                assert_eq!(
                    envelope["server"]["transport"]["headers"]["Authorization"],
                    "Bearer fixture"
                );
            }
        }
        assert!(
            matches!(&servers[2].transport, UserMcpTransport::Stdio { command, .. } if command == "/usr/bin/tool")
        );
    }

    #[test]
    fn restricted_stdio_runs_in_wsl_with_secrets_only_in_private_configuration() {
        let mut servers = vec![UserMcpServer {
            id: "local".to_owned(),
            name: "local".to_owned(),
            timeout_ms: 5000,
            approval_mode: None,
            disabled_tools: vec!["write".to_owned()],
            transport: UserMcpTransport::Stdio {
                command: "/usr/bin/tool".to_owned(),
                args: vec!["secret ' argument".to_owned()],
                env: BTreeMap::from([("API_KEY".to_owned(), "value'\n$(bad)".to_owned())]),
                cwd: Some("/home/test work".to_owned()),
            },
        }];
        let mut files = Vec::new();
        prepare_users_with_relay(
            Some("/mnt/c/relay.exe"),
            Some(("Ubuntu", r"C:\Windows\System32\wsl.exe")),
            &mut servers,
            &mut files,
            false,
            "/home/default",
        )
        .expect("stage restricted stdio");
        assert_eq!(files.len(), 1);
        let encoded = std::fs::read(files[0].path()).expect("read launch file");
        let envelope: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(encoded).expect("decode"))
                .expect("parse");
        let transport = &envelope["server"]["transport"];
        assert_eq!(envelope["version"], 3);
        assert_eq!(envelope["disabledTools"], json!(["write"]));
        assert_eq!(transport["command"], r"C:\Windows\System32\wsl.exe");
        let args = transport["args"].as_array().expect("arguments");
        assert!(
            !args
                .iter()
                .any(|arg| arg.as_str().is_some_and(|arg| arg.contains("secret")))
        );
        let script = args[5].as_str().expect("script");
        assert!(!script.contains("eval"));
        assert!(!script.contains("secret"));
        assert!(!script.contains("/usr/bin/tool"));
        assert!(!script.contains("/home/test work"));
        assert!(!script.contains("$(bad)"));
        assert!(!script.contains("API_KEY"));
        assert!(script.contains("export "));
        assert!(script.contains("unset PORACODE_WSL_MCP_V0"));
        let env = &transport["env"];
        assert_eq!(env["PORACODE_WSL_MCP_V0"], "x/home/test work");
        assert_eq!(env["PORACODE_WSL_MCP_V1"], "x/usr/bin/tool");
        assert_eq!(env["PORACODE_WSL_MCP_V2"], "xsecret ' argument");
        assert_eq!(env["PORACODE_WSL_MCP_V3"], "xAPI_KEY");
        assert_eq!(env["PORACODE_WSL_MCP_V4"], "xvalue'\n$(bad)");
        assert_eq!(
            env["WSLENV"],
            "PORACODE_WSL_MCP_V0/u:PORACODE_WSL_MCP_V1/u:PORACODE_WSL_MCP_V2/u:PORACODE_WSL_MCP_V3/u:PORACODE_WSL_MCP_V4/u"
        );
        assert!(servers[0].disabled_tools.is_empty());
        #[cfg(unix)]
        {
            let mut probe = std::process::Command::new("/bin/sh");
            probe.env_clear().env("HOME", "/tmp").args(["-c", script]);
            for (key, value) in env.as_object().expect("environment") {
                probe.env(key, value.as_str().expect("environment string"));
            }
            let output = probe
                .env("PORACODE_WSL_MCP_V0", "x/tmp")
                .env("PORACODE_WSL_MCP_V1", "x/usr/bin/printenv")
                .env("PORACODE_WSL_MCP_V2", "xAPI_KEY")
                .output()
                .expect("run shell fixture");
            assert!(output.status.success());
            assert_eq!(output.stdout, b"value'\n$(bad)\n");
        }
    }

    #[test]
    fn forced_stdio_uses_default_linux_cwd_and_preserves_empty_arguments() {
        let mut servers = vec![UserMcpServer {
            id: "local".to_owned(),
            name: "local".to_owned(),
            timeout_ms: 5000,
            approval_mode: None,
            disabled_tools: Vec::new(),
            transport: UserMcpTransport::Stdio {
                command: "tool".to_owned(),
                args: vec![String::new()],
                env: BTreeMap::new(),
                cwd: None,
            },
        }];
        let mut files = Vec::new();
        prepare_users_with_relay(
            Some("/mnt/c/relay.exe"),
            Some(("Ubuntu", r"C:\Windows\System32\wsl.exe")),
            &mut servers,
            &mut files,
            true,
            "/home/default",
        )
        .expect("stage forced stdio");
        let encoded = std::fs::read(files[0].path()).expect("read launch file");
        let envelope: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(encoded).expect("decode"))
                .expect("parse");
        let env = &envelope["server"]["transport"]["env"];
        assert_eq!(env["PORACODE_WSL_MCP_V0"], "x/home/default");
        assert_eq!(env["PORACODE_WSL_MCP_V1"], "xtool");
        assert_eq!(env["PORACODE_WSL_MCP_V2"], "x");
    }

    #[test]
    fn rejects_host_stdio_and_unenforceable_restrictions() {
        for (command, cwd, restricted) in [
            (r"C:\tools\server.exe", None, false),
            ("/mnt/c/tools/server", None, false),
            ("server.exe", None, false),
            ("/usr/bin/server.cmd", None, false),
            ("server.bat", None, false),
            ("/usr/bin/server:stream", None, false),
            ("tool", Some(r"C:\work"), false),
            ("tool", None, true),
        ] {
            let mut servers = vec![UserMcpServer {
                id: "fixture".to_owned(),
                name: "fixture".to_owned(),
                timeout_ms: 5000,
                approval_mode: None,
                disabled_tools: if restricted {
                    vec!["write".to_owned()]
                } else {
                    Vec::new()
                },
                transport: UserMcpTransport::Stdio {
                    command: command.to_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    cwd: cwd.map(str::to_owned),
                },
            }];
            let mut files = Vec::new();
            assert!(
                prepare_users_with_relay(None, None, &mut servers, &mut files, false, "/home/test")
                    .is_err()
            );
            assert!(files.is_empty());
        }
    }

    #[test]
    fn staged_grants_are_independent_across_reissue() {
        let stage = |token: &str| {
            let mut grant = server("crossagents", "http://127.0.0.1:1236/mcp");
            if let McpServer::Http { headers, .. } = &mut grant {
                headers[0].value = format!("Bearer {token}");
            }
            let mut files = Vec::new();
            prepare_with_relay("/mnt/c/relay.exe", &[grant], &mut files).expect("stage grant");
            files
        };
        let first = stage("first");
        let next = stage("next");
        let old_path = first[0].path().to_owned();
        let new_path = next[0].path().to_owned();
        assert_ne!(old_path, new_path);
        let encoded = std::fs::read(&new_path).expect("read fresh grant");
        let decoded = URL_SAFE_NO_PAD.decode(encoded).expect("decode fresh grant");
        let envelope: Value = serde_json::from_slice(&decoded).expect("parse fresh grant");
        assert_eq!(
            envelope["server"]["transport"]["headers"]["Authorization"],
            "Bearer next"
        );
        drop(first);
        assert!(!old_path.exists());
        assert!(new_path.exists());
        drop(next);
        assert!(!new_path.exists());
    }

    #[test]
    fn stages_only_scoped_local_grants() {
        let mut files = Vec::new();
        let (config, env) = prepare_with_relay(
            "/mnt/c/relay.exe",
            &[
                server("browser", "http://127.0.0.1:1234/mcp"),
                server("computer_use", "http://127.0.0.1:1235/mcp"),
            ],
            &mut files,
        )
        .expect("stage grants");
        let config = config.expect("config").to_string();
        assert!(!config.contains("fixture-token"));
        assert!(env.is_empty());
        assert_eq!(files.len(), 2);
        let paths: Vec<_> = files.iter().map(|file| file.path().to_owned()).collect();
        for path in &paths {
            let encoded = std::fs::read(path).expect("read launch file");
            let decoded = URL_SAFE_NO_PAD.decode(encoded).expect("decode launch file");
            let envelope: Value = serde_json::from_slice(&decoded).expect("parse launch file");
            assert_eq!(envelope["version"], 3);
            assert_eq!(
                envelope["server"]["transport"]["headers"]["Authorization"],
                "Bearer fixture-token"
            );
            assert!(config.contains(path.to_str().expect("path").replace('\\', "\\\\").as_str()));
        }
        drop(files);
        assert!(paths.iter().all(|path| !path.exists()));
    }

    #[test]
    fn crossagent_wait_uses_the_same_timeout_in_codex_and_the_relay() {
        let mut files = Vec::new();
        let (config, env) = prepare_with_relay(
            "/mnt/c/relay.exe",
            &[server("crossagents", "http://127.0.0.1:1236/mcp")],
            &mut files,
        )
        .expect("stage");
        assert!(env.is_empty());
        let config = config.expect("configuration");
        let entry = config
            .as_object()
            .expect("map")
            .values()
            .next()
            .expect("server");
        assert_eq!(entry["tool_timeout_sec"], 600);
        assert_eq!(entry["default_tools_approval_mode"], "approve");
        assert_eq!(entry["startup_timeout_sec"], 30);
        let encoded = std::fs::read(files[0].path()).expect("read");
        let envelope: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(encoded).expect("decode"))
                .expect("parse");
        assert_eq!(envelope["server"]["timeoutMs"], 600_000);
    }

    #[test]
    fn wsl_waits_for_slow_app_controls_calls() {
        let builtins = [server("poracode", "http://127.0.0.1:1236/mcp")];
        let (config, _) =
            prepare_with_relay("/mnt/c/relay.exe", &builtins, &mut Vec::new()).expect("stage");
        let config = config.expect("configuration");
        for entry in config.as_object().expect("map").values() {
            assert_eq!(entry["tool_timeout_sec"], 1_860);
            assert!(entry.get("default_tools_approval_mode").is_none());
        }
        assert_eq!(with_builtins(&builtins, &[])[0].timeout_ms, 1_860_000);
    }

    #[test]
    fn rejects_nonlocal_and_duplicate_grants_without_retaining_files() {
        for servers in [
            vec![server("browser", "http://example.test/mcp")],
            vec![
                server("browser", "http://127.0.0.1:1234/mcp"),
                server("browser", "http://127.0.0.1:1235/mcp"),
            ],
        ] {
            let mut files = Vec::new();
            assert!(prepare_with_relay("/mnt/c/relay.exe", &servers, &mut files).is_err());
            assert!(files.is_empty());
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_server_the_host_connects_to_runs_inside_the_distribution() {
        let transport = UserMcpTransport::Stdio {
            command: "server".to_owned(),
            args: vec!["--serve".to_owned()],
            env: BTreeMap::from([("API_TOKEN".to_owned(), "fixture-secret".to_owned())]),
            cwd: None,
        };
        let Some(UserMcpTransport::Stdio {
            command, args, env, ..
        }) = stdio_in_distro("Ubuntu", &transport, "/work")
        else {
            panic!("not wrapped");
        };
        assert!(command.ends_with("wsl.exe"));
        assert_eq!(args[..3], ["-d", "Ubuntu", "--exec"]);
        assert!(!args.join(" ").contains("fixture-secret"));
        assert!(env.values().any(|value| value == "xfixture-secret"));
        assert!(env["WSLENV"].contains("PORACODE_WSL_MCP_V0/u"));
        let windows_only = UserMcpTransport::Stdio {
            command: "server.exe".to_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        };
        assert!(stdio_in_distro("Ubuntu", &windows_only, "/work").is_none());
    }
}
