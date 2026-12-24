//! A wait for a command to exit is answered later, without holding up the
//! connection.

use std::sync::mpsc;

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

struct Fixture {
    terminals: Arc<AcpTerminalRegistry>,
    replies: mpsc::Receiver<Value>,
    _state: tempfile::TempDir,
}

fn fixture() -> Fixture {
    let state = tempfile::tempdir().expect("fixture");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(state.path())).expect("fixture");
    let cwd = state.path().to_string_lossy().into_owned();
    let terminals = AcpTerminalRegistry::new(Arc::new(execd), cwd, None);
    let (tx, replies) = mpsc::channel();
    terminals.set_replies(move |line| {
        let _ = tx.send(serde_json::from_str(line).expect("reply"));
    });
    Fixture {
        terminals,
        replies,
        _state: state,
    }
}

fn long_command() -> Value {
    if cfg!(windows) {
        json!({"command":"ping", "args":["-n", "60", "127.0.0.1"]})
    } else {
        json!({"command":"sleep", "args":["60"]})
    }
}

fn reply(fixture: &Fixture) -> Value {
    fixture
        .replies
        .recv_timeout(Duration::from_secs(20))
        .expect("a reply to the wait")
}

#[test]
fn a_wait_is_answered_when_the_command_exits() {
    let fixture = fixture();
    let terminal = fixture
        .terminals
        .create(&json!({"command":"git --version"}))
        .expect("terminal");
    assert!(fixture.terminals.defer_wait(&json!(7), &terminal));
    assert_eq!(
        reply(&fixture),
        json!({"jsonrpc":"2.0", "id":7, "result":{"exitCode":0, "signal":null}})
    );
}

#[test]
fn a_running_command_can_be_killed_or_released_while_it_is_waited_for() {
    let fixture = fixture();
    for (id, release) in [(1, false), (2, true)] {
        let terminal = fixture.terminals.create(&long_command()).expect("terminal");
        assert!(fixture.terminals.defer_wait(&json!(id), &terminal));
        assert!(
            fixture
                .replies
                .recv_timeout(Duration::from_millis(300))
                .is_err(),
            "nothing to answer while the command runs"
        );
        if release {
            fixture.terminals.release(&terminal).expect("release");
        } else {
            fixture.terminals.kill(&terminal).expect("kill");
        }
        let answer = reply(&fixture);
        assert_eq!(answer["id"], id);
        if release {
            assert_eq!(
                answer["result"],
                json!({"exitCode":null, "signal":"SIGTERM"})
            );
        }
    }
    // An unknown terminal is left to the ordinary error reply.
    assert!(
        !fixture
            .terminals
            .defer_wait(&json!(3), &json!({"terminalId":"gone"}))
    );
}
