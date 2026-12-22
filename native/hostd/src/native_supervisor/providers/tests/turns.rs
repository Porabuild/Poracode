//! Turns against a scripted agent process.

use super::*;

const WAIT: Duration = Duration::from_secs(20);

struct Agent {
    session: Arc<dyn ProviderSessionHandle>,
    sink: Arc<CollectingSink>,
    /// Dropping the executor stops its agent processes.
    _executor: ProviderExecutor,
    _dir: TempDir,
}

/// Opens `provider` against a shell agent. `case` arms answer one request
/// line each, with the request id in `$id`.
fn agent(provider: &str, cases: &str, configure: impl FnOnce(&mut ProviderSessionConfig)) -> Agent {
    let dir = TempDir::new().expect("tempdir");
    let body = format!(
        r#"#!/bin/sh
prompts=0
reply() {{ printf '{{"jsonrpc":"2.0","id":%s,%s}}\n' "$id" "$1"; }}
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\("\{{0,1\}}[^",}}]*"\{{0,1\}}\).*/\1/p')
  case "$line" in
{cases}
  esac
done
"#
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
        _executor: executor,
        _dir: dir,
    }
}

impl Agent {
    /// Runs one turn and returns how it ended.
    fn turn(&self, turn_id: &str) -> String {
        self.session.send_prompt(turn_id, "hello").expect("enqueue");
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
    *'"type":"prompt"'*)
      prompts=$((prompts+1))
      printf '{"type":"response","id":%s,"success":true}\n' "$id"
      if [ "$prompts" = 1 ]; then
        printf '%s\n' '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error","errorMessage":"overloaded"}]}'
      else
        printf '%s\n' '{"type":"agent_end","messages":[]}'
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
