//! Behavior every ACP agent gets: composer picks, confirmed selections, errors
//! written into replies, one card per plan and inferred sub-agent nesting.

use super::super::acp_errors::{api_error_reply, is_fatal_quota};
use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;

/// Records every setter and prompt beside the script, and answers as the
/// prompt text asks.
const AGENT: &str = r#"
const fs = require('fs');
const path = require('path');
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const record = (line) => fs.appendFileSync(path.join(__dirname, 'requests'), line + '\n');
const chunk = (text) => send({ method: 'session/update', params: { sessionId: 's1',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const select = (id, category, currentValue, values) => ({ type: 'select', id, category,
  currentValue, options: values.map((value) => ({ value, name: value })) });
const modes = (process.env.MODES || '').split(',').filter(Boolean);
const refuses = (process.env.REFUSES || '').split(',');
const state = { model: 'model-a', thinking: 'false', effort: 'low', fast: 'false',
  context: '272k', mode: modes[0] };
const options = () => [
  ...(modes.length ? [select('mode', 'mode', state.mode, modes)] : []),
  select('model', 'model', state.model, ['model-a', 'model-b']),
  select('thinking', 'thought_level', state.thinking, ['false', 'true']),
  select('effort', 'thought_level', state.effort, ['low', 'high']),
  select('speed', 'model_config', state.fast, ['false', 'true']),
  select('window', 'model_config', state.context, ['272k', '1m']),
];
// How many model writes are answered with the old model.
let keeps = Number(process.env.KEEPS_MODEL || 0);
let stopped;
lines.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1', configOptions: options() } });
  } else if (method === 'session/load') {
    record('load');
    send({ id, result: {} });
  } else if (method === 'session/set_config_option') {
    record(params.configId + '=' + params.value);
    if (refuses.includes(params.configId)) {
      send({ id, error: { code: -32602, message: 'not available' } });
      return;
    }
    const key = { speed: 'fast', window: 'context' }[params.configId] || params.configId;
    if (key === 'model' && keeps > 0) keeps -= 1;
    else state[key] = params.value;
    send({ id, result: { configOptions: options() } });
  } else if (method === 'session/cancel') {
    record('cancel');
    if (stopped) stopped();
  } else if (method === 'session/prompt') {
    record('prompt');
    const text = params.prompt.map((block) => block.text || '').join('');
    if (text === 'payment') {
      chunk('Error: 402 {"detail":"Usage limit reached.","status":402}');
      send({ id, error: { code: -32603, message: 'Internal error' } });
    } else if (text === 'quota') {
      // Never answered: such an agent goes on retrying.
      chunk('Error: 429 status code (no body)');
    } else if (text === 'background') {
      send({ id, result: { stopReason: 'end_turn' } });
      setTimeout(() => chunk('still working'), 100);
    } else if (text === 'stopped') {
      stopped = () => {
        chunk('Info: Operation cancelled by user');
        send({ id, result: { stopReason: 'end_turn' } });
      };
      chunk('working');
    } else {
      chunk('done');
      const stopReason = text === 'long' ? 'max_tokens' : 'end_turn';
      send({ id, result: { stopReason } });
    }
  }
});
"#;

struct Agent {
    sink: Arc<Sink>,
    session: Arc<dyn ProviderSessionHandle>,
    dir: tempfile::TempDir,
}

impl Agent {
    fn open(
        provider: &str,
        configure: impl FnOnce(ProviderSessionConfig) -> ProviderSessionConfig,
    ) -> Self {
        let dir = tempfile::tempdir().expect("fixture");
        let script = dir.path().join("agent.js");
        std::fs::write(&script, AGENT).expect("agent script");
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
                .expect("direct execd"),
        );
        let config = configure(
            ProviderSessionConfig::new(provider, "thread", &*dir.path().to_string_lossy())
                .with_command_override("node")
                .with_args_override(vec![script.to_string_lossy().into_owned()]),
        );
        let sink = Arc::new(Sink::default());
        let manifests = default_class1_acp_manifests();
        // A registry agent has no manifest of its own.
        let manifest = manifests
            .iter()
            .find(|manifest| manifest.id == provider)
            .or_else(|| {
                manifests
                    .iter()
                    .find(|manifest| manifest.id == "acp-generic")
            });
        let session = open_acp_session(
            &execd,
            RuntimeLane::Acp,
            manifest,
            &config,
            Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
        )
        .expect("session");
        Self { sink, session, dir }
    }

    /// Run a turn to its end and return its state.
    fn turn(&self, number: usize, prompt: &str, config: Option<&Value>) -> String {
        self.session
            .start_turn(&format!("turn-{number}"), prompt, config)
            .expect("enqueue");
        self.sink.wait("turn end", "turn.completed", number)["state"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    fn requests(&self) -> Vec<String> {
        std::fs::read_to_string(self.dir.path().join("requests"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    fn errors(&self) -> Vec<String> {
        self.sink
            .events()
            .iter()
            .filter(|event| event["type"] == "error")
            .filter_map(|event| event["message"].as_str().map(str::to_owned))
            .collect()
    }
}

#[test]
fn thinking_fast_and_context_picks_reach_the_agent() {
    let agent = Agent::open("acp-registry", |mut config| {
        config.reasoning_effort = Some("high".to_owned());
        config.extra = json!({"config": {"thinking": true, "fast": true, "contextSize": "1m"}});
        config
    });
    assert_eq!(agent.turn(1, "go", None), "completed");
    assert_eq!(
        agent.requests(),
        [
            "effort=high",
            "thinking=true",
            "speed=true",
            "window=1m",
            "prompt"
        ]
    );
    // Unchanged picks are not written again; a changed one is.
    assert_eq!(
        agent.turn(2, "go", Some(&json!({"fast": false, "effort": "high"}))),
        "completed"
    );
    assert_eq!(agent.requests()[5..], ["speed=false", "prompt"]);
}

#[test]
fn a_model_the_agent_kept_is_sent_again_before_the_prompt() {
    let agent = Agent::open("commandcode", |mut config| {
        config.model = Some("model-b".to_owned());
        config.with_env("KEEPS_MODEL", "1")
    });
    assert_eq!(agent.turn(1, "go", None), "completed");
    assert_eq!(
        agent.requests(),
        ["model=model-b", "model=model-b", "prompt"]
    );
}

#[test]
fn a_model_the_agent_never_takes_fails_the_turn_without_a_prompt() {
    let agent = Agent::open("commandcode", |mut config| {
        config.model = Some("model-b".to_owned());
        config.with_env("KEEPS_MODEL", "5")
    });
    assert_eq!(agent.turn(1, "go", None), "failed");
    assert_eq!(agent.requests(), ["model=model-b", "model=model-b"]);
    assert_eq!(
        agent.errors(),
        ["The agent did not confirm the requested model selection"]
    );
}

#[test]
fn a_cut_short_or_failed_turn_leaves_the_thread_in_error() {
    let agent = Agent::open("acp-registry", |config| config);
    assert_eq!(agent.turn(1, "go", None), "completed");
    assert_eq!(agent.sink.count("status.error"), 0);
    assert_eq!(agent.turn(2, "long", None), "completed");
    assert_eq!(agent.sink.count("status.error"), 1);
    assert_eq!(agent.turn(3, "payment", None), "failed");
    assert_eq!(agent.sink.count("status.error"), 2);
}

#[test]
fn a_stop_the_agent_answers_in_words_is_a_cancel() {
    let agent = Agent::open("acp-registry", |config| config);
    agent
        .session
        .start_turn("turn-1", "stopped", None)
        .expect("enqueue");
    agent.sink.wait("the reply", "content.delta", 1);
    agent.session.interrupt(Some("turn-1")).expect("stop");
    let ended = agent.sink.wait("turn end", "turn.completed", 1);
    assert_eq!(ended["state"], "cancelled");
}

#[test]
fn stopping_work_factory_started_itself_ends_its_process() {
    let agent = Agent::open("factory", |config| config);
    assert_eq!(agent.turn(1, "background", None), "completed");
    let started = agent.sink.wait("its own turn", "turn.started", 2);
    agent
        .session
        .interrupt(started["turnId"].as_str())
        .expect("stop");
    let ended = agent.sink.wait("turn end", "turn.completed", 2);
    assert_eq!(ended["state"], "cancelled");
    // The next turn resumes the conversation in a new process. The old one is
    // ended at once, so it may never get to read the cancel sent before that.
    assert_eq!(agent.turn(3, "go", None), "completed");
    let requests = agent.requests();
    let kept: Vec<_> = requests.iter().filter(|line| *line != "cancel").collect();
    assert_eq!(kept, ["prompt", "load", "prompt"]);
    assert_eq!(agent.sink.count("session.exited"), 0);
}

#[test]
fn a_refused_model_leaves_the_turn_to_run_with_the_rest() {
    let agent = Agent::open("acp-registry", |mut config| {
        config.model = Some("model-b".to_owned());
        config.reasoning_effort = Some("high".to_owned());
        config.with_env("REFUSES", "model")
    });
    assert_eq!(agent.turn(1, "go", None), "completed");
    assert_eq!(agent.requests(), ["model=model-b", "effort=high", "prompt"]);
    assert_eq!(agent.errors(), Vec::<String>::new());
    // The next turn asks for the model again.
    assert_eq!(agent.turn(2, "go", None), "completed");
    assert_eq!(agent.requests()[3], "model=model-b");
}

#[test]
fn a_copilot_model_the_account_lost_fails_the_turn_until_another_is_picked() {
    let agent = Agent::open("copilot", |mut config| {
        config.model = Some("retired-model".to_owned());
        config
    });
    assert_eq!(agent.turn(1, "go", None), "failed");
    assert_eq!(agent.requests(), Vec::<String>::new());
    assert_eq!(
        agent.errors(),
        [
            "The model \"retired-model\" is not available for this account. Choose another model and try again."
        ]
    );
    let listed = json!({"model": "model-b"});
    assert_eq!(agent.turn(2, "go", Some(&listed)), "completed");
    assert_eq!(agent.requests(), ["model=model-b", "prompt"]);
}

#[test]
fn a_refused_mode_runs_the_turn_only_in_a_stricter_one() {
    let refusing = |modes: &str| {
        let modes = modes.to_owned();
        Agent::open("acp-registry", move |config| {
            config.with_env("MODES", &modes).with_env("REFUSES", "mode")
        })
    };
    let kept_stricter = refusing("default,yolo");
    let never = json!({"approvalPolicy": "never"});
    assert_eq!(kept_stricter.turn(1, "go", Some(&never)), "completed");
    assert_eq!(kept_stricter.requests(), ["mode=yolo", "prompt"]);

    let kept_looser = refusing("yolo,default");
    let ask = json!({"approvalPolicy": "default"});
    assert_eq!(kept_looser.turn(1, "go", Some(&ask)), "failed");
    assert_eq!(kept_looser.requests(), ["mode=default"]);
    assert!(kept_looser.errors()[0].starts_with("The agent did not switch to default mode"));
}

#[test]
fn an_error_written_into_the_reply_fails_the_turn_once() {
    let agent = Agent::open("acp-registry", |config| config);
    assert_eq!(agent.turn(1, "payment", None), "failed");
    // The bare "Internal error" that follows adds nothing.
    assert_eq!(agent.errors(), ["Usage limit reached."]);
    assert_eq!(agent.sink.count("content.delta"), 0);
    assert_eq!(agent.turn(2, "go", None), "completed");
}

#[test]
fn a_quota_error_ends_the_prompt_the_agent_would_retry_forever() {
    let agent = Agent::open("acp-registry", |config| config);
    assert_eq!(agent.turn(1, "quota", None), "failed");
    assert_eq!(
        agent.errors(),
        ["Rate limit exceeded (HTTP 429). Wait and retry, or switch models."]
    );
    assert_eq!(agent.turn(2, "go", None), "completed");
    assert_eq!(agent.requests(), ["prompt", "cancel", "prompt"]);
}

#[test]
fn http_failures_are_told_apart_from_ordinary_replies() {
    let factory = r#"Error: 402 {"detail":"You've reached your 5-hour Droid Core usage limit (resets in 0h 3min).\nReload Extra Usage credits or wait for your limits to reset.","status":402,"title":"Payment Required","displayToUser":true}"#;
    assert_eq!(
        api_error_reply(factory).as_deref(),
        Some(
            "You've reached your 5-hour Droid Core usage limit (resets in 0h 3min).\nReload Extra Usage credits or wait for your limits to reset."
        )
    );
    assert!(
        api_error_reply("Error: 403 status code (no body)")
            .is_some_and(|message| message.starts_with("Access denied (HTTP 403)."))
    );
    assert_eq!(api_error_reply("Here is the fix for your bug."), None);
    assert_eq!(api_error_reply("Error: something went wrong"), None);
    assert_eq!(api_error_reply("Error: 500 first line\nthen prose"), None);
    assert!(!is_fatal_quota("Usage limit reached."));
}

/// Session updates applied as the worker applies them.
struct Feed {
    activity: acp_activity::SessionActivity,
    modes: acp_modes::SessionModes,
    options: Option<Value>,
    mapper: CanonicalTurnMapper,
    sink: Arc<Sink>,
    terminals: Arc<AcpTerminalRegistry>,
    _dir: tempfile::TempDir,
}

impl Feed {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("fixture");
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd"),
        );
        let mut activity = acp_activity::SessionActivity::new(
            acp_config_sync::ConfigBindings {
                fast: None,
                model: None,
            },
            false,
            None,
        );
        activity.sub_agents = Some(Default::default());
        Self {
            activity,
            modes: acp_modes::SessionModes::new(None, None),
            options: None,
            mapper: CanonicalTurnMapper::new("t"),
            sink: Arc::new(Sink::default()),
            terminals: AcpTerminalRegistry::new(execd, ".", None),
            _dir: dir,
        }
    }

    /// Apply one update and return the events it added.
    fn update(&mut self, update: Value) -> Vec<Value> {
        let before = self.sink.events().len();
        let update =
            parse_session_update(&json!({"sessionId":"s", "update":update})).expect("update");
        self.activity.apply(
            &update,
            acp_activity::SessionView {
                modes: &mut self.modes,
                options: &mut self.options,
                mapper: &mut self.mapper,
                sink: self.sink.as_ref(),
                terminals: &self.terminals,
            },
        );
        self.sink.events().split_off(before)
    }

    fn call(&mut self, id: &str, mut fields: Value) -> Vec<Value> {
        fields["sessionUpdate"] = json!("tool_call");
        fields["toolCallId"] = json!(id);
        self.update(fields)
    }

    fn change(&mut self, id: &str, mut fields: Value) -> Vec<Value> {
        fields["sessionUpdate"] = json!("tool_call_update");
        fields["toolCallId"] = json!(id);
        self.update(fields)
    }

    fn say(&mut self, text: &str) -> Vec<Value> {
        self.update(json!({"sessionUpdate":"agent_message_chunk",
            "content":{"type":"text", "text":text}}))
    }

    fn end_turn(&mut self) {
        self.activity
            .complete_turn(&mut self.mapper, self.sink.as_ref(), "turn", "completed");
    }
}

fn started(events: &[Value]) -> Value {
    events
        .iter()
        .find(|event| event["type"] == "item.started")
        .cloned()
        .unwrap_or_else(|| panic!("nothing started: {events:?}"))
}

fn launch(description: &str, subject: &str) -> Value {
    json!({"title": description, "status": "in_progress",
        "rawInput": {"description": description, "subagent_type": "Explore", "prompt": subject}})
}

#[test]
fn a_plan_stays_one_card_across_text_and_calls() {
    let mut feed = Feed::new();
    let plan = |status: &str| {
        json!({"sessionUpdate":"plan", "entries":[
            {"content":"Read", "status":status}, {"content":"Write", "status":"pending"}]})
    };
    let first = started(&feed.update(plan("in_progress")));
    feed.say("Reading.");
    feed.call(
        "r",
        json!({"title":"Read a", "kind":"read", "status":"completed"}),
    );
    feed.update(json!({"sessionUpdate":"agent_thought_chunk",
        "content":{"type":"text", "text":"Next."}}));
    let second = feed.update(plan("completed"));
    assert!(
        second
            .iter()
            .any(|event| event["type"] == "item.updated" && event["itemId"] == first["itemId"]),
        "{second:?}"
    );
    feed.end_turn();
    let cards = feed
        .sink
        .events()
        .iter()
        .filter(|event| event["type"] == "item.started" && event["itemType"] == "plan")
        .count();
    assert_eq!(cards, 1);
}

#[test]
fn no_plan_step_is_left_running_after_its_turn() {
    let mut feed = Feed::new();
    let plan = started(&feed.update(json!({"sessionUpdate":"plan", "entries":[
        {"content":"Read", "status":"completed"},
        {"content":"Write", "status":"in_progress"}]})));
    feed.end_turn();
    let closed = feed
        .sink
        .events()
        .into_iter()
        .find(|event| event["type"] == "item.completed" && event["itemId"] == plan["itemId"])
        .expect("the plan card closes");
    assert_eq!(
        closed["payload"]["steps"],
        json!([{"step":"Read", "status":"completed"}, {"step":"Write", "status":"pending"}])
    );
}

#[test]
fn a_plan_can_be_replaced_by_markdown_and_removed() {
    let mut feed = Feed::new();
    let plan = started(&feed.update(json!({"sessionUpdate":"plan_update", "plan":{
        "type":"items", "entries":[{"content":"Read", "status":"pending"}]}})));
    assert_eq!(plan["payload"]["steps"][0]["step"], "Read");
    let events = feed.update(json!({"sessionUpdate":"plan_update", "plan":{
        "type":"markdown", "content":"# Plan\n- [x] Read\n2. [~] Write   it\n* Test"}}));
    assert_eq!(
        events.last().expect("update")["payload"]["steps"],
        json!([
            {"step":"Read", "status":"completed"},
            {"step":"Write it", "status":"in_progress"},
            {"step":"Test", "status":"pending"},
        ])
    );
    let removed = feed.update(json!({"sessionUpdate":"plan_removed", "planId":"p"}));
    assert!(
        removed
            .iter()
            .any(|event| event["type"] == "item.completed" && event["itemId"] == plan["itemId"]),
        "{removed:?}"
    );
}

#[test]
fn images_and_links_in_a_reply_stay_on_its_message() {
    let mut feed = Feed::new();
    let message = started(&feed.say("Here."));
    let mut chunk = |content: Value| {
        feed.update(json!({"sessionUpdate":"agent_message_chunk", "content":content}))
    };
    chunk(json!({"type":"image", "data":"aGk=", "mimeType":"image/png"}));
    let events =
        chunk(json!({"type":"resource_link", "uri":"file:///work/notes.txt", "name":"notes.txt"}));
    let update = events.last().expect("update");
    assert_eq!(update["itemId"], message["itemId"]);
    assert_eq!(
        update["payload"]["content"],
        json!([
            {"kind":"image", "mimeType":"image/png", "dataUrl":"data:image/png;base64,aGk="},
            {"kind":"file", "path":"/work/notes.txt", "name":"notes.txt"},
        ])
    );
}

#[test]
fn a_resent_finished_todo_write_opens_no_second_card() {
    let mut feed = Feed::new();
    let done = json!({"title":"todo_write", "status":"completed",
        "rawInput":{"todos":[{"content":"Read", "status":"completed"}]}});
    assert_eq!(started(&feed.call("t", done.clone()))["itemType"], "plan");
    assert_eq!(feed.change("t", done), Vec::<Value>::new());
}

#[test]
fn a_task_tool_nests_what_follows_under_its_row() {
    let mut feed = Feed::new();
    let parent = started(&feed.call(
        "tc-subagent",
        json!({"title":"Critiquing path fixes", "status":"in_progress", "rawInput":{
            "description":"Critiquing path fixes", "agent_type":"rubber-duck",
            "name":"path-fix-duck", "prompt":"We need to get a clean green run."}}),
    ));
    assert_eq!(parent["payload"]["isSubAgent"], true);
    let child = feed.say("Looking for edge cases.");
    assert_eq!(
        started(&child)["parentItemId"],
        parent["itemId"],
        "{child:?}"
    );
    assert!(
        child.iter().any(|event| event["itemId"] == parent["itemId"]
            && event["payload"]["progress"]["stepCount"] == 1),
        "{child:?}"
    );
    let tool = feed.call(
        "read",
        json!({"title":"Read a", "kind":"read", "status":"in_progress"}),
    );
    assert_eq!(started(&tool)["parentItemId"], parent["itemId"]);
    // Its later updates stay with the row it opened.
    let done = feed.change("read", json!({"status":"completed"}));
    assert!(
        done.iter()
            .all(|event| event["parentItemId"] == parent["itemId"]),
        "{done:?}"
    );
    feed.change(
        "tc-subagent",
        json!({"status":"completed", "rawOutput":"Done"}),
    );
    let after = feed.say("Back in the main reply.");
    assert!(started(&after)["parentItemId"].is_null(), "{after:?}");
}

#[test]
fn progress_of_a_sub_agent_call_becomes_its_transcript() {
    let mut feed = Feed::new();
    let parent = started(&feed.call(
        "a",
        json!({"title":"Explore watcher", "status":"in_progress", "rawInput":{
            "subagent_type":"worker", "model":"gemini-2.5-pro", "prompt":"Trace"}}),
    ));
    let update = feed.change(
        "a",
        json!({"title":"Reading README.md", "status":"in_progress"}),
    );
    let row = started(&update);
    assert_eq!(row["itemType"], "assistant_message");
    assert_eq!(row["parentItemId"], parent["itemId"]);
    let merged = update
        .iter()
        .rfind(|event| event["itemId"] == parent["itemId"])
        .expect("parent update");
    assert_eq!(
        merged["payload"]["progress"]["description"],
        "Reading README.md"
    );
    assert_eq!(merged["payload"]["progress"]["model"], "gemini-2.5-pro");
    assert_eq!(merged["payload"]["progress"]["stepCount"], 1);
    let repeated = feed.change(
        "a",
        json!({"title":"Reading README.md", "status":"in_progress"}),
    );
    assert!(
        repeated
            .iter()
            .all(|event| event["type"] != "content.delta"),
        "{repeated:?}"
    );
    let done = feed.change("a", json!({"status":"completed", "rawOutput":"Done"}));
    let ended = |item: &Value| {
        done.iter()
            .position(|event| event["type"] == "item.completed" && event["itemId"] == *item)
            .unwrap_or_else(|| panic!("not ended: {done:?}"))
    };
    assert!(ended(&row["itemId"]) < ended(&parent["itemId"]));
    assert!(
        done.iter().any(|event| event["delta"] == "\n\nDone"),
        "{done:?}"
    );
}

#[test]
fn concurrent_sub_agents_are_siblings_and_their_calls_are_matched() {
    let mut feed = Feed::new();
    let readme = started(&feed.call("a", launch("Inspect README.md", "Read README.md")));
    let hello = started(&feed.call("b", launch("Inspect hello.txt", "Read hello.txt")));
    assert!(hello["parentItemId"].is_null(), "{hello}");
    for (id, path, owner) in [
        ("r", "/fixture/README.md", &readme),
        ("h", "/fixture/hello.txt", &hello),
    ] {
        let events = feed.call(
            id,
            json!({"title": format!("Read {path}"), "kind":"read", "status":"in_progress",
                "rawInput":{"file_path":path}, "locations":[{"path":path}]}),
        );
        assert_eq!(started(&events)["parentItemId"], owner["itemId"], "{id}");
    }
}

#[test]
fn a_background_sub_agent_takes_nothing_and_outlives_the_turn() {
    let mut feed = Feed::new();
    let parent = started(&feed.call("a", launch("Inspect mapping", "Trace")));
    feed.change(
        "a",
        json!({"status":"in_progress", "rawInput":{
            "subagent_type":"Explore", "background":true}}),
    );
    let reply = feed.say("A separate foreground reply");
    assert!(started(&reply)["parentItemId"].is_null(), "{reply:?}");
    feed.end_turn();
    assert!(
        !feed.sink.events().iter().any(|event| {
            event["type"] == "item.completed" && event["itemId"] == parent["itemId"]
        }),
        "the row is still running"
    );
    let done = feed.change("a", json!({"status":"completed", "rawOutput":"Found it"}));
    assert!(
        done.iter()
            .any(|event| event["type"] == "item.completed" && event["itemId"] == parent["itemId"]),
        "{done:?}"
    );
}
