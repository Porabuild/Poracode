//! Native provider-usage ring layout computation mirroring
//! `packages/agents-usage/src/providers.ts` and
//! `src/supervisor/runtime/usageRingPresentation.ts`.

use serde_json::{Map, Value, json};

type RingPair = (Option<String>, Option<String>);
type CustomRingPicker = fn(&[Value], Option<&str>) -> Option<RingPair>;

#[derive(Clone, Copy)]
struct RingDescriptor {
    id: &'static str,
    outer: &'static [&'static str],
    inner: &'static [&'static str],
    legacy_ids: &'static [&'static str],
    custom_picker: Option<CustomRingPicker>,
}

const DESCRIPTORS: &[RingDescriptor] = &[
    RingDescriptor {
        id: "claude",
        outer: &["session-5h"],
        inner: &[
            "weekly",
            "monthly",
            "weekly-opus",
            "weekly-sonnet",
            "weekly-fable",
        ],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "codex",
        outer: &["session-5h"],
        inner: &["weekly", "monthly", "weekly-opus", "weekly-sonnet"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "copilot",
        outer: &[],
        inner: &[],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "grok",
        outer: &["weekly", "cursor-auto"],
        inner: &["cursor-api"],
        legacy_ids: &["cursor"],
        custom_picker: None,
    },
    RingDescriptor {
        id: "gemini",
        outer: &[],
        inner: &[],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "commandcode",
        outer: &["session-5h"],
        inner: &["weekly", "monthly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "muse",
        outer: &["session-5h"],
        inner: &["weekly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "factory",
        outer: &["session-5h"],
        inner: &["weekly", "monthly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "zai",
        outer: &["session-5h"],
        inner: &["weekly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "devin",
        outer: &["daily"],
        inner: &["weekly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "kimi",
        outer: &["session-5h"],
        inner: &["weekly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "qwen",
        outer: &["session-5h"],
        inner: &["weekly", "monthly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "qoder",
        outer: &[],
        inner: &[],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "antigravity",
        outer: &[],
        inner: &[],
        legacy_ids: &[],
        custom_picker: Some(super::collectors::cloud_and_cli::pick_antigravity_rings),
    },
    RingDescriptor {
        id: "opencode",
        outer: &["session-5h"],
        inner: &["weekly", "monthly"],
        legacy_ids: &[],
        custom_picker: None,
    },
    RingDescriptor {
        id: "fx",
        outer: &["session-5h"],
        inner: &["weekly", "monthly", "daily"],
        legacy_ids: &[],
        custom_picker: None,
    },
];

fn find_descriptor(provider_id: &str) -> Option<&'static RingDescriptor> {
    let base = provider_id.split(':').next().unwrap_or("");
    DESCRIPTORS
        .iter()
        .find(|d| d.id == provider_id)
        .or_else(|| {
            DESCRIPTORS
                .iter()
                .find(|d| d.id == base || d.legacy_ids.contains(&base))
        })
}

fn first_window_matching(windows: &[Value], candidates: &[&str]) -> Option<String> {
    for candidate in candidates {
        if windows.iter().any(|w| w["id"].as_str() == Some(*candidate)) {
            return Some((*candidate).to_owned());
        }
    }
    None
}

pub(crate) fn rings_from_candidate_lists(
    windows: &[Value],
    outer_candidates: &[String],
    inner_candidates: &[String],
) -> Option<(Option<String>, Option<String>)> {
    let outer_refs: Vec<&str> = outer_candidates.iter().map(String::as_str).collect();
    let inner_refs: Vec<&str> = inner_candidates.iter().map(String::as_str).collect();
    let outer = first_window_matching(windows, &outer_refs);
    let inner = first_window_matching(windows, &inner_refs);
    match (outer, inner) {
        (Some(o), Some(i)) => Some((Some(o), Some(i))),
        (Some(o), None) => Some((Some(o), None)),
        (None, Some(i)) => Some((Some(i), None)),
        (None, None) => None,
    }
}

pub fn pick_usage_rings(
    provider_id: &str,
    windows: &[Value],
    selected_ring_group: Option<&str>,
) -> (Option<String>, Option<String>) {
    if windows.is_empty() {
        return (None, None);
    }
    if let Some(desc) = find_descriptor(provider_id) {
        if let Some(picker) = desc.custom_picker {
            if let Some(pair) = picker(windows, selected_ring_group) {
                return pair;
            }
        } else if !desc.outer.is_empty() || !desc.inner.is_empty() {
            let outer: Vec<String> = desc.outer.iter().map(|s| (*s).to_owned()).collect();
            let inner: Vec<String> = desc.inner.iter().map(|s| (*s).to_owned()).collect();
            if let Some(pair) = rings_from_candidate_lists(windows, &outer, &inner) {
                return pair;
            }
        }
    }
    let worst = windows
        .iter()
        .filter_map(|w| Some((w["id"].as_str()?, w["usedPercent"].as_f64().unwrap_or(0.0))))
        .max_by(|a, b| a.1.total_cmp(&b.1));
    (worst.map(|(id, _)| id.to_owned()), None)
}

/// Compute the `ringLayouts` map included in `ProviderUsageResponse`.
pub fn compute_ring_layouts(
    snapshots: &[Value],
    selected_ring_groups: &Map<String, Value>,
) -> Value {
    let mut layouts = Map::new();
    for snap in snapshots {
        let Some(provider_id) = snap["providerId"].as_str() else {
            continue;
        };
        let empty = Vec::new();
        let windows = snap["windows"].as_array().unwrap_or(&empty);
        let selected = selected_ring_groups
            .get(provider_id)
            .and_then(Value::as_str);
        let (outer, inner) = pick_usage_rings(provider_id, windows, selected);
        let mut entry = Map::new();
        if let Some(o) = outer {
            entry.insert("outerWindowId".into(), json!(o));
        }
        if let Some(i) = inner {
            entry.insert("innerWindowId".into(), json!(i));
        }
        layouts.insert(provider_id.to_owned(), Value::Object(entry));
    }
    Value::Object(layouts)
}
