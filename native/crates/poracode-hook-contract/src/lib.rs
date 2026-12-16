//! Shared, provider-neutral CLI hook envelope contract.
//!
//! Kept deliberately lightweight so both the host supervisor and the Linux
//! WSL ingress can validate the same wire shape without depending on either
//! executable's runtime stack.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::fmt;

/// Normalized thread status shared by hook producers and consumers.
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

/// Normalized user attention state shared by hook producers and consumers.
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

/// Status and attention update computed from a validated hook intent.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct AgentEventStateChange {
    /// New thread status.
    pub status: ThreadStatus,
    /// New thread attention.
    pub attention: ThreadAttention,
}

/// Map a provider-neutral intent to the shared thread state transition.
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

/// Latest agent-event envelope protocol version this build produces.
pub const PROTOCOL_VERSION: i64 = 1;
/// Oldest agent-event envelope protocol version this build accepts.
pub const MIN_PROTOCOL_VERSION: i64 = 1;
/// Largest accepted hook body.
pub const MAX_BODY_BYTES: usize = 64 * 1024;
/// JavaScript's largest exactly representable integer.
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
/// HTTP status for an envelope older than the supported window.
pub const HTTP_UPGRADE_REQUIRED: u16 = 426;
/// Maximum number of envelope issues reported.
pub const MAX_REPORTED_ISSUES: usize = 5;

/// Closed vocabulary of provider-neutral hook intents.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum AgentEventIntent {
    #[serde(rename = "session.started")]
    Started,
    #[serde(rename = "session.turn_started")]
    TurnStarted,
    #[serde(rename = "session.needs_approval")]
    NeedsApproval,
    #[serde(rename = "session.needs_reply")]
    NeedsReply,
    #[serde(rename = "session.turn_finished")]
    TurnFinished,
    #[serde(rename = "session.turn_errored")]
    TurnErrored,
}

impl AgentEventIntent {
    pub const ALL: [Self; 6] = [
        Self::Started,
        Self::TurnStarted,
        Self::NeedsApproval,
        Self::NeedsReply,
        Self::TurnFinished,
        Self::TurnErrored,
    ];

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

/// Validated hook event envelope.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventEnvelope {
    #[serde(deserialize_with = "deserialize_i64_integral")]
    pub protocol_version: i64,
    pub agent_kind: String,
    pub plugin_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(deserialize_with = "deserialize_u64_integral")]
    pub ts: u64,
    pub intent: AgentEventIntent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<Map<String, Value>>,
}

impl AgentEventEnvelope {
    /// Routing identity, preferring the owning thread over provider session.
    pub fn routing_key(&self) -> Option<RoutingKey<'_>> {
        if let Some(thread_id) = self.thread_id.as_deref() {
            return Some(RoutingKey::Thread(thread_id));
        }
        self.session_id.as_deref().map(RoutingKey::Session)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RoutingKey<'a> {
    Thread(&'a str),
    Session(&'a str),
}

/// How an accepted envelope should be acknowledged.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AgentEventDisposition {
    Accepted,
    AcceptedDowngraded { supported_protocol: i64 },
}

impl AgentEventDisposition {
    pub const fn http_status(self) -> u16 {
        match self {
            Self::Accepted => 202,
            Self::AcceptedDowngraded { .. } => 200,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ValidatedAgentEvent {
    pub envelope: AgentEventEnvelope,
    pub disposition: AgentEventDisposition,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HookEventRejection {
    PayloadTooLarge {
        limit: usize,
    },
    InvalidJson {
        message: String,
    },
    UpgradeRequired {
        supported_protocol: i64,
        min_protocol: i64,
    },
    InvalidEnvelope {
        issues: Vec<String>,
    },
}

impl HookEventRejection {
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::PayloadTooLarge { .. } => 413,
            Self::InvalidJson { .. } | Self::InvalidEnvelope { .. } => 400,
            Self::UpgradeRequired { .. } => HTTP_UPGRADE_REQUIRED,
        }
    }

    pub const fn error_code(&self) -> &'static str {
        match self {
            Self::PayloadTooLarge { .. } => "payload_too_large",
            Self::InvalidJson { .. } => "invalid_json",
            Self::UpgradeRequired { .. } => "upgrade_required",
            Self::InvalidEnvelope { .. } => "invalid_envelope",
        }
    }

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
            Self::PayloadTooLarge { limit } => write!(f, "agent-event body exceeds {limit} bytes"),
            Self::InvalidJson { message } => write!(f, "invalid agent-event JSON: {message}"),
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

/// Validate one hook body using this crate's current protocol version.
pub fn validate_agent_event(body: &[u8]) -> Result<ValidatedAgentEvent, HookEventRejection> {
    validate_agent_event_for_protocol(body, PROTOCOL_VERSION)
}

/// Validate a hook body against a caller's advertised supported version.
pub fn validate_agent_event_for_protocol(
    body: &[u8],
    supported_protocol: i64,
) -> Result<ValidatedAgentEvent, HookEventRejection> {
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

    // Zod optional fields reject explicit null but ignore unknown root keys.
    for field in ["threadId", "sessionId", "extra"] {
        if matches!(object.get(field), Some(Value::Null)) {
            return Err(HookEventRejection::InvalidEnvelope {
                issues: vec![format!("{field} must not be null")],
            });
        }
    }
    if let Some(raw_version) = object.get("protocolVersion").and_then(Value::as_f64)
        && raw_version < MIN_PROTOCOL_VERSION as f64
    {
        return Err(HookEventRejection::UpgradeRequired {
            supported_protocol,
            min_protocol: MIN_PROTOCOL_VERSION,
        });
    }

    let envelope: AgentEventEnvelope =
        serde_json::from_value(value).map_err(|_| HookEventRejection::InvalidEnvelope {
            issues: vec!["invalid agent-event envelope".to_owned()],
        })?;
    validate_envelope(&envelope, supported_protocol)?;
    let disposition = if envelope.protocol_version > supported_protocol {
        AgentEventDisposition::AcceptedDowngraded { supported_protocol }
    } else {
        AgentEventDisposition::Accepted
    };
    Ok(ValidatedAgentEvent {
        envelope,
        disposition,
    })
}

fn validate_envelope(
    envelope: &AgentEventEnvelope,
    supported_protocol: i64,
) -> Result<(), HookEventRejection> {
    let mut issues = Vec::new();
    if envelope.agent_kind.is_empty() {
        issues.push("agentKind must not be empty".to_owned());
    }
    if envelope.plugin_version.is_empty() {
        issues.push("pluginVersion must not be empty".to_owned());
    }
    if envelope.thread_id.as_ref().is_some_and(String::is_empty) {
        issues.push("threadId must not be empty".to_owned());
    }
    if envelope.session_id.as_ref().is_some_and(String::is_empty) {
        issues.push("sessionId must not be empty".to_owned());
    }
    if envelope.thread_id.is_none() && envelope.session_id.is_none() {
        issues.push("agent-event requires threadId or sessionId for routing".to_owned());
    }
    if envelope.protocol_version < MIN_PROTOCOL_VERSION {
        return Err(HookEventRejection::UpgradeRequired {
            supported_protocol,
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

fn deserialize_i64_integral<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let number = serde_json::Number::deserialize(deserializer)?;
    if let Some(value) = number.as_i64() {
        return safe_integer(value).ok_or_else(|| {
            serde::de::Error::custom("integer is outside JavaScript's safe integer range")
        });
    }
    if let Some(value) = number.as_u64() {
        let value = i64::try_from(value).map_err(|_| {
            serde::de::Error::custom("integer is outside JavaScript's safe integer range")
        })?;
        return safe_integer(value).ok_or_else(|| {
            serde::de::Error::custom("integer is outside JavaScript's safe integer range")
        });
    }
    if let Some(value) = number.as_f64()
        && value.is_finite()
        && value.fract() == 0.0
        && (-(MAX_SAFE_INTEGER as f64)..=MAX_SAFE_INTEGER as f64).contains(&value)
    {
        return Ok(value as i64);
    }
    Err(serde::de::Error::custom(
        "expected a JavaScript safe integer",
    ))
}

fn deserialize_u64_integral<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    let number = serde_json::Number::deserialize(deserializer)?;
    if let Some(value) = number.as_u64() {
        return if value <= MAX_SAFE_INTEGER as u64 {
            Ok(value)
        } else {
            Err(serde::de::Error::custom(
                "integer is outside JavaScript's safe integer range",
            ))
        };
    }
    if let Some(value) = number.as_i64() {
        return u64::try_from(value)
            .ok()
            .filter(|value| *value <= MAX_SAFE_INTEGER as u64)
            .ok_or_else(|| {
                serde::de::Error::custom("integer is outside JavaScript's safe integer range")
            });
    }
    if let Some(value) = number.as_f64()
        && value.is_finite()
        && value.fract() == 0.0
        && (0.0..=MAX_SAFE_INTEGER as f64).contains(&value)
    {
        return Ok(value as u64);
    }
    Err(serde::de::Error::custom(
        "expected a non-negative safe integer",
    ))
}

fn safe_integer(value: i64) -> Option<i64> {
    (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER)
        .contains(&value)
        .then_some(value)
}
