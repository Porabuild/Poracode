#![allow(clippy::expect_used)]

use poracode_hostd::{
    auth::AuthStore,
    http::{HttpServer, ServerState},
    managed_ssh::ManagedSshService,
    ownership::DataFence,
    shutdown::ShutdownSignal,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{Arc, atomic::AtomicBool, mpsc},
    time::Duration,
};

const ID: &str = "12345678-1234-4234-8234-123456789abc";
const OTHER: &str = "abcdefab-1234-4234-8234-123456789abc";
const LEGACY: &str = "87654321-1234-4234-8234-123456789abc";

fn record(id: &str) -> Value {
    json!({
        "environmentId": id, "revision": 1, "label": "Remote", "target": "user@host",
        "port": 22, "credentialRef": "private-host-slot", "trust": {"state": "unknown"},
        "runtime": {"hash": "a".repeat(64)}, "legacyConnectionIds": [],
        "desired": "enabled", "createdAt": 1, "updatedAt": 2
    })
}

fn sha256(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(hex, "{byte:02x}").expect("hex");
    }
    hex
}

fn configure_runtime(root: &std::path::Path, service: &ManagedSshService) -> std::path::PathBuf {
    let main = root.join("main");
    let plugins = root.join("plugins");
    let wsl = root.join("wsl");
    let archive = root.join("archive");
    for dir in [&main, &plugins, &wsl, &archive] {
        std::fs::create_dir_all(dir).expect("fixture directory");
    }
    let code = b"console.log('server');";
    std::fs::write(main.join("server.cjs"), code).expect("server fixture");
    std::fs::write(main.join("server.ssh-runtime-manifest.json"), json!({
        "version": 6, "entry": "server", "sourceHash": "d".repeat(64),
        "captureProtocolVersion": 1, "settingsServiceVersion": 0,
        "files": [{"path": "server.cjs", "format": "commonjs", "bytes": code.len(), "sha256": sha256(code)}],
        "dependencies": [], "resources": []
    }).to_string()).expect("source manifest");
    service
        .configure_from_assets(
            root,
            &main.join("supervisor.cjs"),
            &wsl,
            None,
            None,
            &json!({
                "mainBundleDir": main, "agentPluginsDir": plugins, "preassembledArchiveDir": archive
            }),
        )
        .expect("configure SSH assets");
    archive
}

fn write_archive(archive: &std::path::Path, hash: &str, bytes: &[u8]) {
    std::fs::write(archive.join("runtime.tar.gz"), bytes).expect("archive");
    std::fs::write(
        archive.join("manifest.json"),
        json!({
            "formatVersion": 1, "archive": "runtime.tar.gz", "hash": hash,
            "archiveSha256": sha256(bytes), "sourceHash": "d".repeat(64)
        })
        .to_string(),
    )
    .expect("archive manifest");
}

fn request(addr: SocketAddr, token: &str, method: &str, path: &str, body: Value) -> (u16, Value) {
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let body = if method == "POST" {
        body.to_string()
    } else {
        String::new()
    };
    write!(stream,
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer {token}\r\nx-poracode-protocol-version: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        poracode_hostd::REMOTE_PROTOCOL_VERSION, body.len()
    ).expect("request");
    let mut response = String::new();
    stream.read_to_string(&mut response).expect("response");
    let (head, body) = response.split_once("\r\n\r\n").expect("response headers");
    let status = head
        .lines()
        .next()
        .expect("status")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("numeric status");
    let value = serde_json::from_str(body).expect("response JSON");
    (status, value)
}

#[test]
fn offline_environment_management_respects_cas_redaction_and_lease() {
    let root = tempfile::tempdir().expect("root");
    let path = root.path().join("environments.json");
    std::fs::write(
        &path,
        json!({"formatVersion": 1, "environments": [record(ID), record(OTHER)]}).to_string(),
    )
    .expect("seed canonical store");
    let mut fence = DataFence::acquire(root.path()).expect("data fence");
    let auth = Arc::new(AuthStore::open(&root.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("pairing");
    let token = auth.exchange_pairing(&pairing, None, None).expect("grant")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();
    let ssh = Arc::new(ManagedSshService::new());
    let state = ServerState::new("environment-test".to_owned(), json!({}))
        .with_auth(auth)
        .with_base_dir(root.path().to_path_buf())
        .with_environment_write_permit(fence.environment_write_permit())
        .with_managed_ssh(Arc::clone(&ssh));
    let server = HttpServer::bind("127.0.0.1", 0, state).expect("bind");
    let addr = server.local_addr().expect("address");
    let shutdown = Arc::new(AtomicBool::new(false));
    let signal = Arc::new(ShutdownSignal::new());
    let (done_tx, done_rx) = mpsc::channel();
    let worker = {
        let shutdown = Arc::clone(&shutdown);
        let signal = Arc::clone(&signal);
        std::thread::spawn(move || {
            server.serve_with_signal(&shutdown, &signal);
            let _ = done_tx.send(());
        })
    };
    let get = |path: &str| request(addr, &token, "GET", path, Value::Null);
    let post = |path: &str, body: Value| request(addr, &token, "POST", path, body);
    let item = format!("/api/environments/{ID}");
    let (status, listed) = get("/api/environments");
    assert_eq!(status, 200, "{listed}");
    assert_eq!(listed["environments"].as_array().expect("list").len(), 2);
    assert!(!listed.to_string().contains("private-host-slot"));
    let (status, got) = get(&item);
    assert_eq!(status, 200, "{got}");
    assert_eq!(got["environment"]["credential"], "configured");
    assert!(!got.to_string().contains("private-host-slot"));

    let before = std::fs::read(&path).expect("original store");
    let (status, unchanged) = post(
        &item,
        json!({"expectedRevision": 1, "patch": {"label": "Remote"}}),
    );
    assert_eq!(status, 200, "{unchanged}");
    assert_eq!(unchanged["environment"]["revision"], 1);
    assert_eq!(std::fs::read(&path).expect("unchanged store"), before);
    let (status, updated) = post(
        &item,
        json!({"expectedRevision": 1, "patch": {"label": "Updated"}}),
    );
    assert_eq!(status, 200, "{updated}");
    assert_eq!(updated["environment"]["revision"], 2);
    assert!(!updated.to_string().contains("private-host-slot"));
    let (status, _) = post(
        &item,
        json!({"expectedRevision": 1, "patch": {"label": "Stale"}}),
    );
    assert_eq!(status, 409);

    let adopt = format!("{item}/adopt-legacy");
    let (status, _) = post(
        &adopt,
        json!({"expectedRevision": 2, "legacyConnectionId": OTHER}),
    );
    assert_eq!(status, 409);
    let (status, adopted) = post(
        &adopt,
        json!({"expectedRevision": 2, "legacyConnectionId": LEGACY}),
    );
    assert_eq!(status, 200, "{adopted}");
    assert_eq!(adopted["environment"]["revision"], 3);
    let (status, repeated) = post(
        &adopt,
        json!({"expectedRevision": 3, "legacyConnectionId": LEGACY}),
    );
    assert_eq!(status, 200, "{repeated}");
    assert_eq!(repeated["environment"]["revision"], 3);

    for (route, body) in [
        (
            "/api/environments".to_owned(),
            json!({"label": "New", "target": "user@host"}),
        ),
        (format!("{item}/upgrade"), json!({"expectedRevision": 3})),
        (format!("{item}/connect"), json!({})),
    ] {
        let (status, result) = post(&route, body);
        assert_eq!(status, 503, "{route}: {result}");
    }
    let archive = configure_runtime(root.path(), &ssh);
    let first_hash = "a".repeat(64);
    write_archive(&archive, &first_hash, b"first disposable archive");
    let (status, created) = post(
        "/api/environments",
        json!({
            "label": "Configured", "target": "user@host", "credentialRef": "another-private-slot"
        }),
    );
    assert_eq!(status, 200, "{created}");
    assert_eq!(created["environment"]["runtime"]["hash"], first_hash);
    assert_eq!(created["environment"]["credential"], "configured");
    assert!(!created.to_string().contains("another-private-slot"));
    let created_id = created["environment"]["environmentId"]
        .as_str()
        .expect("created id");
    let upgrade = format!("/api/environments/{created_id}/upgrade");
    let (status, unchanged) = post(&upgrade, json!({"expectedRevision": 1}));
    assert_eq!(status, 200, "{unchanged}");
    assert_eq!(unchanged["environment"]["revision"], 1);
    assert_eq!(unchanged["environment"]["runtime"]["hash"], first_hash);

    let second_hash = "b".repeat(64);
    write_archive(&archive, &second_hash, b"second disposable archive");
    let (status, upgraded) = post(&upgrade, json!({"expectedRevision": 1}));
    assert_eq!(status, 200, "{upgraded}");
    assert_eq!(upgraded["environment"]["revision"], 2);
    assert_eq!(upgraded["environment"]["runtime"]["hash"], second_hash);
    assert!(!upgraded.to_string().contains("another-private-slot"));
    let (status, unchanged) = post(&upgrade, json!({"expectedRevision": 2}));
    assert_eq!(status, 200, "{unchanged}");
    assert_eq!(unchanged["environment"]["revision"], 2);
    let (status, _) = post(&upgrade, json!({"expectedRevision": 1}));
    assert_eq!(status, 409);

    let delete = format!("{item}/delete");
    let (status, _) = post(&delete, json!({"expectedRevision": 2}));
    assert_eq!(status, 409);
    let (status, result) = post(&delete, json!({"expectedRevision": 3}));
    assert_eq!(status, 200, "{result}");
    let (status, _) = get(&item);
    assert_eq!(status, 404);

    fence.release();
    let (status, result) = post(
        &format!("/api/environments/{OTHER}"),
        json!({"expectedRevision": 1, "patch": {"label": "After release"}}),
    );
    assert_eq!(status, 503, "{result}");
    shutdown.store(true, std::sync::atomic::Ordering::SeqCst);
    signal.trigger();
    done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("server shutdown");
    worker.join().expect("server worker");
}
