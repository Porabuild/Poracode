use std::collections::{BTreeMap, BTreeSet};

use poracode_supervisor::acp_client::McpServer;
use serde_json::Value;

use super::private_mcp::PrivateMcpFile;
use super::user_mcp::{UserMcpServer, UserMcpTransport};

pub(super) fn prepare(
    servers: &mut [UserMcpServer],
    builtins: &[McpServer],
    files: &mut Vec<PrivateMcpFile>,
    own: Option<&BTreeSet<String>>,
) -> Result<(Vec<String>, BTreeMap<String, String>), String> {
    let relay = if servers.is_empty() {
        None
    } else {
        Some(super::mcp::launch_relay_path()?)
    };
    prepare_with_relay(servers, builtins, relay.as_deref(), files, own)
}

fn prepare_with_relay(
    servers: &mut [UserMcpServer],
    builtins: &[McpServer],
    relay: Option<&str>,
    files: &mut Vec<PrivateMcpFile>,
    own: Option<&BTreeSet<String>>,
) -> Result<(Vec<String>, BTreeMap<String, String>), String> {
    for server in servers.iter_mut() {
        let relay = relay.ok_or_else(|| "MCP relay is unavailable.".to_owned())?;
        super::user_mcp::wrap_relay(server, relay);
        let UserMcpTransport::Stdio { args, env, .. } = &mut server.transport else {
            return Err("Invalid MCP relay configuration.".to_owned());
        };
        let value = env
            .values()
            .next()
            .ok_or_else(|| "Invalid MCP relay configuration.".to_owned())?;
        if value.len() > 1024 * 1024 {
            return Err("MCP relay configuration exceeds the 1 MiB launch limit.".to_owned());
        }
        let file = PrivateMcpFile::stage(value.as_bytes())?;
        *args = vec![
            "--launch-file".to_owned(),
            file.path().to_string_lossy().into_owned(),
        ];
        env.clear();
        files.push(file);
    }
    let (users, mut env) = super::providers::codex_user_mcp_config(servers)?;
    let (builtin, builtin_env) =
        super::providers::codex_builtin_mcp_config(builtins, relay, files)?;
    env.extend(builtin_env);
    Ok((overrides([users, builtin], servers, own)?, env))
}

/// Servers that are already stdio servers the CLI can start, as its `-c`
/// overrides.
pub(super) fn prepare_relayed(
    servers: &[UserMcpServer],
    own: Option<&BTreeSet<String>>,
) -> Result<(Vec<String>, BTreeMap<String, String>), String> {
    let (users, env) = super::providers::codex_user_mcp_config(servers)?;
    Ok((overrides([users], servers, own)?, env))
}

fn overrides<const N: usize>(
    configs: [Option<Value>; N],
    servers: &[UserMcpServer],
    own: Option<&BTreeSet<String>>,
) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    for mut config in configs {
        if let Some(own) = own {
            super::providers::use_codex_names(&mut config, servers, own);
        }
        let Some(config) = config else {
            continue;
        };
        let entries = config
            .as_object()
            .ok_or_else(|| "Invalid MCP configuration.".to_owned())?;
        for (key, entry) in entries {
            let fields = entry
                .as_object()
                .ok_or_else(|| "Invalid MCP configuration.".to_owned())?;
            for (field, value) in fields {
                let encoded = match field.as_str() {
                    "command"
                    | "args"
                    | "cwd"
                    | "url"
                    | "bearer_token_env_var"
                    | "tool_timeout_sec"
                    | "startup_timeout_sec"
                    | "default_tools_approval_mode"
                    | "enabled" => value.to_string(),
                    "env" if value.as_object().is_some_and(|map| map.is_empty()) => continue,
                    "env_http_headers" => {
                        let headers = value
                            .as_object()
                            .ok_or_else(|| "Invalid MCP configuration.".to_owned())?;
                        format!(
                            "{{{}}}",
                            headers
                                .iter()
                                .map(|(name, variable)| {
                                    format!("{}={variable}", Value::from(name.clone()))
                                })
                                .collect::<Vec<_>>()
                                .join(",")
                        )
                    }
                    _ => return Err(
                        "This MCP configuration cannot be passed safely to the terminal provider."
                            .to_owned(),
                    ),
                };
                args.push("-c".to_owned());
                args.push(format!("{key}.{field}={encoded}"));
            }
        }
    }
    Ok(args)
}
#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use std::collections::BTreeSet;

    fn server(transport: UserMcpTransport) -> UserMcpServer {
        UserMcpServer {
            id: "id".to_owned(),
            name: "docs".to_owned(),
            timeout_ms: 1201,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport,
        }
    }

    #[test]
    fn only_delegation_tools_run_without_asking() {
        let builtin = |name: &str| McpServer::Http {
            name: name.to_owned(),
            url: "http://127.0.0.1:1234/mcp".to_owned(),
            headers: vec![poracode_supervisor::acp_client::HttpHeader {
                name: "Authorization".to_owned(),
                value: "Bearer token".to_owned(),
            }],
        };
        let (args, _) = prepare_with_relay(
            &mut [],
            &[builtin("crossagents"), builtin("poracode")],
            None,
            &mut Vec::new(),
            None,
        )
        .expect("prepare");
        let approved: Vec<_> = args
            .iter()
            .filter(|arg| arg.contains("default_tools_approval_mode"))
            .collect();
        assert_eq!(approved.len(), 1, "{approved:?}");
        assert!(approved[0].starts_with("mcp_servers.poracode_crossagents_"));
        assert!(approved[0].ends_with(".default_tools_approval_mode=\"approve\""));
    }

    #[test]
    fn custom_headers_and_computer_use_token_are_staged() {
        let server = server(UserMcpTransport::Http {
            url: "https://example.test/mcp".to_owned(),
            headers: BTreeMap::from([
                (
                    "Authorization".to_owned(),
                    "Bearer private-token".to_owned(),
                ),
                ("X-Key".to_owned(), "private-header".to_owned()),
            ]),
        });
        let mut files = Vec::new();
        let (args, env) = prepare_with_relay(
            &mut [server],
            &[McpServer::Http {
                name: "computer_use".to_owned(),
                url: "http://127.0.0.1:1234/mcp".to_owned(),
                headers: vec![poracode_supervisor::acp_client::HttpHeader {
                    name: "Authorization".to_owned(),
                    value: "Bearer private-computer".to_owned(),
                }],
            }],
            Some("/trusted/relay"),
            &mut files,
            None,
        )
        .expect("prepare");
        assert!(args.iter().all(|arg| {
            !["private-token", "private-header", "private-computer"]
                .iter()
                .any(|secret| arg.contains(secret))
        }));
        assert!(
            !env.values()
                .any(|value| value == "private-token" || value == "private-header")
        );
        let encoded = std::fs::read(files[0].path()).expect("read staged config");
        let decoded = URL_SAFE_NO_PAD.decode(encoded).expect("decode config");
        let config: Value = serde_json::from_slice(&decoded).expect("parse config");
        assert_eq!(
            config["server"]["transport"]["headers"]["Authorization"],
            "Bearer private-token"
        );
        assert_eq!(
            config["server"]["transport"]["headers"]["X-Key"],
            "private-header"
        );
        assert!(env.is_empty());
        assert_eq!(files.len(), 2);
        let encoded = std::fs::read(files[1].path()).expect("read computer-use config");
        let decoded = URL_SAFE_NO_PAD
            .decode(encoded)
            .expect("decode computer-use config");
        let config: Value = serde_json::from_slice(&decoded).expect("parse computer-use config");
        assert_eq!(config["version"], 1);
        assert_eq!(config["kind"], "httpRelay");
        assert_eq!(config["url"], "http://127.0.0.1:1234/mcp");
        assert_eq!(
            config["headers"]["Authorization"],
            "Bearer private-computer"
        );
        assert_eq!(config["disabledTools"], serde_json::json!([]));
        assert!(args.iter().any(|arg| arg.contains("tool_timeout_sec=2")));
        let paths: Vec<_> = files.iter().map(|file| file.path().to_path_buf()).collect();
        drop(files);
        assert!(paths.iter().all(|path| !path.exists()));
    }

    #[test]
    fn builtin_credentials_are_scoped_per_server_and_never_in_arguments() {
        let builtins: Vec<_> = [
            ("computer_use", 1234, "private-computer"),
            ("browser", 1235, "private-browser"),
            ("chrome", 1236, "private-chrome"),
        ]
        .into_iter()
        .map(|(name, port, token)| McpServer::Http {
            name: name.to_owned(),
            url: format!("http://127.0.0.1:{port}/mcp"),
            headers: vec![poracode_supervisor::acp_client::HttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {token}"),
            }],
        })
        .collect();
        let mut files = Vec::new();
        let (args, env) =
            prepare_with_relay(&mut [], &builtins, Some("/trusted/relay"), &mut files, None)
                .expect("prepare");
        assert_eq!(files.len(), 1);
        assert!(args.iter().all(|arg| {
            !["private-computer", "private-browser", "private-chrome"]
                .iter()
                .any(|secret| arg.contains(secret))
        }));
        assert_eq!(env.len(), 2);
        let path = files[0].path().to_path_buf();
        let encoded = std::fs::read(&path).expect("read computer-use config");
        let decoded = URL_SAFE_NO_PAD
            .decode(encoded)
            .expect("decode computer-use config");
        let config: Value = serde_json::from_slice(&decoded).expect("parse computer-use config");
        assert_eq!(config["kind"], "httpRelay");
        assert_eq!(config["url"], "http://127.0.0.1:1234/mcp");
        assert_eq!(
            config["headers"]["Authorization"],
            "Bearer private-computer"
        );
        assert!(args.iter().any(|arg| {
            let Some((_, value)) = arg.split_once(".args=") else {
                return false;
            };
            let Ok(values) = serde_json::from_str::<Vec<String>>(value) else {
                return false;
            };
            values.len() == 2
                && values[0] == "--launch-file"
                && std::path::Path::new(&values[1]) == path
        }));
        let mut variables = BTreeSet::new();
        for (port, token) in [(1235, "private-browser"), (1236, "private-chrome")] {
            let url = format!("http://127.0.0.1:{port}/mcp");
            let key = args
                .iter()
                .find_map(|arg| {
                    let (key, value) = arg.split_once(".url=")?;
                    (value == serde_json::to_string(&url).expect("encode URL")).then_some(key)
                })
                .expect("URL override");
            let variable = args
                .iter()
                .find_map(|arg| arg.strip_prefix(&format!("{key}.bearer_token_env_var=")))
                .expect("token variable override");
            let variable: String = serde_json::from_str(variable).expect("decode variable");
            assert!(variables.insert(variable.clone()));
            assert_eq!(env.get(&variable).map(String::as_str), Some(token));
        }
        drop(files);
        assert!(!path.exists());
        let mut files = Vec::new();
        assert!(
            prepare_with_relay(
                &mut [],
                &[builtins[0].clone(), builtins[0].clone()],
                Some("/trusted/relay"),
                &mut files,
                None
            )
            .is_err()
        );
        for endpoint in [
            "http://127.0.0.1:1234/mcp?token=private",
            "http://192.0.2.1:1234/mcp",
        ] {
            let mut invalid = builtins[0].clone();
            if let McpServer::Http { url, .. } = &mut invalid {
                *url = endpoint.to_owned();
            }
            assert!(
                prepare_with_relay(
                    &mut [],
                    &[invalid],
                    Some("/trusted/relay"),
                    &mut files,
                    None
                )
                .is_err()
            );
        }
    }

    #[test]
    fn oversized_relay_config_is_rejected_before_staging() {
        let mut files = Vec::new();
        let mut servers = [server(UserMcpTransport::Stdio {
            command: "fixture".to_owned(),
            args: vec!["x".repeat(800_000)],
            env: BTreeMap::new(),
            cwd: None,
        })];
        let error = prepare_with_relay(&mut servers, &[], Some("/trusted/relay"), &mut files, None)
            .expect_err("oversize");
        assert!(error.contains("1 MiB"));
        assert!(files.is_empty());
    }

    #[test]
    fn relays_custom_servers_using_private_files_until_dropped() {
        let mut restricted = server(UserMcpTransport::Http {
            url: "https://example.test/mcp".to_owned(),
            headers: BTreeMap::new(),
        });
        restricted.name = "restricted".to_owned();
        restricted.disabled_tools.push("write".to_owned());
        let mut sse = server(UserMcpTransport::Sse {
            url: "https://example.test/sse".to_owned(),
            headers: BTreeMap::new(),
        });
        sse.name = "sse".to_owned();
        let mut query = server(UserMcpTransport::Http {
            url: "https://example.test/mcp?token=private-query".to_owned(),
            headers: BTreeMap::new(),
        });
        query.name = "query".to_owned();
        let stdio = server(UserMcpTransport::Stdio {
            command: "npx".to_owned(),
            args: vec!["--api-key=private-argument".to_owned()],
            env: BTreeMap::from([("KEY".to_owned(), "private-env".to_owned())]),
            cwd: Some("/private-directory".to_owned()),
        });
        let mut servers = [stdio, restricted, sse, query];
        let mut files = Vec::new();
        let (args, env) =
            prepare_with_relay(&mut servers, &[], Some("/trusted/relay"), &mut files, None)
                .expect("prepare");
        assert_eq!(files.len(), 4);
        assert!(env.is_empty());
        assert!(args.iter().all(|arg| {
            ![
                "private-query",
                "private-argument",
                "private-env",
                "/private-directory",
            ]
            .iter()
            .any(|secret| arg.contains(secret))
        }));
        assert!(args.iter().all(|arg| !arg.contains(".env_vars=")));
        let paths: Vec<_> = files.iter().map(|file| file.path().to_path_buf()).collect();
        for (server, path) in servers.iter().zip(&paths) {
            let UserMcpTransport::Stdio {
                command,
                args: relay_args,
                env: relay_env,
                cwd,
            } = &server.transport
            else {
                panic!("expected relay");
            };
            assert_eq!(command, "/trusted/relay");
            assert_eq!(relay_args[0], "--launch-file");
            assert_eq!(std::path::Path::new(&relay_args[1]), path);
            assert!(path.exists());
            assert!(relay_env.is_empty());
            assert!(cwd.is_none());
        }
        drop(files);
        assert!(paths.iter().all(|path| !path.exists()));
        assert!(
            prepare_with_relay(
                &mut [server(UserMcpTransport::Sse {
                    url: "https://example.test/sse".to_owned(),
                    headers: BTreeMap::new(),
                })],
                &[],
                None,
                &mut Vec::new(),
                None
            )
            .is_err()
        );
    }
}
