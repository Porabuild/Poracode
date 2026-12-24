//! A fake agent launched through the WSL wrapper in a real distribution.
//! Run with `PORACODE_TEST_WSL_DISTRO=<name> cargo test ... -- --ignored`; the
//! terminal test also needs `PORACODE_EXECD_PATH`, which gives it the ConPTY
//! the app uses.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;

use super::super::*;
use crate::native_supervisor::execd_client::{ExecdClientConfig, ExecutionCallbacks};
use crate::native_supervisor::wsl_launch::WslTarget;

const DEADLINE: Duration = Duration::from_secs(60);

/// Reports what it was given, echoes input, then ignores both the hangup and
/// the termination that stopping `wsl.exe` leads to.
const AGENT: &str = r#"#!/bin/sh
printf 'pid=%s\n' "$$"
printf 'cwd=%s\n' "$PWD"
printf 'value=[%s]\n' "$PORACODE_FAKE_VALUE"
printf 'empty=[%s]\n' "${PORACODE_FAKE_EMPTY-unset}"
for arg in "$@"; do printf 'arg=[%s]\n' "$arg"; done
if [ -t 0 ] && [ -t 1 ]; then echo terminal=yes; else echo terminal=no; fi
echo ready
trap '' HUP TERM
trap 'echo interrupted' INT
while :; do
  if read -r line; then
    [ "$line" = quit ] && exit 7
    printf 'echo=%s\n' "$line"
  else
    sleep 1
  fi
done
"#;

const VALUE: &str = "sp ace 'q' \"d\" $HOME `id` \\ ü;&|!";
const ARGS: [&str; 6] = [
    "a b",
    "it's \"quoted\"",
    "$HOME `id` $(id)",
    r"back\slash\",
    "ünï ;&|<>*!",
    "",
];
const PROJECT: &str = "a b ü $x 'q'";

struct Fixture {
    distro: String,
    root: String,
}

impl Fixture {
    fn new() -> Self {
        let distro = std::env::var("PORACODE_TEST_WSL_DISTRO").expect("distribution");
        let mut fixture = Self {
            distro,
            root: String::new(),
        };
        fixture.root = fixture.sh(
            r#"root=$(mktemp -d) && mkdir "$root/$1" && cat > "$root/agent" && chmod +x "$root/agent" && printf %s "$root""#,
            PROJECT,
            AGENT,
        );
        assert!(fixture.root.starts_with('/'), "{}", fixture.root);
        fixture
    }

    fn sh(&self, script: &str, arg: &str, input: &str) -> String {
        let mut child = Command::new("wsl.exe")
            .args([
                "-d",
                &self.distro,
                "--exec",
                "/bin/sh",
                "-c",
                script,
                "sh",
                arg,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("wsl.exe");
        child
            .stdin
            .take()
            .expect("stdin")
            .write_all(input.as_bytes())
            .expect("script input");
        let output = child.wait_with_output().expect("wsl.exe exit");
        String::from_utf8(output.stdout).expect("output")
    }

    fn project(&self) -> String {
        format!("{}/{PROJECT}", self.root)
    }

    fn target(&self) -> WslTarget {
        let unc = crate::native_supervisor::wsl::to_wsl_unc_path(&self.distro, &self.project())
            .expect("project path");
        WslTarget::select(&Value::Null, &Value::Null, &unc)
            .expect("target")
            .expect("in WSL")
    }

    fn agent(&self) -> String {
        format!("{}/agent", self.root)
    }

    fn env(&self) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("PORACODE_FAKE_VALUE".to_owned(), VALUE.to_owned()),
            ("PORACODE_FAKE_EMPTY".to_owned(), String::new()),
        ])
    }

    fn expected(&self, terminal: &str) -> Vec<String> {
        let mut lines = vec![
            format!("cwd={}", self.project()),
            format!("value=[{VALUE}]"),
            "empty=[]".to_owned(),
        ];
        lines.extend(ARGS.iter().map(|arg| format!("arg=[{arg}]")));
        lines.push(format!("terminal={terminal}"));
        lines
    }

    /// Wait for the Linux process to disappear.
    fn wait_gone(&self, pid: &str) {
        let script = r#"n=0; while kill -0 "$1" 2>/dev/null; do n=$((n+1)); [ "$n" -gt 150 ] && exit 0; sleep 0.2; done; echo gone"#;
        assert_eq!(
            self.sh(script, pid, "").trim(),
            "gone",
            "pid {pid} survived"
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.root.starts_with("/tmp/") {
            self.sh(r#"rm -rf -- "$1""#, &self.root, "");
        }
    }
}

fn direct_execd(dir: &tempfile::TempDir) -> ExecdClient {
    ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd")
}

#[test]
#[ignore = "requires a WSL distro named by PORACODE_TEST_WSL_DISTRO"]
fn a_pipe_agent_runs_in_the_distribution_and_stops_with_wsl() {
    let fixture = Fixture::new();
    let state = tempfile::tempdir().unwrap();
    let execd = direct_execd(&state);
    let target = fixture.target();
    let mut config = ProviderSessionConfig::new("fake", "pipe", target.cwd.clone());
    config.env = fixture.env();
    config.wsl = Some(target);
    let start = |config: &ProviderSessionConfig| {
        let args = ARGS.map(str::to_owned).to_vec();
        let pipe = spawn_pipe_for_config(
            &execd,
            "test",
            &fixture.agent(),
            args,
            config,
            BTreeMap::new(),
        )
        .expect("launch");
        let (mut reader, writer) = pipe.split();
        reader.deadline = Some(Instant::now() + DEADLINE);
        let mut lines = BufReader::new(reader).lines();
        let mut next = move || lines.next().expect("agent output").expect("line");
        let pid = next().strip_prefix("pid=").expect("pid first").to_owned();
        let mut seen = Vec::new();
        loop {
            match next() {
                line if line == "ready" => break,
                line => seen.push(line),
            }
        }
        assert_eq!(seen, fixture.expected("no"));
        (writer, next, pid)
    };

    // The exit status of the agent is that of the process the host watches.
    let (writer, mut next, _) = start(&config);
    writer.write_line("héllo").unwrap();
    assert_eq!(next(), "echo=héllo");
    writer.write_line("quit").unwrap();
    let deadline = Instant::now() + DEADLINE;
    while writer.exit_code().is_none() {
        assert!(Instant::now() < deadline, "wsl.exe outlived the agent");
        thread::yield_now();
    }
    assert_eq!(writer.exit_code(), Some(7));

    let (writer, _next, pid) = start(&config);
    writer.close().unwrap();
    fixture.wait_gone(&pid);

    // A bare name is looked up in the distribution.
    let target = fixture.target();
    target
        .process("sh", &[], &BTreeMap::new())
        .expect("sh is on every PATH");
    let missing = target
        .process("no-such-agent", &[], &BTreeMap::new())
        .err()
        .expect("nothing to launch");
    assert!(missing.contains("is not installed in WSL"), "{missing}");
}

/// What an ACP agent in the distribution asks the host to do names Linux paths.
#[test]
#[ignore = "requires a WSL distro named by PORACODE_TEST_WSL_DISTRO"]
fn an_acp_agent_in_the_distribution_uses_host_terminals_and_files() {
    struct Sink;
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, _: Value) {}
    }

    let fixture = Fixture::new();
    let state = tempfile::tempdir().unwrap();
    let target = fixture.target();
    let project = fixture.project();
    let mut handler = HostAcpHandler {
        services: AcpClientCapabilities::all(),
        broker: PendingRequestBroker::new("thread", Arc::new(Sink)),
        terminals: AcpTerminalRegistry::new(
            Arc::new(direct_execd(&state)),
            target.cwd.clone(),
            Some(target),
        ),
        auto_approve: false,
        agent_dirs: Vec::new(),
        call_args: Default::default(),
        normalize_request: None,
        normalize_call: None,
        elicitation: None,
        reply_watch: None,
        extension: None,
    };

    let file = format!("{project}/notes/ü.txt");
    handler
        .fs_write_text_file(json!({"path":file, "content":"from the host"}))
        .unwrap();
    let read = handler.fs_read_text_file(json!({"path":file})).unwrap();
    assert_eq!(read["content"], "from the host");

    let terminal = handler
        .terminal_create(json!({
            "command":"sh",
            "args":["-c", r#"pwd; cat "$1"; echo; printf 'value=[%s]' "$V""#, "sh", file],
            "env":[{"name":"V", "value":VALUE}],
        }))
        .unwrap();
    handler.terminal_wait_for_exit(terminal.clone()).unwrap();
    assert_eq!(
        handler.terminal_output(terminal).unwrap()["output"],
        format!("{project}\nfrom the host\nvalue=[{VALUE}]")
    );
}

#[test]
#[ignore = "requires PORACODE_TEST_WSL_DISTRO and PORACODE_EXECD_PATH"]
fn a_terminal_agent_runs_in_the_distribution_and_stops_with_wsl() {
    let fixture = Fixture::new();
    let state = tempfile::tempdir().unwrap();
    let launch = fixture
        .target()
        .process(&fixture.agent(), &ARGS.map(str::to_owned), &fixture.env())
        .expect("launch");
    let mut params = ExecdStartParams::new("pty", launch.program, launch.cwd);
    params.args = launch.args;
    params.env = launch.env;
    params.cols = 500;
    params.rows = 50;
    let (sender, receiver) = mpsc::channel();
    let mut config = ExecdClientConfig::new(state.path());
    config.execd_binary = ExecdClient::resolve_execd_binary(None);
    let execd = ExecdClient::new(config).expect("execd");
    let handle = execd
        .open_execution(
            params,
            ExecutionCallbacks::new(
                move |chunk| {
                    let _ = sender.send(chunk.data.to_vec());
                },
                |_| {},
            ),
        )
        .expect("pty");
    // The direct fallback has no terminal on Windows, only pipes.
    assert!(handle.is_execd_backed(), "PORACODE_EXECD_PATH");
    let mut output = Vec::new();
    let mut read_until = |needle: &str| {
        let deadline = Instant::now() + DEADLINE;
        loop {
            let text = plain_text(&output);
            if text.contains(needle) {
                return text;
            }
            let chunk = receiver
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|_| panic!("no {needle:?} in {text:?}"));
            // ConPTY asks where the cursor is before it shows anything.
            if chunk.windows(4).any(|bytes| bytes == b"\x1b[6n") {
                handle.write_input(b"\x1b[1;1R").expect("cursor report");
            }
            output.extend(chunk);
        }
    };
    let text = read_until("ready");
    for line in fixture.expected("yes") {
        assert!(text.contains(&line), "{line:?} missing from {text:?}");
    }
    let pid: String = text
        .split_once("pid=")
        .expect("pid")
        .1
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    handle.write_input("héllo\r".as_bytes()).unwrap();
    read_until("echo=héllo");
    handle.write_input(b"\x03").unwrap();
    read_until("interrupted");
    handle.close().unwrap();
    fixture.wait_gone(&pid);
}

/// Terminal output without its escape sequences.
fn plain_text(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut plain = String::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\x1b' {
            plain.push(ch);
            continue;
        }
        match chars.next() {
            Some('[') => while chars.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
            Some(']') => while chars.next().is_some_and(|c| c != '\x07') {},
            _ => {}
        }
    }
    plain
}
