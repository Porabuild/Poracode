//! Antigravity (`agy`) detection, `agy models` / `agy --help` CLI parsing,
//! Orchestrator planner effort propagation, and built-in `agy acp` dual-runtime
//! (`runtimeVariants` + `presentationCapabilities.gui`) discovery.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::native_supervisor::detection::acp_probe::{AcpProbeOptions, probe_acp_capabilities};
use crate::native_supervisor::detection::binary::{
    parse_semver_triplet, run_command_with_timeout, user_home_dir,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, base_cap_json, capitalize_word, make_model_option,
    resolve_unrestricted_permission_config, strip_ansi,
};

const ANTIGRAVITY_ENV_KEY: &str = "AGY_CLI_DISABLE_AUTO_UPDATE";
const DEFAULT_EFFORT_SLUGS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const EFFORT_ORDER: &[&str] = &["Low", "Medium", "High", "XHigh", "Max"];
const ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION: (u32, u32, u32) = (1, 5, 4);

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

fn normalize_acp_model_selection(model: &str) -> Option<(&'static str, &'static str)> {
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
        let ia = EFFORT_ORDER.iter().position(|e| e == a);
        let ib = EFFORT_ORDER.iter().position(|e| e == b);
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

    // Orchestrator planner effort propagation: e.g. `Orchestrator (Neon)` -> `Gemini 4 Neon`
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
                    model_efforts.insert(id.to_owned(), effs.clone());
                    break;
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
                _ => Some(AntigravityVariant {
                    model: id.to_owned(),
                    label: Some(raw_label.to_owned()),
                    effort: None,
                    cli_model: id.to_owned(),
                    provider: desc.map(str::to_owned),
                }),
            }
        })
        .collect();
    build_antigravity_model_capabilities(&variants)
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

fn cli_approval_policies() -> Vec<Value> {
    vec![
        json!({ "id": "default", "label": "Request Review" }),
        json!({ "id": "accept-edits", "label": "Accept Edits" }),
        json!({ "id": "auto", "label": "Auto" }),
        json!({ "id": "yolo", "label": "Trusted" }),
    ]
}

fn thread_title_commands() -> Vec<Value> {
    vec![json!({
        "command": "goal",
        "argumentSubcommands": ["set", "update", "edit"],
        "controlArguments": ["status", "clear", "off", "stop", "reset"],
    })]
}

pub fn probe_antigravity(
    bin: Option<&Path>,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let mut env = instance_env.cloned().unwrap_or_default();
    env.insert(ANTIGRAVITY_ENV_KEY.to_owned(), "true".to_owned());

    let auth_state_cli = user_home_dir()
        .map(|h| h.join(".gemini/antigravity-cli").is_dir())
        .map(|exists| {
            if exists {
                "authenticated".to_owned()
            } else {
                "missing".to_owned()
            }
        });

    let mut cli_caps = ProbedCapabilities {
        models: Vec::new(),
        efforts: Some(Vec::new()),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(cli_approval_policies()),
        default_approval_policy: Some("yolo".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "yolo" })),
        auto_approval: Some(json!({ "approvalPolicy": "auto" })),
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

    let mut acp_installed = false;
    let mut acp_auth_state: Option<String> = None;
    let mut acp_session_established = None;
    let mut acp_provider_metadata: Option<Value> = None;
    let mut gui_caps = ProbedCapabilities {
        runtime_label: Some("ACP".to_owned()),
        show_runtime_label_in_picker: Some(false),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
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

    if let Some(exe) = bin {
        let help_out =
            run_command_with_timeout(exe, &["--help"], &env, None, Duration::from_secs(10));
        let models_out =
            run_command_with_timeout(exe, &["models"], &env, None, Duration::from_secs(15));
        let help_raw = format!("{}\n{}", help_out.stdout, help_out.stderr);
        let probed_efforts = parse_antigravity_efforts_help(&help_raw);
        let effort_slugs: Vec<String> = if probed_efforts.is_empty() {
            DEFAULT_EFFORT_SLUGS
                .iter()
                .map(|s| (*s).to_owned())
                .collect()
        } else {
            probed_efforts
        };
        if models_out.ok {
            let models_raw = if !models_out.stdout.trim().is_empty() {
                &models_out.stdout
            } else {
                &models_out.stderr
            };
            let variants = parse_antigravity_model_variants_output(models_raw, &effort_slugs);
            if !variants.is_empty() {
                let parsed = build_antigravity_model_capabilities(&variants);
                cli_caps.models = parsed.models;
                cli_caps.efforts = parsed.efforts;
                cli_caps.default_effort = parsed.default_effort;
                cli_caps.model_efforts = parsed.model_efforts;
            }
        }

        let supports_builtin_acp = version
            .and_then(parse_semver_triplet)
            .is_none_or(|t| t >= ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION);
        if supports_builtin_acp {
            let opts = AcpProbeOptions {
                args: &["acp", "--app-data-dir", "antigravity-acp"],
                env: env.clone(),
                timeout: Duration::from_secs(20),
                preserve_empty_model_efforts: true,
                ..AcpProbeOptions::default()
            };
            if let Some(acp) = probe_acp_capabilities(exe, &opts) {
                acp_installed = acp.session_established
                    || acp.auth_state.as_deref() == Some("authenticated")
                    || acp.auth_state.as_deref() == Some("missing");
                acp_auth_state = acp.auth_state;
                acp_session_established = Some(acp.session_established);
                if !acp.models.is_empty() {
                    let collapsed = build_antigravity_acp_model_capabilities(&acp.models);
                    gui_caps.models = collapsed.models;
                    gui_caps.efforts = collapsed.efforts;
                    gui_caps.default_effort = collapsed.default_effort;
                    gui_caps.model_efforts = collapsed.model_efforts;
                }
                if !acp.modes.is_empty() {
                    gui_caps.modes = Some(acp.modes);
                }
                let mut pols = acp.approval_policies;
                if !pols.iter().any(|p| p["id"].as_str() == Some("never")) {
                    pols.push(json!({ "id": "never", "label": "Trusted" }));
                }
                let (def_pol, bypass) = resolve_unrestricted_permission_config(&pols);
                gui_caps.default_approval_policy = def_pol.or_else(|| Some("never".to_owned()));
                gui_caps.bypass_permissions =
                    bypass.or_else(|| Some(json!({ "approvalPolicy": "never" })));
                if pols.iter().any(|p| p["id"].as_str() == Some("auto")) {
                    gui_caps.auto_approval = Some(json!({ "approvalPolicy": "auto" }));
                }
                gui_caps.approval_policies = Some(pols);
                if !acp.slash_commands.is_empty() {
                    gui_caps.slash_commands = Some(acp.slash_commands);
                }
                gui_caps.supports_resume = Some(acp.supports_resume);
                if let Some(tier_name) = acp
                    .acp_meta
                    .as_ref()
                    .and_then(|m| m["antigravity"]["tier"]["name"].as_str())
                    .filter(|s| !s.trim().is_empty())
                {
                    acp_provider_metadata = Some(json!({ "plan": tier_name.trim() }));
                }
            }
        }
    }

    if acp_installed {
        cli_caps.presentation_modes = Some(vec!["terminal".to_owned(), "gui".to_owned()]);
        cli_caps.mcp_scope = Some(json!({ "terminal": "none", "gui": "launch" }));
    }

    let mut cli_cap_obj = base_cap_json(&cli_caps);
    cli_cap_obj["runtimeLabel"] = json!("CLI");
    cli_cap_obj["presentationModes"] = json!(["terminal"]);

    let gui_cap_obj = base_cap_json(&gui_caps);
    if acp_installed {
        cli_caps.presentation_capabilities = Some(json!({ "gui": gui_cap_obj }));
    }

    let cli_auth = auth_state_cli
        .clone()
        .unwrap_or_else(|| "unknown".to_owned());
    let mut runtime_variants = Map::new();
    runtime_variants.insert(
        "cli".into(),
        json!({
            "presentationMode": "terminal",
            "installed": bin.is_some(),
            "authState": cli_auth,
            "authUsesProviderLogin": true,
            "loginCommand": "agy",
            "capabilities": cli_cap_obj,
        }),
    );
    if acp_installed {
        let mut acp_var = json!({
            "presentationMode": "gui",
            "installed": true,
            "authState": acp_auth_state.as_deref().unwrap_or("unknown"),
            "authUsesProviderLogin": true,
            "loginCommand": "agy",
            "capabilities": gui_cap_obj,
        });
        if let Some(ref meta) = acp_provider_metadata {
            acp_var["providerMetadata"] = meta.clone();
        }
        runtime_variants.insert("acp".into(), acp_var);
    }

    let mut pres_auth_states = Map::new();
    pres_auth_states.insert("terminal".into(), json!(cli_auth));
    if acp_installed && let Some(ref ga) = acp_auth_state {
        pres_auth_states.insert("gui".into(), json!(ga));
    }

    ProviderStatusOverlay {
        auth_state: auth_state_cli,
        acp_session_established,
        login_command: Some("agy".to_owned()),
        auth_methods: Some(vec![json!({
            "type": "terminal",
            "id": "antigravity-login",
            "name": "Antigravity login",
            "args": [],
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
