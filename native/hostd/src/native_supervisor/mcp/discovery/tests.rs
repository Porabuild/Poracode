use super::*;

#[test]
fn toml_configs_keep_multiline_args_inline_tables_and_escapes() {
    let servers = parse_toml_mcp_servers(
        "codex",
        "config.toml",
        r#"
[mcp_servers.tool]
command = "C:\\tools\\x.exe"
args = [
  "a,b", # a comment
  '--flag',
]
env = { MODE = "x" }
tool_timeout_sec = 90

[mcp_servers.secret]
command = "tool"
env = { API_KEY = "not-imported" }

[mcp_servers.remote]
url = "https://example.test/mcp"
http_headers = { "X-Team" = "docs" }

[mcp_servers.broken]
command = "tool"
args = [1]
"#,
    );
    let server = |name: &str| servers.iter().find(|server| server["name"] == name);
    let tool = server("tool").expect("tool");
    assert_eq!(tool["transport"]["command"], r"C:\tools\x.exe");
    assert_eq!(tool["transport"]["args"], json!(["a,b", "--flag"]));
    assert_eq!(tool["transport"]["env"], json!({"MODE": "x"}));
    assert_eq!(tool["timeoutMs"], 90_000);
    let secret = server("secret").expect("secret");
    assert_eq!(secret["unsupportedReason"], "sensitive-values");
    assert_eq!(secret["transport"]["env"], json!({}));
    let remote = server("remote").expect("remote");
    assert_eq!(remote["transport"]["headers"], json!({"X-Team": "docs"}));
    assert!(server("broken").is_none());
}

fn write(root: &Path, file: &str, text: &str) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().expect("parent")).expect("create directory");
    fs::write(path, text).expect("write config");
}

fn names(groups: &[Value], provider: &str) -> Vec<String> {
    groups
        .iter()
        .filter(|group| group["providerId"] == provider)
        .flat_map(|group| group["servers"].as_array().expect("servers"))
        .map(|server| server["name"].as_str().expect("name").to_owned())
        .collect()
}

#[test]
fn a_projects_own_servers_are_found_in_the_users_home() {
    let dir = tempfile::tempdir().expect("tempdir");
    write(
        dir.path(),
        ".claude.json",
        r#"{"projects":{"c:/Work/Café/":{"mcpServers":{"claude-local":{"command":"a"}}},
            "/home/me/app":{"mcpServers":{"claude-wsl":{"command":"b"}}}}}"#,
    );
    write(
        dir.path(),
        ".commandcode/projects/c-work-café/mcp.json",
        r#"{"mcpServers":{"command-local":{"command":"c"}}}"#,
    );
    let project = Root::host(dir.path().join("project"));

    let home = Root::host(dir.path().to_path_buf());
    let windows = json!({"kind":"windows","path":r"C:\work\café"});
    let groups = discover_workspace_mcp_groups(&windows, &project, Some(&home));
    assert_eq!(names(&groups, "claude"), ["claude-local"]);
    assert_eq!(names(&groups, "commandcode"), ["command-local"]);

    let home = Root::wsl(dir.path().to_path_buf(), "/home/me");
    let wsl = json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/home/me/app"});
    let groups = discover_workspace_mcp_groups(&wsl, &project, Some(&home));
    assert_eq!(names(&groups, "claude"), ["claude-wsl"]);
    assert_eq!(groups[0]["sourcePath"], "/home/me/.claude.json");
}

#[test]
fn moved_configuration_directories_are_followed_and_app_entries_skipped() {
    let dir = tempfile::tempdir().expect("tempdir");
    write(
        dir.path(),
        "gemini/.gemini/settings.json",
        r#"{"mcpServers":{"moved-gemini":{"command":"a"}}}"#,
    );
    write(
        dir.path(),
        "xdg/opencode/opencode.json",
        r#"{"mcp":{"mine":{"command":["x","-y"]},"Poracode_Browser":{"command":["x"]},
            "written":{"command":["x"]},"computer_use":{"command":["x"]}}}"#,
    );
    write(
        dir.path(),
        "xdg/opencode/.poracode-managed-mcp.json",
        r#"["Written"]"#,
    );
    let env = |name: &str| match name {
        "GEMINI_CLI_HOME" => Some(dir.path().join("gemini").display().to_string()),
        "XDG_CONFIG_HOME" => Some(dir.path().join("xdg").display().to_string()),
        _ => None,
    };
    let groups = discover_user_mcp_groups(&Root::host(dir.path().join("home")), &env);
    assert_eq!(names(&groups, "gemini"), ["moved-gemini"]);
    assert_eq!(names(&groups, "opencode"), ["mine"]);
}
