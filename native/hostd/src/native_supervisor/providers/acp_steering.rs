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
    pub(super) fn settle<R: Read, W: Write>(
        &self,
        mut result: Result<PromptResponse, AcpClientError>,
        session_id: &str,
        backend: &mut AcpBackend<R, W>,
        on_update: &mut dyn FnMut(&SessionUpdate),
        handler: &mut dyn AcpClientHandler,
    ) -> Result<PromptResponse, AcpClientError> {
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
                Some((id, _)) if unanswered => backend.steer_reply(id, on_update, handler),
                Some((_, reply)) if matches!(reply.try_recv(), Ok(Ok(_))) => continue,
                _ => Err(AcpClientError::InvalidMessage("steer not taken".to_owned())),
            };
            result = match reply {
                Err(AcpClientError::Io(_) | AcpClientError::Closed) => reply,
                Err(_) if self.stopped.load(Ordering::Acquire) => continue,
                Err(_) => backend.send_prompt_with_handler(
                    session_id,
                    &steer.content,
                    on_update,
                    handler,
                    &mut || {},
                ),
                Ok(_) => reply,
            };
        }
    }
}
