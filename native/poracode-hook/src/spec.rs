//! Declarative provider hook mapping spec.
//!
//! Each provider folder ships a `hook-spec.json` next to the staged
//! `poracode-hook` binary. The spec carries the whole provider mapping that
//! used to live in `forward.mjs`: event aliases, payload-conditional intent
//! rules, extra field extraction, session id paths, and static stdout.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Map, Value};

/// A provider's declarative forwarder spec.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookSpec {
    /// Default `agentKind` used when `PORACODE_AGENT_KIND` is unset.
    #[serde(default)]
    pub agent_kind: String,
    /// Provider plugin semver, emitted as `pluginVersion`.
    #[serde(default)]
    pub plugin_version: String,
    /// Payload path that overrides the argv event name (e.g. `hook_event_name`).
    #[serde(default)]
    pub event_source: Option<String>,
    /// `lowercase` normalizes the resolved event before rule matching.
    #[serde(default)]
    pub event_normalize: Option<String>,
    /// Payload paths probed in order for the agent session id.
    #[serde(default)]
    pub session_id: Vec<String>,
    /// Payload fields copied into `extra`.
    #[serde(default)]
    pub extra: Vec<ExtraField>,
    /// Ordered intent rules. The first matching rule wins.
    #[serde(default)]
    pub rules: Vec<Rule>,
    /// Static stdout per event; `*` applies to every event.
    #[serde(default)]
    pub stdout: BTreeMap<String, String>,
}

/// One extra-field extraction rule.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraField {
    /// Payload path to read. Dotted segments address nested objects.
    pub from: String,
    /// Envelope key to write.
    pub to: String,
    /// `string` (default), `number`, `boolean`, `object`, or `any`.
    #[serde(default)]
    pub kind: Option<String>,
    /// String truncation length, matching `copyStringExtra`'s `max`.
    #[serde(default)]
    pub max_length: Option<usize>,
}

/// One event -> intent mapping rule.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    /// Single native event name.
    #[serde(default)]
    pub event: Option<String>,
    /// Additional native event names for the same intent.
    #[serde(default)]
    pub events: Vec<String>,
    /// Poracode intent emitted when the rule matches.
    pub intent: String,
    /// When set, the rule matches only with `PORACODE_HOOK_DEBUG` on/off.
    #[serde(default)]
    pub debug: Option<bool>,
    /// Optional payload condition.
    #[serde(default)]
    pub when: Option<Condition>,
}

impl Rule {
    fn matches_event(&self, event: &str) -> bool {
        self.event.as_deref() == Some(event) || self.events.iter().any(|name| name == event)
    }
}

/// Recursive payload condition. A condition with `any`/`all` combines nested
/// conditions; otherwise it evaluates one `path`/`op`/`value` triple.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Condition {
    #[serde(default)]
    pub any: Option<Vec<Condition>>,
    #[serde(default)]
    pub all: Option<Vec<Condition>>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub op: Option<String>,
    #[serde(default)]
    pub value: Option<Value>,
    #[serde(default)]
    pub values: Option<Vec<Value>>,
}

impl Condition {
    /// Evaluate this condition against the parsed payload.
    #[must_use]
    pub fn evaluate(&self, payload: Option<&Value>) -> bool {
        if let Some(any) = &self.any {
            return any.iter().any(|condition| condition.evaluate(payload));
        }
        if let Some(all) = &self.all {
            return !all.is_empty() && all.iter().all(|condition| condition.evaluate(payload));
        }
        let (Some(path), Some(op)) = (self.path.as_deref(), self.op.as_deref()) else {
            return false;
        };
        let field = lookup(payload, path);
        match op {
            "exists" => field.is_some_and(|value| !value.is_null()),
            "truthy" => field.is_some_and(|value| matches!(value, Value::Bool(true))),
            "equals" => match (&self.value, field) {
                (Some(expected), Some(actual)) => expected == actual,
                _ => false,
            },
            "in" => match (&self.values, field) {
                (Some(expected), Some(actual)) => expected.iter().any(|value| value == actual),
                _ => false,
            },
            "includes" => {
                let Some(value) = self.value.as_ref().and_then(Value::as_str) else {
                    return false;
                };
                let Some(field) = field.and_then(Value::as_str) else {
                    return false;
                };
                field.to_lowercase().contains(&value.to_lowercase())
            }
            _ => false,
        }
    }
}

/// Resolve a dotted path against a JSON payload. An empty path addresses the
/// payload itself.
#[must_use]
pub fn lookup<'a>(payload: Option<&'a Value>, path: &str) -> Option<&'a Value> {
    let mut current = payload?;
    if path.is_empty() {
        return Some(current);
    }
    for segment in path.split('.') {
        current = current.as_object()?.get(segment)?;
    }
    Some(current)
}

impl HookSpec {
    /// Parse a spec document.
    pub fn from_json(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }

    /// Native event name after optional payload override and normalization.
    #[must_use]
    pub fn resolve_event(&self, argv_event: &str, payload: Option<&Value>) -> String {
        let mut name = self
            .event_source
            .as_deref()
            .and_then(|source| lookup(payload, source))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or(argv_event)
            .to_string();
        if self.event_normalize.as_deref() == Some("lowercase") {
            name = name.to_lowercase();
        }
        name
    }

    /// Map an event and payload to a Poracode intent, if a rule matches.
    #[must_use]
    pub fn intent_for(&self, event: &str, payload: Option<&Value>, debug: bool) -> Option<&str> {
        self.rules
            .iter()
            .find(|rule| {
                rule.matches_event(event)
                    && rule.debug.is_none_or(|required| required == debug)
                    && rule
                        .when
                        .as_ref()
                        .is_none_or(|condition| condition.evaluate(payload))
            })
            .map(|rule| rule.intent.as_str())
    }

    /// Agent session id from the first configured path holding a non-empty string.
    #[must_use]
    pub fn session_id_for<'a>(&self, payload: Option<&'a Value>) -> Option<&'a str> {
        self.session_id.iter().find_map(|path| {
            lookup(payload, path)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        })
    }

    /// Static stdout for an event. `*` is the fallback.
    #[must_use]
    pub fn stdout_for(&self, event: &str) -> Option<&str> {
        self.stdout
            .get(event)
            .or_else(|| self.stdout.get("*"))
            .map(String::as_str)
            .filter(|value| !value.is_empty())
    }

    /// Build the provider `extra` object: `agentNativeEvent` plus every
    /// configured extraction. Missing or wrongly typed fields are skipped.
    #[must_use]
    pub fn build_extra(&self, argv_event: &str, payload: Option<&Value>) -> Map<String, Value> {
        let mut extra = Map::new();
        extra.insert("agentNativeEvent".into(), Value::String(argv_event.into()));
        for field in &self.extra {
            let Some(value) = lookup(payload, &field.from) else {
                continue;
            };
            let extracted = match field.kind.as_deref().unwrap_or("string") {
                "number" => value
                    .as_i64()
                    .map(Value::from)
                    .or_else(|| value.as_u64().map(Value::from))
                    .or_else(|| {
                        value
                            .as_f64()
                            .and_then(serde_json::Number::from_f64)
                            .map(Value::Number)
                    }),
                "boolean" => value.as_bool().map(Value::Bool),
                "object" => value.is_object().then(|| value.clone()),
                "any" => Some(value.clone()),
                _ => value
                    .as_str()
                    .filter(|text| !text.is_empty())
                    .map(|text| Value::String(truncate(text, field.max_length))),
            };
            if let Some(extracted) = extracted {
                extra.insert(field.to.clone(), extracted);
            }
        }
        extra
    }
}

fn truncate(value: &str, max: Option<usize>) -> String {
    match max {
        Some(max) if value.chars().count() > max => {
            let mut truncated: String = value.chars().take(max).collect();
            truncated.push_str("...");
            truncated
        }
        _ => value.to_string(),
    }
}
