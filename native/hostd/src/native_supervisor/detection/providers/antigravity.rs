//! Antigravity (`agy`) detection, `agy models` / `agy --help` CLI parsing,
//! Orchestrator planner effort propagation, and built-in `agy acp` dual-runtime
//! (`runtimeVariants` + `presentationCapabilities.gui`) discovery.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::native_supervisor::detection::acp_probe::{AcpProbeOptions, probe_acp_capabilities};
use crate::native_supervisor::detection::binary::{
    parse_semver_triplet, run_command_with_timeout, user_home_dir,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, base_cap_json, canonical_effort_rank,
    capitalize_word, make_model_option, strip_ansi,
};
use crate::native_supervisor::detection::probe_scope;

/// The planner behind each Orchestrator row of the last model list, by row id.
static PLANNERS: Mutex<BTreeMap<String, OrchestratorPlanner>> = Mutex::new(BTreeMap::new());

/// The model an Orchestrator row plans with, which is where its effort goes.
#[derive(Clone)]
pub(crate) struct OrchestratorPlanner {
    pub(crate) label: String,
    pub(crate) efforts: Vec<String>,
}

pub(crate) fn orchestrator_planner(model_id: &str) -> Option<OrchestratorPlanner> {
    PLANNERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(model_id)
        .cloned()
}

const DEFAULT_EFFORT_SLUGS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION: (u32, u32, u32) = (1, 5, 4);
// `agy login --status` first shipped in 1.5.28. Older CLIs may treat an unknown command as a prompt.
pub(crate) const LOGIN_STATUS_MIN_VERSION: (u32, u32, u32) = (1, 5, 28);
const LOGIN_STATUS_TIMEOUT: Duration = Duration::from_secs(20);
const CLI_HELP_TIMEOUT: Duration = Duration::from_secs(5);
const CLI_MODELS_TIMEOUT: Duration = Duration::from_secs(15);
const ACP_PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const CLI_PROFILE_DIR: &str = ".gemini/antigravity-cli";

// Verified against the noninteractive `agy models` output of 1.5.32.
// ACP has its own selection IDs and must retain its separate catalog.
const ANTIGRAVITY_1532_CLI_MODELS: &str = "\
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-carbon-high\tGemini Carbon (High)
gemini-4-carbon-low\tGemini Carbon (Low)
gemini-helium-high\tGemini Helium (High)
gemini-helium-xhigh\tGemini Helium (XHigh)
gemini-helium-medium\tGemini Helium (Medium)
gemini-helium-low\tGemini Helium (Low)
gemini-4-hydrogen-high\tGemini Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)";

#[derive(Clone, Debug)]
pub struct AntigravityVariant {
    pub model: String,
    pub label: Option<String>,
    pub effort: Option<String>,
    pub cli_model: String,
    pub provider: Option<String>,
}

fn known_variant_entry(cli_slug: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match cli_slug {
        "gemini-3.6-flash-medium" => Some(("Gemini 3.6 Flash", "Medium", "Google DeepMind")),
        "gemini-3.6-flash-high" => Some(("Gemini 3.6 Flash", "High", "Google DeepMind")),
        "gemini-3.6-flash-low" => Some(("Gemini 3.6 Flash", "Low", "Google DeepMind")),
        "gemini-3.5-flash-medium" => Some(("Gemini 3.5 Flash", "Medium", "Google DeepMind")),
        "gemini-3.5-flash-high" => Some(("Gemini 3.5 Flash", "High", "Google DeepMind")),
        "gemini-3.5-flash-low" => Some(("Gemini 3.5 Flash", "Low", "Google DeepMind")),
        "gemini-3.1-pro-low" => Some(("Gemini 3.1 Pro", "Low", "Google DeepMind")),
        "gemini-3.1-pro-high" => Some(("Gemini 3.1 Pro", "High", "Google DeepMind")),
        "claude-sonnet-4-6" => Some(("Claude Sonnet 4.6", "Thinking", "Anthropic")),
        "claude-opus-4-6-thinking" => Some(("Claude Opus 4.6", "Thinking", "Anthropic")),
        "gpt-oss-120b-medium" => Some(("GPT-OSS 120B", "Medium", "OpenAI")),
        _ => None,
    }
}

pub(crate) fn normalize_acp_model_selection(model: &str) -> Option<(&'static str, &'static str)> {
    match model {
        "gemini-4-argon-high" => Some(("gemini-4-argon", "High")),
        "gemini-4-argon-medium" => Some(("gemini-4-argon", "Medium")),
        "gemini-4-argon-low" => Some(("gemini-4-argon", "Low")),
        "gemini-3.8-flash-high" => Some(("gemini-3.8-flash", "High")),
        "gemini-3.8-flash-medium" => Some(("gemini-3.8-flash", "Medium")),
        "gemini-3.8-flash-low" => Some(("gemini-3.8-flash", "Low")),
        "gemini-3.7-flash-high" => Some(("gemini-3.7-flash", "High")),
        "gemini-3.7-flash-medium" => Some(("gemini-3.7-flash", "Medium")),
        "gemini-3.7-flash-low" => Some(("gemini-3.7-flash", "Low")),
        "gemini-3.6-flash-high" => Some(("gemini-3.6-flash", "High")),
        "gemini-3.6-flash-medium" => Some(("gemini-3.6-flash", "Medium")),
        "gemini-3.6-flash-low" => Some(("gemini-3.6-flash", "Low")),
        "gemini-3-flash-agent" => Some(("gemini-3.5-flash", "High")),
        "gemini-3.5-flash-low" => Some(("gemini-3.5-flash", "Medium")),
        "gemini-3.5-flash-extra-low" => Some(("gemini-3.5-flash", "Low")),
        "gemini-pro-agent" => Some(("gemini-3.1-pro", "High")),
        "gemini-3.1-pro-low" => Some(("gemini-3.1-pro", "Low")),
        _ => None,
    }
}

fn label_from_id(id: &str) -> String {
    if id.contains(char::is_whitespace) || id.contains('(') || id.contains(')') {
        return id.to_owned();
    }
    id.split([' ', '/', '_', '-'])
        .filter(|s| !s.is_empty())
        .map(|part| {
            let lower = part.to_ascii_lowercase();
            if lower == "xhigh" {
                "XHigh".to_owned()
            } else if matches!(lower.as_str(), "gpt" | "oss" | "glm" | "ai") {
                lower.to_ascii_uppercase()
            } else {
                capitalize_word(&lower)
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn clean_model_id(value: &str) -> String {
    let mut s = value
        .trim()
        .trim_matches('`')
        .trim_matches('\'')
        .trim_matches('"');
    for suffix in [" (default)", " (current)", " (selected)"] {
        let start = s.len().saturating_sub(suffix.len());
        if s.len() >= suffix.len()
            && let Some(tail) = s.get(start..)
            && tail.eq_ignore_ascii_case(suffix)
        {
            s = s[..start].trim_end();
        }
    }
    s.trim().to_owned()
}

pub fn split_model_effort(value: &str) -> Option<(String, String)> {
    let trimmed = value.trim();
    if !trimmed.ends_with(')') {
        return None;
    }
    let open = trimmed.rfind('(')?;
    let model = trimmed[..open].trim();
    let effort = trimmed[open + 1..trimmed.len() - 1].trim();
    if model.is_empty() || effort.is_empty() {
        return None;
    }
    Some((model.to_owned(), effort.to_owned()))
}

fn is_bare_provider_label(label: &str) -> bool {
    matches!(
        label.trim().to_ascii_lowercase().as_str(),
        "google" | "google deepmind" | "anthropic" | "openai"
    )
}

fn normalize_display_label(label_candidate: Option<&str>, effort: Option<&str>) -> Option<String> {
    let cand = label_candidate.map(str::trim).filter(|s| !s.is_empty())?;
    if is_bare_provider_label(cand) {
        return None;
    }
    if let Some(eff) = effort
        && let Some((m, e)) = split_model_effort(cand)
        && e.eq_ignore_ascii_case(eff)
    {
        return Some(m);
    }
    Some(cand.to_owned())
}

fn provider_from_model(model: &str) -> Option<&'static str> {
    if model.starts_with("Gemini ") || model.starts_with("Argon ") {
        Some("Google DeepMind")
    } else if model.starts_with("Claude ") {
        Some("Anthropic")
    } else if model.starts_with("GPT-") {
        Some("OpenAI")
    } else {
        None
    }
}

pub fn model_from_slug(slug: &str) -> String {
    if slug == "gemini-4-argon" {
        return "Argon 4".to_owned();
    }
    if let Some(rest) = slug.strip_prefix("gemini-")
        && let Some((ver, fam)) = rest.split_once('-')
        && !ver.is_empty()
        && ver
            .split('.')
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
    {
        return format!("Gemini {ver} {}", label_from_id(fam))
            .trim()
            .to_owned();
    }
    if let Some(rest) = slug.strip_prefix("claude-") {
        let parts: Vec<&str> = rest.split('-').collect();
        if parts.len() == 3
            && matches!(parts[0], "opus" | "sonnet" | "haiku")
            && parts[1].chars().all(|c| c.is_ascii_digit())
            && parts[2].chars().all(|c| c.is_ascii_digit())
        {
            return format!(
                "Claude {} {}.{}",
                label_from_id(parts[0]),
                parts[1],
                parts[2]
            );
        }
    }
    if let Some(rest) = slug.strip_prefix("gpt-oss-") {
        let upper = if rest.to_ascii_lowercase().ends_with('b') {
            format!("{}B", &rest[..rest.len() - 1])
        } else {
            rest.to_owned()
        };
        return format!("GPT-OSS {upper}").trim().to_owned();
    }
    label_from_id(slug)
}

fn split_slug_model(
    value: &str,
    provider: Option<&str>,
    effort_slugs: &[String],
    label_candidate: Option<&str>,
) -> Option<AntigravityVariant> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        || (label_candidate.is_none() && !value.contains('-'))
    {
        return None;
    }
    let normalized = value.to_ascii_lowercase();
    let mut sorted_slugs: Vec<String> = effort_slugs
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    sorted_slugs.sort_by_key(|s| std::cmp::Reverse(s.len()));

    let matched_slug = sorted_slugs
        .iter()
        .find(|eff| normalized.ends_with(&format!("-{eff}")))
        .cloned();
    let effort = matched_slug.as_deref().map(label_from_id);
    let base_slug = match matched_slug {
        Some(ref eff) => &normalized[..normalized.len() - eff.len() - 1],
        None => normalized.as_str(),
    };
    let known = known_variant_entry(&normalized);
    let display_label = normalize_display_label(label_candidate, effort.as_deref());
    let slug_fallback = model_from_slug(base_slug);

    if effort.is_none() {
        if let Some((known_model, _, known_prov)) = known {
            return Some(AntigravityVariant {
                model: normalized.clone(),
                label: Some(display_label.unwrap_or_else(|| known_model.to_owned())),
                effort: None,
                cli_model: normalized,
                provider: provider
                    .map(str::to_owned)
                    .or_else(|| Some(known_prov.to_owned())),
            });
        }
        let label = display_label.unwrap_or_else(|| slug_fallback.clone());
        let resolved_prov = provider
            .map(str::to_owned)
            .or_else(|| provider_from_model(&label).map(str::to_owned))
            .or_else(|| provider_from_model(&slug_fallback).map(str::to_owned));
        return Some(AntigravityVariant {
            model: base_slug.to_owned(),
            label: Some(label),
            effort: None,
            cli_model: normalized,
            provider: resolved_prov,
        });
    }

    let label = display_label
        .or_else(|| known.map(|(m, _, _)| m.to_owned()))
        .unwrap_or_else(|| slug_fallback.clone());
    let resolved_prov = provider
        .map(str::to_owned)
        .or_else(|| known.map(|(_, _, p)| p.to_owned()))
        .or_else(|| provider_from_model(&label).map(str::to_owned))
        .or_else(|| provider_from_model(&slug_fallback).map(str::to_owned));
    Some(AntigravityVariant {
        model: base_slug.to_owned(),
        label: Some(label),
        effort,
        cli_model: normalized,
        provider: resolved_prov,
    })
}

fn split_cli_model(
    value: &str,
    provider: Option<&str>,
    effort_slugs: &[String],
    label_candidate: Option<&str>,
) -> Option<AntigravityVariant> {
    let cleaned = clean_model_id(value);
    if let Some((model, effort)) = split_model_effort(&cleaned) {
        return Some(AntigravityVariant {
            model: model.clone(),
            label: Some(model.clone()),
            effort: Some(effort.clone()),
            cli_model: format!("{model} ({effort})"),
            provider: provider.map(str::to_owned),
        });
    }
    split_slug_model(&cleaned, provider, effort_slugs, label_candidate)
}

fn sort_efforts(efforts: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut unique: Vec<String> = efforts
        .iter()
        .filter(|e| !e.is_empty() && seen.insert((*e).clone()))
        .cloned()
        .collect();
    unique.sort_by(|a, b| {
        let ia = canonical_effort_rank(a);
        let ib = canonical_effort_rank(b);
        match (ia, ib) {
            (Some(la), Some(lb)) => la.cmp(&lb),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.cmp(b),
        }
    });
    unique
}

fn orchestrator_family(label: &str) -> Option<&str> {
    let trimmed = label.trim();
    let prefix = "orchestrator";
    let head = trimmed.get(..prefix.len())?;
    if !head.eq_ignore_ascii_case(prefix) {
        return None;
    }
    let rest = trimmed.get(prefix.len()..)?.trim_start();
    let inner = rest.strip_prefix('(')?.strip_suffix(')')?.trim();
    (!inner.is_empty()).then_some(inner)
}

pub fn build_antigravity_model_capabilities(variants: &[AntigravityVariant]) -> ProbedCapabilities {
    build_antigravity_model_capabilities_with_options(variants, true)
}

fn build_antigravity_model_capabilities_with_options(
    variants: &[AntigravityVariant],
    propagate_orchestrator: bool,
) -> ProbedCapabilities {
    let mut models: Vec<Value> = Vec::new();
    let mut model_efforts: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut seen = HashSet::new();

    for v in variants {
        if seen.insert(v.model.clone()) {
            let label = v.label.clone().unwrap_or_else(|| label_from_id(&v.model));
            models.push(make_model_option(
                &v.model,
                &label,
                v.provider.as_deref(),
                None,
            ));
        }
        let effs = model_efforts.entry(v.model.clone()).or_default();
        if let Some(ref eff) = v.effort {
            effs.push(eff.clone());
        }
    }

    for effs in model_efforts.values_mut() {
        *effs = sort_efforts(effs);
    }

    // Orchestrator planner effort propagation: e.g. `Orchestrator (Neon)` -> `Gemini 4 Neon`.
    // Only applies to the CLI surface (`agy --settings`); `agy acp` rejects every `thought_level`
    // on Orchestrator models.
    if propagate_orchestrator {
        let snapshot = model_efforts.clone();
        for m in &models {
            let Some(id) = m["id"].as_str() else {
                continue;
            };
            if model_efforts.get(id).is_some_and(|e| !e.is_empty()) {
                continue;
            }
            let label = m["label"].as_str().unwrap_or("");
            if let Some(family) = orchestrator_family(label) {
                let suffix = format!(" {}", family.to_ascii_lowercase());
                for cand in &models {
                    let Some(cand_id) = cand["id"].as_str() else {
                        continue;
                    };
                    let cand_label = cand["label"].as_str().unwrap_or("").trim();
                    if orchestrator_family(cand_label).is_some()
                        || !cand_label.to_ascii_lowercase().ends_with(&suffix)
                    {
                        continue;
                    }
                    if let Some(effs) = snapshot.get(cand_id)
                        && !effs.is_empty()
                    {
                        let planner = OrchestratorPlanner {
                            label: cand_label.to_owned(),
                            efforts: effs.clone(),
                        };
                        PLANNERS
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .insert(id.to_owned(), planner);
                        model_efforts.insert(id.to_owned(), effs.clone());
                        break;
                    }
                }
            }
        }
    }

    let flat_efforts: Vec<String> = model_efforts.values().flatten().cloned().collect();
    let all_efforts = sort_efforts(&flat_efforts);
    let default_effort = if all_efforts.iter().any(|e| e == "Medium") {
        Some("Medium".to_owned())
    } else {
        all_efforts.first().cloned()
    };

    let mut me_map = Map::new();
    for (k, v) in model_efforts {
        me_map.insert(k, Value::Array(v.into_iter().map(Value::String).collect()));
    }

    ProbedCapabilities {
        models,
        efforts: Some(Vec::new()),
        default_effort,
        model_efforts: Some(me_map),
        ..ProbedCapabilities::default()
    }
}

fn gemini_model_id_from_label(label: &str) -> Option<String> {
    let trimmed = label.trim();
    let head = trimmed.get(..7)?;
    if !head.eq_ignore_ascii_case("gemini ") {
        return None;
    }
    let rest = trimmed.get(7..)?.trim();
    let (ver, fam_raw) = rest.split_once(char::is_whitespace)?;
    if ver.is_empty()
        || !ver
            .split('.')
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in fam_raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_matches('-');
    (!slug.is_empty()).then(|| format!("gemini-{ver}-{slug}"))
}

pub fn build_antigravity_acp_model_capabilities(models: &[Value]) -> ProbedCapabilities {
    let default_effort_slugs: Vec<String> = DEFAULT_EFFORT_SLUGS
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let variants: Vec<AntigravityVariant> = models
        .iter()
        .filter_map(|m| {
            let id = m["id"].as_str()?;
            let raw_label = m["label"].as_str().unwrap_or(id);
            let desc = m["description"].as_str();
            let parts = split_model_effort(raw_label);
            let mapped = normalize_acp_model_selection(id);
            let (norm_model, effort) = if let Some((mid, eff)) = mapped {
                (Some(mid.to_owned()), Some(eff.to_owned()))
            } else if let Some((ref pm, ref pe)) = parts {
                (gemini_model_id_from_label(pm), Some(pe.clone()))
            } else {
                (None, None)
            };
            match (norm_model, effort) {
                (Some(nm), Some(eff)) => Some(AntigravityVariant {
                    label: Some(
                        parts
                            .map(|(m, _)| m)
                            .unwrap_or_else(|| model_from_slug(&nm)),
                    ),
                    model: nm,
                    effort: Some(eff),
                    cli_model: id.to_owned(),
                    provider: Some(desc.unwrap_or("Google DeepMind").to_owned()),
                }),
                _ => split_slug_model(id, desc, &default_effort_slugs, Some(raw_label))
                    .filter(|v| v.effort.is_some())
                    .or_else(|| {
                        Some(AntigravityVariant {
                            model: id.to_owned(),
                            label: Some(raw_label.to_owned()),
                            effort: None,
                            cli_model: id.to_owned(),
                            provider: desc.map(str::to_owned),
                        })
                    }),
            }
        })
        .collect();
    build_antigravity_model_capabilities_with_options(&variants, false)
}

pub fn parse_antigravity_efforts_help(raw: &str) -> Vec<String> {
    let clean = strip_ansi(raw);
    let lines: Vec<&str> = clean.lines().collect();
    let Some(idx) = lines.iter().position(|l| l.contains("--effort")) else {
        return Vec::new();
    };
    let mut block = lines[idx].to_owned();
    for line in &lines[idx + 1..] {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            break;
        }
        block.push(' ');
        block.push_str(trimmed);
    }
    if let Some(open) = block.find('(')
        && let Some(rel_close) = block[open + 1..].find(')')
    {
        let inner = &block[open + 1..open + 1 + rel_close];
        if inner.contains('|') {
            return inner
                .split('|')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
        }
    }
    Vec::new()
}

fn is_skippable_line(line: &str) -> bool {
    if line.is_empty()
        || line
            .chars()
            .all(|c| matches!(c, '-' | '\u{2014}' | '_' | '=' | ' '))
    {
        return true;
    }
    let lower = line.to_ascii_lowercase();
    lower == "models"
        || lower == "models:"
        || lower == "available models"
        || lower == "available models:"
        || lower.starts_with("usage")
        || lower.starts_with("fetching available models")
}

fn split_multi_space_or_tab(line: &str) -> Vec<String> {
    if line.contains('\t') {
        return line
            .split('\t')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
    }
    let mut cells = Vec::new();
    let mut cur = String::new();
    let mut space_run = 0usize;
    for ch in line.chars() {
        if ch == ' ' {
            space_run += 1;
            if space_run < 2 {
                cur.push(ch);
            } else if space_run == 2 && cur.ends_with(' ') {
                cur.pop();
                let trimmed = cur.trim();
                if !trimmed.is_empty() {
                    cells.push(trimmed.to_owned());
                }
                cur.clear();
            }
        } else {
            space_run = 0;
            cur.push(ch);
        }
    }
    let trimmed = cur.trim();
    if !trimmed.is_empty() {
        cells.push(trimmed.to_owned());
    }
    cells
}

fn candidate_from_cells(cells: &[String], effort_slugs: &[String]) -> Option<AntigravityVariant> {
    let normalized: Vec<String> = cells
        .iter()
        .map(|c| clean_model_id(c))
        .filter(|c| !c.is_empty())
        .collect();
    let id = normalized.first()?;
    if matches!(id.to_ascii_lowercase().as_str(), "id" | "model" | "name") {
        return None;
    }
    if normalized
        .iter()
        .all(|c| c.trim_matches(':').bytes().all(|b| b == b'-') && c.len() >= 3)
    {
        return None;
    }
    let label_cand = normalized.get(1).map(String::as_str);
    let desc_cand = normalized.get(2).map(String::as_str);
    split_cli_model(id, desc_cand, effort_slugs, label_cand)
}

pub fn parse_antigravity_model_variants_output(
    raw: &str,
    effort_slugs: &[String],
) -> Vec<AntigravityVariant> {
    let text = strip_ansi(raw);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for segment in trimmed.split(['\r', '\n']) {
        let mut line = segment.trim();
        for prefix in ["- ", "* ", "\u{2022} "] {
            if let Some(rest) = line.strip_prefix(prefix) {
                line = rest.trim();
            }
        }
        if is_skippable_line(line) {
            continue;
        }
        let cand = if line.starts_with('|') && line.ends_with('|') {
            let cells: Vec<String> = line[1..line.len() - 1]
                .split('|')
                .map(|c| c.trim().to_owned())
                .collect();
            candidate_from_cells(&cells, effort_slugs)
        } else {
            let cells = split_multi_space_or_tab(line);
            if cells.len() > 1 {
                candidate_from_cells(&cells, effort_slugs)
            } else {
                let id = clean_model_id(line);
                if id.is_empty() || !id.contains(['.', '/', '-']) {
                    None
                } else {
                    split_cli_model(&id, None, effort_slugs, None)
                }
            }
        };
        if let Some(v) = cand
            && seen.insert(v.cli_model.clone())
        {
            out.push(v);
        }
    }
    out
}

fn cli_approval_policies(include_auto: bool) -> Vec<Value> {
    let mut policies = vec![
        json!({ "id": "default", "label": "Request Review" }),
        json!({ "id": "accept-edits", "label": "Accept Edits" }),
    ];
    if include_auto {
        policies.push(json!({ "id": "auto", "label": "Auto" }));
    }
    policies.push(json!({ "id": "yolo", "label": "Trusted" }));
    policies
}

fn thread_title_commands() -> Vec<Value> {
    vec![json!({
        "command": "goal",
        "argumentSubcommands": ["set", "update", "edit"],
        "controlArguments": ["status", "clear", "off", "stop", "reset"],
    })]
}

/// A native, successful quota report proves this CLI can access the account.
/// A config directory by itself does not.
pub(super) fn confirm_usage_auth(status: &mut Value, snapshot: &Value) -> bool {
    if status["kind"] != "antigravity"
        || status["installed"] != true
        || status["authState"] != "unknown"
        || snapshot["providerId"] != "antigravity"
        || snapshot["status"] != "ok"
        || !snapshot["windows"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
    {
        return false;
    }
    status["authState"] = json!("authenticated");
    for mode in ["gui", "terminal"] {
        if status["presentationAuthStates"][mode] == "unknown" {
            status["presentationAuthStates"][mode] = json!("authenticated");
        }
    }
    for id in ["cli", "acp"] {
        if status["runtimeVariants"][id]["authState"] == "unknown" {
            status["runtimeVariants"][id]["authState"] = json!("authenticated");
        }
    }
    true
}

pub fn probe_antigravity(
    bin: Option<&Path>,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let has_api_key = instance_env
        .and_then(|env| env.get("AGY_API_KEY").cloned())
        .or_else(|| crate::native_supervisor::detection::probe_scope::host_env("AGY_API_KEY"))
        .is_some_and(|key| !key.trim().is_empty());
    probe_with_auth_context(
        bin,
        version,
        has_api_key,
        user_home_dir().as_deref(),
        instance_env,
    )
}

/// `agy login --status` exits 0 when signed in and 1 when not. A slow answer is
/// not a sign-out: the CLI reads the system keychain and may renew its token
/// first, so an existing CLI profile then counts as signed in.
fn login_state(status_code: Option<i32>, timed_out: bool, has_profile: bool) -> &'static str {
    match status_code {
        Some(0) => "authenticated",
        Some(1) => "missing",
        _ if timed_out && has_profile => "authenticated",
        _ => "unknown",
    }
}

fn lowercase_acp_model_capabilities(
    gui_caps: &mut ProbedCapabilities,
    models: ProbedCapabilities,
    default_effort_override: Option<&str>,
) {
    gui_caps.models = models.models;
    gui_caps.efforts = models.efforts.map(|efforts| {
        efforts
            .into_iter()
            .map(|e| e.to_ascii_lowercase())
            .collect()
    });
    gui_caps.default_effort = default_effort_override
        .map(str::to_owned)
        .or_else(|| models.default_effort.map(|e| e.to_ascii_lowercase()));
    gui_caps.model_efforts = models.model_efforts.map(|mut efforts| {
        for values in efforts.values_mut().filter_map(Value::as_array_mut) {
            for value in values {
                if let Value::String(level) = value {
                    level.make_ascii_lowercase();
                }
            }
        }
        efforts
    });
}

fn probe_with_auth_context(
    bin: Option<&Path>,
    version: Option<&str>,
    has_api_key: bool,
    home: Option<&Path>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    probe_with_auth_context_and_login_timeout(
        bin,
        version,
        has_api_key,
        home,
        instance_env,
        LOGIN_STATUS_TIMEOUT,
    )
}

fn probe_with_auth_context_and_login_timeout(
    bin: Option<&Path>,
    version: Option<&str>,
    has_api_key: bool,
    home: Option<&Path>,
    instance_env: Option<&BTreeMap<String, String>>,
    login_status_timeout: Duration,
) -> ProviderStatusOverlay {
    let mut probe_env = instance_env.cloned().unwrap_or_default();
    crate::native_supervisor::detection_usage::apply_base_spawn_env("antigravity", &mut probe_env);

    let cli_version = version.and_then(parse_semver_triplet);
    let supports_login = cli_version.is_some_and(|v| v >= LOGIN_STATUS_MIN_VERSION);
    let login_command = if supports_login { "agy login" } else { "agy" };
    let (auth_state_cli, live_auth_proven) = if has_api_key {
        (Some("authenticated".to_owned()), true)
    } else if let Some(exe) = bin.filter(|_| supports_login) {
        let result = run_command_with_timeout(
            exe,
            &["login", "--status"],
            &probe_env,
            home,
            login_status_timeout,
        );
        let has_profile = home.is_some_and(|home| home.join(CLI_PROFILE_DIR).is_dir());
        (
            Some(login_state(result.status_code, result.timed_out, has_profile).to_owned()),
            result.status_code == Some(0),
        )
    } else {
        let state = home.map(|home| {
            if [".gemini/antigravity/auth.json", ".agy/auth.json"]
                .iter()
                .any(|path| {
                    home.join(path)
                        .metadata()
                        .is_ok_and(|meta| meta.is_file() && meta.len() > 2)
                })
            {
                "authenticated".to_owned()
            } else if home.join(CLI_PROFILE_DIR).is_dir() {
                "unknown".to_owned()
            } else {
                "missing".to_owned()
            }
        });
        let proven = state.as_deref() == Some("authenticated");
        (state, proven)
    };

    // Only invoke live model/ACP probes once sign-in is proven (not merely
    // preserved by a timed-out `login --status` heuristic): on signed-out or
    // expired installs `agy` can launch an interactive browser login flow.
    let can_probe_live = cli_version.is_some() && live_auth_proven;

    let acp_installed =
        bin.is_some() && cli_version.is_some_and(|v| v >= ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION);

    let (live_help_out, live_models_out, live_acp_out) = if let Some(exe) =
        bin.filter(|_| can_probe_live)
    {
        let distro = probe_scope::current();
        std::thread::scope(|s| {
            let env_ref = &probe_env;
            let help_h = s.spawn({
                let distro = distro.clone();
                move || {
                    probe_scope::run_in(distro, || {
                        run_command_with_timeout(exe, &["--help"], env_ref, home, CLI_HELP_TIMEOUT)
                    })
                }
            });
            let models_h = s.spawn({
                let distro = distro.clone();
                move || {
                    probe_scope::run_in(distro, || {
                        run_command_with_timeout(
                            exe,
                            &["models"],
                            env_ref,
                            home,
                            CLI_MODELS_TIMEOUT,
                        )
                    })
                }
            });
            let acp_res = if acp_installed {
                let opts = AcpProbeOptions {
                    args: &["acp", "--app-data-dir", "antigravity-acp"],
                    env: probe_env.clone(),
                    timeout: ACP_PROBE_TIMEOUT,
                    preserve_empty_model_efforts: true,
                    ..AcpProbeOptions::default()
                };
                probe_acp_capabilities(exe, &opts)
            } else {
                None
            };
            (
                Some(help_h.join().unwrap_or_default()),
                Some(models_h.join().unwrap_or_default()),
                acp_res,
            )
        })
    } else {
        (None, None, None)
    };

    let live_auto_supported = live_acp_out.as_ref().is_some_and(|acp| {
        acp.approval_policies
            .iter()
            .any(|policy| policy["id"].as_str() == Some("auto"))
    });

    let mut cli_caps = ProbedCapabilities {
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(cli_approval_policies(live_auto_supported)),
        default_approval_policy: Some("yolo".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "yolo" })),
        auto_approval: live_auto_supported.then(|| json!({ "approvalPolicy": "auto" })),
        supports_resume: Some(true),
        supports_one_shot: Some(true),
        supports_direct_input: Some(true),
        live_input_mode: Some("terminal".to_owned()),
        presentation_mode: Some("terminal".to_owned()),
        presentation_modes: Some(vec!["terminal".to_owned()]),
        mcp_scope: Some(json!({ "terminal": "none", "gui": "none" })),
        thread_title_commands: Some(thread_title_commands()),
        utility_rank: Some(50),
        ..ProbedCapabilities::default()
    };

    let effort_slugs: Vec<String> = DEFAULT_EFFORT_SLUGS
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    if bin.is_some() && cli_version.is_none() {
        // A cold version probe can time out. Let the CLI choose until refresh
        // rather than saving a retired model from the older catalog.
        cli_caps.models = vec![make_model_option("auto", "Auto", None, None)];
    } else if bin.is_some() {
        // Seed from verified static selections, then replace with live `agy models`
        // discovery when authenticated so newly added models and effort ladders
        // appear without code changes.
        let fallback_variants: Vec<_> = if cli_version.is_some_and(|v| v >= (1, 5, 32)) {
            parse_antigravity_model_variants_output(ANTIGRAVITY_1532_CLI_MODELS, &effort_slugs)
        } else {
            [
                "gemini-3.6-flash-medium",
                "gemini-3.6-flash-high",
                "gemini-3.6-flash-low",
                "gemini-3.5-flash-medium",
                "gemini-3.5-flash-high",
                "gemini-3.5-flash-low",
                "gemini-3.1-pro-low",
                "gemini-3.1-pro-high",
                "claude-sonnet-4-6",
                "claude-opus-4-6-thinking",
                "gpt-oss-120b-medium",
            ]
            .iter()
            .filter_map(|id| split_cli_model(id, None, &effort_slugs, None))
            .collect()
        };
        let mut live_variants = Vec::new();
        if let Some(models_out) = live_models_out.as_ref().filter(|out| out.ok) {
            let live_effort_slugs = live_help_out
                .as_ref()
                .map(|help_out| {
                    let help_raw = format!("{}\n{}", help_out.stdout, help_out.stderr);
                    parse_antigravity_efforts_help(&help_raw)
                })
                .filter(|efforts| !efforts.is_empty())
                .unwrap_or(effort_slugs);
            let models_raw = if !models_out.stdout.trim().is_empty() {
                &models_out.stdout
            } else {
                &models_out.stderr
            };
            live_variants = parse_antigravity_model_variants_output(models_raw, &live_effort_slugs);
        }
        let chosen_variants = if live_variants.is_empty() {
            &fallback_variants
        } else {
            &live_variants
        };
        let models = build_antigravity_model_capabilities(chosen_variants);
        cli_caps.models = models.models;
        cli_caps.efforts = models.efforts;
        cli_caps.default_effort = models.default_effort;
        cli_caps.model_efforts = models.model_efforts;
    }

    let mut gui_caps = ProbedCapabilities {
        runtime_label: Some("ACP".to_owned()),
        show_runtime_label_in_picker: Some(false),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        // Auto requires the OS terminal sandbox and an eligible account; only
        // advertise it once a live `agy acp` probe confirms it is offered.
        approval_policies: Some(vec![
            json!({ "id": "default", "label": "Default" }),
            json!({ "id": "accept-edits", "label": "Accept edits" }),
            json!({ "id": "never", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("never".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "never" })),
        auto_approval: None,
        supports_resume: Some(true),
        supports_one_shot: Some(false),
        supports_direct_input: Some(true),
        live_input_mode: Some("server".to_owned()),
        presentation_mode: Some("gui".to_owned()),
        presentation_modes: Some(vec!["gui".to_owned()]),
        mcp_scope: Some(json!({ "gui": "launch" })),
        thread_title_commands: Some(thread_title_commands()),
        ..ProbedCapabilities::default()
    };

    let mut acp_auth_state: Option<String> = None;
    let mut acp_session_established: Option<bool> = None;
    let mut acp_provider_metadata: Option<Value> = None;

    if acp_installed {
        let fallback_models = if cli_version.is_some_and(|v| v >= (1, 5, 32)) {
            let catalog: &[(&str, &str, &str, &[&str])] = &[
                (
                    "gemini-4-neon",
                    "Gemini Neon",
                    "Google DeepMind",
                    &["Low", "Medium", "High", "XHigh"],
                ),
                (
                    "gemini-4-carbon",
                    "Gemini Carbon",
                    "Google DeepMind",
                    &["Low", "Medium", "High"],
                ),
                (
                    "gemini-helium",
                    "Gemini Helium",
                    "Google DeepMind",
                    &["Low", "Medium", "High", "XHigh"],
                ),
                (
                    "gemini-4-hydrogen",
                    "Gemini Hydrogen",
                    "Google DeepMind",
                    &["Low", "Medium", "High", "XHigh"],
                ),
                (
                    "gemini-pro-orchestrator-neon",
                    "Orchestrator (Neon)",
                    "Google DeepMind",
                    &[],
                ),
                (
                    "gemini-pro-orchestrator",
                    "Orchestrator (Carbon)",
                    "Google DeepMind",
                    &[],
                ),
                (
                    "claude-opus-5-5",
                    "Claude Opus 5.5",
                    "Anthropic",
                    &["Low", "Medium", "High"],
                ),
                (
                    "claude-sonnet-5-5",
                    "Claude Sonnet 5.5",
                    "Anthropic",
                    &["Low", "Medium", "High"],
                ),
            ];
            let variants: Vec<_> = catalog
                .iter()
                .flat_map(|(id, label, provider, efforts)| {
                    if efforts.is_empty() {
                        vec![AntigravityVariant {
                            model: (*id).to_owned(),
                            label: Some((*label).to_owned()),
                            effort: None,
                            cli_model: (*id).to_owned(),
                            provider: Some((*provider).to_owned()),
                        }]
                    } else {
                        efforts
                            .iter()
                            .map(|effort| AntigravityVariant {
                                model: (*id).to_owned(),
                                label: Some((*label).to_owned()),
                                effort: Some((*effort).to_owned()),
                                cli_model: (*id).to_owned(),
                                provider: Some((*provider).to_owned()),
                            })
                            .collect()
                    }
                })
                .collect();
            build_antigravity_model_capabilities_with_options(&variants, false)
        } else {
            let models: Vec<Value> = [
                "gemini-4-argon-high",
                "gemini-4-argon-medium",
                "gemini-4-argon-low",
                "gemini-3.8-flash-high",
                "gemini-3.8-flash-medium",
                "gemini-3.8-flash-low",
                "gemini-3.7-flash-high",
                "gemini-3.7-flash-medium",
                "gemini-3.7-flash-low",
                "gemini-3.6-flash-high",
                "gemini-3.6-flash-medium",
                "gemini-3.6-flash-low",
                "gemini-3-flash-agent",
                "gemini-3.5-flash-low",
                "gemini-3.5-flash-extra-low",
                "gemini-pro-agent",
                "gemini-3.1-pro-low",
            ]
            .iter()
            .map(|id| json!({ "id": id }))
            .collect();
            build_antigravity_acp_model_capabilities(&models)
        };
        lowercase_acp_model_capabilities(
            &mut gui_caps,
            fallback_models,
            cli_version
                .is_some_and(|v| v >= (1, 5, 32))
                .then_some("high"),
        );

        if let Some(acp) = live_acp_out {
            acp_session_established = Some(acp.session_established);
            if acp.session_established {
                acp_auth_state = Some("authenticated".to_owned());
            } else if acp.auth_state.as_deref() == Some("missing") {
                acp_auth_state = Some("missing".to_owned());
            }
            if !acp.models.is_empty() {
                if acp.efforts.as_ref().is_some_and(|e| !e.is_empty()) {
                    gui_caps.models = acp.models;
                    gui_caps.sub_providers = acp.sub_providers;
                    gui_caps.model_sub_provider = acp.model_sub_provider;
                    gui_caps.efforts = acp.efforts;
                    gui_caps.default_effort = acp.default_effort;
                    gui_caps.model_efforts = acp.model_efforts;
                    gui_caps.model_default_efforts = acp.model_default_efforts;
                    gui_caps.thinking_models = acp.thinking_models;
                    gui_caps.fast_models = acp.fast_models;
                    gui_caps.context_sizes = acp.context_sizes;
                    gui_caps.model_context_sizes = acp.model_context_sizes;
                } else {
                    let collapsed = build_antigravity_acp_model_capabilities(&acp.models);
                    lowercase_acp_model_capabilities(&mut gui_caps, collapsed, None);
                }
            }
            if !acp.modes.is_empty() {
                gui_caps.modes = Some(acp.modes);
            }
            if !acp.approval_policies.is_empty() {
                let mut pols = acp.approval_policies;
                if !pols.iter().any(|p| p["id"].as_str() == Some("never")) {
                    pols.push(json!({ "id": "never", "label": "Trusted" }));
                }
                gui_caps.auto_approval = pols
                    .iter()
                    .any(|p| p["id"].as_str() == Some("auto"))
                    .then(|| json!({ "approvalPolicy": "auto" }));
                gui_caps.approval_policies = Some(pols);
            }
            if !acp.slash_commands.is_empty() {
                gui_caps.slash_commands = Some(acp.slash_commands);
            }
            gui_caps.supports_resume = Some(acp.supports_resume);
            if let Some(tier_name) = acp
                .acp_meta
                .as_ref()
                .and_then(|m| m["antigravity"]["tier"]["name"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                acp_provider_metadata = Some(json!({ "plan": tier_name }));
            }
        }
    }

    let mut cli_cap_obj = base_cap_json(&cli_caps);
    cli_cap_obj["runtimeLabel"] = json!("CLI");
    cli_cap_obj["presentationModes"] = json!(["terminal"]);

    let gui_cap_obj = base_cap_json(&gui_caps);
    if acp_installed {
        // Keep the CLI variant terminal-only, but advertise both surfaces
        // on the merged row so the picker can reach the installed ACP.
        cli_caps.presentation_modes = Some(vec!["terminal".into(), "gui".into()]);

        cli_caps.presentation_capabilities = Some(json!({ "gui": gui_cap_obj }));
    }

    let cli_auth = auth_state_cli
        .clone()
        .unwrap_or_else(|| "unknown".to_owned());
    let acp_auth = acp_auth_state.unwrap_or_else(|| cli_auth.clone());
    let mut runtime_variants = Map::new();
    let with_version = |mut variant: Value| {
        if let Some(version) = version {
            variant["version"] = json!(version);
        }
        variant
    };
    runtime_variants.insert(
        "cli".into(),
        with_version(json!({
            "presentationMode": "terminal",
            "installed": bin.is_some(),
            "authState": cli_auth,
            "authUsesProviderLogin": true,
            "loginCommand": login_command,
            "capabilities": cli_cap_obj,
        })),
    );
    if acp_installed {
        let mut acp_var = json!({
            "presentationMode": "gui",
            "installed": true,
            "authState": acp_auth,
            "authUsesProviderLogin": true,
            "loginCommand": login_command,
            "capabilities": gui_cap_obj,
        });
        if let Some(ref meta) = acp_provider_metadata {
            acp_var["providerMetadata"] = meta.clone();
        }
        runtime_variants.insert("acp".into(), with_version(acp_var));
    }

    let mut pres_auth_states = Map::new();
    pres_auth_states.insert("terminal".into(), json!(cli_auth));
    if acp_installed {
        pres_auth_states.insert("gui".into(), json!(acp_auth));
    }

    ProviderStatusOverlay {
        auth_state: auth_state_cli,
        acp_session_established,
        login_command: Some(login_command.to_owned()),
        auth_methods: Some(vec![json!({
            "type": "terminal",
            "id": "antigravity-login",
            "name": "Antigravity login",
            "args": if supports_login { vec!["login"] } else { vec![] },
        })]),
        provider_metadata: acp_provider_metadata,
        update: Some(json!({
            "builtIn": { "binary": "agy", "args": ["update"] },
            "latestVersionUrls": [
                "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json"
            ],
        })),
        runtime_variants: Some(Value::Object(runtime_variants)),
        presentation_auth_states: Some(Value::Object(pres_auth_states)),
        presentation_auth_uses_provider_login: Some(json!({ "terminal": true, "gui": true })),
        capabilities: cli_caps,
        ..ProviderStatusOverlay::default()
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn quota_proof_is_scoped_and_does_not_override_rejection() {
        let proof = json!({"providerId":"antigravity","status":"ok","windows":[{"usedPercent":0}]});
        let mut status = json!({"kind":"antigravity:other","installed":true,"authState":"unknown","runtimeVariants":{"acp":{"authState":"unknown"}}});
        assert!(!confirm_usage_auth(&mut status, &proof));
        status["kind"] = json!("antigravity");
        status["authState"] = json!("missing");
        assert!(!confirm_usage_auth(&mut status, &proof));
        status["authState"] = json!("unknown");
        assert!(confirm_usage_auth(&mut status, &proof));
        assert_eq!(
            status["runtimeVariants"]["acp"]["authState"],
            "authenticated"
        );
    }

    #[test]
    fn a_slow_login_check_does_not_sign_an_existing_profile_out() {
        assert_eq!(login_state(None, true, true), "authenticated");
        assert_eq!(login_state(None, true, false), "unknown");
        assert_eq!(login_state(None, false, true), "unknown");
        assert_eq!(login_state(Some(1), false, true), "missing");
    }

    #[test]
    fn login_status_drives_both_presentations_and_uses_a_finite_login_command() {
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = dir
            .path()
            .join(if cfg!(windows) { "agy.cmd" } else { "agy" });
        #[cfg(windows)]
        std::fs::write(&binary, "@echo off\r\nif not \"%*\"==\"login --status\" exit /b 9\r\nif not \"%AGY_CLI_DISABLE_AUTO_UPDATE%\"==\"true\" exit /b 8\r\nexit /b %LOGIN_RESULT%\r\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(
                &binary,
                "#!/bin/sh\n[ \"$*\" = 'login --status' ] || exit 9\n[ \"$AGY_CLI_DISABLE_AUTO_UPDATE\" = true ] || exit 8\nexit \"$LOGIN_RESULT\"\n",
            )
            .unwrap();
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        for (code, expected) in [("0", "authenticated"), ("1", "missing"), ("2", "unknown")] {
            let env = BTreeMap::from([("LOGIN_RESULT".to_owned(), code.to_owned())]);
            let status = probe_with_auth_context(
                Some(&binary),
                Some("1.6.2"),
                false,
                Some(dir.path()),
                Some(&env),
            );
            assert_eq!(status.auth_state.as_deref(), Some(expected));
            assert_eq!(status.login_command.as_deref(), Some("agy login"));
            assert_eq!(status.auth_methods.unwrap()[0]["args"], json!(["login"]));
            let variants = status.runtime_variants.unwrap();
            let presentations = status.presentation_auth_states.unwrap();
            for (id, mode) in [("cli", "terminal"), ("acp", "gui")] {
                assert_eq!(variants[id]["authState"], expected);
                assert_eq!(variants[id]["version"], "1.6.2");
                assert_eq!(variants[id]["loginCommand"], "agy login");
                assert_eq!(presentations[mode], expected);
            }
        }
    }

    #[test]
    fn passive_detection_never_invokes_the_cli() {
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = dir
            .path()
            .join(if cfg!(windows) { "agy.cmd" } else { "agy" });
        #[cfg(windows)]
        std::fs::write(&binary, "@echo off\r\necho invoked > \"%~dp0invoked\"\r\n")
            .expect("fake agy");
        #[cfg(unix)]
        crate::test_script::write_executable(
            &binary,
            "#!/bin/sh\ntouch \"$(dirname \"$0\")/invoked\"\n",
        );
        let probe = |version| {
            probe_with_auth_context(Some(&binary), Some(version), false, Some(dir.path()), None)
        };
        let cold = probe_with_auth_context(Some(&binary), None, false, Some(dir.path()), None);
        assert_eq!(cold.capabilities.models.len(), 1);
        assert_eq!(cold.capabilities.models[0]["id"], "auto");
        assert_eq!(cold.capabilities.presentation_modes.unwrap(), ["terminal"]);
        let clean = probe("1.5.4");
        assert_eq!(clean.login_command.as_deref(), Some("agy"));
        assert_eq!(
            clean.runtime_variants.as_ref().expect("variants")["acp"]["authState"],
            "missing"
        );
        std::fs::create_dir_all(dir.path().join(".gemini/antigravity-cli")).expect("CLI profile");
        let current = probe("1.5.4");
        let variants = current.runtime_variants.as_ref().expect("variants");
        assert_eq!(variants["acp"]["installed"], true);
        assert_eq!(
            json!(current.capabilities.presentation_modes),
            json!(["terminal", "gui"])
        );
        assert_eq!(
            variants["cli"]["capabilities"]["presentationModes"],
            json!(["terminal"])
        );
        assert_eq!(variants["acp"]["authState"], "unknown");
        assert_eq!(
            current.capabilities.presentation_modes.unwrap(),
            ["terminal", "gui"]
        );
        assert_eq!(
            variants["cli"]["capabilities"]["presentationModes"],
            json!(["terminal"])
        );
        assert!(!current.capabilities.models.is_empty());
        assert!(current.acp_session_established.is_none());

        let old = probe("1.5.3");
        assert_eq!(
            json!(old.capabilities.presentation_modes),
            json!(["terminal"])
        );

        assert!(
            old.runtime_variants
                .as_ref()
                .expect("variants")
                .get("acp")
                .is_none()
        );
        assert!(!dir.path().join("invoked").exists());
    }

    #[test]
    fn asks_for_the_sign_in_state_from_the_first_cli_that_has_the_command() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(dir.path().join(CLI_PROFILE_DIR)).expect("CLI profile");
        let binary = dir
            .path()
            .join(if cfg!(windows) { "agy.cmd" } else { "agy" });
        #[cfg(windows)]
        std::fs::write(&binary, "@echo off\r\nexit /b 0\r\n").expect("fake agy");
        #[cfg(unix)]
        crate::test_script::write_executable(&binary, "#!/bin/sh\nexit 0\n");
        for (version, state, login) in [
            ("1.5.27", "unknown", "agy"),
            ("1.5.28", "authenticated", "agy login"),
            ("1.6.1", "authenticated", "agy login"),
        ] {
            let status = probe_with_auth_context(
                Some(&binary),
                Some(version),
                false,
                Some(dir.path()),
                None,
            );
            assert_eq!(status.auth_state.as_deref(), Some(state), "{version}");
            assert_eq!(status.login_command.as_deref(), Some(login), "{version}");
        }
    }

    #[test]
    fn cli_catalog_1532_matches_verified_selections_without_starting_cli() {
        let status = probe_antigravity(Some(Path::new("/nonexistent/agy")), Some("1.5.32"), None);
        let ids: Vec<_> = status
            .capabilities
            .models
            .iter()
            .filter_map(|model| model["id"].as_str())
            .collect();
        assert_eq!(
            ids,
            [
                "gemini-4-neon",
                "gemini-4-carbon",
                "gemini-helium",
                "gemini-4-hydrogen",
                "gemini-pro-orchestrator-neon",
                "gemini-pro-orchestrator",
                "claude-opus-5-5",
                "claude-sonnet-5-5",
            ]
        );
        let gui = &status.runtime_variants.as_ref().expect("variants")["acp"]["capabilities"];
        assert_eq!(gui["models"][0]["label"], "Gemini Neon");
        assert_eq!(gui["defaultEffort"], "high");
        assert_eq!(
            gui["modelEfforts"]["gemini-4-neon"],
            json!(["low", "medium", "high", "xhigh"])
        );
        assert_eq!(gui["modelEfforts"]["gemini-pro-orchestrator"], json!([]));
        assert_eq!(
            gui["approvalPolicies"].as_array().expect("policies").len(),
            3
        );
        assert!(gui.get("autoApproval").is_none());
        assert!(status.capabilities.auto_approval.is_none());
    }

    #[test]
    fn passive_acp_catalog_includes_helium_and_efforts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = dir.path().join("agy");
        let status = probe_antigravity(Some(&binary), Some("1.5.32"), None);
        let gui = &status.runtime_variants.as_ref().expect("variants")["acp"]["capabilities"];
        let models = gui["models"].as_array().expect("models");
        assert!(models.iter().any(|model| model["id"] == "gemini-helium"));
        assert!(models.iter().any(|model| model["id"] == "gemini-4-neon"));
        assert_eq!(
            gui["modelEfforts"]["gemini-helium"],
            json!(["low", "medium", "high", "xhigh"])
        );
        assert_eq!(
            gui["modelEfforts"]["gemini-4-carbon"],
            json!(["low", "medium", "high"])
        );
        assert!(!binary.exists());
    }

    fn write_node_agy_fixture(dir: &Path, js: &str) -> std::path::PathBuf {
        let node = crate::native_supervisor::detection::binary::resolve_binary("node")
            .expect("node binary for fixture");
        let script = dir.join("fake-agy.js");
        std::fs::write(&script, js).expect("write fake-agy.js");
        let binary = dir.join(if cfg!(windows) { "agy.cmd" } else { "agy" });
        #[cfg(windows)]
        std::fs::write(
            &binary,
            format!(
                "@echo off\r\n\"{}\" \"%~dp0\\fake-agy.js\" %*\r\n",
                node.display()
            ),
        )
        .expect("write agy.cmd");
        #[cfg(unix)]
        crate::test_script::write_executable(
            &binary,
            &format!(
                "#!/bin/sh\nexec \"{}\" \"$(dirname \"$0\")/fake-agy.js\" \"$@\"\n",
                node.display()
            ),
        );
        binary
    }

    #[test]
    fn live_probe_discovers_new_models_and_thinking_levels_without_code_changes() {
        const FAKE_AGY: &str = r#"
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === '--status') {
  process.exit(0);
}
if (args[0] === '--help') {
  process.stderr.write('  --effort  Reasoning effort (none|low|medium|high|xhigh|max)\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write([
    'gemini-9-nova-low\tGemini Nova (Low)',
    'gemini-9-nova-medium\tGemini Nova (Medium)',
    'gemini-9-nova-high\tGemini Nova (High)',
    'gemini-9-nova-xhigh\tGemini Nova (XHigh)',
    'gemini-9-lite-low\tGemini Lite (Low)',
    'gemini-9-lite-high\tGemini Lite (High)',
    'gemini-pro-orchestrator-nova\tOrchestrator (Nova)',
  ].join('\n') + '\n');
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--app-data-dir' && args[2] === 'antigravity-acp') {
  const levels = {
    'gemini-9-nova': { currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
    'gemini-9-lite': { currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    'gemini-pro-orchestrator-nova': null,
  };
  const modelOptions = [
    { value: 'gemini-9-nova', name: 'Gemini Nova' },
    { value: 'gemini-9-lite', name: 'Gemini Lite' },
    { value: 'gemini-pro-orchestrator-nova', name: 'Orchestrator (Nova)' },
  ];
  const modes = [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept edits' },
    { id: 'auto', name: 'Auto' },
    { id: 'plan', name: 'Plan' },
  ];
  const makeConfig = (modelId) => {
    const out = [{ id: 'model', category: 'model', type: 'select', currentValue: modelId, options: modelOptions }];
    const tl = levels[modelId];
    if (tl) {
      out.push({ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: tl.currentValue, options: tl.options });
    }
    return out;
  };
  let currentModel = 'gemini-9-nova';
  require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    if (method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } });
    } else if (method === 'session/new') {
      reply({
        sessionId: 'probe-1',
        modes: { currentModeId: 'default', availableModes: modes },
        configOptions: makeConfig(currentModel),
        _meta: { antigravity: { tier: { name: 'Google AI Ultra' } } },
      });
    } else if (method === 'session/set_config_option') {
      if (params.configId === 'model') currentModel = params.value;
      reply({ configOptions: makeConfig(currentModel) });
    } else if (method === 'session/close') {
      reply({});
      process.exit(0);
    }
  });
} else {
  process.exit(9);
}
"#;
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = write_node_agy_fixture(dir.path(), FAKE_AGY);
        let status =
            probe_with_auth_context(Some(&binary), Some("1.6.4"), false, Some(dir.path()), None);

        assert_eq!(status.auth_state.as_deref(), Some("authenticated"));
        assert_eq!(status.acp_session_established, Some(true));
        assert_eq!(
            status.provider_metadata,
            Some(json!({ "plan": "Google AI Ultra" }))
        );

        let cli_ids: Vec<_> = status
            .capabilities
            .models
            .iter()
            .filter_map(|m| m["id"].as_str())
            .collect();
        assert_eq!(
            cli_ids,
            [
                "gemini-9-nova",
                "gemini-9-lite",
                "gemini-pro-orchestrator-nova",
            ]
        );
        let cli_efforts = status
            .capabilities
            .model_efforts
            .as_ref()
            .expect("cli efforts");
        assert_eq!(
            cli_efforts.get("gemini-9-nova"),
            Some(&json!(["Low", "Medium", "High", "XHigh"]))
        );
        assert_eq!(
            cli_efforts.get("gemini-pro-orchestrator-nova"),
            Some(&json!(["Low", "Medium", "High", "XHigh"]))
        );

        let gui = &status.runtime_variants.as_ref().expect("variants")["acp"]["capabilities"];
        let gui_ids: Vec<_> = gui["models"]
            .as_array()
            .expect("gui models")
            .iter()
            .filter_map(|m| m["id"].as_str())
            .collect();
        assert_eq!(
            gui_ids,
            [
                "gemini-9-nova",
                "gemini-9-lite",
                "gemini-pro-orchestrator-nova",
            ]
        );
        assert_eq!(
            gui["modelEfforts"]["gemini-9-nova"],
            json!(["low", "medium", "high", "xhigh"])
        );
        assert_eq!(gui["modelDefaultEfforts"]["gemini-9-nova"], "high");
        assert_eq!(gui["modelEfforts"]["gemini-9-lite"], json!(["low", "high"]));
        assert_eq!(gui["modelDefaultEfforts"]["gemini-9-lite"], "low");
        assert_eq!(
            gui["modelEfforts"]["gemini-pro-orchestrator-nova"],
            json!([])
        );
        assert_eq!(gui["autoApproval"], json!({ "approvalPolicy": "auto" }));
        assert_eq!(
            status.capabilities.auto_approval,
            Some(json!({ "approvalPolicy": "auto" }))
        );
        assert_eq!(gui["defaultApprovalPolicy"], "never");
        assert!(
            gui["approvalPolicies"]
                .as_array()
                .expect("policies")
                .iter()
                .any(|p| p["id"] == "never")
        );
    }

    #[test]
    fn live_probe_without_auto_mode_omits_auto_on_both_chat_and_cli() {
        const FAKE_AGY_NO_AUTO: &str = r#"
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === '--status') {
  process.exit(0);
}
if (args[0] === '--help') {
  process.stderr.write('  --effort  Reasoning effort (low|medium|high)\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('gemini-4-neon-high\tGemini Neon (High)\n');
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--app-data-dir' && args[2] === 'antigravity-acp') {
  const modes = [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept edits' },
    { id: 'plan', name: 'Plan' },
  ];
  require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    if (method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } });
    } else if (method === 'session/new') {
      reply({
        sessionId: 'probe-win',
        modes: { currentModeId: 'default', availableModes: modes },
        configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }] },
          { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: modes.map((m) => ({ value: m.id, name: m.name })) },
        ],
      });
    } else if (method === 'session/close') {
      reply({});
      process.exit(0);
    }
  });
} else {
  process.exit(9);
}
"#;
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = write_node_agy_fixture(dir.path(), FAKE_AGY_NO_AUTO);
        let status =
            probe_with_auth_context(Some(&binary), Some("1.6.6"), false, Some(dir.path()), None);
        assert!(status.capabilities.auto_approval.is_none());
        assert!(
            !status
                .capabilities
                .approval_policies
                .as_ref()
                .expect("cli policies")
                .iter()
                .any(|p| p["id"] == "auto")
        );
        let gui = &status.runtime_variants.as_ref().expect("variants")["acp"]["capabilities"];
        assert!(gui.get("autoApproval").is_none());
        assert!(
            !gui["approvalPolicies"]
                .as_array()
                .expect("gui policies")
                .iter()
                .any(|p| p["id"] == "auto")
        );
    }

    #[test]
    fn signed_out_login_status_never_invokes_models_or_acp_probes() {
        const FAKE_AGY: &str = r#"
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === '--status') {
  process.exit(1);
}
fs.writeFileSync(path.join(__dirname, 'unexpected-invocation'), args.join(' '));
process.exit(9);
"#;
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = write_node_agy_fixture(dir.path(), FAKE_AGY);
        let status =
            probe_with_auth_context(Some(&binary), Some("1.6.4"), false, Some(dir.path()), None);
        assert_eq!(status.auth_state.as_deref(), Some("missing"));
        assert!(!dir.path().join("unexpected-invocation").exists());
    }

    #[test]
    fn timed_out_login_status_keeps_profile_authenticated_without_running_live_probes() {
        const FAKE_AGY: &str = r#"
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === '--status') {
  setTimeout(() => process.exit(0), 5000);
} else {
  fs.writeFileSync(path.join(__dirname, 'unexpected-invocation'), args.join(' '));
  process.exit(9);
}
"#;
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(dir.path().join(CLI_PROFILE_DIR)).expect("CLI profile");
        let binary = write_node_agy_fixture(dir.path(), FAKE_AGY);
        let status = probe_with_auth_context_and_login_timeout(
            Some(&binary),
            Some("1.6.4"),
            false,
            Some(dir.path()),
            None,
            Duration::from_millis(150),
        );
        assert_eq!(status.auth_state.as_deref(), Some("authenticated"));
        assert!(status.acp_session_established.is_none());
        assert!(!dir.path().join("unexpected-invocation").exists());
    }

    #[test]
    fn acp_auth_rejection_marks_gui_missing_and_retains_fallback_models() {
        const FAKE_AGY: &str = r#"
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === '--status') {
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--app-data-dir' && args[2] === 'antigravity-acp') {
  require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }) + '\n');
    } else if (method === 'session/new') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } }) + '\n');
    }
  });
} else {
  process.exit(1);
}
"#;
        let dir = tempfile::tempdir().expect("tempdir");
        let binary = write_node_agy_fixture(dir.path(), FAKE_AGY);
        let status =
            probe_with_auth_context(Some(&binary), Some("1.6.4"), false, Some(dir.path()), None);
        assert_eq!(status.auth_state.as_deref(), Some("authenticated"));
        assert_eq!(status.acp_session_established, Some(false));
        let variants = status.runtime_variants.as_ref().expect("variants");
        assert_eq!(variants["acp"]["authState"], "missing");
        assert_eq!(
            status.presentation_auth_states.as_ref().expect("pres")["gui"],
            "missing"
        );
        let gui_models = variants["acp"]["capabilities"]["models"]
            .as_array()
            .expect("fallback gui models");
        assert!(gui_models.iter().any(|m| m["id"] == "gemini-helium"));
    }

    #[test]
    fn legacy_acp_catalog_splits_unknown_model_slugs_without_hardcoded_table() {
        let models = vec![
            json!({ "id": "gemini-9-nova-low", "label": "Gemini Nova (Low)" }),
            json!({ "id": "gemini-9-nova-high", "label": "Gemini Nova (High)" }),
            json!({ "id": "gemini-9-nova-xhigh", "label": "Gemini Nova (XHigh)" }),
            json!({ "id": "gemini-pro-orchestrator-nova", "label": "Orchestrator (Nova)" }),
        ];
        let caps = build_antigravity_acp_model_capabilities(&models);
        assert_eq!(caps.models.len(), 2);
        assert_eq!(caps.models[0]["id"], "gemini-9-nova");
        assert_eq!(caps.models[0]["label"], "Gemini Nova");
        let me = caps.model_efforts.expect("model efforts");
        assert_eq!(
            me.get("gemini-9-nova"),
            Some(&json!(["Low", "High", "XHigh"]))
        );
        assert_eq!(me.get("gemini-pro-orchestrator-nova"), Some(&json!([])));
    }

    #[test]
    fn parses_agy_models_tab_table_and_propagates_orchestrator_efforts() {
        let raw = "\
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
";
        let slugs: Vec<String> = DEFAULT_EFFORT_SLUGS
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        let variants = parse_antigravity_model_variants_output(raw, &slugs);
        let caps = build_antigravity_model_capabilities(&variants);

        assert_eq!(caps.models[0]["id"], "gemini-4-neon");
        assert_eq!(caps.models[0]["label"], "Gemini 4 Neon");
        assert_eq!(caps.models[1]["id"], "gemini-pro-orchestrator-neon");
        assert_eq!(caps.models[1]["label"], "Orchestrator (Neon)");
        assert_eq!(caps.models[2]["id"], "gemini-pro-orchestrator");
        assert_eq!(caps.models[2]["label"], "Orchestrator (Carbon)");
        assert_eq!(caps.models[3]["id"], "claude-opus-5-5");
        assert_eq!(caps.models[3]["label"], "Claude Opus 5.5");

        let me = caps.model_efforts.unwrap();
        assert_eq!(
            me.get("gemini-4-neon"),
            Some(&json!(["Low", "Medium", "High"]))
        );
        assert_eq!(
            me.get("gemini-pro-orchestrator-neon"),
            Some(&json!(["Low", "Medium", "High"]))
        );
        assert!(
            me.get("gemini-pro-orchestrator")
                .unwrap()
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(caps.efforts, Some(vec![]));
        assert_eq!(caps.default_effort.as_deref(), Some("Medium"));

        assert_eq!(clean_model_id("claude—sonnet (default)"), "claude—sonnet");
        assert_eq!(orchestrator_family("Alpha — Model (High)"), None);
        assert_eq!(gemini_model_id_from_label("Alpha — Model (High)"), None);
    }
}
