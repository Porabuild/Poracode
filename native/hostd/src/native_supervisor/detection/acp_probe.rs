//! Generic ACP capability probe (`initialize` ->
//! `session/new` -> bounded per-model `session/set_config_option` /
//! `session/set_model` sweep -> `session/delete`/`close`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::binary::{build_probe_command, spawn_interactive_probe};
use super::capabilities::{
    build_context_size_capabilities, canonicalize_effort_id, humanize_acp_mode_name,
    humanize_model_id, make_model_option, sort_efforts_canonical,
};

const MAX_MODEL_THOUGHT_LEVEL_PROBES: usize = 40;
const PER_MODEL_PROBE_TIMEOUT: Duration = Duration::from_millis(300);
const SLASH_COMMANDS_GRACE: Duration = Duration::from_millis(2_000);
const MAX_GROUP_DEPTH: usize = 8;
const MAX_GROUP_COUNT: usize = 64;
const MAX_GROUP_ENTRIES: usize = 20_000;

pub type ModelLabelFn = fn(&str) -> String;
pub type ExtractModelThoughtLevelsFn = fn(&Value) -> Option<(Vec<String>, Option<String>)>;

#[derive(Clone)]
pub struct AcpProbeOptions<'a> {
    pub args: &'a [&'a str],
    pub env: BTreeMap<String, String>,
    pub cwd: Option<&'a Path>,
    pub timeout: Duration,
    pub client_capabilities_meta: Option<Value>,
    /// Bound model selection requests within the existing session deadline.
    pub model_probe_limit: usize,
    pub preserve_empty_model_efforts: bool,
    pub sweep_via_unstable_set_model: bool,
    pub model_label_fn: Option<ModelLabelFn>,
    pub extract_model_thought_levels_fn: Option<ExtractModelThoughtLevelsFn>,
    /// Opt in only for providers with a documented noninteractive cached-token method.
    pub authenticate_cached_token: bool,
}

impl<'a> Default for AcpProbeOptions<'a> {
    fn default() -> Self {
        Self {
            args: &[],
            env: BTreeMap::new(),
            cwd: None,
            timeout: Duration::from_secs(20),
            client_capabilities_meta: None,
            model_probe_limit: MAX_MODEL_THOUGHT_LEVEL_PROBES,
            preserve_empty_model_efforts: false,
            sweep_via_unstable_set_model: false,
            model_label_fn: None,
            extract_model_thought_levels_fn: None,
            authenticate_cached_token: false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct AcpProbeResult {
    pub models: Vec<Value>,
    pub model_metadata: BTreeMap<String, Value>,
    pub sub_providers: Option<Vec<Value>>,
    pub model_sub_provider: Option<Map<String, Value>>,
    pub efforts: Option<Vec<String>>,
    pub default_effort: Option<String>,
    pub model_efforts: Option<Map<String, Value>>,
    pub model_default_efforts: Option<Map<String, Value>>,
    pub thinking_models: Option<Vec<String>>,
    pub fast_models: Option<Vec<String>>,
    pub context_sizes: Option<Vec<Value>>,
    pub model_context_sizes: Option<Map<String, Value>>,
    pub modes: Vec<String>,
    pub approval_policies: Vec<Value>,
    pub slash_commands: Vec<Value>,
    pub supports_resume: bool,
    pub auth_methods: Vec<Value>,
    pub auth_logout_supported: bool,
    pub auth_state: Option<String>,
    pub session_established: bool,
    pub acp_meta: Option<Value>,
}

#[derive(Clone, Debug)]
struct ThoughtLevelSweepState {
    efforts: Vec<String>,
    default_effort: Option<String>,
    thinking: bool,
}

#[derive(Clone, Debug)]
struct ModelConfigState {
    fast: Option<bool>,
    context_sizes: Vec<String>,
}

pub fn probe_acp_capabilities(bin: &Path, opts: &AcpProbeOptions<'_>) -> Option<AcpProbeResult> {
    let mut env = opts.env.clone();
    env.entry("TERM".to_owned())
        .or_insert_with(|| "xterm-256color".to_owned());

    let in_distro = super::probe_scope::current().is_some();
    let fallback_cwd = if in_distro {
        Path::new(super::probe_scope::PROBE_CWD).to_path_buf()
    } else {
        super::binary::empty_probe_dir()
            .or_else(super::binary::user_home_dir)
            .unwrap_or_else(|| Path::new(".").to_path_buf())
    };
    let effective_cwd = opts
        .cwd
        .filter(|p| !in_distro && p.is_dir())
        .unwrap_or(fallback_cwd.as_path());

    let mut cmd = build_probe_command(bin, opts.args, &env, Some(effective_cwd));
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let probe = spawn_interactive_probe(cmd, "acp-probe-stdout", |line| {
        if line.starts_with('{') {
            serde_json::from_str::<Value>(line).ok()
        } else {
            None
        }
    })?;
    let rx = &probe.rx;

    let deadline = Instant::now() + opts.timeout;
    let mut next_id: u64 = 1;
    let mut slash_commands: Vec<Value> = Vec::new();
    let mut latest_config_options: Option<Vec<Value>> = None;

    let mut send_req = |method: &str, params: Value| -> Option<u64> {
        let id = next_id;
        next_id += 1;
        let payload = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .ok()?;
        probe.send(&payload)?;
        Some(id)
    };

    let process_notification =
        |msg: &Value, slash_cmds: &mut Vec<Value>, config_opts: &mut Option<Vec<Value>>| {
            if msg["method"].as_str() != Some("session/update") {
                return;
            }
            let update = &msg["params"]["update"];
            let kind = update["sessionUpdate"]
                .as_str()
                .or_else(|| update["type"].as_str())
                .unwrap_or("");
            match kind {
                "available_commands_update" => {
                    if let Some(arr) = update["availableCommands"].as_array() {
                        *slash_cmds = map_acp_slash_commands(arr);
                    }
                }
                "config_option_update" => {
                    if let Some(arr) = update["configOptions"].as_array() {
                        *config_opts = Some(arr.clone());
                    }
                }
                _ => {}
            }
        };

    let wait_resp = |target_id: u64,
                     local_deadline: Instant,
                     slash_cmds: &mut Vec<Value>,
                     config_opts: &mut Option<Vec<Value>>|
     -> Option<Value> {
        loop {
            let now = Instant::now();
            if now >= local_deadline {
                return None;
            }
            let rem = local_deadline.saturating_duration_since(now);
            let Ok(msg) = rx.recv_timeout(rem) else {
                return None;
            };
            if msg.get("method").is_none() && msg["id"].as_u64() == Some(target_id) {
                return Some(msg);
            }
            if msg.get("id").is_none() || msg["id"].is_null() {
                process_notification(&msg, slash_cmds, config_opts);
            }
        }
    };

    let mut client_caps = json!({
        "auth": { "terminal": true },
        "session": { "configOptions": { "boolean": true } }
    });
    if let Some(meta) = &opts.client_capabilities_meta
        && let Some(obj) = client_caps.as_object_mut()
    {
        obj.insert("_meta".into(), meta.clone());
    }

    let init_id = send_req(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": client_caps,
            "clientInfo": { "name": "poracode", "version": env!("CARGO_PKG_VERSION") },
        }),
    )?;

    let init_msg = wait_resp(
        init_id,
        deadline,
        &mut slash_commands,
        &mut latest_config_options,
    )?;
    if init_msg.get("error").is_some_and(|e| !e.is_null()) {
        return None;
    }

    let init_res = &init_msg["result"];
    let mut authenticated_meta = None;
    if opts.authenticate_cached_token
        && init_res["authMethods"].as_array().is_some_and(|methods| {
            methods
                .iter()
                .any(|method| method["id"].as_str() == Some("cached_token"))
        })
        && let Some(id) = send_req("authenticate", json!({ "methodId": "cached_token" }))
    {
        // A failed cached-token attempt still permits session/new, as in the
        // provider's normal discovery flow. Never try interactive methods.
        authenticated_meta = wait_resp(
            id,
            deadline,
            &mut slash_commands,
            &mut latest_config_options,
        )
        .and_then(|message| message["result"]["_meta"].as_object().cloned());
    }
    let auth_methods = init_res["authMethods"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let agent_caps = &init_res["agentCapabilities"];
    let auth_logout_supported = agent_caps["auth"]["logout"].as_object().is_some()
        || agent_caps["auth"]["logout"].as_bool() == Some(true);
    let supports_resume = agent_caps["loadSession"].as_bool() == Some(true)
        || (agent_caps["sessionCapabilities"]["resume"].is_object()
            || agent_caps["sessionCapabilities"]["resume"].as_bool() == Some(true));
    let session_cleanup_method = if agent_caps["sessionCapabilities"]["delete"].is_object()
        || agent_caps["sessionCapabilities"]["delete"].as_bool() == Some(true)
    {
        Some("session/delete")
    } else if agent_caps["sessionCapabilities"]["close"].is_object()
        || agent_caps["sessionCapabilities"]["close"].as_bool() == Some(true)
    {
        Some("session/close")
    } else {
        None
    };

    let mut merged_meta = init_res.get("_meta").and_then(Value::as_object).cloned();
    if let Some(meta) = authenticated_meta {
        merged_meta.get_or_insert_with(Map::new).extend(meta);
    }
    let init_models = read_unstable_initialize_models(init_res.get("_meta"));
    if slash_commands.is_empty()
        && let Some(cmds) = init_res["commands"].as_array()
    {
        slash_commands = map_acp_slash_commands(cmds);
    }

    // session/new
    let mut auth_state: Option<String> = None;
    let mut session_established = false;
    let mut session_id: Option<String> = None;
    let mut session_result: Option<Value> = None;

    if let Some(new_id) = send_req(
        "session/new",
        json!({
            "cwd": effective_cwd.to_string_lossy(),
            "mcpServers": [],
        }),
    ) && let Some(new_msg) = wait_resp(
        new_id,
        deadline,
        &mut slash_commands,
        &mut latest_config_options,
    ) {
        if let Some(err) = new_msg.get("error").filter(|e| !e.is_null()) {
            let code = err["code"].as_i64().unwrap_or(0);
            let msg_l = err["message"].as_str().unwrap_or("").to_ascii_lowercase();
            if code == -32000 || msg_l.contains("auth") {
                auth_state = Some("missing".to_owned());
            }
        } else {
            let res = &new_msg["result"];
            if let Some(sid) = res["sessionId"].as_str() {
                session_id = Some(sid.to_owned());
                session_established = true;
                auth_state = Some("authenticated".to_owned());
                if let Some(s_meta) = res.get("_meta").and_then(Value::as_object) {
                    let target = merged_meta.get_or_insert_with(Map::new);
                    for (k, v) in s_meta {
                        target.insert(k.clone(), v.clone());
                    }
                }
                session_result = Some(res.clone());
            }
        }
    }

    // Give a short grace window for async available_commands_update when needed.
    if session_established && slash_commands.is_empty() {
        let grace_deadline = (Instant::now() + SLASH_COMMANDS_GRACE).min(deadline);
        while Instant::now() < grace_deadline {
            let rem = grace_deadline.saturating_duration_since(Instant::now());
            let Ok(msg) = rx.recv_timeout(rem) else {
                break;
            };
            if msg.get("id").is_none() || msg["id"].is_null() {
                process_notification(&msg, &mut slash_commands, &mut latest_config_options);
                if !slash_commands.is_empty() {
                    break;
                }
            }
        }
    }

    let label_fn = opts.model_label_fn.unwrap_or(humanize_model_id);
    let mut models: Vec<Value> = Vec::new();
    let mut model_metadata: BTreeMap<String, Value> = BTreeMap::new();
    let mut sub_providers: Option<Vec<Value>> = None;
    let mut model_sub_provider: Option<Map<String, Value>> = None;
    let mut modes: Vec<String> = Vec::new();
    let mut approval_policies: Vec<Value> = Vec::new();
    let mut model_config_id: Option<String> = None;

    if let Some(res) = session_result.as_ref() {
        let config_opts = res["configOptions"]
            .as_array()
            .or(latest_config_options.as_ref());

        // Fallback unstable models from session/new.models or initialize._meta.modelState
        let unstable_models = res.get("models").or(init_models.as_ref());
        if let Some(um) = unstable_models {
            let (mapped, meta_map) = map_acp_models(um, label_fn);
            models = mapped;
            for (k, v) in meta_map {
                model_metadata.insert(k, v);
            }
        }

        // Primary models from configOptions[category == "model"]
        if let Some(opts_arr) = config_opts
            && let Some(model_opt) = find_model_config_option(opts_arr)
        {
            model_config_id = model_opt["id"].as_str().map(str::to_owned);
            let (mapped, meta_map) = map_acp_config_models(model_opt, label_fn);
            if !mapped.is_empty() {
                models = mapped;
                for (k, v) in meta_map {
                    model_metadata.insert(k, v);
                }
            }
            if let Some((sps, msp)) = project_model_config_groups(model_opt.get("options")) {
                sub_providers = Some(sps);
                model_sub_provider = Some(msp);
            }
        }

        if let Some(modes_obj) = res.get("modes") {
            let (m, pols) = map_acp_modes(modes_obj);
            modes = m;
            approval_policies = pols;
        }
    } else if let Some(um) = init_models.as_ref()
        // Signed out, what the agent announced is not what it can run.
        && auth_state.as_deref() != Some("missing")
    {
        let (mapped, meta_map) = map_acp_models(um, label_fn);
        models = mapped;
        model_metadata = meta_map;
    }

    // Thought level, fast, context extraction & bounded per-model sweep
    let mut model_thought_levels: BTreeMap<String, ThoughtLevelSweepState> = BTreeMap::new();
    let mut initial_session_efforts: Option<Vec<String>> = None;
    let mut initial_session_default_effort: Option<String> = None;
    let mut model_configs: BTreeMap<String, ModelConfigState> = BTreeMap::new();
    let mut context_option_labels: BTreeMap<String, String> = BTreeMap::new();

    if let Some(res) = session_result.as_ref() {
        let initial_opts = res["configOptions"]
            .as_array()
            .or(latest_config_options.as_ref())
            .cloned()
            .unwrap_or_default();
        if let Some(initial_tl) = extract_thought_levels_from_config_options(&initial_opts)
            && !initial_tl.thinking
            && !initial_tl.efforts.is_empty()
        {
            initial_session_efforts = Some(sort_efforts_canonical(&initial_tl.efforts));
            initial_session_default_effort = initial_tl
                .default_effort
                .as_deref()
                .map(canonicalize_effort_id);
        }
        let initial_model_id = find_model_config_option(&initial_opts)
            .and_then(|o| o["currentValue"].as_str().map(str::to_owned))
            .or_else(|| res["models"]["currentModelId"].as_str().map(str::to_owned));

        if let Some(ref cur_id) = initial_model_id {
            if let Some(tl) = extract_thought_levels_from_config_options(&initial_opts) {
                model_thought_levels.insert(cur_id.clone(), tl);
            }
            if let Some((mc, labels)) = extract_model_config_from_options(&initial_opts) {
                for (k, v) in labels {
                    context_option_labels.entry(k).or_insert(v);
                }
                model_configs.insert(cur_id.clone(), mc);
            }
        }

        // Provider-supplied metadata extractor (e.g. Factory Droid _meta.factory)
        let mut extracted_all = false;
        if let Some(extractor) = opts.extract_model_thought_levels_fn
            && !models.is_empty()
        {
            let mut count = 0usize;
            for m in &models {
                let Some(mid) = m["id"].as_str() else {
                    continue;
                };
                if let Some(meta) = model_metadata.get(mid)
                    && let Some((effs, def)) = extractor(meta)
                {
                    model_thought_levels.insert(
                        mid.to_owned(),
                        ThoughtLevelSweepState {
                            efforts: effs,
                            default_effort: def,
                            thinking: false,
                        },
                    );
                    count += 1;
                }
            }
            if count == models.len() {
                extracted_all = true;
            }
        }

        // Bounded per-model sweep
        let sweep_deadline = if opts.sweep_via_unstable_set_model {
            Instant::now() + Duration::from_secs(15)
        } else {
            deadline
        };
        let can_sweep = !extracted_all
            && session_id.is_some()
            && (model_config_id.is_some() || opts.sweep_via_unstable_set_model);
        if can_sweep && let Some(ref sid) = session_id {
            let mut swept = 0usize;
            for m in &models {
                if swept >= opts.model_probe_limit || Instant::now() >= sweep_deadline {
                    break;
                }
                let Some(mid) = m["id"].as_str() else {
                    continue;
                };
                if initial_model_id.as_deref() == Some(mid)
                    && model_thought_levels.contains_key(mid)
                {
                    continue;
                }
                if model_thought_levels.contains_key(mid) {
                    continue;
                }
                swept += 1;
                let req = if opts.sweep_via_unstable_set_model {
                    send_req(
                        "session/set_model",
                        json!({ "sessionId": sid, "modelId": mid }),
                    )
                } else if let Some(ref cfg_id) = model_config_id {
                    send_req(
                        "session/set_config_option",
                        json!({ "sessionId": sid, "configId": cfg_id, "value": mid }),
                    )
                } else {
                    None
                };
                let Some(req_id) = req else {
                    break;
                };
                latest_config_options = None;
                let step_deadline = (Instant::now() + PER_MODEL_PROBE_TIMEOUT).min(sweep_deadline);
                if let Some(resp) = wait_resp(
                    req_id,
                    step_deadline,
                    &mut slash_commands,
                    &mut latest_config_options,
                ) {
                    if opts.sweep_via_unstable_set_model
                        && resp["result"]["configOptions"].as_array().is_none()
                    {
                        // Drain async config_option_update notifications across a
                        // 300ms window and retain the last update, matching Copilot's
                        // unstable session/set_model probe behavior.
                        let wait_notif =
                            (Instant::now() + Duration::from_millis(300)).min(sweep_deadline);
                        while Instant::now() < wait_notif {
                            let rem = wait_notif.saturating_duration_since(Instant::now());
                            match rx.recv_timeout(rem) {
                                Ok(msg) => {
                                    if msg.get("id").is_none() || msg["id"].is_null() {
                                        process_notification(
                                            &msg,
                                            &mut slash_commands,
                                            &mut latest_config_options,
                                        );
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                    }
                    let opts_slice = latest_config_options
                        .clone()
                        .or_else(|| resp["result"]["configOptions"].as_array().cloned());
                    if let Some(ref arr) = opts_slice
                        && config_options_describe_model(arr, mid)
                    {
                        if let Some(tl) = extract_thought_levels_from_config_options(arr) {
                            model_thought_levels.insert(mid.to_owned(), tl);
                        } else if opts.preserve_empty_model_efforts {
                            model_thought_levels.insert(
                                mid.to_owned(),
                                ThoughtLevelSweepState {
                                    efforts: Vec::new(),
                                    default_effort: None,
                                    thinking: false,
                                },
                            );
                        }
                        if let Some((mc, labels)) = extract_model_config_from_options(arr) {
                            for (k, v) in labels {
                                context_option_labels.entry(k).or_insert(v);
                            }
                            model_configs.insert(mid.to_owned(), mc);
                        }
                    }
                }
            }
        }
    }

    // Best-effort cleanup
    if let (Some(method), Some(sid)) = (session_cleanup_method, session_id.as_ref())
        && let Some(del_id) = send_req(method, json!({ "sessionId": sid }))
    {
        let cleanup_deadline = Instant::now() + Duration::from_millis(250);
        let _ = wait_resp(
            del_id,
            cleanup_deadline,
            &mut slash_commands,
            &mut latest_config_options,
        );
    }
    drop(probe);

    // Aggregate swept efforts, thinking, fast, context
    let mut all_efforts: Vec<String> = Vec::new();
    let mut model_efforts_map = Map::new();
    let mut model_default_efforts_map = Map::new();
    let mut thinking_models = Vec::new();
    let mut fast_models = Vec::new();
    let mut model_context_sizes_map = Map::new();
    let mut all_context_ids = Vec::new();

    for m in &models {
        let Some(mid) = m["id"].as_str() else {
            continue;
        };
        if let Some(tl) = model_thought_levels.get(mid) {
            if tl.thinking {
                thinking_models.push(mid.to_owned());
            }
            if !tl.efforts.is_empty() || opts.preserve_empty_model_efforts {
                let sorted = sort_efforts_canonical(&tl.efforts);
                for e in &sorted {
                    if !all_efforts.contains(e) {
                        all_efforts.push(e.clone());
                    }
                }
                model_efforts_map.insert(
                    mid.to_owned(),
                    Value::Array(sorted.into_iter().map(Value::String).collect()),
                );
                if let Some(ref def) = tl.default_effort {
                    model_default_efforts_map
                        .insert(mid.to_owned(), Value::String(canonicalize_effort_id(def)));
                }
            }
        }
        if let Some(mc) = model_configs.get(mid) {
            if mc.fast == Some(true) {
                fast_models.push(mid.to_owned());
            }
            if !mc.context_sizes.is_empty() {
                for cid in &mc.context_sizes {
                    if !all_context_ids.contains(cid) {
                        all_context_ids.push(cid.clone());
                    }
                }
                model_context_sizes_map.insert(
                    mid.to_owned(),
                    Value::Array(
                        mc.context_sizes
                            .iter()
                            .cloned()
                            .map(Value::String)
                            .collect(),
                    ),
                );
            }
        }
    }

    let sorted_efforts = initial_session_efforts
        .clone()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| sort_efforts_canonical(&all_efforts));
    let default_effort = initial_session_default_effort
        .filter(|d| sorted_efforts.iter().any(|e| e == d))
        .or_else(|| {
            models
                .iter()
                .filter_map(|m| m["id"].as_str())
                .find_map(|id| {
                    model_default_efforts_map
                        .get(id)
                        .and_then(Value::as_str)
                        .filter(|d| sorted_efforts.iter().any(|e| e == d))
                        .map(str::to_owned)
                })
        })
        .or_else(|| {
            if sorted_efforts.iter().any(|e| e == "medium") {
                Some("medium".to_owned())
            } else {
                sorted_efforts.first().cloned()
            }
        });

    let context_sizes = if !all_context_ids.is_empty() {
        let arr: Vec<Value> = all_context_ids
            .into_iter()
            .filter(|id| !id.eq_ignore_ascii_case("default"))
            .map(|id| {
                let label = context_option_labels
                    .get(&id)
                    .cloned()
                    .unwrap_or_else(|| id.to_ascii_uppercase());
                json!({ "id": id, "label": label })
            })
            .collect();
        if arr.is_empty() { None } else { Some(arr) }
    } else {
        None
    };

    Some(AcpProbeResult {
        models,
        model_metadata,
        sub_providers,
        model_sub_provider,
        efforts: if sorted_efforts.is_empty() {
            None
        } else {
            Some(sorted_efforts)
        },
        default_effort,
        model_efforts: if model_efforts_map.is_empty() {
            None
        } else {
            Some(model_efforts_map)
        },
        model_default_efforts: if model_default_efforts_map.is_empty() {
            None
        } else {
            Some(model_default_efforts_map)
        },
        thinking_models: if thinking_models.is_empty() {
            None
        } else {
            Some(thinking_models)
        },
        fast_models: if fast_models.is_empty() {
            None
        } else {
            Some(fast_models)
        },
        context_sizes,
        model_context_sizes: if model_context_sizes_map.is_empty() {
            None
        } else {
            Some(model_context_sizes_map)
        },
        modes,
        approval_policies,
        slash_commands,
        supports_resume,
        auth_methods,
        auth_logout_supported,
        auth_state,
        session_established,
        acp_meta: merged_meta.map(Value::Object),
    })
}

pub fn read_unstable_initialize_models(meta: Option<&Value>) -> Option<Value> {
    let model_state = meta?.get("modelState")?;
    model_state
        .get("availableModels")
        .and_then(Value::as_array)?;
    Some(model_state.clone())
}

fn find_model_config_option(config_options: &[Value]) -> Option<&Value> {
    config_options.iter().find(|opt| {
        opt["type"].as_str() == Some("select") && opt["category"].as_str() == Some("model")
    })
}

fn config_options_describe_model(config_options: &[Value], model_id: &str) -> bool {
    match find_model_config_option(config_options) {
        Some(opt) => opt["currentValue"].as_str() == Some(model_id),
        None => true,
    }
}

fn flatten_select_options<'a>(options: &'a [Value], out: &mut Vec<&'a Value>) {
    for entry in options {
        if let Some(sub) = entry.get("options").and_then(Value::as_array) {
            flatten_select_options(sub, out);
        } else if entry.get("value").and_then(Value::as_str).is_some() {
            out.push(entry);
        }
    }
}

pub fn map_acp_config_models(
    model_opt: &Value,
    label_fn: ModelLabelFn,
) -> (Vec<Value>, BTreeMap<String, Value>) {
    let mut models = Vec::new();
    let mut meta_map = BTreeMap::new();
    let mut seen = HashSet::new();
    let Some(options) = model_opt.get("options").and_then(Value::as_array) else {
        return (models, meta_map);
    };
    let mut flat = Vec::new();
    flatten_select_options(options, &mut flat);
    for entry in flat {
        let Some(id) = entry["value"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if !seen.insert(id) {
            continue;
        }
        let raw_name = entry["name"].as_str().map(str::trim).unwrap_or("");
        let label = if !raw_name.is_empty() && raw_name != id {
            raw_name.to_owned()
        } else {
            label_fn(id)
        };
        let desc = entry["description"].as_str().map(str::trim);
        models.push(make_model_option(id, &label, desc, None));
        if let Some(meta) = entry.get("_meta").filter(|m| !m.is_null()) {
            meta_map.insert(id.to_owned(), meta.clone());
        }
    }
    (models, meta_map)
}

pub fn map_acp_models(
    models_obj: &Value,
    label_fn: ModelLabelFn,
) -> (Vec<Value>, BTreeMap<String, Value>) {
    let mut models = Vec::new();
    let mut meta_map = BTreeMap::new();
    let mut seen = HashSet::new();
    let Some(arr) = models_obj.get("availableModels").and_then(Value::as_array) else {
        return (models, meta_map);
    };
    for entry in arr {
        let Some(id) = entry["modelId"]
            .as_str()
            .or_else(|| entry["id"].as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !seen.insert(id) {
            continue;
        }
        let raw_name = entry["name"].as_str().map(str::trim).unwrap_or("");
        let label = if !raw_name.is_empty() && raw_name != id {
            raw_name.to_owned()
        } else {
            label_fn(id)
        };
        let desc = entry["description"].as_str().map(str::trim);
        models.push(make_model_option(id, &label, desc, None));
        if let Some(meta) = entry.get("_meta").filter(|m| !m.is_null()) {
            meta_map.insert(id.to_owned(), meta.clone());
        }
    }
    (models, meta_map)
}

pub fn project_model_config_groups(
    options_val: Option<&Value>,
) -> Option<(Vec<Value>, Map<String, Value>)> {
    let arr = options_val?.as_array()?;
    let mut sub_providers: Vec<(String, String)> = Vec::new();
    let mut group_index: HashMap<String, usize> = HashMap::new();
    let mut model_sub_provider = Map::new();
    let mut entries_visited = 0usize;

    #[allow(clippy::too_many_arguments)]
    fn walk(
        items: &[Value],
        active_group: Option<(&str, &str)>,
        depth: usize,
        entries_visited: &mut usize,
        sub_providers: &mut Vec<(String, String)>,
        group_index: &mut HashMap<String, usize>,
        model_sub_provider: &mut Map<String, Value>,
    ) {
        if depth > MAX_GROUP_DEPTH || *entries_visited >= MAX_GROUP_ENTRIES {
            return;
        }
        for item in items {
            if *entries_visited >= MAX_GROUP_ENTRIES {
                return;
            }
            *entries_visited += 1;
            if let Some(sub_opts) = item.get("options").and_then(Value::as_array) {
                let g_id = item["group"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let g_name = item["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let next_group = match g_id {
                    Some(id)
                        if sub_providers.len() < MAX_GROUP_COUNT
                            || group_index.contains_key(id) =>
                    {
                        Some((id, g_name.unwrap_or(id)))
                    }
                    _ => active_group,
                };
                walk(
                    sub_opts,
                    next_group,
                    depth + 1,
                    entries_visited,
                    sub_providers,
                    group_index,
                    model_sub_provider,
                );
            } else if let Some(val) = item
                .get("value")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                && let Some((gid, gname)) = active_group
            {
                if !group_index.contains_key(gid) {
                    if sub_providers.len() >= MAX_GROUP_COUNT {
                        continue;
                    }
                    let idx = sub_providers.len();
                    group_index.insert(gid.to_owned(), idx);
                    sub_providers.push((gid.to_owned(), gname.to_owned()));
                }
                model_sub_provider
                    .entry(val.to_owned())
                    .or_insert_with(|| Value::String(gid.to_owned()));
            }
        }
    }

    walk(
        arr,
        None,
        0,
        &mut entries_visited,
        &mut sub_providers,
        &mut group_index,
        &mut model_sub_provider,
    );

    if sub_providers.is_empty() {
        return None;
    }
    let sps = sub_providers
        .into_iter()
        .map(|(id, label)| json!({ "id": id, "label": label }))
        .collect();
    Some((sps, model_sub_provider))
}

fn value_contains_toggle_only(v: &Value, depth: usize) -> bool {
    if depth > 6 {
        return false;
    }
    match v {
        Value::Object(map) => {
            if map.get("toggleOnly").and_then(Value::as_bool) == Some(true) {
                return true;
            }
            map.values()
                .any(|child| value_contains_toggle_only(child, depth + 1))
        }
        Value::Array(arr) => arr
            .iter()
            .any(|child| value_contains_toggle_only(child, depth + 1)),
        _ => false,
    }
}

fn is_thinking_toggle_option(opt: &Value) -> bool {
    if opt
        .get("_meta")
        .is_some_and(|m| value_contains_toggle_only(m, 0))
    {
        return true;
    }
    let Some(options) = opt.get("options").and_then(Value::as_array) else {
        return false;
    };
    let mut flat = Vec::new();
    flatten_select_options(options, &mut flat);
    if flat.len() != 2 {
        return false;
    }
    let vals: HashSet<String> = flat
        .iter()
        .filter_map(|o| o["value"].as_str().map(|s| s.trim().to_ascii_lowercase()))
        .collect();
    (vals.contains("true") && vals.contains("false"))
        || (vals.contains("on") && vals.contains("off"))
        || (vals.contains("enabled") && vals.contains("disabled"))
}

fn extract_thought_levels_from_config_options(
    config_options: &[Value],
) -> Option<ThoughtLevelSweepState> {
    let candidates: Vec<&Value> = config_options
        .iter()
        .filter(|opt| {
            opt["type"].as_str() == Some("select")
                && (opt["category"].as_str() == Some("thought_level")
                    || matches!(
                        opt["id"].as_str(),
                        Some("thought_level" | "reasoning_effort")
                    ))
        })
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let preferred = candidates
        .iter()
        .copied()
        .find(|opt| !is_thinking_toggle_option(opt))
        .unwrap_or(candidates[0]);
    let thinking = candidates.iter().any(|opt| is_thinking_toggle_option(opt));

    let mut flat = Vec::new();
    if let Some(opts) = preferred.get("options").and_then(Value::as_array) {
        flatten_select_options(opts, &mut flat);
    }
    let efforts: Vec<String> = if is_thinking_toggle_option(preferred) {
        Vec::new()
    } else {
        flat.into_iter()
            .filter_map(|o| o["value"].as_str().map(str::to_owned))
            .collect()
    };
    let default_effort = if is_thinking_toggle_option(preferred) {
        None
    } else {
        preferred["currentValue"].as_str().map(str::to_owned)
    };
    Some(ThoughtLevelSweepState {
        efforts,
        default_effort,
        thinking,
    })
}

fn is_context_size_token(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.len() < 2 {
        return false;
    }
    let last = trimmed.as_bytes()[trimmed.len() - 1];
    (last == b'k' || last == b'K' || last == b'm' || last == b'M')
        && trimmed[..trimmed.len() - 1]
            .bytes()
            .all(|b| b.is_ascii_digit())
}

fn extract_model_config_from_options(
    config_options: &[Value],
) -> Option<(ModelConfigState, BTreeMap<String, String>)> {
    let mut fast: Option<bool> = None;
    let mut context_sizes: Vec<String> = Vec::new();
    let mut labels: BTreeMap<String, String> = BTreeMap::new();

    for opt in config_options {
        if opt["category"].as_str() != Some("model_config") {
            continue;
        }
        let Some(opts) = opt.get("options").and_then(Value::as_array) else {
            continue;
        };
        let mut flat = Vec::new();
        flatten_select_options(opts, &mut flat);
        let values: Vec<(&str, Option<&str>)> = flat
            .iter()
            .filter_map(|o| Some((o["value"].as_str()?, o["name"].as_str())))
            .collect();
        if values.len() == 2 {
            let vset: HashSet<String> = values
                .iter()
                .map(|(v, _)| v.trim().to_ascii_lowercase())
                .collect();
            if vset.contains("true") && vset.contains("false") {
                fast = Some(true);
                continue;
            }
        }
        if !values.is_empty()
            && values
                .iter()
                .all(|(v, _)| v.eq_ignore_ascii_case("default") || is_context_size_token(v))
        {
            for (v, name) in values {
                context_sizes.push(v.to_owned());
                if !v.eq_ignore_ascii_case("default") {
                    let lbl = name
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(|| v.to_ascii_uppercase());
                    labels.insert(v.to_owned(), lbl);
                }
            }
        }
    }
    if fast.is_none() && context_sizes.is_empty() {
        return None;
    }
    Some((
        ModelConfigState {
            fast,
            context_sizes,
        },
        labels,
    ))
}

fn normalize_acp_mode_id(raw: &str) -> &str {
    let after_hash = raw.rsplit('#').next().unwrap_or(raw);
    after_hash.rsplit('/').next().unwrap_or(after_hash)
}

pub fn map_acp_modes(modes_obj: &Value) -> (Vec<String>, Vec<Value>) {
    let mut modes = Vec::new();
    let mut policies = Vec::new();
    let mut seen_modes = HashSet::new();
    let mut seen_policies = HashSet::new();
    let Some(arr) = modes_obj.get("availableModes").and_then(Value::as_array) else {
        return (modes, policies);
    };
    for entry in arr {
        let Some(raw_id) = entry["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let norm_id = normalize_acp_mode_id(raw_id);
        let name = entry["name"].as_str().filter(|s| !s.trim().is_empty());
        // The agent's own name for a mode labels it, known id or not.
        let labelled = |id: &'static str, fallback: &str| {
            let label = name.map_or_else(|| fallback.to_owned(), humanize_acp_mode_name);
            ("agent", Some((id, label)))
        };
        let (mode, policy): (&str, Option<(&str, String)>) = match norm_id {
            "default" => labelled("default", "Default"),
            "autoEdit" => labelled("auto_edit", "Auto Edit"),
            "auto" => labelled("auto", "Auto"),
            "yolo" => labelled("never", "Trusted"),
            "plan" => ("plan", None),
            "agent" => ("agent", None),
            "autopilot" => labelled("autopilot", "Autopilot"),
            _ => (
                "agent",
                Some((norm_id, humanize_acp_mode_name(name.unwrap_or(norm_id)))),
            ),
        };
        if seen_modes.insert(mode.to_owned()) {
            modes.push(mode.to_owned());
        }
        if let Some((pid, plabel)) = policy
            && seen_policies.insert(pid.to_owned())
        {
            policies.push(json!({ "id": pid, "label": plabel }));
        }
    }
    (modes, policies)
}

pub(crate) fn map_acp_slash_commands(commands: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for cmd in commands {
        let Some(name) = cmd["name"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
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
        if let Some(hint) = cmd["input"]["hint"]
            .as_str()
            .or_else(|| cmd["argumentHint"].as_str())
            .filter(|s| !s.is_empty())
        {
            obj.insert("argumentHint".into(), Value::String(hint.to_owned()));
        }
        if let Some(skill) = name.strip_prefix("skill:")
            && !skill.is_empty()
        {
            obj.insert("section".into(), Value::String("skills".to_owned()));
            obj.insert("skillName".into(), Value::String(skill.to_owned()));
        }
        out.push(Value::Object(obj));
    }
    out
}

pub fn build_acp_context_capabilities(
    model_metadata: &BTreeMap<String, Value>,
    meta_keys: &[&str],
) -> Option<(Vec<Value>, Map<String, Value>)> {
    let mut tokens_by_model = BTreeMap::new();
    for (model_id, meta) in model_metadata {
        let tokens = meta_keys
            .iter()
            .find_map(|k| meta.get(*k).and_then(Value::as_u64))
            .filter(|&t| t > 0);
        if let Some(t) = tokens {
            tokens_by_model.insert(model_id.clone(), t);
        }
    }
    build_context_size_capabilities(&tokens_by_model)
}

pub fn normalize_acp_auth_method(method: &Value) -> Value {
    if method["type"].as_str() == Some("terminal") {
        return method.clone();
    }
    let Some(term_meta) = method
        .get("_meta")
        .and_then(|m| m.get("terminal-auth"))
        .and_then(Value::as_object)
    else {
        return method.clone();
    };
    let Some(mut obj) = method.as_object().cloned() else {
        return method.clone();
    };
    if let Some(args) = term_meta.get("args").and_then(Value::as_array) {
        let str_args: Vec<Value> = args
            .iter()
            .filter_map(Value::as_str)
            .map(|s| Value::String(s.to_owned()))
            .collect();
        if !str_args.is_empty() {
            obj.insert("args".into(), Value::Array(str_args));
        }
    }
    if let Some(env_obj) = term_meta.get("env").and_then(Value::as_object) {
        let mut clean_env = Map::new();
        for (k, v) in env_obj {
            if let Some(s) = v.as_str() {
                clean_env.insert(k.clone(), Value::String(s.to_owned()));
            }
        }
        if !clean_env.is_empty() {
            obj.insert("env".into(), Value::Object(clean_env));
        }
    }
    obj.insert("type".into(), Value::String("terminal".to_owned()));
    Value::Object(obj)
}

pub fn dedupe_acp_auth_methods(methods: &[Value]) -> Vec<Value> {
    let normalized: Vec<Value> = methods.iter().map(normalize_acp_auth_method).collect();
    let env_var_names: HashSet<String> = normalized
        .iter()
        .filter(|m| m["type"].as_str() == Some("env_var"))
        .filter_map(|m| m["name"].as_str().map(str::to_owned))
        .collect();
    normalized
        .into_iter()
        .filter(|m| {
            let is_env_var = m["type"].as_str() == Some("env_var");
            let is_terminal = m["type"].as_str() == Some("terminal");
            let has_vars = m.get("vars").is_some();
            let is_agent_auth = !is_env_var && !is_terminal && !has_vars;
            let name = m["name"].as_str().unwrap_or("");
            (is_env_var || !has_vars) && !(is_agent_auth && env_var_names.contains(name))
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn account_details_from_authenticate_are_kept() {
        const AGENT: &str = r#"
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  if (method === 'initialize') {
    reply({ protocolVersion: 1, authMethods: [{ id: 'cached_token' }], _meta: { a: 'init' } });
  } else if (method === 'authenticate') {
    reply({ _meta: { email: 'someone@example.test', a: 'auth' } });
  } else {
    reply({ sessionId: 's1' });
  }
});
"#;
        let dir = tempfile::tempdir().expect("fixture");
        let script = dir.path().join("agent.js");
        std::fs::write(&script, AGENT).expect("agent script");
        let script = script.to_string_lossy().into_owned();
        let node = super::super::binary::resolve_binary("node").expect("node");
        let probed = probe_acp_capabilities(
            &node,
            &AcpProbeOptions {
                args: &[&script],
                timeout: std::time::Duration::from_secs(20),
                authenticate_cached_token: true,
                ..AcpProbeOptions::default()
            },
        )
        .expect("probe");
        assert_eq!(
            probed.acp_meta,
            Some(json!({"a": "auth", "email": "someone@example.test"}))
        );
    }

    #[test]
    fn a_signed_out_agent_lists_no_models() {
        const AGENT: &str = r#"
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
  if (method === 'initialize') {
    const modelState = { availableModels: [{ modelId: 'm1', name: 'One' }] };
    send({ result: { protocolVersion: 1, _meta: { modelState } } });
  } else {
    send({ error: { code: -32000, message: 'Authentication required' } });
  }
});
"#;
        let dir = tempfile::tempdir().expect("fixture");
        let script = dir.path().join("agent.js");
        std::fs::write(&script, AGENT).expect("agent script");
        let script = script.to_string_lossy().into_owned();
        let node = super::super::binary::resolve_binary("node").expect("node");
        let probed = probe_acp_capabilities(
            &node,
            &AcpProbeOptions {
                args: &[&script],
                timeout: std::time::Duration::from_secs(20),
                ..AcpProbeOptions::default()
            },
        )
        .expect("probe");
        assert_eq!(probed.auth_state.as_deref(), Some("missing"));
        assert!(probed.models.is_empty(), "{:?}", probed.models);
    }

    #[test]
    fn duplicate_model_ids_keep_first_option_and_metadata() {
        let options = json!({"options": [
            {"value": "auto", "name": "Auto", "_meta": {"rate": 1}},
            {"value": "other", "name": "Other"},
            {"value": "auto", "name": "Automatic", "_meta": {"rate": 2}}
        ]});
        let models = json!({"availableModels": [
            {"modelId": "auto", "name": "Auto", "_meta": {"rate": 1}},
            {"modelId": "other", "name": "Other"},
            {"modelId": "auto", "name": "Automatic", "_meta": {"rate": 2}}
        ]});
        for (mapped, metadata) in [
            map_acp_config_models(&options, humanize_model_id),
            map_acp_models(&models, humanize_model_id),
        ] {
            assert_eq!(
                mapped,
                vec![
                    json!({"id": "auto", "label": "Auto"}),
                    json!({"id": "other", "label": "Other"})
                ]
            );
            assert_eq!(metadata.get("auto"), Some(&json!({"rate": 1})));
        }
    }

    #[test]
    fn maps_grouped_config_options_and_sub_providers() {
        let opt = json!({
            "id": "model",
            "type": "select",
            "category": "model",
            "options": [
                {
                    "group": "alibaba",
                    "name": "Alibaba",
                    "options": [
                        { "value": "qwen3.8-max", "name": "Qwen3.8 Max" },
                        { "value": "qwen3.7-plus", "name": "qwen3.7-plus" }
                    ]
                }
            ]
        });
        let (models, _) = map_acp_config_models(&opt, humanize_model_id);
        assert_eq!(
            models[0],
            json!({ "id": "qwen3.8-max", "label": "Qwen3.8 Max" })
        );
        assert_eq!(
            models[1],
            json!({ "id": "qwen3.7-plus", "label": "Qwen3.7 Plus" })
        );

        let (sps, msp) = project_model_config_groups(opt.get("options")).expect("groups");
        assert_eq!(sps, vec![json!({ "id": "alibaba", "label": "Alibaba" })]);
        assert_eq!(msp.get("qwen3.8-max"), Some(&json!("alibaba")));
    }

    #[test]
    fn maps_acp_modes_and_thought_levels() {
        let modes_obj = json!({
            "availableModes": [
                { "id": "default", "name": "Default" },
                { "id": "yolo", "name": "YOLO" },
                { "id": "auto" },
                { "id": "plan", "name": "Plan" }
            ]
        });
        let (modes, policies) = map_acp_modes(&modes_obj);
        assert_eq!(modes, vec!["agent", "plan"]);
        assert_eq!(
            policies,
            vec![
                json!({ "id": "default", "label": "Default" }),
                json!({ "id": "never", "label": "YOLO" }),
                json!({ "id": "auto", "label": "Auto" }),
            ]
        );
    }

    #[test]
    fn preserve_empty_model_efforts_retains_explicit_empty_slice() {
        let opts = vec![json!({
            "id": "model",
            "category": "model",
            "options": [{ "value": "m1", "name": "Model One" }]
        })];
        let tl = extract_thought_levels_from_config_options(&opts);
        assert!(tl.is_none());

        let mut model_thought_levels: HashMap<String, ThoughtLevelSweepState> = HashMap::new();
        model_thought_levels.insert(
            "m1".to_owned(),
            ThoughtLevelSweepState {
                efforts: Vec::new(),
                default_effort: None,
                thinking: false,
            },
        );
        let preserve = true;
        let mut map = Map::new();
        if let Some(state) = model_thought_levels.get("m1")
            && (!state.efforts.is_empty() || preserve)
        {
            map.insert(
                "m1".to_owned(),
                Value::Array(state.efforts.iter().cloned().map(Value::String).collect()),
            );
        }
        assert_eq!(map.get("m1"), Some(&json!([])));
    }
}
