//! Provider-neutral CLI hook envelopes and thread state transitions
//! (performance-plan Phase 6.2).
//!
//! This mirrors the contract in `src/shared/contracts/agentEvent.ts` field for
//! field: the closed intent vocabulary, the routing rule (`threadId` first,
//! `sessionId` fallback), and the single `(ThreadStatus, ThreadAttention)`
//! table every provider is normalized through. The HTTP disposition matches
//! the TypeScript hook ingress: an envelope older than
//! [`MIN_PROTOCOL_VERSION`] is refused with **426 upgrade required**, an
//! envelope newer than [`PROTOCOL_VERSION`] is accepted as downgraded (200),
//! and every shape violation is **400 invalid envelope**.
//!
//! The coordinator names no provider. A plugin translates its native events
//! into one of the six intents; the supervisor applies the returned
//! transition without branching on `agentKind`.

pub use poracode_hook_contract::{
    AgentEventDisposition, AgentEventEnvelope, AgentEventIntent, AgentEventStateChange,
    HTTP_UPGRADE_REQUIRED, HookEventRejection, MAX_BODY_BYTES, MAX_REPORTED_ISSUES,
    MAX_SAFE_INTEGER, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, RoutingKey, ThreadAttention,
    ThreadStatus, ValidatedAgentEvent, intent_to_state, validate_agent_event,
    validate_agent_event_for_protocol,
};

/// A validated envelope plus the transition it applies.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentEventAcceptance {
    /// The validated envelope.
    pub envelope: AgentEventEnvelope,
    /// How the ingress should acknowledge it.
    pub disposition: AgentEventDisposition,
    /// The transition to apply, or `None` for bookkeeping intents.
    pub transition: Option<AgentEventStateChange>,
}

impl AgentEventAcceptance {
    /// HTTP status for the ingress response.
    pub const fn http_status(&self) -> u16 {
        self.disposition.http_status()
    }

    /// The routing identity of the accepted envelope.
    pub fn routing_key(&self) -> Option<RoutingKey<'_>> {
        self.envelope.routing_key()
    }
}

/// Provider-neutral hook coordinator: validate an envelope, then map its
/// intent onto the shared thread status/attention table.
#[derive(Clone, Copy, Debug, Default)]
pub struct HookCoordinator;

impl HookCoordinator {
    /// A coordinator with no per-instance state.
    pub const fn new() -> Self {
        Self
    }

    /// Validate one hook body and resolve the transition it applies.
    pub fn accept(&self, body: &[u8]) -> Result<AgentEventAcceptance, HookEventRejection> {
        let validated = validate_agent_event(body)?;
        let transition = intent_to_state(validated.envelope.intent);
        Ok(AgentEventAcceptance {
            envelope: validated.envelope,
            disposition: validated.disposition,
            transition,
        })
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn valid_event() -> Value {
        json!({
            "protocolVersion": PROTOCOL_VERSION,
            "agentKind": "claude",
            "pluginVersion": "1.2.3",
            "sessionId": "session-1",
            "threadId": "thread-1",
            "ts": 1_700_000_000_000u64,
            "intent": "session.turn_started",
            "extra": { "hook": "UserPromptSubmit" }
        })
    }

    fn accept(event: &Value) -> Result<AgentEventAcceptance, HookEventRejection> {
        HookCoordinator::new().accept(event.to_string().as_bytes())
    }

    fn reject(event: &Value) -> HookEventRejection {
        accept(event).expect_err("event must be rejected")
    }

    #[test]
    fn every_intent_validates_and_maps_to_the_shared_state_table() {
        let cases = [
            ("session.started", None),
            (
                "session.turn_started",
                Some(AgentEventStateChange {
                    status: ThreadStatus::Working,
                    attention: ThreadAttention::Working,
                }),
            ),
            (
                "session.needs_approval",
                Some(AgentEventStateChange {
                    status: ThreadStatus::NeedsApproval,
                    attention: ThreadAttention::NeedsApproval,
                }),
            ),
            (
                "session.needs_reply",
                Some(AgentEventStateChange {
                    status: ThreadStatus::NeedsReply,
                    attention: ThreadAttention::NeedsReply,
                }),
            ),
            (
                "session.turn_finished",
                Some(AgentEventStateChange {
                    status: ThreadStatus::Idle,
                    attention: ThreadAttention::None,
                }),
            ),
            (
                "session.turn_errored",
                Some(AgentEventStateChange {
                    status: ThreadStatus::Error,
                    attention: ThreadAttention::Error,
                }),
            ),
        ];

        for (intent, expected) in cases {
            let mut event = valid_event();
            event["intent"] = json!(intent);
            let accepted = accept(&event).expect("valid event");
            assert_eq!(accepted.envelope.intent.as_str(), intent);
            assert_eq!(accepted.transition, expected, "{intent}");
            assert_eq!(accepted.http_status(), 202, "{intent}");
        }

        assert_eq!(AgentEventIntent::ALL.len(), cases.len());
    }

    #[test]
    fn session_started_is_bookkeeping_only() {
        let mut event = valid_event();
        event["intent"] = json!("session.started");
        let accepted = accept(&event).expect("valid event");
        assert_eq!(accepted.transition, None);
    }

    #[test]
    fn thread_or_session_identity_is_required_and_thread_id_routes_first() {
        let mut event = valid_event();
        let object = event.as_object_mut().expect("object");
        object.remove("threadId");
        object.remove("sessionId");
        let rejection = reject(&event);
        assert_eq!(rejection.http_status(), 400);
        assert_eq!(rejection.error_code(), "invalid_envelope");
        assert!(
            rejection
                .issues()
                .iter()
                .any(|issue| issue.contains("threadId or sessionId")),
            "{rejection}"
        );

        let mut event = valid_event();
        event.as_object_mut().expect("object").remove("threadId");
        let accepted = accept(&event).expect("session-only event");
        assert_eq!(
            accepted.routing_key(),
            Some(RoutingKey::Session("session-1"))
        );

        let accepted = accept(&valid_event()).expect("thread event");
        assert_eq!(accepted.routing_key(), Some(RoutingKey::Thread("thread-1")));
    }

    #[test]
    fn empty_identifiers_are_refused() {
        for field in ["agentKind", "pluginVersion", "threadId", "sessionId"] {
            let mut event = valid_event();
            event[field] = json!("");
            let rejection = reject(&event);
            assert_eq!(rejection.http_status(), 400, "{field}");
            assert_eq!(rejection.error_code(), "invalid_envelope", "{field}");
            assert!(
                rejection.issues().iter().any(|issue| issue.contains(field)),
                "expected an issue for {field}: {rejection}"
            );
        }
    }

    #[test]
    fn explicit_null_optionals_are_refused() {
        for field in ["threadId", "sessionId", "extra"] {
            let mut event = valid_event();
            event[field] = Value::Null;
            let rejection = reject(&event);
            assert_eq!(rejection.http_status(), 400, "{field}");
            assert!(
                rejection.issues().iter().any(|issue| issue.contains(field)),
                "{field}: {rejection}"
            );
        }
    }

    #[test]
    fn old_protocol_versions_require_an_upgrade() {
        for version in [0, -1] {
            let mut event = valid_event();
            event["protocolVersion"] = json!(version);
            let rejection = reject(&event);
            assert_eq!(rejection.http_status(), HTTP_UPGRADE_REQUIRED);
            assert_eq!(rejection.error_code(), "upgrade_required");
            assert_eq!(
                rejection,
                HookEventRejection::UpgradeRequired {
                    supported_protocol: PROTOCOL_VERSION,
                    min_protocol: MIN_PROTOCOL_VERSION,
                }
            );
        }
    }

    #[test]
    fn newer_protocol_versions_are_accepted_as_downgraded() {
        let mut event = valid_event();
        event["protocolVersion"] = json!(PROTOCOL_VERSION + 1);
        let accepted = accept(&event).expect("newer event");
        assert_eq!(accepted.http_status(), 200);
        assert_eq!(
            accepted.disposition,
            AgentEventDisposition::AcceptedDowngraded {
                supported_protocol: PROTOCOL_VERSION
            }
        );
    }

    #[test]
    fn missing_and_fractional_protocol_versions_are_refused() {
        let mut event = valid_event();
        event
            .as_object_mut()
            .expect("object")
            .remove("protocolVersion");
        let rejection = reject(&event);
        assert_eq!(rejection.http_status(), 400);
        assert_eq!(rejection.error_code(), "invalid_envelope");

        let mut event = valid_event();
        event["protocolVersion"] = json!(1.5);
        let rejection = reject(&event);
        assert_eq!(rejection.http_status(), 400);

        let mut event = valid_event();
        event["protocolVersion"] = json!("1");
        let rejection = reject(&event);
        assert_eq!(rejection.http_status(), 400);
    }

    #[test]
    fn unknown_intents_are_refused() {
        let mut event = valid_event();
        event["intent"] = json!("session.unknown");
        let rejection = reject(&event);
        assert_eq!(rejection.http_status(), 400);
        assert_eq!(rejection.error_code(), "invalid_envelope");
        assert!(
            rejection.issues().iter().any(|issue| !issue.is_empty()),
            "{rejection}"
        );
    }

    #[test]
    fn timestamps_must_be_non_negative_integers() {
        for ts in [json!(-1), json!(1.5)] {
            let mut event = valid_event();
            event["ts"] = ts;
            let rejection = reject(&event);
            assert_eq!(rejection.http_status(), 400);
        }

        let mut event = valid_event();
        event["ts"] = json!(1.0);
        assert!(accept(&event).is_ok());

        let mut event = valid_event();
        event["ts"] = json!(MAX_SAFE_INTEGER);
        assert!(accept(&event).is_ok());

        let mut event = valid_event();
        event["ts"] = json!(MAX_SAFE_INTEGER as u64 + 1);
        assert_eq!(reject(&event).http_status(), 400);
    }

    #[test]
    fn accepts_integral_exponents_and_rejects_unsafe_protocol_versions() {
        let raw = valid_event()
            .to_string()
            .replace("\"protocolVersion\":1,", "\"protocolVersion\":1e3,")
            .replace("\"ts\":1700000000000,", "\"ts\":1.7e12,");
        let accepted = HookCoordinator::new()
            .accept(raw.as_bytes())
            .expect("integral exponent values are valid safe integers");
        assert_eq!(accepted.envelope.protocol_version, 1000);
        assert_eq!(accepted.envelope.ts, 1_700_000_000_000);
        assert_eq!(accepted.http_status(), 200);

        let raw = valid_event().to_string().replace(
            "\"protocolVersion\":1,",
            "\"protocolVersion\":9007199254740992,",
        );
        assert_eq!(
            HookCoordinator::new()
                .accept(raw.as_bytes())
                .expect_err("unsafe protocol versions are not JS integers")
                .http_status(),
            400
        );
    }

    #[test]
    fn malformed_and_oversized_bodies_are_refused_before_schema_parsing() {
        let rejection = HookCoordinator::new()
            .accept(b"{not json")
            .expect_err("malformed JSON");
        assert_eq!(rejection.http_status(), 400);
        assert_eq!(rejection.error_code(), "invalid_json");

        let body = vec![b' '; MAX_BODY_BYTES + 1];
        let rejection = HookCoordinator::new()
            .accept(&body)
            .expect_err("oversized body");
        assert_eq!(rejection.http_status(), 413);
        assert_eq!(rejection.error_code(), "payload_too_large");
        assert_eq!(
            rejection,
            HookEventRejection::PayloadTooLarge {
                limit: MAX_BODY_BYTES
            }
        );
    }

    #[test]
    fn optional_fields_default_and_extra_is_preserved() {
        let mut event = valid_event();
        let object = event.as_object_mut().expect("object");
        object.remove("sessionId");
        object.remove("extra");
        let accepted = accept(&event).expect("valid event");
        assert_eq!(accepted.envelope.session_id, None);
        assert_eq!(accepted.envelope.extra, None);

        let serialized = serde_json::to_value(&accepted.envelope).expect("serialize");
        assert_eq!(serialized["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(serialized["agentKind"], "claude");
        assert_eq!(serialized["pluginVersion"], "1.2.3");
        assert_eq!(serialized["threadId"], "thread-1");
        assert_eq!(serialized["intent"], "session.turn_started");
        assert!(serialized.get("sessionId").is_none());
        assert!(serialized.get("extra").is_none());

        event["extra"] = json!({ "diagnostic": { "nested": [1, 2, 3] } });
        let accepted = accept(&event).expect("valid event");
        let extra = accepted.envelope.extra.expect("extra");
        assert_eq!(extra["diagnostic"]["nested"][1], 2);

        event["extra"] = json!(["array is not a record"]);
        assert_eq!(reject(&event).http_status(), 400);
    }

    #[test]
    fn unknown_top_level_fields_are_stripped() {
        let mut event = valid_event();
        event["futureField"] = json!({ "anything": true });
        let accepted = accept(&event).expect("valid event");
        let serialized = serde_json::to_value(&accepted.envelope).expect("serialize");
        assert!(serialized.get("futureField").is_none());
    }

    #[test]
    fn status_and_attention_wire_spellings_match_the_renderer_contract() {
        assert_eq!(
            serde_json::to_value(ThreadStatus::NeedsApproval).expect("status"),
            json!("needs_approval")
        );
        assert_eq!(
            serde_json::to_value(ThreadStatus::Error).expect("status"),
            json!("error")
        );
        assert_eq!(
            serde_json::to_value(ThreadAttention::None).expect("attention"),
            json!("none")
        );
        assert_eq!(
            serde_json::to_value(ThreadAttention::NeedsReply).expect("attention"),
            json!("needs_reply")
        );
        assert_eq!(ThreadStatus::NeedsReply.as_str(), "needs_reply");
        assert_eq!(ThreadAttention::Error.as_str(), "error");
    }
}
