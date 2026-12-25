use poracode_hostd::auth::AuthStore;
use poracode_hostd::db::EmbeddedDb;
use poracode_hostd::durable::{DurableConfig, DurableServices, HostBuildIdentity};
use poracode_hostd::events::EventBus;
use poracode_hostd::ownership::OwnerLease;
use poracode_hostd::settings_authority::SettingsAuthority;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

fn hostd_bin() -> &'static str {
    env!("CARGO_BIN_EXE_poracode-hostd")
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest.as_slice() {
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn spawn_line_reader<R: Read + Send + 'static>(reader: R) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buffered = BufReader::new(reader);
        let mut line = String::new();
        loop {
            line.clear();
            match buffered.read_line(&mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {
                    let trimmed = line.trim_end_matches(['\r', '\n']).to_owned();
                    if tx.send(trimmed).is_err() {
                        return;
                    }
                }
            }
        }
    });
    rx
}

fn read_json_line(
    rx: &mpsc::Receiver<String>,
    timeout: Duration,
) -> Result<Value, Box<dyn std::error::Error>> {
    let raw = rx.recv_timeout(timeout)?;
    Ok(serde_json::from_str(&raw)?)
}

#[test]
fn ssh_environment_v1_missing_config_emits_fatal() -> Result<(), Box<dyn std::error::Error>> {
    let output = Command::new(hostd_bin())
        .arg("--ssh-environment-v1")
        .env_remove("PORACODE_SSH_ENVIRONMENT_CONFIG")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()?;

    assert!(!output.status.success());
    let stdout = String::from_utf8(output.stdout)?;
    let first_line = stdout
        .lines()
        .next()
        .ok_or_else(|| io::Error::other("missing fatal line on stdout"))?;
    let frame: Value = serde_json::from_str(first_line)?;
    assert_eq!(frame["v"], json!(1));
    assert_eq!(frame["kind"], json!("fatal"));
    assert!(frame["message"].as_str().is_some_and(|msg| !msg.is_empty()));
    Ok(())
}

#[test]
fn ssh_environment_v1_serves_discovery_preassembled_duplicate_refusal_and_shutdown()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let main_bundle_dir = dir.path().join("main");
    let agent_plugins_dir = dir.path().join("agent-plugins");
    let wsl_helpers_dir = dir.path().join("wsl-helpers");
    let cache_dir = dir.path().join("cache");
    let archive_dir = dir.path().join("preassembled");
    fs::create_dir_all(&main_bundle_dir)?;
    fs::create_dir_all(&agent_plugins_dir)?;
    fs::create_dir_all(&wsl_helpers_dir)?;
    fs::create_dir_all(&cache_dir)?;
    fs::create_dir_all(&archive_dir)?;

    let source_hash = "d".repeat(64);
    let runtime_hash = "a".repeat(64);
    let server_code = b"console.log('server');";
    fs::write(main_bundle_dir.join("server.cjs"), server_code)?;
    fs::write(
        main_bundle_dir.join("server.ssh-runtime-manifest.json"),
        json!({
            "version": 6,
            "entry": "server",
            "sourceHash": source_hash,
            "captureProtocolVersion": 1,
            "settingsServiceVersion": 0,
            "files": [{
                "path": "server.cjs",
                "format": "commonjs",
                "bytes": server_code.len(),
                "sha256": sha256_hex(server_code),
            }],
            "dependencies": [],
            "resources": [],
        })
        .to_string(),
    )?;

    let archive_bytes = b"preassembled-fixture-archive";
    fs::write(archive_dir.join("runtime.tar.gz"), archive_bytes)?;
    fs::write(
        archive_dir.join("manifest.json"),
        json!({
            "formatVersion": 1,
            "archive": "runtime.tar.gz",
            "hash": runtime_hash,
            "archiveSha256": sha256_hex(archive_bytes),
            "sourceHash": source_hash,
        })
        .to_string(),
    )?;

    let ssh_config_file = dir.path().join("ssh_config");
    fs::write(
        &ssh_config_file,
        "Host *.wild\n  User ignored\nHost alpha beta # comment\nHost -opt gamma\nHost alpha\n",
    )?;

    #[cfg(unix)]
    let fake_ssh = {
        use std::os::unix::fs::PermissionsExt;
        let script_path = dir.path().join("fake-ssh.sh");
        let started_marker = dir.path().join("ssh-started");
        fs::write(
            &script_path,
            format!(
                "#!/bin/sh\ntouch \"{}\"\nsleep 0.5\nexit 1\n",
                started_marker.display()
            ),
        )?;
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o700))?;
        Some((script_path, started_marker))
    };
    #[cfg(not(unix))]
    let fake_ssh: Option<(std::path::PathBuf, std::path::PathBuf)> = None;

    let mut cfg = json!({
        "mainBundleDir": main_bundle_dir,
        "agentPluginsDir": agent_plugins_dir,
        "wslHelpersDir": wsl_helpers_dir,
        "cacheDir": cache_dir,
        "sshConfigFile": ssh_config_file,
        "preassembledArchiveDir": archive_dir,
        "scripts": {
            "probeScript": "printf 'ready\\n'",
            "prepareScript": "true",
            "installScript": "printf 'ready\\n'",
            "launchScript": "exit 1",
            "pairScript": "exit 1",
        },
    });
    if let Some((ref script_path, _)) = fake_ssh
        && let Some(obj) = cfg.as_object_mut()
    {
        obj.insert("sshCommand".into(), json!(script_path));
    }

    let mut child = Command::new(hostd_bin())
        .arg("--ssh-environment-v1")
        .env("PORACODE_SSH_ENVIRONMENT_CONFIG", cfg.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("missing stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("missing stdout"))?;
    let rx = spawn_line_reader(stdout);

    let ready = read_json_line(&rx, Duration::from_secs(5))?;
    assert_eq!(ready, json!({ "v": 1, "kind": "ready" }));

    // 1. discover-hosts
    writeln!(
        stdin,
        "{}",
        json!({
            "v": 1,
            "generation": 1,
            "requestId": "req-hosts",
            "request": { "kind": "discover-hosts" }
        })
    )?;
    stdin.flush()?;
    let hosts_reply = read_json_line(&rx, Duration::from_secs(5))?;
    assert_eq!(
        hosts_reply,
        json!({
            "v": 1,
            "kind": "result",
            "generation": 1,
            "requestId": "req-hosts",
            "ok": true,
            "result": [
                { "alias": "alpha" },
                { "alias": "beta" },
                { "alias": "gamma" },
            ]
        })
    );

    // 2. prepare-runtime (preassembled)
    writeln!(
        stdin,
        "{}",
        json!({
            "v": 1,
            "generation": 1,
            "requestId": "req-prepare",
            "request": { "kind": "prepare-runtime" }
        })
    )?;
    stdin.flush()?;
    let prepare_reply = read_json_line(&rx, Duration::from_secs(5))?;
    assert_eq!(prepare_reply["ok"], json!(true));
    assert_eq!(prepare_reply["requestId"], json!("req-prepare"));
    assert_eq!(prepare_reply["result"]["hash"], json!(runtime_hash));
    assert_eq!(prepare_reply["result"]["source"], json!("preassembled"));
    assert!(
        prepare_reply["result"]["version"]
            .as_str()
            .is_some_and(|v| !v.is_empty())
    );

    // 3. Duplicate requestId refusal while first operation is in flight
    if let Some((_, started_marker)) = fake_ssh {
        let connect_req = json!({
            "v": 1,
            "generation": 1,
            "requestId": "req-dup",
            "request": {
                "kind": "connect",
                "payload": {
                    "connection": {
                        "id": "1a2f655a-e274-4213-9a2b-029f29062fd7",
                        "label": "Build",
                        "target": "dev@example.com",
                    }
                }
            }
        });
        writeln!(stdin, "{connect_req}")?;
        stdin.flush()?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while !started_marker.exists() {
            if Instant::now() >= deadline {
                return Err(io::Error::other("fake ssh never started").into());
            }
            thread::sleep(Duration::from_millis(10));
        }
        writeln!(stdin, "{connect_req}")?;
        stdin.flush()?;

        let first = read_json_line(&rx, Duration::from_secs(5))?;
        assert_eq!(first["requestId"], json!("req-dup"));
        assert_eq!(first["ok"], json!(false));
        assert_eq!(
            first["error"]["message"],
            json!("Duplicate SSH utility request id.")
        );
    }

    // 4. shutdown exits 0 cleanly
    writeln!(
        stdin,
        "{}",
        json!({
            "v": 1,
            "generation": 1,
            "requestId": "shutdown-1",
            "request": { "kind": "shutdown" }
        })
    )?;
    stdin.flush()?;
    let status = child.wait()?;
    assert!(status.success(), "expected exit 0, got {status}");
    Ok(())
}

fn spawn_probe_http_server(
    status: &str,
    body: &str,
) -> Result<(u16, thread::JoinHandle<()>), io::Error> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    listener.set_nonblocking(true)?;
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let handle = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf);
                    let _ = stream.write_all(response.as_bytes());
                    let _ = stream.flush();
                    break;
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });
    Ok((port, handle))
}

#[test]
fn ssh_pick_port_and_ssh_probe_cli_modes() -> Result<(), Box<dyn std::error::Error>> {
    let pick = Command::new(hostd_bin()).arg("--ssh-pick-port").output()?;
    assert!(pick.status.success());
    let picked_port: u16 = String::from_utf8(pick.stdout)?.trim().parse()?;
    assert!(picked_port > 0);

    // Matching helper -> exit 0 + ownerProtocolVersion / ownerAppVersion lines
    let match_body = json!({
        "protocolVersion": poracode_hostd::REMOTE_PROTOCOL_VERSION,
        "hostMode": "helper",
        "appVersion": "2.0.0-test+1"
    })
    .to_string();
    let (match_port, match_handle) = spawn_probe_http_server("200 OK", &match_body)?;
    let match_out = Command::new(hostd_bin())
        .args(["--ssh-probe", "--port", &match_port.to_string()])
        .output()?;
    let _ = match_handle.join();
    assert_eq!(match_out.status.code(), Some(0));
    let match_stdout = String::from_utf8(match_out.stdout)?;
    assert!(match_stdout.contains(&format!(
        "ownerProtocolVersion={}\n",
        poracode_hostd::REMOTE_PROTOCOL_VERSION
    )));
    assert!(match_stdout.contains("ownerAppVersion=2.0.0-test+1\n"));

    // Mismatched protocol -> exit 2
    let mismatch_body = json!({
        "protocolVersion": poracode_hostd::REMOTE_PROTOCOL_VERSION + 1,
        "hostMode": "helper",
        "appVersion": "9.9.9"
    })
    .to_string();
    let (mismatch_port, mismatch_handle) = spawn_probe_http_server("200 OK", &mismatch_body)?;
    let mismatch_out = Command::new(hostd_bin())
        .args(["--ssh-probe", "--port", &mismatch_port.to_string()])
        .output()?;
    let _ = mismatch_handle.join();
    assert_eq!(mismatch_out.status.code(), Some(2));

    // Closed port -> exit 1
    let closed = TcpListener::bind("127.0.0.1:0")?;
    let closed_port = closed.local_addr()?.port();
    drop(closed);
    let closed_out = Command::new(hostd_bin())
        .args(["--ssh-probe", "--port", &closed_port.to_string()])
        .output()?;
    assert_eq!(closed_out.status.code(), Some(1));
    Ok(())
}

#[test]
fn ssh_pair_and_owner_status_talk_to_live_host_control_server()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let profile_root = dir.path().join("profile");
    let host_root = dir.path().join("profile.host-v1");
    let lease = OwnerLease::acquire(&host_root).map_err(|e| io::Error::other(format!("{e:?}")))?;
    let custody = lease.custody();
    let db_path = host_root.join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&db_path).map_err(io::Error::other)?);
    let settings = Arc::new(
        SettingsAuthority::open(&host_root).map_err(|e| io::Error::other(format!("{e:?}")))?,
    );
    let auth = Arc::new(AuthStore::open(&host_root.join("remote-access-auth.json")));
    let events = Arc::new(EventBus::new());
    let svc = Arc::new(
        DurableServices::new(
            DurableConfig {
                base_dir: host_root.clone(),
                database_path: db_path,
                host_id: "host-1".to_owned(),
                owner_generation: lease.generation().to_owned(),
                profile_namespace: profile_root.to_string_lossy().into_owned(),
                mode: "headless".to_owned(),
                app_version: "2.0.0".to_owned(),
                http_base_url: Some("http://127.0.0.1:49222".to_owned()),
                ws_base_url: Some("ws://127.0.0.1:49222/ws".to_owned()),
                build: HostBuildIdentity {
                    version: "2.0.0".to_owned(),
                    source_revision: Some("deadbeef".to_owned()),
                    entrypoint_sha256: Some("a".repeat(64)),
                    root: host_root.to_string_lossy().into_owned(),
                    layout_kind: "prefix".to_owned(),
                },
                staging: false,
            },
            custody,
            db,
            events,
        )
        .with_settings(settings)
        .with_auth(auth),
    );
    svc.start_host_control(None).map_err(io::Error::other)?;

    let status_out = Command::new(hostd_bin())
        .args([
            "--ssh-owner-status",
            "--root",
            &profile_root.to_string_lossy(),
        ])
        .output()?;
    assert!(status_out.status.success());
    let status_text = String::from_utf8(status_out.stdout)?;
    assert_eq!(
        status_text,
        format!(
            "ok=1\ngeneration={}\nprofile={}\nroot={}\nport=49222\n",
            lease.generation(),
            profile_root.display(),
            host_root.display()
        )
    );

    let pair_out = Command::new(hostd_bin())
        .args(["--ssh-pair", "--root", &host_root.to_string_lossy()])
        .output()?;
    assert!(pair_out.status.success());
    let pair_json: Value = serde_json::from_str(String::from_utf8(pair_out.stdout)?.trim())?;
    assert!(
        pair_json["pairingUrl"]
            .as_str()
            .is_some_and(|url| url.starts_with("http://127.0.0.1:49222/#token="))
    );

    svc.shutdown();
    let mut lease = lease;
    lease.release();

    // After shutdown (no live host-control), --ssh-owner-status fails non-zero.
    let dead_out = Command::new(hostd_bin())
        .args(["--ssh-owner-status", "--root", &host_root.to_string_lossy()])
        .output()?;
    assert!(!dead_out.status.success());
    Ok(())
}

#[test]
fn host_stop_shuts_down_live_host_control_server() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let profile_root = dir.path().join("profile");
    let host_root = dir.path().join("profile.host-v1");
    let lease = OwnerLease::acquire(&host_root).map_err(|e| io::Error::other(format!("{e:?}")))?;
    let custody = lease.custody();
    let db_path = host_root.join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&db_path).map_err(io::Error::other)?);
    let settings = Arc::new(
        SettingsAuthority::open(&host_root).map_err(|e| io::Error::other(format!("{e:?}")))?,
    );
    let auth = Arc::new(AuthStore::open(&host_root.join("remote-access-auth.json")));
    let events = Arc::new(EventBus::new());
    let svc = Arc::new(
        DurableServices::new(
            DurableConfig {
                base_dir: host_root.clone(),
                database_path: db_path,
                host_id: "host-1".to_owned(),
                owner_generation: lease.generation().to_owned(),
                profile_namespace: profile_root.to_string_lossy().into_owned(),
                mode: "headless".to_owned(),
                app_version: "2.0.0".to_owned(),
                http_base_url: Some("http://127.0.0.1:49223".to_owned()),
                ws_base_url: Some("ws://127.0.0.1:49223/ws".to_owned()),
                build: HostBuildIdentity {
                    version: "2.0.0".to_owned(),
                    source_revision: Some("deadbeef".to_owned()),
                    entrypoint_sha256: Some("a".repeat(64)),
                    root: host_root.to_string_lossy().into_owned(),
                    layout_kind: "prefix".to_owned(),
                },
                staging: false,
            },
            custody,
            db,
            events,
        )
        .with_settings(settings)
        .with_auth(auth),
    );
    let (shutdown_tx, shutdown_rx) = mpsc::channel();
    svc.start_host_control(Some(Arc::new(move || {
        let _ = shutdown_tx.send(());
    })))
    .map_err(io::Error::other)?;

    let stop_out = Command::new(hostd_bin())
        .args(["--host-stop", "--root", &profile_root.to_string_lossy()])
        .output()?;
    assert!(stop_out.status.success());
    let stop_stdout = String::from_utf8(stop_out.stdout)?;
    assert_eq!(stop_stdout.trim(), "stopped");
    // Host control flushes the reply before invoking the callback. The CLI
    // can exit first, so observe both events before tearing down the server.
    shutdown_rx.recv_timeout(Duration::from_secs(5))?;

    svc.shutdown();
    let mut lease = lease;
    lease.release();

    let dead_out = Command::new(hostd_bin())
        .args(["--host-stop", "--root", &host_root.to_string_lossy()])
        .output()?;
    assert!(!dead_out.status.success());
    Ok(())
}
