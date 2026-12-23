//! Messages that join a running ACP turn instead of interrupting it.

use super::*;

/// How an agent declares and marks a `session/prompt` sent while a turn runs.
#[derive(Clone, Copy)]
pub(super) struct SteeringProfile {
    /// Whether the agent's `initialize` result offers it.
    pub(super) offered: fn(&InitializeResponse) -> bool,
    /// The `_meta` that marks the prompt as part of the running turn.
    pub(super) request_meta: fn() -> Value,
}

/// Turns a message and its segments into the content the agent accepts.
pub(super) type ComposeSteer = Box<dyn Fn(&str, Option<&Value>) -> Vec<ContentBlock> + Send + Sync>;

struct PendingSteer {
    content: Vec<ContentBlock>,
    /// The request sent into the turn. A running turn takes text only, so a
    /// message with files has none and becomes the next prompt.
    sent: Option<(String, mpsc::Receiver<Result<Value, String>>)>,
}

/// The connection that ran a turn, as settling its steers needs it.
pub(super) trait SteeredTurn {
    type Reply;
    type Error;
    /// Waits for the answer to a steer the agent has not given yet.
    fn steer_reply(&mut self, steer_id: &str) -> Result<Self::Reply, Self::Error>;
    /// Sends a message the turn did not take as an ordinary prompt.
    fn prompt(&mut self, content: &[ContentBlock]) -> Result<Self::Reply, Self::Error>;
    /// The outcome of a steer the agent refused or never received.
    fn not_taken() -> Self::Error;
    /// Whether the agent can no longer be reached.
    fn transport_lost(error: &Self::Error) -> bool;
}

/// A turn on an agent spoken to through the shared ACP client.
pub(super) struct AcpTurn<'a, R: Read, W: Write> {
    pub(super) backend: &'a mut AcpBackend<R, W>,
    pub(super) session_id: &'a str,
    pub(super) on_update: &'a mut dyn FnMut(&SessionUpdate),
    pub(super) handler: &'a mut dyn AcpClientHandler,
}

impl<R: Read, W: Write> SteeredTurn for AcpTurn<'_, R, W> {
    type Reply = PromptResponse;
    type Error = AcpClientError;

    fn steer_reply(&mut self, steer_id: &str) -> Result<PromptResponse, AcpClientError> {
        self.backend
            .steer_reply(steer_id, self.on_update, self.handler)
    }

    fn prompt(&mut self, content: &[ContentBlock]) -> Result<PromptResponse, AcpClientError> {
        self.backend.send_prompt_with_handler(
            self.session_id,
            content,
            self.on_update,
            self.handler,
            &mut || {},
        )
    }

    fn not_taken() -> AcpClientError {
        AcpClientError::InvalidMessage("steer not taken".to_owned())
    }

    fn transport_lost(error: &AcpClientError) -> bool {
        matches!(error, AcpClientError::Io(_) | AcpClientError::Closed)
    }
}

/// Steers sent into the running turn. The agent answers each one only when the
/// turn that received it ends, so silence until then is not a refusal.
pub(super) struct AcpSteers {
    pending: Mutex<VecDeque<PendingSteer>>,
    waiters: OobResponseWaiters,
    gate: Arc<Mutex<AcpDispatch>>,
    stopped: Arc<AtomicBool>,
}

impl AcpSteers {
    pub(super) fn new(
        waiters: OobResponseWaiters,
        gate: Arc<Mutex<AcpDispatch>>,
        stopped: Arc<AtomicBool>,
    ) -> Arc<Self> {
        Arc::new(Self {
            pending: Mutex::default(),
            waiters,
            gate,
            stopped,
        })
    }

    pub(super) fn sender(
        self: &Arc<Self>,
        profile: SteeringProfile,
        compose: ComposeSteer,
    ) -> SteerSessionFn {
        let steers = Arc::clone(self);
        Box::new(move |writer, session_id, turn_id, prompt, _, segments| {
            let session_id = session_id.ok_or("no active ACP session id")?;
            let content = compose(prompt, segments);
            let text_only = content
                .iter()
                .all(|block| matches!(block, ContentBlock::Text { .. }));
            // Held until the steer is recorded, so the turn cannot end between.
            let gate = lock_unpoisoned(&steers.gate);
            if gate.running.as_deref() != Some(turn_id) || steers.stopped.load(Ordering::Acquire) {
                return Err("the turn is no longer running".to_owned());
            }
            if !text_only {
                lock_unpoisoned(&steers.pending).push_back(PendingSteer {
                    content,
                    sent: None,
                });
                return Ok(());
            }
            let id = format!("poracode-steer-{}", Uuid::new_v4());
            let line = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "session/prompt",
                "params": {
                    "sessionId": session_id,
                    "prompt": content,
                    "_meta": (profile.request_meta)(),
                }
            });
            let (tx, reply) = mpsc::channel();
            lock_unpoisoned(&steers.waiters).insert(id.clone(), tx);
            if let Err(error) = writer.write_line(&line.to_string()) {
                lock_unpoisoned(&steers.waiters).remove(&id);
                return Err(error);
            }
            lock_unpoisoned(&steers.pending).push_back(PendingSteer {
                content,
                sent: Some((id, reply)),
            });
            Ok(())
        })
    }

    /// Settles the steers of a turn whose own prompt returned `result`, then
    /// marks the turn as no longer running. A steer the agent did not take is sent
    /// as an ordinary prompt, unless the user stopped the turn.
    pub(super) fn settle<T: SteeredTurn>(
        &self,
        mut result: Result<T::Reply, T::Error>,
        turn: &mut T,
    ) -> Result<T::Reply, T::Error> {
        loop {
            let steer = {
                let mut gate = lock_unpoisoned(&self.gate);
                let next = lock_unpoisoned(&self.pending).pop_front();
                if next.is_none() {
                    gate.running = None;
                }
                next
            };
            let Some(steer) = steer else {
                return result;
            };
            let unanswered = steer
                .sent
                .as_ref()
                .is_some_and(|(id, _)| lock_unpoisoned(&self.waiters).remove(id).is_some());
            if result.is_err() || self.stopped.load(Ordering::Acquire) {
                continue;
            }
            let reply = match &steer.sent {
                Some((id, _)) if unanswered => turn.steer_reply(id),
                Some((_, reply)) if matches!(reply.try_recv(), Ok(Ok(_))) => continue,
                _ => Err(T::not_taken()),
            };
            result = match reply {
                Err(error) if T::transport_lost(&error) => Err(error),
                Err(_) if self.stopped.load(Ordering::Acquire) => continue,
                Err(_) => turn.prompt(&steer.content),
                Ok(reply) => Ok(reply),
            };
        }
    }
}
