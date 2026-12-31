#![cfg(unix)]
#![allow(clippy::expect_used)]
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const ROOT: &str = "3b241101-e2bb-4255-8caf-4136c566a962";
const INSTANCE: &str = "3b241101-e2bb-4255-8caf-4136c566a963";
const AUTHORITY: &str = "3b241101-e2bb-4255-8caf-4136c566a964";

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for block in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn hmac(key: &[u8; 32], data: &[u8]) -> String {
    let mut block = [0u8; 64];
    block[..32].copy_from_slice(key);
    let mut inner: Vec<u8> = block.iter().map(|b| b ^ 0x36).collect();
    inner.extend_from_slice(data);
    let inner_hash = sha256(&inner);
    let mut outer: Vec<u8> = block.iter().map(|b| b ^ 0x5c).collect();
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn line_reader<R: std::io::Read + Send + 'static>(reader: R) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffered = BufReader::new(reader);
        let mut line = String::new();
        loop {
            line.clear();
            match buffered.read_line(&mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {
                    if tx.send(line.trim_end_matches('\n').to_owned()).is_err() {
                        return;
                    }
                }
            }
        }
    });
    rx
}

fn next_frame(rx: &mpsc::Receiver<String>) -> Value {
    let line = rx
        .recv_timeout(Duration::from_secs(15))
        .expect("timed out waiting for a frame");
    serde_json::from_str(&line).expect("frame JSON")
}

fn unique_dir() -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "poracode-execd-posix-test-{}-{nanos}-{seq}",
        std::process::id()
    ))
}

struct ServeFixture {
    child: Child,
    socket: UnixStream,
    frames: mpsc::Receiver<String>,
}

impl ServeFixture {
    fn send(&mut self, frame: Value) {
        writeln!(self.socket, "{frame}").expect("write frame");
        self.socket.flush().expect("flush frame");
    }
    fn next(&self) -> Value {
        next_frame(&self.frames)
    }
}

fn exec_fields(id: &str, seq: u64) -> Value {
    json!({"operationId":id,"operationSeq":seq,"executionGenerationId":id,
        "leaseId":uuid_like(seq * 7 + 1),"streamGenerationId":uuid_like(seq * 7 + 2)})
}

fn uuid_like(seed: u64) -> String {
    format!("3b241101-e2bb-4255-8caf-4136c566a9{seed:02x}")
}

#[test]
fn serve_handshake_start_io_resize_inventory_close_and_shutdown() {
    let dir = unique_dir();
    std::fs::create_dir_all(&dir).expect("state dir");
    let endpoint = format!(
        "/tmp/pxd-{}-{}.sock",
        std::process::id(),
        uuid_like(9).replace('-', "")
    );
    let _ = std::fs::remove_file(&endpoint);
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", dir.to_string_lossy().as_ref()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn serve");
    let mut stdin = child.stdin.take().expect("serve stdin");
    writeln!(
        stdin,
        "{}",
        json!({"rootId":ROOT,"executorInstanceId":INSTANCE,"pipeEndpoint":endpoint,
            "controlKey":"ab".repeat(32),"protocolVersion":5,"storeMode":"create"})
    )
    .expect("provision");
    drop(stdin);
    let stdout = child.stdout.take().expect("serve stdout");
    let ready_rx = line_reader(stdout);
    let ready = next_frame(&ready_rx);
    assert_eq!(ready["type"], "service-ready");
    assert_eq!(ready["protocolVersion"], 5);
    assert_eq!(ready["executorVersion"], "0.5.0");
    assert!(
        ready["capabilities"]
            .as_array()
            .is_some_and(|caps| caps.iter().any(|c| c == "posix-pty-v1"))
    );

    let socket = UnixStream::connect(&endpoint).expect("connect uds");
    socket
        .set_read_timeout(Some(Duration::from_secs(15)))
        .expect("read timeout");
    let read_half = socket.try_clone().expect("clone socket");
    let frames = line_reader(read_half);
    let mut fixture = ServeFixture {
        child,
        socket,
        frames,
    };

    let challenge_line = fixture
        .frames
        .recv_timeout(Duration::from_secs(15))
        .expect("challenge");
    let challenge: Value = serde_json::from_str(&challenge_line).expect("challenge JSON");
    assert_eq!(challenge["type"], "server-challenge");
    assert_eq!(challenge["pipeEndpoint"], endpoint);

    let client_nonce = "cd".repeat(24);
    let key = [0xabu8; 32];
    let mut transcript = Vec::new();
    for field in [
        b"execd-v3".as_slice(),
        challenge_line.as_bytes(),
        endpoint.as_bytes(),
        ROOT.as_bytes(),
        b"1",
        AUTHORITY.as_bytes(),
        b"1",
        client_nonce.as_bytes(),
    ] {
        transcript.extend_from_slice(field);
        transcript.push(0);
    }
    let client_proof = hmac(&key, &transcript);
    fixture.send(
        json!({"type":"connect","rootId":ROOT,"executorInstanceId":INSTANCE,
        "protocolVersion":5,"clientNonce":client_nonce,"rootEpoch":1,
        "authorityInstanceId":AUTHORITY,"incarnation":1,"clientProof":client_proof}),
    );
    let accepted = fixture.next();
    assert_eq!(accepted["type"], "connect-accept");
    let mut server_transcript = transcript.clone();
    server_transcript.push(1);
    assert_eq!(accepted["serverProof"], hmac(&key, &server_transcript));

    let barrier = fixture.next();
    assert_eq!(barrier["type"], "barrier");
    assert_eq!(barrier["items"], json!([]));

    fixture.send(
        json!({"v":5,"rootId":ROOT,"type":"open","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    assert_eq!(fixture.next()["type"], "opened");

    fixture.send(json!({"v":5,"rootId":ROOT,"type":"inventory","rootEpoch":1,"authorityInstanceId":AUTHORITY}));
    let inventory = fixture.next();
    assert_eq!(inventory["type"], "inventory");
    assert_eq!(inventory["highestAdmittedOperationSeq"], 0);

    let generation = uuid_like(0x21);
    let identity = exec_fields(&generation, 1);
    let mut start = identity.clone();
    start.as_object_mut().expect("start object").extend(
        json!({"v":5,"rootId":ROOT,"rootEpoch":1,"authorityInstanceId":AUTHORITY,
            "type":"start","scopeKey":"posix-test","command":"/bin/sh",
            "args":["-c","printf 'hello-out'; read line; printf \"got:%s\" \"$line\""],
            "cwd":"/","env":{},"cols":80,"rows":24})
        .as_object()
        .expect("start fields")
        .clone(),
    );
    fixture.send(start);
    let started = fixture.next();
    assert_eq!(started["type"], "started", "{started}");
    let pid = started["pid"].as_u64().expect("pid");
    assert!(pid > 0);

    let mut received = String::new();
    let mut high_water: u64 = 0;

    let mut renew = identity.clone();
    renew.as_object_mut().expect("renew object").extend(
        json!({"v":5,"rootId":ROOT,"type":"renew"})
            .as_object()
            .expect("renew fields")
            .clone(),
    );
    fixture.send(renew);
    let renew_deadline = Instant::now() + Duration::from_secs(15);
    loop {
        assert!(
            Instant::now() < renew_deadline,
            "timed out waiting for renewed; output so far: {received}"
        );
        let frame = fixture.next();
        if frame["type"] == "output" {
            let bytes = STANDARD
                .decode(frame["data"].as_str().expect("output data"))
                .expect("decode output");
            received.push_str(&String::from_utf8_lossy(&bytes));
            high_water = frame["toByte"].as_u64().expect("toByte");
            continue;
        }
        assert_eq!(frame["type"], "renewed", "{frame}");
        break;
    }

    let mut input = identity.clone();
    input.as_object_mut().expect("input object").extend(
        json!({"v":5,"rootId":ROOT,"type":"input","inputSeq":1,"data":STANDARD.encode(b"hello\n")})
            .as_object()
            .expect("input fields")
            .clone(),
    );
    fixture.send(input);
    let mut resize = identity.clone();
    resize.as_object_mut().expect("resize object").extend(
        json!({"v":5,"rootId":ROOT,"type":"resize","cols":100,"rows":40})
            .as_object()
            .expect("resize fields")
            .clone(),
    );
    fixture.send(resize);

    let deadline = Instant::now() + Duration::from_secs(15);
    while !received.contains("got:hello") {
        assert!(Instant::now() < deadline, "output so far: {received}");
        let frame = fixture.next();
        if frame["type"] == "output" {
            let bytes = STANDARD
                .decode(frame["data"].as_str().expect("output data"))
                .expect("decode output");
            received.push_str(&String::from_utf8_lossy(&bytes));
            high_water = frame["toByte"].as_u64().expect("toByte");
        }
    }
    assert!(received.contains("hello-out"));

    let mut ack = identity.clone();
    ack.as_object_mut().expect("ack object").extend(
        json!({"v":5,"rootId":ROOT,"type":"output-ack","committedHighWaterByte":high_water})
            .as_object()
            .expect("ack fields")
            .clone(),
    );
    fixture.send(ack);

    let mut close = identity.clone();
    close.as_object_mut().expect("close object").extend(
        json!({"v":5,"rootId":ROOT,"type":"close"})
            .as_object()
            .expect("close fields")
            .clone(),
    );
    fixture.send(close);
    let mut retired = false;
    while Instant::now() < deadline {
        let frame = fixture.next();
        if frame["type"] == "retired" {
            retired = true;
            break;
        }
    }
    assert!(retired, "execution never retired");

    fixture.send(json!({"v":5,"rootId":ROOT,"type":"inventory","rootEpoch":1,"authorityInstanceId":AUTHORITY}));
    let inventory = fixture.next();
    assert_eq!(inventory["type"], "inventory");
    let items = inventory["items"].as_array().expect("items");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["state"], "retired");
    assert_eq!(items[0]["jobName"], format!("pgid:{pid}"));
    assert_eq!(items[0]["pid"], pid);

    // Natural exit: exit code flows through, then retirement.
    let generation2 = uuid_like(0x31);
    let identity2 = exec_fields(&generation2, 2);
    let mut start2 = identity2.clone();
    start2.as_object_mut().expect("start2 object").extend(
        json!({"v":5,"rootId":ROOT,"rootEpoch":1,"authorityInstanceId":AUTHORITY,
            "type":"start","scopeKey":"posix-test-2","command":"/bin/sh",
            "args":["-c","printf bye; exit 7"],"cwd":"/","env":{},"cols":80,"rows":24})
        .as_object()
        .expect("start2 fields")
        .clone(),
    );
    fixture.send(start2);
    assert_eq!(fixture.next()["type"], "started");
    let mut saw_exit = false;
    let mut saw_retired = false;
    let deadline2 = Instant::now() + Duration::from_secs(15);
    while !(saw_exit && saw_retired) {
        assert!(Instant::now() < deadline2, "natural exit never completed");
        let frame = fixture.next();
        if frame["type"] == "exited" {
            assert_eq!(frame["exitCode"], 7);
            saw_exit = true;
        }
        if frame["type"] == "retired" {
            saw_retired = true;
        }
    }

    fixture.send(json!({"v":5,"rootId":ROOT,"type":"shutdown","rootEpoch":1,"authorityInstanceId":AUTHORITY}));
    assert_eq!(fixture.next()["type"], "shutdown-complete");
    let status = fixture.child.wait().expect("wait serve");
    assert!(status.success(), "serve exited {status}");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&endpoint);
}

#[test]
fn pty_bridge_reaps_term_ignoring_shell_on_close_and_owner_loss() {
    for (disconnect, ignore_hup) in [(false, false), (false, true), (true, true)] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
            .arg("--pty")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("bridge");
        let mut input = child.stdin.take().expect("stdin");
        let frames = line_reader(child.stdout.take().expect("stdout"));
        let script = if ignore_hup {
            "trap '' TERM HUP; printf ready; read val"
        } else {
            "trap '' TERM; printf ready; read val"
        };
        writeln!(
            input,
            "{}",
            json!({"command":"/bin/sh","args":["-c",script],"cwd":"/","env":{},"cols":80,"rows":24})
        )
        .expect("start");
        assert_eq!(next_frame(&frames)["type"], "started");
        assert_eq!(next_frame(&frames)["type"], "data");
        if disconnect {
            drop(input);
        } else {
            writeln!(input, "{}", json!({"type":"kill"})).expect("retire");
        }
        let line = frames
            .recv_timeout(Duration::from_secs(2))
            .expect("confirmed before supervisor deadline");
        let exit: Value = serde_json::from_str(&line).expect("exit");
        assert_eq!(exit["type"], "exit");
        assert_eq!(
            exit["signal"],
            if ignore_hup {
                libc::SIGKILL
            } else {
                libc::SIGHUP
            }
        );
        assert!(child.wait().expect("wait").success());
    }
}

#[cfg(target_os = "macos")]
#[test]
fn pty_bridge_closes_sparse_inherited_descriptors() {
    // Set up only the bridge process, leaving the parallel test runner's
    // descriptor table and limits alone. Always exercise a lowered soft limit,
    // even on Macs whose hard limit precludes descriptors above 65,535.
    let setup = r#"
        if [ "$(/usr/sbin/sysctl -n kern.maxfilesperproc)" -ge 65538 ] && ulimit -Sn 65538 2>/dev/null; then
            exec 65536</dev/null 65537</dev/null
            test -e /dev/fd/65536
            test -e /dev/fd/65537
        else
            echo 'Cannot raise descriptor limit to 65538 on this Mac' >&2
        fi
        exec 32</dev/null 192</dev/null
        ulimit -Sn 128
        test -e /dev/fd/192
        exec "$1" --pty
    "#;
    let bridge = Command::new("/bin/sh")
        .args(["-ec", setup, "sh", env!("CARGO_BIN_EXE_poracode-execd")])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn bridge with synthetic descriptors");
    let mut bridge = std::mem::DropGuard::new(bridge, |mut bridge| {
        let _ = bridge.kill();
        let _ = bridge.wait();
    });
    let mut input = bridge.stdin.take().expect("bridge stdin");
    let frames = line_reader(bridge.stdout.take().expect("bridge stdout"));
    let probe = r#"
        test -t 0 && test -t 1 && test -t 2 || exit 1
        read -r line
        printf 'got:%s\n' "$line"
        for fd in 32 192 65536 65537; do
            if test -e "/dev/fd/$fd"; then echo "inherited $fd"; fi
        done
    "#;
    writeln!(
        input,
        "{}",
        json!({"command":"/bin/sh", "args":["-ec", probe]})
    )
    .expect("start probe");
    assert_eq!(next_frame(&frames)["type"], "started");
    writeln!(
        input,
        "{}",
        json!({"type":"input", "data":STANDARD.encode(b"ping\n")})
    )
    .expect("write to PTY");
    let mut output = Vec::new();
    let exit = loop {
        let frame = next_frame(&frames);
        if frame["type"] == "exit" {
            break frame;
        }
        assert_eq!(frame["type"], "data");
        assert!(output.len() < 4096, "unexpectedly long probe output");
        output.extend(
            STANDARD
                .decode(frame["data"].as_str().expect("data"))
                .expect("decode"),
        );
    };
    assert!(
        std::mem::DropGuard::dismiss(bridge)
            .wait()
            .expect("wait for bridge")
            .success()
    );
    let output = String::from_utf8_lossy(&output);
    assert_eq!(exit["exitCode"], 0, "{output}");
    assert!(output.contains("got:ping"), "{output}");
    assert!(!output.contains("inherited"), "{output}");
}

#[test]
fn pty_bridge_spawns_streams_resizes_kills_and_reports_exit() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .arg("--pty")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn bridge");
    let mut stdin = child.stdin.take().expect("bridge stdin");
    let stdout = child.stdout.take().expect("bridge stdout");
    let frames = line_reader(stdout);
    writeln!(
        stdin,
        "{}",
        json!({"command":"/bin/sh","args":["-c","printf 'bridge-out'; read line; printf \"echo:%s\" \"$line\""],
            "cwd":"/","env":{},"cols":80,"rows":24})
    )
    .expect("bridge spawn line");
    let started = next_frame(&frames);
    assert_eq!(started["type"], "started");
    assert!(started["pid"].as_u64().is_some_and(|pid| pid > 0));

    writeln!(stdin, "{}", json!({"type":"resize","cols":120,"rows":40})).expect("bridge resize");
    writeln!(
        stdin,
        "{}",
        json!({"type":"input","data":STANDARD.encode(b"ping\n")})
    )
    .expect("bridge input");

    let mut received = String::new();
    let deadline = Instant::now() + Duration::from_secs(15);
    while !received.contains("echo:ping") {
        assert!(
            Instant::now() < deadline,
            "bridge output so far: {received}"
        );
        let frame = next_frame(&frames);
        if frame["type"] == "data" {
            let bytes = STANDARD
                .decode(frame["data"].as_str().expect("data"))
                .expect("decode data");
            received.push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    assert!(received.contains("bridge-out"));

    // Kill a second bridge child by signal and by natural exit code.
    drop(stdin);
    let status = child.wait().expect("wait bridge");
    assert!(status.success(), "bridge exited {status}");

    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .arg("--pty")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn bridge 2");
    let mut stdin = child.stdin.take().expect("bridge2 stdin");
    let stdout = child.stdout.take().expect("bridge2 stdout");
    let frames = line_reader(stdout);
    writeln!(
        stdin,
        "{}",
        json!({"command":"/bin/sh","args":["-c","sleep 30"],"cwd":"/","env":{},"cols":80,"rows":24})
    )
    .expect("bridge2 spawn");
    assert_eq!(next_frame(&frames)["type"], "started");
    writeln!(stdin, "{}", json!({"type":"kill","signal":"SIGTERM"})).expect("bridge kill");
    let mut exit: Option<Value> = None;
    let deadline = Instant::now() + Duration::from_secs(15);
    while exit.is_none() {
        assert!(Instant::now() < deadline, "bridge kill never exited");
        let frame = next_frame(&frames);
        if frame["type"] == "exit" {
            exit = Some(frame);
        }
    }
    let exit = exit.expect("exit frame");
    assert_ne!(exit["exitCode"], 0);
    let status = child.wait().expect("wait bridge2");
    assert!(status.success(), "bridge2 exited {status}");
}

fn send_frame(socket: &mut UnixStream, frame: Value) {
    writeln!(socket, "{frame}").expect("write frame");
    socket.flush().expect("flush frame");
}

fn connect_serve_client(
    endpoint: &str,
    root_epoch: u64,
    incarnation: u64,
    client_nonce: &str,
) -> (UnixStream, mpsc::Receiver<String>, Value) {
    connect_serve_client_for_instance(endpoint, root_epoch, incarnation, client_nonce, INSTANCE)
}

fn connect_serve_client_for_instance(
    endpoint: &str,
    root_epoch: u64,
    incarnation: u64,
    client_nonce: &str,
    instance: &str,
) -> (UnixStream, mpsc::Receiver<String>, Value) {
    let socket = UnixStream::connect(endpoint).expect("connect uds");
    socket
        .set_read_timeout(Some(Duration::from_secs(15)))
        .expect("read timeout");
    let read_half = socket.try_clone().expect("clone socket");
    let frames = line_reader(read_half);
    let challenge_line = frames
        .recv_timeout(Duration::from_secs(15))
        .expect("challenge");
    let challenge: Value = serde_json::from_str(&challenge_line).expect("challenge JSON");
    assert_eq!(challenge["type"], "server-challenge");
    assert_eq!(challenge["pipeEndpoint"], endpoint);
    let key = [0xabu8; 32];
    let mut transcript = Vec::new();
    for field in [
        b"execd-v3".as_slice(),
        challenge_line.as_bytes(),
        endpoint.as_bytes(),
        ROOT.as_bytes(),
        root_epoch.to_string().as_bytes(),
        AUTHORITY.as_bytes(),
        incarnation.to_string().as_bytes(),
        client_nonce.as_bytes(),
    ] {
        transcript.extend_from_slice(field);
        transcript.push(0);
    }
    let client_proof = hmac(&key, &transcript);
    let mut socket = socket;
    send_frame(
        &mut socket,
        json!({"type":"connect","rootId":ROOT,"executorInstanceId":instance,
            "protocolVersion":5,"clientNonce":client_nonce,"rootEpoch":root_epoch,
            "authorityInstanceId":AUTHORITY,"incarnation":incarnation,"clientProof":client_proof}),
    );
    let accepted = next_frame(&frames);
    assert_eq!(accepted["type"], "connect-accept", "{accepted}");
    let mut server_transcript = transcript;
    server_transcript.push(1);
    assert_eq!(accepted["serverProof"], hmac(&key, &server_transcript));
    let barrier = next_frame(&frames);
    assert_eq!(barrier["type"], "barrier", "{barrier}");
    (socket, frames, barrier)
}

fn read_output_until(
    frames: &mpsc::Receiver<String>,
    needle: &str,
    deadline: Instant,
) -> (String, u64) {
    let mut received = String::new();
    let mut high_water: u64 = 0;
    while !received.contains(needle) {
        assert!(Instant::now() < deadline, "output so far: {received}");
        let frame = next_frame(frames);
        if frame["type"] == "output" {
            let bytes = STANDARD
                .decode(frame["data"].as_str().expect("output data"))
                .expect("decode output");
            received.push_str(&String::from_utf8_lossy(&bytes));
            high_water = frame["toByte"].as_u64().expect("toByte");
        }
    }
    (received, high_water)
}

fn read_raw_output_until(
    frames: &mpsc::Receiver<String>,
    expected_len: usize,
    deadline: Instant,
) -> (Vec<u8>, u64) {
    let mut received = Vec::new();
    let mut high_water: u64 = 0;
    while received.len() < expected_len {
        assert!(Instant::now() < deadline, "raw output so far: {received:?}");
        let frame = next_frame(frames);
        if frame["type"] == "output" {
            let bytes = STANDARD
                .decode(frame["data"].as_str().expect("output data"))
                .expect("decode output");
            received.extend_from_slice(&bytes);
            high_water = frame["toByte"].as_u64().expect("toByte");
        }
    }
    (received, high_water)
}

fn with_identity(identity: &Value, fields: Value) -> Value {
    let mut frame = identity.clone();
    frame
        .as_object_mut()
        .expect("identity object")
        .extend(fields.as_object().expect("fields object").clone());
    frame
}

#[cfg(target_os = "linux")]
#[test]
fn durable_store_failures_never_launch_or_confirm_retirement() {
    struct OwnedChild(Child);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn serve(dir: &std::path::Path, endpoint: &str, mode: &str, instance: &str) -> OwnedChild {
        let mut child = OwnedChild(
            Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
                .args(["--serve", dir.to_str().expect("state path")])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn serve"),
        );
        let mut stdin = child.0.stdin.take().expect("stdin");
        writeln!(
            stdin,
            "{}",
            json!({"rootId":ROOT,"executorInstanceId":instance,"pipeEndpoint":endpoint,
                "controlKey":"ab".repeat(32),"protocolVersion":5,"storeMode":mode})
        )
        .expect("provision");
        drop(stdin);
        let ready = next_frame(&line_reader(child.0.stdout.take().expect("stdout")));
        assert_eq!(ready["type"], "service-ready", "{ready}");
        child
    }

    fn wait_exit(child: &mut OwnedChild) -> std::process::ExitStatus {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(status) = child.0.try_wait().expect("child status") {
                return status;
            }
            assert!(Instant::now() < deadline, "executor did not exit");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    for (index, failure) in [
        "admit",
        "started",
        "retiring",
        "exited",
        "retired",
        "close-instance",
    ]
    .iter()
    .enumerate()
    {
        let dir = unique_dir();
        std::fs::create_dir_all(&dir).expect("state dir");
        let endpoint = dir.join("s.sock").to_string_lossy().into_owned();
        let mut initial = serve(&dir, &endpoint, "create", INSTANCE);
        let (mut socket, frames, _) = connect_serve_client(&endpoint, 1, 1, &"cd".repeat(24));
        send_frame(
            &mut socket,
            json!({"v":5,"rootId":ROOT,"type":"open","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
        );
        assert_eq!(next_frame(&frames)["type"], "opened");
        send_frame(
            &mut socket,
            json!({"v":5,"rootId":ROOT,"type":"shutdown","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
        );
        assert_eq!(next_frame(&frames)["type"], "shutdown-complete");
        assert!(wait_exit(&mut initial).success());
        drop(initial);
        drop(socket);

        let db = rusqlite::Connection::open(dir.join("custody.sqlite3")).expect("open store");
        let trigger = match *failure {
            "admit" => "BEFORE INSERT ON executions",
            "started" => "BEFORE UPDATE OF state ON executions WHEN NEW.state='running'",
            "retiring" => "BEFORE UPDATE OF state ON executions WHEN NEW.state='retiring'",
            "exited" => "BEFORE UPDATE OF state ON executions WHEN NEW.state='exited'",
            "retired" => "BEFORE UPDATE OF state ON executions WHEN NEW.state='retired'",
            _ => "BEFORE UPDATE OF closed ON instances WHEN NEW.closed=1",
        };
        db.execute_batch(&format!(
            "CREATE TRIGGER fail_write {trigger} BEGIN \
             SELECT sum(x) FROM (WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<2000000) SELECT x FROM n); \
             SELECT RAISE(ABORT, 'fixture failure'); END;"
        ))
        .expect("install failure trigger");
        drop(db);

        let second_instance = uuid_like(0x72);
        let mut child = serve(&dir, &endpoint, "open", &second_instance);
        let (mut socket, frames, _) =
            connect_serve_client_for_instance(&endpoint, 2, 2, &"ef".repeat(24), &second_instance);
        send_frame(
            &mut socket,
            json!({"v":5,"rootId":ROOT,"type":"open","rootEpoch":2,"authorityInstanceId":AUTHORITY}),
        );
        assert_eq!(next_frame(&frames)["type"], "opened");
        let marker = dir.join("ran");
        let identity = exec_fields(&uuid_like(0x71), 1);
        let mut observed = Vec::new();
        if *failure != "close-instance" {
            let start = with_identity(
                &identity,
                json!({"v":5,"rootId":ROOT,"rootEpoch":2,"authorityInstanceId":AUTHORITY,
                "type":"start","scopeKey":"store-failure","command":"/bin/sh",
                "args":["-c","printf ran > \"$1\"; cat", "sh",marker.to_str().expect("marker path")],
                "cwd":"/","env":{},"cols":80,"rows":24,"mode":"pipe"}),
            );
            send_frame(&mut socket, start);
            loop {
                let frame = next_frame(&frames);
                let kind = frame["type"].as_str().expect("frame type").to_owned();
                observed.push(kind.clone());
                if kind == "started" {
                    send_frame(
                        &mut socket,
                        with_identity(&identity, json!({"v":5,"rootId":ROOT,"type":"close"})),
                    );
                }
                if kind == "error" || kind == "retired" {
                    break;
                }
            }
        } else {
            send_frame(
                &mut socket,
                json!({"v":5,"rootId":ROOT,"type":"shutdown","rootEpoch":2,"authorityInstanceId":AUTHORITY}),
            );
            match frames.recv_timeout(Duration::from_secs(15)) {
                Ok(line) => {
                    let frame: Value = serde_json::from_str(&line).expect("frame JSON");
                    observed.push(frame["type"].as_str().expect("frame type").to_owned());
                }
                Err(error) => assert_eq!(
                    error,
                    mpsc::RecvTimeoutError::Disconnected,
                    "shutdown did not finish"
                ),
            }
        }
        let _ = writeln!(
            socket,
            "{}",
            json!({"v":5,"rootId":ROOT,"type":"shutdown","rootEpoch":2,"authorityInstanceId":AUTHORITY})
        );
        drop(socket);
        let status = wait_exit(&mut child);
        let marker_exists = marker.exists();
        let _ = std::fs::remove_dir_all(&dir);
        match *failure {
            "admit" | "started" => {
                assert!(
                    !observed.iter().any(|kind| kind == "started"),
                    "{failure}: {observed:?}"
                );
                assert!(
                    !marker_exists,
                    "{failure}: child executed before durable admission"
                );
            }
            "retiring" | "exited" | "retired" => {
                assert!(
                    observed.iter().any(|kind| kind == "started"),
                    "{failure}: {observed:?}"
                );
                assert!(
                    observed.iter().any(|kind| kind == "error"),
                    "{failure}: {observed:?}"
                );
                assert!(
                    !observed.iter().any(|kind| kind == "retired"),
                    "{failure}: {observed:?}"
                );
                if *failure == "exited" {
                    assert!(!observed.iter().any(|kind| kind == "exited"));
                }
            }
            _ => assert!(
                !observed.iter().any(|kind| kind == "shutdown-complete"),
                "{failure}: {observed:?}"
            ),
        }
        assert!(
            !status.success(),
            "case {index} unexpectedly exited successfully: {observed:?}"
        );
    }
}

// POSIX host-restart recovery: the custody daemon outlives its client
// socket, and a reconnected controller (higher incarnation) readopts the
// still-running PTY instead of losing it.
#[test]
fn serve_survives_client_disconnect_and_readopts_on_reconnect() {
    let dir = unique_dir();
    std::fs::create_dir_all(&dir).expect("state dir");
    let endpoint = format!(
        "/tmp/{}.sock",
        dir.file_name().expect("directory name").to_string_lossy()
    );
    let _ = std::fs::remove_file(&endpoint);
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", dir.to_string_lossy().as_ref()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn serve");
    let mut stdin = child.stdin.take().expect("serve stdin");
    writeln!(
        stdin,
        "{}",
        json!({"rootId":ROOT,"executorInstanceId":INSTANCE,"pipeEndpoint":endpoint,
            "controlKey":"ab".repeat(32),"protocolVersion":5,"storeMode":"create"})
    )
    .expect("provision");
    drop(stdin);
    let stdout = child.stdout.take().expect("serve stdout");
    let ready_rx = line_reader(stdout);
    let ready = next_frame(&ready_rx);
    assert_eq!(ready["type"], "service-ready");
    let executor_store_id = ready["executorStoreId"]
        .as_str()
        .expect("executor store id")
        .to_owned();

    // Client 1 (epoch 1, incarnation 1): open and start a long-running PTY.
    let (mut socket1, frames1, barrier1) = connect_serve_client(&endpoint, 1, 1, &"cd".repeat(24));
    assert_eq!(barrier1["items"], json!([]));
    send_frame(
        &mut socket1,
        json!({"v":5,"rootId":ROOT,"type":"open","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    assert_eq!(next_frame(&frames1)["type"], "opened");

    let generation = uuid_like(0x41);
    let identity = exec_fields(&generation, 1);
    let old_lease = identity["leaseId"].as_str().expect("lease").to_owned();
    let old_stream = identity["streamGenerationId"]
        .as_str()
        .expect("stream")
        .to_owned();
    let start = with_identity(
        &identity,
        json!({"v":5,"rootId":ROOT,"rootEpoch":1,"authorityInstanceId":AUTHORITY,
            "type":"start","scopeKey":"posix-readopt","command":"/bin/cat",
            "args":[],"cwd":"/","env":{},"cols":80,"rows":24}),
    );
    send_frame(&mut socket1, start);
    let started = next_frame(&frames1);
    assert_eq!(started["type"], "started", "{started}");
    let pid = started["pid"].as_u64().expect("pid");
    let creation_ticks = started["creationTicks"]
        .as_str()
        .expect("creation ticks")
        .to_owned();
    assert!(pid > 0);

    let renew = with_identity(&identity, json!({"v":5,"rootId":ROOT,"type":"renew"}));
    send_frame(&mut socket1, renew);
    assert_eq!(next_frame(&frames1)["type"], "renewed");

    let input1 = with_identity(
        &identity,
        json!({"v":5,"rootId":ROOT,"type":"input","inputSeq":1,
            "data":STANDARD.encode(b"hello-one\n")}),
    );
    send_frame(&mut socket1, input1);
    let deadline = Instant::now() + Duration::from_secs(15);
    let (_echoed, high_water) = read_output_until(&frames1, "hello-one", deadline);

    let ack = with_identity(
        &identity,
        json!({"v":5,"rootId":ROOT,"type":"output-ack",
            "committedHighWaterByte":high_water}),
    );
    send_frame(&mut socket1, ack);

    // The client vanishes (host/supervisor restart). The daemon and its PTY
    // child must survive.
    drop(socket1);
    drop(frames1);
    std::thread::sleep(Duration::from_millis(250));

    // Client 2 (same epoch, higher incarnation) reconnects: the barrier and
    // inventory must report the PTY as orphaned, still owned by `pgid:<pid>`.
    let (mut socket2, frames2, barrier2) = connect_serve_client(&endpoint, 1, 2, &"ef".repeat(24));
    let barrier_items = barrier2["items"].as_array().expect("barrier items");
    assert_eq!(barrier_items.len(), 1, "{barrier2}");
    assert_eq!(barrier_items[0]["state"], "orphaned");
    assert_eq!(barrier_items[0]["pid"], pid);
    assert_eq!(barrier_items[0]["jobName"], format!("pgid:{pid}"));

    send_frame(
        &mut socket2,
        json!({"v":5,"rootId":ROOT,"type":"open","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    assert_eq!(next_frame(&frames2)["type"], "opened");

    send_frame(
        &mut socket2,
        json!({"v":5,"rootId":ROOT,"type":"inventory","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    let inventory = next_frame(&frames2);
    assert_eq!(inventory["type"], "inventory", "{inventory}");
    let items = inventory["items"].as_array().expect("items");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["state"], "orphaned");
    assert_eq!(items[0]["jobName"], format!("pgid:{pid}"));
    assert_eq!(items[0]["pid"], pid);

    // Readopt with a rotated lease and a fresh stream generation, preserving
    // the previous stream at the acknowledged high-water mark.
    let new_lease = uuid_like(0x52);
    let readopt_identity = json!({"operationId":uuid_like(0x51),"operationSeq":2,
        "executionGenerationId":generation,"leaseId":old_lease,
        "streamGenerationId":uuid_like(0x53)});
    let readopt = with_identity(
        &readopt_identity,
        json!({"v":5,"rootId":ROOT,"rootEpoch":1,"authorityInstanceId":AUTHORITY,
            "type":"readopt","executorInstanceId":INSTANCE,
            "executorStoreId":executor_store_id,"pid":pid,
            "creationTicks":creation_ticks,"incarnation":2,
            "newLeaseId":new_lease,"committedHighWaterByte":high_water,
            "preservedStreamGenerationId":old_stream}),
    );
    send_frame(&mut socket2, readopt);
    let readopted = next_frame(&frames2);
    assert_eq!(readopted["type"], "readopted", "{readopted}");
    assert_eq!(readopted["leaseId"], new_lease);

    // The live execution keeps its original launch operation identity; only
    // the lease rotates (and the stream follows the readopted reply).
    let live_identity = json!({"operationId":generation,"operationSeq":1,
        "executionGenerationId":generation,"leaseId":new_lease,
        "streamGenerationId":readopted["streamGenerationId"]});
    let input2 = with_identity(
        &live_identity,
        json!({"v":5,"rootId":ROOT,"type":"input","inputSeq":2,
            "data":STANDARD.encode(b"hello-two\n")}),
    );
    send_frame(&mut socket2, input2);
    let deadline2 = Instant::now() + Duration::from_secs(15);
    let (echoed2, _high_water2) = read_output_until(&frames2, "hello-two", deadline2);
    assert!(echoed2.contains("hello-two"), "{echoed2}");

    let close = with_identity(&live_identity, json!({"v":5,"rootId":ROOT,"type":"close"}));
    send_frame(&mut socket2, close);
    let mut retired = false;
    let deadline3 = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline3 {
        if next_frame(&frames2)["type"] == "retired" {
            retired = true;
            break;
        }
    }
    assert!(retired, "execution never retired after close");

    send_frame(
        &mut socket2,
        json!({"v":5,"rootId":ROOT,"type":"shutdown","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    assert_eq!(next_frame(&frames2)["type"], "shutdown-complete");
    let status = child.wait().expect("wait serve");
    assert!(status.success(), "serve exited {status}");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&endpoint);
}

#[test]
fn short_executor_reconnect_and_retirement() {
    for _ in 0..3 {
        serve_survives_client_disconnect_and_readopts_on_reconnect();
    }
}

#[test]
#[ignore = "extended executor lifecycle stress"]
fn repeated_executor_reconnect_and_retirement() {
    for _ in 0..100 {
        serve_survives_client_disconnect_and_readopts_on_reconnect();
    }
}

// Pipe-mode custody: a `start` that asks for "pipe" must run the child on raw
// stdio, so stdin reaches the process unmodified and stdout returns
// byte-exact without PTY echo or CR/LF translation, then retires cleanly.
#[test]
fn serve_pipe_start_round_trips_raw_stdio_and_retires_cleanly() {
    let dir = unique_dir();
    std::fs::create_dir_all(&dir).expect("state dir");
    let endpoint = format!(
        "/tmp/pxd-{}-{}.sock",
        std::process::id(),
        uuid_like(0x61).replace('-', "")
    );
    let _ = std::fs::remove_file(&endpoint);
    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", dir.to_string_lossy().as_ref()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn serve");
    let mut stdin = child.stdin.take().expect("serve stdin");
    writeln!(
        stdin,
        "{}",
        json!({"rootId":ROOT,"executorInstanceId":INSTANCE,"pipeEndpoint":endpoint,
            "controlKey":"ab".repeat(32),"protocolVersion":5,"storeMode":"create"})
    )
    .expect("provision");
    drop(stdin);
    let stdout = child.stdout.take().expect("serve stdout");
    let ready = next_frame(&line_reader(stdout));
    assert_eq!(ready["type"], "service-ready");
    assert!(
        ready["capabilities"]
            .as_array()
            .is_some_and(|caps| caps.iter().any(|c| c == "pipe-custody-v1")),
        "{ready}"
    );

    let (mut socket, frames, barrier) = connect_serve_client(&endpoint, 1, 1, &"9a".repeat(24));
    assert_eq!(barrier["items"], json!([]));
    send_frame(
        &mut socket,
        json!({"v":5,"rootId":ROOT,"type":"open","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    assert_eq!(next_frame(&frames)["type"], "opened");

    let generation = uuid_like(0x62);
    let identity = exec_fields(&generation, 1);
    send_frame(
        &mut socket,
        with_identity(
            &identity,
            json!({"v":5,"rootId":ROOT,"rootEpoch":1,"authorityInstanceId":AUTHORITY,
                "type":"start","scopeKey":"posix-pipe","command":"/bin/sh",
                "args":["-c","cat"],"cwd":"/","env":{},"cols":80,"rows":24,
                "mode":"pipe"}),
        ),
    );
    let started = next_frame(&frames);
    assert_eq!(started["type"], "started", "{started}");
    let pid = started["pid"].as_u64().expect("pid");
    assert!(pid > 0);

    send_frame(
        &mut socket,
        with_identity(&identity, json!({"v":5,"rootId":ROOT,"type":"renew"})),
    );
    assert_eq!(next_frame(&frames)["type"], "renewed");

    // Deliberately include CRLF and a trailing partial line: exact equality
    // proves the pipe never rewrites the child's bytes.
    let payload = b"pipe-out\npipe-out-2\r\npartial";
    send_frame(
        &mut socket,
        with_identity(
            &identity,
            json!({"v":5,"rootId":ROOT,"type":"input","inputSeq":1,
                "data":STANDARD.encode(payload)}),
        ),
    );
    let deadline = Instant::now() + Duration::from_secs(15);
    let (received, high_water) = read_raw_output_until(&frames, payload.len(), deadline);
    assert_eq!(
        received, payload,
        "pipe stdio must round-trip bytes without PTY echo or CR/LF translation"
    );

    send_frame(
        &mut socket,
        with_identity(
            &identity,
            json!({"v":5,"rootId":ROOT,"type":"output-ack",
                "committedHighWaterByte":high_water}),
        ),
    );
    send_frame(
        &mut socket,
        with_identity(&identity, json!({"v":5,"rootId":ROOT,"type":"close"})),
    );
    let mut retired = false;
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if next_frame(&frames)["type"] == "retired" {
            retired = true;
            break;
        }
    }
    assert!(retired, "pipe execution never retired after close");

    send_frame(
        &mut socket,
        json!({"v":5,"rootId":ROOT,"type":"inventory","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    let inventory = next_frame(&frames);
    assert_eq!(inventory["type"], "inventory");
    let items = inventory["items"].as_array().expect("items");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["state"], "retired");
    assert_eq!(items[0]["jobName"], format!("pgid:{pid}"));
    assert_eq!(items[0]["pid"], pid);

    send_frame(
        &mut socket,
        json!({"v":5,"rootId":ROOT,"type":"shutdown","rootEpoch":1,"authorityInstanceId":AUTHORITY}),
    );
    assert_eq!(next_frame(&frames)["type"], "shutdown-complete");
    let status = child.wait().expect("wait serve");
    assert!(status.success(), "serve exited {status}");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&endpoint);
}

#[test]
fn v6_retire_orphan_stops_live_pipe_orphan_immediately_and_reconcile_scope_replies() {
    let dir = unique_dir();
    std::fs::create_dir_all(&dir).expect("state dir");
    let endpoint = format!("/tmp/pxd-v6-{}.sock", std::process::id());
    let _ = std::fs::remove_file(&endpoint);
    let migration = "3b241101-e2bb-4255-8caf-4136c566a965";
    let receipt = "3b241101-e2bb-4255-8caf-4136c566a966";

    let mut child = Command::new(env!("CARGO_BIN_EXE_poracode-execd"))
        .args(["--serve", dir.to_str().expect("state path")])
        .env_remove("PORACODE_EXECD_BINARY_FRAMING")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn serve");
    let mut stdin = child.stdin.take().expect("stdin");
    writeln!(
        stdin,
        "{}",
        json!({
            "rootId": ROOT,
            "executorInstanceId": INSTANCE,
            "pipeEndpoint": endpoint,
            "controlKey": "ab".repeat(32),
            "protocolVersion": 6,
            "migrationId": migration,
            "storeMode": "create"
        })
    )
    .expect("provision");
    drop(stdin);
    let stdout = line_reader(child.stdout.take().expect("stdout"));
    let ready = next_frame(&stdout);
    assert_eq!(ready["type"], "service-ready", "{ready}");

    let connect_v6 =
        |incarnation: u64, nonce: &str| -> (UnixStream, mpsc::Receiver<String>, Vec<Value>) {
            let mut socket = UnixStream::connect(&endpoint).expect("connect v6");
            let frames = line_reader(socket.try_clone().expect("clone socket"));
            let challenge_line = frames
                .recv_timeout(Duration::from_secs(15))
                .expect("server-challenge");
            let challenge: Value = serde_json::from_str(&challenge_line).expect("challenge json");
            assert_eq!(challenge["type"], "server-challenge", "{challenge}");
            let caps = challenge["capabilities"].as_array().expect("capabilities");
            assert!(
                caps.iter()
                    .any(|c| c.as_str() == Some("orphan-reconcile-v1")),
                "v6 must advertise orphan-reconcile-v1: {caps:?}"
            );

            let mut transcript = Vec::new();
            for field in [
                b"execd-v6".as_slice(),
                migration.as_bytes(),
                challenge_line.as_bytes(),
                endpoint.as_bytes(),
                ROOT.as_bytes(),
                b"1",
                AUTHORITY.as_bytes(),
                incarnation.to_string().as_bytes(),
                nonce.as_bytes(),
            ] {
                transcript.extend_from_slice(field);
                transcript.push(0);
            }
            let proof = hmac(&[0xab; 32], &transcript);
            send_frame(
                &mut socket,
                json!({
                    "type": "connect",
                    "rootId": ROOT,
                    "executorInstanceId": INSTANCE,
                    "protocolVersion": 6,
                    "migrationId": migration,
                    "clientNonce": nonce,
                    "rootEpoch": 1,
                    "authorityInstanceId": AUTHORITY,
                    "incarnation": incarnation,
                    "clientProof": proof
                }),
            );
            let accept = next_frame(&frames);
            assert_eq!(accept["type"], "connect-accept", "{accept}");

            let begin = next_frame(&frames);
            assert_eq!(begin["type"], "inventory-begin", "{begin}");
            let snapshot_id = begin["binding"]["snapshotId"]
                .as_str()
                .expect("snapshotId")
                .to_owned();
            let mut ordinal = 0u64;
            let mut after_seq = 0u64;
            let mut items = Vec::new();
            loop {
                send_frame(
                    &mut socket,
                    json!({
                        "v": 6,
                        "type": "inventory-next",
                        "rootId": ROOT,
                        "rootEpoch": 1,
                        "authorityInstanceId": AUTHORITY,
                        "snapshotId": snapshot_id,
                        "ordinal": ordinal,
                        "afterSeq": after_seq
                    }),
                );
                let frame = next_frame(&frames);
                match frame["type"].as_str() {
                    Some("inventory-page") => {
                        let page_items = frame["items"].as_array().expect("page items");
                        for item in page_items {
                            after_seq = item["operationSeq"].as_u64().expect("op seq");
                            items.push(item.clone());
                        }
                        ordinal += 1;
                    }
                    Some("inventory-end") => break,
                    other => {
                        assert_eq!(
                            other,
                            Some("inventory-end"),
                            "unexpected recovery frame: {frame}"
                        );
                        break;
                    }
                }
            }
            send_frame(
                &mut socket,
                json!({
                    "v": 6,
                    "type": "inventory-commit",
                    "rootId": ROOT,
                    "rootEpoch": 1,
                    "authorityInstanceId": AUTHORITY,
                    "snapshotId": snapshot_id,
                    "receiptId": receipt
                }),
            );
            let fenced = next_frame(&frames);
            assert_eq!(fenced["type"], "inventory-fenced", "{fenced}");
            send_frame(
                &mut socket,
                json!({
                    "v": 6,
                    "type": "open",
                    "rootId": ROOT,
                    "rootEpoch": 1,
                    "authorityInstanceId": AUTHORITY,
                    "snapshotId": snapshot_id,
                    "receiptId": receipt
                }),
            );
            let opened = next_frame(&frames);
            assert_eq!(opened["type"], "opened", "{opened}");
            (socket, frames, items)
        };

    let gen_id = "3b241101-e2bb-4255-8caf-4136c566a970";
    let lease_id = "3b241101-e2bb-4255-8caf-4136c566a971";
    let stream_id = "3b241101-e2bb-4255-8caf-4136c566a972";
    {
        let (mut socket, frames, items) = connect_v6(1, &"cd".repeat(24));
        assert!(items.is_empty());
        send_frame(
            &mut socket,
            json!({
                "v": 6,
                "type": "start",
                "rootId": ROOT,
                "rootEpoch": 1,
                "authorityInstanceId": AUTHORITY,
                "operationId": gen_id,
                "operationSeq": 1,
                "executionGenerationId": gen_id,
                "leaseId": lease_id,
                "streamGenerationId": stream_id,
                "scopeKey": "pi:worker-1",
                "mode": "pipe",
                "command": "/bin/sleep",
                "args": ["60"],
                "cwd": dir.to_string_lossy(),
                "env": {},
                "cols": 80,
                "rows": 24
            }),
        );
        let started = next_frame(&frames);
        assert_eq!(started["type"], "started", "{started}");
        // Drop client #1 without closing so the live pipe execution becomes orphaned.
    }

    let (mut socket, frames, items) = connect_v6(2, &"ef".repeat(24));
    assert_eq!(items.len(), 1, "{items:?}");
    assert_eq!(items[0]["state"], "orphaned", "{items:?}");
    assert_eq!(items[0]["scopeKey"], "pi:worker-1");

    let started_retire = Instant::now();
    send_frame(
        &mut socket,
        json!({
            "v": 6,
            "type": "retire-orphan",
            "rootId": ROOT,
            "rootEpoch": 1,
            "authorityInstanceId": AUTHORITY,
            "operationId": gen_id,
            "operationSeq": 1,
            "executionGenerationId": gen_id,
            "leaseId": lease_id
        }),
    );
    let retired = next_frame(&frames);
    assert_eq!(retired["type"], "orphan-retired", "{retired}");
    assert_eq!(retired["executionGenerationId"], gen_id);
    assert_eq!(retired["proof"]["executorConfirmed"], true);
    assert_eq!(retired["proof"]["kernelEmpty"], true);
    assert_eq!(retired["proof"]["resourcesJoined"], true);
    assert_eq!(retired["proof"]["launchEffectsFenced"], true);
    assert!(
        started_retire.elapsed() < Duration::from_secs(10),
        "retire-orphan must not wait out the 30s orphan lease"
    );

    // Asking reconcile-scope for an unknown generation replies immediately with reconcile-unresolved.
    let missing_gen = "3b241101-e2bb-4255-8caf-4136c566a979";
    let missing_lease = "3b241101-e2bb-4255-8caf-4136c566a97a";
    send_frame(
        &mut socket,
        json!({
            "v": 6,
            "type": "reconcile-scope",
            "rootId": ROOT,
            "rootEpoch": 1,
            "authorityInstanceId": AUTHORITY,
            "operationId": missing_gen,
            "operationSeq": 99,
            "executionGenerationId": missing_gen,
            "leaseId": missing_lease
        }),
    );
    let unresolved = next_frame(&frames);
    assert_eq!(unresolved["type"], "reconcile-unresolved", "{unresolved}");
    assert_eq!(unresolved["executionGenerationId"], missing_gen);
    assert_eq!(unresolved["state"], "missing");

    send_frame(
        &mut socket,
        json!({
            "v": 6,
            "rootId": ROOT,
            "type": "shutdown",
            "rootEpoch": 1,
            "authorityInstanceId": AUTHORITY
        }),
    );
    assert_eq!(next_frame(&frames)["type"], "shutdown-complete");
    let status = child.wait().expect("wait serve");
    assert!(status.success(), "serve exited {status}");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&endpoint);
}
