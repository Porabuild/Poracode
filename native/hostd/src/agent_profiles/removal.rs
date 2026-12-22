//! What leaves the settings with a removed profile.
//! Mirrors `src/shared/agentInstanceSettings.ts`.

use std::collections::HashSet;

use serde_json::{Map, Value};

use super::{ProfileDriver, profile_driver};

/// Fields keyed by agent kind.
const KIND_KEYED_FIELDS: [&str; 4] = [
    "providerConfigs",
    "providerModelPreferences",
    "agentSettings",
    "lastPresentationModeByAgent",
];

pub(crate) fn saved_instances(settings: &Map<String, Value>) -> Map<String, Value> {
    settings
        .get("agentInstances")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// The changed settings fields after removing `instance_id`.
pub(crate) fn remove_instance_settings(
    settings: &Map<String, Value>,
    instance_id: &str,
    driver: &ProfileDriver,
) -> Map<String, Value> {
    let mut instances = saved_instances(settings);
    instances.remove(instance_id);
    let kinds: HashSet<String> = driver.owned_kinds(instance_id).into_iter().collect();
    let mut visibility: HashSet<String> = driver.visibility_keys(instance_id).into_iter().collect();
    // A profile id can end in a variant suffix, so a survivor may spell the
    // same key: keep its choices.
    for (id, instance) in &instances {
        if let Some(driver) = instance["driver"].as_str().and_then(profile_driver) {
            for key in driver.visibility_keys(id) {
                visibility.remove(&key);
            }
        }
    }
    let removed = |value: &Value| value.as_str().is_some_and(|kind| kinds.contains(kind));
    let retain_keys = |value: &mut Value, keys: &HashSet<String>| {
        if let Some(map) = value.as_object_mut() {
            map.retain(|key, _| !keys.contains(key));
        }
    };
    let mut patch = Map::new();
    for (field, value) in settings {
        let mut next = value.clone();
        match field.as_str() {
            "hiddenModels" => retain_keys(&mut next, &visibility),
            "machineSettings" => {
                for entry in next.as_object_mut().into_iter().flat_map(Map::values_mut) {
                    if let Some(hidden) = entry.get_mut("hiddenModels") {
                        retain_keys(hidden, &visibility);
                    }
                }
            }
            "disabledAgents" | "providerOrder" => {
                if let Some(items) = next.as_array_mut() {
                    items.retain(|item| !removed(item));
                }
            }
            "favoriteModels" | "recentModels" => {
                if let Some(items) = next.as_array_mut() {
                    items.retain(|item| !removed(&item["agentKind"]));
                }
            }
            field if KIND_KEYED_FIELDS.contains(&field) => retain_keys(&mut next, &kinds),
            _ => continue,
        }
        if next != *value {
            patch.insert(field.clone(), next);
        }
    }
    patch.insert("agentInstances".to_owned(), Value::Object(instances));
    patch
}
