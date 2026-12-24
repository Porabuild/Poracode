#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::*;

fn target(distro: &str, cwd: &str) -> WslTarget {
    WslTarget {
        distro: distro.to_owned(),
        cwd: cwd.to_owned(),
    }
}

fn wsl(distro: &str) -> Value {
    json!({ "kind": "wsl", "distro": distro })
}

fn select(location: &Value, distro: Option<&str>, cwd: &str) -> Result<Option<WslTarget>, String> {
    let config = distro.map_or(
        Value::Null,
        |distro| json!({ "executionEnvironment": wsl(distro) }),
    );
    WslTarget::select(location, &config, cwd)
}

#[test]
fn a_host_side_launch_has_no_distribution() {
    for cwd in ["/home/me", r"C:\work\repo", r"\\server\share"] {
        let location = json!({ "kind": "windows", "path": cwd });
        assert_eq!(select(&location, None, cwd).unwrap(), None);
    }
}

#[test]
fn the_distribution_and_linux_cwd_come_from_any_of_the_three_sources() {
    for (location, distro, cwd, linux) in [
        (wsl("Ubuntu 24.04"), None, "/home/me/a b", "/home/me/a b"),
        (
            Value::Null,
            Some("Ubuntu"),
            r"C:\my project",
            "/mnt/c/my project",
        ),
        (
            Value::Null,
            None,
            r"\\wsl.localhost\Ubuntu\home\me\ü $x",
            "/home/me/ü $x",
        ),
        (Value::Null, None, r"\\wsl$\Ubuntu", "/"),
        (
            wsl("ubuntu"),
            Some("Ubuntu"),
            r"\\WSL.LOCALHOST\UBUNTU\mnt\d\repo",
            "/mnt/d/repo",
        ),
    ] {
        let target = select(&location, distro, cwd).unwrap().unwrap();
        assert_eq!(target.cwd, linux, "{cwd}");
    }
}

#[test]
fn disagreeing_distributions_and_unusable_directories_are_refused() {
    let ubuntu = wsl("Ubuntu");
    assert!(select(&ubuntu, Some("Debian"), "/tmp").is_err());
    assert!(select(&ubuntu, None, r"\\wsl.localhost\Debian\work").is_err());
    for cwd in ["relative", "/home/../tmp", "/tmp\0bad", r"\\server\share"] {
        assert!(select(&ubuntu, None, cwd).is_err(), "{cwd:?}");
    }
    for distro in ["", "../bad", "-d", "a/b"] {
        assert!(select(&wsl(distro), None, "/tmp").is_err(), "{distro:?}");
    }
}

#[test]
fn paths_translate_between_the_host_and_the_distribution() {
    let target = target("Ubuntu", "/home/me/repo");
    for (host, linux) in [
        (r"C:\Users\me\a b\ü.png", "/mnt/c/Users/me/a b/ü.png"),
        (r"\\wsl.localhost\Ubuntu\home\me\f", "/home/me/f"),
        (r"\\wsl$\ubuntu\etc\hosts", "/etc/hosts"),
        ("src/main.rs", "src/main.rs"),
        ("/etc/hosts", "/etc/hosts"),
    ] {
        assert_eq!(target.linux_path(host).unwrap(), linux, "{host}");
    }
    assert!(target.linux_path(r"\\wsl.localhost\Debian\f").is_err());
    assert!(target.linux_path(r"\\server\share\f").is_err());
    for (linux, host) in [
        ("/mnt/c/Users/me/f", r"C:\Users\me\f"),
        ("/home/me/f", r"\\wsl.localhost\Ubuntu\home\me\f"),
        ("src/a", r"\\wsl.localhost\Ubuntu\home\me\repo\src\a"),
        (r"C:\kept", r"C:\kept"),
    ] {
        assert_eq!(target.host_path(linux).unwrap(), host, "{linux}");
    }
}

// Ported from the Node `buildAgentCommand` and `injectWslEnv` tests.
#[test]
fn the_launch_goes_through_the_login_shell_in_the_linux_cwd() {
    let target = target("Ubuntu", "/home/demo/project");
    let args = target.wsl_args(&command_string(AGENT_SCRIPT, &["codex", "--version"]));
    assert_eq!(
        &args[..7],
        [
            "-d",
            "Ubuntu",
            "--cd",
            "/home/demo/project",
            "--exec",
            "/bin/sh",
            "-c"
        ]
    );
    assert!(args[7].contains("getent passwd"));
    assert!(args[7].contains(r#"exec "$shell" -l -i -c "$1""#));
    assert_eq!(args[8], "poracode-wsl");
    assert!(args[9].starts_with("exec /bin/sh -c '"));
    assert!(args[9].ends_with("'poracode-wsl' 'codex' '--version' 0<&8 1>&9 8<&- 9>&-"));
}

#[test]
fn words_are_quoted_for_posix_shells_and_fish() {
    assert_eq!(quote("a b"), "'a b'");
    assert_eq!(quote("it's $HOME `x`"), r"'it'\''s $HOME `x`'");
    assert_eq!(quote(r"a\b"), r"'a'\\'b'");
    assert_eq!(quote(""), "''");
}

#[test]
fn values_are_carried_in_the_environment_and_only_names_in_wslenv() {
    let env = BTreeMap::from([
        ("API_KEY".to_owned(), "private value".to_owned()),
        ("EMPTY".to_owned(), String::new()),
        ("PATH".to_owned(), r"C:\Windows".to_owned()),
        ("WSLENV".to_owned(), "SECRET".to_owned()),
        ("PORACODE_SECRET_STORAGE_KEY".to_owned(), "host".to_owned()),
        ("PORACODE_WSL_E7".to_owned(), "stale".to_owned()),
        ("ProgramFiles(x86)".to_owned(), "x".to_owned()),
        ("1BAD".to_owned(), "x".to_owned()),
    ]);
    let carried = target("Ubuntu", "/").carried(&env).unwrap();
    assert_eq!(
        carried,
        BTreeMap::from([
            (
                "PORACODE_WSL_E0".to_owned(),
                "API_KEY=private value".to_owned()
            ),
            ("PORACODE_WSL_E1".to_owned(), "EMPTY=".to_owned()),
            (
                "WSLENV".to_owned(),
                "PORACODE_WSL_E0/u:PORACODE_WSL_E1/u".to_owned()
            ),
        ])
    );
    assert!(
        target("Ubuntu", "/")
            .carried(&BTreeMap::new())
            .unwrap()
            .is_empty()
    );
    let nul = BTreeMap::from([("A".to_owned(), "b\0c".to_owned())]);
    assert!(target("Ubuntu", "/").carried(&nul).is_err());
}

#[test]
fn windows_executables_and_drive_paths_never_become_commands() {
    let target = target("Ubuntu", "/");
    for command in [
        r"C:\Users\me\codex.exe",
        "/mnt/c/bin/codex",
        "codex.exe",
        "tool.cmd",
        "tool.BAT",
        "tool.ps1",
        "-flag",
        "",
        "a\nb",
        r"\\wsl.localhost\Debian\usr\bin\codex",
    ] {
        assert!(target.executable(command).is_err(), "{command:?}");
    }
    assert_eq!(
        target.executable("/home/me/bin/codex").unwrap(),
        "/home/me/bin/codex"
    );
    // Some packages give their Linux binary a Windows-looking name.
    assert_eq!(
        target.executable("/home/me/pkg/bin/tool.exe").unwrap(),
        "/home/me/pkg/bin/tool.exe"
    );
    assert_eq!(
        target
            .executable(r"\\wsl.localhost\Ubuntu\opt\agent")
            .unwrap(),
        "/opt/agent"
    );
}

#[cfg(windows)]
#[test]
fn arguments_naming_host_files_are_given_linux_paths() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("settings ü.json");
    std::fs::write(&file, "{}").unwrap();
    let file = file.to_str().unwrap();
    let target = target("Ubuntu", "/");
    let args = [
        "--settings",
        file,
        r"C:\no\such\file",
        "explain C:\\ to me",
        "/tmp",
    ]
    .map(str::to_owned);
    let translated = target.arguments(&args).unwrap();
    assert_eq!(translated[1], target.linux_path(file).unwrap());
    assert!(translated[1].starts_with("/mnt/"));
    assert_eq!(translated[0], args[0]);
    assert_eq!(&translated[2..], &args[2..]);
    // A file a CLI is told to read is translated behind its mark.
    let marked = target.arguments(&[format!("@{file}"), "@me".to_owned()]);
    assert_eq!(
        marked.unwrap(),
        [format!("@{}", translated[1]), "@me".to_owned()]
    );
    assert!(target.arguments(&["a\0b".to_owned()]).is_err());
}
