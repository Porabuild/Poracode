//! Turns against a scripted agent process.

use super::*;

const WAIT: Duration = Duration::from_secs(20);

struct Agent {
    session: Arc<dyn ProviderSessionHandle>,
    sink: Arc<CollectingSink>,
    /// Every line the agent received.
    trace: std::path::PathBuf,
    /// Dropping the executor stops its agent processes.
    _executor: ProviderExecutor,
    _dir: TempDir,
}

/// Opens `provider` against a shell agent. `case` arms answer one request
/// line each, with the request id in `$id`.
fn agent(provider: &str, cases: &str, configure: impl FnOnce(&mut ProviderSessionConfig)) -> Agent {
    let dir = TempDir::new().expect("tempdir");
    let trace = dir.path().join("trace");
    let body = format!(
        r#"#!/bin/sh
trace='{}'
printf '%s\n' "$*" > "$trace.argv"
prompts=0
reply() {{ printf '{{"jsonrpc":"2.0","id":%s,%s}}\n' "$id" "$1"; }}
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$trace"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\("\{{0,1\}}[^",}}]*"\{{0,1\}}\).*/\1/p')
  case "$line" in
{cases}
  esac
done
"#,
        trace.display()
    );
    let script = write_exec_script(&dir, "agent.sh", &body);
    let executor = make_executor(&dir, SidecarHostConfig::new(), false);
    let mut config =
        ProviderSessionConfig::new(provider, "thread", dir.path().to_string_lossy().as_ref())
            .with_command_override(script)
            .with_args_override(Vec::new());
    configure(&mut config);
    let sink = CollectingSink::new();
    let session = executor
        .open_session(config, sink.clone())
        .expect("session");
    Agent {
        session,
        sink,
        trace,
        _executor: executor,
        _dir: dir,
    }
}

impl Agent {
    /// Runs one turn and returns how it ended.
    fn turn(&self, turn_id: &str) -> String {
        self.turn_with(turn_id, &json!({}))
    }

    fn turn_with(&self, turn_id: &str, config: &Value) -> String {
        self.session
            .start_turn(turn_id, "hello", Some(config))
            .expect("enqueue");
        let ended = |event: &Value| event["type"] == "turn.completed" && event["turnId"] == turn_id;
        assert!(
            self.sink
                .wait_until(WAIT, |events| events.iter().any(ended)),
            "no completion for {turn_id}: {:?}",
            self.sink.snapshot()
        );
        self.sink
            .snapshot()
            .iter()
            .find(|event| ended(event))
            .and_then(|event| event["state"].as_str())
            .unwrap_or_default()
            .to_owned()
    }

    fn received(&self) -> Vec<Value> {
        fs::read_to_string(&self.trace)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }
}

const ACP_HANDSHAKE: &str = r#"
    *'"method":"initialize"'*) reply '"result":{"protocolVersion":1,"agentCapabilities":{}}' ;;
    *'"method":"session/new"'*) reply '"result":{"sessionId":"s1"}' ;;
"#;

#[test]
fn a_rejected_prompt_keeps_the_acp_session() {
    let cases = format!(
        r#"{ACP_HANDSHAKE}
    *'"method":"session/prompt"'*)
      prompts=$((prompts+1))
      if [ "$prompts" = 1 ]; then reply '"error":{{"code":-32000,"message":"rate limited"}}'
      else reply '"result":{{"stopReason":"end_turn"}}'; fi ;;
"#
    );
    let agent = agent("qwen", &cases, |_| {});
    assert_eq!(agent.turn("one"), "failed");
    assert_eq!(agent.turn("two"), "completed");
}

#[test]
fn a_model_error_keeps_the_pi_session() {
    let cases = r#"
    *'"type":"get_commands"'*)
      printf '{"type":"response","id":%s,"success":true,"data":{"commands":[]}}\n' "$id" ;;
    *'"type":"get_session_stats"'*)
      printf '{"type":"response","id":%s,"success":true,"data":{"sessionId":"s1"}}\n' "$id" ;;
    *'"type":"prompt"'*)
      prompts=$((prompts+1))
      printf '{"type":"response","id":%s,"success":true}\n' "$id"
      if [ "$prompts" = 1 ]; then
        printf '%s\n' '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error","errorMessage":"overloaded"}]}' '{"type":"agent_settled"}'
      else
        printf '%s\n' '{"type":"agent_end","messages":[]}' '{"type":"agent_settled"}'
      fi ;;
"#;
    let agent = agent("pi", cases, |_| {});
    assert_eq!(agent.turn("one"), "failed");
    assert_eq!(agent.turn("two"), "completed");
}

#[test]
fn a_rejected_prompt_keeps_the_devin_session() {
    let cases = format!(
        r#"{ACP_HANDSHAKE}
    *'"method":"session/prompt"'*)
      prompts=$((prompts+1))
      if [ "$prompts" = 1 ]; then reply '"error":{{"code":-32000,"message":"rate limited"}}'
      else reply '"result":{{"stopReason":"end_turn"}}'; fi ;;
"#
    );
    let agent = agent("devin", &cases, |_| {});
    assert_eq!(agent.turn("one"), "failed");
    assert_eq!(agent.turn("two"), "completed");
}

const ACP_WITH_MODES: &str = r#"
    *'"method":"initialize"'*) reply '"result":{"protocolVersion":1,"agentCapabilities":{}}' ;;
    *'"method":"session/new"'*) reply '"result":{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[{"id":"default","name":"Default"},{"id":"plan","name":"Plan"},{"id":"yolo","name":"Yolo"}]}}' ;;
    *'"method":"session/set_mode"'*) reply '"result":{}' ;;
    *'"method":"session/prompt"'*) reply '"result":{"stopReason":"end_turn"}' ;;
"#;

#[test]
fn acp_modes_follow_the_thread_before_each_prompt() {
    let agent = agent("qwen", ACP_WITH_MODES, |_| {});
    for (turn_id, config) in [
        ("one", json!({"approvalPolicy":"default"})),
        ("two", json!({"approvalPolicy":"never"})),
        ("three", json!({"approvalPolicy":"never"})),
        ("four", json!({"approvalPolicy":"never","mode":"plan"})),
    ] {
        assert_eq!(agent.turn_with(turn_id, &config), "completed");
    }
    let sent: Vec<String> = agent
        .received()
        .iter()
        .filter_map(|request| match request["method"].as_str()? {
            "session/set_mode" => request["params"]["modeId"].as_str().map(str::to_owned),
            "session/prompt" => Some("prompt".to_owned()),
            _ => None,
        })
        .collect();
    assert_eq!(
        sent,
        ["prompt", "yolo", "prompt", "prompt", "plan", "prompt"]
    );
}

#[test]
fn a_bypass_the_agent_has_no_mode_for_is_approved_by_the_host() {
    let cases = format!(
        r#"{ACP_HANDSHAKE}
    *'"method":"session/prompt"'*)
      printf '%s\n' '{{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{{"sessionId":"s1","toolCall":{{"toolCallId":"t","title":"Run"}},"options":[{{"optionId":"yes","name":"Allow","kind":"allow_once"}},{{"optionId":"no","name":"Deny","kind":"reject_once"}}]}}}}'
      IFS= read -r answer
      printf '%s\n' "$answer" >> "$trace"
      reply '"result":{{"stopReason":"end_turn"}}' ;;
"#
    );
    let agent = agent("qwen", &cases, |_| {});
    assert_eq!(
        agent.turn_with("one", &json!({"approvalPolicy":"never"})),
        "completed"
    );
    assert!(
        agent
            .received()
            .iter()
            .any(|line| line["id"] == 99 && line["result"]["outcome"]["optionId"] == "yes")
    );
    assert!(
        !agent
            .sink
            .snapshot()
            .iter()
            .any(|event| event["type"] == "request.opened")
    );
}

const PI: &str = r#"
    *'"type":"get_commands"'*)
      printf '{"type":"response","id":%s,"success":true,"data":{"commands":[]}}\n' "$id" ;;
    *'"type":"get_session_stats"'*)
      printf '{"type":"response","id":%s,"success":true,"data":{"sessionId":"pi-session"}}\n' "$id" ;;
    *'"type":"set_model"'*|*'"type":"set_thinking_level"'*)
      printf '{"type":"response","id":%s,"success":true}\n' "$id" ;;
    *'"type":"prompt"'*)
      printf '{"type":"response","id":%s,"success":true}\n' "$id"
      printf '%s\n' '{"type":"agent_end","messages":[]}' '{"type":"agent_settled"}' ;;
"#;

#[test]
fn pi_records_its_session_and_resumes_it_with_the_selection() {
    let agent = agent("pi", PI, |config| {
        config.args_override = None;
        config.resume_session_id = Some("earlier".to_owned());
        config.reasoning_effort = Some("low".to_owned());
    });
    assert_eq!(
        lock_unpoisoned(&agent.sink.session_refs).as_slice(),
        ["pi-session"]
    );
    assert_eq!(agent.turn("one"), "completed");
    let argv = fs::read_to_string(agent.trace.with_extension("argv")).expect("argv");
    assert!(argv.contains("--session earlier --thinking low"), "{argv}");
}

#[test]
fn pi_applies_a_changed_model_and_effort_before_the_prompt() {
    let agent = agent("pi", PI, |_| {});
    for (turn_id, config) in [
        ("one", json!({"model":"acme/large","effort":"high"})),
        ("two", json!({"model":"acme/large","effort":"high"})),
        ("three", json!({"model":"acme/small","effort":"unknown"})),
    ] {
        assert_eq!(agent.turn_with(turn_id, &config), "completed");
    }
    let sent: Vec<String> = agent
        .received()
        .iter()
        .filter_map(|command| match command["type"].as_str()? {
            "set_model" => Some(format!(
                "model {}/{}",
                command["provider"].as_str()?,
                command["modelId"].as_str()?
            )),
            "set_thinking_level" => Some(format!("effort {}", command["level"].as_str()?)),
            "prompt" => Some("prompt".to_owned()),
            _ => None,
        })
        .collect();
    assert_eq!(
        sent,
        [
            "model acme/large",
            "effort high",
            "prompt",
            "prompt",
            "model acme/small",
            "prompt"
        ]
    );
}

#[test]
fn an_acp_agent_receives_attached_images_as_blocks() {
    let cases = r#"
    *'"method":"initialize"'*) reply '"result":{"protocolVersion":1,"agentCapabilities":{"promptCapabilities":{"image":true}}}' ;;
    *'"method":"session/new"'*) reply '"result":{"sessionId":"s1"}' ;;
    *'"method":"session/prompt"'*) reply '"result":{"stopReason":"end_turn"}' ;;
"#;
    let agent = agent("qwen", cases, |_| {});
    let image = agent._dir.path().join("shot.png");
    fs::write(&image, [1, 2, 3]).expect("image");
    let segments = json!([{"kind":"attachment", "path":image}]);
    agent
        .session
        .start_segmented_turn("one", "hello", None, Some(&segments))
        .expect("enqueue");
    assert!(agent.sink.wait_until(WAIT, |events| {
        events.iter().any(|event| event["type"] == "turn.completed")
    }));

    let prompt = agent
        .received()
        .into_iter()
        .find(|line| line["method"] == "session/prompt")
        .expect("prompt");
    assert_eq!(
        prompt["params"]["prompt"],
        json!([
            {"type":"image", "data":"AQID", "mimeType":"image/png"},
            {"type":"text", "text":"hello"}
        ])
    );
}

#[test]
fn an_mcp_server_the_agent_cannot_take_is_reported() {
    let cases = format!(
        r#"{ACP_HANDSHAKE}
    *'"method":"session/prompt"'*) reply '"result":{{"stopReason":"end_turn"}}' ;;
"#
    );
    let agent = agent("qwen", &cases, |config| {
        config.mcp_servers = vec![McpServer::Http {
            name: "poracode".to_owned(),
            url: "http://127.0.0.1:1".to_owned(),
            headers: Vec::new(),
        }];
    });
    assert!(agent.sink.snapshot().iter().any(|event| {
        event["type"] == "warning"
            && event["message"]
                .as_str()
                .is_some_and(|text| text.ends_with("without them: poracode."))
    }));
}

#[test]
fn an_acp_plan_shows_its_steps() {
    let cases = format!(
        r#"{ACP_HANDSHAKE}
    *'"method":"session/prompt"'*)
      for status in in_progress completed; do
        printf '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"s1","update":{{"sessionUpdate":"plan","entries":[{{"content":"ship","priority":"high","status":"%s"}}]}}}}}}\n' "$status"
      done
      reply '"result":{{"stopReason":"end_turn"}}' ;;
"#
    );
    let agent = agent("qwen", &cases, |_| {});
    assert_eq!(agent.turn("one"), "completed");
    let plan: Vec<_> = agent
        .sink
        .snapshot()
        .into_iter()
        .filter(|event| {
            event["itemId"]
                .as_str()
                .is_some_and(|id| id.starts_with("plan-"))
        })
        .map(|event| {
            (
                event["type"].as_str().unwrap_or_default().to_owned(),
                event["payload"]["steps"][0]["status"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            )
        })
        .collect();
    let expected = [
        ("item.started", "in_progress"),
        ("item.updated", "completed"),
        ("item.completed", ""),
    ];
    assert_eq!(
        plan,
        expected.map(|(kind, status)| (kind.to_owned(), status.to_owned()))
    );
}

const ACP_WITH_STEERING: &str = r#"
    *'"method":"initialize"'*) reply '"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"factory":{"promptWhileRunning":true}}}}' ;;
    *'"method":"session/new"'*) reply '"result":{"sessionId":"s1"}' ;;
"#;

const DEVIN_WITH_STEERING: &str = r#"
    *'"method":"initialize"'*) reply '"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"cognition.ai/midTurnPrompts":true}}}' ;;
    *'"method":"session/new"'*) reply '"result":{"sessionId":"s1"}' ;;
"#;

/// Starts a turn and steers it as soon as the agent has its prompt.
fn steer(agent: &Agent, segments: Option<&Value>) {
    agent
        .session
        .start_turn("one", "hello", None)
        .expect("enqueue");
    let deadline = Instant::now() + WAIT;
    while agent
        .session
        .steer_segmented_turn("one", "also this", None, segments)
        .is_err()
    {
        assert!(Instant::now() < deadline, "the turn never accepted a steer");
        thread::sleep(Duration::from_millis(10));
    }
}

/// Waits for the steered turn to end and returns the prompts the agent got.
fn prompts_after_turn(agent: &Agent) -> Vec<Value> {
    let ended = |event: &Value| event["type"] == "turn.completed" && event["turnId"] == "one";
    assert!(
        agent
            .sink
            .wait_until(WAIT, |events| events.iter().any(ended)),
        "the turn never ended: {:?}",
        agent.sink.snapshot()
    );
    let mut received = agent.received();
    received.retain(|message| message["method"] == "session/prompt");
    received
}

/// An agent whose first prompt stays open until `answers` runs for the steer.
fn steered_agent(answers: &str) -> Agent {
    steered("factory", ACP_WITH_STEERING, answers)
}

fn steered(provider: &str, handshake: &str, answers: &str) -> Agent {
    let cases = format!(
        r#"{handshake}
    *poracode-steer-*)
      steer="$id"
{answers} ;;
    *'"method":"session/prompt"'*)
      prompts=$((prompts+1))
      if [ "$prompts" = 1 ]; then first="$id"
      else reply '"result":{{"stopReason":"end_turn"}}'; fi ;;
"#
    );
    agent(provider, &cases, |_| {})
}

#[test]
fn a_devin_steer_joins_the_running_turn() {
    let agent = steered(
        "devin",
        DEVIN_WITH_STEERING,
        r#"      id="$first"; reply '"result":{"stopReason":"end_turn"}'
      id="$steer"; reply '"result":{"stopReason":"end_turn"}'"#,
    );
    steer(&agent, None);
    let prompts = prompts_after_turn(&agent);
    assert_eq!(prompts.len(), 2, "{prompts:?}");
    assert_eq!(prompts[1]["params"]["_meta"], json!({}));
    assert!(
        !agent
            .received()
            .iter()
            .any(|line| line["method"] == "session/cancel")
    );
    assert!(agent.session.steer_turn("one", "late", None).is_err());
}

#[test]
fn a_refused_devin_steer_is_sent_again_in_the_same_turn() {
    let agent = steered(
        "devin",
        DEVIN_WITH_STEERING,
        r#"      id="$steer"; reply '"error":{"code":-32000,"message":"turn closed"}'
      id="$first"; reply '"result":{"stopReason":"end_turn"}'"#,
    );
    steer(&agent, None);
    let prompts = prompts_after_turn(&agent);
    assert_eq!(prompts.len(), 3, "{prompts:?}");
    assert!(prompts[2]["params"]["_meta"].is_null());
    assert!(
        !agent
            .sink
            .snapshot()
            .iter()
            .any(|event| event["type"] == "error")
    );
}

#[test]
fn devin_without_mid_turn_prompts_offers_no_steer() {
    let agent = agent("devin", ACP_HANDSHAKE, |_| {});
    assert!(!agent.session.supports_native_steer());
}

#[test]
fn kimi_steering_resubmits_only_unconsumed_input_before_or_after_prompt_completion() {
    for late in [false, true] {
        for retry in [false, true] {
            let ack = if retry {
                r#""result":{"outcome":"promptRequired","reason":"noRunningTurn"}"#
            } else {
                r#""result":{"outcome":"injected"}"#
            };
            let original = r#"id="$first"; reply '"result":{"stopReason":"end_turn"}'"#;
            let response = format!(r#"id="$steer"; reply '{ack}'"#);
            let answers = if late {
                format!("{original}; {response}")
            } else {
                format!("{response}; {original}")
            };
            let cases = r#"
    *'"method":"initialize"'*) reply '"result":{"protocolVersion":1,"_meta":{"steering":{"supported":true}}}' ;;
    *'"method":"session/new"'*) reply '"result":{"sessionId":"s1"}' ;;
    *'"method":"_session/steering"'*) steer="$id"; ANSWERS ;;
    *'"method":"session/prompt"'*)
      prompts=$((prompts+1))
      if [ "$prompts" = 1 ]; then first="$id"
      else reply '"result":{"stopReason":"end_turn"}'; fi ;;
"#.replace("ANSWERS", &answers);
            let agent = agent("kimi", &cases, |_| {});
            steer(&agent, None);
            let prompts = prompts_after_turn(&agent);
            assert_eq!(prompts.len(), if retry { 2 } else { 1 });
            let requests: Vec<_> = agent
                .received()
                .into_iter()
                .filter(|message| message["method"] == "_session/steering")
                .collect();
            assert_eq!(requests.len(), 1);
            let params = &requests[0]["params"];
            assert_eq!(
                params,
                &json!({"sessionId":"s1","prompt":[{"type":"text","text":"also this"}]})
            );
            if retry {
                assert_eq!(prompts[1]["params"], *params);
            }
        }
    }
}

#[test]
fn devin_steers_share_the_native_message_usage_key() {
    let agent = agent(
        "devin",
        r#"
    *'"method":"initialize"'*) reply '"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"cognition.ai/midTurnPrompts":true}}}' ;;
    *'"method":"session/new"'*) reply '"result":{"sessionId":"s1"}' ;;
    *poracode-steer-*)
      response='"result":{"stopReason":"end_turn","usage":{"totalTokens":12},"_meta":{"cognition.ai/userMessageId":"u1"}}'
      reply "$response"
      id="$first"; reply "$response" ;;
    *'"method":"session/prompt"'*) first="$id" ;;
"#,
        |_| {},
    );
    steer(&agent, None);
    let prompts = prompts_after_turn(&agent);
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts[1]["params"]["_meta"], json!({}));
    let samples: Vec<_> = agent
        .sink
        .snapshot()
        .into_iter()
        .filter(|event| event["type"] == "usage.spent")
        .map(|event| event["usage"]["sampleId"].clone())
        .collect();
    assert_eq!(samples, vec![json!("acp-prompt-v1:s1:0:native:u1"); 2]);
    assert!(agent.session.steer_turn("one", "late", None).is_err());
}

#[test]
fn a_steer_answered_with_the_turn_is_sent_once() {
    let agent = steered_agent(
        r#"      id="$first"; reply '"result":{"stopReason":"end_turn"}'
      id="$steer"; reply '"result":{"stopReason":"end_turn"}'"#,
    );
    steer(&agent, None);
    let prompts = prompts_after_turn(&agent);
    assert_eq!(prompts.len(), 2, "{prompts:?}");
    assert_eq!(
        prompts[1]["params"]["_meta"],
        json!({"factory":{"delivery":"steer"}})
    );
    assert!(agent.session.steer_turn("one", "late", None).is_err());
}

#[test]
fn a_refused_steer_is_sent_again_in_the_same_turn() {
    let agent = steered_agent(
        r#"      id="$steer"; reply '"error":{"code":-32000,"message":"turn closed"}'
      id="$first"; reply '"result":{"stopReason":"end_turn"}'"#,
    );
    steer(&agent, None);
    let prompts = prompts_after_turn(&agent);
    assert_eq!(prompts.len(), 3, "{prompts:?}");
    assert!(prompts[2]["params"]["_meta"].is_null());
}

#[test]
fn queuing_a_successor_does_not_replay_a_stopped_steer() {
    let agent = steered(
        "devin",
        DEVIN_WITH_STEERING,
        r#"      while [ ! -e "$trace.go" ]; do sleep 0.05; done
      id="$steer"; reply '"error":{"code":-32000,"message":"turn closed"}'
      id="$first"; reply '"result":{"stopReason":"cancelled"}'"#,
    );
    steer(&agent, None);
    agent.session.interrupt(Some("one")).expect("stop");
    agent
        .session
        .start_turn("two", "next", None)
        .expect("enqueue");
    let mut go = agent.trace.clone().into_os_string();
    go.push(".go");
    fs::write(go, "").expect("release first turn");
    assert!(
        agent
            .sink
            .wait_until(WAIT, |events| events.iter().any(|event| {
                event["type"] == "turn.completed"
                    && event["turnId"] == "two"
                    && event["state"] == "completed"
            }))
    );
    let prompts = prompts_after_turn(&agent);
    assert_eq!(prompts.len(), 3, "{prompts:?}");
    assert_eq!(prompts[2]["params"]["prompt"][0]["text"], "next");
}

#[test]
fn a_steer_with_a_file_becomes_the_next_prompt() {
    let cases = format!(
        r#"{ACP_WITH_STEERING}
    *'"method":"session/prompt"'*)
      while [ ! -e "$trace.go" ]; do sleep 0.05; done
      reply '"result":{{"stopReason":"end_turn"}}' ;;
"#
    );
    let agent = agent("factory", &cases, |_| {});
    let segments = json!([{"kind":"file","path":"notes.txt"}]);
    steer(&agent, Some(&segments));
    let mut go = agent.trace.clone().into_os_string();
    go.push(".go");
    fs::write(go, "").expect("release the first prompt");
    let prompts = prompts_after_turn(&agent);
    assert_eq!(prompts.len(), 2, "{prompts:?}");
    let content = prompts[1]["params"]["prompt"].as_array().map(Vec::len);
    assert_eq!(content, Some(2));
    assert!(prompts[1]["params"]["_meta"].is_null());
}
