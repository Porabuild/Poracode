//! Requests a provider sends while it waits for the user.

use super::*;

pub(super) struct PendingRequestBroker {
    pub(super) thread_id: String,
    pub(super) sink: Arc<dyn ProviderEventSink>,
    pub(super) state: Mutex<PendingRequestState>,
}

/// An opened request whose answer has not arrived.
pub(super) struct PendingRequest {
    pub(super) request_id: String,
    answer: mpsc::Receiver<Value>,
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
        let pending = self.open(request_type, summary, details, options)?;
        self.wait(pending)
    }

    /// [`Self::ask`] with the whole `request.opened` payload.
    pub(super) fn ask_with(&self, request_type: &str, payload: Value) -> Option<Value> {
        let pending = self.open_with(request_type, &payload, None)?;
        self.wait(pending)
    }

    /// Publishes a request without waiting for it, for a provider that must
    /// keep reading while the user decides.
    pub(super) fn open(
        &self,
        request_type: &str,
        summary: &str,
        details: Option<Value>,
        options: Option<Value>,
    ) -> Option<PendingRequest> {
        self.open_unless(None, request_type, summary, details, options)
    }

    /// [`Self::open`], refused once `cancelled` is set: a Stop sets it before
    /// it withdraws the open requests.
    pub(super) fn open_unless(
        &self,
        cancelled: Option<&AtomicBool>,
        request_type: &str,
        summary: &str,
        details: Option<Value>,
        options: Option<Value>,
    ) -> Option<PendingRequest> {
        let mut payload = json!({ "summary": summary });
        if let Some(d) = details {
            payload["details"] = d;
        }
        if let Some(opts) = options {
            payload["options"] = opts;
        }
        self.open_with(request_type, &payload, cancelled)
    }

    fn open_with(
        &self,
        request_type: &str,
        payload: &Value,
        cancelled: Option<&AtomicBool>,
    ) -> Option<PendingRequest> {
        let request_id = format!("req-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::channel::<Value>();
        {
            let mut state = lock_unpoisoned(&self.state);
            if !state.accepting || cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                return None;
            }
            state.waiters.insert(request_id.clone(), tx);
        }

        self.sink.on_runtime_event(json!({
            "type": "request.opened",
            "threadId": self.thread_id,
            "requestId": request_id,
            "requestType": request_type,
            "payload": payload,
        }));

        Some(PendingRequest {
            request_id,
            answer: rx,
        })
    }

    pub(super) fn wait(&self, pending: PendingRequest) -> Option<Value> {
        self.wait_until(pending, None)
    }

    /// [`Self::wait`] for a question its provider withdraws after `timeout`.
    pub(super) fn wait_until(
        &self,
        pending: PendingRequest,
        timeout: Option<Duration>,
    ) -> Option<Value> {
        let PendingRequest { request_id, answer } = pending;
        let response = match timeout {
            None => answer.recv().ok(),
            Some(limit) => match answer.recv_timeout(limit) {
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
                        answer.recv().ok()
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
        let outcome = if response.get("cancelled").and_then(Value::as_bool) == Some(true)
            || response["action"] == "cancel"
        {
            "cancelled"
        } else if response["action"] == "decline"
            || response
                .get("optionId")
                .and_then(Value::as_str)
                .is_some_and(|id| {
                    let lower = id.to_ascii_lowercase();
                    lower.contains("deny") || lower.contains("decline") || lower.contains("reject")
                })
        {
            "declined"
        } else if response.get("answers").is_some() || response.get("content").is_some() {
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

    /// Closes a request the provider settled on its own; its waiter receives
    /// a null answer that must not be sent back.
    pub(super) fn dismiss(&self, request_id: &str) {
        self.settle(request_id, "answered");
    }

    /// [`Self::dismiss`] with the outcome the provider reported.
    pub(super) fn settle(&self, request_id: &str, outcome: &str) {
        let Some(tx) = lock_unpoisoned(&self.state).waiters.remove(request_id) else {
            return;
        };
        self.sink.on_runtime_event(json!({
            "type": "request.resolved",
            "threadId": self.thread_id,
            "requestId": request_id,
            "outcome": outcome,
        }));
        let _ = tx.send(Value::Null);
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
