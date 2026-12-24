//! Status a terminal reports while its CLI runs, including what it stops saying.

use std::time::Duration;

use poracode_supervisor::ProviderClass;

use super::super::super::detection::status_cache::STATUS_CACHE_VERSION;
use super::super::super::providers::{TerminalStatus, terminal_provider};
use super::terminal_launch::{FakeCli, start_payload};
use super::*;

/// A live terminal of `provider`, and the callbacks its executor would call.
struct Terminal {
    h: Harness,
    callbacks: super::super::super::execd_client::ExecutionCallbacks,
    _cli: FakeCli,
}

impl Terminal {
    fn start(provider: &'static str) -> Self {
        Self::start_with(provider, "")
    }

    fn start_with(provider: &'static str, prompt: &str) -> Self {
        let cli = FakeCli::new("ping -n 20 127.0.0.1 >nul", "sleep 20");
        let manifest = AcpProviderManifest {
            binary: cli.path.to_string_lossy().into_owned(),
            ..fake_manifest(provider)
        };
        let mut payload = start_payload("t", provider, json!({}));
        payload["prompt"] = json!(prompt);
        Self::launch(provider, cli, vec![manifest], &payload)
    }

    /// A provider whose id no test manifest may take.
    fn start_builtin(provider: &'static str) -> Self {
        let cli = FakeCli::new("ping -n 20 127.0.0.1 >nul", "sleep 20");
        let mut payload = start_payload("t", provider, json!({}));
        payload["commandOverride"] = json!(cli.path);
        Self::launch(provider, cli, Vec::new(), &payload)
    }

    fn launch(
        provider: &'static str,
        cli: FakeCli,
        manifests: Vec<AcpProviderManifest>,
        payload: &Value,
    ) -> Self {
        let h = Harness::new(manifests);
        h.service
            .dispatch("startThread", payload)
            .expect("start terminal thread");
        let (generation, instance) = {
            let state = lock_unpoisoned(&h.service.inner.state);
            let session = &state.sessions["t"];
            let term = session.terminal.as_ref().expect("terminal");
            (session.generation, term.instance_id.clone())
        };
        let callbacks = h.service.build_terminal_callbacks(
            "t".to_owned(),
            generation,
            instance,
            Vec::new(),
            Some(&terminal_provider(provider).expect("provider").status),
        );
        Self {
            h,
            callbacks,
            _cli: cli,
        }
    }

    fn print(&self, text: &str) {
        (self.callbacks.on_output)(super::super::super::execd_client::ExecdOutputChunk {
            from_byte: 0,
            to_byte: text.len() as u64,
            data: text.as_bytes(),
            stream_commit: None,
        });
    }

    /// iTerm2 progress, the CLI saying it started working.
    fn progress_started(&self) {
        let frame = json!({"events":[{"kind":"notification", "code":9, "body":"4;3"}]});
        (self.callbacks.on_osc.as_ref().expect("osc"))(&frame);
        self.print("thinking");
    }

    /// A line the provider's screen patterns matched, as the executor reports it.
    fn matched(&self, status: &str, line: &str) {
        let attention = if status == "idle" { "none" } else { status };
        let frame = json!({"status":status, "attention":attention, "line":line});
        (self.callbacks.on_status.as_ref().expect("status"))(&frame);
        self.print(line);
    }

    fn status(&self) -> ThreadStatus {
        self.h.registry.get("t").expect("registered").status()
    }

    fn wait_for(&self, status: ThreadStatus, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            if self.status() == status {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }
}

fn silence_of(provider: &str) -> Option<Duration> {
    let status: &TerminalStatus = &terminal_provider(provider).expect("provider").status;
    status.working_silence
}

#[test]
fn a_model_switched_inside_the_cli_reaches_the_thread() {
    let terminal = Terminal::start_builtin("antigravity");
    let cache = terminal.h.service.inner.base_dir.join("cache");
    std::fs::create_dir_all(&cache).expect("cache dir");
    let status = json!({"kind":"antigravity", "capabilities": {
        "models": [{"id":"gemini-3.1-pro", "label":"Gemini 3.1 Pro"},
            {"id":"gpt-oss-120b", "label":"GPT-OSS 120B"}],
        "modelEfforts": {"gemini-3.1-pro": ["low", "high"]},
    }});
    let file = json!({"version": STATUS_CACHE_VERSION, "windows": [status], "wsl": []});
    std::fs::write(cache.join("agent-status-cache.json"), file.to_string()).expect("cache");
    let config = || {
        lock_unpoisoned(&terminal.h.service.inner.state).sessions["t"]
            .config
            .clone()
    };
    terminal.h.drain_events();

    terminal.print("\x1b[2m? for shortcuts\x1b[0m\r\nplan · Gemini 3.1 Pro · high\r\n");
    let planning = json!({"model":"gemini-3.1-pro", "effort":"high", "mode":"plan"});
    assert_eq!(config(), planning);
    assert!(
        terminal
            .h
            .drain_events()
            .iter()
            .any(|event| { event["type"] == "thread-state" && event["config"] == planning })
    );

    // A reply quoting a model, with no status row beside it, changes nothing.
    terminal.print("Try GPT-OSS 120B\r\nGPT-OSS 120B\r\n");
    assert_eq!(config(), planning);

    terminal.print("? for shortcuts\r\nGPT-OSS 120B\r\n");
    assert_eq!(config(), json!({"model":"gpt-oss-120b"}));
}

#[test]
fn a_title_that_spins_on_does_not_undo_the_program_status() {
    fn read(event: &Value) -> Option<(ThreadStatus, ThreadAttention)> {
        if event["state"] == "idle" {
            Some((ThreadStatus::Idle, ThreadAttention::None))
        } else {
            Some((ThreadStatus::Working, ThreadAttention::Working))
        }
    }
    let terminal = Terminal::start("qwen");
    terminal.matched("working", "busy");
    assert!(terminal.wait_for(ThreadStatus::Working, Duration::from_secs(5)));
    let generation = lock_unpoisoned(&terminal.h.service.inner.state).sessions["t"].generation;
    let report = |event: Value| {
        let frame = json!({"events":[event]});
        apply_terminal_osc(&terminal.h.service.inner, "t", generation, read, &frame);
        terminal.status()
    };
    let spinner = json!({"kind":"title", "code":0, "text":"\u{2807} Task"});
    assert_eq!(report(spinner.clone()), ThreadStatus::Working);
    let done = json!({"kind":"program-status", "code":7501, "state":"idle"});
    assert_eq!(report(done), ThreadStatus::Idle);
    assert_eq!(report(spinner), ThreadStatus::Idle);
}

#[test]
fn progress_that_stops_without_a_notice_ends_the_turn() {
    let terminal = Terminal::start("qwen");
    terminal.progress_started();
    assert!(terminal.wait_for(ThreadStatus::Working, Duration::from_secs(5)));
    let spun = Instant::now();
    assert!(terminal.wait_for(ThreadStatus::Idle, Duration::from_secs(8)));
    assert!(spun.elapsed() >= silence_of("qwen").expect("fallback"));
}

#[test]
fn a_busy_row_left_on_screen_keeps_the_terminal_working() {
    let terminal = Terminal::start("kimi");
    terminal.matched("working", "esc to interrupt");
    assert!(terminal.wait_for(ThreadStatus::Working, Duration::from_secs(5)));
    let silence = silence_of("kimi").expect("fallback");
    assert!(!terminal.wait_for(ThreadStatus::Idle, silence + Duration::from_secs(1)));
}

#[test]
fn clis_that_work_in_silence_declare_no_fallback() {
    for provider in ["claude", "fx", "opencode"] {
        assert_eq!(silence_of(provider), None, "{provider}");
    }
    assert_eq!(silence_of("codex"), Some(Duration::from_secs(2)));
}

#[test]
fn a_footer_redrawn_mid_turn_does_not_end_the_turn() {
    let terminal = Terminal::start("kimi");
    terminal.matched("working", "esc to interrupt");
    assert!(terminal.wait_for(ThreadStatus::Working, Duration::from_secs(5)));
    terminal.h.drain_events();
    terminal.matched("idle", "? for shortcuts");
    terminal.matched("working", "esc to interrupt");
    assert!(!terminal.wait_for(ThreadStatus::Idle, Duration::from_millis(900)));
    assert!(
        !terminal
            .h
            .drain_events()
            .iter()
            .any(|event| event["type"] == "thread-state" && event["status"] == "idle")
    );
    terminal.matched("idle", "? for shortcuts");
    assert!(terminal.wait_for(ThreadStatus::Idle, Duration::from_secs(5)));
}

#[test]
fn a_launch_without_a_prompt_does_not_start_out_working() {
    let terminal = Terminal::start("kimi");
    lock_unpoisoned(&terminal.h.service.inner.state)
        .sessions
        .get_mut("t")
        .expect("session")
        .status = ThreadStatus::Launching;
    terminal.matched("working", "esc to interrupt");
    assert!(!terminal.wait_for(ThreadStatus::Working, Duration::from_millis(900)));
}

#[test]
fn the_launch_prompt_waits_for_the_composer_to_read_keys() {
    let terminal = Terminal::start_with("kimi", "hello");
    let writes = lock_unpoisoned(&terminal.h.service.inner.state).sessions["t"]
        .terminal
        .as_ref()
        .expect("terminal")
        .input_serial
        .clone();
    terminal.print("Welcome to Kimi");
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(*lock_unpoisoned(&writes), 0);
    let deadline = Instant::now() + Duration::from_secs(5);
    while *lock_unpoisoned(&writes) == 0 {
        assert!(Instant::now() < deadline, "the prompt was never typed");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_cli_that_draws_progress_only_for_known_terminals_is_told_it_runs_in_one() {
    let cli = FakeCli::new(
        "echo term=%TERM_PROGRAM% >> \"%~f0.args\"",
        "echo \"term=$TERM_PROGRAM\" >> \"$0.args\"",
    );
    let h = Harness::new(Vec::new());
    let payload = start_payload("t", "grok", json!({}));
    let plan = RuntimeLaunchPlan {
        provider_id: "grok".to_owned(),
        instance_id: None,
        class: ProviderClass::Class2Native,
        lane: RuntimeLane::GrokAcp,
        manifest: Some(AcpProviderManifest {
            binary: cli.path.to_string_lossy().into_owned(),
            ..fake_manifest("grok")
        }),
    };
    h.service
        .start_terminal_session(
            "t".to_owned(),
            "session".to_owned(),
            "grok".to_owned(),
            json!({}),
            String::new(),
            None,
            std::env::temp_dir().to_string_lossy().into_owned(),
            80,
            24,
            None,
            Some(plan),
            None,
            new_generation(),
            0,
            &payload,
            Default::default(),
            false,
            Default::default(),
            &Value::Null,
        )
        .expect("launch");
    h.wait_for_event(Duration::from_secs(20), |event| {
        event["type"] == "thread-exited" && event["threadId"] == "t"
    })
    .expect("CLI exit");
    let recorded = cli.args();
    assert!(recorded.contains("term=iTerm.app"), "{recorded}");
}

impl Terminal {
    /// The CLI's first hook event, saying a turn is running.
    fn hooked(&self) {
        let body = json!({"protocolVersion": 1, "agentKind": "copilot", "pluginVersion": "1.0.3",
            "threadId": "t", "ts": 1_700_000_000_123u64, "intent": "session.turn_started"});
        self.h
            .service
            .accept_hook_event(body.to_string().as_bytes())
            .expect("accept hook");
    }
}

#[test]
fn a_cli_whose_hooks_never_end_a_turn_still_ends_it_on_screen() {
    let terminal = Terminal::start("copilot");
    terminal.hooked();
    assert_eq!(terminal.status(), ThreadStatus::Working);
    terminal.matched("idle", "? for shortcuts");
    assert!(terminal.wait_for(ThreadStatus::Idle, Duration::from_secs(5)));
    terminal.matched("needs_approval", "Permission request (shell)");
    assert!(terminal.wait_for(ThreadStatus::NeedsApproval, Duration::from_secs(5)));
}

#[test]
fn hooks_that_tell_the_whole_turn_are_believed_over_the_screen() {
    let terminal = Terminal::start("qwen");
    terminal.hooked();
    terminal.matched("idle", "? for shortcuts");
    let silence = silence_of("qwen").expect("fallback");
    assert!(!terminal.wait_for(ThreadStatus::Idle, silence + Duration::from_secs(1)));
}

#[test]
fn a_gemini_approval_is_flagged_while_its_hooks_are_active() {
    let terminal = Terminal::start("gemini");
    let body = json!({"protocolVersion": 1, "agentKind": "gemini", "pluginVersion": "1.0.0",
        "threadId": "t", "ts": 1_700_000_000_123u64, "intent": "session.turn_started"});
    terminal
        .h
        .service
        .accept_hook_event(body.to_string().as_bytes())
        .expect("accept hook");
    let title = |text: &str| {
        let frame = json!({"events":[{"kind":"title", "text":text}]});
        (terminal.callbacks.on_osc.as_ref().expect("osc"))(&frame);
    };
    assert_eq!(terminal.status(), ThreadStatus::Working);
    // The hooks tell when the turn ends.
    title("\u{25c7}  Ready");
    assert_eq!(terminal.status(), ThreadStatus::Working);
    title("\u{270b}  Action Required");
    assert!(terminal.wait_for(ThreadStatus::NeedsReply, Duration::from_secs(5)));
}
