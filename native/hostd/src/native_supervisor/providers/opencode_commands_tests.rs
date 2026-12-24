#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};

use super::*;
use crate::native_supervisor::execd_client::ExecdClientConfig;

fn listed() -> (Value, Value, Value) {
    (
        json!({"data":[{"name":"team/review","description":"Review changes"}, {"name":" "}]}),
        json!({"data":[
            {"id":"deploy","name":"Deploy","path":"/repo/.agents/skills/deploy/SKILL.md"},
            {"id":"notes","name":"Notes","description":"Take notes",
             "location":"/home/u/.agents/skills/notes/SKILL.md"},
        ]}),
        json!({"data":[
            {"id":"reviewer","mode":"primary","hidden":false,"description":"Reviews"},
            {"id":"worker","mode":"subagent","hidden":false},
            {"id":"secret","mode":"all","hidden":true},
        ]}),
    )
}

fn catalog() -> Vec<Value> {
    let (commands, skills, agents) = listed();
    slash_commands(Some(&commands), Some(&skills), Some(&agents), "/repo")
}

#[test]
fn the_catalog_lists_commands_skills_and_agents() {
    assert_eq!(
        Value::Array(catalog()),
        json!([
            {"id":"team/review","label":"team/review","description":"Review changes"},
            {"id":"compact","label":"compact","nativeAction":"compact"},
            {"id":"skill:deploy","label":"Deploy","section":"skills","skillName":"deploy",
             "skillInvocation":"/skill deploy","skillProvider":"opencode","skillScope":"project"},
            {"id":"skill:notes","label":"Notes","description":"Take notes","section":"skills",
             "skillName":"notes","skillInvocation":"/skill notes","skillProvider":"opencode",
             "skillScope":"global"},
            {"id":"agent/reviewer","nativeAction":"agent","label":"agent/reviewer",
             "description":"Reviews"},
        ])
    );
    // The server's own `compact` command keeps its template.
    let commands = json!({"data":[{"name":"compact"}]});
    let catalog = slash_commands(Some(&commands), None, None, "/repo");
    assert_eq!(catalog, [json!({"id":"compact","label":"compact"})]);
    assert_eq!(
        OpenCodeInput::new("/compact", None, "/repo", false).request(&catalog),
        OpenCodeRequest::Command {
            name: "compact",
            arguments: "",
            skills: Vec::new()
        }
    );
}

fn request(prompt: &str, segments: Option<Value>) -> String {
    let input = OpenCodeInput::new(prompt, segments.as_ref(), "/repo", false);
    format!("{:?}", input.request(&catalog()))
}

fn prompt_of(text: &str, skills: &[&str]) -> String {
    let skills = skills.iter().map(|id| json!({"id": id})).collect();
    format!(
        "{:?}",
        OpenCodeRequest::Prompt {
            text: text.to_owned(),
            skills
        }
    )
}

#[test]
fn a_message_runs_what_it_names() {
    let command = |arguments| {
        format!(
            "{:?}",
            OpenCodeRequest::Command {
                name: "team/review",
                arguments,
                skills: Vec::new()
            }
        )
    };
    assert_eq!(request(" /compact ", None), "Compact");
    assert_eq!(
        request("/team/review src \"two words\"", None),
        command("src \"two words\"")
    );
    // Mentions of files that travel beside the text are not part of a command.
    let shot = json!([
        {"kind":"attachment","path":"/tmp/shot.png"},
        {"kind":"text","content":"/team/review src"},
    ]);
    assert_eq!(
        request("@/tmp/shot.png /team/review src", Some(shot)),
        command("src")
    );
    assert_eq!(
        request("/skill notes about this", None),
        prompt_of("about this", &["notes"])
    );
    assert_eq!(
        request("/skill notes", None),
        prompt_of("Notes", &["notes"])
    );
    for other in ["/unknown arguments", "/skill missing", "what is /compact"] {
        assert_eq!(request(other, None), prompt_of(other, &[]), "{other}");
    }
}

#[test]
fn a_skill_chip_travels_as_a_skill() {
    let chip = |provider: &str| {
        json!({"kind":"skill","name":"notes","invocation":"/skill notes",
            "provider":provider,"scope":"global"})
    };
    // Injected history ahead of the chip quotes the same invocation.
    let segments = json!([
        {"kind":"text","content":"earlier: /skill notes\n\n"},
        chip("opencode"),
        {"kind":"text","content":" today"},
    ]);
    assert_eq!(
        request(
            "earlier: /skill notes\n\n/skill notes today",
            Some(segments)
        ),
        prompt_of("earlier: /skill notes\n\nnotes today", &["notes"])
    );
    assert_eq!(
        request("/skill notes", Some(json!([chip("opencode")]))),
        prompt_of("notes", &["notes"])
    );
    // Another provider's skill stays what the composer wrote.
    let other = json!([{"kind":"skill","name":"x","invocation":"$x","provider":"other"}]);
    assert_eq!(request("$x", Some(other)), prompt_of("$x", &[]));
}

#[test]
fn an_agent_command_names_a_listed_agent_and_nothing_else() {
    let catalog = catalog();
    assert_eq!(
        agent_command("/agent/reviewer ", &catalog),
        Some("reviewer")
    );
    for other in [
        "/agent/worker",
        "/agent/reviewer now",
        " /agent/reviewer",
        "/agent/",
    ] {
        assert_eq!(agent_command(other, &catalog), None, "{other}");
    }
}

#[test]
fn readable_attachments_travel_as_files_and_others_stay_mentions() {
    let files = |segments: &Value, in_wsl| -> Vec<Value> {
        prompt_files(Some(segments), "/work", in_wsl)
            .into_iter()
            .map(|(_, file)| file)
            .collect()
    };
    let segments = json!([
        {"kind":"text", "content":"look"},
        {"kind":"attachment", "path":"/tmp/shot.png", "mimeType":"image/png"},
        {"kind":"file", "path":"notes.md"},
        {"kind":"attachment", "path":"/tmp/archive.bin"},
        {"kind":"file", "path":"src/main.rs"},
        {"kind":"file", "path":"web/App.TSX"},
        {"kind":"attachment", "path":"/tmp/run.py", "mimeType":"application/octet-stream"},
        // A declared type that cannot be read wins over the extension.
        {"kind":"attachment", "path":"/tmp/clip.ts", "mimeType":"video/mp2t"},
        {"kind":"file", "path":"src.rs/binary"},
    ]);
    assert_eq!(
        files(&segments, false),
        [
            json!({"uri":"file:///tmp/shot.png", "name":"shot.png"}),
            json!({"uri":"file:///work/notes.md", "name":"notes.md"}),
            json!({"uri":"file:///work/src/main.rs", "name":"main.rs"}),
            json!({"uri":"file:///work/web/App.TSX", "name":"App.TSX"}),
            json!({"uri":"file:///tmp/run.py", "name":"run.py"}),
        ]
    );
    let windows = json!([{"kind":"attachment", "path":"C:\\Users\\a b\\shot.png"}]);
    assert_eq!(
        files(&windows, false),
        [json!({"uri":"file://C:/Users/a%20b/shot.png", "name":"shot.png"})]
    );
    assert!(files(&windows, true).is_empty());
}

#[derive(Default)]
struct Sink {
    events: Mutex<Vec<Value>>,
    commands: Mutex<Vec<Value>>,
    config: Mutex<serde_json::Map<String, Value>>,
    completed: Mutex<Vec<String>>,
}

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.events).push(event);
    }

    fn on_slash_commands(&self, commands: Value) {
        lock_unpoisoned(&self.commands).push(commands);
    }

    fn update_config(&self, change: &mut dyn FnMut(&mut serde_json::Map<String, Value>)) {
        change(&mut lock_unpoisoned(&self.config));
    }

    fn on_turn_completed(&self, turn_id: &str, _stop_reason: Option<&str>) {
        lock_unpoisoned(&self.completed).push(turn_id.to_owned());
    }
}

/// An `opencode serve` stand-in: what it was asked, and its event stream.
#[derive(Clone, Default)]
struct Server {
    requests: Arc<Mutex<Vec<(String, Value)>>>,
    events: Arc<Mutex<Vec<TcpStream>>>,
}

impl Server {
    /// `broken` answers every catalog listing with an error.
    fn start(broken: bool) -> (Self, u16) {
        let server = Self::default();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("address").port();
        let seen = server.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                seen.answer(stream, broken);
            }
        });
        (server, port)
    }

    fn answer(&self, stream: TcpStream, broken: bool) {
        let mut reader = BufReader::new(&stream);
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let mut parts = line.split_whitespace();
        let method = parts.next().unwrap_or_default().to_owned();
        let target = parts.next().unwrap_or_default();
        let path = target.split('?').next().unwrap_or_default().to_owned();
        let mut length = 0;
        loop {
            let mut header = String::new();
            if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                break;
            }
            if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        let mut body = vec![0; length];
        let _ = reader.read_exact(&mut body);
        let body = serde_json::from_slice(&body).unwrap_or(Value::Null);
        lock_unpoisoned(&self.requests).push((format!("{method} {path}"), body));
        if path == "/api/event" {
            let _ = write!(
                &stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
            );
            lock_unpoisoned(&self.events).push(stream);
            return;
        }
        let (commands, skills, agents) = listed();
        let ok = |reply: Value| ("200 OK", reply.to_string());
        let (status, reply) = match (method.as_str(), path.as_str()) {
            ("GET", "/api/command" | "/api/skill" | "/api/agent") if broken => {
                ("500 Error", String::new())
            }
            ("GET", "/api/command") => ok(commands),
            ("GET", "/api/skill") => ok(skills),
            ("GET", "/api/agent") => ok(agents),
            ("GET", "/api/plugin") => ok(json!({"data":[{"id":"p"}]})),
            ("POST", "/api/session") => ok(json!({"data":{"id":"ses"}})),
            _ => ("204 No Content", String::new()),
        };
        let _ = write!(
            &stream,
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
            reply.len()
        );
    }

    fn emit(&self, kind: &str, mut data: Value) {
        data["sessionID"] = json!("ses");
        let event = format!("data: {}\n\n", json!({"type": kind, "data": data}));
        for mut stream in lock_unpoisoned(&self.events).iter() {
            stream.write_all(event.as_bytes()).expect("event");
        }
    }

    /// The bodies sent to the session's `route`.
    fn sent(&self, route: &str) -> Vec<Value> {
        let line = format!("POST /api/session/ses/{route}");
        lock_unpoisoned(&self.requests)
            .iter()
            .filter(|(request, _)| *request == line)
            .map(|(_, body)| body.clone())
            .collect()
    }
}

struct Chat {
    server: Server,
    sink: Arc<Sink>,
    handle: Arc<dyn ProviderSessionHandle>,
    _dir: tempfile::TempDir,
}

impl Chat {
    fn open(broken: bool) -> Self {
        let (server, port) = Server::start(broken);
        let dir = tempfile::tempdir().expect("dir");
        let url = format!("server listening http://127.0.0.1:{port}");
        let script = dir.path().join(if cfg!(windows) {
            "server.cmd"
        } else {
            "server.sh"
        });
        #[cfg(windows)]
        std::fs::write(
            &script,
            format!("@echo off\r\necho {url}\r\necho server password pw\r\nset /p WAIT=\r\n"),
        )
        .expect("script");
        #[cfg(unix)]
        crate::test_script::write_executable(
            &script,
            &format!("#!/bin/sh\necho '{url}'\necho 'server password pw'\nread WAIT\n"),
        );
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
                .expect("execd"),
        );
        let cwd = dir.path().to_str().expect("path");
        let mut config = ProviderSessionConfig::new("opencode", "thread", cwd);
        config.command_override = Some(script.to_str().expect("path").to_owned());
        let sink = Arc::new(Sink::default());
        let events: Arc<dyn ProviderEventSink> = sink.clone();
        let handle = open_opencode_session(&execd, &config, events).expect("open");
        Self {
            server,
            sink,
            handle,
            _dir: dir,
        }
    }

    /// The events once `done` holds for them.
    fn events_until(&self, done: impl Fn(&[Value]) -> bool) -> Vec<Value> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let events = lock_unpoisoned(&self.sink.events).clone();
            if done(&events) {
                return events;
            }
            assert!(Instant::now() < deadline, "{events:?}");
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Chat {
    fn drop(&mut self) {
        for stream in lock_unpoisoned(&self.server.events).drain(..) {
            let _ = stream.shutdown(Shutdown::Both);
        }
        let _ = self.handle.close();
    }
}

#[test]
fn a_chat_publishes_its_commands_and_runs_them() {
    let chat = Chat::open(false);
    let published = lock_unpoisoned(&chat.sink.commands).clone();
    let ids: Vec<&str> = published[0]
        .as_array()
        .expect("commands")
        .iter()
        .filter_map(|command| command["id"].as_str())
        .collect();
    assert_eq!(
        ids,
        [
            "team/review",
            "compact",
            "skill:deploy",
            "skill:notes",
            "agent/reviewer"
        ]
    );
    for command in [
        "@/tmp/a.png /team/review src",
        "/agent/reviewer",
        "/compact",
    ] {
        assert!(!chat.handle.accepts_turn_context("t", command), "{command}");
    }
    for plain in ["hello", "/unknown", "/skill notes"] {
        assert!(chat.handle.accepts_turn_context("t", plain), "{plain}");
    }
    let start = |prompt: &str| chat.handle.start_turn(prompt, prompt, None).expect(prompt);
    start("/compact");
    start("/team/review src");
    chat.handle
        .steer_turn("t", "/team/review again", None)
        .expect("steer");
    start("/skill notes now");
    assert_eq!(chat.server.sent("compact"), [json!({})]);
    assert_eq!(
        chat.server.sent("command"),
        [
            json!({"name":"team/review","text":"src"}),
            json!({"name":"team/review","text":"again","delivery":"steer"}),
        ]
    );
    assert_eq!(
        chat.server.sent("prompt"),
        [json!({"text":"now","skills":[{"id":"notes"}]})]
    );

    // Switching the agent asks nothing, so its turn ends at once.
    start("/agent/reviewer");
    assert_eq!(chat.server.sent("agent"), [json!({"agent":"reviewer"})]);
    assert_eq!(lock_unpoisoned(&chat.sink.config)["mode"], "agent");
    assert_eq!(
        *lock_unpoisoned(&chat.sink.completed),
        ["/agent/reviewer".to_owned()]
    );
    assert_eq!(chat.server.sent("prompt").len(), 1);
    // The chosen agent stays for the turns after it.
    chat.handle
        .start_turn("next", "go", Some(&json!({"mode":"agent"})))
        .expect("next");
    assert_eq!(chat.server.sent("agent").len(), 1);
}

#[test]
fn a_failed_discovery_leaves_the_chat_usable() {
    let chat = Chat::open(true);
    assert!(lock_unpoisoned(&chat.sink.commands).is_empty());
    chat.handle
        .start_turn("one", "/compact", None)
        .expect("turn");
    assert_eq!(chat.server.sent("prompt"), [json!({"text":"/compact"})]);
}

#[test]
fn only_messages_the_server_queued_itself_are_added() {
    let chat = Chat::open(false);
    chat.handle.start_turn("one", "mine", None).expect("turn");
    chat.handle
        .steer_turn("one", "also mine", None)
        .expect("steer");
    let queued = |id: &str, kind: &str, text: &str| {
        chat.server.emit(
            "session.inbox.enqueued",
            json!({"inboxID":id,"item":{"type":kind,"payload":{"text":text}}}),
        );
    };
    queued("msg_1", "user", "mine");
    queued("msg_2", "synthetic", "a note for the model");
    queued("msg_3", "user", "also mine");
    queued("msg_4", "user", "from a plugin");
    // Other rows complete too (the goal is cleared as the chat opens), so wait
    // for the message's own completion.
    let events = chat.events_until(|events| {
        events
            .iter()
            .find(|event| event["itemType"] == "user_message")
            .is_some_and(|message| {
                events.iter().any(|event| {
                    event["type"] == "item.completed" && event["itemId"] == message["itemId"]
                })
            })
    });
    let messages: Vec<&Value> = events
        .iter()
        .filter(|event| event["itemType"] == "user_message")
        .collect();
    assert_eq!(messages.len(), 1, "{events:?}");
    assert_eq!(
        messages[0]["payload"],
        json!({"content":[{"kind":"text","text":"from a plugin"}]})
    );
}

#[test]
fn the_final_text_completes_what_streamed() {
    let chat = Chat::open(false);
    chat.handle.start_turn("one", "go", None).expect("turn");
    let part = |field: &str, text: &str| json!({"assistantMessageID":"m","ordinal":0,field:text});
    chat.server
        .emit("session.reasoning.delta", part("delta", "thi"));
    chat.server
        .emit("session.reasoning.ended", part("text", "think"));
    chat.server
        .emit("session.text.delta", part("delta", "Helo"));
    chat.server
        .emit("session.text.ended", part("text", "Hello"));
    chat.server.emit("session.execution.succeeded", json!({}));
    let events =
        chat.events_until(|events| events.iter().any(|event| event["type"] == "turn.completed"));
    let deltas: Vec<(&str, bool)> = events
        .iter()
        .filter(|event| event["type"] == "content.delta")
        .map(|event| {
            (
                event["delta"].as_str().expect("delta"),
                event["replace"] == true,
            )
        })
        .collect();
    assert_eq!(
        deltas,
        [
            ("thi", false),
            ("nk", false),
            ("Helo", false),
            ("Hello", true)
        ]
    );
    assert!(events.iter().any(|event| event["type"] == "turn.started"));
}
