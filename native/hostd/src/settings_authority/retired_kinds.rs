//! Settings written under a provider kind that no longer exists move to its
//! successor as they are read. The next write then drops the old keys, so a
//! value the user deletes under the successor cannot come back from them.

use std::collections::HashSet;

use serde_json::{Map, Value};

use super::{SETTINGS_LIST_FIELDS, settings_list_entry_id};
use crate::native_supervisor::detection::providers::{RETIRED_SETTINGS_KINDS, RetiredSettingsKind};

/// Lists where the old kind switched off only what was retired, not the
/// successor, so its entry is dropped instead of renamed.
const SWITCHED_OFF_LISTS: [&str; 2] = ["disabledAgents", "crossagentPausedProviders"];
const MODEL_ID_LISTS: [&str; 2] = ["hiddenModels", "crossagentHiddenModels"];
/// Fields whose nested objects name a provider in `agentKind`.
const AGENT_ENTRY_FIELDS: [&str; 14] = [
    "favoriteModels",
    "recentModels",
    "agentSelectionUsage",
    "crossagentSelectionUsage",
    "crossagentRoutingOverrides",
    "crews",
    "wslCrews",
    "commitGenSelection",
    "titleGenSelection",
    "conflictResolverSelection",
    "experimentJudgeSelection",
    "wslCommitGenSelection",
    "wslTitleGenSelection",
    "wslConflictResolverSelection",
];
const PROVIDER_FIELDS: [&str; 7] = [
    "commitGenProvider",
    "titleGenProvider",
    "conflictResolverProvider",
    "experimentJudgeProvider",
    "wslCommitGenProvider",
    "wslTitleGenProvider",
    "wslConflictResolverProvider",
];

pub(super) fn adopt(raw: &mut Map<String, Value>) {
    for retired in RETIRED_SETTINGS_KINDS {
        let named = raw.iter().any(|(key, value)| {
            key == retired.kind || names(value, retired.kind) || names(value, retired.registry_id)
        });
        if named {
            adopt_kind(raw, retired);
        }
    }
}

fn names(value: &Value, needle: &str) -> bool {
    match value {
        Value::String(text) => text == needle,
        Value::Array(items) => items.iter().any(|item| names(item, needle)),
        Value::Object(map) => map.iter().any(|(key, value)| {
            key == needle
                || key
                    .strip_prefix(needle)
                    .is_some_and(|rest| rest.starts_with(':'))
                || names(value, needle)
        }),
        _ => false,
    }
}

fn adopt_kind(raw: &mut Map<String, Value>, retired: &RetiredSettingsKind) {
    // The retired install and its registration are not carried over.
    for field in ["acpRegistryInstalledAgents", "agentInstances"] {
        if let Some(map) = raw.get_mut(field).and_then(Value::as_object_mut) {
            map.remove(retired.registry_id);
        }
    }
    if let Some(list) = raw
        .get_mut("acpRegistryAutoInstallOptOuts")
        .and_then(Value::as_array_mut)
    {
        list.retain(|entry| entry != retired.registry_id);
    }

    adopt_scope(raw, retired);
    if let Some(machines) = raw
        .get_mut("machineSettings")
        .and_then(Value::as_object_mut)
    {
        for machine in machines.values_mut().filter_map(Value::as_object_mut) {
            adopt_scope(machine, retired);
        }
    }

    if let Some(support) = raw
        .get_mut("agentHookSupport")
        .and_then(Value::as_object_mut)
    {
        let old: Vec<String> = support
            .keys()
            .filter(|key| {
                key.strip_prefix(retired.kind)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
            })
            .cloned()
            .collect();
        for key in old {
            if let Some(value) = support.remove(&key) {
                let next = format!("{}{}", retired.successor, &key[retired.kind.len()..]);
                support.entry(next).or_insert(value);
            }
        }
    }

    for field in AGENT_ENTRY_FIELDS {
        if let Some(value) = raw.get_mut(field) {
            rename_entries(value, retired);
        }
    }
    for field in PROVIDER_FIELDS {
        if let Some(value) = raw.get_mut(field)
            && value == retired.kind
        {
            *value = Value::from(retired.successor);
        }
    }

    // A renamed entry can now share the successor entry's identity.
    for field in SETTINGS_LIST_FIELDS {
        if let Some(items) = raw.get_mut(field).and_then(Value::as_array_mut) {
            let mut seen = HashSet::new();
            items.retain(|item| {
                settings_list_entry_id(field, item)
                    .map(|id| seen.insert(id))
                    .unwrap_or(true)
            });
        }
    }
}

/// The per-provider keys the global document and each machine entry share.
fn adopt_scope(scope: &mut Map<String, Value>, retired: &RetiredSettingsKind) {
    for field in SWITCHED_OFF_LISTS {
        if let Some(list) = scope.get_mut(field).and_then(Value::as_array_mut) {
            list.retain(|entry| entry != retired.kind);
        }
    }
    if let Some(order) = scope.get_mut("providerOrder").and_then(Value::as_array_mut) {
        for entry in order.iter_mut().filter(|entry| *entry == retired.kind) {
            *entry = Value::from(retired.successor);
        }
        unique(order);
    }
    for field in MODEL_ID_LISTS {
        move_key(scope, field, retired, |mut legacy, current| {
            if let Some(ids) = legacy.as_array_mut() {
                for id in ids.iter_mut() {
                    if let Some(model) = id.as_str() {
                        *id = Value::from((retired.normalize_model)(model, None).0);
                    }
                }
                if let Some(Value::Array(current)) = current {
                    ids.extend(current);
                }
                unique(ids);
            }
            legacy
        });
    }
    move_key(scope, "providerConfigs", retired, |mut legacy, current| {
        if let Some(config) = legacy.as_object_mut() {
            normalize_model(config, "model", retired);
        }
        merge(legacy, current)
    });
    move_key(
        scope,
        "providerModelPreferences",
        retired,
        |legacy, current| {
            let renamed = match legacy {
                Value::Object(models) => Value::Object(
                    models
                        .into_iter()
                        .map(|(model, preference)| {
                            ((retired.normalize_model)(&model, None).0, preference)
                        })
                        .collect(),
                ),
                other => other,
            };
            merge(renamed, current)
        },
    );
    move_key(scope, "agentSettings", retired, merge);
    move_key(
        scope,
        "lastPresentationModeByAgent",
        retired,
        |legacy, current| current.unwrap_or(legacy),
    );
}

fn move_key(
    scope: &mut Map<String, Value>,
    field: &str,
    retired: &RetiredSettingsKind,
    combine: impl FnOnce(Value, Option<Value>) -> Value,
) {
    let Some(map) = scope.get_mut(field).and_then(Value::as_object_mut) else {
        return;
    };
    if let Some(legacy) = map.remove(retired.kind) {
        let current = map.remove(retired.successor);
        map.insert(retired.successor.to_owned(), combine(legacy, current));
    }
}

/// The successor's own values win over the retired kind's.
fn merge(legacy: Value, current: Option<Value>) -> Value {
    match (legacy, current) {
        (Value::Object(mut legacy), Some(Value::Object(current))) => {
            legacy.extend(current);
            Value::Object(legacy)
        }
        (legacy, current) => current.unwrap_or(legacy),
    }
}

fn unique(items: &mut Vec<Value>) {
    let mut seen = HashSet::new();
    items.retain(|item| seen.insert(item.to_string()));
}

fn rename_entries(value: &mut Value, retired: &RetiredSettingsKind) {
    match value {
        Value::Array(items) => {
            for item in items {
                rename_entries(item, retired);
            }
        }
        Value::Object(entry) => {
            if entry
                .get("agentKind")
                .is_some_and(|kind| kind == retired.kind)
            {
                entry.insert("agentKind".to_owned(), Value::from(retired.successor));
                normalize_model(entry, "modelId", retired);
                normalize_model(entry, "model", retired);
            }
            for child in entry.values_mut() {
                rename_entries(child, retired);
            }
        }
        _ => {}
    }
}

fn normalize_model(entry: &mut Map<String, Value>, key: &str, retired: &RetiredSettingsKind) {
    let Some(model) = entry.get(key).and_then(Value::as_str) else {
        return;
    };
    let effort = entry.get("effort").and_then(Value::as_str);
    let (model, effort) = (retired.normalize_model)(model, effort);
    entry.insert(key.to_owned(), Value::from(model));
    if let Some(effort) = effort {
        entry.insert("effort".to_owned(), Value::from(effort));
    }
}
