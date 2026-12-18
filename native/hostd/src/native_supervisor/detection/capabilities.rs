//! Shared capability structures, label formatters, effort ordering, and
//! context-window formatters matching the TypeScript supervisor contracts.

use std::collections::{BTreeMap, HashSet};

use serde_json::{Map, Value, json};

pub const EFFORT_CANONICAL_ORDER: &[&str] = &[
    "off", "none", "minimal", "low", "medium", "high", "xhigh", "max",
];

#[derive(Clone, Debug, Default)]
pub struct ProbedCapabilities {
    pub runtime_label: Option<String>,
    pub show_runtime_label_in_picker: Option<bool>,
    pub models: Vec<Value>,
    pub replace_models: bool,
    pub default_hidden_models: Option<Vec<String>>,
    pub efforts: Option<Vec<String>>,
    pub default_effort: Option<String>,
    pub model_efforts: Option<Map<String, Value>>,
    pub model_default_efforts: Option<Map<String, Value>>,
    pub sub_providers: Option<Vec<Value>>,
    pub model_sub_provider: Option<Map<String, Value>>,
    pub model_families: Option<Vec<Value>>,
    pub context_sizes: Option<Vec<Value>>,
    pub model_context_sizes: Option<Map<String, Value>>,
    pub default_context_size: Option<String>,
    pub context_size_change_reloads_session: Option<bool>,
    pub fast_models: Option<Vec<String>>,
    pub fast_disabled_reason: Option<String>,
    pub thinking_models: Option<Vec<String>>,
    pub workflow_models: Option<Vec<String>>,
    pub workflow_label: Option<String>,
    pub modes: Option<Vec<String>>,
    pub approval_policies: Option<Vec<Value>>,
    pub sandbox_modes: Option<Vec<Value>>,
    pub default_approval_policy: Option<String>,
    pub default_approvals_reviewer: Option<String>,
    pub default_sandbox_mode: Option<String>,
    pub bypass_permissions: Option<Value>,
    pub auto_approval: Option<Value>,
    pub supports_resume: Option<bool>,
    pub supports_direct_input: Option<bool>,
    pub supports_one_shot: Option<bool>,
    pub supports_text_only_one_shot: Option<bool>,
    pub requires_workspace_local_attachments: Option<bool>,
    pub reads_image_attachments_from_host: Option<bool>,
    pub live_input_mode: Option<String>,
    pub live_voice: Option<Value>,
    pub presentation_mode: Option<String>,
    pub presentation_modes: Option<Vec<String>>,
    pub requires_terminal_focus_before_input: Option<bool>,
    pub mcp_scope: Option<Value>,
    pub crossagent_mcp_routing: Option<String>,
    pub utility_rank: Option<u32>,
    pub setting_defs: Option<Vec<Value>>,
    pub slash_commands: Option<Vec<Value>>,
    pub disabled_skill_names: Option<Vec<String>>,
    pub reports_skill_catalog: Option<bool>,
    pub thread_title_commands: Option<Vec<Value>>,
    pub presentation_capabilities: Option<Value>,
}

#[derive(Clone, Debug, Default)]
pub struct ProviderStatusOverlay {
    pub label: Option<String>,
    pub version: Option<String>,
    pub executable_path: Option<String>,
    pub installed: Option<bool>,
    pub auth_state: Option<String>,
    pub acp_session_established: Option<bool>,
    pub login_command: Option<String>,
    pub login_command_display: Option<String>,
    pub prefer_terminal_login: Option<bool>,
    pub auth_methods: Option<Vec<Value>>,
    pub auth_logout_supported: Option<bool>,
    pub provider_metadata: Option<Value>,
    pub update: Option<Value>,
    pub runtime_variants: Option<Value>,
    pub session_runtime_routing: Option<Value>,
    pub presentation_auth_states: Option<Value>,
    pub presentation_auth_uses_provider_login: Option<Value>,
    pub capabilities: ProbedCapabilities,
}

pub fn apply_probed_capabilities(base: &mut Value, probed: ProbedCapabilities) {
    let Some(obj) = base.as_object_mut() else {
        return;
    };
    if let Some(v) = probed.runtime_label {
        obj.insert("runtimeLabel".into(), Value::String(v));
    }
    if let Some(v) = probed.show_runtime_label_in_picker {
        obj.insert("showRuntimeLabelInPicker".into(), Value::Bool(v));
    }
    if probed.replace_models || !probed.models.is_empty() {
        obj.insert("models".into(), Value::Array(probed.models));
    }
    if let Some(v) = probed.default_hidden_models {
        obj.insert(
            "defaultHiddenModels".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.efforts {
        obj.insert(
            "efforts".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.default_effort {
        obj.insert("defaultEffort".into(), Value::String(v));
    }
    if let Some(v) = probed.model_efforts {
        obj.insert("modelEfforts".into(), Value::Object(v));
    }
    if let Some(v) = probed.model_default_efforts {
        obj.insert("modelDefaultEfforts".into(), Value::Object(v));
    }
    if let Some(v) = probed.sub_providers {
        obj.insert("subProviders".into(), Value::Array(v));
    }
    if let Some(v) = probed.model_sub_provider {
        obj.insert("modelSubProvider".into(), Value::Object(v));
    }
    if let Some(v) = probed.model_families {
        obj.insert("modelFamilies".into(), Value::Array(v));
    }
    if let Some(v) = probed.context_sizes {
        obj.insert("contextSizes".into(), Value::Array(v));
    }
    if let Some(v) = probed.model_context_sizes {
        obj.insert("modelContextSizes".into(), Value::Object(v));
    }
    if let Some(v) = probed.default_context_size {
        obj.insert("defaultContextSize".into(), Value::String(v));
    }
    if let Some(v) = probed.context_size_change_reloads_session {
        obj.insert("contextSizeChangeReloadsSession".into(), Value::Bool(v));
    }
    if let Some(v) = probed.fast_models {
        obj.insert(
            "fastModels".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.fast_disabled_reason {
        obj.insert("fastDisabledReason".into(), Value::String(v));
    }
    if let Some(v) = probed.thinking_models {
        obj.insert(
            "thinkingModels".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.workflow_models {
        obj.insert(
            "workflowModels".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.workflow_label {
        obj.insert("workflowLabel".into(), Value::String(v));
    }
    if let Some(v) = probed.modes {
        obj.insert(
            "modes".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.approval_policies {
        obj.insert("approvalPolicies".into(), Value::Array(v));
    }
    if let Some(v) = probed.sandbox_modes {
        obj.insert("sandboxModes".into(), Value::Array(v));
    }
    if let Some(v) = probed.default_approval_policy {
        obj.insert("defaultApprovalPolicy".into(), Value::String(v));
    }
    if let Some(v) = probed.default_approvals_reviewer {
        obj.insert("defaultApprovalsReviewer".into(), Value::String(v));
    }
    if let Some(v) = probed.default_sandbox_mode {
        obj.insert("defaultSandboxMode".into(), Value::String(v));
    }
    if let Some(v) = probed.bypass_permissions {
        obj.insert("bypassPermissions".into(), v);
    }
    if let Some(v) = probed.auto_approval {
        obj.insert("autoApproval".into(), v);
    }
    if let Some(v) = probed.supports_resume {
        obj.insert("supportsResume".into(), Value::Bool(v));
    }
    if let Some(v) = probed.supports_direct_input {
        obj.insert("supportsDirectInput".into(), Value::Bool(v));
    }
    if let Some(v) = probed.supports_one_shot {
        obj.insert("supportsOneShot".into(), Value::Bool(v));
    }
    if let Some(v) = probed.supports_text_only_one_shot {
        obj.insert("supportsTextOnlyOneShot".into(), Value::Bool(v));
    }
    if let Some(v) = probed.requires_workspace_local_attachments {
        obj.insert("requiresWorkspaceLocalAttachments".into(), Value::Bool(v));
    }
    if let Some(v) = probed.reads_image_attachments_from_host {
        obj.insert("readsImageAttachmentsFromHost".into(), Value::Bool(v));
    }
    if let Some(v) = probed.live_input_mode {
        obj.insert("liveInputMode".into(), Value::String(v));
    }
    if let Some(v) = probed.live_voice {
        obj.insert("liveVoice".into(), v);
    }
    if let Some(v) = probed.presentation_mode {
        obj.insert("presentationMode".into(), Value::String(v));
    }
    if let Some(v) = probed.presentation_modes {
        obj.insert(
            "presentationModes".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.requires_terminal_focus_before_input {
        obj.insert("requiresTerminalFocusBeforeInput".into(), Value::Bool(v));
    }
    if let Some(v) = probed.mcp_scope {
        obj.insert("mcpScope".into(), v);
    }
    if let Some(v) = probed.crossagent_mcp_routing {
        obj.insert("crossagentMcpRouting".into(), Value::String(v));
    }
    if let Some(v) = probed.utility_rank {
        obj.insert("utilityRank".into(), json!(v));
    }
    if let Some(v) = probed.setting_defs {
        obj.insert("settingDefs".into(), Value::Array(v));
    }
    if let Some(v) = probed.slash_commands {
        obj.insert("slashCommands".into(), Value::Array(v));
    }
    if let Some(v) = probed.disabled_skill_names {
        obj.insert(
            "disabledSkillNames".into(),
            Value::Array(v.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(v) = probed.reports_skill_catalog {
        obj.insert("reportsSkillCatalog".into(), Value::Bool(v));
    }
    if let Some(v) = probed.thread_title_commands {
        obj.insert("threadTitleCommands".into(), Value::Array(v));
    }
    if let Some(v) = probed.presentation_capabilities {
        obj.insert("presentationCapabilities".into(), v);
    }
}

pub fn base_cap_json(probed: &ProbedCapabilities) -> Value {
    let mut cap = json!({
        "models": [],
        "efforts": [],
        "modelEfforts": {},
        "modes": ["agent", "plan"],
        "approvalPolicies": [],
        "sandboxModes": [],
        "supportsResume": true,
        "supportsDirectInput": true,
        "liveInputMode": "terminal",
        "presentationMode": "terminal",
        "settingDefs": [],
    });
    apply_probed_capabilities(&mut cap, probed.clone());
    cap
}

pub fn apply_status_overlay(status: &mut Value, overlay: ProviderStatusOverlay) {
    let Some(obj) = status.as_object_mut() else {
        return;
    };
    if let Some(v) = overlay.label {
        obj.insert("label".into(), Value::String(v));
    }
    if let Some(v) = overlay.installed {
        obj.insert("installed".into(), Value::Bool(v));
    }
    if let Some(v) = overlay.version {
        obj.insert("version".into(), Value::String(v));
    }
    if let Some(v) = overlay.executable_path {
        obj.insert("executablePath".into(), Value::String(v));
    }
    if let Some(v) = overlay.auth_state {
        obj.insert("authState".into(), Value::String(v));
    }
    if let Some(v) = overlay.acp_session_established {
        obj.insert("acpSessionEstablished".into(), Value::Bool(v));
    }
    if let Some(v) = overlay.login_command {
        obj.insert("loginCommand".into(), Value::String(v));
    }
    if let Some(v) = overlay.login_command_display {
        obj.insert("loginCommandDisplay".into(), Value::String(v));
    }
    if let Some(v) = overlay.prefer_terminal_login {
        obj.insert("preferTerminalLogin".into(), Value::Bool(v));
    }
    if let Some(v) = overlay.auth_methods {
        obj.insert("authMethods".into(), Value::Array(v));
    }
    if let Some(v) = overlay.auth_logout_supported {
        obj.insert("authLogoutSupported".into(), Value::Bool(v));
    }
    if let Some(v) = overlay.provider_metadata {
        obj.insert("providerMetadata".into(), v);
    }
    if let Some(v) = overlay.update {
        if let Some(new_map) = v.as_object()
            && let Some(existing) = obj.get_mut("update").and_then(Value::as_object_mut)
        {
            for (k, val) in new_map {
                existing.insert(k.clone(), val.clone());
            }
        } else {
            obj.insert("update".into(), v);
        }
    }
    if let Some(v) = overlay.runtime_variants {
        obj.insert("runtimeVariants".into(), v);
    }
    if let Some(v) = overlay.session_runtime_routing {
        obj.insert("sessionRuntimeRouting".into(), v);
    }
    if let Some(v) = overlay.presentation_auth_states {
        obj.insert("presentationAuthStates".into(), v);
    }
    if let Some(v) = overlay.presentation_auth_uses_provider_login {
        obj.insert("presentationAuthUsesProviderLogin".into(), v);
    }
    if let Some(cap) = obj.get_mut("capabilities") {
        apply_probed_capabilities(cap, overlay.capabilities);
    }
}

pub fn make_model_option(
    id: &str,
    label: &str,
    description: Option<&str>,
    tooltip_description: Option<&str>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("id".into(), Value::String(id.to_owned()));
    obj.insert("label".into(), Value::String(label.to_owned()));
    if let Some(desc) = description.filter(|s| !s.trim().is_empty()) {
        obj.insert("description".into(), Value::String(desc.to_owned()));
    }
    if let Some(tip) = tooltip_description.filter(|s| !s.trim().is_empty()) {
        obj.insert("tooltipDescription".into(), Value::String(tip.to_owned()));
    }
    Value::Object(obj)
}

pub fn capitalize_segment(segment: &str) -> String {
    let mut chars = segment.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let rest = chars.as_str();
    if rest.is_empty() {
        segment.to_owned()
    } else {
        format!("{}{}", first.to_ascii_uppercase(), rest)
    }
}

pub fn capitalize_word(segment: &str) -> String {
    let mut chars = segment.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
}

pub fn humanize_model_id(id: &str) -> String {
    id.split('-')
        .filter(|s| !s.is_empty())
        .map(capitalize_segment)
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn humanize_acp_mode_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .replace('_', " ")
        .split_whitespace()
        .map(capitalize_word)
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn canonicalize_effort_id(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "extra-high" | "extra_high" | "very-high" => "xhigh".to_owned(),
        _ => raw.trim().to_owned(),
    }
}

pub fn canonical_effort_rank(effort: &str) -> Option<usize> {
    let norm = effort.trim().to_ascii_lowercase();
    EFFORT_CANONICAL_ORDER.iter().position(|&e| e == norm)
}

pub fn sort_efforts_canonical(efforts: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut indexed: Vec<(usize, String)> = Vec::new();
    for (idx, raw) in efforts.iter().enumerate() {
        let canon = canonicalize_effort_id(raw);
        if canon.is_empty() || !seen.insert(canon.clone()) {
            continue;
        }
        indexed.push((idx, canon));
    }
    indexed.sort_by(|(idx_a, a), (idx_b, b)| {
        let rank_a = canonical_effort_rank(a);
        let rank_b = canonical_effort_rank(b);
        match (rank_a, rank_b) {
            (Some(ra), Some(rb)) => ra.cmp(&rb),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => idx_a.cmp(idx_b),
        }
    });
    indexed.into_iter().map(|(_, v)| v).collect()
}

pub fn format_context_window_label(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        let tenths = ((tokens as f64 / 1_000_000.0) * 10.0).round() / 10.0;
        if (tenths - tenths.round()).abs() < 1e-6 {
            return format!("{}M", tenths as u64);
        }
        return format!("{tenths:.1}M");
    }
    if tokens >= 1000 {
        const POWERS_OF_TWO_K: &[u64] = &[1, 2, 4, 8, 16, 32, 64, 128, 256, 512];
        let k_binary = tokens as f64 / 1024.0;
        for &size in POWERS_OF_TWO_K {
            if ((k_binary - size as f64).abs() / size as f64) < 0.02 {
                return format!("{size}K");
            }
        }
        let k_dec = ((tokens as f64) / 1000.0).round() as u64;
        return format!("{k_dec}K");
    }
    tokens.to_string()
}

pub fn build_context_size_capabilities(
    model_tokens: &BTreeMap<String, u64>,
) -> Option<(Vec<Value>, Map<String, Value>)> {
    if model_tokens.is_empty() {
        return None;
    }
    let mut by_label: BTreeMap<String, u64> = BTreeMap::new();
    let mut model_context_sizes = Map::new();
    for (model_id, &tokens) in model_tokens {
        if tokens == 0 {
            continue;
        }
        let label = format_context_window_label(tokens);
        by_label.entry(label.clone()).or_insert(tokens);
        model_context_sizes.insert(model_id.clone(), json!([label]));
    }
    if by_label.is_empty() {
        return None;
    }
    let mut pairs: Vec<(String, u64)> = by_label.into_iter().collect();
    pairs.sort_by_key(|(_, t)| *t);
    let context_sizes = pairs
        .into_iter()
        .map(|(label, _)| json!({ "id": label, "label": label }))
        .collect();
    Some((context_sizes, model_context_sizes))
}

pub fn resolve_unrestricted_permission_config(
    approval_policies: &[Value],
) -> (Option<String>, Option<Value>) {
    const BYPASS_CANDIDATES: &[&str] =
        &["never", "bypassPermissions", "yolo", "auto-high", "bypass"];
    for candidate in BYPASS_CANDIDATES {
        if approval_policies
            .iter()
            .any(|p| p["id"].as_str() == Some(*candidate))
        {
            return (
                Some((*candidate).to_owned()),
                Some(json!({ "approvalPolicy": candidate })),
            );
        }
    }
    (None, None)
}

pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b'
            && let Some(&next) = chars.peek()
        {
            if next == '[' {
                chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
                continue;
            } else if next == ']' {
                chars.next();
                while let Some(c) = chars.next() {
                    if c == '\x07' {
                        break;
                    }
                    if c == '\x1b' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
                continue;
            }
        }
        out.push(ch);
    }
    out
}

pub fn strip_bracket_params(model_id: &str) -> String {
    let mut out = String::with_capacity(model_id.len());
    let mut depth = 0usize;
    for ch in model_id.chars() {
        if ch == '[' {
            depth += 1;
        } else if ch == ']' && depth > 0 {
            depth -= 1;
        } else if depth == 0 {
            out.push(ch);
        }
    }
    out
}

pub fn is_dotted_number(s: &str) -> bool {
    let mut parts = s.split('.');
    let Some(first) = parts.next() else {
        return false;
    };
    if first.is_empty() || !first.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    match (parts.next(), parts.next()) {
        (None, _) => true,
        (Some(second), None) => !second.is_empty() && second.chars().all(|c| c.is_ascii_digit()),
        _ => false,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn context_window_label_snaps_powers_of_two() {
        assert_eq!(format_context_window_label(1_000_000), "1M");
        assert_eq!(format_context_window_label(1_048_576), "1M");
        assert_eq!(format_context_window_label(2_000_000), "2M");
        assert_eq!(format_context_window_label(131_072), "128K");
        assert_eq!(format_context_window_label(262_144), "256K");
        assert_eq!(format_context_window_label(272_000), "272K");
        assert_eq!(format_context_window_label(400_000), "400K");
    }

    #[test]
    fn sorts_and_canonicalizes_efforts() {
        let input = vec![
            "xhigh".to_owned(),
            "extra-high".to_owned(),
            "low".to_owned(),
            "custom".to_owned(),
            "medium".to_owned(),
            "none".to_owned(),
        ];
        assert_eq!(
            sort_efforts_canonical(&input),
            vec!["none", "low", "medium", "xhigh", "custom"]
        );
    }
}
