#![allow(clippy::expect_used, clippy::panic)]

use std::path::Path;

use super::*;
use crate::native_supervisor::providers::lock_unpoisoned;

#[derive(Default)]
struct Sink(Mutex<Vec<Value>>);

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

impl Sink {
    fn events(&self) -> Vec<Value> {
        lock_unpoisoned(&self.0).clone()
    }

    /// The sub-agent row titled `title`.
    fn card(&self, title: &str) -> Value {
        self.events()
            .into_iter()
            .find(|event| event["type"] == "item.started" && event["payload"]["title"] == title)
            .unwrap_or_else(|| panic!("no row {title}: {:?}", self.events()))["itemId"]
            .clone()
    }

    fn ends(&self, id: &Value) -> Vec<Value> {
        self.events()
            .into_iter()
            .filter(|event| event["type"] == "item.completed" && event["itemId"] == *id)
            .collect()
    }

    fn under(&self, parent: &Value) -> Vec<Value> {
        self.events()
            .into_iter()
            .filter(|event| event["type"] == "item.started" && event["parentItemId"] == *parent)
            .collect()
    }
}

struct Fixture {
    dir: tempfile::TempDir,
    sink: Arc<Sink>,
    agents: Subagents,
}

impl Fixture {
    fn new(settle: Duration) -> Self {
        let dir = tempfile::tempdir().expect("scratch");
        std::fs::create_dir_all(dir.path().join("brain").join("parent")).expect("brain");
        let sink = Arc::new(Sink::default());
        // The monitor sleeps; each test reads with `poll`.
        let limits = Limits {
            interval: Duration::from_secs(60),
            max_interval: Duration::from_secs(60),
            settle,
        };
        let agents = Subagents::new(
            dir.path().join("brain"),
            "parent",
            "thread",
            Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
            limits,
        )
        .expect("tracker");
        Self { dir, sink, agents }
    }

    fn poll(&self) {
        let mut state = self.agents.shared.lock();
        self.agents.shared.poll(&mut state);
    }

    fn write(&self, conversation: &str, text: &str) {
        write(&self.dir.path().join("brain").join(conversation), text);
    }
}

fn write(folder: &Path, text: &str) {
    let logs = folder.join(".system_generated").join("logs");
    std::fs::create_dir_all(&logs).expect("logs");
    std::fs::write(logs.join("transcript_full.jsonl"), text).expect("transcript");
}

fn line(index: i64, kind: &str, content: &str, extra: Value) -> String {
    let mut step = json!({
        "step_index": index, "type": kind, "status": "DONE", "content": content,
    });
    if let Some(extra) = extra.as_object() {
        for (key, value) in extra {
            step[key] = value.clone();
        }
    }
    format!("{step}\n")
}

fn calls(index: i64, list: Value) -> String {
    line(index, "PLANNER_RESPONSE", "", json!({ "tool_calls": list }))
}

fn receipt(index: i64, ids: &[&str]) -> String {
    let blocks: Vec<String> = ids
        .iter()
        .map(|id| json!({ "conversationId": id }).to_string())
        .collect();
    let content = format!("Created the following subagents:\n{}", blocks.join("\n"));
    line(index, "GENERIC", &content, json!({}))
}

fn message(index: i64, sender: &str, text: &str) -> String {
    let content = format!(
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender={sender} \
         priority=HIGH content={text}\n</SYSTEM_MESSAGE>"
    );
    line(index, "SYSTEM_MESSAGE", &content, json!({}))
}

fn specs(roles: &[&str]) -> Vec<Spec> {
    let list: Vec<Value> = roles
        .iter()
        .map(|role| json!({ "Role": role, "TypeName": "research", "Prompt": "look" }))
        .collect();
    Spec::list(&json!({ "Subagents": list }))
}

#[test]
fn two_sub_agents_at_once_each_show_their_own_work_and_report() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha", "Beta"])));
    fixture.write("parent", &receipt(3, &["child-a", "child-b"]));
    fixture.write(
        "child-a",
        &(calls(
            1,
            json!([{ "name": "read_file", "args": { "Path": "a.rs" } }]),
        ) + &line(2, "GENERIC", "Created At: now\nfn a() {}", json!({}))),
    );
    let send = json!([{ "name": "send_message", "args": { "Message": "Beta done" } }]);
    fixture.write(
        "child-b",
        &(calls(
            1,
            json!([{ "name": "run_command", "args": { "CommandLine": "ls" } }]),
        ) + &calls(2, send)
            + &line(3, "GENERIC", "Message sent to parent", json!({}))),
    );
    fixture.poll();

    let (alpha, beta) = (fixture.sink.card("Alpha"), fixture.sink.card("Beta"));
    let read = &fixture.sink.under(&alpha)[0];
    assert_eq!(read["payload"]["title"], "Read a.rs");
    let done = fixture.sink.ends(&read["itemId"]);
    assert_eq!(done[0]["payload"]["result"], "fn a() {}");
    let beta_rows = fixture.sink.under(&beta);
    assert_eq!(beta_rows.len(), 1, "{beta_rows:?}");
    assert_eq!(beta_rows[0]["payload"]["command"], "ls");
    let ended = fixture.sink.ends(&beta);
    assert_eq!(ended.len(), 1, "{:?}", fixture.sink.events());
    assert_eq!(ended[0]["payload"]["result"], "Beta done");
    assert_eq!(ended[0]["payload"]["subAgentStatus"], "completed");
    assert!(fixture.sink.ends(&alpha).is_empty());
    assert!(fixture.agents.owns("child-a"));
    assert!(!fixture.agents.owns("stranger"));
}

#[test]
fn a_report_after_the_prompt_ended_completes_the_row() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha"])));
    fixture.write("parent", &receipt(1, &["child-a"]));
    fixture.write("child-a", "");
    fixture.poll();
    fixture.agents.turn_finished("completed");
    let alpha = fixture.sink.card("Alpha");
    assert!(fixture.sink.ends(&alpha).is_empty());

    fixture.write(
        "parent",
        &(receipt(1, &["child-a"]) + &message(2, "child-a", "All good")),
    );
    fixture.poll();
    let ended = fixture.sink.ends(&alpha);
    assert_eq!(ended.len(), 1, "{:?}", fixture.sink.events());
    assert_eq!(ended[0]["payload"]["status"], "success");
    assert_eq!(ended[0]["payload"]["result"], "All good");
}

#[test]
fn a_silent_sub_agent_is_given_up_after_the_turn() {
    let mut fixture = Fixture::new(Duration::ZERO);
    assert!(fixture.agents.launch("s:1", specs(&["Alpha"])));
    fixture.poll();
    let alpha = fixture.sink.card("Alpha");
    assert!(fixture.sink.ends(&alpha).is_empty(), "the turn still runs");
    fixture.agents.turn_finished("completed");
    fixture.poll();
    assert_eq!(fixture.sink.ends(&alpha)[0]["payload"]["status"], "error");
}

#[test]
fn a_stopped_turn_cancels_its_sub_agents() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha"])));
    fixture.agents.turn_finished("cancelled");
    let alpha = fixture.sink.card("Alpha");
    let ended = fixture.sink.ends(&alpha);
    assert_eq!(ended[0]["payload"]["subAgentStatus"], "cancelled");
}

#[test]
fn closing_the_session_ends_a_running_sub_agent_and_its_reader() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha"])));
    fixture.write("parent", &receipt(1, &["child-a"]));
    fixture.write(
        "child-a",
        &calls(
            1,
            json!([{ "name": "read_file", "args": { "Path": "a.rs" } }]),
        ),
    );
    fixture.poll();
    let alpha = fixture.sink.card("Alpha");
    let row = fixture.sink.under(&alpha)[0]["itemId"].clone();
    let Fixture { agents, sink, dir } = fixture;
    let shared = Arc::downgrade(&agents.shared);
    drop(agents);
    assert!(shared.upgrade().is_none(), "the reader thread was joined");
    assert_eq!(sink.ends(&row)[0]["payload"]["status"], "error");
    let ended = sink.ends(&alpha);
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0]["payload"]["result"], INTERRUPTED);
    drop(dir);
}

#[test]
fn a_half_written_line_waits_for_the_rest_of_it() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha"])));
    fixture.write("parent", &receipt(1, &["child-a"]));
    let whole = calls(
        1,
        json!([{ "name": "read_file", "args": { "Path": "a.rs" } }]),
    );
    fixture.write("child-a", &whole[..whole.len() - 9]);
    fixture.poll();
    let alpha = fixture.sink.card("Alpha");
    assert!(fixture.sink.under(&alpha).is_empty());
    fixture.write("child-a", &whole);
    fixture.poll();
    fixture.poll();
    assert_eq!(fixture.sink.under(&alpha).len(), 1);
}

#[test]
fn an_id_that_leaves_the_conversation_folder_is_not_read() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha"])));
    write(
        &fixture.dir.path().join("outside"),
        &calls(
            1,
            json!([{ "name": "read_file", "args": { "Path": "secret" } }]),
        ),
    );
    fixture.write("parent", &receipt(1, &["../outside", r"..\outside"]));
    fixture.poll();
    fixture.poll();
    let alpha = fixture.sink.card("Alpha");
    assert!(fixture.sink.under(&alpha).is_empty());
    assert!(!fixture.agents.owns("../outside"));
    let sink = Arc::new(Sink::default()) as Arc<dyn ProviderEventSink>;
    let brain = fixture.dir.path().join("brain");
    assert!(Subagents::new(brain, "..", "thread", sink, Limits::default()).is_none());
}

#[cfg(unix)]
#[test]
fn a_conversation_folder_that_is_a_link_is_not_followed() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha"])));
    let outside = fixture.dir.path().join("outside");
    write(
        &outside,
        &calls(
            1,
            json!([{ "name": "read_file", "args": { "Path": "secret" } }]),
        ),
    );
    std::os::unix::fs::symlink(&outside, fixture.dir.path().join("brain").join("child-a"))
        .expect("link");
    fixture.write("parent", &receipt(1, &["child-a"]));
    fixture.poll();
    let alpha = fixture.sink.card("Alpha");
    assert!(fixture.sink.under(&alpha).is_empty());
}

#[test]
fn a_launch_that_names_nothing_is_filled_from_the_parent_transcript() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", Vec::new()));
    let launch = json!([{ "name": "invoke_subagent", "args": { "Subagents": [
        { "Role": "Alpha" }, { "Role": "Beta" },
    ] } }]);
    // The second child is named before the list of active ones is printed.
    fixture.write(
        "parent",
        &(calls(1, launch) + &receipt(2, &["child-a", "child-b"])),
    );
    fixture.write("child-a", "");
    fixture.write(
        "child-b",
        &calls(
            1,
            json!([{ "name": "grep_search", "args": { "Query": "x" } }]),
        ),
    );
    fixture.poll();
    let renamed = fixture
        .sink
        .events()
        .into_iter()
        .find(|event| event["type"] == "item.updated" && event["payload"]["title"] == "Alpha")
        .expect("the first row is renamed");
    let beta = fixture.sink.card("Beta");
    assert!(fixture.sink.under(&renamed["itemId"]).is_empty());
    assert_eq!(
        fixture.sink.under(&beta)[0]["payload"]["title"],
        "Search: x"
    );
}

#[test]
fn an_approval_call_is_the_row_of_the_one_child_that_planned_it() {
    let mut fixture = Fixture::new(Duration::from_secs(60));
    assert!(fixture.agents.launch("s:1", specs(&["Alpha", "Beta"])));
    fixture.write("parent", &receipt(1, &["child-a", "child-b"]));
    let run = |line: &str| {
        calls(
            1,
            json!([{ "name": "run_command", "args": { "CommandLine": line } }]),
        )
    };
    fixture.write("child-a", &run("npm test"));
    fixture.write("child-b", &run("npm run lint"));
    let command = |line: &str| Command {
        line: line.to_owned(),
        cwd: None,
    };
    assert!(fixture.agents.claim("wire-1", &command("npm test")));
    assert!(!fixture.agents.claim("wire-2", &command("cargo test")));
    assert!(fixture.agents.claimed_update("wire-1", true));
    let alpha = fixture.sink.card("Alpha");
    let row = fixture.sink.under(&alpha)[0]["itemId"].clone();
    assert_eq!(fixture.sink.ends(&row)[0]["payload"]["status"], "error");

    // Shown from the wire first, so the transcript does not repeat it.
    fixture.write(
        "child-b",
        &(run("npm run lint")
            + &calls(
                2,
                json!([
                    { "name": "run_command", "args": { "CommandLine": "cargo test" } }
                ]),
            )),
    );
    fixture.poll();
    let beta = fixture.sink.card("Beta");
    assert_eq!(fixture.sink.under(&beta).len(), 1);
}

#[test]
fn a_launch_keeps_its_own_row_where_there_is_no_conversation() {
    let dir = tempfile::tempdir().expect("scratch");
    let sink = Arc::new(Sink::default());
    let mut agents = Subagents::new(
        dir.path().join("brain"),
        "parent",
        "thread",
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
        Limits::default(),
    )
    .expect("tracker");
    assert!(!agents.launch("s:1", specs(&["Alpha"])));
    assert!(sink.events().is_empty());
}
