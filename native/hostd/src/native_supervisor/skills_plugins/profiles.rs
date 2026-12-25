//! The homes of saved provider profiles, so a `kind:profile` thread lists and
//! loads that account's skills and not the default account's.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

use super::super::providers::skill_support::{ProfileHome, skill_support};

/// A profile whose provider keeps skills in the profile's own home.
pub(super) struct SkillProfile {
    /// `driver:id`, as its threads name their agent.
    pub(super) kind: String,
    pub(super) label: String,
    /// The variables its launch sets that can move a skill folder.
    pub(super) variables: BTreeMap<String, String>,
}

pub(super) fn skill_profiles(data_root: &Path, instances: &Value) -> Vec<SkillProfile> {
    instances
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, instance)| instance["enabled"] != false)
        .filter_map(|(id, instance)| {
            let driver = instance["driver"].as_str()?;
            let home = skill_support(driver)?.profile_home?;
            // Sealed values are secrets, never folders.
            let plain = |name: &String, value: &Value| {
                let value = value.as_str().filter(|v| !v.starts_with("lc-safe:"))?;
                Some((name.clone(), value.to_owned()))
            };
            let mut variables: BTreeMap<String, String> = instance["environment"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(name, entry)| plain(name, &entry["value"]))
                .collect();
            variables.extend(
                instance["config"]["env"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter_map(|(name, value)| plain(name, value)),
            );
            variables.extend(
                home(&ProfileHome {
                    data_root,
                    id,
                    config: &instance["config"],
                })
                .map(|(name, value)| (name.to_owned(), value)),
            );
            Some(SkillProfile {
                kind: format!("{driver}:{id}"),
                label: instance["label"].as_str().unwrap_or(id).to_owned(),
                variables,
            })
        })
        .collect()
}
