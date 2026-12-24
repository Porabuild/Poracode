//! An empty reply is explained from the agent's stderr, which never leaves the
//! host.

use super::super::*;
use super::acp_bypass_launch::Sink;
use crate::native_supervisor::ExecdClientConfig;

/// Answers every prompt with nothing. The first one also says why on stderr.
const AGENT: &str = r#"
const lines = require('readline').createInterface({ input: process.stdin });
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
// Said before any turn, so it explains none.
process.stderr.write('API_KEY_INVALID private-marker\n');
let turns = 0;
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's1' } });
  } else if (method === 'session/prompt') {
    const answer = () => send({ id, result: { stopReason: 'end_turn' } });
    turns += 1;
    if (turns === 1) {
      const why = 'RESOURCE_EXHAUSTED (429) private-marker at /home/private-marker\n';
      process.stderr.write(why, () => setTimeout(answer, 500));
    } else {
      answer();
    }
  }
});
"#;

/// The executor cargo built for this test's profile.
fn built_executor() -> Option<std::path::PathBuf> {
    let name = format!("poracode-execd{}", std::env::consts::EXE_SUFFIX);
    std::env::current_exe()
        .ok()?
        .ancestors()
        .skip(1)
        .take(6)
        .map(|directory| directory.join(&name))
        .find(|candidate| candidate.is_file())
}

fn explains_empty_replies(execd: ExecdClient, dir: &std::path::Path) {
    let script = dir.join("agent.js");
    std::fs::write(&script, AGENT).expect("agent script");
    let mut config = ProviderSessionConfig::new("gemini", "thread", &*dir.to_string_lossy())
        .with_command_override("node")
        .with_args_override(vec![script.to_string_lossy().into_owned()]);
    for key in ["HOME", "USERPROFILE"] {
        config
            .env
            .insert(key.to_owned(), dir.to_string_lossy().into_owned());
    }
    let manifests = default_class1_acp_manifests();
    let sink = Arc::new(Sink::default());
    let session = open_acp_session(
        &Arc::new(execd),
        RuntimeLane::Acp,
        manifests.iter().find(|manifest| manifest.id == "gemini"),
        &config,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    )
    .expect("session");
    // Let the startup line reach whoever keeps it.
    std::thread::sleep(Duration::from_millis(500));
    for (turn, message) in [
        (
            1,
            "Gemini quota or rate limit was exceeded. Wait and try again, or switch models.",
        ),
        (
            2,
            "Gemini ended the turn without returning a response. Check authentication or quota and try again.",
        ),
    ] {
        session
            .start_turn(&format!("turn-{turn}"), "go", None)
            .expect("enqueue");
        assert_eq!(
            sink.wait("turn end", "turn.completed", turn)["state"],
            "failed"
        );
        let errors: Vec<Value> = sink
            .events()
            .into_iter()
            .filter(|event| event["type"] == "error")
            .collect();
        assert_eq!(errors.len(), turn, "{errors:?}");
        assert_eq!(errors[turn - 1]["message"], message);
    }
    let shown = json!(sink.events()).to_string();
    for private in ["private-marker", "RESOURCE_EXHAUSTED", "API_KEY_INVALID"] {
        assert!(!shown.contains(private), "{shown}");
    }
}

#[test]
fn a_direct_child_explains_an_empty_reply_without_showing_stderr() {
    let dir = tempfile::tempdir().expect("fixture");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
        .expect("direct execd");
    explains_empty_replies(execd, dir.path());
}

#[test]
fn an_executor_child_explains_an_empty_reply_without_showing_stderr() {
    let Some(binary) = built_executor() else {
        assert!(
            std::env::var_os("CI").is_none(),
            "CI must build poracode-execd before this test"
        );
        eprintln!("NOT RUN: build poracode-execd");
        return;
    };
    let dir = tempfile::tempdir().expect("fixture");
    let mut config = ExecdClientConfig::new(dir.path().join("execd"));
    config.execd_binary = Some(binary);
    let execd = ExecdClient::new(config).expect("executor");
    assert!(execd.is_execd_connected());
    explains_empty_replies(execd, dir.path());
}
