//! Routes the user pinned to task tags, and the agents a lead chose by name.
//! Both live in shared settings, so ranking and the settings screen see them.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use super::crossagent_spawn::check_selection;
use crate::events::EventBus;
use crate::settings_authority::{
    SettingsAuthority, SettingsAuthorityError, SettingsSubject, normalize_crossagent_tags,
    settings_list_entry_id,
};

const OVERRIDES: &str = "crossagentRoutingOverrides";
const USAGE: &str = "crossagentSelectionUsage";
/// The limits of the stored format.
const MAX_OVERRIDES: usize = 100;
const MAX_USAGE: usize = 100;
const MAX_VALUE: usize = 256;
const MAX_FALLBACKS: usize = 3;
const UNAVAILABLE: &str = "Manual routing preferences are unavailable";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

#[derive(Clone, Copy)]
pub(crate) struct Preferences<'a> {
    pub(crate) settings: Option<&'a SettingsAuthority>,
    pub(crate) events: &'a EventBus,
}

/// One selection in its stored form, with only what the call named.
fn stored(options: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    let mut entry = Map::new();
    for (from, to, max) in [
        ("provider", "agentKind", MAX_VALUE),
        ("runtimeVariant", "runtimeVariant", 64),
        ("model", "modelId", MAX_VALUE),
        ("reasoning", "effort", MAX_VALUE),
    ] {
        if let Some(value) = options
            .get(from)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            if value.len() > max {
                return Err(format!("Invalid routing preference: {to}: too long"));
            }
            entry.insert(to.into(), json!(value));
        }
    }
    if let Some(fast) = options.get("fast").and_then(Value::as_bool) {
        entry.insert("fast".into(), json!(fast));
    }
    Ok(entry)
}

impl Preferences<'_> {
    /// The stored list of `field`, and the revision a write must still match.
    fn read(&self, field: &str) -> Result<(Vec<Value>, String), String> {
        let settings = self.settings.ok_or(UNAVAILABLE)?;
        let state = settings
            .read_subject(&SettingsSubject::Field {
                field: field.to_owned(),
            })
            .map_err(|error| error.to_string())?;
        let list = state
            .value
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default();
        Ok((list, state.revision))
    }

    fn rewrite(
        &self,
        field: &str,
        change: impl Fn(Vec<Value>) -> Vec<Value>,
    ) -> Result<(), String> {
        let settings = self.settings.ok_or(UNAVAILABLE)?;
        let mut attempts = 0;
        loop {
            let (list, revision) = self.read(field)?;
            let subject = SettingsSubject::Field {
                field: field.to_owned(),
            };
            let value = Some(Value::Array(change(list)));
            match settings.update_subject(subject, value, Some(&revision), false) {
                Ok(committed) => {
                    committed.publish_to(self.events);
                    return Ok(());
                }
                // Someone else wrote in between; apply the change to theirs.
                Err(SettingsAuthorityError::Conflict { .. }) if attempts < 3 => attempts += 1,
                Err(error) => return Err(error.to_string()),
            }
        }
    }

    pub(crate) fn list(&self) -> Result<Value, String> {
        Ok(Value::Array(self.read(OVERRIDES)?.0))
    }

    /// Pin a route to a task-tag set, replacing the one those tags had.
    pub(crate) fn set(&self, args: &Value, catalog: &Value) -> Result<Value, String> {
        self.settings.ok_or(UNAVAILABLE)?;
        let options = args.as_object().ok_or("Invalid delegation options.")?;
        let tags = normalize_crossagent_tags(options.get("tags"));
        if tags.is_empty() {
            return Err("tags must contain at least one valid task tag".into());
        }
        if options
            .get("provider")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        {
            return Err("provider is required".into());
        }
        let mut fallbacks = None;
        if let Some(list) = options.get("fallbacks") {
            let list = list.as_array().ok_or("fallbacks must be an array")?;
            if list.len() > MAX_FALLBACKS {
                return Err("fallbacks supports at most 3 alternate selections".into());
            }
            let mut saved = Vec::with_capacity(list.len());
            for (index, fallback) in list.iter().enumerate() {
                let fallback = fallback
                    .as_object()
                    .ok_or_else(|| format!("fallbacks[{index}] must be an object"))?;
                let entry = stored(fallback)?;
                if !entry.contains_key("agentKind") {
                    return Err(format!("fallbacks[{index}].provider is required"));
                }
                if entry.contains_key("runtimeVariant") {
                    check_selection(fallback, catalog)?;
                }
                saved.push(Value::Object(entry));
            }
            fallbacks = Some(saved);
        }
        let retry = match options.get("retry_on") {
            None => None,
            Some(mode) => match mode.as_str() {
                Some(mode @ ("startup" | "any-failure")) => Some(mode),
                _ => return Err("retry_on must be startup or any-failure".into()),
            },
        };
        check_selection(options, catalog)?;
        let mut entry = stored(options)?;
        entry.insert("tags".into(), json!(tags));
        if let Some(fallbacks) = fallbacks {
            entry.insert("fallbacks".into(), Value::Array(fallbacks));
        }
        if let Some(retry) = retry {
            entry.insert("retryMode".into(), json!(retry));
        }
        entry.insert("updatedAt".into(), json!(now_ms()));
        let entry = Value::Object(entry);
        self.rewrite(OVERRIDES, |list| {
            std::iter::once(entry.clone())
                .chain(
                    list.into_iter()
                        .filter(|other| normalize_crossagent_tags(other.get("tags")) != tags),
                )
                .take(MAX_OVERRIDES)
                .collect()
        })?;
        Ok(json!({"status":"saved","override":entry}))
    }

    pub(crate) fn remove(&self, args: &Value) -> Result<Value, String> {
        self.settings.ok_or(UNAVAILABLE)?;
        let tags = normalize_crossagent_tags(args.get("tags"));
        if tags.is_empty() {
            return Err("tags must contain at least one valid task tag".into());
        }
        self.rewrite(OVERRIDES, |list| {
            list.into_iter()
                .filter(|other| normalize_crossagent_tags(other.get("tags")) != tags)
                .collect()
        })?;
        Ok(json!({"status":"removed","tags":tags}))
    }

    /// Count the agents a lead named, so ranking prefers them next time.
    pub(crate) fn remember(&self, selections: &[Value]) -> Result<(), String> {
        if selections.is_empty() || self.settings.is_none() {
            return Ok(());
        }
        let now = now_ms();
        self.rewrite(USAGE, |mut list| {
            for selection in selections {
                let key = settings_list_entry_id(USAGE, selection).ok();
                let index = list
                    .iter()
                    .position(|entry| settings_list_entry_id(USAGE, entry).ok() == key);
                let count = index
                    .map(|index| list.remove(index))
                    .and_then(|entry| entry["count"].as_u64())
                    .unwrap_or(0);
                let mut entry = selection.clone();
                entry["count"] = json!(count.saturating_add(1));
                entry["lastUsedAt"] = json!(now);
                list.insert(0, entry);
                list.truncate(MAX_USAGE);
            }
            list
        })
    }
}
