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

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

/// Latest agent-event envelope protocol version this build produces.
pub const PROTOCOL_VERSION: i64 = 1;

/// Oldest agent-event envelope protocol version this build accepts.
pub const MIN_PROTOCOL_VERSION: i64 = 1;

/// Largest accepted hook body, matching the ingress `MAX_BODY_BYTES`.
pub const MAX_BODY_BYTES: usize = 64 * 1024;

/// HTTP status for an envelope older than the supported window.
pub const HTTP_UPGRADE_REQUIRED: u16 = 426;

/// The closed vocabulary of state-changing intents.
///
/// Plugins translate native agent events into one of these; the supervisor
/// maps each to a [`AgentEventStateChange`]. Adding an intent requires a
/// protocol version bump so older supervisors reject it.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum AgentEventIntent {
    /// Proof-of-life bookkeeping; it does not transition state.
    #[serde(rename = "session.started")]
    Started,
    /// A turn began.
    #[serde(rename = "session.turn_started")]
    TurnStarted,
    /// The turn is paused waiting for an approval decision.
    #[serde(rename = "session.needs_approval")]
    NeedsApproval,
    /// The turn is paused waiting for a user reply.
    #[serde(rename = "session.needs_reply")]
    NeedsReply,
    /// The turn completed and the thread settled.
    #[serde(rename = "session.turn_finished")]
    TurnFinished,
    /// The turn failed.
    #[serde(rename = "session.turn_errored")]
    TurnErrored,
}

impl AgentEventIntent {
    /// Every intent in the closed vocabulary.
    pub const ALL: [Self; 6] = [
        Self::Started,
        Self::TurnStarted,
        Self::NeedsApproval,
        Self::NeedsReply,
        Self::TurnFinished,
        Self::TurnErrored,
    ];

    /// Wire spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Started => "session.started",
            Self::TurnStarted => "session.turn_started",
            Self::NeedsApproval => "session.needs_approval",
            Self::NeedsReply => "session.needs_reply",
            Self::TurnFinished => "session.turn_finished",
            Self::TurnErrored => "session.turn_errored",
        }
    }
}

/// Normalized thread status, mirroring the renderer `ThreadStatus` union.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadStatus {
    /// No session is running.
    Inactive,
    /// A session is starting.
    Launching,
    /// The agent is working.
    Working,
    /// The agent finished a turn and is waiting for input.
    Idle,
    /// The thread finished successfully.
    Finished,
    /// The agent is waiting for an approval decision.
    NeedsApproval,
    /// The agent is waiting for a reply.
    NeedsReply,
    /// The agent failed.
    Error,
}

impl ThreadStatus {
    /// Wire spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Inactive => "inactive",
            Self::Launching => "launching",
            Self::Working => "working",
            Self::Idle => "idle",
            Self::Finished => "finished",
            Self::NeedsApproval => "needs_approval",
            Self::NeedsReply => "needs_reply",
            Self::Error => "error",
        }
    }
}

/// Normalized attention state, mirroring the renderer `ThreadAttention`
/// union.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadAttention {
    /// Nothing needs the user's attention.
    None,
    /// The agent is working.
    Working,
    /// An approval decision is required.
    NeedsApproval,
    /// A reply is required.
    NeedsReply,
    /// The agent failed.
    Error,
}

impl ThreadAttention {
    /// Wire spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Working => "working",
            Self::NeedsApproval => "needs_approval",
            Self::NeedsReply => "needs_reply",
            Self::Error => "error",
        }
    }
}

/// The state transition one intent applies.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AgentEventStateChange {
    /// New thread status.
    pub status: ThreadStatus,
    /// New thread attention.
    pub attention: ThreadAttention,
}

/// Map an intent onto the shared state table.
///
/// `session.started` is bookkeeping only and returns `None`.
pub const fn intent_to_state(intent: AgentEventIntent) -> Option<AgentEventStateChange> {
    match intent {
        AgentEventIntent::Started => None,
        AgentEventIntent::TurnStarted => Some(AgentEventStateChange {
            status: ThreadStatus::Working,
            attention: ThreadAttention::Working,
        }),
        AgentEventIntent::NeedsApproval => Some(AgentEventStateChange {
            status: ThreadStatus::NeedsApproval,
            attention: ThreadAttention::NeedsApproval,
        }),
        AgentEventIntent::NeedsReply => Some(AgentEventStateChange {
            status: ThreadStatus::NeedsReply,
            attention: ThreadAttention::NeedsReply,
        }),
        AgentEventIntent::TurnFinished => Some(AgentEventStateChange {
            status: ThreadStatus::Idle,
            attention: ThreadAttention::None,
        }),
        AgentEventIntent::TurnErrored => Some(AgentEventStateChange {
            status: ThreadStatus::Error,
            attention: ThreadAttention::Error,
        }),
    }
}

/// The universal envelope POSTed by every CLI hook plugin.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventEnvelope {
    /// Envelope protocol version.
    #[serde(deserialize_with = "deserialize_i64_integral")]
    pub protocol_version: i64,
    /// Provider kind, validated as non-empty but never branched on.
    pub agent_kind: String,
    /// Installed plugin version.
    pub plugin_version: String,
    /// Agent-native session id, used when `thread_id` is absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Owning thread id, the primary routing key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// Event timestamp in milliseconds since the Unix epoch.
    #[serde(deserialize_with = "deserialize_u64_integral")]
    pub ts: u64,
    /// State-changing intent.
    pub intent: AgentEventIntent,
    /// Free-form provider diagnostics; never interpreted for state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<Map<String, Value>>,
}

impl AgentEventEnvelope {
    /// The routing identity: `threadId` first, `sessionId` fallback.
    ///
    /// Returns `None` only for an envelope built outside [`HookCoordinator`]
    /// without either identity; accepted envelopes always return `Some`.
    pub fn routing_key(&self) -> Option<RoutingKey<'_>> {
        if let Some(thread_id) = self.thread_id.as_deref() {
            return Some(RoutingKey::Thread(thread_id));
        }
        self.session_id.as_deref().map(RoutingKey::Session)
    }
}

/// Which identity a hook event routes by.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RoutingKey<'a> {
    /// The primary, PTY-provided thread id.
    Thread(&'a str),
    /// The fallback, agent-native session id.
    Session(&'a str),
}

/// How an accepted envelope should be acknowledged.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AgentEventDisposition {
    /// Version inside the supported window: reply `202 Accepted`.
    Accepted,
    /// Version newer than this build: reply `200 OK` with `downgraded`.
    AcceptedDowngraded {
        /// Version this build understands.
        supported_protocol: i64,
    },
}

impl AgentEventDisposition {
    /// HTTP status for the ingress response.
    pub const fn http_status(self) -> u16 {
        match self {
            Self::Accepted => 202,
            Self::AcceptedDowngraded { .. } => 200,
        }
    }
}

/// A validated envelope plus its acknowledgement disposition.
#[derive(Clone, Debug, PartialEq)]
pub struct ValidatedAgentEvent {
    /// The validated envelope.
    pub envelope: AgentEventEnvelope,
    /// How the ingress should acknowledge it.
    pub disposition: AgentEventDisposition,
}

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

/// Why a hook event was refused.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HookEventRejection {
    /// The body exceeds [`MAX_BODY_BYTES`]; reply 413.
    PayloadTooLarge {
        /// Configured body limit.
        limit: usize,
    },
    /// The body is not JSON; reply 400.
    InvalidJson {
        /// JSON parser message.
        message: String,
    },
    /// The envelope is older than the supported protocol window; reply 426.
    UpgradeRequired {
        /// Latest protocol this build produces.
        supported_protocol: i64,
        /// Oldest protocol this build accepts.
        min_protocol: i64,
    },
    /// The envelope does not match the contract; reply 400.
    InvalidEnvelope {
        /// Up to [`MAX_REPORTED_ISSUES`] concrete violations.
        issues: Vec<String>,
    },
}

/// Maximum number of envelope issues reported, matching the ingress.
pub const MAX_REPORTED_ISSUES: usize = 5;

impl HookEventRejection {
    /// HTTP status for the ingress response.
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::PayloadTooLarge { .. } => 413,
            Self::InvalidJson { .. } | Self::InvalidEnvelope { .. } => 400,
            Self::UpgradeRequired { .. } => HTTP_UPGRADE_REQUIRED,
        }
    }

    /// Stable ingress error code.
    pub const fn error_code(&self) -> &'static str {
        match self {
            Self::PayloadTooLarge { .. } => "payload_too_large",
            Self::InvalidJson { .. } => "invalid_json",
            Self::UpgradeRequired { .. } => "upgrade_required",
            Self::InvalidEnvelope { .. } => "invalid_envelope",
        }
    }

    /// The concrete envelope violations, when the envelope shape was wrong.
    pub fn issues(&self) -> &[String] {
        match self {
            Self::InvalidEnvelope { issues } => issues,
            _ => &[],
        }
    }
}

impl fmt::Display for HookEventRejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PayloadTooLarge { limit } => {
                write!(f, "agent-event body exceeds {limit} bytes")
            }
            Self::InvalidJson { message } => {
                write!(f, "invalid agent-event JSON: {message}")
            }
            Self::UpgradeRequired {
                supported_protocol,
                min_protocol,
            } => write!(
                f,
                "agent-event protocol is older than {min_protocol}; supported protocol is {supported_protocol}"
            ),
            Self::InvalidEnvelope { issues } => {
                write!(f, "invalid agent-event envelope: {}", issues.join("; "))
            }
        }
    }
}

impl std::error::Error for HookEventRejection {}

/// Validate one hook body exactly as the TypeScript ingress does.
pub fn validate_agent_event(body: &[u8]) -> Result<ValidatedAgentEvent, HookEventRejection> {
    if body.len() > MAX_BODY_BYTES {
        return Err(HookEventRejection::PayloadTooLarge {
            limit: MAX_BODY_BYTES,
        });
    }
    let value: Value =
        serde_json::from_slice(body).map_err(|error| HookEventRejection::InvalidJson {
            message: error.to_string(),
        })?;
    let object = value
        .as_object()
        .ok_or_else(|| HookEventRejection::InvalidEnvelope {
            issues: vec!["agent-event must be a JSON object".to_owned()],
        })?;

    // Zod `optional()` accepts an absent key but not an explicit null.
    for field in ["threadId", "sessionId", "extra"] {
        if matches!(object.get(field), Some(Value::Null)) {
            return Err(HookEventRejection::InvalidEnvelope {
                issues: vec![format!("{field} must not be null")],
            });
        }
    }

    // Cheap version pre-check, before the full schema runs, so an old plugin
    // gets the friendly 426 rather than a generic 400.
    if let Some(raw_version) = object.get("protocolVersion").and_then(Value::as_f64)
        && raw_version < MIN_PROTOCOL_VERSION as f64
    {
        return Err(HookEventRejection::UpgradeRequired {
            supported_protocol: PROTOCOL_VERSION,
            min_protocol: MIN_PROTOCOL_VERSION,
        });
    }

    let envelope: AgentEventEnvelope =
        serde_json::from_value(value).map_err(|error| HookEventRejection::InvalidEnvelope {
            issues: vec![error.to_string()],
        })?;
    envelope.validate()?;
    let disposition = if envelope.protocol_version > PROTOCOL_VERSION {
        AgentEventDisposition::AcceptedDowngraded {
            supported_protocol: PROTOCOL_VERSION,
        }
    } else {
        AgentEventDisposition::Accepted
    };
    Ok(ValidatedAgentEvent {
        envelope,
        disposition,
    })
}

impl AgentEventEnvelope {
    fn validate(&self) -> Result<(), HookEventRejection> {
        let mut issues = Vec::new();
        if self.agent_kind.is_empty() {
            issues.push("agentKind must not be empty".to_owned());
        }
        if self.plugin_version.is_empty() {
            issues.push("pluginVersion must not be empty".to_owned());
        }
        if let Some(thread_id) = &self.thread_id
            && thread_id.is_empty()
        {
            issues.push("threadId must not be empty".to_owned());
        }
        if let Some(session_id) = &self.session_id
            && session_id.is_empty()
        {
            issues.push("sessionId must not be empty".to_owned());
        }
        if self.thread_id.is_none() && self.session_id.is_none() {
            issues.push("agent-event requires threadId or sessionId for routing".to_owned());
        }
        if self.protocol_version < MIN_PROTOCOL_VERSION {
            return Err(HookEventRejection::UpgradeRequired {
                supported_protocol: PROTOCOL_VERSION,
                min_protocol: MIN_PROTOCOL_VERSION,
            });
        }
        if issues.is_empty() {
            Ok(())
        } else {
            issues.truncate(MAX_REPORTED_ISSUES);
            Err(HookEventRejection::InvalidEnvelope { issues })
        }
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

fn deserialize_i64_integral<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let number = serde_json::Number::deserialize(deserializer)?;
    if let Some(value) = number.as_i64() {
        return Ok(value);
    }
    if let Some(value) = number.as_u64() {
        return i64::try_from(value)
            .map_err(|_| serde::de::Error::custom("integer is out of range"));
    }
    if let Some(value) = number.as_f64()
        && value.is_finite()
        && value.fract() == 0.0
        && (i64::MIN as f64..9_223_372_036_854_775_808.0).contains(&value)
    {
        return Ok(value as i64);
    }
    Err(serde::de::Error::custom("expected an integer number"))
}

fn deserialize_u64_integral<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let number = serde_json::Number::deserialize(deserializer)?;
    if let Some(value) = number.as_u64() {
        return Ok(value);
    }
    if let Some(value) = number.as_i64() {
        return u64::try_from(value)
            .map_err(|_| serde::de::Error::custom("timestamp must be non-negative"));
    }
    if let Some(value) = number.as_f64()
        && value.is_finite()
        && value.fract() == 0.0
        && (0.0..18_446_744_073_709_551_616.0).contains(&value)
    {
        return Ok(value as u64);
    }
    Err(serde::de::Error::custom(
        "expected a non-negative integer number",
    ))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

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
            rejection
                .issues()
                .iter()
                .any(|issue| issue.contains("unknown variant")),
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
