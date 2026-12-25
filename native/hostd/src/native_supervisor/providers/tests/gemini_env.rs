use std::fs;

use tempfile::TempDir;

use super::muse_msp::Events;
use super::*;
use crate::native_supervisor::execd_client::ExecdClientConfig;
use crate::native_supervisor::sidecar_host::SidecarHostConfig;

/// An ACP agent that records one variable of its environment.
const AGENT: &str = r#"
require('node:fs').writeFileSync(__filename + '.env', String(process.env.GEMINI_PTY_INFO));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: 1, agentCapabilities: {} }
    : { sessionId: 's1' };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
});
"#;

fn launched_with(provider: &str, env: Option<&str>) -> String {
    let dir = TempDir::new().expect("tempdir");
    let script = dir.path().join("agent.js");
    fs::write(&script, AGENT).expect("script");
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let executor = ProviderExecutor::new(
        execd,
        Arc::new(SidecarManager::new(SidecarHostConfig::new())),
        Arc::new(
            ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
                .expect("valid default manifests"),
        ),
    );
    let mut config =
        ProviderSessionConfig::new(provider, "thread", dir.path().to_string_lossy().as_ref())
            .with_command_override("node")
            .with_args_override(vec![script.to_string_lossy().into_owned()]);
    if let Some(value) = env {
        config
            .env
            .insert("GEMINI_PTY_INFO".to_owned(), value.to_owned());
    }
    let _session = executor
        .open_session(config, Arc::new(Events::default()))
        .expect("session");
    fs::read_to_string(dir.path().join("agent.js.env")).expect("recorded")
}

#[test]
fn gemini_chats_run_shell_tools_without_a_pty() {
    assert_eq!(launched_with("gemini", None), "child_process");
    assert_eq!(
        launched_with("gemini", Some("lydell-node-pty")),
        "lydell-node-pty"
    );
    assert_eq!(launched_with("qwen", None), "undefined");
}
