//! Codex CLI detection and `codex app-server` capability probing
//! (`model/list`, `configRequirements/read`, `skills/list`, `account/read`,
//! `thread/realtime/listVoices`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::{ConfiguredAgentInstance, codex_commands};
use crate::native_supervisor::context_windows;
use crate::native_supervisor::detection::binary::{
    build_probe_command, empty_probe_dir, parse_semver_triplet, run_command_with_timeout,
    spawn_interactive_probe, user_home_dir,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, capitalize_word, make_model_option,
};
use crate::native_supervisor::sessions::{codex_profile_home, native_profile_home};

/// What `config.toml` already sets for the values Settings can override, so an
/// empty field can show what applies. `max_threads` is Codex's accepted alias.
pub(super) fn config_defaults(
    instance: Option<&ConfiguredAgentInstance>,
    base_dir: &Path,
) -> Map<String, Value> {
    let home = match instance {
        Some(instance) => codex_profile_home(
            base_dir,
            &instance.id,
            instance.codex_local,
            instance.codex_home.as_deref(),
        )
        .and_then(|home| native_profile_home(&home))
        .ok(),
        None => std::env::var_os("CODEX_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| user_home_dir().map(|home| home.join(".codex"))),
    };
    let Some(config) = home
        .and_then(|home| std::fs::read_to_string(home.join("config.toml")).ok())
        .and_then(|text| text.parse::<toml_edit::DocumentMut>().ok())
    else {
        return Map::new();
    };
    let agents = config.get("agents").and_then(|item| item.as_table_like());
    let agent = |key: &str| agents.and_then(|table| table.get(key));
    let text = |item: Option<&toml_edit::Item>| {
        item.and_then(toml_edit::Item::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let max_threads = agent("max_concurrent_threads_per_session")
        .or_else(|| agent("max_threads"))
        .and_then(toml_edit::Item::as_integer)
        .map(|count| count.to_string());
    [
        ("subagentModel", text(agent("default_subagent_model"))),
        (
            "subagentReasoningEffort",
            text(agent("default_subagent_reasoning_effort")),
        ),
        ("maxSubagents", max_threads),
        (
            "planModeReasoningEffort",
            text(config.get("plan_mode_reasoning_effort")),
        ),
        ("parentModel", text(config.get("model"))),
        (
            "parentReasoningEffort",
            text(config.get("model_reasoning_effort")),
        ),
    ]
    .into_iter()
    .filter_map(|(key, value)| Some((key.to_owned(), json!(value?))))
    .collect()
}

const DEFAULT_CODEX_CONTEXT_WINDOWS: &[&str] = &["272k", "400k", "1m"];

pub fn build_codex_context_size_capabilities(
    model_ids: &[String],
    windows: &[&str],
) -> (Vec<Value>, Map<String, Value>, String) {
    let context_sizes: Vec<Value> = windows
        .iter()
        .map(|id| json!({ "id": id, "label": context_windows::label_for(id) }))
        .collect();
    let default_id = if windows.contains(&"400k") {
        "400k".to_owned()
    } else {
        windows.first().copied().unwrap_or("400k").to_owned()
    };
    let mut ordered_for_model = vec![default_id.clone()];
    for w in windows {
        if *w != default_id {
            ordered_for_model.push((*w).to_owned());
        }
    }
    let mut model_context_sizes = Map::new();
    for id in model_ids {
        model_context_sizes.insert(id.clone(), json!(ordered_for_model));
    }
    (context_sizes, model_context_sizes, default_id)
}

/// Offers the windows the user keeps instead of the built-in ones.
pub(super) fn apply_context_windows(capabilities: &mut Value, agent_settings: &Value) {
    // A profile pointed at a local model offers none.
    if !capabilities["contextSizes"].is_array() {
        return;
    }
    let Some(windows) = context_windows::saved(agent_settings, |_| true) else {
        return;
    };
    let ids: Vec<&str> = windows.iter().map(|(_, id)| id.as_str()).collect();
    let models: Vec<String> = capabilities["modelContextSizes"]
        .as_object()
        .map(|sizes| sizes.keys().cloned().collect())
        .unwrap_or_default();
    let (context_sizes, model_context_sizes, default_id) =
        build_codex_context_size_capabilities(&models, &ids);
    capabilities["contextSizes"] = Value::Array(context_sizes);
    capabilities["defaultContextSize"] = json!(default_id);
    if !models.is_empty() {
        capabilities["modelContextSizes"] = Value::Object(model_context_sizes);
    }
}

pub fn humanize_codex_model_name(id: &str, display_name: &str) -> String {
    let trimmed = display_name.trim();
    if !trimmed.is_empty() {
        let collapsed: String = trimmed
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
            .to_ascii_lowercase();
        if collapsed != id.to_ascii_lowercase() {
            return trimmed.to_owned();
        }
    }
    let stripped = if id.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("gpt-")) {
        id.get(4..).unwrap_or(id)
    } else {
        id
    };
    stripped
        .split('-')
        .map(|seg| {
            let mut chars = seg.chars();
            match (chars.next(), chars.as_str()) {
                (Some(first), rest) if !rest.is_empty() => {
                    format!("{}{}", first.to_ascii_uppercase(), rest)
                }
                _ => seg.to_owned(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn effort_rank(effort: &str) -> usize {
    match effort {
        "none" => 0,
        "minimal" => 1,
        "low" => 2,
        "medium" => 3,
        "high" => 4,
        "xhigh" => 5,
        _ => 99,
    }
}

fn approval_policy_label(id: &str) -> &str {
    match id {
        "on-request" => "On Request",
        "never" => "Trusted",
        "untrusted" => "Untrusted",
        other => other,
    }
}

fn sandbox_mode_label(id: &str) -> &str {
    match id {
        "workspace-write" => "Workspace Write",
        "read-only" => "Read Only",
        "danger-full-access" => "Full Access",
        other => other,
    }
}

fn codex_plan_label(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "free" => "ChatGPT Free".to_owned(),
        "go" => "ChatGPT Go".to_owned(),
        "plus" => "ChatGPT Plus".to_owned(),
        "pro" => "ChatGPT Pro 20x".to_owned(),
        "prolite" => "ChatGPT Pro 5x".to_owned(),
        "team" => "ChatGPT Team".to_owned(),
        "business" => "ChatGPT Business".to_owned(),
        "self_serve_business_usage_based" => "ChatGPT Business (Pay-as-you-go)".to_owned(),
        "enterprise" => "ChatGPT Enterprise".to_owned(),
        "enterprise_cbp_usage_based" => "ChatGPT Enterprise (Pay-as-you-go)".to_owned(),
        "edu" => "ChatGPT Edu".to_owned(),
        "unknown" => "ChatGPT".to_owned(),
        _ => capitalize_word(trimmed),
    }
}

fn codex_account_type_label(raw: &str) -> String {
    match raw {
        "apiKey" => "OpenAI API key".to_owned(),
        "amazonBedrock" => "Amazon Bedrock".to_owned(),
        other => other.to_owned(),
    }
}

fn codex_model_supports_fast(entry: &Value) -> bool {
    if let Some(tiers) = entry.get("additionalSpeedTiers") {
        return tiers.as_array().is_some_and(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .any(|t| t == "fast" || t == "priority")
        });
    }
    entry
        .get("serviceTiers")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty())
}

pub fn parse_codex_model_list_response(data: &[Value]) -> ProbedCapabilities {
    let mut visible: Vec<&Value> = data
        .iter()
        .filter(|entry| entry["hidden"].as_bool() != Some(true))
        .filter(|entry| entry["id"].as_str().is_some_and(|s| !s.is_empty()))
        .collect();
    if visible.is_empty() {
        return ProbedCapabilities::default();
    }
    visible.sort_by_key(|entry| i32::from(entry["id"].as_str() != Some("gpt-5.5")));

    let reports_tier_data = visible
        .iter()
        .any(|m| m.get("additionalSpeedTiers").is_some() || m.get("serviceTiers").is_some());

    let mut models = Vec::with_capacity(visible.len());
    let mut model_ids = Vec::with_capacity(visible.len());
    let mut fast_models = Vec::new();
    let mut sorted_efforts = Vec::new();
    let mut per_model_efforts = Vec::<(String, Vec<String>)>::new();

    for entry in &visible {
        let id = entry["id"].as_str().unwrap_or_default();
        let display_name = entry["displayName"].as_str().unwrap_or(id);
        models.push(make_model_option(
            id,
            &humanize_codex_model_name(id, display_name),
            None,
            None,
        ));
        model_ids.push(id.to_owned());
        if !reports_tier_data || codex_model_supports_fast(entry) {
            fast_models.push(id.to_owned());
        }
        let mut efforts: Vec<String> = entry["supportedReasoningEfforts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["reasoningEffort"].as_str().map(str::to_owned))
            .collect();
        efforts.sort_by_key(|e| effort_rank(e));
        for e in &efforts {
            // The stable sort must retain provider order for new, equally
            // ranked levels, including those absent from older clients.
            if !sorted_efforts.contains(e) {
                sorted_efforts.push(e.clone());
            }
        }
        per_model_efforts.push((id.to_owned(), efforts));
    }

    sorted_efforts.sort_by_key(|e| effort_rank(e));

    let default_entry = visible
        .iter()
        .find(|e| e["id"].as_str() == Some("gpt-5.5"))
        .or_else(|| {
            visible
                .iter()
                .find(|e| e["isDefault"].as_bool() == Some(true))
        })
        .or_else(|| visible.first())
        .copied();
    let default_effort = default_entry.and_then(|entry| {
        let id = entry["id"].as_str()?;
        let model_efforts = per_model_efforts
            .iter()
            .find(|(m, _)| m == id)
            .map(|(_, eff)| eff);
        if model_efforts.is_some_and(|eff| eff.iter().any(|e| e == "high")) {
            Some("high".to_owned())
        } else {
            entry["defaultReasoningEffort"].as_str().map(str::to_owned)
        }
    });

    let global_key = sorted_efforts.join(",");
    let mut model_efforts = Map::new();
    for (id, efforts) in per_model_efforts {
        if efforts.join(",") != global_key {
            model_efforts.insert(
                id,
                Value::Array(efforts.into_iter().map(Value::String).collect()),
            );
        }
    }

    let (context_sizes, model_context_sizes, default_context_size) =
        build_codex_context_size_capabilities(&model_ids, DEFAULT_CODEX_CONTEXT_WINDOWS);

    ProbedCapabilities {
        models,
        efforts: (!sorted_efforts.is_empty()).then_some(sorted_efforts),
        default_effort,
        model_efforts: (!model_efforts.is_empty()).then_some(model_efforts),
        fast_models: (!fast_models.is_empty()).then_some(fast_models),
        context_sizes: Some(context_sizes),
        model_context_sizes: Some(model_context_sizes),
        default_context_size: Some(default_context_size),
        context_size_change_reloads_session: Some(true),
        ..ProbedCapabilities::default()
    }
}

fn supports_codex_live_voice(user_agent: Option<&str>) -> bool {
    let Some(ua) = user_agent else {
        return false;
    };
    let Some((_, ver_part)) = ua.split_once('/') else {
        return false;
    };
    parse_semver_triplet(ver_part).is_some_and(|t| t >= (0, 153, 4))
}

fn has_codex_voices(voices: &Value) -> bool {
    voices
        .as_object()
        .is_some_and(|versions| !versions.is_empty())
        || voices.as_array().is_some_and(|items| !items.is_empty())
}

fn parse_codex_skills_list(res: &Value) -> (Vec<Value>, Vec<String>) {
    let mut slash_commands = Vec::new();
    let mut disabled_skill_names = Vec::new();
    let Some(data) = res["data"].as_array() else {
        return (slash_commands, disabled_skill_names);
    };
    for bucket in data {
        let Some(skills) = bucket["skills"].as_array() else {
            continue;
        };
        for skill in skills {
            let Some(name) = skill["name"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if skill["enabled"].as_bool() == Some(false) {
                disabled_skill_names.push(name.to_owned());
                continue;
            }
            let desc = skill["description"]
                .as_str()
                .or_else(|| skill["shortDescription"].as_str())
                .map(str::trim)
                .unwrap_or("");
            let label = if desc.is_empty() {
                name.to_owned()
            } else {
                format!("{name} — {desc}")
            };
            let scope = if skill["scope"].as_str() == Some("repo") {
                "project"
            } else {
                "global"
            };
            let mut obj = Map::new();
            obj.insert("id".into(), Value::String(name.to_owned()));
            obj.insert("label".into(), Value::String(label));
            if !desc.is_empty() {
                obj.insert("description".into(), Value::String(desc.to_owned()));
            }
            obj.insert("section".into(), Value::String("skills".to_owned()));
            obj.insert("skillName".into(), Value::String(name.to_owned()));
            obj.insert("skillInvocation".into(), Value::String(format!("${name}")));
            obj.insert("skillProvider".into(), Value::String("Codex".to_owned()));
            obj.insert("skillScope".into(), Value::String(scope.to_owned()));
            slash_commands.push(Value::Object(obj));
        }
    }
    (slash_commands, disabled_skill_names)
}

pub fn probe_codex(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let (context_sizes, model_context_sizes, default_context_size) =
        build_codex_context_size_capabilities(&[], DEFAULT_CODEX_CONTEXT_WINDOWS);

    let mut caps = ProbedCapabilities {
        models: vec![
            make_model_option("gpt-5.4", "5.4", None, None),
            make_model_option("gpt-5.4-mini", "5.4 Mini", None, None),
            make_model_option("gpt-5.3-codex", "5.3 Codex", None, None),
        ],
        efforts: Some(vec![
            "low".to_owned(),
            "medium".to_owned(),
            "high".to_owned(),
            "xhigh".to_owned(),
        ]),
        default_effort: Some("high".to_owned()),
        context_sizes: Some(context_sizes),
        model_context_sizes: Some(model_context_sizes),
        default_context_size: Some(default_context_size),
        context_size_change_reloads_session: Some(true),
        default_approval_policy: Some("never".to_owned()),
        default_sandbox_mode: Some("danger-full-access".to_owned()),
        slash_commands: Some(codex_commands::built_in_slash_commands()),
        bypass_permissions: Some(json!({
            "approvalPolicy": "never",
            "sandboxMode": "danger-full-access",
        })),
        auto_approval: Some(json!({
            "approvalPolicy": "on-request",
            "approvalsReviewer": "auto_review",
            "sandboxMode": "workspace-write",
        })),
        reports_skill_catalog: Some(true),
        crossagent_mcp_routing: Some("provider-session".to_owned()),
        utility_rank: Some(10),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    let mut auth_state = None;
    let mut provider_metadata = None;

    if let Some(exe) = bin
        && let Some(probed) = probe_codex_app_server(exe, &env)
    {
        if !probed.caps.models.is_empty() {
            caps.models = probed.caps.models;
            caps.model_context_sizes = probed.caps.model_context_sizes;
        }
        if probed.caps.efforts.is_some() {
            caps.efforts = probed.caps.efforts;
        }
        if probed.caps.default_effort.is_some() {
            caps.default_effort = probed.caps.default_effort;
        }
        if probed.caps.model_efforts.is_some() {
            caps.model_efforts = probed.caps.model_efforts;
        }
        if probed.caps.fast_models.is_some() {
            caps.fast_models = probed.caps.fast_models;
        }
        if probed.caps.approval_policies.is_some() {
            caps.approval_policies = probed.caps.approval_policies;
        }
        if probed.caps.sandbox_modes.is_some() {
            caps.sandbox_modes = probed.caps.sandbox_modes;
        }
        if probed.caps.default_approval_policy.is_some() {
            caps.default_approval_policy = probed.caps.default_approval_policy;
        }
        if probed.caps.default_sandbox_mode.is_some() {
            caps.default_sandbox_mode = probed.caps.default_sandbox_mode;
        }
        if probed.caps.default_approvals_reviewer.is_some() {
            caps.default_approvals_reviewer = probed.caps.default_approvals_reviewer;
        }
        if probed.caps.slash_commands.is_some() {
            caps.slash_commands = probed.caps.slash_commands;
        }
        if probed.caps.disabled_skill_names.is_some() {
            caps.disabled_skill_names = probed.caps.disabled_skill_names;
        }
        if probed.caps.live_voice.is_some() {
            caps.live_voice = probed.caps.live_voice;
        }
        auth_state = probed.auth_state;
        provider_metadata = probed.provider_metadata;
    }

    if auth_state.is_none()
        && let Some(exe) = bin
    {
        let out = run_command_with_timeout(
            exe,
            &["login", "status"],
            &env,
            None,
            Duration::from_secs(4),
        );
        let text = format!("{} {}", out.stdout, out.stderr).to_ascii_lowercase();
        if text.contains("not logged in") || text.contains("login required") {
            auth_state = Some("missing".to_owned());
        } else if text.contains("logged in using") {
            auth_state = Some("authenticated".to_owned());
        }
    }

    ProviderStatusOverlay {
        label: Some("Codex".to_owned()),
        auth_state,
        login_command: Some("codex login".to_owned()),
        auth_methods: Some(vec![json!({
            "type": "terminal",
            "id": "codex-login",
            "name": "Codex login",
            "args": ["login"],
        })]),
        auth_logout_supported: Some(true),
        provider_metadata,
        update: Some(json!({
            "builtIn": { "binary": "codex", "args": ["update"] },
            "preferPackageManagerOnWindows": ["npm-global", "pnpm-global", "bun-global"],
            "npm": "@openai/codex",
            "homebrewCask": "codex",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

struct CodexAppServerProbe {
    caps: ProbedCapabilities,
    auth_state: Option<String>,
    provider_metadata: Option<Value>,
}

fn probe_codex_app_server(
    bin: &Path,
    env: &BTreeMap<String, String>,
) -> Option<CodexAppServerProbe> {
    let mut env_with_term = env.clone();
    env_with_term
        .entry("TERM".to_owned())
        .or_insert_with(|| "xterm-256color".to_owned());

    let cwd = empty_probe_dir();
    let mut cmd = build_probe_command(bin, &["app-server"], &env_with_term, cwd.as_deref());
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let probe = spawn_interactive_probe(cmd, "codex-probe-stdout", |line| {
        serde_json::from_str::<Value>(line).ok()
    })?;
    let rx = &probe.rx;

    let deadline = Instant::now() + Duration::from_secs(12);
    let wait_for_id = |target_id: u64| -> Option<Value> {
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return None;
            }
            let msg = rx.recv_timeout(rem).ok()?;
            if msg.get("method").is_none() && msg["id"].as_u64() == Some(target_id) {
                return Some(msg);
            }
        }
    };

    let init_req = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": { "name": "poracode-probe", "version": "0.1.0" },
            "capabilities": { "experimentalApi": true, "requestAttestation": false }
        }
    }))
    .ok()?;
    probe.send(&init_req)?;
    let init_msg = wait_for_id(1)?;
    let user_agent = init_msg["result"]["userAgent"].as_str().map(str::to_owned);

    for frame in [
        r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#,
        r#"{"jsonrpc":"2.0","id":2,"method":"model/list","params":{"includeHidden":false}}"#,
        r#"{"jsonrpc":"2.0","id":3,"method":"configRequirements/read","params":{}}"#,
        r#"{"jsonrpc":"2.0","id":4,"method":"skills/list","params":{"forceReload":true}}"#,
        r#"{"jsonrpc":"2.0","id":5,"method":"account/read","params":{"refreshToken":false}}"#,
        r#"{"jsonrpc":"2.0","id":6,"method":"thread/realtime/listVoices","params":{}}"#,
    ] {
        probe.send(frame)?;
    }

    let mut model_msg = None;
    let mut reqs_msg = None;
    let mut skills_msg = None;
    let mut account_msg = None;
    let mut voices_msg = None;
    let mut remaining = 5usize;
    while remaining > 0 {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            break;
        }
        let Ok(msg) = rx.recv_timeout(rem) else {
            break;
        };
        if msg.get("method").is_some() {
            continue;
        }
        match msg["id"].as_u64() {
            Some(2) if model_msg.is_none() => {
                model_msg = Some(msg);
                remaining -= 1;
            }
            Some(3) if reqs_msg.is_none() => {
                reqs_msg = Some(msg);
                remaining -= 1;
            }
            Some(4) if skills_msg.is_none() => {
                skills_msg = Some(msg);
                remaining -= 1;
            }
            Some(5) if account_msg.is_none() => {
                account_msg = Some(msg);
                remaining -= 1;
            }
            Some(6) if voices_msg.is_none() => {
                voices_msg = Some(msg);
                remaining -= 1;
            }
            _ => {}
        }
    }

    drop(probe);

    let mut caps = model_msg
        .and_then(|msg| msg["result"]["data"].as_array().cloned())
        .map(|data| parse_codex_model_list_response(&data))
        .unwrap_or_default();

    if let Some(reqs) = reqs_msg.and_then(|msg| msg["result"]["requirements"].as_object().cloned())
    {
        if let Some(policies) = reqs
            .get("allowedApprovalPolicies")
            .and_then(Value::as_array)
        {
            let pols: Vec<Value> = policies
                .iter()
                .filter_map(Value::as_str)
                .map(|id| json!({ "id": id, "label": approval_policy_label(id) }))
                .collect();
            if !pols.iter().any(|p| p["id"].as_str() == Some("never"))
                && let Some(first_id) = pols.first().and_then(|p| p["id"].as_str())
            {
                let def = if pols.iter().any(|p| p["id"].as_str() == Some("on-request")) {
                    "on-request"
                } else {
                    first_id
                };
                caps.default_approval_policy = Some(def.to_owned());
            }
            caps.approval_policies = Some(pols);
        }
        if let Some(modes) = reqs.get("allowedSandboxModes").and_then(Value::as_array) {
            let sbs: Vec<Value> = modes
                .iter()
                .filter_map(Value::as_str)
                .map(|id| json!({ "id": id, "label": sandbox_mode_label(id) }))
                .collect();
            if !sbs
                .iter()
                .any(|m| m["id"].as_str() == Some("danger-full-access"))
                && let Some(first_id) = sbs.first().and_then(|m| m["id"].as_str())
            {
                let def = if sbs
                    .iter()
                    .any(|m| m["id"].as_str() == Some("workspace-write"))
                {
                    "workspace-write"
                } else {
                    first_id
                };
                caps.default_sandbox_mode = Some(def.to_owned());
            }
            caps.sandbox_modes = Some(sbs);
        }
        if caps.default_approval_policy.as_deref() == Some("on-request")
            && caps.default_sandbox_mode.as_deref() == Some("workspace-write")
        {
            caps.default_approvals_reviewer = Some("auto_review".to_owned());
        }
    }

    let mut skills = Vec::new();
    if let Some(skills_res) = skills_msg.and_then(|m| m.get("result").cloned()) {
        let (commands, disabled) = parse_codex_skills_list(&skills_res);
        skills = commands;
        if !disabled.is_empty() {
            caps.disabled_skill_names = Some(disabled);
        }
    }
    caps.slash_commands = Some(codex_commands::slash_commands(&init_msg["result"], skills));

    let mut auth_state = None;
    let mut provider_metadata = None;
    let mut is_chatgpt = false;
    if let Some(acc) = account_msg
        .as_ref()
        .and_then(|m| m["result"]["account"].as_object())
    {
        let mut meta = Map::new();
        let acc_type = acc.get("type").and_then(Value::as_str).unwrap_or("");
        is_chatgpt = acc_type == "chatgpt";
        if is_chatgpt {
            auth_state = Some("authenticated".to_owned());
            if let Some(email) = acc
                .get("email")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                meta.insert("authenticatedAs".into(), Value::String(email.to_owned()));
            }
            if let Some(plan) = acc
                .get("planType")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                meta.insert("plan".into(), Value::String(codex_plan_label(plan)));
            }
            meta.insert("authMethod".into(), Value::String("ChatGPT".to_owned()));
        } else if !acc_type.is_empty() {
            auth_state = Some("authenticated".to_owned());
            meta.insert(
                "authMethod".into(),
                Value::String(codex_account_type_label(acc_type)),
            );
        }
        if !meta.is_empty() {
            provider_metadata = Some(Value::Object(meta));
        }
    } else if account_msg.is_some() {
        let requires_auth = account_msg
            .as_ref()
            .and_then(|m| m["result"]["requiresOpenaiAuth"].as_bool())
            == Some(true);
        if requires_auth {
            auth_state = Some("missing".to_owned());
        }
    }

    if is_chatgpt
        && supports_codex_live_voice(user_agent.as_deref())
        && voices_msg.is_some_and(|m| has_codex_voices(&m["result"]["voices"]))
    {
        caps.live_voice = Some(json!({ "transport": "webrtc", "dataChannel": "oai-events" }));
    }

    Some(CodexAppServerProbe {
        caps,
        auth_state,
        provider_metadata,
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn an_unprobed_codex_still_suggests_its_built_in_commands() {
        let commands = probe_codex(None, None, None)
            .capabilities
            .slash_commands
            .unwrap();
        assert!(commands.iter().any(|command| command["id"] == "model"));
        assert!(
            commands
                .iter()
                .all(|command| command["section"] != "skills")
        );
    }

    #[test]
    fn codex_live_voice_accepts_versioned_voice_catalog() {
        assert!(has_codex_voices(&json!({ "v1": ["cove"] })));
        assert!(has_codex_voices(&json!(["cove"])));
        assert!(!has_codex_voices(&json!({})));
        assert!(!has_codex_voices(&json!([])));
        assert!(!has_codex_voices(&Value::Null));
    }

    #[test]
    fn explicit_null_speed_tiers_do_not_fall_back_to_service_tiers() {
        let parsed = parse_codex_model_list_response(&[json!({
            "id": "model",
            "additionalSpeedTiers": null,
            "serviceTiers": [{ "id": "priority" }]
        })]);
        assert!(parsed.fast_models.is_none());
    }

    #[test]
    fn preserves_server_order_for_unranked_reasoning_levels() {
        let parsed = parse_codex_model_list_response(&[json!({
            "id":"gpt-test",
            "supportedReasoningEfforts":[
                {"reasoningEffort":"max"}, {"reasoningEffort":"ultra"},
                {"reasoningEffort":"persistent"}, {"reasoningEffort":"low"}
            ]
        })]);
        assert_eq!(
            parsed.efforts.unwrap(),
            ["low", "max", "ultra", "persistent"]
        );
        assert!(parsed.model_efforts.is_none());
    }

    #[test]
    fn parses_codex_models_efforts_fast_and_context() {
        let parsed = parse_codex_model_list_response(&[
            json!({
                "id": "gpt-hidden",
                "displayName": "Hidden Model",
                "hidden": true,
                "isDefault": false,
                "defaultReasoningEffort": "low",
                "supportedReasoningEfforts": [{ "reasoningEffort": "low" }],
            }),
            json!({
                "id": "gpt-5.4-mini",
                "displayName": "GPT-5.4 Mini",
                "hidden": false,
                "isDefault": false,
                "defaultReasoningEffort": "medium",
                "additionalSpeedTiers": [],
                "supportedReasoningEfforts": [
                    { "reasoningEffort": "high" },
                    { "reasoningEffort": "low" }
                ],
            }),
            json!({
                "id": "gpt-5.5",
                "displayName": "Codex Next",
                "hidden": false,
                "isDefault": false,
                "defaultReasoningEffort": "medium",
                "additionalSpeedTiers": ["fast"],
                "supportedReasoningEfforts": [
                    { "reasoningEffort": "xhigh" },
                    { "reasoningEffort": "high" },
                    { "reasoningEffort": "medium" },
                    { "reasoningEffort": "low" }
                ],
            }),
        ]);

        assert_eq!(parsed.models.len(), 2);
        assert_eq!(
            parsed.models[0],
            json!({ "id": "gpt-5.5", "label": "Codex Next" })
        );
        assert_eq!(
            parsed.models[1],
            json!({ "id": "gpt-5.4-mini", "label": "5.4 Mini" })
        );
        assert_eq!(
            parsed.efforts,
            Some(vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into()
            ])
        );
        assert_eq!(parsed.default_effort.as_deref(), Some("high"));
        assert_eq!(parsed.fast_models, Some(vec!["gpt-5.5".to_owned()]));
        assert_eq!(parsed.default_context_size.as_deref(), Some("400k"));
        assert_eq!(
            parsed.model_context_sizes.as_ref().unwrap().get("gpt-5.5"),
            Some(&json!(["400k", "272k", "1m"]))
        );
    }
}
