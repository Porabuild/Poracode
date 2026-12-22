#![allow(clippy::unwrap_used)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;

use super::*;
use crate::socket::PrivateClone as _;

/// Answers one request per response and returns "METHOD path body" lines.
fn server(responses: Vec<(u16, Value)>) -> (OpenCodeApi, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let handle = thread::spawn(move || {
        responses
            .into_iter()
            .map(|(status, body)| {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone_private().unwrap());
                let mut request = String::new();
                reader.read_line(&mut request).unwrap();
                let mut header = String::new();
                let mut length = 0;
                while reader.read_line(&mut header).unwrap() > 2 {
                    let lower = header.to_ascii_lowercase();
                    if let Some(value) = lower.strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                    header.clear();
                }
                let mut sent = vec![0; length];
                reader.read_exact(&mut sent).unwrap();
                let body = if status == 204 {
                    String::new()
                } else {
                    body.to_string()
                };
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
                let mut words = request.split_whitespace();
                let method = words.next().unwrap().to_owned();
                let path = words.next().unwrap().split('?').next().unwrap();
                format!("{method} {path} {}", String::from_utf8(sent).unwrap())
                    .trim()
                    .to_owned()
            })
            .collect()
    });
    (OpenCodeApi::new(&base, "password").unwrap(), handle)
}

fn listing(version: &str, updating: bool) -> Value {
    json!({ "data": [
        {
            "id": "goal",
            "source": { "type": "package", "target": "@vendor/goal", "version": version,
                        "outdated": true, "updating": updating },
            "state": { "status": "active" },
            "features": { "server": true },
        },
        { "id": "mine", "source": { "type": "local", "path": "/plugins/mine" },
          "state": { "status": "active" }, "features": {} },
    ] })
}

fn no_latest(_: &str) -> Option<String> {
    None
}

#[test]
fn lists_packages_from_the_server_and_the_terminal_config() {
    let config = tempfile::tempdir().unwrap();
    std::fs::write(
        config.path().join("cli.json"),
        r#"{ // comment
          "plugins": ["tui-only@1", "-disabled", "./local", "C:\\local", { "package": "@vendor/goal" }],
        }"#,
    )
    .unwrap();
    let (api, requests) = server(vec![(200, listing("1.0.0", false))]);
    let catalog = Catalog {
        api: &api,
        config_dir: config.path().to_owned(),
    };
    let packages = catalog.apply(&Change::List, &no_latest).unwrap();
    assert_eq!(
        packages,
        vec![
            json!({ "target": "@vendor/goal", "id": "goal", "version": "1.0.0",
                    "status": "active", "outdated": true, "server": true, "terminal": false }),
            json!({ "target": "tui-only@1", "status": "configured", "outdated": false,
                    "server": false, "terminal": true }),
        ]
    );
    assert_eq!(requests.join().unwrap(), ["GET /api/plugin"]);
}

#[test]
fn check_asks_the_server_and_names_the_newer_version() {
    let config = tempfile::tempdir().unwrap();
    let (api, requests) = server(vec![(200, listing("1.0.0", false))]);
    let catalog = Catalog {
        api: &api,
        config_dir: config.path().to_owned(),
    };
    let latest = |name: &str| (name == "@vendor/goal").then(|| "2.0.0".to_owned());
    let packages = catalog.apply(&Change::Check, &latest).unwrap();
    assert_eq!(packages[0]["latestVersion"], "2.0.0");
    assert_eq!(requests.join().unwrap(), ["POST /api/plugin/check {}"]);
}

#[test]
fn update_waits_for_the_new_version() {
    let config = tempfile::tempdir().unwrap();
    let (api, requests) = server(vec![
        (200, listing("1.0.0", false)),
        (204, Value::Null),
        (200, listing("1.0.0", true)),
        (200, listing("2.0.0", false)),
    ]);
    let catalog = Catalog {
        api: &api,
        config_dir: config.path().to_owned(),
    };
    let packages = catalog
        .apply(&Change::Update("@vendor/goal"), &no_latest)
        .unwrap();
    assert_eq!(packages[0]["version"], "2.0.0");
    assert_eq!(
        requests.join().unwrap()[1],
        r#"POST /api/plugin/update {"targets":["@vendor/goal"]}"#
    );
}

#[test]
fn a_refused_update_is_an_error() {
    let config = tempfile::tempdir().unwrap();
    let (api, _requests) = server(vec![
        (200, listing("1.0.0", false)),
        (503, json!({ "message": "busy" })),
    ]);
    let catalog = Catalog {
        api: &api,
        config_dir: config.path().to_owned(),
    };
    let error = catalog
        .apply(&Change::Update("@vendor/goal"), &no_latest)
        .unwrap_err();
    assert_eq!(error, "OpenCode answered with status 503.");
}

#[test]
fn a_target_cannot_become_an_option_or_a_second_argument() {
    for target in ["--global", "a b", "", "a\nb"] {
        assert!(
            Change::parse("install", Some(target)).is_err(),
            "{target:?}"
        );
    }
    assert!(Change::parse("remove", None).is_err());
    assert_eq!(npm_name("@vendor/goal@1.2.3"), Some("@vendor/goal"));
    assert_eq!(npm_name("goal@latest"), Some("goal"));
    assert_eq!(npm_name("git@github.com:vendor/goal.git"), None);
}
