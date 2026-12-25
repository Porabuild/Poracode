//! Voice connections.

use super::*;

impl ThreadSessionService {
    pub(super) fn connect_thread_voice(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let connection_id = req_str(payload, "connectionId")?;
        let offer_sdp = req_str(payload, "offerSdp")?;
        let provider_id = Uuid::new_v4().to_string();
        if offer_sdp.len() > MAX_OFFER_SDP_BYTES {
            return Err("offerSdp exceeds maximum size.".to_owned());
        }
        let mut config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;

        let (generation, handle) = {
            let _routing = lock_unpoisoned(&self.inner.runtime_routing);
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if session.status != ThreadStatus::Idle
                || session.presentation_mode != PresentationMode::Gui
            {
                return Err("Live voice is unavailable for this thread.".to_owned());
            }
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| "Live voice is unavailable for this thread.".to_owned())?;
            if session.voice_connection.is_some() {
                return Err("Voice is already connected.".to_owned());
            }
            if config.get("executionEnvironment").is_some()
                && config["executionEnvironment"] != session.config["executionEnvironment"]
            {
                return Err(
                    "Changing the execution environment requires a session restart.".to_owned(),
                );
            }
            for key in [
                "executionEnvironment",
                "runtimeVariant",
                "mcpServerOverrides",
                "pluginOverrides",
                "crew",
            ] {
                if config.get(key).is_none()
                    && let Some(previous) = session.config.get(key)
                {
                    config[key] = previous.clone();
                }
            }
            config = crew_mcp::with_crew_tools(config.take(), session.leads_crews);
            session.voice_connection = Some(VoiceConnection {
                client_id: connection_id.to_owned(),
                provider_id: provider_id.clone(),
            });
            session.update_config(&config);
            (session.generation, handle)
        };

        let reply = handle
            .invoke_session_action(
                "connect_voice",
                &json!({
                    "connectionId": provider_id,
                    "offerSdp": offer_sdp,
                    "config": config,
                }),
            )
            .and_then(|reply| {
                let answer = req_str(&reply, "answerSdp")?;
                Ok(json!({ "answerSdp": answer }))
            });

        let current = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard.sessions.get_mut(thread_id).is_some_and(|session| {
                if session.generation != generation
                    || !session
                        .voice_connection
                        .as_ref()
                        .is_some_and(|c| c.provider_id == provider_id)
                {
                    return false;
                }
                if reply.is_err() {
                    session.voice_connection = None;
                }
                true
            })
        };
        if !current || reply.is_err() {
            let _ = handle
                .invoke_session_action("disconnect_voice", &json!({ "connectionId": provider_id }));
        }
        let answer = reply?;
        if !current {
            return Err("Voice connection was cancelled.".to_owned());
        }
        Ok(answer)
    }

    pub(super) fn disconnect_thread_voice(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let connection_id = req_str(payload, "connectionId")?;
        let (provider_id, handle) = {
            let guard = lock_unpoisoned(&self.inner.state);
            let Some(session) = guard.sessions.get(thread_id) else {
                return Ok(());
            };
            let Some(connection) = session
                .voice_connection
                .as_ref()
                .filter(|c| c.client_id == connection_id)
            else {
                return Ok(());
            };
            (
                connection.provider_id.clone(),
                session.structured_handle.clone(),
            )
        };
        if let Some(h) = handle {
            let _ = h
                .invoke_session_action("disconnect_voice", &json!({ "connectionId": provider_id }));
        }
        let _routing = lock_unpoisoned(&self.inner.runtime_routing);
        let removed = lock_unpoisoned(&self.inner.state)
            .sessions
            .get_mut(thread_id)
            .and_then(|session| {
                session
                    .voice_connection
                    .take_if(|c| c.provider_id == provider_id)
            });
        if removed.is_none() {
            return Ok(());
        }
        self.inner.events.publish(json!({
            "type": "thread-voice",
            "threadId": thread_id,
            "event": {
                "connectionId": connection_id,
                "type": "closed",
            },
        }));
        Ok(())
    }
}

pub(super) struct VoiceConnection {
    pub(super) client_id: String,
    pub(super) provider_id: String,
}
