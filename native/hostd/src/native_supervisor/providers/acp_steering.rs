//! Messages that join a running ACP turn instead of interrupting it.

use super::*;

/// How the agent accepts a message during a running turn.
#[derive(Clone, Copy)]
pub(super) enum SteeringWire {
    /// A concurrent session/prompt with provider-defined metadata.
    Prompt(fn() -> Value),
    /// A separate request whose acknowledgement is not itself a turn result.
    Extension {
        method: &'static str,
        requires_prompt: fn(&Value) -> Result<bool, &'static str>,
    },
}

#[derive(Clone, Copy)]
pub(super) struct SteeringProfile {
    /// Whether the agent's `initialize` result offers it.
    pub(super) offered: fn(&InitializeResponse) -> bool,
    pub(super) wire: SteeringWire,
    /// Whether a second prompt can carry images and resource links in flight.
    pub(super) accepts_non_text: bool,
    /// Whether the agent marks its reply to a steer as another message.
    pub(super) replies_in_new_message: bool,
}

/// Turns a message and its segments into the content the agent accepts.
pub(super) type ComposeSteer = Box<dyn Fn(&str, Option<&Value>) -> Vec<ContentBlock> + Send + Sync>;

pub(super) enum SteerRequest<'a> {
    Await(&'a str, SteeringWire),
    Retry(&'a [ContentBlock]),
}

pub(super) enum SteerReply<T> {
    Prompt(T),
    Raw(Value),
}

pub(super) enum SteerSample<'a, T> {
    Prompt(&'a T),
    Buffered(&'a Value),
}

struct PendingSteer {
    wire: SteeringWire,
    content: Vec<ContentBlock>,
    /// Absent when the agent needs attachments deferred to the next prompt.
    sent: Option<(String, mpsc::Receiver<Result<Value, String>>)>,
}

/// Some agents acknowledge steering immediately, others only when the turn ends.
/// In either case the original prompt owns the turn until it completes.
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
            if !text_only && !profile.accepts_non_text {
                lock_unpoisoned(&steers.pending).push_back(PendingSteer {
                    wire: profile.wire,
                    content,
                    sent: None,
                });
                return Ok(());
            }
            let id = format!("poracode-steer-{}", Uuid::new_v4());
            let mut params = json!({"sessionId":session_id,"prompt":content});
            let method = match profile.wire {
                SteeringWire::Prompt(meta) => {
                    params["_meta"] = meta();
                    "session/prompt"
                }
                SteeringWire::Extension { method, .. } => method,
            };
            let line = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
            let (tx, reply) = mpsc::channel();
            lock_unpoisoned(&steers.waiters).insert(id.clone(), tx);
            if let Err(error) = writer.write_line(&line.to_string()) {
                lock_unpoisoned(&steers.waiters).remove(&id);
                return Err(error);
            }
            lock_unpoisoned(&steers.pending).push_back(PendingSteer {
                wire: profile.wire,
                content,
                sent: Some((id, reply)),
            });
            Ok(())
        })
    }

    /// Settles the steers of a turn whose own prompt returned `result`, then
    /// marks the turn as no longer running. A steer the agent did not take is sent
    /// as an ordinary prompt, unless the user stopped the turn.
    pub(super) fn settle<T, E>(
        &self,
        mut result: Result<T, E>,
        mut request: impl FnMut(SteerRequest<'_>) -> Result<SteerReply<T>, E>,
        disconnected: impl Fn(&E) -> bool,
        invalid: fn(String) -> E,
        mut on_usage: impl FnMut(SteerSample<'_, T>),
    ) -> Result<T, E> {
        if let Ok(prompt) = &result {
            on_usage(SteerSample::Prompt(prompt));
        }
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
                Some((id, _)) if unanswered => Some(request(SteerRequest::Await(id, steer.wire))),
                Some((_, reply)) => Some(match reply.try_recv() {
                    Ok(Ok(value)) => Ok(SteerReply::Raw(value)),
                    Ok(Err(_)) => Err(invalid("agent rejected steering request".to_owned())),
                    Err(_) => Err(invalid("missing steering acknowledgement".to_owned())),
                }),
                None => None,
            };
            let response = match (reply, steer.wire) {
                (
                    Some(Ok(SteerReply::Raw(raw))),
                    SteeringWire::Extension {
                        requires_prompt, ..
                    },
                ) => match requires_prompt(&raw) {
                    Ok(true) => None,
                    Ok(false) => continue,
                    Err(reason) => Some(Err(invalid(reason.to_owned()))),
                },
                (Some(Err(error)), SteeringWire::Prompt(_)) if !disconnected(&error) => None,
                (response, _) => response,
            };
            let response = match response {
                Some(response) => response,
                None if self.stopped.load(Ordering::Acquire) => continue,
                None => request(SteerRequest::Retry(&steer.content)),
            };
            match response {
                Ok(SteerReply::Prompt(prompt)) => {
                    on_usage(SteerSample::Prompt(&prompt));
                    result = Ok(prompt);
                }
                Ok(SteerReply::Raw(raw)) => on_usage(SteerSample::Buffered(&raw)),
                Err(error) => result = Err(error),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_errors_never_replay_the_message_as_a_prompt() {
        for buffered in [true, false] {
            let steers = AcpSteers::new(Default::default(), Default::default(), Default::default());
            let (tx, rx) = mpsc::channel();
            let id = "steer".to_owned();
            if buffered {
                assert!(tx.send(Err("rejected".to_owned())).is_ok());
            } else {
                lock_unpoisoned(&steers.waiters).insert(id.clone(), tx);
            }
            lock_unpoisoned(&steers.pending).push_back(PendingSteer {
                wire: SteeringWire::Extension {
                    method: "_steer",
                    requires_prompt: |_| Ok(false),
                },
                content: vec![],
                sent: Some((id, rx)),
            });
            let result = steers.settle(
                Ok(()),
                |request| match request {
                    SteerRequest::Await(..) => Err("rejected".to_owned()),
                    SteerRequest::Retry(_) => Ok(SteerReply::Prompt(())),
                },
                |_| false,
                std::convert::identity,
                |_| {},
            );
            assert!(result.is_err());
        }
    }
}
