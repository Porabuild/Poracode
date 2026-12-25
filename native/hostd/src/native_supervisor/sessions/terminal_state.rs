//! Buffered input and output of one terminal session.

use super::super::detection::capabilities::strip_ansi;
use super::super::providers::Composer;
use super::*;

const COMPOSER_SETTLE: Duration = Duration::from_millis(500);

pub(super) struct TerminalRuntimeState {
    pub(super) instance_id: String,
    pub(super) cols: u16,
    pub(super) rows: u16,
    pub(super) scrollback: LiveScrollbackRing,
    pub(super) utf8: Utf8StreamBuffer,
    pub(super) exited: bool,
    pub(super) handle: Option<Arc<ExecdExecutionHandle>>,
    pub(super) input_serial: Arc<Mutex<u64>>,
    pub(super) goal_pending: Arc<AtomicBool>,
    pub(super) initial_submission: Option<PendingTerminalSubmission>,
    /// Told about output while the CLI's session id is still unknown.
    pub(super) session_watch: Option<std::sync::mpsc::SyncSender<()>>,
    pub(super) resume: Option<super::ResumeAttempt>,
    /// A prompt was already answered automatically.
    pub(super) auto_answered: bool,
    pub(super) clock: super::TerminalClock,
}

/// The first prompt of a launch, held until the composer can take it.
pub(super) struct PendingTerminalSubmission {
    pub(super) composer: &'static Composer,
    pub(super) output: String,
    pub(super) prompt: TerminalPrompt,
    pub(super) ready: bool,
}

/// What a launch types: an optional setup command, then the prompt.
pub(super) struct TerminalPrompt {
    pub(super) composer: &'static Composer,
    pub(super) setup: Option<&'static str>,
    pub(super) text: String,
    pub(super) attachments: usize,
}

impl PendingTerminalSubmission {
    /// Look for the composer in the next output chunk.
    pub(super) fn observe(&mut self, chunk: &str) {
        let Some(ready) = self.composer.ready else {
            return;
        };
        self.output.push_str(chunk);
        if self.output.len() > 32768 {
            let start = self
                .output
                .char_indices()
                .find(|(i, _)| *i >= self.output.len() - 16384)
                .map_or(0, |(i, _)| i);
            self.output.drain(..start);
        }
        let screen = strip_ansi(&self.output);
        if self.composer.dialog.is_some_and(|dialog| dialog(&screen)) {
            // The composer is redrawn once the dialog is answered.
            self.output.clear();
        } else {
            self.ready |= ready(&screen);
        }
    }
}

#[derive(Clone)]
pub(super) struct TerminalInput {
    pub(super) handle: Arc<ExecdExecutionHandle>,
    pub(super) serial: Arc<Mutex<u64>>,
    pub(super) goal_pending: Arc<AtomicBool>,
}

impl TerminalRuntimeState {
    pub(super) fn input(&self) -> Option<TerminalInput> {
        Some(TerminalInput {
            handle: self.handle.clone()?,
            serial: Arc::clone(&self.input_serial),
            goal_pending: Arc::clone(&self.goal_pending),
        })
    }
}

pub(super) fn take_ready_terminal_input(
    term: &mut TerminalRuntimeState,
) -> Option<(TerminalInput, TerminalPrompt)> {
    if !term.initial_submission.as_ref().is_some_and(|p| p.ready) {
        return None;
    }
    let input = term.input()?;
    let pending = term.initial_submission.take()?;
    Some((input, pending.prompt))
}

pub(super) fn dispatch_terminal_input<T: Send + 'static>(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    instance_id: &str,
    submission: Option<(TerminalInput, T)>,
    write: fn(&TerminalInput, &T) -> Result<(), String>,
) {
    let Some((input, text)) = submission else {
        return;
    };
    let weak = Arc::downgrade(inner);
    let thread_id = thread_id.to_owned();
    let instance_id = instance_id.to_owned();
    std::thread::spawn(move || {
        let Some(inner) = weak.upgrade() else { return };
        let current = {
            let guard = lock_unpoisoned(&inner.state);
            guard.sessions.get(&thread_id).is_some_and(|session| {
                session.generation == generation
                    && session
                        .terminal
                        .as_ref()
                        .is_some_and(|term| term.instance_id == instance_id && !term.exited)
            })
        };
        if current && let Err(error) = write(&input, &text) {
            eprintln!("Failed to write terminal input for {thread_id}: {error}");
        }
    });
}

impl TerminalInput {
    pub(super) fn write_input(&self, data: &[u8]) -> Result<(), String> {
        self.write_and_revision(data).map(|_| ())
    }

    /// Type `text` and submit it with a separate Enter. Other input waits, so
    /// none lands between the two.
    pub(super) fn submit(
        &self,
        composer: &Composer,
        text: &str,
        attachments: usize,
    ) -> Result<(), String> {
        let mut serial = lock_unpoisoned(&self.serial);
        *serial = serial.wrapping_add(1);
        self.handle.write_input(composer.typed(text).as_bytes())?;
        std::thread::sleep(composer.pause(attachments));
        self.handle.write_input(composer.enter.as_bytes())
    }

    /// Type the first prompt into a composer that was just drawn. Some are drawn
    /// before they read keys, and lose an Enter sent that early.
    pub(super) fn type_launch_prompt(&self, prompt: &TerminalPrompt) -> Result<(), String> {
        std::thread::sleep(COMPOSER_SETTLE);
        self.type_prompt(prompt)
    }

    pub(super) fn type_prompt(&self, prompt: &TerminalPrompt) -> Result<(), String> {
        let composer = prompt.composer;
        if let Some(setup) = prompt.setup {
            self.write_input(setup.as_bytes())?;
            std::thread::sleep(composer.pause(0));
            self.write_input(composer.enter.as_bytes())?;
            std::thread::sleep(composer.pause(0));
        }
        if prompt.text.is_empty() {
            return Ok(());
        }
        self.submit(composer, &prompt.text, prompt.attachments)
    }

    pub(super) fn write_and_revision(&self, data: &[u8]) -> Result<u64, String> {
        let mut serial = lock_unpoisoned(&self.serial);
        *serial = serial.wrapping_add(1);
        self.handle.write_input(data)?;
        Ok(*serial)
    }
}

#[derive(Clone)]
pub(super) struct RetainedTerminalSnapshot {
    pub(super) generation: String,
    pub(super) from_cursor: usize,
    pub(super) to_cursor: usize,
    pub(super) data: String,
    pub(super) cols: u16,
    pub(super) rows: u16,
    pub(super) column_changes: Vec<TerminalColumnChange>,
}

#[derive(Default)]
pub(super) struct RetainedTerminalCache {
    pub(super) entries: HashMap<String, RetainedTerminalSnapshot>,
    pub(super) lru_order: VecDeque<String>,
}

impl RetainedTerminalCache {
    pub(super) fn contains_key(&self, thread_id: &str) -> bool {
        self.entries.contains_key(thread_id)
    }

    pub(super) fn get(&mut self, thread_id: &str) -> Option<&RetainedTerminalSnapshot> {
        if !self.entries.contains_key(thread_id) {
            return None;
        }
        self.touch(thread_id);
        self.entries.get(thread_id)
    }

    pub(super) fn insert(&mut self, thread_id: String, snapshot: RetainedTerminalSnapshot) {
        self.lru_order.retain(|id| id != &thread_id);
        self.entries.insert(thread_id.clone(), snapshot);
        self.lru_order.push_back(thread_id);
        while self.entries.len() > MAX_RETAINED_TERMINALS {
            let Some(oldest) = self.lru_order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }

    pub(super) fn remove(&mut self, thread_id: &str) -> Option<RetainedTerminalSnapshot> {
        self.lru_order.retain(|id| id != thread_id);
        self.entries.remove(thread_id)
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
        self.lru_order.clear();
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(super) fn touch(&mut self, thread_id: &str) {
        self.lru_order.retain(|id| id != thread_id);
        self.lru_order.push_back(thread_id.to_owned());
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn publish_terminal_output_chunk(
    events: &EventBus,
    scrollback_persistence: Option<&TerminalScrollbackPersistence<EmbeddedDb>>,
    thread_id: &str,
    instance_id: &str,
    text: &str,
    from_cursor: usize,
    output_length: usize,
    cols: Option<u32>,
    stream_commit: Option<StreamCommitRef>,
) {
    if let Some(sb) = scrollback_persistence
        && !thread_id.starts_with("shell:")
    {
        sb.enqueue_output(
            thread_id,
            text.to_owned(),
            output_length,
            instance_id,
            cols,
            stream_commit.clone(),
        );
    }

    let mut thread_out = Map::new();
    thread_out.insert("type".to_owned(), json!("thread-output"));
    thread_out.insert("threadId".to_owned(), json!(thread_id));
    thread_out.insert("data".to_owned(), json!(text));
    thread_out.insert("fromCursor".to_owned(), json!(from_cursor));
    thread_out.insert("outputLength".to_owned(), json!(output_length));
    thread_out.insert("terminalInstanceId".to_owned(), json!(instance_id));
    if let Some(c) = cols {
        thread_out.insert("terminalColumns".to_owned(), json!(c));
    }
    if let Some(c) = stream_commit {
        thread_out.insert(
            "streamCommit".to_owned(),
            json!({
                "executionGenerationId": c.execution_generation_id,
                "streamGenerationId": c.stream_generation_id,
                "scopeKey": c.scope_key,
                "rootId": c.root_id,
                "highWaterByte": c.high_water_byte,
            }),
        );
    }
    events.publish(Value::Object(thread_out));
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    /// Startup screens captured from the CLIs and shortened, without colours and
    /// logos. Only `KIMI_COMPOSER` is made up, from the hint `ready` looks for.
    const GROK_TRUST: &str = "\x1b[21;1H Do you trust the contents of this directory?\x1b[22;1H /work/project\x1b[24;1H Grok Build may run or modify contents in this directory,\x1b[25;1H posing security risks.\x1b[27;1H Yes, proceed  y\x1b[28;1H No, quit  n\x1b[53;1H Grok Build  1.0.116 [stable]\x1b[?2026l\x1b]7501;state=blocked:kind=permission:app=grok\x1b\\";
    const GROK_COMPOSER: &str = "\x1b[42;4H\u{280b} Starting session\u{2026} 0.0s\x1b[50;5H\u{276f}\x1b[53;3HShift+Tab\x1b[m:mode";
    const MUSE_TRUST: &str = "Muse Code updated 1.4.25 -> 1.5.5\r\n\x1b[2;1HDo you trust this workspace?\x1b[3;1HWorkspace: /work/project\x1b[6;1H\u{27e9} 1 Trust and continue\x1b[7;1H  2 Quit\x1b[9;1HUse Up/Down or 1/2, then Enter. Esc quits.";
    const MUSE_COMPOSER: &str =
        "\x1b[1;1HMuse Code 1.5.5\x1b[40;1HVoice input (\u{2325} + v to start)";
    const KIMI_TRUST: &str = "\x1b[2;1HTrust this project?\x1b[4;1H/work/kimi-project\x1b[8;1H\u{276f} Trust and continue\x1b[9;1H  Exit";
    const KIMI_COMPOSER: &str = "\x1b[2J\x1b[1;1HKimi Code\x1b[40;1H? for shortcuts";

    fn launch(provider: &str) -> PendingTerminalSubmission {
        let composer = &super::super::super::providers::terminal_provider(provider)
            .expect("terminal provider")
            .composer;
        PendingTerminalSubmission {
            composer,
            output: String::new(),
            prompt: TerminalPrompt {
                composer,
                setup: None,
                text: "Reply with yes".to_owned(),
                attachments: 0,
            },
            ready: false,
        }
    }

    #[test]
    fn the_first_prompt_waits_until_the_user_answers_the_trust_dialog() {
        for (provider, dialog, composer) in [
            ("grok", GROK_TRUST, GROK_COMPOSER),
            ("muse", MUSE_TRUST, MUSE_COMPOSER),
            ("kimi", KIMI_TRUST, KIMI_COMPOSER),
        ] {
            let mut pending = launch(provider);
            pending.observe(dialog);
            assert!(!pending.ready, "{provider} typed into its trust dialog");
            pending.observe(composer);
            assert!(pending.ready, "{provider} never got its prompt");
        }
    }

    #[test]
    fn a_trust_dialog_that_arrives_in_pieces_still_holds_the_prompt() {
        for (provider, dialog) in [("grok", GROK_TRUST), ("muse", MUSE_TRUST)] {
            for size in [1, 7, 40, 150] {
                let mut pending = launch(provider);
                let chars: Vec<char> = dialog.chars().collect();
                for piece in chars.chunks(size) {
                    pending.observe(&piece.iter().collect::<String>());
                }
                assert!(!pending.ready, "{provider} in pieces of {size}");
            }
        }
    }
}
