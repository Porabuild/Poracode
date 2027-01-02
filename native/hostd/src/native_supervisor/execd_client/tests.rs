use super::*;
use poracode_framing::{encode_json_frame, encode_pty_output_frame};

#[test]
#[cfg(any(unix, windows))]
fn direct_execution_does_not_inherit_the_host_storage_key() {
    let temp = tempfile::tempdir().expect("tempdir");
    let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path())).expect("client");
    client.merge_extra_env(&BTreeMap::from([
        ("PORACODE_SECRET_STORAGE_KEY".into(), "fixture".into()),
        ("PORACODE_COMPUTER_USE_MCP_TOKEN".into(), "fixture".into()),
        ("PORACODE_BROWSER_MCP_TOKEN".into(), "fixture".into()),
        ("PORACODE_HELPER_BACKEND".into(), "blood".into()),
        ("PORACODE_EXECD_PATH".into(), "fixture".into()),
        ("SYNTHETIC_KEEP".into(), "ok".into()),
    ]));
    #[cfg(windows)]
    let (command, args) = (
        "cmd.exe",
        vec![
            "/d",
            "/c",
            "if defined PORACODE_SECRET_STORAGE_KEY (exit /b 9) else if defined PORACODE_COMPUTER_USE_MCP_TOKEN (exit /b 7) else if defined PORACODE_BROWSER_MCP_TOKEN (exit /b 6) else if defined PORACODE_CHROME_MCP_TOKEN (exit /b 5) else if defined PORACODE_HELPER_BACKEND (exit /b 4) else if defined PORACODE_EXECD_PATH (exit /b 3) else if defined SYNTHETIC_KEEP (exit /b 0) else (exit /b 8)",
        ],
    );
    #[cfg(unix)]
    let (command, args) = (
        "/bin/sh",
        vec![
            "-c",
            r#"test -z "$PORACODE_SECRET_STORAGE_KEY" && test -z "$poracode_secret_storage_key" && test -z "$PORACODE_COMPUTER_USE_MCP_TOKEN" && test -z "$PORACODE_BROWSER_MCP_TOKEN" && test -z "$PORACODE_CHROME_MCP_TOKEN" && test -z "$PORACODE_HELPER_BACKEND" && test -z "$PORACODE_EXECD_PATH" && test "$SYNTHETIC_KEEP" = ok"#,
        ],
    );
    let mut params = ExecdStartParams::new(
        "thread:key-isolation",
        command,
        temp.path().to_string_lossy(),
    );
    params.mode = StartMode::Pipe;
    params.args = args.into_iter().map(str::to_owned).collect();
    params
        .env
        .insert("poracode_secret_storage_key".into(), "fixture".into());
    params
        .env
        .insert("PORACODE_CHROME_MCP_TOKEN".into(), "fixture".into());
    let (tx, rx) = mpsc::channel();
    let callbacks = ExecutionCallbacks::new(
        |_| {},
        move |code| {
            let _ = tx.send(code);
        },
    );
    let handle = client.open_execution(params, callbacks).expect("open");
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).expect("exit"),
        Some(0)
    );
    handle.close().expect("close");
    client.clean_shutdown().expect("shutdown");
}

#[cfg(unix)]
#[test]
fn oversized_executor_ready_is_reaped_before_fallback() -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir()?;
    let binary = dir.path().join("broken-execd");
    std::fs::write(
        &binary,
        "#!/bin/sh\necho $$ > \"$2/child.pid\"\nread -r request\nexec head -c 70000 /dev/zero\n",
    )?;
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))?;
    let cfg = ExecdClientConfig::new(dir.path());
    let result = spawn_and_connect_execd(&cfg, &binary);
    assert!(matches!(result,Err(error) if error.contains("Oversized executor ready frame")));
    let pid: i32 = std::fs::read_to_string(dir.path().join("child.pid"))?
        .trim()
        .parse()
        .expect("child pid");
    // SAFETY: signal zero checks existence and sends no signal.
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    Ok(())
}

#[test]
fn failed_spawned_execd_handshake_reaps_owned_child() {
    let dir = tempfile::tempdir().expect("tempdir");
    #[cfg(unix)]
    let endpoint = dir.path().join("missing.sock").display().to_string();
    #[cfg(windows)]
    let endpoint = format!(r"\\.\pipe\poracode-test-{}", Uuid::new_v4());
    #[cfg(not(any(unix, windows)))]
    return;

    #[cfg(windows)]
    let server = {
        let endpoint = endpoint.clone();
        let (ready_tx, ready_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            use tokio::io::AsyncWriteExt;
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("runtime");
            rt.block_on(async {
                let mut pipe = tokio::net::windows::named_pipe::ServerOptions::new()
                    .create(endpoint)
                    .expect("pipe");
                ready_tx.send(()).expect("ready");
                pipe.connect().await.expect("connect");
                pipe.write_all(b"{}\n").await.expect("challenge");
            });
        });
        ready_rx.recv().expect("pipe ready");
        worker
    };

    #[cfg(any(unix, windows))]
    {
        #[cfg(unix)]
        let mut command = Command::new("sh");
        #[cfg(windows)]
        let mut command = Command::new("cmd.exe");
        #[cfg(windows)]
        command.args(["/D", "/Q"]);
        let child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("child");
        let pid = child.id();
        #[cfg(windows)]
        let process = unsafe {
            windows::Win32::System::Threading::OpenProcess(
                windows::Win32::System::Threading::PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
            .expect("process handle")
        };
        let config = ExecdClientConfig::new(dir.path());
        let identity = ServiceIdentity {
            from_service_ready: true,
            endpoint,
            control_key: [7; 32],
            executor_store_id: "store".into(),
            pid,
            creation_ticks: "1".into(),
            boot_id: "boot".into(),
            executor_instance_id: "instance".into(),
            highest_accepted_epoch: 0,
            highest_admitted_operation_seq: 0,
        };
        assert!(establish_pipe_connection(&config, identity, Some(child)).is_err());
        #[cfg(unix)]
        {
            // Signal zero checks whether the owned child was reaped.
            let result = unsafe { libc::kill(pid as i32, 0) };
            assert!(result != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH));
        }
        #[cfg(windows)]
        unsafe {
            use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
            use windows::Win32::System::Threading::WaitForSingleObject;
            assert_eq!(WaitForSingleObject(process, 0), WAIT_OBJECT_0);
            let _ = CloseHandle(process);
        }
        #[cfg(windows)]
        server.join().expect("server");
    }
}

#[test]
fn binary_pty_frame_decoding_retains_one_copy_slices_across_split_reads() {
    let exec_id = "3b241101-e2bb-4255-8caf-4136c566a963";
    let pty_payload = b"\x1b[32mhello\x1b[0m \xf0\x9f\x9a\x80\n";
    let pty_frame = encode_pty_output_frame(
        FRAME_LIMIT,
        exec_id,
        0,
        pty_payload.len() as u64,
        pty_payload,
    )
    .expect("encode pty frame");
    let ctrl_json = br#"{"v":5,"type":"terminal-osc","events":[]}"#;
    let json_frame = encode_json_frame(FRAME_LIMIT, ctrl_json).expect("encode json frame");

    let mut stream = Vec::new();
    stream.extend_from_slice(&json_frame);
    stream.extend_from_slice(&pty_frame);

    let mut decoder = ExecdWireDecoder::new();
    // Feed in tiny odd chunks to verify partial frame buffering & one-copy retention.
    let mut decoded_ctrl = Vec::new();
    let mut decoded_pty = Vec::new();
    let mut decoded_range = None;

    for chunk in stream.chunks(5) {
        decoder.push(chunk);
        while let Some(frame) = decoder.next_binary().expect("decode binary") {
            match frame {
                DecodedWireFrame::Json(bytes) => decoded_ctrl.push(bytes.to_vec()),
                DecodedWireFrame::PtyOutput {
                    execution_generation_id,
                    from_byte,
                    to_byte,
                    data,
                } => {
                    assert_eq!(execution_generation_id, exec_id);
                    decoded_range = Some((from_byte, to_byte));
                    // Verify `data` points directly into the decoded frame slice.
                    assert_eq!(data, pty_payload);
                    decoded_pty.extend_from_slice(data);
                }
            }
        }
    }

    assert_eq!(decoder.buffered_len(), 0);
    assert_eq!(decoded_ctrl, vec![ctrl_json.to_vec()]);
    assert_eq!(decoded_pty, pty_payload);
    assert_eq!(decoded_range, Some((0, pty_payload.len() as u64)));
}

#[test]
fn hmac_challenge_response_transcript_and_mutual_proofs_verify() {
    let control_key = [0x42u8; 32];
    let challenge_raw =
        br#"{"type":"server-challenge","executorInstanceId":"inst-1","serverNonce":"aa"}"#;
    let endpoint = "/tmp/poracode-execd-test.sock";
    let root_id = "3b241101-e2bb-4255-8caf-4136c566a962";
    let auth_id = "3b241101-e2bb-4255-8caf-4136c566a964";
    let client_nonce = "cd".repeat(24);

    let transcript = compute_connect_transcript(
        challenge_raw,
        endpoint,
        root_id,
        7,
        auth_id,
        3,
        &client_nonce,
    );
    let expected_prefix = format!(
        "execd-v3\0{}\0{}\0{}\07\0{}\03\0{}\0",
        std::str::from_utf8(challenge_raw).unwrap(),
        endpoint,
        root_id,
        auth_id,
        client_nonce
    );
    assert_eq!(transcript, expected_prefix.as_bytes());

    let client_proof = sign_hmac_sha256_hex(&control_key, &transcript);
    assert_eq!(client_proof.len(), 64);
    assert!(verify_hmac_sha256_hex(
        &control_key,
        &transcript,
        &client_proof
    ));

    let mut server_transcript = transcript.clone();
    server_transcript.push(1);
    let server_proof = sign_hmac_sha256_hex(&control_key, &server_transcript);
    assert!(verify_hmac_sha256_hex(
        &control_key,
        &server_transcript,
        &server_proof
    ));
    assert!(!verify_hmac_sha256_hex(
        &control_key,
        &server_transcript,
        &client_proof
    ));

    let wrong_key = [0x99u8; 32];
    assert!(!verify_hmac_sha256_hex(
        &wrong_key,
        &transcript,
        &client_proof
    ));
}

#[cfg(unix)]
#[test]
fn direct_natural_exits_release_registry_entries() {
    let temp = tempfile::tempdir().expect("tempdir");
    let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path()))
        .expect("create direct client");
    for _ in 0..100 {
        let (tx, rx) = std::sync::mpsc::channel();
        let callbacks = ExecutionCallbacks::new(
            |_| {},
            move |code| {
                tx.send(code).unwrap();
            },
        );
        let mut params =
            ExecdStartParams::new("thread:test-exit", "/bin/sh", temp.path().to_string_lossy());
        params.mode = StartMode::Pipe;
        params.args = vec!["-c".to_owned(), "exit 0".to_owned()];
        let handle = client
            .open_execution(params, callbacks)
            .expect("open execution");
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Some(0));
        assert!(matches!(
            &client.backend,
            ClientBackend::Direct { executions } if lock_unpoisoned(executions).is_empty()
        ));
        drop(handle);
    }
    client.clean_shutdown().expect("clean shutdown");
}

#[cfg(unix)]
#[test]
fn direct_pty_fallback_spawn_write_read_resize_and_exit_lifecycle() {
    let temp = tempfile::tempdir().expect("tempdir");
    let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path()))
        .expect("create direct client");
    assert!(!client.is_execd_connected());

    let output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let out_clone = Arc::clone(&output);
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let (exit_tx, exit_rx) = mpsc::sync_channel(1);
    let error_tx = exit_tx.clone();
    let mut callbacks = ExecutionCallbacks::new(
        move |chunk| {
            let mut bytes = lock_unpoisoned(&out_clone);
            bytes.extend_from_slice(chunk.data);
            if bytes.ends_with(b"PTY_READY> ") {
                let _ = ready_tx.try_send(());
            }
        },
        move |code| {
            let _ = exit_tx.try_send(Ok(code));
        },
    );
    callbacks.on_error = Some(Arc::new(move |message| {
        let _ = error_tx.try_send(Err(message.to_owned()));
    }));

    let mut params =
        ExecdStartParams::new("shell:test-pty", "/bin/sh", temp.path().to_string_lossy());
    params.env.insert("PS1".into(), "PTY_READY> ".into());
    params.mode = StartMode::Pty;
    params.cols = 80;
    params.rows = 24;
    params
        .env
        .insert("TERM".to_owned(), "xterm-256color".to_owned());
    if let Ok(path) = std::env::var("PATH") {
        params.env.insert("PATH".to_owned(), path);
    }

    let handle = client
        .open_execution(params, callbacks)
        .expect("open direct pty execution");
    assert!(!handle.is_execd_backed());
    assert!(handle.pid().is_some());

    // A successful spawn can precede the shell's terminal initialization.
    let deadline = Instant::now() + Duration::from_secs(5);
    ready_rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .expect("shell prompt");
    handle.resize(100, 32).expect("resize pty");
    handle
        .write_input(b"stty size; echo DIRECT_PTY_OK; exit 0\n")
        .expect("write input");

    let exit = exit_rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .expect("PTY exit");
    assert_eq!(exit, Ok(Some(0)));

    let collected = String::from_utf8_lossy(&lock_unpoisoned(&output)).into_owned();
    assert!(
        collected.contains("DIRECT_PTY_OK"),
        "missing PTY echo in output: {collected:?}"
    );
    assert!(
        collected.contains("32 100"),
        "expected stty size '32 100' after resize in output: {collected:?}"
    );

    client.clean_shutdown().expect("clean shutdown");
}

#[cfg(target_os = "linux")]
#[test]
fn direct_pty_scope_uses_retirement_proof_while_registry_removal_is_pending() -> Result<(), String>
{
    let temp = tempfile::tempdir().expect("tempdir");
    let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path())).expect("client");
    let ClientBackend::Direct { executions } = &client.backend else {
        return Err("expected direct client".into());
    };
    let mut params = ExecdStartParams::new("term-1", "/bin/sh", temp.path().to_string_lossy());
    params.args = vec!["-c".into(), "read line".into()];
    let key = "test-generation".to_owned();
    // Keep the entry registered to model close waking before on_exit removes it.
    let execution = DirectProcessExecution::spawn(
        &params,
        key.clone(),
        ExecutionCallbacks::new(|_| {}, |_| {}),
    )
    .expect("spawn PTY");
    lock_unpoisoned(executions).insert(key, Arc::clone(&execution));
    assert!(!client.thread_scopes_clear("term-1"));
    assert!(execution.close().expect("close PTY"));
    assert!(client.thread_scopes_clear("term-1"));
    let code = lock_unpoisoned(&execution.state.0).exit_code.take();
    assert!(!client.thread_scopes_clear("term-1"));
    assert!(!execution.close().expect("unproven reap"));
    lock_unpoisoned(&execution.state.0).exit_code = code;
    lock_unpoisoned(&execution.state.0).pty_custody_confirmed = Some(false);
    assert!(!client.thread_scopes_clear("term-1"));
    client.clean_shutdown()
}

#[cfg(target_os = "linux")]
#[test]
fn direct_pty_close_retires_background_process_group() {
    use std::os::unix::io::{AsRawFd, FromRawFd};

    let temp = tempfile::tempdir().expect("tempdir");
    let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path()))
        .expect("create direct client");
    let (output_tx, output_rx) = mpsc::channel::<Vec<u8>>();
    let callbacks = ExecutionCallbacks::new(
        move |chunk| {
            let _ = output_tx.send(chunk.data.to_vec());
        },
        |_| {},
    );
    let mut params =
        ExecdStartParams::new("shell:test-job", "/bin/sh", temp.path().to_string_lossy());
    params.args = vec!["-i".into(), "-c".into(),
        "set -m; (trap '' TERM HUP; exec sleep 30) </dev/null >/dev/null 2>&1 & printf 'CHILD:%s\\n' \"$!\"; wait".into()];
    params.env.insert("PATH".into(), "/usr/bin:/bin".into());
    let handle = client.open_execution(params, callbacks).expect("open PTY");
    let leader = handle.pid().expect("leader");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut output = Vec::new();
    let child = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let chunk = output_rx
            .recv_timeout(remaining)
            .expect("background job output");
        output.extend_from_slice(&chunk);
        let text = String::from_utf8_lossy(&output);
        if let Some((_, rest)) = text.split_once("CHILD:") {
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            if rest[digits.len()..].starts_with(['\r', '\n']) {
                break digits.parse::<u32>().expect("child pid");
            }
        }
    };
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, child, 0) };
    assert!(fd >= 0, "open child pidfd");
    let fd = unsafe { std::fs::File::from_raw_fd(fd as i32) };
    let separate_group = unsafe {
        libc::getsid(child as i32) == leader as i32 && libc::getpgid(child as i32) != leader as i32
    };
    let closed = handle.close();
    let mut poll = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let child_exited =
        unsafe { libc::poll(&mut poll, 1, 1000) > 0 && poll.revents & libc::POLLIN != 0 };
    if !child_exited {
        unsafe {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                fd.as_raw_fd(),
                libc::SIGKILL,
                std::ptr::null::<libc::siginfo_t>(),
                0,
            );
        }
    }
    assert!(
        separate_group,
        "background job must have its own process group"
    );
    assert!(
        closed.expect("close PTY") && child_exited,
        "close must retire the owned session"
    );
    client.clean_shutdown().expect("clean shutdown");
}

#[cfg(unix)]
#[test]
fn direct_pipe_fallback_spawn_write_read_and_close_lifecycle() {
    let temp = tempfile::tempdir().expect("tempdir");
    let client = ExecdClient::new(ExecdClientConfig::direct_only(temp.path()))
        .expect("create direct client");

    let output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let exited = Arc::new((Mutex::new(Option::<Option<i32>>::None), Condvar::new()));
    let out_clone = Arc::clone(&output);
    let exited_clone = Arc::clone(&exited);

    let callbacks = ExecutionCallbacks::new(
        move |chunk| {
            lock_unpoisoned(&out_clone).extend_from_slice(chunk.data);
        },
        move |code| {
            let mut guard = lock_unpoisoned(&exited_clone.0);
            *guard = Some(code);
            exited_clone.1.notify_all();
        },
    );

    let mut params =
        ExecdStartParams::new("thread:test-pipe", "/bin/sh", temp.path().to_string_lossy());
    params.mode = StartMode::Pipe;
    params.args = vec!["-c".to_owned(), "echo diagnostic >&2; exec cat".to_owned()];

    let handle = client
        .open_execution(params, callbacks)
        .expect("open direct pipe execution");
    assert_eq!(handle.mode(), StartMode::Pipe);
    handle.write_input(b"hello_pipe\n").expect("write pipe");

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let text = String::from_utf8_lossy(&lock_unpoisoned(&output)).into_owned();
        if text.contains("hello_pipe") {
            assert!(!text.contains("diagnostic"));
            break;
        }
        assert!(Instant::now() < deadline, "timed out waiting for pipe echo");
        thread::sleep(Duration::from_millis(20));
    }

    assert!(handle.close().expect("close pipe execution"));
    assert!(lock_unpoisoned(&exited.0).is_some());
}

#[cfg(unix)]
#[test]
fn execd_v5_uds_handshake_binary_pty_osc_status_inventory_readopt_and_shutdown() {
    use poracode_framing::{encode_json_frame, encode_pty_output_frame};
    use std::os::unix::net::UnixListener;

    let temp = tempfile::tempdir().expect("tempdir");
    let sock_path = PathBuf::from(format!(
        "/tmp/pc-test-{}.sock",
        &Uuid::new_v4().to_string()[..8]
    ));
    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path).expect("bind mock execd uds");

    let root_id = Uuid::new_v4().to_string();
    let exec_inst_id = Uuid::new_v4().to_string();
    let store_id = Uuid::new_v4().to_string();
    let boot_id = Uuid::new_v4().to_string();
    let orphan_gen_id = Uuid::new_v4().to_string();
    let orphan_op_id = orphan_gen_id.clone();
    let orphan_lease_id = Uuid::new_v4().to_string();
    let preserved = Uuid::new_v4().to_string();
    let control_key = [0x5au8; 32];

    let root_srv = root_id.clone();
    let inst_srv = exec_inst_id.clone();
    let store_srv = store_id.clone();
    let boot_srv = boot_id.clone();
    let sock_srv = sock_path.to_string_lossy().into_owned();
    let orphan_gen_srv = orphan_gen_id.clone();
    let orphan_op_srv = orphan_op_id.clone();
    let orphan_lease_srv = orphan_lease_id.clone();
    let preserved_srv = preserved.clone();

    let server_thread = thread::spawn(move || {
        let (stream, _) = listener.accept().expect("accept");
        let mut writer = stream.try_clone().expect("clone");
        let mut reader = BufReader::new(stream);

        let challenge_val = json!({
            "type": "server-challenge",
            "executorInstanceId": inst_srv,
            "executorStoreId": store_srv,
            "executorVersion": "0.5.0",
            "pipeEndpoint": sock_srv,
            "protocolVersion": 5,
            "serverNonce": "11".repeat(24),
            "pid": 4242,
            "creationTicks": "999",
            "bootId": boot_srv,
            "highestAcceptedEpoch": 1,
            "highestAdmittedOperationSeq": 5,
            "capabilities": ["posix-pty-v1", "pipe-custody-v1"],
        });
        let challenge_line = challenge_val.to_string();
        writeln!(writer, "{challenge_line}").unwrap();
        writer.flush().unwrap();

        let mut connect_line = String::new();
        reader.read_line(&mut connect_line).unwrap();
        let connect: Value = serde_json::from_str(connect_line.trim()).unwrap();
        assert_eq!(connect["type"], "connect");
        let transcript = compute_connect_transcript(
            challenge_line.as_bytes(),
            &sock_srv,
            &root_srv,
            connect["rootEpoch"].as_u64().unwrap(),
            connect["authorityInstanceId"].as_str().unwrap(),
            connect["incarnation"].as_u64().unwrap(),
            connect["clientNonce"].as_str().unwrap(),
        );
        assert!(verify_hmac_sha256_hex(
            &control_key,
            &transcript,
            connect["clientProof"].as_str().unwrap()
        ));
        let mut server_t = transcript;
        server_t.push(1);
        let server_proof = sign_hmac_sha256_hex(&control_key, &server_t);
        writeln!(
            writer,
            "{}",
            json!({ "type": "connect-accept", "serverProof": server_proof })
        )
        .unwrap();
        writer.flush().unwrap();

        // Binary frames start after connect-accept.
        let barrier = json!({
            "v": 5,
            "rootId": root_srv,
            "type": "barrier",
            "rootEpoch": 2,
            "authorityInstanceId": connect["authorityInstanceId"],
            "executorStoreId": store_srv,
            "highestAcceptedEpoch": 2,
            "highestAdmittedOperationSeq": 5,
            "items": [{
                "operationId": orphan_op_srv,
                "operationSeq": 4,
                "executionGenerationId": orphan_gen_srv,
                "leaseId": orphan_lease_srv,
                "scopeKey": "thread:orphan",
                "state": "orphaned",
                "pid": 9001,
                "creationTicks": "555",
                "jobName": "pgid:9001",
                "remainingLeaseMs": 15000,
                "exitCode": null,
                "finalFromByte": null,
                "finalToByte": null,
                "proof": null,
            }],
        });
        writer
            .write_all(&encode_json_frame(FRAME_LIMIT, barrier.to_string().as_bytes()).unwrap())
            .unwrap();
        writer.flush().unwrap();

        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                break;
            }
            let req: Value = serde_json::from_str(line.trim()).unwrap();
            match req["type"].as_str().unwrap() {
                "open" => {
                    let rep = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "type": "opened",
                        "rootEpoch": req["rootEpoch"],
                        "authorityInstanceId": req["authorityInstanceId"],
                    });
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes()).unwrap(),
                        )
                        .unwrap();
                }
                "inventory" => {
                    let rep = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "type": "inventory",
                        "rootEpoch": req["rootEpoch"],
                        "authorityInstanceId": req["authorityInstanceId"],
                        "executorStoreId": store_srv,
                        "highestAcceptedEpoch": 2,
                        "highestAdmittedOperationSeq": 5,
                        "items": [],
                    });
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes()).unwrap(),
                        )
                        .unwrap();
                }
                "start" => {
                    let gen_id = req["executionGenerationId"].as_str().unwrap().to_owned();
                    let rep = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "operationId": req["operationId"],
                        "operationSeq": req["operationSeq"],
                        "executionGenerationId": gen_id,
                        "leaseId": req["leaseId"],
                        "streamGenerationId": req["streamGenerationId"],
                        "type": "started",
                        "pid": 7777,
                        "creationTicks": "888",
                        "cols": req["cols"],
                        "rows": req["rows"],
                        "outputByteCursor": 0,
                    });
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes()).unwrap(),
                        )
                        .unwrap();

                    let osc = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "operationId": req["operationId"],
                        "operationSeq": req["operationSeq"],
                        "executionGenerationId": gen_id,
                        "leaseId": req["leaseId"],
                        "streamGenerationId": req["streamGenerationId"],
                        "type": "terminal-osc",
                        "events": [{ "kind": "title", "code": 0, "text": "MockTitle" }],
                        "latestTitle": "MockTitle",
                        "latestCwd": "/tmp",
                    });
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, osc.to_string().as_bytes()).unwrap(),
                        )
                        .unwrap();

                    let pty_bytes = b"EXECD_V5_OK";
                    writer
                        .write_all(
                            &encode_pty_output_frame(
                                FRAME_LIMIT,
                                &gen_id,
                                0,
                                pty_bytes.len() as u64,
                                pty_bytes,
                            )
                            .unwrap(),
                        )
                        .unwrap();
                }
                "readopt" => {
                    assert_ne!(req["operationId"], orphan_op_srv);
                    assert!(req["operationSeq"].as_u64().unwrap() > 5);
                    assert_eq!(req["committedHighWaterByte"], 11);
                    assert_eq!(req["preservedStreamGenerationId"], preserved_srv);
                    let rep = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "operationId": req["operationId"],
                        "operationSeq": req["operationSeq"],
                        "executionGenerationId": req["executionGenerationId"],
                        "leaseId": req["newLeaseId"],
                        "streamGenerationId": req["preservedStreamGenerationId"],
                        "type": "readopted",
                        "retainedFromByte": 0,
                        "retainedToByte": 11,
                        "disconnectByte": 11,
                        "replayFromByte": 11,
                        "continuity": "preserved",
                        "highestInputSeq": 2,
                        "cols": 80,
                        "rows": 24,
                    });
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes()).unwrap(),
                        )
                        .unwrap();
                }
                "close" => {
                    if req["executionGenerationId"] == orphan_gen_srv {
                        assert_eq!(req["operationId"], orphan_op_srv);
                        assert_eq!(req["operationSeq"], 4);
                        assert_eq!(req["streamGenerationId"], preserved_srv);
                    }
                    let exited = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "operationId": req["operationId"],
                        "operationSeq": req["operationSeq"],
                        "executionGenerationId": req["executionGenerationId"],
                        "leaseId": req["leaseId"],
                        "streamGenerationId": req["streamGenerationId"],
                        "type": "exited",
                        "exitCode": 0,
                    });
                    let retired = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "operationId": req["operationId"],
                        "operationSeq": req["operationSeq"],
                        "executionGenerationId": req["executionGenerationId"],
                        "leaseId": req["leaseId"],
                        "streamGenerationId": req["streamGenerationId"],
                        "type": "retired",
                    });
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, exited.to_string().as_bytes()).unwrap(),
                        )
                        .unwrap();
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, retired.to_string().as_bytes())
                                .unwrap(),
                        )
                        .unwrap();
                }
                "output-ack" if req["executionGenerationId"] == orphan_gen_srv => {
                    assert_eq!(req["operationId"], orphan_op_srv);
                    assert_eq!(req["operationSeq"], 4);
                    assert_eq!(req["streamGenerationId"], preserved_srv);
                    assert_eq!(req["committedHighWaterByte"], 11);
                }
                "shutdown" => {
                    let rep = json!({
                        "v": 5,
                        "rootId": root_srv,
                        "type": "shutdown-complete",
                    });
                    writer
                        .write_all(
                            &encode_json_frame(FRAME_LIMIT, rep.to_string().as_bytes()).unwrap(),
                        )
                        .unwrap();
                    writer.flush().unwrap();
                    break;
                }
                _ => {}
            }
            writer.flush().unwrap();
        }
    });

    let mut cfg = ExecdClientConfig::new(temp.path());
    cfg.root_id = root_id;
    cfg.root_epoch = 2;
    cfg.incarnation = 1;
    cfg.reconnect_endpoint = Some(sock_path.to_string_lossy().into_owned());
    cfg.control_key = Some(control_key);
    cfg.executor_instance_id = Some(exec_inst_id);
    cfg.expected_identity = Some(ExpectedExecdIdentity {
        executor_store_id: store_id,
        pid: 4242,
        creation_ticks: "999".to_owned(),
        boot_id,
    });

    let client = ExecdClient::new(cfg).expect("connect to mock execd");
    assert!(client.is_execd_connected());
    let barrier = client.barrier_items();
    assert_eq!(barrier.len(), 1);
    assert_eq!(barrier[0].state, "orphaned");

    // Readopt orphaned item.
    let (readopted, orphan_handle) = client
        .readopt(
            &barrier[0],
            11,
            Some(&preserved),
            ExecutionCallbacks::new(|_| {}, |_| {}),
        )
        .expect("readopt");
    assert_eq!(readopted.continuity, "preserved");
    assert!(orphan_handle.close().expect("close orphan"));

    // Start a pipe execution and verify binary PTY output + OSC callback.
    let received = Arc::new(Mutex::new(Vec::<u8>::new()));
    let osc_titles = Arc::new(Mutex::new(Vec::<String>::new()));
    let recv_clone = Arc::clone(&received);
    let osc_clone = Arc::clone(&osc_titles);
    let mut callbacks = ExecutionCallbacks::new(
        move |chunk| {
            lock_unpoisoned(&recv_clone).extend_from_slice(chunk.data);
            assert!(chunk.stream_commit.is_some());
        },
        |_| {},
    );
    callbacks.on_osc = Some(Arc::new(move |val| {
        if let Some(title) = val.get("latestTitle").and_then(Value::as_str) {
            lock_unpoisoned(&osc_clone).push(title.to_owned());
        }
    }));

    let mut start_params = ExecdStartParams::new("thread:mock-pipe", "/bin/sh", "/tmp");
    start_params.mode = StartMode::Pipe;
    let handle = client
        .open_execution(start_params, callbacks)
        .expect("start pipe execution");
    assert!(handle.is_execd_backed());
    assert_eq!(handle.pid(), Some(7777));

    let deadline = Instant::now() + Duration::from_secs(3);
    while lock_unpoisoned(&received).is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(&*lock_unpoisoned(&received), b"EXECD_V5_OK");
    assert_eq!(&*lock_unpoisoned(&osc_titles), &["MockTitle".to_owned()]);

    let inv = client.inventory().expect("inventory");
    assert_eq!(inv.highest_accepted_epoch, 2);

    handle.write_input(b"hi").expect("input");
    handle.send_output_ack(11).expect("output-ack");
    assert!(handle.close().expect("close"));

    client.clean_shutdown().expect("clean_shutdown");
    let _ = server_thread.join();
    let _ = std::fs::remove_file(&sock_path);
}

#[test]
fn concurrent_starts_are_sent_in_operation_sequence_order() {
    let conn = Arc::new(ExecdConnection {
        recovery: None,
        recovery_receipt: Mutex::new(None),
        incarnation: 1,
        root_id: "root".to_owned(),
        authority: ExecdAuthority {
            root_id: "root".to_owned(),
            root_epoch: 1,
            authority_instance_id: "auth".to_owned(),
        },
        identity: ServiceIdentity {
            from_service_ready: true,
            endpoint: "test".to_owned(),
            control_key: [7; 32],
            executor_store_id: "store".to_owned(),
            pid: 1,
            creation_ticks: "1".to_owned(),
            boot_id: "boot".to_owned(),
            executor_instance_id: "inst".to_owned(),
            highest_accepted_epoch: 0,
            highest_admitted_operation_seq: 0,
        },
        barrier_items: Mutex::new(Vec::new()),
        next_op_seq: AtomicU64::new(1),
        admission_order: Mutex::new(()),
        pipe_custody: AtomicBool::new(false),
        merges_stderr: AtomicBool::new(false),
        tails_stderr: AtomicBool::new(false),
        orphan_reconcile: AtomicBool::new(false),
        queue_budget: Arc::new(Semaphore::new(MAX_EXECD_QUEUED_BYTES)),
        stop_writer: tokio::sync::Notify::new(),
        cmd_tx: Mutex::new(None),
        pending_global: Mutex::new(None),
        reconcile_waiters: Mutex::new(HashMap::new()),
        next_reconcile_waiter: AtomicU64::new(1),
        executions: Mutex::new(HashMap::new()),
        retired_acks: Mutex::new(HashMap::new()),
        failed_launches: Mutex::new(HashMap::new()),
        lost: Mutex::new(Vec::new()),
        child: Mutex::new(None),
        worker: Mutex::new(None),
        stopping: AtomicBool::new(false),
        failed: AtomicBool::new(false),
    });
    let (tx, mut rx) = tokio::sync::mpsc::channel(MAX_EXECD_COMMANDS);
    *lock_unpoisoned(&conn.cmd_tx) = Some(tx);
    let client = Arc::new(ExecdClient {
        config: ExecdClientConfig::direct_only(Path::new(".")),
        extra_env: Mutex::default(),
        backend: ClientBackend::Execd(Mutex::new(Arc::clone(&conn))),
        reconnect: None,
        closed: AtomicBool::new(false),
    });
    #[cfg(windows)]
    {
        let mut params = ExecdStartParams::new("scope", "test", ".");
        params.mode = StartMode::Pipe;
        let error = client
            .open_execution(params, ExecutionCallbacks::new(|_| {}, |_| {}))
            .err()
            .expect("legacy executor must reject pipe starts");
        assert!(error.contains("does not support pipe custody"));
        assert!(rx.try_recv().is_err());
    }
    let barrier = Arc::new(std::sync::Barrier::new(33));
    let workers: Vec<_> = (0..32)
        .map(|_| {
            let client = Arc::clone(&client);
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait();
                let params = ExecdStartParams::new("scope", "test", ".");
                client
                    .open_execution(params, ExecutionCallbacks::new(|_| {}, |_| {}))
                    .unwrap()
            })
        })
        .collect();
    barrier.wait();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    for seq in 1..=32 {
        let command = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(5), rx.recv()).await })
            .expect("start deadline");
        let frame = command.map(|command| command.bytes).expect("missing start");
        let frame: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(frame["type"], "start");
        assert_eq!(frame["operationSeq"], seq);
        conn.handle_json_value(&json!({
            "type": "started", "executionGenerationId": frame["executionGenerationId"], "pid": 1
        }))
        .unwrap();
    }
    let handles: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    let pending = {
        let client = Arc::clone(&client);
        thread::spawn(move || {
            let mut callbacks = ExecutionCallbacks::new(|_| {}, |_| {});
            let uncertain = Arc::new(AtomicBool::new(false));
            let flag = Arc::clone(&uncertain);
            callbacks.on_start_unconfirmed =
                Some(Arc::new(move || flag.store(true, Ordering::Release)));
            assert!(
                client
                    .open_execution(ExecdStartParams::new("scope", "test", "."), callbacks)
                    .is_err()
            );
            assert!(uncertain.load(Ordering::Acquire));
        })
    };
    assert!(rx.blocking_recv().is_some());
    conn.fail_all("disconnected before started");
    pending.join().unwrap();
    client.closed.store(true, Ordering::Release);
    drop(handles);
    lock_unpoisoned(&conn.executions).clear();
}

pub(super) fn managed_test_connection()
-> (Arc<ExecdConnection>, tokio::sync::mpsc::Receiver<IoCommand>) {
    let conn = Arc::new(ExecdConnection {
        recovery: None,
        recovery_receipt: Mutex::new(None),
        incarnation: 1,
        root_id: "00000000-0000-4000-8000-000000000001".to_owned(),
        authority: ExecdAuthority {
            root_id: "00000000-0000-4000-8000-000000000001".to_owned(),
            root_epoch: 1,
            authority_instance_id: "00000000-0000-4000-8000-000000000002".to_owned(),
        },
        identity: ServiceIdentity {
            from_service_ready: true,
            endpoint: "test".to_owned(),
            control_key: [7; 32],
            executor_store_id: "00000000-0000-4000-8000-000000000003".to_owned(),
            pid: 1,
            creation_ticks: "1".to_owned(),
            boot_id: "boot".to_owned(),
            executor_instance_id: "inst".to_owned(),
            highest_accepted_epoch: 0,
            highest_admitted_operation_seq: 0,
        },
        barrier_items: Mutex::new(Vec::new()),
        next_op_seq: AtomicU64::new(1),
        admission_order: Mutex::new(()),
        pipe_custody: AtomicBool::new(false),
        merges_stderr: AtomicBool::new(false),
        tails_stderr: AtomicBool::new(false),
        orphan_reconcile: AtomicBool::new(false),
        queue_budget: Arc::new(Semaphore::new(MAX_EXECD_QUEUED_BYTES)),
        stop_writer: tokio::sync::Notify::new(),
        cmd_tx: Mutex::new(None),
        pending_global: Mutex::new(None),
        reconcile_waiters: Mutex::new(HashMap::new()),
        next_reconcile_waiter: AtomicU64::new(1),
        executions: Mutex::new(HashMap::new()),
        retired_acks: Mutex::new(HashMap::new()),
        failed_launches: Mutex::new(HashMap::new()),
        lost: Mutex::new(Vec::new()),
        child: Mutex::new(None),
        worker: Mutex::new(None),
        stopping: AtomicBool::new(false),
        failed: AtomicBool::new(false),
    });
    let (tx, rx) = tokio::sync::mpsc::channel(MAX_EXECD_COMMANDS);
    *lock_unpoisoned(&conn.cmd_tx) = Some(tx);
    (conn, rx)
}

#[test]
fn late_stale_control_is_inert_only_without_an_active_slot() {
    #[derive(Debug)]
    struct NoWrites;
    impl ExecdRecovery for NoWrites {
        fn migration_id(&self) -> &str {
            "unused"
        }
        fn bind_store(&self, _: &str) -> Result<(), String> {
            Err("unused".into())
        }
        fn commit(&self, _: &str, _: Value) -> Result<Value, String> {
            Err("unused".into())
        }
        fn read(&self, _: &str, _: Value) -> Result<Value, String> {
            Err("unused".into())
        }
    }
    let (mut conn, _rx) = managed_test_connection();
    Arc::get_mut(&mut conn).expect("unique connection").recovery = Some(Arc::new(NoWrites));
    let frame = json!({"v":6,"rootId":conn.root_id,"type":"error","code":"control",
        "detail":"stale execution control","operationId":"00000000-0000-4000-8000-000000000004",
        "executionGenerationId":"00000000-0000-4000-8000-000000000004","operationSeq":1,
        "leaseId":"00000000-0000-4000-8000-000000000005",
        "streamGenerationId":"00000000-0000-4000-8000-000000000006"});
    assert!(conn.handle_json_value(&frame).is_ok());
    let mut malformed = frame.clone();
    malformed["leaseId"] = json!("invalid");
    assert!(conn.handle_json_value(&malformed).is_err());
    let mut different = frame.clone();
    different["detail"] = json!("retirement unconfirmed");
    assert!(conn.handle_json_value(&different).is_err());

    let mut execution = managed_test_execution(&conn, 1);
    let active = Arc::get_mut(&mut execution).expect("unique execution");
    active.execution_generation_id = frame["executionGenerationId"]
        .as_str()
        .expect("generation")
        .into();
    active.operation_id = frame["operationId"].as_str().expect("operation").into();
    active.stream_generation_id = frame["streamGenerationId"].as_str().expect("stream").into();
    lock_unpoisoned(&conn.executions).insert(
        active.execution_generation_id.clone(),
        ExecutionSlot {
            admitted: true,
            execution,
            callbacks: ExecutionCallbacks::new(|_| {}, |_| {}),
            start_waiter: None,
            readopt_waiter: None,
            output_cursor: 0,
        },
    );
    assert!(conn.handle_json_value(&frame).is_err());
}

#[test]
fn barrier_preserves_proof_and_rejects_partial_inventory_before_advancing() {
    let (conn, _rx) = managed_test_connection();
    let proof = json!({
        "executorConfirmed": true, "kernelEmpty": true,
        "resourcesJoined": true, "launchEffectsFenced": true
    });
    let mut frame = json!({
        "v":5, "type":"barrier", "rootId":conn.root_id, "rootEpoch":1,
        "authorityInstanceId":conn.authority.authority_instance_id,
        "executorStoreId":conn.identity.executor_store_id, "highestAcceptedEpoch":1,
        "highestAdmittedOperationSeq":4,
        "items":[{"operationId":"00000000-0000-4000-8000-000000000004","operationSeq":4,
            "executionGenerationId":"00000000-0000-4000-8000-000000000004",
            "leaseId":"00000000-0000-4000-8000-000000000005","scopeKey":"scope","state":"retired",
            "pid":null,"creationTicks":null,"jobName":null,"remainingLeaseMs":null,
            "exitCode":null,"finalFromByte":null,"finalToByte":null,"proof":proof}]
    });
    record_barrier(&conn, frame.clone()).unwrap();
    let recorded = lock_unpoisoned(&conn.barrier_items).clone();
    assert_eq!(serde_json::to_value(&recorded).unwrap()[0]["proof"], proof);
    frame["highestAdmittedOperationSeq"] = json!(9);
    frame["items"][0]["proof"]["kernelEmpty"] = json!(false);
    assert!(record_barrier(&conn, frame.clone()).is_err());
    frame["items"][0]["proof"] = Value::Null;
    assert!(record_barrier(&conn, frame.clone()).is_err());
    frame["items"][0]["state"] = json!("unresolved");
    assert!(decode_inventory(&conn, frame.clone()).is_ok());
    frame["items"][0]["proof"] = proof;
    assert!(record_barrier(&conn, frame.clone()).is_err());
    frame["items"][0].as_object_mut().unwrap().remove("proof");
    assert!(record_barrier(&conn, frame.clone()).is_err());
    frame["items"] = Value::Null;
    assert!(record_barrier(&conn, frame).is_err());
    assert_eq!(conn.next_op_seq.load(Ordering::Acquire), 5);
    assert_eq!(*lock_unpoisoned(&conn.barrier_items), recorded);
}

#[test]
fn inventory_rejects_wrong_authority_wire_and_overlapping_rows() {
    let (conn, _rx) = managed_test_connection();
    let item = json!({
        "operationId":"00000000-0000-4000-8000-000000000004", "operationSeq":2,
        "executionGenerationId":"00000000-0000-4000-8000-000000000004",
        "leaseId":"00000000-0000-4000-8000-000000000005", "scopeKey":"scope",
        "state":"orphaned", "pid":42, "creationTicks":"123", "jobName":"pgid:42",
        "remainingLeaseMs":10, "exitCode":null, "finalFromByte":null,
        "finalToByte":null, "proof":null
    });
    let mut second = item.clone();
    second["operationId"] = json!("00000000-0000-4000-8000-000000000006");
    second["executionGenerationId"] = second["operationId"].clone();
    second["leaseId"] = json!("00000000-0000-4000-8000-000000000007");
    second["operationSeq"] = json!(4);
    second["pid"] = json!(43);
    second["jobName"] = json!("pgid:43");
    let frame = json!({
        "v":5, "type":"inventory", "rootId":conn.root_id, "rootEpoch":1,
        "authorityInstanceId":conn.authority.authority_instance_id,
        "executorStoreId":conn.identity.executor_store_id, "highestAcceptedEpoch":1,
        "highestAdmittedOperationSeq":5, "items":[item, second]
    });
    assert!(decode_inventory(&conn, frame.clone()).is_ok());
    for (path, value) in [
        ("/v", json!(6)),
        ("/type", json!("opened")),
        ("/rootId", json!("00000000-0000-4000-8000-000000000008")),
        ("/rootEpoch", json!(2)),
        (
            "/authorityInstanceId",
            json!("00000000-0000-4000-8000-000000000009"),
        ),
        ("/executorStoreId", json!("not-a-uuid")),
        ("/highestAcceptedEpoch", json!(2)),
        ("/items/1/operationSeq", json!(2)),
        ("/items/1/operationSeq", json!(1)),
        ("/items/1/leaseId", frame["items"][0]["leaseId"].clone()),
        (
            "/items/1/operationId",
            frame["items"][0]["operationId"].clone(),
        ),
        (
            "/items/1/executionGenerationId",
            frame["items"][0]["executionGenerationId"].clone(),
        ),
        ("/items/1/jobName", frame["items"][0]["jobName"].clone()),
        ("/items/1/pid", json!(42)),
        ("/items/0/state", json!("unknown")),
        ("/items/0/proof", json!({"executorConfirmed":true})),
        ("/items/0/remainingLeaseMs", Value::Null),
        ("/items/0/finalFromByte", json!(0)),
    ] {
        let mut invalid = frame.clone();
        *invalid.pointer_mut(path).expect("fixture field") = value;
        assert!(decode_inventory(&conn, invalid).is_err(), "{path}");
    }
    let mut missing = frame.clone();
    missing["items"][0]
        .as_object_mut()
        .unwrap()
        .remove("exitCode");
    assert!(decode_inventory(&conn, missing).is_err());
    let mut extra = frame;
    extra["items"][0]["extra"] = json!(true);
    assert!(decode_inventory(&conn, extra).is_err());
}

pub(super) fn managed_test_execution(
    conn: &Arc<ExecdConnection>,
    i: u64,
) -> Arc<ExecdManagedExecution> {
    let key = i.to_string();
    Arc::new(ExecdManagedExecution {
        client: Arc::clone(conn),
        operation_id: key.clone(),
        operation_seq: i,
        execution_generation_id: key.clone(),
        lease_id: "lease".to_owned(),
        stream_generation_id: "stream".to_owned(),
        preserved_stream: None,
        readopt_operation: None,
        readopt_evidence: None,
        readopted_stream: OnceLock::new(),
        scope_key: "scope".to_owned(),
        mode: StartMode::Pipe,
        pid: AtomicU64::new(1),
        next_input_seq: Mutex::new(1),
        input_budget: Arc::new(Semaphore::new(MAX_EXECD_EXECUTION_INPUT_BYTES)),
        acknowledged: AtomicU64::new(0),
        exited: AtomicBool::new(false),
        retired: AtomicBool::new(false),
        close_requested: AtomicBool::new(false),
        retired_cv: (Mutex::new(None), Condvar::new()),
        stderr: None,
    })
}

#[test]
fn a_refused_launch_can_report_its_end_after_the_caller_gave_up() {
    #[derive(Debug, Default)]
    struct Journal(Mutex<Vec<String>>);
    impl ExecdRecovery for Journal {
        fn migration_id(&self) -> &str {
            "unused"
        }
        fn bind_store(&self, _: &str) -> Result<(), String> {
            Err("unused".into())
        }
        fn commit(&self, action: &str, _: Value) -> Result<Value, String> {
            lock_unpoisoned(&self.0).push(action.to_owned());
            Ok(json!({ "receipt": {} }))
        }
        fn read(&self, _: &str, _: Value) -> Result<Value, String> {
            Err("unused".into())
        }
    }
    let journal = Arc::new(Journal::default());
    let recovery: Arc<dyn ExecdRecovery> = journal.clone();
    let (mut conn, _rx) = managed_test_connection();
    Arc::get_mut(&mut conn).expect("unique connection").recovery = Some(recovery);
    let mut execution = managed_test_execution(&conn, 1);
    Arc::get_mut(&mut execution).expect("unique").lease_id =
        "00000000-0000-4000-8000-000000000005".to_owned();
    let mut frame = execution.execution_fields();
    let (tx, reply) = mpsc::channel();
    lock_unpoisoned(&conn.executions).insert(
        "1".to_owned(),
        ExecutionSlot {
            admitted: false,
            execution,
            callbacks: ExecutionCallbacks::new(|_| {}, |_| {}),
            start_waiter: Some(tx),
            readopt_waiter: None,
            output_cursor: 0,
        },
    );

    frame["type"] = json!("error");
    frame["code"] = json!("launch");
    frame["detail"] = json!("terminal launch failed");
    conn.handle_json_value(&frame).expect("launch error");
    assert!(reply.try_recv().expect("the caller hears of it").is_err());
    conn.forget_execution("1");

    // An error about what is left of the launch must not end the connection.
    frame["code"] = json!("retirement");
    conn.handle_json_value(&frame).expect("late error");

    frame["type"] = json!("retired");
    frame["proof"] = json!({
        "executorConfirmed": true, "kernelEmpty": true,
        "resourcesJoined": true, "launchEffectsFenced": true,
    });
    let mut foreign = frame.clone();
    foreign["leaseId"] = json!("00000000-0000-4000-8000-000000000009");
    assert!(conn.handle_json_value(&foreign).is_err());
    conn.handle_json_value(&frame).expect("late retirement");
    assert_eq!(
        *lock_unpoisoned(&journal.0),
        [
            "markLaunchAmbiguous",
            "dispatchRetirement",
            "completeExecutorRetirement"
        ]
    );
    assert!(lock_unpoisoned(&conn.failed_launches).is_empty());
    assert!(conn.handle_json_value(&frame).is_err(), "reported once");
}

#[test]
fn shutdown_leaves_pending_readoption_to_global_drain() {
    let (conn, mut rx) = managed_test_connection();
    let mut execution = managed_test_execution(&conn, 1);
    Arc::get_mut(&mut execution).unwrap().readopt_operation = Some(("readopt".to_owned(), 2));
    let (tx, _reply) = mpsc::channel();
    lock_unpoisoned(&conn.executions).insert(
        "1".to_owned(),
        ExecutionSlot {
            admitted: false,
            execution,
            callbacks: ExecutionCallbacks::new(|_| {}, |_| {}),
            start_waiter: None,
            readopt_waiter: Some(tx),
            output_cursor: 0,
        },
    );
    let client = ExecdClient {
        config: ExecdClientConfig::direct_only(Path::new(".")),
        extra_env: Mutex::default(),
        backend: ClientBackend::Execd(Mutex::new(Arc::clone(&conn))),
        reconnect: None,
        closed: AtomicBool::new(false),
    };
    let worker = thread::spawn(move || client.clean_shutdown());
    let frame = rx
        .blocking_recv()
        .map(|command| command.bytes)
        .expect("missing shutdown");
    assert_eq!(
        serde_json::from_slice::<Value>(&frame).unwrap()["type"],
        "shutdown"
    );
    conn.handle_json_value(&json!({"type":"shutdown-complete"}))
        .unwrap();
    worker.join().unwrap().unwrap();
    conn.forget_execution("1");
}

#[test]
fn failed_close_enqueue_can_be_retried_without_claiming_retirement() {
    let (conn, rx) = managed_test_connection();
    let execution = managed_test_execution(&conn, 1);
    drop(rx);
    assert!(execution.request_close().is_err());
    assert!(!execution.close_requested.load(Ordering::Acquire));
    assert!(lock_unpoisoned(&execution.retired_cv.0).is_none());

    let (tx, mut rx) = tokio::sync::mpsc::channel(MAX_EXECD_COMMANDS);
    *lock_unpoisoned(&conn.cmd_tx) = Some(tx);
    execution.request_close().expect("retry close");
    assert!(rx.try_recv().is_ok());
    execution.mark_retired();
    assert!(execution.close().expect("confirmed close"));
}

#[test]
fn terminal_interrupt_requests_close_without_waiting_for_retirement() {
    let (conn, mut rx) = managed_test_connection();
    let execution = managed_test_execution(&conn, 1);
    let handle = ExecdExecutionHandle {
        backend: ExecutionBackend::Execd(Arc::clone(&execution)),
    };
    handle.request_close().unwrap();
    handle.request_close().unwrap();
    assert!(rx.try_recv().is_ok());
    assert!(rx.try_recv().is_err());
    assert!(!execution.retired.load(Ordering::Acquire));
    execution.mark_retired();
    assert!(handle.close().unwrap());
}

#[test]
fn shutdown_sends_every_close_before_waiting_for_retirement() {
    let (conn, mut rx) = managed_test_connection();
    let active = [
        managed_test_execution(&conn, 1),
        managed_test_execution(&conn, 2),
    ];
    let draining = active.clone();
    let worker =
        thread::spawn(move || ExecdManagedExecution::drain_all(&draining, SHUTDOWN_DRAIN_TIMEOUT));
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    rt.block_on(async {
        for exec in &active {
            let frame = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .map(|command| command.bytes)
                .expect("missing close");
            let value: Value = serde_json::from_slice(&frame).unwrap();
            assert_eq!(value["type"], "close");
            assert_eq!(value["executionGenerationId"], exec.execution_generation_id);
        }
    });
    active[0].mark_retirement_unconfirmed();
    active[1].mark_retired();
    worker.join().unwrap();
    assert!(!active[0].retired.load(Ordering::Acquire));
    assert!(active[1].retired.load(Ordering::Acquire));
}

#[test]
fn concurrent_output_ack_survives_retirement_handoff() {
    let (conn, mut rx) = managed_test_connection();
    let client = ExecdClient {
        config: ExecdClientConfig::direct_only(Path::new(".")),
        extra_env: Mutex::default(),
        backend: ClientBackend::Execd(Mutex::new(Arc::clone(&conn))),
        reconnect: None,
        closed: AtomicBool::new(true),
    };
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for i in 0..1000 {
                let key = i.to_string();
                barrier.wait();
                client.send_output_ack(&key, 1).unwrap();
            }
        });
        for i in 0..1000 {
            let key = i.to_string();
            lock_unpoisoned(&conn.executions).insert(
                key.clone(),
                ExecutionSlot {
                    admitted: true,
                    execution: managed_test_execution(&conn, i),
                    callbacks: ExecutionCallbacks::new(|_| {}, |_| {}),
                    start_waiter: None,
                    readopt_waiter: None,
                    output_cursor: 1,
                },
            );
            let event = json!({"type":"retired","executionGenerationId":key});
            barrier.wait();
            conn.handle_json_value(&event).unwrap();
        }
    });
    for i in 0..1000 {
        let frame = rx.try_recv().expect("missing output ack").bytes;
        let frame: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(frame["type"], "output-ack");
        assert_eq!(frame["executionGenerationId"], i.to_string());
    }
    assert!(lock_unpoisoned(&conn.retired_acks).is_empty());
}

#[test]
fn direct_handle_late_ack_releases_retired_tail() {
    let (conn, mut rx) = managed_test_connection();
    let execution = managed_test_execution(&conn, 42);
    let key = execution.execution_generation_id.clone();
    let handle = ExecdExecutionHandle {
        backend: ExecutionBackend::Execd(Arc::clone(&execution)),
    };
    lock_unpoisoned(&conn.executions).insert(
        key.clone(),
        ExecutionSlot {
            admitted: true,
            execution,
            callbacks: ExecutionCallbacks::new(|_| {}, |_| {}),
            start_waiter: None,
            readopt_waiter: None,
            output_cursor: 10,
        },
    );
    conn.handle_json_value(&json!({"type":"retired", "executionGenerationId":key}))
        .expect("retirement");
    assert!(lock_unpoisoned(&conn.retired_acks).contains_key(&key));
    for high_water in [4, 10] {
        handle.send_output_ack(high_water).expect("late ack");
        let frame = rx
            .try_recv()
            .ok()
            .map(|command| command.bytes)
            .expect("late ack frame");
        let frame: Value = serde_json::from_slice(&frame).expect("ack frame");
        assert_eq!(frame["type"], "output-ack");
        assert_eq!(frame["executionGenerationId"], key);
        assert_eq!(frame["committedHighWaterByte"], high_water);
        assert_eq!(
            lock_unpoisoned(&conn.retired_acks).contains_key(&key),
            high_water < 10
        );
    }
}

#[test]
fn managed_retirement_releases_callbacks_and_accepts_duplicate_retirement() {
    let (conn, mut rx) = managed_test_connection();
    for i in 0..1000 {
        let key = i.to_string();
        let mut execution = managed_test_execution(&conn, i);
        if i == 1 {
            let execution = Arc::get_mut(&mut execution).expect("unique execution");
            execution.preserved_stream = Some("preserved".to_owned());
            execution.readopt_operation = Some(("readopt".to_owned(), 100));
        }
        let payload = Arc::new(vec![0u8; 1024]);
        let weak = Arc::downgrade(&payload);
        let callbacks = ExecutionCallbacks::new(
            move |_| {
                let _ = payload.len();
            },
            |_| {},
        );
        lock_unpoisoned(&conn.executions).insert(
            key.clone(),
            ExecutionSlot {
                admitted: false,
                execution: Arc::clone(&execution),
                callbacks,
                start_waiter: None,
                readopt_waiter: None,
                output_cursor: 1,
            },
        );
        if i < 2 {
            let (tx, reply) = mpsc::channel();
            let kind = {
                let mut map = lock_unpoisoned(&conn.executions);
                let slot = map.get_mut(&key).unwrap();
                assert!(!slot.admitted);
                if i == 0 {
                    slot.start_waiter = Some(tx);
                    "started"
                } else {
                    slot.readopt_waiter = Some(tx);
                    "readopted"
                }
            };
            conn.renew_leases();
            assert!(rx.try_recv().is_err());
            let response = if i == 1 {
                json!({
                    "type":kind, "operationId":"readopt", "operationSeq":100,
                    "executionGenerationId":key, "leaseId":"lease",
                    "streamGenerationId":"preserved", "continuity":"preserved",
                    "retainedFromByte":0, "retainedToByte":1, "disconnectByte":1,
                    "replayFromByte":1, "highestInputSeq":0, "cols":80, "rows":24
                })
            } else {
                json!({"type":kind, "executionGenerationId":key})
            };
            conn.handle_json_value(&response).unwrap();
            assert!(reply.try_recv().unwrap().is_ok());
            conn.renew_leases();
            let frame = rx.try_recv().unwrap().bytes;
            assert_eq!(
                serde_json::from_slice::<Value>(&frame).unwrap()["type"],
                "renew"
            );
        }
        if i != 0 {
            execution.send_output_ack(1).unwrap();
            assert!(rx.try_recv().is_ok());
        }
        conn.handle_json_value(
            &json!({"type": "exited", "executionGenerationId": key, "exitCode": 0}),
        )
        .unwrap();
        conn.handle_json_value(&json!({"type": "retired", "executionGenerationId": key}))
            .unwrap();
        conn.handle_json_value(&json!({"type": "retired", "executionGenerationId": key}))
            .unwrap();
        assert!(execution.retired.load(Ordering::Acquire));
        assert!(lock_unpoisoned(&conn.executions).is_empty());
        assert!(weak.upgrade().is_none());
        if i == 0 {
            assert!(lock_unpoisoned(&conn.retired_acks).contains_key(&key));
            let client = ExecdClient {
                config: ExecdClientConfig::direct_only(Path::new(".")),
                extra_env: Mutex::default(),
                backend: ClientBackend::Execd(Mutex::new(Arc::clone(&conn))),
                reconnect: None,
                closed: AtomicBool::new(true),
            };
            client.send_output_ack(&key, 1).unwrap();
            let frame = rx
                .try_recv()
                .ok()
                .map(|command| command.bytes)
                .expect("missing late ack");
            let frame: Value = serde_json::from_slice(&frame).unwrap();
            assert_eq!(frame["type"], "output-ack");
            assert_eq!(frame["committedHighWaterByte"], 1);
        }
        assert!(lock_unpoisoned(&conn.retired_acks).is_empty());
    }
}

#[test]
fn clean_shutdown_unblocks_promptly_when_io_loop_exits_while_stopping() {
    let dir = tempfile::tempdir().expect("tempdir");
    let conn = Arc::new(ExecdConnection {
        recovery: None,
        recovery_receipt: Mutex::new(None),
        incarnation: 1,
        root_id: "root-1".to_owned(),
        authority: ExecdAuthority {
            root_id: "root-1".to_owned(),
            root_epoch: 1,
            authority_instance_id: "auth-1".to_owned(),
        },
        identity: ServiceIdentity {
            from_service_ready: true,
            endpoint: dir.path().join("sock").display().to_string(),
            control_key: [7u8; 32],
            executor_store_id: "store-1".to_owned(),
            pid: 1,
            creation_ticks: "1".to_owned(),
            boot_id: "boot-1".to_owned(),
            executor_instance_id: "inst-1".to_owned(),
            highest_accepted_epoch: 0,
            highest_admitted_operation_seq: 0,
        },
        barrier_items: Mutex::new(Vec::new()),
        next_op_seq: AtomicU64::new(1),
        admission_order: Mutex::new(()),
        pipe_custody: AtomicBool::new(false),
        merges_stderr: AtomicBool::new(false),
        tails_stderr: AtomicBool::new(false),
        orphan_reconcile: AtomicBool::new(false),
        queue_budget: Arc::new(Semaphore::new(MAX_EXECD_QUEUED_BYTES)),
        stop_writer: tokio::sync::Notify::new(),
        cmd_tx: Mutex::new(None),
        pending_global: Mutex::new(None),
        reconcile_waiters: Mutex::new(HashMap::new()),
        next_reconcile_waiter: AtomicU64::new(1),
        executions: Mutex::new(HashMap::new()),
        retired_acks: Mutex::new(HashMap::new()),
        failed_launches: Mutex::new(HashMap::new()),
        lost: Mutex::new(Vec::new()),
        child: Mutex::new(None),
        worker: Mutex::new(None),
        stopping: AtomicBool::new(true),
        failed: AtomicBool::new(false),
    });
    let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(MAX_EXECD_COMMANDS);
    *lock_unpoisoned(&conn.cmd_tx) = Some(cmd_tx);
    let waiter = Arc::clone(&conn);
    let handle = thread::spawn(move || {
        let req = json!({"type": "shutdown"});
        waiter.request_global_with_timeout("shutdown-complete", &req, CONTROL_REQUEST_TIMEOUT)
    });
    // Wait until request_global_with_timeout has registered pending_global and queued the frame.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let _ = rt.block_on(async { cmd_rx.recv().await });
    let started = Instant::now();
    conn.cancel_pending_global("Executor service I/O loop exited.");
    let result = handle.join().expect("request thread");
    assert!(result.is_err());
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(
        conn.request_global_with_timeout(
            "shutdown-complete",
            &json!({"type": "shutdown"}),
            CONTROL_REQUEST_TIMEOUT,
        )
        .is_err()
    );
}

#[test]
fn execd_retirement_error_unblocks_close_immediately_as_unconfirmed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let conn = Arc::new(ExecdConnection {
        recovery: None,
        recovery_receipt: Mutex::new(None),
        incarnation: 1,
        root_id: "root-ret".to_owned(),
        authority: ExecdAuthority {
            root_id: "root-ret".to_owned(),
            root_epoch: 1,
            authority_instance_id: "auth-ret".to_owned(),
        },
        identity: ServiceIdentity {
            from_service_ready: true,
            endpoint: dir.path().join("sock").display().to_string(),
            control_key: [9u8; 32],
            executor_store_id: "store-ret".to_owned(),
            pid: 1,
            creation_ticks: "1".to_owned(),
            boot_id: "boot-ret".to_owned(),
            executor_instance_id: "inst-ret".to_owned(),
            highest_accepted_epoch: 0,
            highest_admitted_operation_seq: 0,
        },
        barrier_items: Mutex::new(Vec::new()),
        next_op_seq: AtomicU64::new(1),
        admission_order: Mutex::new(()),
        pipe_custody: AtomicBool::new(false),
        merges_stderr: AtomicBool::new(false),
        tails_stderr: AtomicBool::new(false),
        orphan_reconcile: AtomicBool::new(false),
        retired_acks: Mutex::new(HashMap::new()),
        failed_launches: Mutex::new(HashMap::new()),
        lost: Mutex::new(Vec::new()),
        queue_budget: Arc::new(Semaphore::new(MAX_EXECD_QUEUED_BYTES)),
        stop_writer: tokio::sync::Notify::new(),
        cmd_tx: Mutex::new(None),
        pending_global: Mutex::new(None),
        reconcile_waiters: Mutex::new(HashMap::new()),
        next_reconcile_waiter: AtomicU64::new(1),
        executions: Mutex::new(HashMap::new()),
        child: Mutex::new(None),
        worker: Mutex::new(None),
        stopping: AtomicBool::new(false),
        failed: AtomicBool::new(false),
    });
    let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(MAX_EXECD_COMMANDS);
    *lock_unpoisoned(&conn.cmd_tx) = Some(cmd_tx);
    let gen_id = "00000000-0000-4000-8000-000000000001".to_owned();
    let exec = Arc::new(ExecdManagedExecution {
        client: Arc::clone(&conn),
        operation_id: gen_id.clone(),
        operation_seq: 1,
        execution_generation_id: gen_id.clone(),
        lease_id: "00000000-0000-4000-8000-000000000002".to_owned(),
        stream_generation_id: "00000000-0000-4000-8000-000000000003".to_owned(),
        preserved_stream: None,
        readopt_operation: None,
        readopt_evidence: None,
        readopted_stream: OnceLock::new(),
        scope_key: "scope".to_owned(),
        mode: StartMode::Pty,
        pid: AtomicU64::new(42),
        next_input_seq: Mutex::new(1),
        input_budget: Arc::new(Semaphore::new(MAX_EXECD_EXECUTION_INPUT_BYTES)),
        acknowledged: AtomicU64::new(0),
        exited: AtomicBool::new(false),
        retired: AtomicBool::new(false),
        close_requested: AtomicBool::new(false),
        retired_cv: (Mutex::new(None), Condvar::new()),
        stderr: None,
    });
    lock_unpoisoned(&conn.executions).insert(
        gen_id.to_ascii_lowercase(),
        ExecutionSlot {
            admitted: false,
            execution: Arc::clone(&exec),
            callbacks: ExecutionCallbacks::new(|_| {}, |_| {}),
            start_waiter: None,
            readopt_waiter: None,
            output_cursor: 0,
        },
    );
    let exec_close = Arc::clone(&exec);
    let handle = thread::spawn(move || exec_close.close());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let _ = rt.block_on(async { cmd_rx.recv().await });
    let started = Instant::now();
    conn.handle_json_value(&json!({
        "type": "error",
        "rootId": "root-ret",
        "executionGenerationId": gen_id,
        "code": "retirement",
        "detail": "retirement unconfirmed",
    }))
    .expect("handle retirement error");
    let confirmed = handle.join().expect("close thread").expect("close ok");
    assert!(!confirmed);
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(!exec.close().expect("unconfirmed close"));
    lock_unpoisoned(&conn.executions)
        .get_mut(&gen_id)
        .unwrap()
        .admitted = true;
    conn.renew_leases();
    exec.send_renew().expect("stale renewal snapshot");
    assert!(cmd_rx.try_recv().is_err());
    assert!(lock_unpoisoned(&conn.executions).contains_key(&gen_id));
    conn.handle_json_value(&json!({"type":"retired", "executionGenerationId":gen_id}))
        .unwrap();
    assert!(exec.close().expect("late retirement"));
    assert!(lock_unpoisoned(&conn.executions).is_empty());
}

/// An executor from an older app refuses a mode it does not know, so it must
/// keep receiving the mode it understands.
#[test]
fn only_an_executor_that_merges_stderr_is_asked_to() {
    let mut params = ExecdStartParams::new("scope", "test", ".");
    params.mode = StartMode::Pipe;
    assert_eq!(start_mode_name(&params, true, true), "pipe");
    params.merge_stderr = true;
    assert_eq!(start_mode_name(&params, false, true), "pipe");
    assert_eq!(start_mode_name(&params, true, true), "pipe-merged");
    params.mode = StartMode::Pty;
    assert_eq!(start_mode_name(&params, true, true), "pty");
}

#[test]
fn only_an_executor_that_keeps_stderr_is_asked_to() {
    let mut params = ExecdStartParams::new("scope", "test", ".");
    params.mode = StartMode::Pipe;
    params.tail_stderr = true;
    assert_eq!(start_mode_name(&params, true, false), "pipe");
    assert_eq!(start_mode_name(&params, true, true), "pipe-tail");
    // Joined output already carries it.
    params.merge_stderr = true;
    assert_eq!(start_mode_name(&params, true, true), "pipe-merged");
    assert_eq!(start_mode_name(&params, false, true), "pipe");
    params.merge_stderr = false;
    params.mode = StartMode::Pty;
    assert_eq!(start_mode_name(&params, true, true), "pty");
}

fn keeping_stderr(conn: &Arc<ExecdConnection>) -> ExecdExecutionHandle {
    let mut execution = managed_test_execution(conn, 1);
    Arc::get_mut(&mut execution)
        .expect("unshared execution")
        .stderr = Some(Default::default());
    ExecdExecutionHandle {
        backend: ExecutionBackend::Execd(execution),
    }
}

fn managed(handle: &ExecdExecutionHandle) -> &ExecdManagedExecution {
    match &handle.backend {
        ExecutionBackend::Execd(execution) => Some(execution),
        ExecutionBackend::Direct(_) => None,
    }
    .expect("managed execution")
}

fn sent(rx: &mut tokio::sync::mpsc::Receiver<IoCommand>) -> Value {
    let command = rx.blocking_recv().expect("request");
    serde_json::from_slice(&command.bytes).expect("request frame")
}

#[test]
fn a_take_answers_only_its_own_request_and_a_clear_waits_for_none() {
    let (conn, mut rx) = managed_test_connection();
    let handle = keeping_stderr(&conn);
    handle.clear_stderr_tail();
    let cleared = sent(&mut rx);
    assert_eq!(cleared["type"], "stderr-take");
    std::thread::scope(|scope| {
        let taken = scope.spawn(|| handle.take_stderr_tail());
        let request = sent(&mut rx);
        assert_ne!(request["takeId"], cleared["takeId"]);
        let replies = managed(&handle).stderr.as_ref().expect("kept stderr");
        // The clear's reply arrives first and is dropped.
        replies.deliver(&json!({"takeId": cleared["takeId"], "data": STANDARD.encode("earlier")}));
        replies.deliver(&json!({"takeId": request["takeId"], "data": STANDARD.encode("later")}));
        assert_eq!(taken.join().expect("take").as_deref(), Some("later"));
    });
}

#[test]
fn a_take_that_cannot_be_answered_does_not_hang() {
    let (conn, mut rx) = managed_test_connection();
    let handle = keeping_stderr(&conn);
    let started = Instant::now();
    // No reply at all.
    assert_eq!(handle.take_stderr_tail(), None);
    assert!(started.elapsed() < Duration::from_secs(5));
    let _ = rx.try_recv();
    // The execution is lost while the take waits.
    std::thread::scope(|scope| {
        let taken = scope.spawn(|| handle.take_stderr_tail());
        sent(&mut rx);
        managed(&handle).mark_retirement_unconfirmed();
        assert_eq!(taken.join().expect("take"), None);
    });
    // A launch that did not ask sends nothing: an executor without the
    // capability never sees the request.
    drop(rx);
    let (conn, mut rx) = managed_test_connection();
    let handle = ExecdExecutionHandle {
        backend: ExecutionBackend::Execd(managed_test_execution(&conn, 1)),
    };
    handle.clear_stderr_tail();
    assert_eq!(handle.take_stderr_tail(), None);
    assert!(rx.try_recv().is_err());
}

#[test]
fn orphan_reconcile_respects_capability_and_wakes_on_reconcile_unresolved() {
    let (conn, mut rx) = managed_test_connection();
    let gen_id = "00000000-0000-4000-8000-000000000010";
    let lease_id = "00000000-0000-4000-8000-000000000011";
    let mut orphans = HashMap::new();
    orphans.insert(
        gen_id.to_owned(),
        json!({
            "executionGenerationId": gen_id,
            "operationId": gen_id,
            "operationSeq": 7,
            "scopeKey": "pi:thread-x",
            "leaseId": lease_id,
            "state": "unresolved"
        }),
    );
    *lock_unpoisoned(&conn.recovery_receipt) =
        Some(recovery::FencedInventory::test_active(orphans));

    // Without capability: sends nothing and returns immediately.
    recovery::retire_non_terminal_orphans(&conn);
    recovery::reconcile_scopes(&conn, &["pi:thread-x".to_owned()], Duration::from_secs(5));
    assert!(rx.try_recv().is_err());

    // With capability: sends reconcile-scope and wakes promptly on reconcile-unresolved.
    conn.orphan_reconcile.store(true, Ordering::Release);
    let started = Instant::now();
    std::thread::scope(|scope| {
        let waiter = scope.spawn(|| {
            recovery::reconcile_scopes(&conn, &["pi:thread-x".to_owned()], Duration::from_secs(5));
        });
        let req = sent(&mut rx);
        assert_eq!(req["type"], "reconcile-scope");
        assert_eq!(req["executionGenerationId"], gen_id);
        let reply = json!({
            "v": 6,
            "type": "reconcile-unresolved",
            "rootId": conn.root_id,
            "operationId": gen_id,
            "operationSeq": 7,
            "executionGenerationId": gen_id,
            "leaseId": lease_id,
            "state": "unresolved"
        });
        let generation = recovery::reconcile_unresolved(&conn, &reply).expect("valid reply");
        conn.wake_reconcile_waiters(&generation, false);
        waiter.join().expect("reconcile_scopes join");
    });
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "reconcile-unresolved must wake waiter immediately"
    );
}

#[test]
fn duplicate_orphan_retired_is_idempotent_and_rejects_mismatched_proof() {
    let (conn, _rx) = managed_test_connection();
    let gen_id = "00000000-0000-4000-8000-000000000020";
    let lease_id = "00000000-0000-4000-8000-000000000021";
    let item = json!({
        "executionGenerationId": gen_id,
        "operationId": gen_id,
        "operationSeq": 9,
        "scopeKey": "pi:thread-dup",
        "leaseId": lease_id,
        "state": "orphaned"
    });
    let proof = json!({
        "executorConfirmed": true,
        "kernelEmpty": true,
        "resourcesJoined": true,
        "launchEffectsFenced": true
    });
    let mut inventory = recovery::FencedInventory::test_active(HashMap::new());
    inventory
        .retired_orphans
        .insert(gen_id.to_owned(), (item, proof.clone()));
    *lock_unpoisoned(&conn.recovery_receipt) = Some(inventory);

    let frame = json!({
        "v": 6,
        "type": "orphan-retired",
        "rootId": conn.root_id,
        "operationId": gen_id,
        "operationSeq": 9,
        "executionGenerationId": gen_id,
        "leaseId": lease_id,
        "proof": proof
    });
    assert_eq!(
        recovery::orphan_retired(&conn, &frame),
        Ok((gen_id.to_owned(), true))
    );

    // Mismatched proof must still be rejected.
    let mut bad_proof = frame.clone();
    bad_proof["proof"]["kernelEmpty"] = json!(false);
    assert!(recovery::orphan_retired(&conn, &bad_proof).is_err());

    // Mismatched lease must still be rejected.
    let mut bad_lease = frame.clone();
    bad_lease["leaseId"] = json!("00000000-0000-4000-8000-000000000099");
    assert!(recovery::orphan_retired(&conn, &bad_lease).is_err());

    // Completely unknown generation must still be rejected.
    let mut unknown = frame;
    unknown["executionGenerationId"] = json!("00000000-0000-4000-8000-000000000098");
    assert!(recovery::orphan_retired(&conn, &unknown).is_err());
}

#[test]
fn non_terminal_orphan_retirement_covers_starting_exited_retiring_and_muse_view() {
    let (conn, mut rx) = managed_test_connection();
    conn.orphan_reconcile.store(true, Ordering::Release);
    let mut orphans = HashMap::new();
    let cases = [
        (
            "00000000-0000-4000-8000-000000000101",
            1,
            "pi:t-start",
            "starting",
        ),
        (
            "00000000-0000-4000-8000-000000000102",
            2,
            "muse:t-exit",
            "exited",
        ),
        (
            "00000000-0000-4000-8000-000000000103",
            3,
            "muse-view:t-retire",
            "retiring",
        ),
        (
            "00000000-0000-4000-8000-000000000104",
            4,
            "pi:t-orphan",
            "orphaned",
        ),
        (
            "00000000-0000-4000-8000-000000000105",
            5,
            "raw-terminal",
            "orphaned",
        ),
        (
            "00000000-0000-4000-8000-000000000106",
            6,
            "pi:t-unres",
            "unresolved",
        ),
    ];
    for (gen_id, seq, scope, state) in cases {
        orphans.insert(
            gen_id.to_owned(),
            json!({
                "executionGenerationId": gen_id,
                "operationId": gen_id,
                "operationSeq": seq,
                "scopeKey": scope,
                "leaseId": "00000000-0000-4000-8000-000000000199",
                "state": state
            }),
        );
    }
    *lock_unpoisoned(&conn.recovery_receipt) =
        Some(recovery::FencedInventory::test_active(orphans));

    // Startup non-terminal retirement sends retire-orphan for all structured
    // scopes in orphaned/starting/exited/retiring, skipping raw terminals and unresolved.
    recovery::retire_non_terminal_orphans(&conn);
    let mut sent_ids = std::collections::BTreeSet::new();
    while let Ok(cmd) = rx.try_recv() {
        let frame: Value = serde_json::from_slice(&cmd.bytes).expect("frame json");
        assert_eq!(frame["type"], "retire-orphan");
        sent_ids.insert(
            frame["executionGenerationId"]
                .as_str()
                .expect("gen id")
                .to_owned(),
        );
    }
    assert_eq!(
        sent_ids,
        std::collections::BTreeSet::from([
            "00000000-0000-4000-8000-000000000101".to_owned(),
            "00000000-0000-4000-8000-000000000102".to_owned(),
            "00000000-0000-4000-8000-000000000103".to_owned(),
            "00000000-0000-4000-8000-000000000104".to_owned(),
        ])
    );

    // Thread scope helpers map muse-view:<threadId> to <threadId> and include it in scopes.
    let scopes = ExecdClient::thread_scopes("t-retire");
    assert!(scopes.iter().any(|s| s == "muse-view:t-retire"));
    let mapped: Vec<&str> = ExecdClient::thread_ids_for_scope("muse-view:t-retire").collect();
    assert!(mapped.contains(&"t-retire"));

    // On-demand reconcile_scopes sends retire-orphan for starting/retiring/exited
    // (so live orphaned controllers are actually stopped rather than returning
    // reconcile-unresolved) and reconcile-scope for unresolved.
    std::thread::scope(|scope| {
        let waiter = scope.spawn(|| {
            recovery::reconcile_scopes(
                &conn,
                &["pi:t-start".to_owned(), "muse-view:t-retire".to_owned()],
                Duration::from_secs(5),
            );
        });
        let mut seen = HashMap::new();
        for _ in 0..2 {
            let req = sent(&mut rx);
            let id = req["executionGenerationId"]
                .as_str()
                .expect("gen id")
                .to_owned();
            seen.insert(id.clone(), req["type"].as_str().expect("type").to_owned());
            conn.wake_reconcile_waiters(&id, true);
        }
        waiter.join().expect("reconcile_scopes join");
        assert_eq!(
            seen.get("00000000-0000-4000-8000-000000000101")
                .map(String::as_str),
            Some("retire-orphan")
        );
        assert_eq!(
            seen.get("00000000-0000-4000-8000-000000000103")
                .map(String::as_str),
            Some("retire-orphan")
        );
    });
}
