//! Devin CLI model catalog parsing and Fusion `modelFamilies` compilation.
//!
//! Mirrors the original TypeScript Devin catalog compiler (`models.ts`,
//! `modelFamilySelections.ts`, `modelVisibility.ts`, `selectionCapabilities.ts`).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Mutex;

use serde_json::{Map, Value, json};

use crate::native_supervisor::detection::capabilities::{ProbedCapabilities, make_model_option};

pub(super) const DEVIN_EFFORT_ORDER: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

const DEVIN_FAMILY_LEAD_SELECTOR_ID: &str = "lead";
const DEVIN_FAMILY_SIDEKICK_SELECTOR_ID: &str = "sidekick";
const DEVIN_FAMILY_LEAD_LABEL_KEY: &str = "modelSelection.lead";
const DEVIN_FAMILY_SIDEKICK_LABEL_KEY: &str = "modelSelection.sidekick";

pub(super) struct ParsedDevinVariantTail {
    pub(super) effort: Option<String>,
    pub(super) fast: bool,
    pub(super) priority: bool,
    pub(super) thinking: bool,
    pub(super) context: Option<String>,
    pub(super) composite: Option<String>,
}

pub(super) fn parse_devin_variant_tail(tail: &str) -> ParsedDevinVariantTail {
    let mut work = tail.trim().to_owned();
    let mut fast = false;
    let mut priority = false;
    let mut context: Option<String> = None;

    // Strip `Fast`, `Priority`, and `1M` markers when not composite (`+`).
    // Keep `priority` distinct from `fast` so Fusion vocabulary entries
    // retain distinct sidekick labels without tuple collisions.
    if !work.contains(" + ") {
        let mut kept = Vec::new();
        for w in work.split_whitespace() {
            if w.eq_ignore_ascii_case("fast") {
                fast = true;
            } else if w.eq_ignore_ascii_case("priority") {
                priority = true;
            } else if w.eq_ignore_ascii_case("1m") {
                context = Some("1m".to_owned());
            } else {
                kept.push(w);
            }
        }
        work = kept.join(" ");
    }

    if work.is_empty() {
        return ParsedDevinVariantTail {
            effort: None,
            fast,
            priority,
            thinking: false,
            context,
            composite: None,
        };
    }
    let lower = work.to_ascii_lowercase();
    if lower == "thinking" {
        return ParsedDevinVariantTail {
            effort: None,
            fast,
            priority,
            thinking: true,
            context,
            composite: None,
        };
    }
    if lower == "no thinking" {
        return ParsedDevinVariantTail {
            effort: Some("none".to_owned()),
            fast,
            priority,
            thinking: false,
            context,
            composite: None,
        };
    }
    let trimmed_thinking = lower.strip_suffix(" thinking").unwrap_or(&lower).trim();
    let compact: String = trimmed_thinking
        .chars()
        .filter(|ch| *ch != '-' && !ch.is_whitespace())
        .collect();
    let canonical = match compact.as_str() {
        "extrahigh" | "veryhigh" => "xhigh",
        other => other,
    };
    if DEVIN_EFFORT_ORDER.contains(&canonical) {
        return ParsedDevinVariantTail {
            effort: Some(canonical.to_owned()),
            fast,
            priority,
            thinking: false,
            context,
            composite: None,
        };
    }
    ParsedDevinVariantTail {
        effort: None,
        fast: false,
        priority: false,
        thinking: false,
        context: None,
        composite: Some(tail.trim().to_owned()),
    }
}

pub(super) fn parse_devin_slug_family(slug: &str) -> Option<(String, Vec<u32>)> {
    let lower = slug.to_ascii_lowercase();
    let prefixes = [
        "claude-opus",
        "claude-sonnet",
        "claude-haiku",
        "claude-fable",
        "deepseek-v",
        "kimi-k",
        "gpt",
        "glm",
        "grok",
        "gemini",
        "swe",
    ];
    let matched_prefix = prefixes.iter().find(|p| lower.starts_with(*p))?;
    let rest = lower[matched_prefix.len()..].trim_start_matches('-');
    let mut ver_str = String::new();
    let mut tier_str = "";
    for (idx, ch) in rest.char_indices() {
        if ch.is_ascii_digit() || ch == '.' {
            ver_str.push(ch);
        } else {
            tier_str = rest[idx..].trim_start_matches('-');
            break;
        }
    }
    if ver_str.is_empty() {
        return None;
    }
    let nums: Vec<u32> = ver_str
        .split('.')
        .filter_map(|s| s.parse::<u32>().ok())
        .collect();
    if nums.is_empty() {
        return None;
    }
    let tier_str = tier_str.strip_suffix("-priority").unwrap_or(tier_str);
    let tier_str = if tier_str == "priority" { "" } else { tier_str };
    let normalized_tier = if *matched_prefix == "swe" && tier_str == "fast" {
        ""
    } else {
        tier_str
    };
    Some((format!("{matched_prefix}:{normalized_tier}"), nums))
}

#[derive(Clone, Debug)]
pub(super) struct DevinCatalogVariant {
    pub(super) uid: String,
    pub(super) label: String,
    pub(super) effort: String,
    pub(super) fast: bool,
    pub(super) priority: bool,
    pub(super) thinking: bool,
    pub(super) is_1m_context: bool,
    pub(super) composite: Option<String>,
}

#[derive(Clone, Debug)]
pub(super) struct DevinCatalogFamily {
    pub(super) id: String,
    pub(super) label: String,
    pub(super) variants: Vec<DevinCatalogVariant>,
}

impl DevinCatalogFamily {
    fn is_all_composite(&self) -> bool {
        !self.variants.is_empty() && self.variants.iter().all(|v| v.composite.is_some())
    }
}

/// The families of the last catalog the CLI listed. A launch needs them to
/// name the variant that an effort or Fast pick stands for.
static LAUNCH_CATALOG: Mutex<Vec<DevinCatalogFamily>> = Mutex::new(Vec::new());

pub(super) fn remember_launch_catalog(families: &[DevinCatalogFamily]) {
    let mut catalog = LAUNCH_CATALOG
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    families.clone_into(&mut catalog);
}

pub(in crate::native_supervisor) fn has_launch_catalog() -> bool {
    !LAUNCH_CATALOG
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .is_empty()
}

/// What the user picked besides the model. An absent control keeps what the
/// model id already says.
#[derive(Clone, Copy, Default)]
pub(in crate::native_supervisor) struct LaunchPick<'a> {
    pub(in crate::native_supervisor) effort: Option<&'a str>,
    pub(in crate::native_supervisor) fast: Option<bool>,
    pub(in crate::native_supervisor) thinking: Option<bool>,
    pub(in crate::native_supervisor) context: Option<&'a str>,
}

/// The model id to launch for `model` with `pick`. `None` keeps `model`:
/// nothing was picked, or it already is that variant.
pub(in crate::native_supervisor) fn launch_variant(
    model: &str,
    pick: LaunchPick<'_>,
) -> Result<Option<String>, String> {
    let catalog = LAUNCH_CATALOG
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    variant_in(&catalog, model, pick)
}

fn variant_in(
    families: &[DevinCatalogFamily],
    model: &str,
    pick: LaunchPick<'_>,
) -> Result<Option<String>, String> {
    let effort = pick
        .effort
        .filter(|effort| !effort.is_empty() && *effort != "default");
    let context = pick.context.filter(|context| !context.is_empty());
    // Switches left off are what an untouched composer sends.
    if effort.is_none()
        && pick.fast != Some(true)
        && pick.thinking != Some(true)
        && context.is_none_or(|context| context == "default")
    {
        return Ok(None);
    }
    let refused = || format!("Devin has no variant of \"{model}\" with the selected settings.");
    let family = families
        .iter()
        .find(|family| family.id == model || family.variants.iter().any(|v| v.uid == model))
        .ok_or_else(refused)?;
    let initial = family
        .variants
        .iter()
        .find(|variant| variant.uid == model)
        .or_else(|| family.variants.first())
        .ok_or_else(refused)?;
    // A Fusion pair already fixes both models' effort.
    if initial.composite.is_some() {
        return Err(refused());
    }
    let effort = effort.unwrap_or(&initial.effort);
    let speedy = |variant: &DevinCatalogVariant| variant.fast || variant.priority;
    let fast = pick.fast.unwrap_or_else(|| speedy(initial));
    let thinking = pick.thinking.unwrap_or(initial.thinking);
    let long_context = context.map_or(initial.is_1m_context, |context| context == "1m");
    let matches = |variant: &&DevinCatalogVariant| {
        variant.composite.is_none()
            && variant.effort == effort
            && speedy(variant) == fast
            && variant.thinking == thinking
            && variant.is_1m_context == long_context
    };
    let found = family
        .variants
        .iter()
        .filter(matches)
        // `Fast` over `Priority` where a family has both.
        .min_by_key(|variant| !variant.fast)
        .ok_or_else(refused)?;
    Ok((found.uid != model).then(|| found.uid.clone()))
}

#[derive(Default)]
pub(super) struct DevinVariants {
    pub(super) costs: HashMap<String, String>,
    pub(super) fast: HashSet<String>,
    pub(super) effortless: HashSet<String>,
    pub(super) families: Vec<DevinCatalogFamily>,
}

#[derive(Clone, Debug)]
struct MemberLabel {
    uid: String,
    label: String,
    family_id: String,
    family_label: String,
    effort: String,
    fast: bool,
    is_1m_context: bool,
}

type FamilyVocabulary = HashMap<String, MemberLabel>;

fn family_selection_vocabulary(families: &[DevinCatalogFamily]) -> FamilyVocabulary {
    let mut vocabulary: FamilyVocabulary = HashMap::new();
    let mut ambiguous_labels: HashSet<String> = HashSet::new();
    for family in families {
        if family.is_all_composite() {
            continue;
        }
        for variant in &family.variants {
            if variant.label.contains(" + ")
                || variant.label.is_empty()
                || ambiguous_labels.contains(&variant.label)
            {
                continue;
            }
            if let Some(existing) = vocabulary.get(&variant.label) {
                if existing.uid != variant.uid {
                    vocabulary.remove(&variant.label);
                    ambiguous_labels.insert(variant.label.clone());
                }
                continue;
            }
            vocabulary.insert(
                variant.label.clone(),
                MemberLabel {
                    uid: variant.uid.clone(),
                    label: variant.label.clone(),
                    family_id: family.id.clone(),
                    family_label: family.label.clone(),
                    effort: variant.effort.clone(),
                    fast: variant.fast,
                    is_1m_context: variant.is_1m_context,
                },
            );
        }
    }
    vocabulary
}

fn strip_trailing_fast(half: &str) -> Option<&str> {
    let trimmed = half.trim_end();
    if trimmed.len() <= 4 {
        return None;
    }
    let suffix_start = trimmed.len() - 4;
    if !trimmed.is_char_boundary(suffix_start) {
        return None;
    }
    if !trimmed[suffix_start..].eq_ignore_ascii_case("fast") {
        return None;
    }
    let prefix = &trimmed[..suffix_start];
    if !prefix.ends_with(char::is_whitespace) {
        return None;
    }
    Some(prefix.trim_end())
}

fn resolve_family_pair_half<'a>(
    half: &str,
    vocabulary: &'a FamilyVocabulary,
) -> Option<(&'a MemberLabel, bool)> {
    if let Some(exact) = vocabulary.get(half)
        && !exact.fast
    {
        return Some((exact, false));
    }
    let stripped = strip_trailing_fast(half)?;
    let base = vocabulary.get(stripped)?;
    (!base.fast).then_some((base, true))
}

#[derive(Clone, Debug)]
struct DecodedFamilyPair {
    uid: String,
    lead: (String, String),
    sidekick: (String, String),
    effort: String,
    fast: bool,
}

fn decode_family_pair_label(
    uid: &str,
    composite_tail: &str,
    vocabulary: &FamilyVocabulary,
) -> Option<DecodedFamilyPair> {
    let inner = composite_tail.strip_prefix('(')?.strip_suffix(')')?;
    let mut decoded: Option<DecodedFamilyPair> = None;
    let mut search_from = 0usize;
    while let Some(rel) = inner[search_from..].find(" + ") {
        let split_index = search_from + rel;
        let lead_half = inner[..split_index].trim();
        let sidekick_half = inner[split_index + 3..].trim();
        if let (Some((lead_member, lead_fast)), Some((sidekick_member, sidekick_fast))) = (
            resolve_family_pair_half(lead_half, vocabulary),
            resolve_family_pair_half(sidekick_half, vocabulary),
        ) {
            // Two viable splits mean the label cannot be read faithfully.
            if decoded.is_some() {
                return None;
            }
            if lead_member.effort.is_empty() || lead_member.is_1m_context {
                return None;
            }
            decoded = Some(DecodedFamilyPair {
                uid: uid.to_owned(),
                lead: (
                    lead_member.family_id.clone(),
                    lead_member.family_label.clone(),
                ),
                sidekick: (sidekick_member.uid.clone(), sidekick_member.label.clone()),
                effort: lead_member.effort.clone(),
                fast: lead_fast || sidekick_fast,
            });
        }
        search_from = split_index + 1;
    }
    decoded
}

fn selector_options(members: &[DecodedFamilyPair], side_lead: bool) -> Vec<Value> {
    let mut options = Vec::new();
    let mut seen = HashSet::new();
    for member in members {
        let (id, label) = if side_lead {
            &member.lead
        } else {
            &member.sidekick
        };
        if seen.insert(id.as_str()) {
            options.push(json!({ "id": id, "label": label }));
        }
    }
    options
}

fn compile_model_family_selection(
    label: &str,
    effort_model_bound: bool,
    fast_model_bound: bool,
    redundant_values: Option<Value>,
    members: &[DecodedFamilyPair],
    default_model: Option<&str>,
) -> Option<Value> {
    if members.is_empty() {
        return None;
    }
    let lead_options = selector_options(members, true);
    let sidekick_options = selector_options(members, false);
    if lead_options.is_empty() || sidekick_options.is_empty() {
        return None;
    }
    let lead_ids: HashSet<&str> = lead_options
        .iter()
        .filter_map(|opt| opt["id"].as_str())
        .collect();
    let sidekick_ids: HashSet<&str> = sidekick_options
        .iter()
        .filter_map(|opt| opt["id"].as_str())
        .collect();

    let mut compiled_members = Vec::with_capacity(members.len());
    let mut member_ids = HashSet::with_capacity(members.len());
    let mut tuples = HashSet::with_capacity(members.len());
    for member in members {
        if member.uid.is_empty() || !member_ids.insert(member.uid.as_str()) {
            return None;
        }
        if effort_model_bound && member.effort.is_empty() {
            return None;
        }
        if !lead_ids.contains(member.lead.0.as_str())
            || !sidekick_ids.contains(member.sidekick.0.as_str())
        {
            return None;
        }
        let tuple_key = (
            member.lead.0.as_str(),
            member.sidekick.0.as_str(),
            effort_model_bound.then_some(member.effort.as_str()),
            fast_model_bound.then_some(member.fast),
        );
        if !tuples.insert(tuple_key) {
            return None;
        }
        let mut obj = Map::new();
        obj.insert("model".into(), Value::String(member.uid.clone()));
        obj.insert(
            "selections".into(),
            json!({
                DEVIN_FAMILY_LEAD_SELECTOR_ID: member.lead.0,
                DEVIN_FAMILY_SIDEKICK_SELECTOR_ID: member.sidekick.0,
            }),
        );
        if effort_model_bound {
            obj.insert("effort".into(), Value::String(member.effort.clone()));
        }
        if fast_model_bound {
            obj.insert("fast".into(), Value::Bool(member.fast));
        }
        compiled_members.push(Value::Object(obj));
    }

    let chosen_default = default_model
        .filter(|id| member_ids.contains(id))
        .unwrap_or(members[0].uid.as_str());

    let mut descriptor = Map::new();
    descriptor.insert("model".into(), Value::String(chosen_default.to_owned()));
    descriptor.insert("label".into(), Value::String(label.to_owned()));
    descriptor.insert(
        "selectors".into(),
        json!([
            {
                "id": DEVIN_FAMILY_LEAD_SELECTOR_ID,
                "labelKey": DEVIN_FAMILY_LEAD_LABEL_KEY,
                "options": lead_options,
            },
            {
                "id": DEVIN_FAMILY_SIDEKICK_SELECTOR_ID,
                "labelKey": DEVIN_FAMILY_SIDEKICK_LABEL_KEY,
                "options": sidekick_options,
            },
        ]),
    );
    descriptor.insert(
        "bindings".into(),
        json!({
            "effort": if effort_model_bound { "model" } else { "config" },
            "fast": if fast_model_bound { "model" } else { "config" },
        }),
    );
    if let Some(rv) = redundant_values {
        descriptor.insert("redundantValues".into(), rv);
    }
    descriptor.insert("members".into(), Value::Array(compiled_members));
    Some(Value::Object(descriptor))
}

fn devin_terminal_redundant_values() -> Value {
    json!({
        "effort": ["", "default"],
        "fast": [false],
        "thinking": [false],
        "contextSize": ["", "default"],
    })
}

pub(super) fn devin_terminal_family_selections(families: &[DevinCatalogFamily]) -> Vec<Value> {
    let vocabulary = family_selection_vocabulary(families);
    let mut selections = Vec::new();
    for family in families {
        if !family.is_all_composite() {
            continue;
        }
        let mut members = Vec::new();
        for variant in &family.variants {
            let Some(tail) = variant.composite.as_deref() else {
                continue;
            };
            if let Some(decoded) = decode_family_pair_label(&variant.uid, tail, &vocabulary) {
                members.push(decoded);
            }
        }
        if let Some(selection) = compile_model_family_selection(
            &family.label,
            true,
            true,
            Some(devin_terminal_redundant_values()),
            &members,
            Some(&family.id),
        ) {
            selections.push(selection);
        }
    }
    selections
}

fn decode_accepted_pair(
    uid: &str,
    label: &str,
    composite_families: &[&DevinCatalogFamily],
    vocabulary: &FamilyVocabulary,
) -> Option<(usize, DecodedFamilyPair)> {
    for (idx, family) in composite_families.iter().enumerate() {
        if let Some(variant) = family.variants.iter().find(|v| v.uid == uid)
            && let Some(tail) = variant.composite.as_deref()
            && let Some(decoded) = decode_family_pair_label(uid, tail, vocabulary)
        {
            return Some((idx, decoded));
        }
    }
    for (idx, family) in composite_families.iter().enumerate() {
        if let Some(rest) = label.strip_prefix(&family.label)
            && let Some(decoded) = decode_family_pair_label(uid, rest.trim(), vocabulary)
        {
            return Some((idx, decoded));
        }
    }
    None
}

fn devin_terminal_variant_family_selections(families: &[DevinCatalogFamily]) -> Vec<Value> {
    let mut selections = Vec::new();
    for family in families {
        if family.is_all_composite() || !family.variants.iter().any(|v| v.priority) {
            continue;
        }
        selections.push(json!({
            "model": family.id,
            "label": family.label,
            "selectors": [],
            "bindings": { "effort": "config", "fast": "config" },
            "members": [{ "model": family.id, "selections": {} }],
        }));
    }
    selections
}

fn compile_zero_selector_family(
    default_model: &str,
    label: &str,
    effort_model_bound: bool,
    fast_model_bound: bool,
    members: Vec<Value>,
) -> Value {
    let mut descriptor = Map::new();
    descriptor.insert("model".into(), Value::String(default_model.to_owned()));
    descriptor.insert("label".into(), Value::String(label.to_owned()));
    descriptor.insert("selectors".into(), json!([]));
    descriptor.insert(
        "bindings".into(),
        json!({
            "effort": if effort_model_bound { "model" } else { "config" },
            "fast": if fast_model_bound { "model" } else { "config" },
        }),
    );
    let mut redundant = Map::new();
    if effort_model_bound {
        redundant.insert("effort".into(), json!(["", "default"]));
    }
    if fast_model_bound {
        redundant.insert("fast".into(), json!([false]));
    }
    if !redundant.is_empty() {
        descriptor.insert("redundantValues".into(), Value::Object(redundant));
    }
    descriptor.insert("members".into(), Value::Array(members));
    Value::Object(descriptor)
}

fn strip_swe_variant_suffix(label: &str) -> Option<(String, String)> {
    let trimmed = label.trim();
    let lower = trimmed.to_ascii_lowercase();
    if (!lower.starts_with("swe-") && !lower.starts_with("swe ")) || trimmed.contains(" + ") {
        return None;
    }
    let mut tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let mut stripped_tokens: Vec<&str> = Vec::new();
    while let Some(last) = tokens.last().copied() {
        let last_lower = last.to_ascii_lowercase();
        if last_lower == "priority" {
            stripped_tokens.push(tokens.pop()?);
            continue;
        }
        if tokens.len() >= 2 {
            let prev_lower = tokens[tokens.len() - 2].to_ascii_lowercase();
            if matches!(
                (prev_lower.as_str(), last_lower.as_str()),
                ("extra" | "very", "high")
            ) {
                stripped_tokens.push(tokens.pop()?);
                stripped_tokens.push(tokens.pop()?);
                continue;
            }
        }
        let compact: String = last_lower.chars().filter(|ch| *ch != '-').collect();
        if matches!(
            compact.as_str(),
            "none"
                | "minimal"
                | "low"
                | "medium"
                | "high"
                | "xhigh"
                | "extrahigh"
                | "veryhigh"
                | "max"
                | "ultra"
        ) {
            stripped_tokens.push(tokens.pop()?);
            continue;
        }
        break;
    }
    if stripped_tokens.is_empty() || tokens.is_empty() {
        return None;
    }
    stripped_tokens.reverse();
    Some((tokens.join(" "), stripped_tokens.join(" ")))
}

#[derive(Clone, Debug)]
struct MatchedVariantRow {
    uid: String,
    label: String,
    effort: String,
    priority: bool,
}

fn match_non_composite_family<'a>(
    uid: &str,
    label: &str,
    non_composite: &[&'a DevinCatalogFamily],
) -> Option<(
    usize,
    &'a DevinCatalogFamily,
    Option<&'a DevinCatalogVariant>,
)> {
    for (idx, family) in non_composite.iter().enumerate() {
        if let Some(variant) = family.variants.iter().find(|v| v.uid == uid)
            && variant.composite.is_none()
        {
            return Some((idx, family, Some(variant)));
        }
    }
    for (idx, family) in non_composite.iter().enumerate() {
        if label == family.label {
            return Some((idx, family, None));
        }
    }
    let mut best: Option<(usize, usize, &'a DevinCatalogFamily)> = None;
    for (idx, family) in non_composite.iter().enumerate() {
        if let Some(rest) = label.strip_prefix(&family.label)
            && rest.starts_with(char::is_whitespace)
            && parse_devin_variant_tail(rest.trim()).composite.is_none()
            && best.is_none_or(|(_, best_len, _)| family.label.len() > best_len)
        {
            best = Some((idx, family.label.len(), family));
        }
    }
    best.map(|(idx, _, family)| (idx, family, None))
}

fn devin_gui_variant_family_selections(
    accepted: &[Value],
    families: &[DevinCatalogFamily],
    claimed_uids: &mut HashSet<String>,
    seen_reps: &mut HashSet<String>,
) -> Vec<Value> {
    let non_composite: Vec<&DevinCatalogFamily> =
        families.iter().filter(|f| !f.is_all_composite()).collect();

    struct VariantGroup {
        label: String,
        from_catalog: bool,
        catalog_had_priority: bool,
        rows: Vec<MatchedVariantRow>,
    }

    let mut groups: Vec<VariantGroup> = non_composite
        .iter()
        .map(|family| VariantGroup {
            label: family.label.clone(),
            from_catalog: true,
            catalog_had_priority: family.variants.iter().any(|v| v.priority),
            rows: Vec::new(),
        })
        .collect();
    let mut fallback_index: HashMap<String, usize> = HashMap::new();

    for row in accepted {
        let Some(uid) = row["id"].as_str() else {
            continue;
        };
        if claimed_uids.contains(uid) {
            continue;
        }
        let label = row["label"].as_str().unwrap_or(uid);
        if let Some((idx, family, variant_opt)) =
            match_non_composite_family(uid, label, &non_composite)
        {
            let tail = label
                .strip_prefix(&family.label)
                .map(str::trim)
                .unwrap_or("");
            let parsed = parse_devin_variant_tail(tail);
            if parsed.composite.is_some()
                || parsed.fast
                || parsed.thinking
                || parsed.context.is_some()
                || variant_opt.is_some_and(|v| v.fast || v.is_1m_context)
            {
                continue;
            }
            let effort = parsed
                .effort
                .or_else(|| {
                    variant_opt
                        .map(|v| v.effort.clone())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_default();
            let priority = parsed.priority || variant_opt.is_some_and(|v| v.priority);
            claimed_uids.insert(uid.to_owned());
            groups[idx].rows.push(MatchedVariantRow {
                uid: uid.to_owned(),
                label: label.to_owned(),
                effort,
                priority,
            });
            continue;
        }

        if let Some((base_label, tail)) = strip_swe_variant_suffix(label) {
            let parsed = parse_devin_variant_tail(&tail);
            if parsed.composite.is_some()
                || parsed.fast
                || parsed.thinking
                || parsed.context.is_some()
            {
                continue;
            }
            let key = base_label.to_ascii_lowercase();
            let group_idx = if let Some(&idx) = fallback_index.get(&key) {
                idx
            } else {
                let idx = groups.len();
                fallback_index.insert(key, idx);
                groups.push(VariantGroup {
                    label: base_label,
                    from_catalog: false,
                    catalog_had_priority: false,
                    rows: Vec::new(),
                });
                idx
            };
            claimed_uids.insert(uid.to_owned());
            groups[group_idx].rows.push(MatchedVariantRow {
                uid: uid.to_owned(),
                label: label.to_owned(),
                effort: parsed.effort.unwrap_or_default(),
                priority: parsed.priority,
            });
        }
    }

    // Attach bare SWE base rows (e.g. "SWE-3") to an already discovered fallback group
    // (e.g. "SWE-3 Priority") so they collapse into one fast-bound family instead of duplicates.
    if !fallback_index.is_empty() {
        for row in accepted {
            let Some(uid) = row["id"].as_str() else {
                continue;
            };
            if claimed_uids.contains(uid) {
                continue;
            }
            let label = row["label"].as_str().unwrap_or(uid);
            let key = label.trim().to_ascii_lowercase();
            if let Some(&group_idx) = fallback_index.get(&key) {
                claimed_uids.insert(uid.to_owned());
                groups[group_idx].rows.insert(
                    0,
                    MatchedVariantRow {
                        uid: uid.to_owned(),
                        label: label.to_owned(),
                        effort: String::new(),
                        priority: false,
                    },
                );
            }
        }
    }

    let mut selections = Vec::new();
    for group in groups {
        if group.rows.is_empty() {
            continue;
        }
        let regular: Vec<&MatchedVariantRow> = group.rows.iter().filter(|r| !r.priority).collect();
        let priority_rows: Vec<&MatchedVariantRow> =
            group.rows.iter().filter(|r| r.priority).collect();

        if group.rows.len() == 1 {
            let only = &group.rows[0];
            if !group.from_catalog && only.priority {
                continue;
            }
            if only.label == group.label && !group.catalog_had_priority {
                continue;
            }
            if !seen_reps.insert(only.uid.clone()) {
                continue;
            }
            selections.push(compile_zero_selector_family(
                &only.uid,
                &group.label,
                false,
                false,
                vec![json!({ "model": only.uid, "selections": {} })],
            ));
            continue;
        }

        if regular.len() == 1 && priority_rows.len() == 1 {
            let reg = regular[0];
            let prio = priority_rows[0];
            if reg.uid == prio.uid || !seen_reps.insert(reg.uid.clone()) {
                continue;
            }
            selections.push(compile_zero_selector_family(
                &reg.uid,
                &group.label,
                false,
                true,
                vec![
                    json!({ "model": reg.uid, "selections": {}, "fast": false }),
                    json!({ "model": prio.uid, "selections": {}, "fast": true }),
                ],
            ));
            continue;
        }

        // Case 2: multiple rows on the same side require distinct non-empty efforts.
        let has_priority = !priority_rows.is_empty();
        let mut tuples = HashSet::new();
        let mut valid = true;
        let mut members = Vec::with_capacity(group.rows.len());
        let mut uids = HashSet::with_capacity(group.rows.len());
        for r in &group.rows {
            if r.effort.is_empty() || !uids.insert(r.uid.as_str()) {
                valid = false;
                break;
            }
            let key = (r.effort.as_str(), has_priority && r.priority);
            if !tuples.insert(key) {
                valid = false;
                break;
            }
            let mut obj = Map::new();
            obj.insert("model".into(), Value::String(r.uid.clone()));
            obj.insert("selections".into(), json!({}));
            obj.insert("effort".into(), Value::String(r.effort.clone()));
            if has_priority {
                obj.insert("fast".into(), Value::Bool(r.priority));
            }
            members.push(Value::Object(obj));
        }
        if !valid {
            continue;
        }
        let default_uid = regular
            .first()
            .map(|r| r.uid.as_str())
            .unwrap_or(group.rows[0].uid.as_str());
        if !seen_reps.insert(default_uid.to_owned()) {
            continue;
        }
        selections.push(compile_zero_selector_family(
            default_uid,
            &group.label,
            true,
            has_priority,
            members,
        ));
    }

    selections
}

pub(super) fn devin_gui_family_selections(
    accepted: &[Value],
    families: &[DevinCatalogFamily],
) -> Vec<Value> {
    if accepted.is_empty() {
        return Vec::new();
    }
    let mut selections = Vec::new();
    let mut claimed_uids = HashSet::new();
    let mut seen_reps = HashSet::new();

    let composite_families: Vec<&DevinCatalogFamily> =
        families.iter().filter(|f| f.is_all_composite()).collect();
    if !composite_families.is_empty() {
        let vocabulary = family_selection_vocabulary(families);

        struct GuiFamilyGroup<'a> {
            family: &'a DevinCatalogFamily,
            catalog_order: Vec<(String, String)>,
            catalog_by_tuple: HashMap<(String, String), DecodedFamilyPair>,
            accepted_order: Vec<(String, String)>,
            accepted_by_tuple: HashMap<(String, String), DecodedFamilyPair>,
            invalid: bool,
        }

        let mut groups: Vec<GuiFamilyGroup<'_>> = composite_families
            .iter()
            .map(|&family| {
                let mut catalog_order = Vec::new();
                let mut catalog_by_tuple = HashMap::new();
                for variant in &family.variants {
                    let Some(tail) = variant.composite.as_deref() else {
                        continue;
                    };
                    if let Some(decoded) = decode_family_pair_label(&variant.uid, tail, &vocabulary)
                    {
                        let key = (decoded.lead.0.clone(), decoded.sidekick.0.clone());
                        if let std::collections::hash_map::Entry::Vacant(slot) =
                            catalog_by_tuple.entry(key.clone())
                        {
                            catalog_order.push(key);
                            slot.insert(decoded);
                        }
                    }
                }
                GuiFamilyGroup {
                    family,
                    catalog_order,
                    catalog_by_tuple,
                    accepted_order: Vec::new(),
                    accepted_by_tuple: HashMap::new(),
                    invalid: false,
                }
            })
            .collect();

        let mut seen_member_uids = HashSet::new();
        for row in accepted {
            let Some(uid) = row["id"].as_str() else {
                continue;
            };
            if !seen_member_uids.insert(uid.to_owned()) {
                continue;
            }
            let label = row["label"].as_str().unwrap_or(uid);
            let Some((group_idx, decoded)) =
                decode_accepted_pair(uid, label, &composite_families, &vocabulary)
            else {
                continue;
            };
            let group = &mut groups[group_idx];
            let key = (decoded.lead.0.clone(), decoded.sidekick.0.clone());
            if let Some(existing) = group.accepted_by_tuple.get(&key) {
                if existing.uid != uid {
                    group.invalid = true;
                    group.accepted_by_tuple.clear();
                    group.accepted_order.clear();
                }
                continue;
            }
            group.accepted_order.push(key.clone());
            group.accepted_by_tuple.insert(key, decoded);
        }

        for group in groups {
            if group.invalid {
                continue;
            }
            let mut members = Vec::new();
            let mut seen_uids = HashSet::new();
            for key in &group.accepted_order {
                if let Some(member) = group.accepted_by_tuple.get(key)
                    && seen_uids.insert(member.uid.clone())
                {
                    members.push(member.clone());
                }
            }
            for key in &group.catalog_order {
                if group.accepted_by_tuple.contains_key(key) {
                    continue;
                }
                if let Some(member) = group.catalog_by_tuple.get(key)
                    && seen_uids.insert(member.uid.clone())
                {
                    members.push(member.clone());
                }
            }
            if let Some(selection) = compile_model_family_selection(
                &group.family.label,
                false,
                false,
                None,
                &members,
                None,
            ) {
                if let Some(rep) = selection["model"].as_str() {
                    seen_reps.insert(rep.to_owned());
                }
                if let Some(ms) = selection["members"].as_array() {
                    for m in ms {
                        if let Some(id) = m["model"].as_str() {
                            claimed_uids.insert(id.to_owned());
                        }
                    }
                }
                selections.push(selection);
            }
        }
    }

    selections.extend(devin_gui_variant_family_selections(
        accepted,
        families,
        &mut claimed_uids,
        &mut seen_reps,
    ));
    selections
}

pub(super) fn ensure_terminal_variant_families(
    terminal_models: &[Value],
    terminal_families: &mut Vec<Value>,
    gui_families: &[Value],
) {
    let available_terminal_ids: HashSet<&str> = terminal_models
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    let mut covered_uids: HashSet<String> = HashSet::new();
    let mut covered_reps: HashSet<String> = HashSet::new();
    for family in terminal_families.iter() {
        if let Some(rep) = family["model"].as_str() {
            covered_reps.insert(rep.to_owned());
        }
        if let Some(members) = family["members"].as_array() {
            for member in members {
                if let Some(uid) = member["model"].as_str() {
                    covered_uids.insert(uid.to_owned());
                }
            }
        }
    }

    for gui_family in gui_families {
        let is_zero_selector = gui_family["selectors"]
            .as_array()
            .is_some_and(Vec::is_empty);
        if !is_zero_selector {
            continue;
        }
        let Some(label) = gui_family["label"].as_str() else {
            continue;
        };
        let Some(members) = gui_family["members"].as_array() else {
            continue;
        };
        let matching_uid = gui_family["model"]
            .as_str()
            .filter(|id| available_terminal_ids.contains(id))
            .or_else(|| {
                members
                    .iter()
                    .filter_map(|m| m["model"].as_str())
                    .find(|id| available_terminal_ids.contains(id))
            })
            .or_else(|| {
                let mut label_matches = terminal_models.iter().filter_map(|m| {
                    let id = m["id"].as_str()?;
                    if m["label"].as_str() != Some(label)
                        || covered_reps.contains(id)
                        || covered_uids.contains(id)
                    {
                        return None;
                    }
                    Some(id)
                });
                let first = label_matches.next()?;
                label_matches.next().is_none().then_some(first)
            });
        let Some(uid) = matching_uid else {
            continue;
        };
        if covered_reps.contains(uid) || covered_uids.contains(uid) {
            continue;
        }
        covered_reps.insert(uid.to_owned());
        covered_uids.insert(uid.to_owned());
        terminal_families.push(compile_zero_selector_family(
            uid,
            label,
            false,
            false,
            vec![json!({ "model": uid, "selections": {} })],
        ));
    }
}

pub(super) fn is_devin_swe_model(id: &str, label: &str) -> bool {
    let id_lower = id.to_ascii_lowercase();
    let label_lower = label.to_ascii_lowercase();
    if label.contains(" + ") || label_lower.trim_start().starts_with("fusion") {
        return false;
    }
    id_lower == "swe"
        || id_lower.starts_with("swe-")
        || label_lower.starts_with("swe-")
        || label_lower.starts_with("swe ")
}

pub(super) fn build_devin_sub_providers(
    models: &[Value],
    model_families: Option<&[Value]>,
) -> Option<(Vec<Value>, Map<String, Value>)> {
    let mut excluded_ids: HashSet<&str> = HashSet::new();
    excluded_ids.insert("adaptive");
    if let Some(families) = model_families {
        for family in families {
            let is_primary_fusion = family["label"].as_str() == Some("Fusion")
                || family["selectors"].as_array().is_some_and(|s| s.len() == 2);
            if !is_primary_fusion {
                continue;
            }
            if let Some(rep) = family["model"].as_str() {
                excluded_ids.insert(rep);
            }
            if let Some(members) = family["members"].as_array() {
                for m in members {
                    if let Some(uid) = m["model"].as_str() {
                        excluded_ids.insert(uid);
                    }
                }
            }
        }
    }

    let mut model_sub_provider = Map::new();
    if let Some(families) = model_families {
        for family in families {
            let is_zero_selector = family["selectors"].as_array().is_some_and(Vec::is_empty);
            if !is_zero_selector {
                continue;
            }
            let rep = family["model"].as_str().unwrap_or("");
            let label = family["label"].as_str().unwrap_or("");
            if excluded_ids.contains(rep) || !is_devin_swe_model(rep, label) {
                continue;
            }
            if !rep.is_empty() {
                model_sub_provider.insert(rep.to_owned(), Value::String("swe".to_owned()));
            }
            if let Some(members) = family["members"].as_array() {
                for m in members {
                    if let Some(uid) = m["model"].as_str()
                        && !excluded_ids.contains(uid)
                    {
                        model_sub_provider.insert(uid.to_owned(), Value::String("swe".to_owned()));
                    }
                }
            }
        }
    }

    for model in models {
        let Some(id) = model["id"].as_str() else {
            continue;
        };
        if excluded_ids.contains(id) || model_sub_provider.contains_key(id) {
            continue;
        }
        let label = model["label"].as_str().unwrap_or("");
        if is_devin_swe_model(id, label) {
            model_sub_provider.insert(id.to_owned(), Value::String("swe".to_owned()));
        }
    }

    if model_sub_provider.is_empty() {
        return None;
    }
    Some((
        vec![json!({ "id": "swe", "label": "SWE" })],
        model_sub_provider,
    ))
}

pub(super) fn devin_fast_capable_family_members(
    gui_families: &[Value],
    terminal_families: &[Value],
) -> HashSet<String> {
    let mut fast_tuples: HashSet<(&str, &str, &str)> = HashSet::new();
    for family in terminal_families {
        let Some(label) = family["label"].as_str() else {
            continue;
        };
        let Some(members) = family["members"].as_array() else {
            continue;
        };
        for member in members {
            if member["fast"].as_bool() == Some(true)
                && let (Some(lead), Some(sidekick)) = (
                    member["selections"][DEVIN_FAMILY_LEAD_SELECTOR_ID].as_str(),
                    member["selections"][DEVIN_FAMILY_SIDEKICK_SELECTOR_ID].as_str(),
                )
            {
                fast_tuples.insert((label, lead, sidekick));
            }
        }
    }

    let mut fast_models = HashSet::new();
    for family in gui_families {
        let Some(label) = family["label"].as_str() else {
            continue;
        };
        let Some(members) = family["members"].as_array() else {
            continue;
        };
        let is_zero_selector = family["selectors"].as_array().is_some_and(Vec::is_empty);
        if is_zero_selector && family["bindings"]["fast"].as_str() == Some("model") {
            let has_false = members.iter().any(|m| m["fast"].as_bool() == Some(false));
            let has_true = members.iter().any(|m| m["fast"].as_bool() == Some(true));
            if has_false && has_true {
                if let Some(rep) = family["model"].as_str() {
                    fast_models.insert(rep.to_owned());
                }
                for member in members {
                    if let Some(model) = member["model"].as_str() {
                        fast_models.insert(model.to_owned());
                    }
                }
            }
            continue;
        }
        for member in members {
            if let (Some(model), Some(lead), Some(sidekick)) = (
                member["model"].as_str(),
                member["selections"][DEVIN_FAMILY_LEAD_SELECTOR_ID].as_str(),
                member["selections"][DEVIN_FAMILY_SIDEKICK_SELECTOR_ID].as_str(),
            ) && fast_tuples.contains(&(label, lead, sidekick))
            {
                fast_models.insert(model.to_owned());
            }
        }
    }
    fast_models
}

pub(super) fn parse_devin_models_json(raw: &str) -> Option<(ProbedCapabilities, DevinVariants)> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let families = val["families"].as_array()?;
    if families.is_empty() {
        return None;
    }

    // Pre-merge standalone `<Base> Priority` families into `<Base>` when the
    // base family exists, while keeping orphaned priority families untouched.
    struct MergedFamily {
        label: String,
        slugs: Vec<String>,
        variants: Vec<(Option<String>, Value)>,
    }

    let mut raw_families: Vec<MergedFamily> = Vec::new();
    let mut base_labels: HashSet<String> = HashSet::new();
    for fam in families {
        let Some(fam_label) = fam["family_label"].as_str() else {
            continue;
        };
        let Some(variants) = fam["variants"].as_array() else {
            continue;
        };
        if variants.is_empty() {
            continue;
        }
        let lower_label = fam_label.to_ascii_lowercase();
        if !lower_label.ends_with(" priority") {
            base_labels.insert(lower_label);
        }
        let fam_slug = fam["slug"].as_str().unwrap_or("");
        raw_families.push(MergedFamily {
            label: fam_label.to_owned(),
            slugs: if fam_slug.is_empty() {
                Vec::new()
            } else {
                vec![fam_slug.to_owned()]
            },
            variants: variants
                .iter()
                .map(|v| {
                    (
                        (!fam_slug.is_empty()).then(|| fam_slug.to_owned()),
                        v.clone(),
                    )
                })
                .collect(),
        });
    }

    let mut normalized_families: Vec<MergedFamily> = Vec::new();
    let mut norm_index_by_label: HashMap<String, usize> = HashMap::new();
    let mut pending_priority: Vec<(String, MergedFamily)> = Vec::new();
    for mf in raw_families {
        let lower_label = mf.label.to_ascii_lowercase();
        if let Some(base_key) = lower_label.strip_suffix(" priority").map(str::trim_end)
            && base_labels.contains(base_key)
        {
            if let Some(&target_idx) = norm_index_by_label.get(base_key) {
                normalized_families[target_idx].slugs.extend(mf.slugs);
                normalized_families[target_idx].variants.extend(mf.variants);
            } else {
                pending_priority.push((base_key.to_owned(), mf));
            }
            continue;
        }
        let idx = normalized_families.len();
        norm_index_by_label.entry(lower_label).or_insert(idx);
        normalized_families.push(mf);
    }
    for (base_key, mf) in pending_priority {
        if let Some(&target_idx) = norm_index_by_label.get(&base_key) {
            normalized_families[target_idx].slugs.extend(mf.slugs);
            normalized_families[target_idx].variants.extend(mf.variants);
        } else {
            normalized_families.push(mf);
        }
    }

    let mut models = Vec::new();
    let mut model_efforts = Map::new();
    let mut model_default_efforts = Map::new();
    let mut fast_models = Vec::new();
    let mut thinking_models = Vec::new();
    let mut model_context_sizes = Map::new();
    let mut all_efforts = BTreeSet::new();
    let mut gui = DevinVariants::default();
    let mut family_slugs: Vec<(String, Vec<String>)> = Vec::new();

    for fam in &normalized_families {
        let fam_label = fam.label.as_str();
        let variants = &fam.variants;
        let Some(first_uid) = variants.first().and_then(|(_, v)| v["model_uid"].as_str()) else {
            continue;
        };

        let mut uids_by_slug: HashMap<String, Vec<String>> = HashMap::new();
        let mut regular_efforts = Vec::new();
        let mut has_fast = false;
        let mut has_priority = false;
        let mut has_thinking = false;
        let mut has_1m = false;
        let mut has_default_ctx = false;
        let mut unique_costs: Vec<String> = Vec::new();
        let mut composites = Vec::new();
        let mut regular = Vec::new();
        let mut pairs = Vec::new();
        let mut fast_pairs = HashSet::new();
        let mut non_fast_pairs = HashSet::new();
        let mut catalog_variants = Vec::with_capacity(variants.len());

        for (slug_opt, v) in variants {
            let Some(uid) = v["model_uid"].as_str() else {
                continue;
            };
            if let Some(slug) = slug_opt {
                uids_by_slug
                    .entry(slug.clone())
                    .or_default()
                    .push(uid.to_owned());
            }
            let cost = v["cost_summary"]
                .as_str()
                .or_else(|| v["cost_tier"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(cost_str) = cost
                && unique_costs.iter().all(|c| c != cost_str)
            {
                unique_costs.push(cost_str.to_owned());
            }
            let vlabel = v["label"].as_str().unwrap_or(uid);
            let tail = vlabel
                .strip_prefix(fam_label)
                .map(str::trim)
                .unwrap_or(vlabel);
            let parsed_tail = parse_devin_variant_tail(tail);
            let is_1m_context = parsed_tail.context.as_deref() == Some("1m");
            if let Some(ref comp) = parsed_tail.composite {
                // The GUI exposes speed separately only when matching non-fast and fast Fusion pairs exist.
                if comp.contains(" + ") {
                    let mut fast = false;
                    let key = comp
                        .trim_start_matches('(')
                        .trim_end_matches(')')
                        .split_whitespace()
                        .filter(|word| {
                            if word.eq_ignore_ascii_case("fast") {
                                fast = true;
                                return false;
                            }
                            true
                        })
                        .collect::<Vec<_>>()
                        .join(" ");
                    if fast {
                        fast_pairs.insert(key.clone());
                    } else {
                        non_fast_pairs.insert(key.clone());
                    }
                    pairs.push((uid, key));
                }
                composites.push((uid.to_owned(), comp.clone(), vlabel.to_owned()));
            } else {
                if let Some(cost_str) = cost {
                    gui.costs.insert(uid.to_owned(), cost_str.to_owned());
                }
                regular.push(uid);
                if parsed_tail.fast {
                    has_fast = true;
                }
                if parsed_tail.priority {
                    has_priority = true;
                }
                if parsed_tail.thinking {
                    has_thinking = true;
                }
                if is_1m_context {
                    has_1m = true;
                } else {
                    has_default_ctx = true;
                }
                if let Some(ref eff) = parsed_tail.effort {
                    if !regular_efforts.contains(eff) {
                        regular_efforts.push(eff.clone());
                    }
                    all_efforts.insert(eff.clone());
                }
            }
            catalog_variants.push(DevinCatalogVariant {
                uid: uid.to_owned(),
                label: vlabel.to_owned(),
                effort: parsed_tail.effort.unwrap_or_default(),
                fast: parsed_tail.fast,
                priority: parsed_tail.priority,
                thinking: parsed_tail.thinking,
                is_1m_context,
                composite: parsed_tail.composite,
            });
        }

        for (uid, key) in pairs {
            if fast_pairs.contains(&key) && non_fast_pairs.contains(&key) {
                gui.fast.insert(uid.to_owned());
            }
        }
        for uid in regular {
            if has_fast {
                gui.fast.insert(uid.to_owned());
            }
            if regular_efforts.is_empty() {
                gui.effortless.insert(uid.to_owned());
            }
        }
        for slug in &fam.slugs {
            if let Some(uids) = uids_by_slug.remove(slug) {
                family_slugs.push((slug.clone(), uids));
            }
        }

        if composites.len() == catalog_variants.len() && !composites.is_empty() {
            model_efforts.insert(first_uid.to_owned(), json!([]));
            for (uid, comp_label, _) in composites {
                models.push(make_model_option(&uid, &comp_label, None, None));
            }
        } else {
            let desc = (!unique_costs.is_empty()).then(|| unique_costs.join("\n"));
            models.push(make_model_option(
                first_uid,
                fam_label,
                desc.as_deref(),
                None,
            ));
            let sorted_reg: Vec<String> = DEVIN_EFFORT_ORDER
                .iter()
                .filter(|e| regular_efforts.iter().any(|r| r == *e))
                .map(|s| (*s).to_owned())
                .collect();
            model_efforts.insert(first_uid.to_owned(), json!(sorted_reg));
            if let Some(first_eff) = sorted_reg.first() {
                model_default_efforts.insert(first_uid.to_owned(), json!(first_eff));
            }
            if has_fast || has_priority {
                fast_models.push(first_uid.to_owned());
            }
            if has_thinking {
                thinking_models.push(first_uid.to_owned());
            }
            if has_1m || has_default_ctx {
                let mut ctxs = Vec::new();
                if has_default_ctx {
                    ctxs.push("default");
                }
                if has_1m {
                    ctxs.push("1m");
                }
                if ctxs.len() > 1 {
                    model_context_sizes.insert(first_uid.to_owned(), json!(ctxs));
                }
            }
            for (uid, comp_label, full_label) in composites {
                let display_label = if comp_label.contains(" + ") {
                    comp_label
                } else {
                    full_label
                };
                models.push(make_model_option(&uid, &display_label, None, None));
            }
        }

        gui.families.push(DevinCatalogFamily {
            id: first_uid.to_owned(),
            label: fam_label.to_owned(),
            variants: catalog_variants,
        });
    }

    let mut terminal_families = devin_terminal_family_selections(&gui.families);
    let mut seen_terminal_reps: HashSet<String> = terminal_families
        .iter()
        .filter_map(|f| f["model"].as_str().map(str::to_owned))
        .collect();
    for variant_family in devin_terminal_variant_family_selections(&gui.families) {
        if let Some(rep) = variant_family["model"].as_str()
            && seen_terminal_reps.insert(rep.to_owned())
        {
            terminal_families.push(variant_family);
        }
    }

    // Slug-based defaultHiddenModels: hide older versions per line:tier
    let mut newest_by_line: HashMap<String, Vec<u32>> = HashMap::new();
    for (slug, _) in &family_slugs {
        if let Some((line, ver)) = parse_devin_slug_family(slug) {
            newest_by_line
                .entry(line)
                .and_modify(|cur| {
                    if ver > *cur {
                        *cur = ver.clone();
                    }
                })
                .or_insert(ver);
        }
    }
    let mut hidden = Vec::new();
    for (slug, uids) in &family_slugs {
        if let Some((line, ver)) = parse_devin_slug_family(slug)
            && let Some(newest) = newest_by_line.get(&line)
            && ver < *newest
        {
            hidden.extend(uids.iter().cloned());
        }
    }

    let ordered_efforts: Vec<String> = DEVIN_EFFORT_ORDER
        .iter()
        .filter(|e| all_efforts.contains(**e))
        .map(|s| (*s).to_owned())
        .collect();

    let (sub_providers, model_sub_provider) = build_devin_sub_providers(
        &models,
        (!terminal_families.is_empty()).then_some(terminal_families.as_slice()),
    )
    .map(|(sps, msp)| (Some(sps), Some(msp)))
    .unwrap_or((None, None));

    let caps = ProbedCapabilities {
        models,
        default_hidden_models: (!hidden.is_empty()).then_some(hidden),
        efforts: (!ordered_efforts.is_empty()).then_some(ordered_efforts),
        model_efforts: (!model_efforts.is_empty()).then_some(model_efforts),
        model_default_efforts: (!model_default_efforts.is_empty()).then_some(model_default_efforts),
        sub_providers,
        model_sub_provider,
        model_families: (!terminal_families.is_empty()).then_some(terminal_families),
        fast_models: (!fast_models.is_empty()).then_some(fast_models),
        thinking_models: (!thinking_models.is_empty()).then_some(thinking_models),
        context_sizes: (!model_context_sizes.is_empty()).then(|| {
            vec![
                json!({ "id": "default", "label": "Default" }),
                json!({ "id": "1m", "label": "1M" }),
            ]
        }),
        model_context_sizes: (!model_context_sizes.is_empty()).then_some(model_context_sizes),
        ..ProbedCapabilities::default()
    };
    Some((caps, gui))
}

// Devin's ACP session reports current selections during discovery. They
// belong to that temporary session and are not defaults for new threads.
// The base `modelFamilies` relation is model-bound (Terminal), so the GUI
// fallback must never inherit it.
pub(super) fn devin_gui_catalog(base: &ProbedCapabilities) -> ProbedCapabilities {
    ProbedCapabilities {
        default_effort: None,
        model_default_efforts: None,
        model_families: None,
        ..base.clone()
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::native_supervisor::detection::capabilities::base_cap_json;

    #[test]
    fn devin_composite_choices_do_not_add_family_controls() {
        let sample = json!({
            "families": [{
                "family_label": "Fusion",
                "slug": "fusion",
                "variants": [
                    {"model_uid": "pair-one", "label": "Fusion Left + Right"},
                    {"model_uid": "pair-two", "label": "Fusion Other + Right"}
                ]
            }]
        })
        .to_string();
        let (caps, _) = parse_devin_models_json(&sample).expect("devin");
        let efforts = caps.model_efforts.expect("family controls");
        assert_eq!(efforts.get("pair-one"), Some(&json!([])));
        assert!(!efforts.contains_key("pair-two"));
        assert_eq!(caps.models.len(), 2);
        assert!(caps.model_families.is_none());
    }

    #[test]
    fn devin_gui_does_not_inherit_terminal_effort_defaults_or_model_families() {
        let base = ProbedCapabilities {
            default_effort: Some("max".into()),
            model_default_efforts: Some(Map::from_iter([("model".into(), json!("max"))])),
            efforts: Some(vec!["low".into(), "max".into()]),
            model_families: Some(vec![json!({"model": "pair", "label": "Fusion"})]),
            ..Default::default()
        };
        let gui = base_cap_json(&devin_gui_catalog(&base));
        assert!(gui.get("defaultEffort").is_none());
        assert!(gui.get("modelDefaultEfforts").is_none());
        assert!(gui.get("modelFamilies").is_none());
        assert_eq!(gui["efforts"], json!(["low", "max"]));
        assert_eq!(base.default_effort.as_deref(), Some("max"));
        assert!(base.model_families.is_some());
    }

    #[test]
    fn devin_gui_speed_is_scoped_to_matching_pairs_and_regular_variants() {
        let raw = json!({"families":[
            {"family_label":"Fusion", "variants":[
                {"model_uid":"normal", "label":"Fusion (Left High + Right)"},
                {"model_uid":"fast", "label":"Fusion (Left High Fast + Right)"},
                {"model_uid":"other", "label":"Fusion (Left Medium + Right)"},
                {"model_uid":"right", "label":"Fusion (Left + Special)"},
                {"model_uid":"right-fast", "label":"Fusion (Left + Special Fast)"}
            ]},
            {"family_label":"Standalone", "variants":[
                {"model_uid":"plain", "label":"Standalone"},
                {"model_uid":"think", "label":"Standalone Thinking"}
            ]}
        ]});
        let (_, gui) = parse_devin_models_json(&raw.to_string()).expect("catalog");
        assert_eq!(
            gui.fast,
            HashSet::from([
                "normal".to_owned(),
                "fast".to_owned(),
                "right".to_owned(),
                "right-fast".to_owned()
            ])
        );
        assert_eq!(
            gui.effortless,
            HashSet::from(["plain".to_owned(), "think".to_owned()])
        );
    }

    #[test]
    fn parses_devin_models_json_families_and_hidden() {
        let sample = json!({
            "families": [
                {
                    "family_label": "Claude Opus 4.6",
                    "slug": "claude-opus-4.6",
                    "variants": [
                        { "model_uid": "claude-opus-4-6-medium", "label": "Claude Opus 4.6 Medium", "cost_summary": "$5 / 1M" },
                        { "model_uid": "claude-opus-4-6-high", "label": "Claude Opus 4.6 High", "cost_summary": "$5 / 1M" }
                    ]
                },
                {
                    "family_label": "Claude Opus 5",
                    "slug": "claude-opus-5",
                    "variants": [
                        { "model_uid": "claude-opus-5-medium", "label": "Claude Opus 5 Medium" },
                        { "model_uid": "claude-opus-5-medium-fast", "label": "Claude Opus 5 Medium Fast" },
                        { "model_uid": "claude-opus-5-medium-1m", "label": "Claude Opus 5 Medium 1M" }
                    ]
                }
            ]
        })
        .to_string();

        let (caps, _) = parse_devin_models_json(&sample).expect("devin");
        assert_eq!(caps.models.len(), 2);
        assert_eq!(caps.models[0]["label"], "Claude Opus 4.6");
        assert_eq!(caps.models[1]["label"], "Claude Opus 5");
        assert_eq!(
            caps.fast_models,
            Some(vec!["claude-opus-5-medium".to_owned()])
        );
        assert_eq!(
            caps.model_efforts
                .as_ref()
                .unwrap()
                .get("claude-opus-4-6-medium"),
            Some(&json!(["medium", "high"]))
        );
        assert_eq!(
            caps.model_context_sizes
                .as_ref()
                .unwrap()
                .get("claude-opus-5-medium"),
            Some(&json!(["default", "1m"]))
        );
        let hidden = caps.default_hidden_models.unwrap();
        assert!(hidden.contains(&"claude-opus-4-6-medium".to_owned()));
        assert!(!hidden.contains(&"claude-opus-5-medium".to_owned()));
    }

    #[test]
    fn compiles_terminal_and_gui_fusion_model_families() {
        let sample = json!({
            "families": [
                {
                    "family_label": "Claude Opus 5.5",
                    "slug": "claude-opus-5.5",
                    "variants": [
                        { "model_uid": "opus-high", "label": "Claude Opus 5.5 High", "cost_summary": "$5 / 1M" },
                        { "model_uid": "opus-high-fast", "label": "Claude Opus 5.5 High Fast", "cost_summary": "$10 / 1M" },
                        { "model_uid": "opus-xhigh", "label": "Claude Opus 5.5 X-High" },
                        { "model_uid": "opus-extra-high", "label": "Claude Opus 5.5 Extra High Thinking" },
                        { "model_uid": "opus-high-1m", "label": "Claude Opus 5.5 High 1M" }
                    ]
                },
                {
                    "family_label": "SWE-2",
                    "slug": "swe-2",
                    "variants": [
                        { "model_uid": "swe-2-medium", "label": "SWE-2 Medium" },
                        { "model_uid": "swe-2-medium-priority", "label": "SWE-2 Medium Priority" }
                    ]
                },
                {
                    "family_label": "SWE-2.1 Priority",
                    "slug": "swe-2.1-priority",
                    "variants": [
                        { "model_uid": "swe-2-1-priority", "label": "SWE-2.1 Priority" }
                    ]
                },
                {
                    "family_label": "SWE-1.6 Fast",
                    "slug": "swe-1.6-fast",
                    "variants": [
                        { "model_uid": "swe-1-6-fast", "label": "SWE-1.6 Fast" }
                    ]
                },
                {
                    "family_label": "Fusion",
                    "slug": "fusion",
                    "variants": [
                        {
                            "model_uid": "fusion-opus-high-swe2",
                            "label": "Fusion (Claude Opus 5.5 High + SWE-2 Medium)",
                            "cost_summary": "Lead: $5 · Sidekick: Free"
                        },
                        {
                            "model_uid": "fusion-opus-high-fast-swe2",
                            "label": "Fusion (Claude Opus 5.5 High Fast + SWE-2 Medium)"
                        },
                        {
                            "model_uid": "fusion-opus-xhigh-swe16fast",
                            "label": "Fusion (Claude Opus 5.5 X-High + SWE-1.6 Fast)"
                        },
                        {
                            "model_uid": "fusion-opus-high-swe2-prio",
                            "label": "Fusion (Claude Opus 5.5 High + SWE-2 Medium Priority)"
                        },
                        {
                            "model_uid": "fusion-opus-high-swe21-prio",
                            "label": "Fusion (Claude Opus 5.5 High + SWE-2.1 Priority)"
                        },
                        {
                            "model_uid": "fusion-opus-1m-swe2",
                            "label": "Fusion (Claude Opus 5.5 High 1M + SWE-2 Medium)"
                        },
                        {
                            "model_uid": "fusion-effortless-lead",
                            "label": "Fusion (SWE-1.6 Fast + SWE-2 Medium)"
                        },
                        {
                            "model_uid": "fusion-unknown",
                            "label": "Fusion (Unknown + SWE-2 Medium)"
                        }
                    ]
                }
            ]
        })
        .to_string();

        let (caps, gui) = parse_devin_models_json(&sample).expect("catalog");
        // Composite pricing must not populate gui.costs.
        assert!(!gui.costs.contains_key("fusion-opus-high-swe2"));
        assert_eq!(
            gui.costs.get("opus-high").map(String::as_str),
            Some("$5 / 1M")
        );
        // Priority variant collapses into its base SWE-2 model row with fast capability.
        assert!(
            !caps
                .models
                .iter()
                .any(|m| m["id"] == "swe-2-medium-priority")
        );
        assert!(
            caps.models
                .iter()
                .any(|m| m["id"] == "swe-2-medium" && m["label"] == "SWE-2")
        );
        assert!(
            caps.fast_models
                .as_ref()
                .is_some_and(|list| list.contains(&"swe-2-medium".to_owned()))
        );
        // X-High / Extra High normalize into `xhigh`.
        assert_eq!(
            caps.model_efforts.as_ref().unwrap().get("opus-high"),
            Some(&json!(["high", "xhigh"]))
        );

        let term_families = caps.model_families.expect("terminal families");
        // Fusion (2-selector) plus SWE-2 (zero-selector marker for its priority variant).
        assert_eq!(term_families.len(), 2);
        let fusion = &term_families[0];
        assert_eq!(fusion["label"], "Fusion");
        assert_eq!(fusion["model"], "fusion-opus-high-swe2");
        assert_eq!(
            fusion["bindings"],
            json!({ "effort": "model", "fast": "model" })
        );
        assert_eq!(
            fusion["redundantValues"],
            json!({
                "effort": ["", "default"],
                "fast": [false],
                "thinking": [false],
                "contextSize": ["", "default"],
            })
        );
        assert_eq!(fusion["selectors"][0]["labelKey"], "modelSelection.lead");
        assert_eq!(
            fusion["selectors"][1]["labelKey"],
            "modelSelection.sidekick"
        );
        let members = fusion["members"].as_array().unwrap();
        let member_ids: Vec<&str> = members.iter().filter_map(|m| m["model"].as_str()).collect();
        // 1M lead, effortless lead, and unknown lead stay excluded for raw fallback.
        assert_eq!(
            member_ids,
            vec![
                "fusion-opus-high-swe2",
                "fusion-opus-high-fast-swe2",
                "fusion-opus-xhigh-swe16fast",
                "fusion-opus-high-swe2-prio",
                "fusion-opus-high-swe21-prio",
            ]
        );
        // SWE-1.6 Fast is a product name (fast: false), X-High normalizes to xhigh.
        let swe16 = members
            .iter()
            .find(|m| m["model"] == "fusion-opus-xhigh-swe16fast")
            .unwrap();
        assert_eq!(swe16["effort"], "xhigh");
        assert_eq!(swe16["fast"], false);
        let fast_pair = members
            .iter()
            .find(|m| m["model"] == "fusion-opus-high-fast-swe2")
            .unwrap();
        assert_eq!(fast_pair["fast"], true);
        let swe2_term = &term_families[1];
        assert_eq!(swe2_term["label"], "SWE-2");
        assert_eq!(swe2_term["model"], "swe-2-medium");
        assert_eq!(swe2_term["selectors"], json!([]));
        assert_eq!(
            swe2_term["bindings"],
            json!({ "effort": "config", "fast": "config" })
        );

        // GUI relation puts accepted rows first, rebinds effort/fast to config, omits redundantValues.
        let accepted = vec![
            json!({
                "id": "fusion-opus-high-swe2-prio",
                "label": "Fusion (Claude Opus 5.5 High + SWE-2 Medium Priority)"
            }),
            json!({
                "id": "fusion-opus-high-swe2",
                "label": "Fusion (Claude Opus 5.5 High + SWE-2 Medium)"
            }),
        ];
        let gui_families = devin_gui_family_selections(&accepted, &gui.families);
        assert_eq!(gui_families.len(), 1);
        let gf = &gui_families[0];
        assert_eq!(
            gf["bindings"],
            json!({ "effort": "config", "fast": "config" })
        );
        assert!(gf.get("redundantValues").is_none());
        let g_members = gf["members"].as_array().unwrap();
        assert_eq!(g_members[0]["model"], "fusion-opus-high-swe2-prio");
        assert_eq!(g_members[1]["model"], "fusion-opus-high-swe2");
        assert!(g_members[0].get("effort").is_none());
        assert!(g_members[0].get("fast").is_none());
        // Fast sibling collapsed into one tuple, so 4 unique (lead, sidekick) tuples remain.
        assert_eq!(g_members.len(), 4);

        let fast_capable = devin_fast_capable_family_members(&gui_families, &term_families);
        assert_eq!(
            fast_capable,
            HashSet::from(["fusion-opus-high-swe2".to_owned()])
        );

        // Duplicate accepted UIDs for the same GUI tuple invalidate the descriptor.
        let conflicting = vec![
            json!({
                "id": "fusion-opus-high-swe2",
                "label": "Fusion (Claude Opus 5.5 High + SWE-2 Medium)"
            }),
            json!({
                "id": "fusion-opus-high-fast-swe2",
                "label": "Fusion (Claude Opus 5.5 High Fast + SWE-2 Medium)"
            }),
        ];
        assert!(devin_gui_family_selections(&conflicting, &gui.families).is_empty());
    }

    #[test]
    fn merges_standalone_priority_families_and_collapses_swe_gui_variants() {
        let sample = json!({
            "families": [
                {
                    "family_label": "Adaptive",
                    "slug": "adaptive",
                    "variants": [
                        { "model_uid": "adaptive", "label": "Adaptive" }
                    ]
                },
                {
                    "family_label": "SWE-2.1",
                    "slug": "swe-2.1",
                    "variants": [
                        { "model_uid": "swe-2-1-medium", "label": "SWE-2.1 Medium" }
                    ]
                },
                {
                    "family_label": "SWE-2.1 Priority",
                    "slug": "swe-2.1-priority",
                    "variants": [
                        { "model_uid": "swe-2-1-priority", "label": "SWE-2.1 Priority" }
                    ]
                },
                {
                    "family_label": "SWE-2",
                    "slug": "swe-2",
                    "variants": [
                        { "model_uid": "swe-2-high", "label": "SWE-2 High" },
                        { "model_uid": "swe-2-medium-priority", "label": "SWE-2 Medium Priority" }
                    ]
                },
                {
                    "family_label": "SWE-2 Flash",
                    "slug": "swe-2-flash",
                    "variants": [
                        { "model_uid": "swe-2-flash-medium", "label": "SWE-2 Flash Medium" },
                        { "model_uid": "swe-2-flash-medium-priority", "label": "SWE-2 Flash Medium Priority" }
                    ]
                },
                {
                    "family_label": "SWE-1.6 Fast",
                    "slug": "swe-1.6-fast",
                    "variants": [
                        { "model_uid": "swe-1-6-fast", "label": "SWE-1.6 Fast" }
                    ]
                },
                {
                    "family_label": "Claude Opus 5.5",
                    "slug": "claude-opus-5.5",
                    "variants": [
                        { "model_uid": "claude-opus-5-5", "label": "Claude Opus 5.5" }
                    ]
                }
            ]
        })
        .to_string();

        let (caps, gui) = parse_devin_models_json(&sample).expect("catalog");
        let model_labels: Vec<&str> = caps
            .models
            .iter()
            .filter_map(|m| m["label"].as_str())
            .collect();
        assert_eq!(
            model_labels,
            vec![
                "Adaptive",
                "SWE-2.1",
                "SWE-2",
                "SWE-2 Flash",
                "SWE-1.6 Fast",
                "Claude Opus 5.5",
            ]
        );
        // Priority slug shares the base line so older SWE-2 and SWE-2.1 Priority stay hidden together.
        assert_eq!(
            parse_devin_slug_family("swe-2.1-priority"),
            parse_devin_slug_family("swe-2.1")
        );
        let hidden = caps.default_hidden_models.unwrap();
        assert!(hidden.contains(&"swe-2-high".to_owned()));
        assert!(hidden.contains(&"swe-2-medium-priority".to_owned()));
        assert!(!hidden.contains(&"swe-2-1-medium".to_owned()));
        assert!(!hidden.contains(&"swe-2-1-priority".to_owned()));

        // SWE-2.1, SWE-2, and SWE-2 Flash are fast-capable on Terminal.
        let term_fast = caps.fast_models.as_ref().unwrap();
        assert!(term_fast.contains(&"swe-2-1-medium".to_owned()));
        assert!(term_fast.contains(&"swe-2-high".to_owned()));
        assert!(term_fast.contains(&"swe-2-flash-medium".to_owned()));
        assert!(!term_fast.contains(&"swe-1-6-fast".to_owned()));

        // GUI ACP accepted rows collapse into zero-selector fast-bound families.
        let accepted = vec![
            json!({ "id": "adaptive", "label": "Adaptive" }),
            json!({ "id": "swe-2-1-medium", "label": "SWE-2.1 Medium" }),
            json!({ "id": "swe-2-1-priority", "label": "SWE-2.1 Priority" }),
            json!({ "id": "swe-2-high", "label": "SWE-2 High" }),
            json!({ "id": "swe-2-medium-priority", "label": "SWE-2 Medium Priority" }),
            json!({ "id": "swe-2-flash-medium", "label": "SWE-2 Flash Medium" }),
            json!({ "id": "swe-2-flash-medium-priority", "label": "SWE-2 Flash Medium Priority" }),
            json!({ "id": "swe-1-6-fast", "label": "SWE-1.6 Fast" }),
            json!({ "id": "claude-opus-5-5", "label": "Claude Opus 5.5" }),
        ];
        let gui_families = devin_gui_family_selections(&accepted, &gui.families);
        assert_eq!(gui_families.len(), 3);
        let by_label: HashMap<&str, &Value> = gui_families
            .iter()
            .filter_map(|f| f["label"].as_str().map(|l| (l, f)))
            .collect();
        for (label, reg, prio) in [
            ("SWE-2.1", "swe-2-1-medium", "swe-2-1-priority"),
            ("SWE-2", "swe-2-high", "swe-2-medium-priority"),
            (
                "SWE-2 Flash",
                "swe-2-flash-medium",
                "swe-2-flash-medium-priority",
            ),
        ] {
            let fam = by_label[label];
            assert_eq!(fam["model"], reg);
            assert_eq!(fam["selectors"], json!([]));
            assert_eq!(
                fam["bindings"],
                json!({ "effort": "config", "fast": "model" })
            );
            assert_eq!(fam["redundantValues"], json!({ "fast": [false] }));
            assert_eq!(
                fam["members"],
                json!([
                    { "model": reg, "selections": {}, "fast": false },
                    { "model": prio, "selections": {}, "fast": true },
                ])
            );
        }

        let fast_capable = devin_fast_capable_family_members(
            &gui_families,
            caps.model_families.as_deref().unwrap_or(&[]),
        );
        for id in [
            "swe-2-1-medium",
            "swe-2-1-priority",
            "swe-2-high",
            "swe-2-medium-priority",
            "swe-2-flash-medium",
            "swe-2-flash-medium-priority",
        ] {
            assert!(fast_capable.contains(id), "missing fast_capable for {id}");
        }

        // Terminal & GUI sub-providers group only SWE models under "SWE".
        assert_eq!(
            caps.sub_providers,
            Some(vec![json!({ "id": "swe", "label": "SWE" })])
        );
        let term_map = caps.model_sub_provider.as_ref().unwrap();
        assert!(!term_map.contains_key("adaptive"));
        assert!(!term_map.contains_key("claude-opus-5-5"));
        assert_eq!(term_map.get("swe-2-1-medium"), Some(&json!("swe")));
        assert_eq!(term_map.get("swe-2-high"), Some(&json!("swe")));
        assert_eq!(term_map.get("swe-2-flash-medium"), Some(&json!("swe")));
        assert_eq!(term_map.get("swe-1-6-fast"), Some(&json!("swe")));

        let (gui_sps, gui_map) =
            build_devin_sub_providers(&accepted, Some(&gui_families)).expect("gui sub providers");
        assert_eq!(gui_sps, vec![json!({ "id": "swe", "label": "SWE" })]);
        assert!(!gui_map.contains_key("adaptive"));
        assert!(!gui_map.contains_key("claude-opus-5-5"));
        assert_eq!(gui_map.get("swe-2-1-priority"), Some(&json!("swe")));
        assert_eq!(gui_map.get("swe-2-medium-priority"), Some(&json!("swe")));
        assert_eq!(
            gui_map.get("swe-2-flash-medium-priority"),
            Some(&json!("swe"))
        );
        assert_eq!(gui_map.get("swe-1-6-fast"), Some(&json!("swe")));
    }

    #[test]
    fn merges_standalone_priority_when_declared_before_base_and_handles_fallback_swe_labels() {
        let sample = json!({
            "families": [
                {
                    "family_label": "SWE-2.1 Priority",
                    "slug": "swe-2.1-priority",
                    "variants": [
                        { "model_uid": "swe-2-1-priority", "label": "SWE-2.1 Priority" }
                    ]
                },
                {
                    "family_label": "SWE-2.1",
                    "slug": "swe-2.1",
                    "variants": [
                        { "model_uid": "swe-2-1-medium", "label": "SWE-2.1 Medium" }
                    ]
                }
            ]
        })
        .to_string();
        let (caps, gui) = parse_devin_models_json(&sample).expect("catalog");
        assert_eq!(caps.models.len(), 1);
        assert_eq!(caps.models[0]["id"], "swe-2-1-medium");
        assert_eq!(caps.models[0]["label"], "SWE-2.1");

        // Fallback SWE label grouping when ACP exposes models not in catalog.
        let accepted = vec![
            json!({ "id": "swe-3-high", "label": "SWE-3 High" }),
            json!({ "id": "swe-3-priority", "label": "SWE-3 Priority" }),
            json!({ "id": "swe-1-6-fast", "label": "SWE-1.6 Fast" }),
        ];
        let gui_families = devin_gui_family_selections(&accepted, &gui.families);
        assert_eq!(gui_families.len(), 1);
        assert_eq!(gui_families[0]["label"], "SWE-3");
        assert_eq!(gui_families[0]["model"], "swe-3-high");
        assert_eq!(
            gui_families[0]["bindings"],
            json!({ "effort": "config", "fast": "model" })
        );

        let mut term_models = caps.models.clone();
        term_models.push(json!({ "id": "swe-3-high", "label": "SWE-3 High" }));
        let mut term_fams = caps.model_families.clone().unwrap_or_default();
        ensure_terminal_variant_families(&term_models, &mut term_fams, &gui_families);
        assert!(
            term_fams
                .iter()
                .any(|f| f["label"] == "SWE-3" && f["model"] == "swe-3-high")
        );
    }

    #[test]
    fn excludes_fusion_pairs_from_swe_sub_provider() {
        let models = vec![
            json!({ "id": "adaptive", "label": "Adaptive" }),
            json!({ "id": "swe-fusion-pair", "label": "Fusion" }),
            json!({ "id": "swe-2-high", "label": "SWE-2" }),
            json!({ "id": "gpt-6-3-astra", "label": "GPT-6.3 Astra" }),
        ];
        let families = vec![json!({
            "model": "swe-fusion-pair",
            "label": "Fusion",
            "selectors": [
                { "id": "lead", "labelKey": "modelSelection.lead", "options": [{ "id": "a", "label": "A" }] },
                { "id": "sidekick", "labelKey": "modelSelection.sidekick", "options": [{ "id": "b", "label": "B" }] }
            ],
            "bindings": { "effort": "config", "fast": "config" },
            "members": [{ "model": "swe-fusion-pair", "selections": { "lead": "a", "sidekick": "b" } }]
        })];
        let (sps, map) =
            build_devin_sub_providers(&models, Some(&families)).expect("sub providers");
        assert_eq!(sps, vec![json!({ "id": "swe", "label": "SWE" })]);
        assert!(!map.contains_key("adaptive"));
        assert!(!map.contains_key("swe-fusion-pair"));
        assert!(!map.contains_key("gpt-6-3-astra"));
        assert_eq!(map.get("swe-2-high"), Some(&json!("swe")));
    }

    #[test]
    fn excludes_product_named_fusion_and_priority_only_rows_from_gui_fast() {
        let raw = json!({
            "families": [
                {
                    "family_label": "Fusion",
                    "variants": [
                        {
                            "model_uid": "fusion-opus-xhigh-swe16fast",
                            "label": "Fusion (Claude Opus 5.5 X-High + SWE-1.6 Fast)"
                        }
                    ]
                },
                {
                    "family_label": "SWE-2.1",
                    "variants": [
                        { "model_uid": "swe-2-1-medium", "label": "SWE-2.1 Medium" },
                        { "model_uid": "swe-2-1-priority", "label": "SWE-2.1 Priority" }
                    ]
                }
            ]
        });
        let (caps, gui) = parse_devin_models_json(&raw.to_string()).expect("catalog");
        assert!(!gui.fast.contains("fusion-opus-xhigh-swe16fast"));
        assert!(!gui.fast.contains("swe-2-1-medium"));
        assert!(!gui.fast.contains("swe-2-1-priority"));
        assert!(
            caps.fast_models
                .as_deref()
                .unwrap_or(&[])
                .contains(&"swe-2-1-medium".to_owned())
        );
    }

    #[test]
    fn keeps_non_composite_fast_1m_and_thinking_variants_distinct_in_gui_families() {
        let raw = json!({
            "families": [
                {
                    "family_label": "Claude Opus 5",
                    "variants": [
                        { "model_uid": "opus-5-medium", "label": "Claude Opus 5 Medium" },
                        { "model_uid": "opus-5-high-1m", "label": "Claude Opus 5 High 1M" },
                        { "model_uid": "opus-5-high-fast", "label": "Claude Opus 5 High Fast" }
                    ]
                },
                {
                    "family_label": "Standalone",
                    "variants": [
                        { "model_uid": "standalone-thinking", "label": "Standalone Thinking" }
                    ]
                }
            ]
        });
        let (_, gui) = parse_devin_models_json(&raw.to_string()).expect("catalog");
        let accepted = vec![
            json!({ "id": "opus-5-medium", "label": "Claude Opus 5 Medium" }),
            json!({ "id": "opus-5-high-1m", "label": "Claude Opus 5 High 1M" }),
            json!({ "id": "opus-5-high-fast", "label": "Claude Opus 5 High Fast" }),
            json!({ "id": "standalone-thinking", "label": "Standalone Thinking" }),
        ];
        let families = devin_gui_family_selections(&accepted, &gui.families);
        for fam in &families {
            if let Some(members) = fam["members"].as_array() {
                let ids: Vec<&str> = members.iter().filter_map(|m| m["model"].as_str()).collect();
                assert!(!ids.contains(&"opus-5-high-1m"));
                assert!(!ids.contains(&"opus-5-high-fast"));
                assert!(!ids.contains(&"standalone-thinking"));
            }
        }
    }

    #[test]
    fn matches_unique_terminal_model_by_label_when_acp_exposes_different_variant_uid() {
        let terminal_models = vec![json!({ "id": "opus-medium", "label": "Claude Opus 5.5" })];
        let mut terminal_families = Vec::new();
        let gui_families = vec![compile_zero_selector_family(
            "opus-high",
            "Claude Opus 5.5",
            false,
            false,
            vec![json!({ "model": "opus-high", "selections": {} })],
        )];
        ensure_terminal_variant_families(&terminal_models, &mut terminal_families, &gui_families);
        assert_eq!(terminal_families.len(), 1);
        assert_eq!(terminal_families[0]["model"], "opus-medium");
        assert_eq!(terminal_families[0]["label"], "Claude Opus 5.5");
    }

    #[test]
    fn fallback_swe_pairs_bare_base_preserves_orphan_priority_and_handles_whitespace_and_extra_high()
     {
        let accepted = vec![
            json!({ "id": "swe-3", "label": "SWE-3" }),
            json!({ "id": "swe-3-prio", "label": "SWE-3 Priority" }),
            json!({ "id": "swe-orphan-prio", "label": "SWE-2.1 Priority" }),
            json!({ "id": "swe-4-low", "label": "  SWE-4   Low" }),
            json!({ "id": "swe-4-xhigh", "label": "  SWE-4   Extra-High" }),
        ];
        let families = devin_gui_family_selections(&accepted, &[]);
        let by_label: HashMap<&str, &Value> = families
            .iter()
            .filter_map(|f| Some((f["label"].as_str()?, f)))
            .collect();
        let swe3 = by_label.get("SWE-3").expect("SWE-3 collapsed family");
        assert_eq!(swe3["model"], "swe-3");
        assert_eq!(
            swe3["bindings"],
            json!({ "effort": "config", "fast": "model" })
        );
        assert!(!by_label.contains_key("SWE-2.1"));
        let swe4 = by_label.get("SWE-4").expect("SWE-4 collapsed family");
        assert_eq!(
            swe4["bindings"],
            json!({ "effort": "model", "fast": "config" })
        );
        assert_eq!(swe4["members"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn excludes_plus_and_fusion_labels_from_swe_sub_provider_even_without_families() {
        let models = vec![
            json!({ "id": "swe-fusion-raw", "label": "SWE-2 + Claude Opus 5.5" }),
            json!({ "id": "swe-fusion-prefix", "label": "Fusion (SWE-2)" }),
            json!({ "id": "swe-2-high", "label": "SWE-2 High" }),
        ];
        let (_, map) = build_devin_sub_providers(&models, None).expect("sub providers");
        assert!(!map.contains_key("swe-fusion-raw"));
        assert!(!map.contains_key("swe-fusion-prefix"));
        assert_eq!(map.get("swe-2-high"), Some(&json!("swe")));
    }

    #[test]
    fn an_effort_or_fast_pick_names_its_variant() {
        let raw = json!({"families": [
            {"family_label": "Model", "slug": "model", "variants": [
                {"model_uid": "m-low", "label": "Model Low"},
                {"model_uid": "m-high", "label": "Model High"},
                {"model_uid": "m-high-fast", "label": "Model High Fast"},
                {"model_uid": "m-high-1m", "label": "Model High 1M"},
            ]},
        ]});
        let (_, catalog) = parse_devin_models_json(&raw.to_string()).expect("catalog");
        let run = |model: &str, pick: LaunchPick<'_>| variant_in(&catalog.families, model, pick);
        let effort = |effort| LaunchPick {
            effort: Some(effort),
            ..LaunchPick::default()
        };
        let fast = |fast| LaunchPick {
            fast: Some(fast),
            ..LaunchPick::default()
        };
        assert_eq!(run("m-low", LaunchPick::default()), Ok(None));
        assert_eq!(run("m-low", fast(false)), Ok(None));
        assert_eq!(run("m-low", effort("default")), Ok(None));
        assert_eq!(run("m-low", effort("low")), Ok(None));
        assert_eq!(run("m-low", effort("high")), Ok(Some("m-high".into())));
        assert_eq!(run("m-high", fast(true)), Ok(Some("m-high-fast".into())));
        assert_eq!(
            run(
                "m-low",
                LaunchPick {
                    context: Some("1m"),
                    ..effort("high")
                }
            ),
            Ok(Some("m-high-1m".into()))
        );
        assert!(run("m-low", fast(true)).is_err());
        assert!(run("unlisted", effort("high")).is_err());
    }
}
