use std::io::Cursor;
use std::sync::mpsc::Receiver;

use super::*;
use crate::events::BusMessage;

/// Answers like a real server: nothing works before `initialized`, and it asks
/// the client for its configuration and folders.
const FAKE_SERVER: &str = r#"
let buffer = Buffer.alloc(0), initialized = false, initialize;
const seen = [], replies = [];
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end))[1]);
    if (buffer.length < end + 4 + length) return;
    handle(JSON.parse(buffer.subarray(end + 4, end + 4 + length)));
    buffer = buffer.subarray(end + 4 + length);
  }
});
process.stdin.on("end", () => process.exit(0));
function handle(message) {
  if (!message.method) {
    replies.push(message.result);
    if (replies.length === 2) send({ method: "test/replies", params: { replies, initialize } });
    return;
  }
  seen.push(message.method);
  if (message.method === "initialize") {
    initialize = message.params;
    send({ id: message.id, result: { capabilities: {} } });
  } else if (message.method === "initialized") {
    initialized = true;
    send({ id: "a", method: "workspace/configuration", params: { items: [] } });
    send({ id: "b", method: "workspace/workspaceFolders" });
  } else if (message.method === "textDocument/didOpen" && message.params.textDocument) {
    const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } };
    send({
      method: "textDocument/publishDiagnostics",
      params: { uri: message.params.textDocument.uri, diagnostics: [{ range, message: "bad" }] },
    });
  } else if (message.method === "test/crash") {
    process.exit(3);
  } else if (message.id !== undefined) {
    send(
      initialized
        ? { id: message.id, result: { items: [{ label: "ok" }], seen } }
        : { id: message.id, error: { code: -32002, message: "server not initialized" } },
    );
  }
}
"#;

static FAKE: ServerSpec = ServerSpec {
    language_id: "fake",
    commands: &[
        ("poracode-missing-language-server", &[]),
        ("node", &["fake-server.js"]),
    ],
};

static ABSENT: ServerSpec = ServerSpec {
    language_id: "absent",
    commands: &[("poracode-missing-language-server", &[])],
};

struct Fixture {
    servers: LanguageServers,
    events: Receiver<BusMessage>,
    // Dropped last: Windows cannot delete a folder with open files in it.
    project: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let project = tempfile::tempdir().unwrap();
        std::fs::write(project.path().join("fake-server.js"), FAKE_SERVER).unwrap();
        let bus = Arc::new(EventBus::new());
        let (_, events) = bus.subscribe_v3(true);
        Self {
            project,
            servers: LanguageServers::new(bus),
            events,
        }
    }

    fn params(&self) -> Value {
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        json!({"sessionId":"p:fake","languageId":"fake",
            "projectLocation":{"kind":kind,"path":self.project.path()}})
    }

    fn send(&self, id: Option<u64>, method: &str) -> Value {
        let mut message = json!({"jsonrpc":"2.0","method":method,"params":{}});
        if let Some(id) = id {
            message["id"] = json!(id);
        }
        self.servers
            .send(&json!({"sessionId":"p:fake","message":message}))
            .expect("send")
    }

    /// The next event of `kind`; other events are skipped.
    fn next(&self, kind: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let message = self.events.recv_timeout(left).expect("event");
            let (BusMessage::Shared(_, event) | BusMessage::Desktop(_, event)) = message else {
                continue;
            };
            if event["type"] == kind {
                return (*event).clone();
            }
        }
    }

    fn status(&self) -> String {
        self.next("lsp-status")["status"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

#[test]
fn the_host_initializes_the_server_and_returns_only_results() {
    let fixture = Fixture::new();
    fixture
        .servers
        .start_server(&FAKE, &fixture.params())
        .expect("start");
    assert_eq!(fixture.status(), "starting");
    assert_eq!(fixture.status(), "ready");

    let replies = fixture.next("lsp-message")["message"].clone();
    assert_eq!(replies["method"], "test/replies");
    let initialize = &replies["params"]["initialize"];
    let root_uri = initialize["rootUri"].as_str().unwrap();
    assert!(root_uri.starts_with("file:///"), "{root_uri}");
    assert_eq!(initialize["workspaceFolders"][0]["uri"], root_uri);
    assert_eq!(replies["params"]["replies"][0], json!([]));
    assert_eq!(replies["params"]["replies"][1][0]["uri"], root_uri);

    assert_eq!(fixture.send(None, "textDocument/didOpen"), Value::Null);
    let result = fixture.send(Some(7), "textDocument/completion");
    assert_eq!(result["items"], json!([{"label":"ok"}]));
    assert_eq!(
        result["seen"],
        json!([
            "initialize",
            "initialized",
            "textDocument/didOpen",
            "textDocument/completion"
        ])
    );

    fixture
        .servers
        .stop(&json!({"sessionId":"p:fake"}))
        .expect("stop");
    assert_eq!(fixture.status(), "stopped");
    assert_eq!(fixture.send(Some(8), "textDocument/hover"), Value::Null);
}

#[test]
fn published_diagnostics_are_readable_for_their_project_while_a_server_is_ready() {
    let fixture = Fixture::new();
    let read = fixture.servers.diagnostics_source();
    let location = fixture.params()["projectLocation"].clone();
    // No server: unavailable, not an empty success.
    assert!(read(&location).is_none());
    fixture
        .servers
        .start_server(&FAKE, &fixture.params())
        .expect("start");
    fixture.next("lsp-message");
    let empty = read(&location).expect("ready server");
    assert!(empty.documents.is_empty() && !empty.truncated);

    let project = Project::from_location(&location).expect("project");
    let uri = format!("{}/a.ts", project.root_uri());
    let message = json!({"jsonrpc":"2.0","method":"textDocument/didOpen",
        "params":{"textDocument":{"uri":uri,"version":1}}});
    fixture
        .servers
        .send(&json!({"sessionId":"p:fake","message":message}))
        .expect("open");
    let published = fixture.next("lsp-message");
    assert_eq!(
        published["message"]["method"],
        "textDocument/publishDiagnostics"
    );

    let snapshot = read(&location).expect("ready server");
    assert!(!snapshot.truncated);
    assert_eq!(snapshot.documents[0].uri, uri);
    assert_eq!(snapshot.documents[0].language_id, "fake");
    assert_eq!(snapshot.documents[0].diagnostics[0].message, "bad");
    let elsewhere = json!({"kind": location["kind"], "path": "/somewhere/else"});
    assert!(read(&elsewhere).is_none());

    fixture
        .servers
        .stop(&json!({"sessionId":"p:fake"}))
        .expect("stop");
    assert!(read(&location).is_none());
}

#[test]
fn a_crashed_server_is_started_again() {
    let fixture = Fixture::new();
    fixture
        .servers
        .start_server(&FAKE, &fixture.params())
        .expect("start");
    assert_eq!(fixture.status(), "starting");
    assert_eq!(fixture.status(), "ready");

    fixture.send(None, "test/crash");

    assert_eq!(fixture.status(), "starting");
    assert_eq!(fixture.status(), "ready");
    let result = fixture.send(Some(1), "textDocument/completion");
    assert_eq!(result["items"], json!([{"label":"ok"}]));
}

#[test]
fn a_server_that_is_not_installed_reports_what_to_install() {
    let fixture = Fixture::new();
    let error = fixture
        .servers
        .start_server(&ABSENT, &fixture.params())
        .expect_err("no server");
    assert!(error.ends_with("Install one of: poracode-missing-language-server"));
    assert_eq!(fixture.status(), "starting");
    let status = fixture.next("lsp-status");
    assert_eq!(status["status"], "error");
    assert_eq!(status["error"], json!(error));
}

#[test]
fn root_uris_match_the_renderers() {
    let uri = |root: &str| {
        Project {
            root: root.to_owned(),
            wsl: None,
        }
        .root_uri()
    };
    assert_eq!(uri(r"C:\work\my app\"), "file:///C:/work/my%20app");
    assert_eq!(uri("/srv/a#b/"), "file:///srv/a%23b");
}

#[test]
fn lsp_content_length_json_rpc_framing_roundtrip() {
    let msg1 = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} });
    let msg2 = json!({ "jsonrpc": "2.0", "method": "textDocument/didOpen", "params": { "uri": "file:///a.rs" } });

    let mut wire = encode_frame(&msg1).expect("encode 1");
    wire.extend_from_slice(&encode_frame(&msg2).expect("encode 2"));

    let mut reader = BufReader::new(Cursor::new(wire));
    let decoded1 = read_frame(&mut reader).expect("read 1").expect("some 1");
    let decoded2 = read_frame(&mut reader).expect("read 2").expect("some 2");
    let eof = read_frame(&mut reader).expect("read eof");

    assert_eq!(decoded1, msg1);
    assert_eq!(decoded2, msg2);
    assert!(eof.is_none());
}
