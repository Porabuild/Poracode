use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use url::Url;

use super::skills_plugins::TrustedPluginMcp;
use super::user_mcp::{UserMcpServer, UserMcpTransport};

#[derive(Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
enum PluginTransport {
    #[serde(rename = "stdio")]
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
        cwd: Option<String>,
    },
    #[serde(rename = "streamable-http")]
    Http {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
    #[serde(rename = "sse")]
    Sse {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

/// Whether a package's server declaration is one a launch could start.
pub(super) fn valid_declaration(entry: &serde_json::Value) -> bool {
    match PluginTransport::deserialize(entry) {
        Ok(PluginTransport::Stdio {
            command, env, cwd, ..
        }) => {
            !command.is_empty()
                && env.keys().all(|key| !key.is_empty())
                && cwd.is_none_or(|cwd| !cwd.is_empty())
        }
        Ok(PluginTransport::Http { url, headers } | PluginTransport::Sse { url, headers }) => {
            valid_remote(&url, &headers)
        }
        Err(_) => false,
    }
}

fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn expand(value: &str, root: &Path, data: &Path) -> String {
    let mut result = String::new();
    let mut rest = value;
    while let Some(index) = rest.find("${") {
        result.push_str(&rest[..index]);
        rest = &rest[index..];
        if let Some(tail) = rest.strip_prefix("${PLUGIN_ROOT}") {
            result.push_str(&root.to_string_lossy());
            rest = tail;
        } else if let Some(tail) = rest.strip_prefix("${PLUGIN_DATA}") {
            result.push_str(&data.to_string_lossy());
            rest = tail;
        } else {
            result.push('$');
            rest = &rest[1..];
        }
    }
    result.push_str(rest);
    result
}

fn real_path(path: &Path) -> Option<PathBuf> {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return None;
                }
            }
            _ => normalized.push(component.as_os_str()),
        }
    }
    if !normalized.is_absolute() {
        return None;
    }
    let mut missing: Vec<OsString> = Vec::new();
    loop {
        match fs::symlink_metadata(&normalized) {
            Ok(_) => {
                let mut resolved = fs::canonicalize(&normalized).ok()?;
                for part in missing.iter().rev() {
                    resolved.push(part);
                }
                return Some(resolved);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                missing.push(normalized.file_name()?.to_owned());
                normalized.pop();
            }
            Err(_) => return None,
        }
    }
}

fn inside(root: &Path, path: &Path) -> bool {
    match (real_path(root), real_path(path)) {
        (Some(root), Some(path)) => path.starts_with(root),
        _ => false,
    }
}

fn valid_remote(url: &str, headers: &BTreeMap<String, String>) -> bool {
    let Ok(url) = Url::parse(url.trim()) else {
        return false;
    };
    let allowed = match url.scheme() {
        "https" => url.host_str().is_some(),
        "http" => url.host_str().is_some_and(|host| {
            let host = host.to_ascii_lowercase();
            host == "localhost"
                || host.ends_with(".localhost")
                || host == "[::1]"
                || host
                    .parse::<std::net::Ipv4Addr>()
                    .is_ok_and(|ip| ip.is_loopback())
        }),
        _ => false,
    };
    let mut names = HashSet::new();
    allowed
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && headers.iter().all(|(name, value)| {
            !name.is_empty()
                && names.insert(name.to_ascii_lowercase())
                && name.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_|~".contains(&b) || b == 0x60
                })
                && !value.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n')
        })
}

fn transport(entry: PluginTransport, root: &Path, data: &Path) -> Option<UserMcpTransport> {
    match entry {
        PluginTransport::Stdio {
            command,
            args,
            mut env,
            cwd,
        } => {
            if command.is_empty() || command.contains('\0') {
                return None;
            }
            let command = if let Some(relative) = command
                .strip_prefix("./")
                .or_else(|| command.strip_prefix(".\\"))
            {
                let path = root.join(relative.replace('\\', "/"));
                if !inside(root, &path) {
                    return None;
                }
                real_path(&path)?.to_string_lossy().into_owned()
            } else {
                if command.contains(['/', '\\', ':']) || command == "." || command == ".." {
                    return None;
                }
                command
            };
            let cwd = match cwd {
                Some(cwd) => {
                    let expanded = expand(&cwd, root, data);
                    if expanded.is_empty() || expanded.contains('\0') {
                        return None;
                    }
                    let path = Path::new(&expanded);
                    let path = if path.is_absolute() {
                        path.to_owned()
                    } else {
                        root.join(path)
                    };
                    if !inside(root, &path) && !inside(data, &path) {
                        return None;
                    }
                    real_path(&path)?
                }
                None => root.to_owned(),
            };
            if args.iter().any(|arg| arg.contains('\0'))
                || env.iter().any(|(key, value)| {
                    key.is_empty() || key.contains(['=', '\0']) || value.contains('\0')
                })
            {
                return None;
            }
            for value in env.values_mut() {
                *value = expand(value, root, data);
            }
            env.retain(|key, _| {
                !key.eq_ignore_ascii_case("PLUGIN_ROOT") && !key.eq_ignore_ascii_case("PLUGIN_DATA")
            });
            env.insert("PLUGIN_ROOT".into(), root.to_string_lossy().into_owned());
            env.insert("PLUGIN_DATA".into(), data.to_string_lossy().into_owned());
            Some(UserMcpTransport::Stdio {
                command,
                args: args.iter().map(|arg| expand(arg, root, data)).collect(),
                env,
                cwd: Some(cwd.to_string_lossy().into_owned()),
            })
        }
        PluginTransport::Http { url, headers } => {
            valid_remote(&url, &headers).then(|| UserMcpTransport::Http {
                url: url.trim().to_owned(),
                headers,
            })
        }
        PluginTransport::Sse { url, headers } => {
            valid_remote(&url, &headers).then(|| UserMcpTransport::Sse {
                url: url.trim().to_owned(),
                headers,
            })
        }
    }
}

pub(super) fn resolve(
    contributions: &[TrustedPluginMcp],
    plugin_data_root: &Path,
    project_kind: &str,
    user_servers: &mut Vec<UserMcpServer>,
) -> Result<(), String> {
    if !plugin_data_root.is_absolute() {
        return Err("Invalid plugin data directory.".to_owned());
    }
    let mut names: HashSet<String> = user_servers
        .iter()
        .map(|s| s.name.to_ascii_lowercase())
        .collect();
    for contribution in contributions {
        let plugin = &contribution.plugin_name;
        if !valid_name(plugin)
            || !valid_name(&contribution.name)
            || [
                "browser",
                "crossagents",
                "chrome",
                "computer_use",
                "poracode",
            ]
            .iter()
            .any(|name| contribution.name.eq_ignore_ascii_case(name))
        {
            continue;
        }
        let Some(server_name) = contribution.name.strip_prefix(&format!("{plugin}.")) else {
            continue;
        };
        if !valid_name(server_name) || names.contains(&contribution.name.to_ascii_lowercase()) {
            continue;
        }
        let Ok(entry) = serde_json::from_value::<PluginTransport>(contribution.entry.clone())
        else {
            continue;
        };
        let is_stdio = matches!(entry, PluginTransport::Stdio { .. });
        if is_stdio && project_kind == "wsl" {
            continue;
        }
        let data = plugin_data_root.join(plugin);
        if is_stdio
            && (fs::create_dir_all(plugin_data_root).is_err()
                || !inside(plugin_data_root, &data)
                || fs::create_dir_all(&data).is_err()
                || !inside(plugin_data_root, &data))
        {
            continue;
        }
        let Some(transport) = transport(entry, &contribution.root, &data) else {
            continue;
        };
        names.insert(contribution.name.to_ascii_lowercase());
        user_servers.push(UserMcpServer {
            id: format!("plugin:{plugin}:{server_name}"),
            name: contribution.name.clone(),
            timeout_ms: 30_000,
            disabled_tools: Vec::new(),
            approval_mode: None,
            transport,
        });
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    fn contribution(root: &Path, name: &str, entry: serde_json::Value) -> TrustedPluginMcp {
        TrustedPluginMcp {
            plugin_name: "sample".into(),
            root: root.to_owned(),
            name: format!("sample.{name}"),
            entry,
        }
    }

    #[test]
    fn resolves_scoped_transports_and_preserves_user_precedence() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("package");
        fs::create_dir(&root).expect("package");
        let root = fs::canonicalize(root).expect("canonical package");
        let data = temp.path().join("data");
        let root_var = char::from(36).to_string() + "{PLUGIN_ROOT}";
        let data_var = char::from(36).to_string() + "{PLUGIN_DATA}";
        let contributions = vec![
            contribution(
                &root,
                "local",
                json!({
                    "type":"stdio","command":"./bin/server","args":[root_var, data_var],
                    "env":{"PLUGIN_ROOT":"override","VALUE":data_var},"cwd":data_var
                }),
            ),
            contribution(
                &root,
                "remote",
                json!({
                    "type":"streamable-http","url":"https://tools.example/mcp","headers":{"X-Root":root_var}
                }),
            ),
            contribution(&root, "bad", json!({"type":"stdio","command":"../outside"})),
        ];
        let mut servers = vec![UserMcpServer {
            id: "user".into(),
            name: "SAMPLE.REMOTE".into(),
            timeout_ms: 30_000,
            disabled_tools: vec![],
            approval_mode: None,
            transport: UserMcpTransport::Http {
                url: "https://user.example/mcp".into(),
                headers: BTreeMap::new(),
            },
        }];
        resolve(&contributions, &data, "windows", &mut servers).expect("resolve");
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[1].id, "plugin:sample:local");
        let UserMcpTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } = &servers[1].transport
        else {
            panic!("expected stdio");
        };
        let data_path = data.join("sample");
        assert_eq!(
            command,
            &real_path(&root.join("bin/server"))
                .expect("command")
                .to_string_lossy()
        );
        assert_eq!(args[0], root.to_string_lossy());
        assert_eq!(args[1], data_path.to_string_lossy());
        assert_eq!(env["PLUGIN_ROOT"], root.to_string_lossy());
        assert_eq!(env["VALUE"], data_path.to_string_lossy());
        assert_eq!(
            cwd.as_deref(),
            Some(real_path(&data_path).expect("data").to_str().expect("utf8"))
        );
    }

    #[test]
    fn rejects_unsafe_paths_and_urls_and_skips_wsl_stdio() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = fs::canonicalize(temp.path()).expect("root");
        let data = root.join("data");
        let contributions = vec![
            contribution(
                &root,
                "escape",
                json!({"type":"stdio","command":"./../outside"}),
            ),
            contribution(
                &root,
                "cwd",
                json!({"type":"stdio","command":"server","cwd":"../outside"}),
            ),
            contribution(&root, "local", json!({"type":"stdio","command":"server"})),
            contribution(
                &root,
                "insecure",
                json!({"type":"sse","url":"http://example.com/mcp"}),
            ),
            contribution(
                &root,
                "remote",
                json!({"type":"sse","url":"http://127.0.0.1/mcp"}),
            ),
        ];
        let mut servers = Vec::new();
        resolve(&contributions, &data, "wsl", &mut servers).expect("resolve");
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "sample.remote");
        assert!(!data.exists());
        resolve(&contributions[..2], &data, "windows", &mut servers).expect("resolve");
        assert_eq!(servers.len(), 1);
    }

    #[test]
    #[cfg(unix)]
    fn rejects_symlinks_outside_package() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("package");
        let outside = temp.path().join("outside");
        fs::create_dir(&root).expect("package");
        fs::create_dir(&outside).expect("outside");
        symlink(&outside, root.join("escape")).expect("symlink");
        let contributions = vec![
            contribution(
                &root,
                "command",
                json!({"type":"stdio","command":"./escape/server"}),
            ),
            contribution(
                &root,
                "cwd",
                json!({"type":"stdio","command":"server","cwd":"escape"}),
            ),
        ];
        let mut servers = Vec::new();
        resolve(
            &contributions,
            &temp.path().join("data"),
            "linux",
            &mut servers,
        )
        .expect("resolve");
        assert!(servers.is_empty());
    }
}
