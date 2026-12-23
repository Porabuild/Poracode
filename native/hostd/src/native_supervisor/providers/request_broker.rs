//! Requests a provider sends while it waits for the user.

use super::*;

pub(super) struct PendingRequestBroker {
    pub(super) thread_id: String,
    pub(super) sink: Arc<dyn ProviderEventSink>,
    pub(super) state: Mutex<PendingRequestState>,
}

pub(super) struct PendingRequestState {
    pub(super) waiters: WaiterMap,
    pub(super) accepting: bool,
    pub(super) closed: bool,
}

impl PendingRequestBroker {
    pub(super) fn new(thread_id: impl Into<String>, sink: Arc<dyn ProviderEventSink>) -> Arc<Self> {
        Arc::new(Self {
            thread_id: thread_id.into(),
            sink,
            state: Mutex::new(PendingRequestState {
                waiters: HashMap::new(),
                accepting: true,
                closed: false,
            }),
        })
    }

    pub(super) fn ask(
        &self,
        request_type: &str,
        summary: &str,
        details: Option<Value>,
        options: Option<Value>,
    ) -> Option<Value> {
        self.ask_with_limits(request_type, summary, details, options, None, None)
    }

    /// Providers can withdraw a question at a deadline or when a turn is cancelled.
    pub(super) fn ask_with_limits(
        &self,
        request_type: &str,
        summary: &str,
        details: Option<Value>,
        options: Option<Value>,
        timeout: Option<Duration>,
        cancelled: Option<&AtomicBool>,
    ) -> Option<Value> {
        let request_id = format!("req-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::channel::<Value>();
        {
            let mut state = lock_unpoisoned(&self.state);
            if !state.accepting || cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                return None;
            }
            state.waiters.insert(request_id.clone(), tx);
        }

        let mut payload = json!({ "summary": summary });
        if let Some(d) = details {
            payload["details"] = d;
        }
        if let Some(opts) = options {
            payload["options"] = opts;
        }
        self.sink.on_runtime_event(json!({
            "type": "request.opened",
            "threadId": self.thread_id,
            "requestId": request_id,
            "requestType": request_type,
            "payload": payload,
        }));

        let response = match timeout {
            None => rx.recv().ok(),
            Some(limit) => match rx.recv_timeout(limit) {
                Ok(value) => Some(value),
                Err(mpsc::RecvTimeoutError::Disconnected) => None,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // A concurrent resolve may already own the sender.
                    if lock_unpoisoned(&self.state)
                        .waiters
                        .remove(&request_id)
                        .is_some()
                    {
                        None
                    } else {
                        rx.recv().ok()
                    }
                }
            },
        };
        match response {
            Some(response) => Some(response),
            None => {
                // A concurrent cancellation can drop the sender before the
                // opening event reaches the sink. Publish both in order here.
                self.sink.on_runtime_event(json!({
                    "type": "request.resolved",
                    "threadId": self.thread_id,
                    "requestId": request_id,
                    "outcome": "cancelled",
                }));
                None
            }
        }
    }

    pub(super) fn resolve(&self, request_id: &str, response: Value) -> Result<(), String> {
        let tx = lock_unpoisoned(&self.state)
            .waiters
            .remove(request_id)
            .ok_or_else(|| format!("unknown or already resolved server request: {request_id}"))?;
        let outcome = if response.get("cancelled").and_then(Value::as_bool) == Some(true) {
            "cancelled"
        } else if response
            .get("optionId")
            .and_then(Value::as_str)
            .is_some_and(|id| {
                let lower = id.to_ascii_lowercase();
                lower.contains("deny") || lower.contains("decline") || lower.contains("reject")
            })
        {
            "declined"
        } else if response.get("answers").is_some() {
            "answered"
        } else {
            "accepted"
        };
        self.sink.on_runtime_event(json!({
            "type": "request.resolved",
            "threadId": self.thread_id,
            "requestId": request_id,
            "outcome": outcome,
        }));
        let _ = tx.send(response);
        Ok(())
    }

    pub(super) fn cancel_all(&self) {
        lock_unpoisoned(&self.state).waiters.clear();
    }

    pub(super) fn pause(&self, close: bool) {
        let mut state = lock_unpoisoned(&self.state);
        state.accepting = false;
        state.closed |= close;
        state.waiters.clear();
    }

    pub(super) fn resume(&self) -> bool {
        let mut state = lock_unpoisoned(&self.state);
        if state.closed {
            return false;
        }
        state.accepting = true;
        true
    }
}
