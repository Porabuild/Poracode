//! Claude Code detection, CLI stream-json `initialize` probing, model
//! formatting/sorting, CLI version gating, and capability construction.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::native_supervisor::detection::binary::{
    build_probe_command, empty_probe_dir, parse_semver_triplet, run_command_with_timeout,
    spawn_interactive_probe,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, capitalize_word, make_model_option,
};

pub const CLAUDE_FABLE_51_MODEL_ID: &str = "claude-fable-5-1";
pub const CLAUDE_FABLE_5_MODEL_ID: &str = "claude-fable-5";
pub const CLAUDE_OPUS_5_MODEL_ID: &str = "claude-opus-5";
pub const CLAUDE_OPUS_48_MODEL_ID: &str = "claude-opus-4-8";
pub const CLAUDE_OPUS_47_MODEL_ID: &str = "claude-opus-4-7";
pub const CLAUDE_OPUS_46_MODEL_ID: &str = "claude-opus-4-6";
pub const CLAUDE_SONNET_5_MODEL_ID: &str = "claude-sonnet-5";
pub const CLAUDE_HAIKU_MODEL_ID: &str = "haiku";

/// What to tell the user when the CLI says Fast mode cannot serve them. The
/// probe never asks for Fast, so `fast_mode_state` is `off` for everyone, and
/// reasons such as `sdk_opt_in_required`, `pending` or `network_error` pass
/// once a session asks for it or retries.
fn fast_mode_block(reason: &str) -> Option<&'static str> {
    Some(match reason {
        "preference" | "model_not_allowed" => "Fast mode has been disabled by your organization",
        "free" => "Fast mode requires a paid subscription",
        "extra_usage_disabled" => "Fast mode requires extra usage to be enabled",
        "not_first_party" => "Fast mode is not available on this provider",
        "disabled_by_env" => "Fast mode is disabled by an environment variable",
        _ => return None,
    })
}

const BUILTIN_MODELS: &[(&str, &str)] = &[
    (CLAUDE_FABLE_51_MODEL_ID, "Fable 5.1"),
    (CLAUDE_FABLE_5_MODEL_ID, "Fable 5"),
    (CLAUDE_OPUS_5_MODEL_ID, "Opus 5"),
    (CLAUDE_OPUS_48_MODEL_ID, "Opus 4.8"),
    (CLAUDE_OPUS_47_MODEL_ID, "Opus 4.7"),
    (CLAUDE_OPUS_46_MODEL_ID, "Opus 4.6"),
    (CLAUDE_SONNET_5_MODEL_ID, "Sonnet 5"),
    (CLAUDE_HAIKU_MODEL_ID, "Haiku"),
];

const PREMIUM_EFFORT_TIERS: &[&str] = &["low", "medium", "high", "xHigh", "max"];
const OPUS_46_EFFORT_TIERS: &[&str] = &["low", "medium", "high", "max"];
pub(super) const LONG_CONTEXT_SIZES: &[&str] = &["400k", "1m"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaudeFamily {
    Fable,
    Opus,
    Sonnet,
    Haiku,
    Other,
}

impl ClaudeFamily {
    fn rank(self) -> usize {
        match self {
            Self::Fable => 0,
            Self::Opus => 1,
            Self::Sonnet => 2,
            Self::Haiku => 3,
            Self::Other => 4,
        }
    }

    fn cap(self) -> &'static str {
        match self {
            Self::Fable => "Fable",
            Self::Opus => "Opus",
            Self::Sonnet => "Sonnet",
            Self::Haiku => "Haiku",
            Self::Other => "",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ParsedClaudeModel {
    pub family: ClaudeFamily,
    pub version: f64,
    pub major: u32,
    pub minor: u32,
}

pub fn parse_claude_model_family(text: &str) -> ClaudeFamily {
    let norm = text.to_ascii_lowercase();
    if norm.contains("fable") {
        ClaudeFamily::Fable
    } else if norm.contains("opus") {
        ClaudeFamily::Opus
    } else if norm.contains("sonnet") {
        ClaudeFamily::Sonnet
    } else if norm.contains("haiku") {
        ClaudeFamily::Haiku
    } else {
        ClaudeFamily::Other
    }
}

pub fn parse_claude_model_version(text: &str) -> (f64, u32, u32) {
    let norm = text.to_ascii_lowercase();
    // 1. Dotted version e.g. "5.1", "5.2", "4.8"
    let bytes = norm.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'.' && i > 0 && i + 1 < bytes.len() {
            let mut start = i;
            while start > 0 && bytes[start - 1].is_ascii_digit() {
                start -= 1;
            }
            let mut end = i + 1;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if start < i && end > i + 1 {
                let boundary_ok = start == 0
                    || !bytes[start - 1].is_ascii_digit()
                    || (start >= 2 && bytes[start - 1] == b'-');
                let end_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
                if boundary_ok
                    && end_ok
                    && let (Ok(major), Ok(minor)) = (
                        norm[start..i].parse::<u32>(),
                        norm[i + 1..end].parse::<u32>(),
                    )
                    && let Ok(ver) = format!("{major}.{minor}").parse::<f64>()
                {
                    return (ver, major, minor);
                }
            }
        }
    }
    // 2. Hyphenated version after family token
    for fam in ["fable", "opus", "sonnet", "haiku"] {
        let needle = format!("{fam}-");
        if let Some(pos) = norm.find(&needle) {
            let rest = &norm[pos + needle.len()..];
            let mut parts = rest.split('-');
            if let Some(p1) = parts.next()
                && !p1.is_empty()
                && p1.chars().all(|c| c.is_ascii_digit())
                && let Ok(major) = p1.parse::<u32>()
            {
                if let Some(p2) = parts.next()
                    && !p2.is_empty()
                    && (1..=2).contains(&p2.len())
                    && p2.chars().all(|c| c.is_ascii_digit())
                    && let Ok(minor) = p2.parse::<u32>()
                    && let Ok(ver) = format!("{major}.{minor}").parse::<f64>()
                {
                    return (ver, major, minor);
                }
                return (f64::from(major), major, 0);
            }
        }
        let space_needle = format!("{fam} ");
        if let Some(pos) = norm.find(&space_needle) {
            let rest = norm[pos + space_needle.len()..].trim_start();
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            if !digits.is_empty()
                && let Ok(major) = digits.parse::<u32>()
            {
                return (f64::from(major), major, 0);
            }
        }
    }
    (0.0, 0, 0)
}

pub fn parse_claude_model(id_or_label: &str) -> ParsedClaudeModel {
    let family = parse_claude_model_family(id_or_label);
    let (version, major, minor) = parse_claude_model_version(id_or_label);
    ParsedClaudeModel {
        family,
        version,
        major,
        minor,
    }
}

fn strip_claude_prefix_and_parens(display_name: &str) -> String {
    let mut s = display_name.trim();
    for prefix in ["Claude ", "claude ", "Anthropic ", "anthropic "] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim_start();
            break;
        }
    }
    let mut out = String::with_capacity(s.len());
    let mut depth = 0usize;
    for ch in s.chars() {
        if ch == '(' {
            depth += 1;
        } else if ch == ')' && depth > 0 {
            depth -= 1;
        } else if depth == 0 {
            out.push(ch);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn format_claude_model_label(id: &str, display_name: Option<&str>) -> String {
    if let Some(dn) = display_name.map(str::trim).filter(|s| !s.is_empty()) {
        let cleaned = strip_claude_prefix_and_parens(dn);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    let parsed = parse_claude_model(id);
    let fam_label = if parsed.family == ClaudeFamily::Other {
        id.to_owned()
    } else {
        parsed.family.cap().to_owned()
    };
    if parsed.version > 0.0 {
        if parsed.minor == 0 {
            format!("{fam_label} {}", parsed.major)
        } else {
            format!("{fam_label} {}.{}", parsed.major, parsed.minor)
        }
    } else {
        fam_label
    }
}

pub fn is_legacy_claude_model(id: &str, label: &str) -> bool {
    let parsed = parse_claude_model(if id.is_empty() { label } else { id });
    match parsed.family {
        ClaudeFamily::Fable => parsed.version > 0.0 && parsed.version < 5.1,
        ClaudeFamily::Opus => parsed.version > 0.0 && parsed.version < 5.0,
        ClaudeFamily::Sonnet => parsed.version < 5.0,
        ClaudeFamily::Haiku => false,
        ClaudeFamily::Other => parsed.version > 0.0 && parsed.version < 5.0,
    }
}

pub fn claude_context_managed_model_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(idx) = trimmed.rfind('[')
        && trimmed.ends_with(']')
    {
        let inner = &trimmed[idx + 1..trimmed.len() - 1];
        let valid_suffix = inner.len() >= 2
            && matches!(inner.as_bytes().last(), Some(b'm' | b'M' | b'k' | b'K'))
            && inner[..inner.len() - 1].bytes().all(|b| b.is_ascii_digit());
        if valid_suffix {
            let base = &trimmed[..idx];
            if base.eq_ignore_ascii_case("sonnet")
                || base.to_ascii_lowercase().starts_with("claude-")
            {
                return Some(base.to_owned());
            }
        }
    }
    None
}

pub(super) fn is_external_long_context_model(id: &str) -> bool {
    id.ends_with("[1m]") || id.ends_with("[1M]")
}

fn poracode_effort_id(effort: &str) -> String {
    if effort.eq_ignore_ascii_case("xhigh") {
        "xHigh".to_owned()
    } else {
        effort.to_owned()
    }
}

fn builtin_default_efforts() -> Map<String, Value> {
    let mut map = Map::new();
    let premium = json!(PREMIUM_EFFORT_TIERS);
    for id in [
        CLAUDE_FABLE_51_MODEL_ID,
        CLAUDE_FABLE_5_MODEL_ID,
        CLAUDE_OPUS_5_MODEL_ID,
        CLAUDE_OPUS_48_MODEL_ID,
        CLAUDE_OPUS_47_MODEL_ID,
        CLAUDE_SONNET_5_MODEL_ID,
    ] {
        map.insert(id.to_owned(), premium.clone());
    }
    map.insert(
        CLAUDE_OPUS_46_MODEL_ID.to_owned(),
        json!(OPUS_46_EFFORT_TIERS),
    );
    map.insert(CLAUDE_HAIKU_MODEL_ID.to_owned(), json!([]));
    map
}

fn builtin_default_context_sizes() -> Map<String, Value> {
    let mut map = Map::new();
    let long = json!(LONG_CONTEXT_SIZES);
    for id in [
        CLAUDE_FABLE_51_MODEL_ID,
        CLAUDE_FABLE_5_MODEL_ID,
        CLAUDE_OPUS_5_MODEL_ID,
        CLAUDE_OPUS_48_MODEL_ID,
        CLAUDE_OPUS_47_MODEL_ID,
        CLAUDE_OPUS_46_MODEL_ID,
        CLAUDE_SONNET_5_MODEL_ID,
        "sonnet",
    ] {
        map.insert(id.to_owned(), long.clone());
    }
    map
}

fn builtin_fast_models() -> Vec<String> {
    vec![
        CLAUDE_OPUS_5_MODEL_ID.to_owned(),
        CLAUDE_OPUS_48_MODEL_ID.to_owned(),
        CLAUDE_OPUS_47_MODEL_ID.to_owned(),
        CLAUDE_OPUS_46_MODEL_ID.to_owned(),
    ]
}

fn compute_workflow_models(model_efforts: &Map<String, Value>) -> Vec<String> {
    model_efforts
        .iter()
        .filter(|(_, arr)| {
            arr.as_array()
                .is_some_and(|list| list.iter().any(|v| v.as_str() == Some("xHigh")))
        })
        .map(|(k, _)| k.clone())
        .collect()
}

pub fn claude_base_capabilities(version: Option<&str>) -> ProbedCapabilities {
    let mut hidden_by_version = HashSet::new();
    if let Some(v) = version
        && let Some(t) = parse_semver_triplet(v)
    {
        if t < (2, 1, 250) {
            hidden_by_version.insert(CLAUDE_FABLE_51_MODEL_ID);
        }
        if t < (2, 1, 219) {
            hidden_by_version.insert(CLAUDE_OPUS_5_MODEL_ID);
        }
        if t < (2, 1, 197) {
            hidden_by_version.insert(CLAUDE_SONNET_5_MODEL_ID);
        }
        if t < (2, 1, 170) {
            hidden_by_version.insert(CLAUDE_FABLE_5_MODEL_ID);
        }
        if t < (2, 1, 154) {
            hidden_by_version.insert(CLAUDE_OPUS_48_MODEL_ID);
        }
        if t < (2, 1, 111) {
            hidden_by_version.insert(CLAUDE_OPUS_47_MODEL_ID);
        }
    }

    let models: Vec<Value> = BUILTIN_MODELS
        .iter()
        .filter(|(id, _)| !hidden_by_version.contains(*id))
        .map(|(id, label)| make_model_option(id, label, None, None))
        .collect();
    let default_hidden: Vec<String> = models
        .iter()
        .filter_map(|m| {
            let id = m["id"].as_str()?;
            let label = m["label"].as_str().unwrap_or("");
            is_legacy_claude_model(id, label).then(|| id.to_owned())
        })
        .collect();
    let mut model_efforts = builtin_default_efforts();
    let mut model_context_sizes = builtin_default_context_sizes();
    for id in &hidden_by_version {
        model_efforts.remove(*id);
        model_context_sizes.remove(*id);
    }
    let fast_models: Vec<String> = builtin_fast_models()
        .into_iter()
        .filter(|id| !hidden_by_version.contains(id.as_str()))
        .collect();
    let workflow_models = compute_workflow_models(&model_efforts);

    ProbedCapabilities {
        models,
        default_hidden_models: Some(default_hidden),
        efforts: Some(
            PREMIUM_EFFORT_TIERS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
        ),
        default_effort: Some("medium".to_owned()),
        model_efforts: Some(model_efforts),
        context_sizes: Some(vec![
            json!({ "id": "1m", "label": "1M" }),
            json!({ "id": "400k", "label": "400k" }),
            json!({ "id": "200k", "label": "200k" }),
        ]),
        model_context_sizes: Some(model_context_sizes),
        default_context_size: Some("200k".to_owned()),
        context_size_change_reloads_session: Some(true),
        fast_models: Some(fast_models),
        workflow_models: Some(workflow_models),
        workflow_label: Some("Ultracode".to_owned()),
        default_approval_policy: Some("auto".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "bypassPermissions" })),
        auto_approval: Some(json!({ "approvalPolicy": "auto" })),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "always" })),
        utility_rank: Some(20),
        // `claude -p` answers a prompt with no tools, which is what a judge of
        // an AI stop condition needs.
        supports_text_only_one_shot: Some(true),
        setting_defs: Some(claude_setting_defs()),
        ..ProbedCapabilities::default()
    }
}

pub(crate) fn claude_setting_defs() -> Vec<Value> {
    vec![
        json!({
            "key": "usePowershellTool",
            "type": "toggle",
            "env": { "CLAUDE_CODE_USE_POWERSHELL_TOOL": "1" },
            "label": "Use PowerShell tool",
            "description": "Use PowerShell as the shell tool instead of Bash.",
            "default": cfg!(windows),
            "platforms": ["win32"],
        }),
        json!({
            "key": "noFlicker",
            "type": "toggle",
            "env": { "CLAUDE_CODE_NO_FLICKER": "1" },
            "label": "No flicker mode",
            "description": "Reduces terminal flicker in the Claude Code TUI.",
            "default": true,
        }),
        json!({
            "key": "scrollSpeed",
            "type": "select",
            "envVar": "CLAUDE_CODE_SCROLL_SPEED",
            "label": "TUI scroll speed",
            "description": "Scroll speed inside the no-flicker TUI.",
            "default": "5",
            "options": (1..=10).map(|i| json!({ "id": i.to_string(), "label": format!("{i}x") })).collect::<Vec<_>>(),
        }),
    ]
}

pub fn claude_capabilities_from_sdk_models(
    sdk_models: &[Value],
    cli_version: Option<&str>,
) -> Option<ProbedCapabilities> {
    if sdk_models.is_empty() {
        return None;
    }
    let mut base = claude_base_capabilities(cli_version);
    let mut models_map: HashMap<String, (String, String)> = HashMap::new();
    for m in &base.models {
        if let (Some(id), Some(label)) = (m["id"].as_str(), m["label"].as_str()) {
            models_map.insert(id.to_owned(), (id.to_owned(), label.to_owned()));
        }
    }
    let mut model_efforts = base.model_efforts.clone().unwrap_or_default();
    let mut model_context_sizes = base.model_context_sizes.clone().unwrap_or_default();
    let mut fast_set: BTreeSet<String> = base
        .fast_models
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect();

    let mut alias_targets: HashMap<String, String> = HashMap::new();
    for model in sdk_models {
        let raw_resolved = model["resolvedModel"].as_str().map(str::trim).unwrap_or("");
        let resolved = claude_context_managed_model_id(raw_resolved)
            .unwrap_or_else(|| raw_resolved.to_owned());
        if model["value"].as_str() == Some(CLAUDE_HAIKU_MODEL_ID)
            && resolved.starts_with("claude-haiku-")
        {
            alias_targets.insert(resolved, CLAUDE_HAIKU_MODEL_ID.to_owned());
        }
    }

    let mut matched = false;
    for sdk_model in sdk_models {
        let raw_id = sdk_model["resolvedModel"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| sdk_model["value"].as_str())
            .map(str::trim)
            .unwrap_or("");
        if raw_id.is_empty() {
            continue;
        }
        let resolved_id =
            claude_context_managed_model_id(raw_id).unwrap_or_else(|| raw_id.to_owned());
        let model_id = alias_targets
            .get(&resolved_id)
            .cloned()
            .unwrap_or_else(|| resolved_id.clone());
        if model_id.is_empty() || model_id == "default" || model_id == "auto" {
            continue;
        }
        matched = true;

        if !models_map.contains_key(&model_id) {
            let dn = if sdk_model["value"].as_str() == Some("default") {
                None
            } else {
                sdk_model["displayName"].as_str()
            };
            let label = format_claude_model_label(&model_id, dn);
            models_map.insert(model_id.clone(), (model_id.clone(), label));
        }

        if sdk_model["supportsEffort"].as_bool() == Some(false) {
            model_efforts.insert(model_id.clone(), json!([]));
        } else if let Some(levels) = sdk_model["supportedEffortLevels"].as_array()
            && !levels.is_empty()
        {
            let mapped: Vec<Value> = levels
                .iter()
                .filter_map(Value::as_str)
                .map(|e| Value::String(poracode_effort_id(e)))
                .collect();
            model_efforts.insert(model_id.clone(), Value::Array(mapped));
        } else if !model_efforts.contains_key(&model_id) {
            model_efforts.insert(model_id.clone(), json!(PREMIUM_EFFORT_TIERS));
        }

        if !model_context_sizes.contains_key(&model_id) {
            let is_native = resolved_id.to_ascii_lowercase().starts_with("claude-");
            let supports_long = if is_native {
                let parsed = parse_claude_model(&resolved_id);
                parsed.family == ClaudeFamily::Other
                    || (parsed.family == ClaudeFamily::Fable && parsed.version >= 5.0)
                    || (parsed.family == ClaudeFamily::Opus && parsed.version >= 4.6)
                    || (parsed.family == ClaudeFamily::Sonnet && parsed.version >= 4.6)
                    || (parsed.family == ClaudeFamily::Haiku && parsed.version >= 5.5)
                    || raw_id.to_ascii_lowercase().ends_with("[1m]")
            } else {
                false
            };
            let sizes = if supports_long || is_external_long_context_model(&resolved_id) {
                json!(LONG_CONTEXT_SIZES)
            } else if is_native {
                json!(["200k"])
            } else {
                json!(["1m"])
            };
            model_context_sizes.insert(model_id.clone(), sizes);
        }

        match sdk_model["supportsFastMode"].as_bool() {
            Some(true) => {
                fast_set.insert(model_id);
            }
            Some(false) => {
                fast_set.remove(&model_id);
            }
            None => {}
        }
    }

    if !matched {
        return None;
    }

    let mut entries: Vec<(String, String)> = models_map.into_values().collect();
    entries.sort_by(|(id_a, label_a), (id_b, label_b)| {
        let pa = parse_claude_model(if id_a.is_empty() { label_a } else { id_a });
        let pb = parse_claude_model(if id_b.is_empty() { label_b } else { id_b });
        pa.family
            .rank()
            .cmp(&pb.family.rank())
            .then_with(|| {
                pb.version
                    .partial_cmp(&pa.version)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| label_a.cmp(label_b))
    });

    let default_hidden: Vec<String> = entries
        .iter()
        .filter(|(id, label)| is_legacy_claude_model(id, label))
        .map(|(id, _)| id.clone())
        .collect();
    let models = entries
        .into_iter()
        .map(|(id, label)| make_model_option(&id, &label, None, None))
        .collect();
    let workflow_models = compute_workflow_models(&model_efforts);

    base.models = models;
    base.default_hidden_models = Some(default_hidden);
    base.model_efforts = Some(model_efforts);
    base.model_context_sizes = Some(model_context_sizes);
    base.fast_models = Some(fast_set.into_iter().collect());
    base.workflow_models = Some(workflow_models);
    Some(base)
}

fn map_claude_commands(commands: &[Value]) -> Vec<Value> {
    let mut out = vec![json!({
        "id": "goal",
        "label": "goal — Track or update a long-running goal",
        "description": "Track or update a long-running goal",
    })];
    let mut seen: HashSet<String> = ["goal".to_owned()].into_iter().collect();
    for cmd in commands {
        let Some(name) = cmd["name"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if !seen.insert(name.to_owned()) {
            continue;
        }
        let desc = cmd["description"].as_str().map(str::trim).unwrap_or("");
        let label = if desc.is_empty() {
            name.to_owned()
        } else {
            format!("{name} — {desc}")
        };
        let mut obj = Map::new();
        obj.insert("id".into(), Value::String(name.to_owned()));
        obj.insert("label".into(), Value::String(label));
        if !desc.is_empty() {
            obj.insert("description".into(), Value::String(desc.to_owned()));
        }
        if let Some(hint) = cmd["argumentHint"].as_str().filter(|s| !s.is_empty()) {
            obj.insert("argumentHint".into(), Value::String(hint.to_owned()));
        }
        out.push(Value::Object(obj));
    }
    out
}

fn build_claude_provider_metadata(account: &Value) -> Option<Value> {
    let mut meta = Map::new();
    if let Some(email) = account["email"].as_str().filter(|s| !s.trim().is_empty()) {
        meta.insert(
            "authenticatedAs".into(),
            Value::String(email.trim().to_owned()),
        );
    }
    if let Some(org) = account["orgName"]
        .as_str()
        .or_else(|| account["organization"].as_str())
        .filter(|s| !s.trim().is_empty())
    {
        meta.insert("organization".into(), Value::String(org.trim().to_owned()));
    }
    if let Some(sub) = account["subscriptionType"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    {
        let trimmed = sub.trim();
        let plan = if trimmed.to_ascii_lowercase().contains("subscription") {
            capitalize_word(trimmed)
        } else {
            format!("{} Subscription", capitalize_word(trimmed))
        };
        meta.insert("plan".into(), Value::String(plan));
    }
    if let Some(method) = account["authMethod"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
    {
        let label = match method.trim() {
            "claude.ai" => "Claude.ai".to_owned(),
            other => other.to_owned(),
        };
        meta.insert("authMethod".into(), Value::String(label));
    }
    (!meta.is_empty()).then_some(Value::Object(meta))
}

/// What the reply to `initialize` says about models, commands and Fast mode.
fn apply_init_capabilities(caps: &mut ProbedCapabilities, init: &Value, version: Option<&str>) {
    if let Some(sdk_models) = init["models"].as_array()
        && let Some(sdk_caps) = claude_capabilities_from_sdk_models(sdk_models, version)
    {
        *caps = sdk_caps;
    }
    if let Some(cmds) = init["commands"].as_array() {
        caps.slash_commands = Some(map_claude_commands(cmds));
    }
    caps.fast_disabled_reason = init["fast_mode_disabled_reason"]
        .as_str()
        .and_then(fast_mode_block)
        .map(str::to_owned);
}

fn probe_claude_stream_init(bin: &Path, env: &BTreeMap<String, String>) -> Option<Value> {
    let args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
    ];
    let mut cmd = build_probe_command(bin, &args, env, empty_probe_dir().as_deref());
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let probe = spawn_interactive_probe(cmd, "claude-init-probe", |line| {
        serde_json::from_str::<Value>(line)
            .ok()
            .filter(|val| val["type"].as_str() == Some("control_response"))
    })?;
    let rx = &probe.rx;

    let init_frame =
        r#"{"type":"control_request","request_id":"init-1","request":{"subtype":"initialize"}}"#;
    probe.send(init_frame)?;

    rx.recv_timeout(Duration::from_secs(15)).ok()
}

fn probe_claude_auth_status(
    bin: &Path,
    env: &BTreeMap<String, String>,
) -> (Option<String>, Option<Value>) {
    let out = run_command_with_timeout(bin, &["auth", "status"], env, None, Duration::from_secs(5));
    let text = if !out.stdout.trim().is_empty() {
        out.stdout.trim()
    } else {
        out.stderr.trim()
    };
    if let Ok(parsed) = serde_json::from_str::<Value>(text) {
        let auth_state = match parsed["loggedIn"].as_bool() {
            Some(true) => Some("authenticated".to_owned()),
            Some(false) => Some("missing".to_owned()),
            None => None,
        };
        let metadata = build_claude_provider_metadata(&parsed);
        return (auth_state, metadata);
    }
    (None, None)
}

pub fn probe_claude(
    bin: Option<&Path>,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let mut caps = claude_base_capabilities(version);
    let mut auth_state = None;
    let mut provider_metadata = None;

    if let Some(exe) = bin {
        if let Some(init_msg) = probe_claude_stream_init(exe, &env) {
            let init_res = &init_msg["response"]["response"];
            apply_init_capabilities(&mut caps, init_res, version);
            if init_res.get("account").is_some_and(Value::is_object) {
                provider_metadata = build_claude_provider_metadata(&init_res["account"]);
                if provider_metadata.is_some() {
                    auth_state = Some("authenticated".to_owned());
                }
            }
        }
        if auth_state.is_none() || provider_metadata.is_none() {
            let (cli_auth, cli_meta) = probe_claude_auth_status(exe, &env);
            if auth_state.is_none() {
                auth_state = cli_auth;
            }
            if provider_metadata.is_none() {
                provider_metadata = cli_meta;
            }
        }
    }

    ProviderStatusOverlay {
        auth_state,
        login_command: Some("claude auth login".to_owned()),
        auth_methods: Some(vec![json!({
            "type": "terminal",
            "id": "claude-login",
            "name": "Claude login",
            "args": ["auth", "login"],
        })]),
        auth_logout_supported: Some(true),
        provider_metadata,
        update: Some(json!({
            "builtIn": { "binary": "claude", "args": ["update"] },
            "npm": "@anthropic-ai/claude-code",
            "brew": "claude",
            "homebrewCask": "claude-code",
            "winget": "Anthropic.ClaudeCode",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn claude_can_judge_with_a_text_only_run() {
        let caps = claude_base_capabilities(None);
        assert_eq!(caps.supports_text_only_one_shot, Some(true));
    }

    #[test]
    fn formats_and_sorts_dynamic_claude_sdk_models() {
        let sdk = vec![
            json!({
                "value": "default",
                "resolvedModel": "claude-opus-5-5",
                "displayName": "Default (recommended)",
                "supportsEffort": true,
                "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
                "supportsFastMode": true,
            }),
            json!({
                "value": "opus",
                "resolvedModel": "claude-opus-5-5",
                "displayName": "Opus 5.5",
                "supportsEffort": true,
                "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
                "supportsFastMode": true,
            }),
            json!({
                "value": "fable",
                "resolvedModel": "claude-fable-5-2",
                "displayName": "Fable 5.2",
                "supportsEffort": true,
                "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
                "supportsFastMode": true,
            }),
            json!({
                "value": "sonnet",
                "resolvedModel": "claude-sonnet-5-5",
                "displayName": "Sonnet 5.5",
                "supportsEffort": true,
                "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
            }),
            json!({
                "value": "haiku",
                "resolvedModel": "claude-haiku-5-5",
                "displayName": "Haiku 5.5",
                "supportsEffort": true,
                "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
            }),
        ];

        let caps = claude_capabilities_from_sdk_models(&sdk, Some("2.1.300")).expect("caps");
        assert_eq!(
            caps.models[0],
            json!({ "id": "claude-fable-5-2", "label": "Fable 5.2" })
        );
        assert_eq!(
            caps.models[1],
            json!({ "id": "claude-fable-5-1", "label": "Fable 5.1" })
        );
        assert!(
            caps.models
                .iter()
                .any(|m| m["id"] == "claude-opus-5-5" && m["label"] == "Opus 5.5")
        );
        assert!(
            caps.models
                .iter()
                .any(|m| m["id"] == "claude-sonnet-5-5" && m["label"] == "Sonnet 5.5")
        );
        assert!(
            caps.models
                .iter()
                .any(|m| m["id"] == "haiku" && m["label"] == "Haiku")
        );
        assert_eq!(
            caps.efforts.as_deref(),
            Some(
                &[
                    "low".to_owned(),
                    "medium".to_owned(),
                    "high".to_owned(),
                    "xHigh".to_owned(),
                    "max".to_owned()
                ][..]
            )
        );
        let hidden = caps.default_hidden_models.unwrap();
        assert!(hidden.contains(&"claude-fable-5".to_owned()));
        assert!(!hidden.contains(&"claude-fable-5-1".to_owned()));
        assert!(!hidden.contains(&"claude-fable-5-2".to_owned()));
    }

    #[test]
    fn sdk_models_preserve_cli_version_gating_for_unreported_builtins() {
        let sdk = vec![json!({
            "value": "sonnet",
            "resolvedModel": "claude-sonnet-4-6",
            "displayName": "Sonnet 4.6",
        })];
        let caps = claude_capabilities_from_sdk_models(&sdk, Some("2.1.60")).expect("caps");
        assert!(
            !caps
                .models
                .iter()
                .any(|m| m["id"] == CLAUDE_FABLE_51_MODEL_ID)
        );
        assert!(
            !caps
                .models
                .iter()
                .any(|m| m["id"] == CLAUDE_SONNET_5_MODEL_ID)
        );
    }

    fn fast_disabled(reply: &Value) -> Option<String> {
        let mut caps = claude_base_capabilities(Some("2.1.300"));
        apply_init_capabilities(&mut caps, reply, Some("2.1.300"));
        caps.fast_disabled_reason
    }

    #[test]
    fn fast_stays_available_when_the_probe_has_not_asked_for_it() {
        assert_eq!(fast_disabled(&json!({"fast_mode_state":"off"})), None);
        for reason in ["sdk_opt_in_required", "pending", "network_error", "unknown"] {
            let reply = json!({"fast_mode_state":"off", "fast_mode_disabled_reason":reason});
            assert_eq!(fast_disabled(&reply), None, "{reason}");
        }
        assert_eq!(fast_disabled(&json!({"fast_mode_state":"on"})), None);
    }

    #[test]
    fn fast_is_disabled_with_the_cause_the_cli_names() {
        let reply =
            |reason: &str| json!({"fast_mode_state":"off", "fast_mode_disabled_reason":reason});
        for (reason, shown) in [
            ("preference", "disabled by your organization"),
            ("model_not_allowed", "disabled by your organization"),
            ("free", "paid subscription"),
            ("extra_usage_disabled", "extra usage"),
            ("not_first_party", "this provider"),
            ("disabled_by_env", "environment variable"),
        ] {
            let message = fast_disabled(&reply(reason)).expect("disabled");
            assert!(message.contains(shown), "{reason}: {message}");
        }
    }

    /// The status of the profile `config` after a probe that found the built-ins.
    fn profile_status(config: Value) -> Value {
        use super::super::{apply_profile_capabilities, parse_configured_agent_instances};
        let settings = json!({"agentInstances":{"glm":{"driver":"claude", "config":config}}});
        let instance = parse_configured_agent_instances(&settings).remove(0);
        let mut status = json!({"capabilities":{}});
        crate::native_supervisor::detection::capabilities::apply_status_overlay(
            &mut status,
            ProviderStatusOverlay {
                capabilities: claude_base_capabilities(None),
                ..ProviderStatusOverlay::default()
            },
        );
        apply_profile_capabilities(&mut status, &instance);
        status["capabilities"].take()
    }

    fn ids(models: &Value) -> Vec<&str> {
        models
            .as_array()
            .expect("models")
            .iter()
            .filter_map(|model| model["id"].as_str())
            .collect()
    }

    #[test]
    fn profile_models_are_appended_once_with_their_labels() {
        let base = profile_status(json!({"configDir":"~/p"}));
        let caps = profile_status(json!({"configDir":"~/p", "models":[
            {"id":"glm-5.2", "label":"GLM 5.2"},
            {"id":"glm-4.5-air"},
            {"id":"claude-sonnet-5", "label":"Sonnet (custom)"},
            {"id":"glm-5.2", "label":"GLM duplicate"},
        ]}));
        let mut expected = ids(&base["models"]);
        expected.extend(["glm-5.2", "glm-4.5-air"]);
        assert_eq!(ids(&caps["models"]), expected);
        let label = |id: &str| {
            let models = caps["models"].as_array().expect("models");
            models
                .iter()
                .find(|model| model["id"] == id)
                .expect("model")["label"]
                .clone()
        };
        assert_eq!(label("glm-5.2"), "GLM 5.2");
        assert_eq!(label("glm-4.5-air"), "glm-4.5-air");
        assert_eq!(label("claude-sonnet-5"), "Sonnet (custom)");
        assert_eq!(caps["modelEfforts"], base["modelEfforts"]);
        assert_eq!(caps["modelContextSizes"], base["modelContextSizes"]);
    }

    #[test]
    fn a_profile_effort_list_narrows_the_levels_and_moves_the_default() {
        let caps = profile_status(json!({"configDir":"~/p", "efforts":["high","max"]}));
        assert_eq!(caps["efforts"], json!(["high", "max"]));
        assert_eq!(caps["defaultEffort"], "high");
        assert_eq!(caps["workflowModels"], json!([]));
        assert_eq!(
            caps["modelEfforts"]["claude-opus-5"],
            json!(["high", "max"])
        );

        let base = profile_status(json!({"configDir":"~/p"}));
        let caps = profile_status(json!({"configDir":"~/p", "efforts":["max","ultracode"]}));
        assert_eq!(caps["efforts"], json!(["max"]));
        assert_eq!(caps["defaultEffort"], "max");
        assert_eq!(caps["workflowModels"], base["workflowModels"]);

        // A list with no known level keeps the built-in ones.
        let caps = profile_status(json!({"configDir":"~/p", "efforts":["bogus","nope"]}));
        assert_eq!(caps["efforts"], base["efforts"]);
        assert_eq!(caps["defaultEffort"], base["defaultEffort"]);
    }

    #[test]
    fn a_profile_sets_its_default_and_per_model_efforts() {
        let caps = profile_status(json!({"configDir":"~/p",
            "models":[{"id":"k3[1m]", "label":"Kimi K3"}],
            "efforts":["low","high","max","ultracode"], "defaultEffort":"max",
            "modelEfforts":{"k3[1m]":["low","high","max","ultracode"]}}));
        assert_eq!(caps["defaultEffort"], "max");
        assert_eq!(
            caps["modelEfforts"]["k3[1m]"],
            json!(["low", "high", "max"])
        );
        assert_eq!(caps["modelContextSizes"]["k3[1m]"], json!(["400k", "1m"]));
        let workflow = caps["workflowModels"].as_array().expect("workflow models");
        assert!(workflow.contains(&json!("k3[1m]")));
        assert!(workflow.contains(&json!("claude-opus-5")));

        let caps = profile_status(json!({"configDir":"~/p",
            "modelEfforts":{"claude-opus-5":["low","high"]}}));
        let workflow = caps["workflowModels"].as_array().expect("workflow models");
        assert!(!workflow.contains(&json!("claude-opus-5")));
        assert!(workflow.contains(&json!("claude-fable-5-1")));
    }
}
