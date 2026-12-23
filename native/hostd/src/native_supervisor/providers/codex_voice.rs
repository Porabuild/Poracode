//! Codex realtime voice.

use super::*;

pub(super) struct CodexVoiceConnection {
    pub(super) id: String,
    pub(super) started: bool,
    pub(super) requested: bool,
    pub(super) closing: bool,
    pub(super) stop_confirmed: bool,
    pub(super) answer: Option<String>,
    pub(super) failed: bool,
    pub(super) transcript: CodexVoiceTranscript,
}

#[derive(Default)]
pub(super) struct CodexVoiceState {
    pub(super) connection: Option<CodexVoiceConnection>,
    pub(super) blocked: bool,
    pub(super) stopped: bool,
}

pub(super) struct CodexVoice {
    pub(super) local_id: String,
    /// The Codex thread voice talks to; a revert replaces it.
    pub(super) remote_id: Mutex<String>,
    pub(super) waiters: OobResponseWaiters,
    pub(super) sink: Arc<dyn ProviderEventSink>,
    pub(super) state: Mutex<CodexVoiceState>,
    pub(super) changed: Condvar,
}

pub(super) fn codex_voice_start_params(thread_id: &str, id: &str, offer: &str) -> Value {
    json!({
        "threadId":thread_id, "realtimeSessionId":id, "version":"v3",
        "outputModality":"audio", "transport":{"type":"webrtc", "sdp":offer}
    })
}

impl CodexVoice {
    pub(super) fn new(
        local_id: &str,
        remote_id: &str,
        waiters: OobResponseWaiters,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Self {
        Self {
            local_id: local_id.to_owned(),
            remote_id: Mutex::new(remote_id.to_owned()),
            waiters,
            sink,
            state: Mutex::new(CodexVoiceState::default()),
            changed: Condvar::new(),
        }
    }

    pub(super) fn send(
        &self,
        writer: &ExecdPipeWriter,
        method: &str,
        params: Value,
    ) -> Result<(String, mpsc::Receiver<Result<Value, String>>), String> {
        let id = format!("poracode-voice-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::channel();
        lock_unpoisoned(&self.waiters).insert(id.clone(), tx);
        let line = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}).to_string();
        if let Err(err) = writer.write_line(&line) {
            lock_unpoisoned(&self.waiters).remove(&id);
            return Err(err);
        }
        Ok((id, rx))
    }

    pub(super) fn request(
        &self,
        writer: &ExecdPipeWriter,
        id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let (request_id, rx) = {
            let mut state = lock_unpoisoned(&self.state);
            let connection = state
                .connection
                .as_mut()
                .filter(|c| c.id == id && !c.closing)
                .ok_or_else(|| "Voice connection cancelled.".to_owned())?;
            if method == "thread/realtime/start" {
                connection.requested = true;
            }
            self.send(writer, method, params)?
        };
        // A late response must still be consumed by the transport.
        match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(result) => result.map_err(|_| "Voice connection failed.".to_owned()),
            Err(_) => {
                lock_unpoisoned(&self.waiters).remove(&request_id);
                Err("Voice request timed out or session disconnected.".to_owned())
            }
        }
    }

    pub(super) fn connect(
        &self,
        writer: &ExecdPipeWriter,
        payload: &Value,
    ) -> Result<Value, String> {
        let id = payload
            .get("connectionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "connectionId is required".to_owned())?;
        let offer = payload
            .get("offerSdp")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "offerSdp is required".to_owned())?;
        let config = payload
            .get("config")
            .filter(|v| v.is_object())
            .ok_or_else(|| "config must be an object".to_owned())?;
        {
            let mut state = lock_unpoisoned(&self.state);
            if state.blocked || state.stopped || state.connection.is_some() {
                return Err("Live voice is unavailable.".to_owned());
            }
            state.connection = Some(CodexVoiceConnection {
                id: id.to_owned(),
                started: false,
                requested: false,
                closing: false,
                stop_confirmed: false,
                answer: None,
                failed: false,
                transcript: CodexVoiceTranscript::new(&self.local_id, id),
            });
        }
        let result = (|| {
            let account =
                self.request(writer, id, "account/read", json!({"refreshToken":false}))?;
            if account.pointer("/account/type").and_then(Value::as_str) != Some("chatgpt") {
                return Err("Voice requires a ChatGPT subscription sign-in.".to_owned());
            }
            let mut settings = codex_turn_settings(config);
            settings["threadId"] = json!(*lock_unpoisoned(&self.remote_id));
            self.request(writer, id, "thread/settings/update", settings)?;
            self.request(
                writer,
                id,
                "thread/realtime/start",
                codex_voice_start_params(&lock_unpoisoned(&self.remote_id), id, offer),
            )?;
            let state = lock_unpoisoned(&self.state);
            let (state, _) = self
                .changed
                .wait_timeout_while(state, Duration::from_secs(30), |s| {
                    s.connection.as_ref().is_some_and(|c| {
                        c.id == id && !c.closing && !c.failed && c.answer.is_none()
                    })
                })
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let answer = state
                .connection
                .as_ref()
                .filter(|c| c.id == id && !c.closing && !c.failed)
                .and_then(|c| c.answer.clone())
                .ok_or_else(|| "Voice connection failed or timed out.".to_owned())?;
            Ok(json!({"answerSdp":answer}))
        })();
        if result.is_err() {
            self.disconnect(writer, id);
        }
        result
    }

    pub(super) fn notification(
        self: &Arc<Self>,
        notif: &CodexNotification,
        writer: &ExecdPipeWriter,
    ) {
        let CodexNotification::Other { method, params } = notif else {
            return;
        };
        if !method.starts_with("thread/realtime/")
            || params.get("threadId").and_then(Value::as_str)
                != Some(lock_unpoisoned(&self.remote_id).as_str())
        {
            return;
        }
        let mut state = lock_unpoisoned(&self.state);
        let Some(c) = state.connection.as_mut() else {
            return;
        };
        if params
            .get("realtimeSessionId")
            .and_then(Value::as_str)
            .or_else(|| {
                params
                    .pointer("/item/realtimeSessionId")
                    .and_then(Value::as_str)
            })
            .is_some_and(|id| id != c.id)
        {
            return;
        }
        let mut stop = None;
        match method.as_str() {
            "thread/realtime/started" => {
                if params.get("realtimeSessionId").and_then(Value::as_str) == Some(&c.id) {
                    c.started = true;
                }
            }
            "thread/realtime/sdp" if c.started && !c.closing => {
                c.answer = params
                    .get("sdp")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 64_000)
                    .map(str::to_owned);
            }
            "thread/realtime/error" if !c.failed && !c.closing => {
                c.failed = true;
                stop = Some(c.id.clone());
                self.sink.on_voice_event(json!({"connectionId":c.id,"type":"error","message":"The voice connection failed. Try again."}));
            }
            "thread/realtime/closed" => {
                if c.closing && params.get("reason").and_then(Value::as_str) == Some("requested") {
                    c.stop_confirmed = true;
                } else if !c.closing && !c.failed {
                    c.failed = true;
                    stop = Some(c.id.clone());
                }
            }
            _ if c.started && !c.failed && !c.closing => {
                c.transcript.handle(method, params, self.sink.as_ref())
            }
            _ => {}
        }
        self.changed.notify_all();
        drop(state);
        if let Some(id) = stop {
            let voice = Arc::clone(self);
            let writer = writer.clone();
            if thread::Builder::new()
                .name("codex-voice-stop".into())
                .spawn(move || voice.disconnect(&writer, &id))
                .is_err()
            {
                self.shutdown();
            }
        }
    }

    pub(super) fn disconnect(&self, writer: &ExecdPipeWriter, id: &str) {
        let mut state = lock_unpoisoned(&self.state);
        let Some(c) = state.connection.as_mut().filter(|c| c.id == id) else {
            return;
        };
        if c.closing {
            return;
        }
        c.closing = true;
        let requested = c.requested;
        let response = if requested {
            self.send(
                writer,
                "thread/realtime/stop",
                json!({"threadId":*lock_unpoisoned(&self.remote_id)}),
            )
            .ok()
        } else {
            None
        };
        self.changed.notify_all();
        drop(state);
        if let Some((request_id, response)) = response
            && response.recv_timeout(Duration::from_secs(5)).is_err()
        {
            lock_unpoisoned(&self.waiters).remove(&request_id);
        }
        let state = lock_unpoisoned(&self.state);
        let (mut state, _) = self
            .changed
            .wait_timeout_while(state, Duration::from_secs(5), |s| {
                requested
                    && s.connection
                        .as_ref()
                        .is_some_and(|c| c.id == id && !c.stop_confirmed && !s.stopped)
            })
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(mut c) = state.connection.take_if(|c| c.id == id) {
            state.blocked |= requested && !c.stop_confirmed;
            c.transcript.finish(self.sink.as_ref());
            self.sink
                .on_voice_event(json!({"connectionId":c.id,"type":"closed"}));
        }
        self.changed.notify_all();
    }

    /// Ends a live connection and moves voice to `remote_id`. Runs on the
    /// session reader, so it cannot wait for the stop to be acknowledged.
    pub(super) fn retarget(&self, writer: &ExecdPipeWriter, remote_id: &str) {
        let mut state = lock_unpoisoned(&self.state);
        if let Some(mut c) = state.connection.take() {
            if c.requested {
                let params = json!({"threadId":*lock_unpoisoned(&self.remote_id)});
                let _ = self.send(writer, "thread/realtime/stop", params);
            }
            c.transcript.finish(self.sink.as_ref());
            self.sink
                .on_voice_event(json!({"connectionId":c.id,"type":"closed"}));
        }
        *lock_unpoisoned(&self.remote_id) = remote_id.to_owned();
        self.changed.notify_all();
    }

    pub(super) fn shutdown(&self) {
        let mut state = lock_unpoisoned(&self.state);
        state.stopped = true;
        if let Some(mut c) = state.connection.take() {
            c.transcript.finish(self.sink.as_ref());
            self.sink
                .on_voice_event(json!({"connectionId":c.id,"type":"closed"}));
        }
        self.changed.notify_all();
    }
}
