#![cfg(unix)]
#![allow(clippy::expect_used)]
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::collections::BTreeMap;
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
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "poracode-execd-posix-test-{}-{nanos}",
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

    let env: BTreeMap<String, String> = BTreeMap::new();
    let _ = env;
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

    let mut renew = identity.clone();
    renew.as_object_mut().expect("renew object").extend(
        json!({"v":5,"rootId":ROOT,"type":"renew"})
            .as_object()
            .expect("renew fields")
            .clone(),
    );
    fixture.send(renew);
    assert_eq!(fixture.next()["type"], "renewed");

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

    let mut received = String::new();
    let mut high_water: u64 = 0;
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
