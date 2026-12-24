//! Non-ACP CLI / JSON / MSP provider detection and capability probing:
//! `devin`, `muse`, `pi`, `commandcode`, and `fx`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc::Receiver;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use poracode_forge_http::tls_config;
use serde_json::{Map, Value, json};

use crate::native_supervisor::detection::acp_probe::{AcpProbeOptions, probe_acp_capabilities};
use crate::native_supervisor::detection::binary::{
    any_env_nonempty, build_probe_command, empty_probe_dir, parse_semver_triplet,
    run_command_with_timeout, spawn_interactive_probe, user_home_dir,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, base_cap_json, build_context_size_capabilities,
    capitalize_segment, capitalize_word, is_dotted_number, make_model_option,
    sort_efforts_canonical, strip_ansi, strip_bracket_params,
};
use crate::native_supervisor::detection::probe_scope;

use super::devin_models::{
    DevinVariants, build_devin_sub_providers, devin_fast_capable_family_members, devin_gui_catalog,
    devin_gui_family_selections, ensure_terminal_variant_families, parse_devin_models_json,
    remember_launch_catalog,
};

// ── 1. Devin ────────────────────────────────────────────────────────────────

fn devin_credentials_path(extra: &BTreeMap<String, String>) -> Option<PathBuf> {
    let env_value = |key: &str| {
        extra
            .get(key)
            .cloned()
            .or_else(|| probe_scope::host_env(key))
            .filter(|s| !s.trim().is_empty())
    };
    // A distribution is Linux even when the host is not.
    if cfg!(windows) && probe_scope::current().is_none() {
        let root = env_value("APPDATA")
            .map(PathBuf::from)
            .or_else(|| user_home_dir().map(|home| home.join("AppData/Roaming")))?;
        return Some(root.join("devin/credentials.toml"));
    }
    if let Some(xdg) = env_value("XDG_DATA_HOME") {
        return Some(probe_scope::host_path(&xdg).join("devin/credentials.toml"));
    }
    Some(user_home_dir()?.join(".local/share/devin/credentials.toml"))
}

fn has_devin_credentials(content: &str) -> bool {
    content
        .parse::<toml_edit::DocumentMut>()
        .ok()
        .is_some_and(|doc| {
            doc.get("windsurf_api_key")
                .and_then(|key| key.as_str())
                .is_some_and(|key| !key.trim().is_empty())
        })
}

fn list_devin_models(
    exe: &Path,
    env: &BTreeMap<String, String>,
) -> Option<(ProbedCapabilities, DevinVariants)> {
    let listed = run_command_with_timeout(
        exe,
        &["models", "list", "--format", "json"],
        env,
        None,
        Duration::from_secs(20),
    );
    let parsed = listed
        .ok
        .then(|| parse_devin_models_json(&listed.stdout))
        .flatten();
    if let Some((_, catalog)) = &parsed {
        remember_launch_catalog(&catalog.families);
    }
    parsed
}

/// Lists the catalog for a launch that runs before detection listed it.
pub(in crate::native_supervisor) fn load_devin_catalog(exe: &Path, env: &BTreeMap<String, String>) {
    list_devin_models(exe, env);
}

pub fn probe_devin(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let cred_authed = devin_credentials_path(&env)
        .and_then(|p| fs::read_to_string(p).ok())
        .is_some_and(|content| has_devin_credentials(&content));
    let mut auth_state = if any_env_nonempty(&["WINDSURF_API_KEY"], &env) || cred_authed {
        Some("authenticated".to_owned())
    } else {
        Some("missing".to_owned())
    };

    let gui_policies = vec![
        json!({ "id": "ask", "label": "Ask" }),
        json!({ "id": "normal", "label": "Normal" }),
        json!({ "id": "accept-edits", "label": "Code" }),
        json!({ "id": "smart", "label": "Smart" }),
        json!({ "id": "bypass", "label": "Bypass Permissions" }),
    ];
    let term_policies = vec![
        json!({ "id": "normal", "label": "Normal" }),
        json!({ "id": "accept-edits", "label": "Code" }),
        json!({ "id": "smart", "label": "Smart" }),
        json!({ "id": "bypass", "label": "Bypass Permissions" }),
    ];

    let mut caps = ProbedCapabilities {
        models: Vec::new(),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(term_policies),
        default_approval_policy: Some("bypass".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "bypass" })),
        auto_approval: Some(json!({ "approvalPolicy": "smart" })),
        utility_rank: Some(48),
        mcp_scope: Some(json!({ "terminal": "none", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    let mut variants = DevinVariants::default();
    if let Some(exe) = bin {
        if let Some((parsed, catalog)) = list_devin_models(exe, &env) {
            caps.models = parsed.models;
            caps.default_hidden_models = parsed.default_hidden_models;
            caps.efforts = parsed.efforts;
            caps.model_efforts = parsed.model_efforts;
            caps.model_default_efforts = parsed.model_default_efforts;
            caps.sub_providers = parsed.sub_providers;
            caps.model_sub_provider = parsed.model_sub_provider;
            caps.model_families = parsed.model_families;
            caps.fast_models = parsed.fast_models;
            caps.thinking_models = parsed.thinking_models;
            caps.context_sizes = parsed.context_sizes;
            caps.model_context_sizes = parsed.model_context_sizes;
            variants = catalog;
        }

        let acp_opts = AcpProbeOptions {
            args: &["acp"],
            env,
            timeout: Duration::from_secs(20),
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &acp_opts) {
            let mut gui_caps = devin_gui_catalog(&caps);
            let mut fast_ids = variants.fast;
            if !acp.models.is_empty() {
                gui_caps.models = acp
                    .models
                    .into_iter()
                    .map(|mut m| {
                        if let Some(id) = m["id"].as_str()
                            && m["description"].is_null()
                            && let Some(c) = variants.costs.get(id)
                            && let Some(obj) = m.as_object_mut()
                        {
                            obj.insert("description".into(), Value::String(c.clone()));
                        }
                        m
                    })
                    .collect();
                let gui_families =
                    devin_gui_family_selections(&gui_caps.models, &variants.families);
                let mut terminal_families = caps.model_families.take().unwrap_or_default();
                ensure_terminal_variant_families(
                    &caps.models,
                    &mut terminal_families,
                    &gui_families,
                );
                caps.model_families = (!terminal_families.is_empty()).then_some(terminal_families);
                let terminal_families_ref = caps.model_families.as_deref().unwrap_or(&[]);
                fast_ids.extend(devin_fast_capable_family_members(
                    &gui_families,
                    terminal_families_ref,
                ));
                gui_caps.model_families = Some(gui_families);
                let hidden_set: HashSet<&str> = caps
                    .default_hidden_models
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(String::as_str)
                    .collect();
                gui_caps.default_hidden_models = Some(
                    gui_caps
                        .models
                        .iter()
                        .filter_map(|model| model["id"].as_str())
                        .filter(|id| hidden_set.contains(id))
                        .map(str::to_owned)
                        .collect(),
                );
            }
            if let Some((sps, msp)) =
                build_devin_sub_providers(&caps.models, caps.model_families.as_deref())
            {
                caps.sub_providers = Some(sps);
                caps.model_sub_provider = Some(msp);
            }
            if let Some((gui_sps, gui_msp)) = build_devin_sub_providers(
                &gui_caps.models,
                gui_caps
                    .model_families
                    .as_deref()
                    .or(caps.model_families.as_deref()),
            ) {
                gui_caps.sub_providers = Some(gui_sps);
                gui_caps.model_sub_provider = Some(gui_msp);
                if caps.sub_providers.is_none() {
                    caps.sub_providers = gui_caps.sub_providers.clone();
                }
                if caps.model_sub_provider.is_none() {
                    caps.model_sub_provider = gui_caps.model_sub_provider.clone();
                }
            } else {
                gui_caps.sub_providers = None;
                gui_caps.model_sub_provider = None;
            }
            if acp.efforts.is_some() {
                gui_caps.efforts = acp.efforts;
            }
            let mut efforts = acp.model_efforts.unwrap_or_default();
            for model in &gui_caps.models {
                if let Some(id) = model["id"].as_str()
                    && variants.effortless.contains(id)
                {
                    efforts.entry(id).or_insert_with(|| json!([]));
                }
            }
            gui_caps.model_efforts = (!efforts.is_empty()).then_some(efforts);
            fast_ids.extend(acp.fast_models.unwrap_or_default());
            gui_caps.fast_models = Some(
                gui_caps
                    .models
                    .iter()
                    .filter_map(|model| model["id"].as_str())
                    .filter(|id| fast_ids.contains(*id))
                    .map(str::to_owned)
                    .collect(),
            );
            gui_caps.approval_policies = Some(gui_policies);
            // The same CLI serves the Terminal, so both offer its commands.
            caps.slash_commands = (!acp.slash_commands.is_empty()).then_some(acp.slash_commands);
            gui_caps.slash_commands = caps.slash_commands.clone();
            gui_caps.live_input_mode = Some("server".to_owned());
            caps.presentation_capabilities = Some(json!({ "gui": base_cap_json(&gui_caps) }));
            // Logged-out sessions can initialize successfully. Only an
            // explicit authentication rejection overrides local evidence.
            if acp.auth_state.as_deref() == Some("missing") {
                auth_state = acp.auth_state;
            }
        }
    }

    ProviderStatusOverlay {
        auth_state,
        auth_logout_supported: bin.map(|_| true),
        login_command: Some("devin auth login".to_owned()),
        update: Some(json!({
            "homebrewCask": "devin-cli",
            "winget": "CognitionAI.DevinCLI",
            "latestVersionUrls": ["https://static.devin.ai/cli/current/manifest.json"],
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 2. Muse ─────────────────────────────────────────────────────────────────

const MUSE_STATIC_MODELS: &[(&str, &str)] = &[
    ("muse-spark-1.3", "Muse Spark 1.3"),
    ("muse-spark-1.3-contributor", "Muse Spark 1.3 Contributor"),
    ("muse-spark-1.2", "Muse Spark 1.2"),
    ("muse-spark-1.2-contributor", "Muse Spark 1.2 Contributor"),
    ("muse-spark-1.1", "Muse Spark 1.1"),
    ("muse-wonder-1.0", "Muse Wonder 1.0"),
    ("muse-wonder-full-1.0", "Muse Wonder Full 1.0"),
];
const MUSE_EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "ultra"];

fn humanize_muse_model_label(id: &str) -> String {
    for &(sid, slabel) in MUSE_STATIC_MODELS {
        if sid == id {
            return slabel.to_owned();
        }
    }
    id.split('-')
        .filter(|s| !s.is_empty())
        .map(|part| {
            if part.chars().all(|c| c.is_ascii_digit() || c == '.') {
                part.to_owned()
            } else {
                capitalize_word(part)
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_muse_help_efforts(help: &str) -> Option<Vec<String>> {
    let clean = strip_ansi(help);
    let lines: Vec<&str> = clean.lines().collect();
    let idx = lines
        .iter()
        .position(|l| l.contains("--reasoning-effort"))?;
    let mut joined = lines[idx].to_owned();
    for line in lines.iter().skip(idx + 1).take(3) {
        if line.trim().is_empty() {
            break;
        }
        joined.push(' ');
        joined.push_str(line.trim());
    }
    for token in joined.split_whitespace() {
        let trimmed = token.trim_matches(|c: char| matches!(c, '<' | '>' | '[' | ']' | ',' | '.'));
        if trimmed.contains('|') {
            let parts: Vec<String> = trimmed
                .split('|')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            if parts.len() >= 2 && (parts.iter().any(|p| p == "high" || p == "medium")) {
                return Some(parts);
            }
        }
    }
    None
}

struct MuseMspProbeResult {
    models: Vec<Value>,
    model_efforts: Map<String, Value>,
    model_default_efforts: Map<String, Value>,
    model_tokens: BTreeMap<String, u64>,
    granted_mcp: bool,
    has_read_only: bool,
}

/// The reply to request `target`. Muse answers requests in any order, so replies
/// to other requests are kept in `early` for their own turn.
fn wait_for_reply(
    rx: &Receiver<Value>,
    early: &mut BTreeMap<u64, Value>,
    target: u64,
    deadline: Instant,
) -> Option<Value> {
    if let Some(reply) = early.remove(&target) {
        return Some(reply);
    }
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        let message = rx.recv_timeout(left).ok()?;
        if message.get("method").is_some() {
            continue;
        }
        match message["id"].as_u64() {
            Some(id) if id == target => return Some(message),
            Some(id) => {
                early.insert(id, message);
            }
            None => {}
        }
    }
}

fn probe_muse_msp(bin: &Path, env: &BTreeMap<String, String>) -> Option<MuseMspProbeResult> {
    let mut cmd = build_probe_command(
        bin,
        &["serve", "--no-session-log", "--trust-workspace"],
        env,
        empty_probe_dir().as_deref(),
    );
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let probe = spawn_interactive_probe(cmd, "muse-msp-probe", |line| {
        serde_json::from_str::<Value>(line).ok()
    })?;
    let rx = &probe.rx;

    let deadline = Instant::now() + Duration::from_secs(8);
    let mut early = BTreeMap::new();
    let mut wait_id = |target: u64| wait_for_reply(rx, &mut early, target, deadline);

    let init = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": { "name": "poracode_probe", "version": "0.1.0" },
            "capabilities": {
                "experimentalApi": true,
                "requestedCapabilities": ["sessionMcp"],
            },
        }
    }))
    .ok()?;
    probe.send(&init)?;
    let init_resp = wait_id(1)?;
    let granted_mcp = init_resp["result"]["grantedCapabilities"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("sessionMcp")));

    probe.send(r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#)?;
    probe.send(r#"{"jsonrpc":"2.0","id":2,"method":"model/list","params":{}}"#)?;
    probe.send(r#"{"jsonrpc":"2.0","id":3,"method":"permissionProfile/list","params":{}}"#)?;

    let mut model_msg = wait_id(2);
    let perm_msg = wait_id(3);

    // Muse answers from its cached catalog first and swaps in the network one
    // about a second later. Quitting before that also cuts off its cache
    // rewrite, so the list is read again until a new one holds.
    let listed = |message: &Value| {
        message["result"]["models"]
            .as_array()
            .filter(|models| !models.is_empty())
            .cloned()
    };
    if let Some(first) = model_msg.as_ref().and_then(listed) {
        let until = deadline.min(Instant::now() + Duration::from_secs(3));
        let mut current = first.clone();
        for id in 4_u64.. {
            if Instant::now() >= until {
                break;
            }
            thread::sleep(Duration::from_millis(200));
            let request = json!({"jsonrpc":"2.0", "id":id, "method":"model/list", "params":{}});
            let Some(next) = probe.send(&request.to_string()).and_then(|()| wait_id(id)) else {
                break;
            };
            match listed(&next) {
                Some(models) if models != current => {
                    current = models;
                    model_msg = Some(next);
                }
                Some(_) if current != first => break,
                _ => {}
            }
        }
    }

    drop(probe);

    let model_val = model_msg?;
    parse_muse_msp_responses(&model_val, perm_msg.as_ref(), granted_mcp)
}

fn parse_muse_msp_responses(
    model_msg: &Value,
    perm_msg: Option<&Value>,
    granted_mcp: bool,
) -> Option<MuseMspProbeResult> {
    let has_read_only = perm_msg
        .and_then(|m| m["result"]["profiles"].as_array())
        .is_some_and(|arr| {
            arr.iter().any(|p| {
                p["profileId"]
                    .as_str()
                    .or_else(|| p["id"].as_str())
                    .is_some_and(|pid| pid == ":read-only" || pid == "read-only")
            })
        });

    let entries = model_msg["result"]["models"].as_array()?;
    if entries.is_empty() {
        return None;
    }

    let mut models = Vec::new();
    let mut model_efforts = Map::new();
    let mut model_defaults = Map::new();
    let mut model_tokens = BTreeMap::new();
    for entry in entries {
        let Some(id) = entry["modelId"]
            .as_str()
            .or_else(|| entry["id"].as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let display = entry["displayLabel"]
            .as_str()
            .or_else(|| entry["label"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != id)
            .map(str::to_owned)
            .unwrap_or_else(|| humanize_muse_model_label(id));
        models.push(make_model_option(id, &display, None, None));
        let effs: Vec<String> = entry["variants"]
            .as_array()
            .or_else(|| entry["supportedReasoningEfforts"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|e| {
                e["reasoningEffort"]
                    .as_str()
                    .or_else(|| e.as_str())
                    .map(str::to_owned)
            })
            .collect();
        if !effs.is_empty() {
            model_efforts.insert(id.to_owned(), json!(effs));
        }
        if let Some(def) = entry["defaultReasoningEffort"].as_str() {
            model_defaults.insert(id.to_owned(), json!(def));
        }
        let ctx = entry["contextLimit"].as_u64().unwrap_or(1_000_000);
        model_tokens.insert(id.to_owned(), ctx);
    }
    (!models.is_empty()).then_some(MuseMspProbeResult {
        models,
        model_efforts,
        model_default_efforts: model_defaults,
        model_tokens,
        granted_mcp,
        has_read_only,
    })
}

/// The skills of `muse skills list --json` as composer commands.
fn muse_skill_commands(output: &str) -> Vec<Value> {
    let Ok(parsed) = serde_json::from_str::<Value>(output) else {
        return Vec::new();
    };
    parsed
        .as_array()
        .or_else(|| parsed["skills"].as_array())
        .into_iter()
        .flatten()
        .filter(|skill| skill["activation"].as_str().is_none_or(|a| a == "on"))
        .filter_map(|skill| {
            let name = skill["name"]
                .as_str()
                .map(str::trim)
                .filter(|name| !name.is_empty())?;
            let scope = if skill["scope"] == "project" {
                "project"
            } else {
                "global"
            };
            let mut command = json!({
                "id": format!("muse-skill-{name}"),
                "label": name,
                "section": "skills",
                "skillName": name,
                "skillInvocation": format!("/skill {name}"),
                "skillProvider": "muse",
                "skillScope": scope,
            });
            let description = ["short_description", "description"]
                .iter()
                .find_map(|key| skill[*key].as_str().filter(|text| !text.is_empty()));
            if let Some(description) = description {
                command["description"] = json!(description);
            }
            Some(command)
        })
        .collect()
}

/// Muse's stored sign-in, which the launcher lets `MUSE_AUTH_PATH` move.
fn muse_auth_path(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    env.get("MUSE_AUTH_PATH")
        .cloned()
        .or_else(|| probe_scope::host_env("MUSE_AUTH_PATH"))
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|home| home.join(".config/muse/auth.json")))
}

pub fn probe_muse(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let mut env = instance_env.cloned().unwrap_or_default();
    env.retain(|key, _| !key.eq_ignore_ascii_case("MUSE_NO_AUTO_UPDATE"));
    env.insert("MUSE_NO_AUTO_UPDATE".to_owned(), "1".to_owned());

    let auth_file_ok = muse_auth_path(&env)
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .is_some_and(|v| v["providers"].as_object().is_some_and(|p| !p.is_empty()));
    let auth_state = if any_env_nonempty(&["META_API_KEY"], &env) || auth_file_ok {
        "authenticated".to_owned()
    } else {
        "unknown".to_owned()
    };

    let mut models: Vec<Value> = MUSE_STATIC_MODELS
        .iter()
        .map(|(id, label)| make_model_option(id, label, None, None))
        .collect();
    let mut efforts: Vec<String> = MUSE_EFFORTS.iter().map(|s| (*s).to_owned()).collect();
    let mut model_efforts = Map::new();
    let mut model_tokens = BTreeMap::new();
    for (id, _) in MUSE_STATIC_MODELS {
        model_efforts.insert((*id).to_owned(), json!(MUSE_EFFORTS));
        model_tokens.insert((*id).to_owned(), 1_000_000);
    }

    let mut policies = vec![
        json!({ "id": "untrusted", "label": "Untrusted" }),
        json!({ "id": "on-request", "label": "On Request" }),
        json!({ "id": "never", "label": "Never Ask" }),
        json!({ "id": "yolo", "label": "Trusted" }),
    ];
    let mut term_mcp = "none";
    let mut gui_mcp = "none";
    let mut model_default_efforts = None;
    let mut slash_commands = None;

    if let Some(exe) = bin {
        let help_out =
            run_command_with_timeout(exe, &["--help"], &env, None, Duration::from_secs(6));
        let help_text = format!("{}\n{}", help_out.stdout, help_out.stderr);
        if help_text.contains("--config") {
            term_mcp = "launch";
        }
        if let Some(parsed_effs) = parse_muse_help_efforts(&help_text)
            && MUSE_EFFORTS
                .iter()
                .all(|req| parsed_effs.iter().any(|p| p == req))
        {
            efforts = parsed_effs;
            for (id, _) in MUSE_STATIC_MODELS {
                model_efforts.insert((*id).to_owned(), json!(efforts));
            }
        }

        if let Some(msp) = probe_muse_msp(exe, &env) {
            models = msp.models;
            if !msp.model_efforts.is_empty() {
                model_efforts = msp.model_efforts;
                let mut union = Vec::new();
                for arr in model_efforts.values() {
                    if let Some(items) = arr.as_array() {
                        for item in items {
                            if let Some(s) = item.as_str()
                                && !union.iter().any(|u| u == s)
                            {
                                union.push(s.to_owned());
                            }
                        }
                    }
                }
                if !union.is_empty() {
                    efforts = sort_efforts_canonical(&union);
                }
            }
            if !msp.model_default_efforts.is_empty() {
                model_default_efforts = Some(msp.model_default_efforts);
            }
            model_tokens = msp.model_tokens;
            if msp.granted_mcp {
                gui_mcp = "launch";
            }
            if msp.has_read_only {
                policies.insert(0, json!({ "id": "read-only", "label": "Read-only" }));
            }
        }

        let skills_out = run_command_with_timeout(
            exe,
            &["skills", "list", "--json", "--trust-workspace"],
            &env,
            None,
            Duration::from_secs(8),
        );
        if skills_out.ok {
            let commands = muse_skill_commands(&skills_out.stdout);
            if !commands.is_empty() {
                slash_commands = Some(commands);
            }
        }
    }

    let (context_sizes, model_context_sizes) = match build_context_size_capabilities(&model_tokens)
    {
        Some((cs, mcs)) => (Some(cs), Some(mcs)),
        None => (None, None),
    };

    let caps = ProbedCapabilities {
        models,
        efforts: Some(efforts),
        default_effort: Some("high".to_owned()),
        model_efforts: Some(model_efforts),
        model_default_efforts,
        context_sizes,
        model_context_sizes,
        modes: Some(vec!["agent".to_owned()]),
        approval_policies: Some(policies),
        default_approval_policy: Some("yolo".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "yolo" })),
        reads_image_attachments_from_host: Some(false),
        mcp_scope: Some(json!({ "terminal": term_mcp, "gui": gui_mcp })),
        utility_rank: Some(47),
        slash_commands,
        thread_title_commands: Some(vec![json!({
            "command": "goal",
            "argumentSubcommands": ["set", "update", "edit"],
            "controlArguments": ["status", "clear", "off", "stop", "reset"],
        })]),
        ..ProbedCapabilities::default()
    };

    ProviderStatusOverlay {
        label: Some("Muse Code".to_owned()),
        auth_state: Some(auth_state),
        login_command: Some("muse login".to_owned()),
        auth_methods: Some(vec![json!({
            "id": "muse-terminal-login",
            "name": "Login",
            "type": "terminal",
        })]),
        auth_logout_supported: Some(true),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 3. Pi ───────────────────────────────────────────────────────────────────

const PI_THINKING_LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];

fn pi_agent_dir(extra: &BTreeMap<String, String>) -> Option<PathBuf> {
    if let Some(dir) = extra
        .get("PI_CODING_AGENT_DIR")
        .cloned()
        .or_else(|| probe_scope::host_env("PI_CODING_AGENT_DIR"))
        .filter(|s| !s.trim().is_empty())
    {
        return Some(probe_scope::host_path(&dir));
    }
    user_home_dir().map(|h| h.join(".pi").join("agent"))
}

fn format_pi_codex_family_label(base_id: &str) -> Option<String> {
    let lower = base_id.to_ascii_lowercase();
    let rest = lower.strip_prefix("gpt-")?;
    let (ver, tail) = rest.split_once("-codex")?;
    if !is_dotted_number(ver) {
        return None;
    }
    if tail.is_empty() {
        return Some(format!("Codex {ver}"));
    }
    let suffix = tail.strip_prefix('-')?;
    if matches!(suffix, "spark" | "max" | "mini") {
        return Some(format!("Codex {ver} {}", capitalize_segment(suffix)));
    }
    None
}

fn format_pi_gpt_family_label(base_id: &str) -> Option<String> {
    let lower = base_id.to_ascii_lowercase();
    let rest = lower.strip_prefix("gpt-")?;
    let (ver, suffix) = match rest.split_once('-') {
        Some((v, s)) => (v, Some(s)),
        None => (rest, None),
    };
    if !is_dotted_number(ver) {
        return None;
    }
    match suffix {
        None => Some(format!("GPT-{ver}")),
        Some(s) if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphabetic()) => {
            Some(format!("GPT-{ver} {}", capitalize_segment(s)))
        }
        _ => None,
    }
}

fn format_pi_claude_label(base_id: &str) -> Option<String> {
    let lower = base_id.to_ascii_lowercase();
    let rest = lower.strip_prefix("claude-")?;
    let parts: Vec<&str> = rest.split('-').collect();
    let family = *parts.first()?;
    if !matches!(family, "opus" | "sonnet" | "haiku") {
        return None;
    }
    let major = parts.get(1)?;
    if major.is_empty() || !major.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let mut idx = 2;
    let minor = match parts.get(idx) {
        Some(p) if (1..=2).contains(&p.len()) && p.chars().all(|c| c.is_ascii_digit()) => {
            idx += 1;
            Some(*p)
        }
        _ => None,
    };
    let snapshot = match parts.get(idx) {
        Some(p) if p.len() == 8 && p.chars().all(|c| c.is_ascii_digit()) => {
            idx += 1;
            Some(*p)
        }
        _ => None,
    };
    if idx != parts.len() {
        return None;
    }
    let ver = match minor {
        Some(m) => format!("{major}.{m}"),
        None => (*major).to_owned(),
    };
    let snap = match snapshot {
        Some(s) => format!(" ({s})"),
        None => String::new(),
    };
    Some(format!("{} {ver}{snap}", capitalize_segment(family)))
}

fn format_pi_base_model_label(base_id: &str) -> String {
    if base_id == "default" {
        return "Auto".to_owned();
    }
    if let Some(rest) = base_id
        .strip_prefix("composer-")
        .or_else(|| base_id.strip_prefix("Composer-"))
        && is_dotted_number(rest)
    {
        return format!("Composer {rest}");
    }
    if let Some(codex) = format_pi_codex_family_label(base_id) {
        return codex;
    }
    if let Some(gpt) = format_pi_gpt_family_label(base_id) {
        return gpt;
    }
    if let Some(claude) = format_pi_claude_label(base_id) {
        return claude;
    }
    strip_bracket_params(base_id)
        .split(['-', '_', '/'])
        .filter(|s| !s.is_empty())
        .map(capitalize_segment)
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn humanize_pi_model_id(id: &str) -> String {
    let tail = id.rsplit('/').next().unwrap_or(id);
    format_pi_base_model_label(tail)
}

pub fn parse_pi_list_models(raw: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let clean = strip_ansi(raw);
    let mut skipped_header = false;
    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !skipped_header {
            skipped_header = true;
            if trimmed.to_ascii_lowercase().starts_with("provider") {
                continue;
            }
        }
        let mut cols = Vec::new();
        let mut cur = String::new();
        let mut spaces = 0usize;
        for ch in trimmed.chars() {
            if ch == ' ' || ch == '\t' {
                spaces += 1;
                if spaces < 2 {
                    cur.push(' ');
                } else if spaces == 2 && cur.ends_with(' ') {
                    cur.pop();
                    let t = cur.trim();
                    if !t.is_empty() {
                        cols.push(t.to_owned());
                    }
                    cur.clear();
                }
            } else {
                spaces = 0;
                cur.push(ch);
            }
        }
        let tail = cur.trim();
        if !tail.is_empty() {
            cols.push(tail.to_owned());
        }
        if cols.len() >= 6 {
            let id = format!("{}/{}", cols[0], cols[1]);
            let reasoning = cols[4].eq_ignore_ascii_case("yes");
            out.push((id, reasoning));
        }
    }
    out
}

fn is_valid_pi_enabled_model_id(id: &str) -> bool {
    let Some((provider, model)) = id.split_once('/') else {
        return false;
    };
    if provider.trim().is_empty() || model.trim().is_empty() {
        return false;
    }
    if id.contains(['*', '?', '[', ']', '{', '}', '(', ')', '!']) {
        return false;
    }
    !PI_THINKING_LEVELS
        .iter()
        .any(|level| id.ends_with(&format!(":{level}")))
}

fn parse_pi_settings_json(raw: &str) -> (Vec<(String, bool)>, Option<String>) {
    let clean = raw.trim_start_matches('\u{feff}');
    let Ok(val) = serde_json::from_str::<Value>(clean) else {
        return (Vec::new(), None);
    };
    let Some(obj) = val.as_object() else {
        return (Vec::new(), None);
    };
    let default_full_id = match (
        obj.get("defaultProvider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        obj.get("defaultModel")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(dp), Some(dm)) => Some(format!("{dp}/{dm}")),
        _ => None,
    };
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    if let Some(enabled) = obj.get("enabledModels").and_then(Value::as_array) {
        for item in enabled {
            let Some(s) = item.as_str().map(str::trim) else {
                continue;
            };
            if !seen.insert(s.to_owned()) || !is_valid_pi_enabled_model_id(s) {
                continue;
            }
            models.push((s.to_owned(), true));
        }
    }
    (models, default_full_id)
}

pub fn probe_pi(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let agent_dir = pi_agent_dir(&env);

    let mut auth_providers: Vec<String> = Vec::new();
    if let Some(ref dir) = agent_dir
        && let Ok(raw) = fs::read_to_string(dir.join("auth.json"))
        && let Ok(obj) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}'))
        && let Some(map) = obj.as_object()
    {
        for k in map.keys() {
            auth_providers.push(k.clone());
        }
    }
    let env_authed = any_env_nonempty(
        &[
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "OPENROUTER_API_KEY",
            "GROQ_API_KEY",
            "MISTRAL_API_KEY",
            "XAI_API_KEY",
        ],
        &env,
    );

    let mut model_entries: Vec<(String, bool)> = Vec::new();
    let mut default_full_id: Option<String> = None;
    let mut from_list_models = false;

    if let Some(exe) = bin {
        if let Some(ref dir) = agent_dir
            && let Ok(raw) = fs::read_to_string(dir.join("settings.json"))
        {
            (model_entries, default_full_id) = parse_pi_settings_json(&raw);
        }
        if model_entries.is_empty() {
            let out = run_command_with_timeout(
                exe,
                &["--list-models"],
                &env,
                None,
                Duration::from_secs(15),
            );
            if out.ok {
                model_entries = parse_pi_list_models(&out.stdout);
                from_list_models = !model_entries.is_empty();
            }
        }
    }

    if let Some(ref def_id) = default_full_id {
        if let Some(pos) = model_entries.iter().position(|(id, _)| id == def_id) {
            let item = model_entries.remove(pos);
            model_entries.insert(0, item);
        } else {
            model_entries.insert(0, (def_id.clone(), true));
        }
    }

    let mut models = Vec::new();
    let mut model_efforts = Map::new();
    let mut all_efforts = BTreeSet::new();
    let has_auth_file_providers = !auth_providers.is_empty();
    let mut connected_ids: BTreeSet<String> = auth_providers.into_iter().collect();

    for (id, reasoning) in &model_entries {
        if let Some((prov, _)) = id.split_once('/') {
            connected_ids.insert(prov.to_owned());
        }
        models.push(make_model_option(id, &humanize_pi_model_id(id), None, None));
        let effs: Vec<String> = if *reasoning {
            PI_THINKING_LEVELS.iter().map(|s| (*s).to_owned()).collect()
        } else {
            vec!["off".to_owned()]
        };
        for e in &effs {
            all_efforts.insert(e.clone());
        }
        model_efforts.insert(id.clone(), json!(effs));
    }

    let sorted_efforts = sort_efforts_canonical(&all_efforts.into_iter().collect::<Vec<_>>());
    let auth_state = if bin.is_some() && (env_authed || has_auth_file_providers || from_list_models)
    {
        "authenticated".to_owned()
    } else {
        "missing".to_owned()
    };

    let connected: Vec<Value> = connected_ids
        .into_iter()
        .map(|id| json!({ "id": id, "label": id }))
        .collect();

    let caps = ProbedCapabilities {
        models,
        replace_models: true,
        efforts: Some(sorted_efforts),
        default_effort: Some("medium".to_owned()),
        model_efforts: Some(model_efforts),
        modes: Some(Vec::new()),
        approval_policies: Some(Vec::new()),
        default_approval_policy: Some("never".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "never" })),
        supports_text_only_one_shot: Some(true),
        utility_rank: Some(75),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    ProviderStatusOverlay {
        auth_state: Some(auth_state),
        login_command: Some("pi".to_owned()),
        prefer_terminal_login: Some(true),
        auth_methods: Some(vec![json!({
            "id": "pi-login",
            "name": "Pi login",
            "type": "terminal",
        })]),
        provider_metadata: (!connected.is_empty())
            .then(|| json!({ "connectedProviders": connected })),
        update: Some(json!({
            "builtIn": { "binary": "pi", "args": ["update", "self"] },
            "npm": "@earendil-works/pi-coding-agent",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 4. Command Code ─────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
struct ParsedCommandCodeRow {
    id: String,
    description: Option<String>,
    is_default: bool,
    provider_id: Option<String>,
    provider_label: Option<String>,
    is_byok: bool,
}

fn parse_commandcode_models_output(output: &str) -> Vec<ParsedCommandCodeRow> {
    let clean = strip_ansi(output);
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    let mut provider_id: Option<String> = None;
    let mut provider_label: Option<String> = None;
    let mut is_byok = false;

    for raw_line in clean.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if lower.ends_with("(byok)") {
            let lbl = line[..line.len() - 6].trim().to_owned();
            provider_label = Some(lbl);
            provider_id = None;
            is_byok = true;
            continue;
        }
        if lower.starts_with("available")
            || lower.starts_with("pass ")
            || lower.starts_with("cmd ")
            || lower.starts_with("docs:")
            || lower.starts_with("tip:")
            || lower.starts_with("loading")
            || lower.starts_with("usage:")
        {
            continue;
        }
        // Check 2+ spaces gap
        let mut split_pos = None;
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i].is_ascii_whitespace() {
                let start = i;
                while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                if i - start >= 2 {
                    split_pos = Some((start, i));
                    break;
                }
            } else {
                i += 1;
            }
        }
        let Some((id_end, desc_start)) = split_pos else {
            if !line.contains(' ') && line.contains('/') {
                continue;
            }
            is_byok = false;
            provider_label = Some(line.to_owned());
            let slug: String = line
                .to_ascii_lowercase()
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                .collect();
            provider_id = Some(slug.trim_matches('-').to_owned());
            continue;
        };
        let id = &line[..id_end];
        if id.is_empty() || !seen.insert(id.to_owned()) {
            continue;
        }
        let model_prov_id = if is_byok && let Some((p, _)) = id.split_once('/') {
            Some(p.to_ascii_lowercase())
        } else {
            provider_id.clone()
        };
        let raw_desc = line[desc_start..].trim();
        let is_default = raw_desc.to_ascii_lowercase().contains("(default)");
        let cleaned_desc = raw_desc
            .replace("(default)", "")
            .replace("(Default)", "")
            .replace("(recommended)", "")
            .replace("(Recommended)", "")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        rows.push(ParsedCommandCodeRow {
            id: id.to_owned(),
            description: (!cleaned_desc.is_empty()).then_some(cleaned_desc),
            is_default,
            provider_id: model_prov_id,
            provider_label: provider_label.clone(),
            is_byok,
        });
    }
    rows
}

const COMMANDCODE_MODEL_NAMES_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
struct CommandCodeModelNamesCache {
    state: Mutex<CommandCodeModelNamesState>,
}

#[derive(Default)]
struct CommandCodeModelNamesState {
    names: Arc<HashMap<String, String>>,
    refreshed: Option<Instant>,
    attempted: Option<Instant>,
}

impl CommandCodeModelNamesCache {
    fn get(&self, fetch: impl FnOnce() -> HashMap<String, String>) -> Arc<HashMap<String, String>> {
        // Only this public catalog shares the lock. A caller waiting on an
        // in-flight request shares its result even when the download fails.
        let started = Instant::now();
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state
            .refreshed
            .is_some_and(|at| at.elapsed() < COMMANDCODE_MODEL_NAMES_TTL)
            || state.attempted.is_some_and(|at| at > started)
        {
            return Arc::clone(&state.names);
        }
        let names = fetch();
        state.attempted = Some(Instant::now());
        if !names.is_empty() {
            state.names = Arc::new(names);
            state.refreshed = state.attempted;
        }
        Arc::clone(&state.names)
    }
}

fn fetch_commandcode_live_model_names() -> Arc<HashMap<String, String>> {
    static CACHE: LazyLock<CommandCodeModelNamesCache> =
        LazyLock::new(CommandCodeModelNamesCache::default);
    CACHE.get(download_commandcode_live_model_names)
}

fn download_commandcode_live_model_names() -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(tls) = tls_config() else {
        return map;
    };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .tls_config(tls)
        .timeout_global(Some(Duration::from_secs(4)))
        .build()
        .into();
    let Ok(resp) = agent
        .get("https://api.commandcode.ai/provider/v1/models")
        .header("Accept", "application/json")
        .call()
    else {
        return map;
    };
    if resp.status().as_u16() != 200 {
        return map;
    }
    let mut raw = Vec::new();
    if resp
        .into_body()
        .as_reader()
        .take(2 * 1024 * 1024)
        .read_to_end(&mut raw)
        .is_err()
    {
        return map;
    }
    if let Ok(parsed) = serde_json::from_slice::<Value>(&raw)
        && let Some(data) = parsed["data"].as_array()
    {
        for item in data {
            if let (Some(id), Some(name)) = (item["id"].as_str(), item["name"].as_str()) {
                let k = id.trim().to_ascii_lowercase();
                let v = name.trim();
                if !k.is_empty() && !v.is_empty() {
                    map.insert(k, v.to_owned());
                }
            }
        }
    }
    map
}

fn humanize_commandcode_label(id: &str) -> String {
    let tail = id.rsplit('/').next().unwrap_or(id);
    if tail == "claude-haiku-4-5" {
        return "Claude Haiku 4.5".to_owned();
    }
    tail.split('-')
        .filter(|s| !s.is_empty())
        .map(capitalize_word)
        .collect::<Vec<_>>()
        .join(" ")
}

// Cold Windows launches can miss the version deadline before the JS CLI loads.
fn commandcode_shim_version(bin: &Path) -> Option<String> {
    if bin.file_name()?.to_str()? != "command-code.cmd" {
        return None;
    }
    let shim = fs::read_to_string(bin).ok()?;
    if !shim.contains(r"%dp0%\node_modules\command-code\dist\index.mjs") {
        return None;
    }
    let package = bin.parent()?.join("node_modules/command-code");
    let manifest: Value =
        serde_json::from_slice(&fs::read(package.join("package.json")).ok()?).ok()?;
    if manifest["name"] != "command-code" || !package.join("dist/index.mjs").is_file() {
        return None;
    }
    let version = manifest["version"].as_str()?;
    parse_semver_triplet(version).map(|_| version.to_owned())
}

fn commandcode_supports_acp(version: Option<&str>) -> bool {
    version
        .and_then(parse_semver_triplet)
        .is_some_and(|t| t >= (1, 74, 0))
}

fn commandcode_terminal_efforts(
    models: &[Value],
    efforts: &Map<String, Value>,
) -> Map<String, Value> {
    // CLI IDs are lower case, whereas ACP preserves provider casing.
    let by_id: HashMap<_, _> = efforts
        .iter()
        .map(|(id, levels)| (id.to_ascii_lowercase(), levels))
        .collect();
    let mut shared = Map::new();
    for model in models {
        let Some(id) = model["id"].as_str() else {
            continue;
        };
        let key = id.to_ascii_lowercase();
        // The CLI uses the undated Haiku alias. Preserve the explicit
        // empty ladder so it does not inherit another model's default.
        let levels = by_id.get(&key).or_else(|| match key.as_str() {
            "claude-haiku-4-5" => by_id.get("claude-haiku-4-5-20251001"),
            _ => None,
        });
        if let Some(&levels) = levels {
            shared.insert(id.to_owned(), levels.clone());
        }
    }
    shared
}

pub fn probe_commandcode(
    bin: Option<&Path>,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let mut env = instance_env.cloned().unwrap_or_default();
    env.insert("COMMANDCODE_SKIP_UPDATES".to_owned(), "1".to_owned());

    let cred_ok = user_home_dir()
        .and_then(|h| fs::read_to_string(h.join(".commandcode/auth.json")).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .is_some_and(|v| v["apiKey"].as_str().is_some_and(|s| !s.trim().is_empty()));
    let mut auth_state = if any_env_nonempty(&["COMMAND_CODE_API_KEY"], &env) || cred_ok {
        Some("authenticated".to_owned())
    } else {
        None
    };

    let shim_version = bin
        .filter(|_| version.is_none())
        .and_then(commandcode_shim_version);
    let supports_acp = commandcode_supports_acp(version.or(shim_version.as_deref()));
    let mut caps = ProbedCapabilities {
        models: Vec::new(),
        default_effort: Some("medium".to_owned()),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "default", "label": "Default" }),
            json!({ "id": "auto_edit", "label": "Auto-accept edits" }),
            json!({ "id": "dont-ask", "label": "Don't ask (deny)" }),
            json!({ "id": "yolo", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("yolo".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "yolo" })),
        requires_workspace_local_attachments: Some(true),
        utility_rank: Some(60),
        reports_skill_catalog: Some(supports_acp),
        presentation_modes: Some(if supports_acp {
            vec!["terminal".to_owned(), "gui".to_owned()]
        } else {
            vec!["terminal".to_owned()]
        }),
        mcp_scope: Some(json!({
            "terminal": "launch",
            "gui": if supports_acp { "launch" } else { "none" },
        })),
        ..ProbedCapabilities::default()
    };

    if let Some(exe) = bin {
        let list_out =
            run_command_with_timeout(exe, &["--list-models"], &env, None, Duration::from_secs(8));
        if list_out.ok {
            let parsed = parse_commandcode_models_output(&list_out.stdout);
            if !parsed.is_empty() {
                let live_names = fetch_commandcode_live_model_names();
                let mut models = Vec::new();
                let mut sub_providers = Vec::new();
                let mut seen_subs = HashSet::new();
                let mut model_sub_provider = Map::new();
                let mut default_idx = None;
                for row in parsed {
                    let label = if row.is_byok
                        && let Some(ref d) = row.description
                    {
                        d.clone()
                    } else {
                        live_names
                            .get(&row.id.to_ascii_lowercase())
                            .cloned()
                            .unwrap_or_else(|| humanize_commandcode_label(&row.id))
                    };
                    let desc = if row.is_byok {
                        None
                    } else {
                        row.description.as_deref()
                    };
                    if row.is_default && default_idx.is_none() {
                        default_idx = Some(models.len());
                    }
                    models.push(make_model_option(&row.id, &label, desc, None));
                    if let (Some(pid), Some(plbl)) = (row.provider_id, row.provider_label) {
                        model_sub_provider.insert(row.id, Value::String(pid.clone()));
                        if seen_subs.insert(pid.clone()) {
                            sub_providers.push(json!({ "id": pid, "label": plbl }));
                        }
                    }
                }
                if let Some(idx) = default_idx
                    && idx > 0
                {
                    let def = models.remove(idx);
                    models.insert(0, def);
                }
                caps.models = models;
                if !sub_providers.is_empty() {
                    caps.sub_providers = Some(sub_providers);
                }
                if !model_sub_provider.is_empty() {
                    caps.model_sub_provider = Some(model_sub_provider);
                }
            }
        }

        if supports_acp {
            let opts = AcpProbeOptions {
                args: &["acp"],
                env,
                timeout: Duration::from_secs(20),
                // Resolve the catalog in the existing passive ACP session.
                // Never issue per-model prompt commands during discovery.
                model_probe_limit: 128,
                preserve_empty_model_efforts: true,
                ..AcpProbeOptions::default()
            };
            if let Some(acp) = probe_acp_capabilities(exe, &opts) {
                if let Some(efforts) = &acp.model_efforts {
                    let shared = commandcode_terminal_efforts(&caps.models, efforts);
                    if !shared.is_empty() {
                        caps.model_efforts = Some(shared);
                    }
                }
                let mut gui_caps = ProbedCapabilities {
                    models: acp.models,
                    efforts: Some(Vec::new()),
                    model_efforts: acp.model_efforts,
                    model_default_efforts: acp.model_default_efforts,
                    modes: Some(Vec::new()),
                    approval_policies: Some(vec![
                        json!({ "id": "default", "label": "Standard" }),
                        json!({ "id": "auto-accept", "label": "Accept Edits" }),
                        json!({ "id": "dont-ask", "label": "Don't Ask" }),
                        json!({ "id": "bypass", "label": "Bypass Permissions" }),
                    ]),
                    default_approval_policy: Some("bypass".to_owned()),
                    bypass_permissions: Some(json!({ "approvalPolicy": "bypass" })),
                    supports_resume: Some(acp.supports_resume),
                    slash_commands: (!acp.slash_commands.is_empty()).then_some(acp.slash_commands),
                    live_input_mode: Some("server".to_owned()),
                    ..ProbedCapabilities::default()
                };
                if gui_caps.models.is_empty() {
                    gui_caps.models = caps.models.clone();
                }
                caps.presentation_capabilities = Some(json!({ "gui": base_cap_json(&gui_caps) }));
                if auth_state.is_none() {
                    auth_state = acp.auth_state;
                }
            }
        }
    }

    ProviderStatusOverlay {
        auth_state,
        version: shim_version,
        login_command: Some("command-code login".to_owned()),
        prefer_terminal_login: Some(true),
        auth_methods: Some(vec![json!({
            "id": "commandcode-terminal-login",
            "name": "Login",
            "type": "terminal",
        })]),
        update: Some(json!({
            "builtIn": { "binary": "command-code", "args": ["update"] },
            "npm": "command-code",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 5. fx ───────────────────────────────────────────────────────────────────

pub(crate) const FX_BACKENDS: &[(&str, &str, &str)] = &[
    ("vercel-ai-gateway", "vercel", "Vercel AI Gateway"),
    ("google", "google", "Google"),
    ("codex", "codex", "Codex"),
    ("grok", "grok", "Grok"),
];

fn parse_fx_status_json(stdout: &str) -> (Option<String>, Option<String>) {
    let Ok(st) = serde_json::from_str::<Value>(stdout) else {
        return (None, None);
    };
    if st["kind"].as_str() != Some("status") {
        return (None, None);
    }
    let model = st["model"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let auth = st["auth"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (model, auth)
}

fn parse_fx_models_json(stdout: &str) -> Option<Vec<Value>> {
    let mval = serde_json::from_str::<Value>(stdout).ok()?;
    if mval["kind"].as_str() != Some("models") {
        return None;
    }
    mval["models"].as_array().cloned()
}

pub(crate) fn parse_fx_connected_providers(stdout: &str) -> Option<Vec<Value>> {
    let st = serde_json::from_str::<Value>(stdout).ok()?;
    if st["kind"].as_str() != Some("status") {
        return None;
    }
    let arr = st["connected_providers"].as_array()?;
    let ids: HashSet<&str> = arr.iter().filter_map(Value::as_str).collect();
    let out = FX_BACKENDS
        .iter()
        .filter(|(status_id, _, _)| ids.contains(*status_id))
        .map(|(_, slug, label)| json!({ "id": slug, "label": label }))
        .collect();
    Some(out)
}

fn populate_fx_capabilities(
    caps: &mut ProbedCapabilities,
    active_model: Option<&str>,
    raw_entries: Option<&[Value]>,
) {
    let mut entries: Vec<Value> = match raw_entries {
        Some(list) if !list.is_empty() => list.to_vec(),
        _ => match active_model {
            Some(am) => vec![json!({ "id": am, "name": am, "efforts": [], "fast": false })],
            None => Vec::new(),
        },
    };
    if let Some(am) = active_model
        && let Some(pos) = entries.iter().position(|e| e["id"].as_str() == Some(am))
        && pos > 0
    {
        let first = entries.remove(pos);
        entries.insert(0, first);
    }

    let mut models = Vec::new();
    let mut model_efforts = Map::new();
    let mut fast_models = Vec::new();
    let mut vendors = Vec::new();
    let mut seen_vendors = HashSet::new();
    let all_slash = !entries.is_empty()
        && entries
            .iter()
            .all(|e| e["id"].as_str().is_some_and(|s| s.contains('/')));

    for e in &entries {
        let Some(id) = e["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let label = e["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        models.push(make_model_option(id, label, None, None));
        if e["fast"].as_bool() == Some(true) {
            fast_models.push(id.to_owned());
        }
        let raw_effs: Vec<String> = e["efforts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        if raw_effs.is_empty() {
            model_efforts.insert(id.to_owned(), json!([]));
        } else {
            let non_auto: Vec<String> = raw_effs.into_iter().filter(|x| x != "auto").collect();
            let mut sorted = sort_efforts_canonical(&non_auto);
            sorted.push("auto".to_owned());
            model_efforts.insert(id.to_owned(), json!(sorted));
        }
        if all_slash
            && let Some((vendor, _)) = id.split_once('/')
            && seen_vendors.insert(vendor.to_owned())
        {
            vendors.push(json!({ "id": vendor, "label": vendor }));
        }
    }

    caps.efforts = Some(
        models
            .first()
            .and_then(|m| m["id"].as_str())
            .and_then(|id| model_efforts.get(id).and_then(Value::as_array))
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
    );
    caps.models = models;
    caps.model_efforts = Some(model_efforts);
    if !fast_models.is_empty() {
        caps.fast_models = Some(fast_models);
    }
    if !vendors.is_empty() {
        caps.sub_providers = Some(vendors);
    }
}

pub fn probe_fx(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let mut env = instance_env.cloned().unwrap_or_default();
    env.insert("FX_AUTO_UPGRADE".to_owned(), "0".to_owned());

    let mut auth_state = if any_env_nonempty(&["AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"], &env) {
        Some("authenticated".to_owned())
    } else {
        None
    };

    let mut caps = ProbedCapabilities {
        models: Vec::new(),
        replace_models: true,
        efforts: Some(Vec::new()),
        default_effort: Some("auto".to_owned()),
        model_efforts: Some(Map::new()),
        modes: Some(vec!["agent".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "auto", "label": "Auto" }),
            json!({ "id": "ask", "label": "Ask" }),
            json!({ "id": "bypassPermissions", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("bypassPermissions".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "bypassPermissions" })),
        auto_approval: Some(json!({ "approvalPolicy": "auto" })),
        utility_rank: Some(110),
        mcp_scope: Some(json!({ "terminal": "none", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    let mut provider_metadata = None;

    if let Some(exe) = bin {
        let mut conn_env = env.clone();
        conn_env.insert("FX_PROVIDER".to_owned(), "codex".to_owned());
        conn_env.insert("FX_MODEL".to_owned(), "poracode-status-probe".to_owned());

        let distro = probe_scope::current();
        let (status_out, (models_out, conn_out)) = std::thread::scope(|s| {
            let exe_ref = exe;
            let env_ref = &env;
            let conn_env_ref = &conn_env;
            let status_h = s.spawn({
                let distro = distro.clone();
                move || {
                    probe_scope::run_in(distro, || {
                        run_command_with_timeout(
                            exe_ref,
                            &["status", "--json"],
                            env_ref,
                            None,
                            Duration::from_secs(15),
                        )
                    })
                }
            });
            let models_h = s.spawn({
                let distro = distro.clone();
                move || {
                    probe_scope::run_in(distro, || {
                        run_command_with_timeout(
                            exe_ref,
                            &["models", "--json"],
                            env_ref,
                            None,
                            Duration::from_secs(15),
                        )
                    })
                }
            });
            let conn_h = s.spawn({
                let distro = distro.clone();
                move || {
                    probe_scope::run_in(distro, || {
                        run_command_with_timeout(
                            exe_ref,
                            &["status", "--json"],
                            conn_env_ref,
                            None,
                            Duration::from_secs(15),
                        )
                    })
                }
            });
            (
                status_h.join().unwrap_or_default(),
                (
                    models_h.join().unwrap_or_default(),
                    conn_h.join().unwrap_or_default(),
                ),
            )
        });

        let (active_model, status_auth) = if status_out.ok {
            parse_fx_status_json(&status_out.stdout)
        } else {
            (None, None)
        };
        if let Some(a) = status_auth {
            auth_state = Some(if a == "missing" {
                "missing".to_owned()
            } else {
                "authenticated".to_owned()
            });
        }
        let raw_models = if models_out.ok {
            parse_fx_models_json(&models_out.stdout)
        } else {
            None
        };
        populate_fx_capabilities(&mut caps, active_model.as_deref(), raw_models.as_deref());
        if conn_out.ok
            && let Some(connected) = parse_fx_connected_providers(&conn_out.stdout)
        {
            provider_metadata = Some(json!({ "connectedProviders": connected }));
        }
    }

    ProviderStatusOverlay {
        label: Some("fx".to_owned()),
        auth_state: Some(auth_state.unwrap_or_else(|| "missing".to_owned())),
        login_command: Some("fx login".to_owned()),
        auth_methods: Some(vec![json!({
            "id": "fx-terminal-login",
            "name": "Login",
            "type": "terminal",
        })]),
        provider_metadata,
        update: Some(json!({
            "builtIn": { "binary": "fx", "args": ["upgrade"] },
            "latestVersionUrls": ["https://releases.fx.sh/latest.txt"],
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
    fn devin_offers_the_commands_its_agent_advertises() {
        let dir = tempfile::tempdir().expect("dir");
        let replies = [
            r#"{"jsonrpc":"2.0","id":1,"result":{}}"#,
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"review","description":"Review changes"}]}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s"}}"#,
        ];
        #[cfg(windows)]
        let script = {
            let script = dir.path().join("devin.cmd");
            let body = format!(
                "@echo off\r\nif not \"%1\"==\"acp\" exit /b 1\r\nset /p request=\r\necho {}\r\n\
                 set /p request=\r\necho {}\r\necho {}\r\nset /p request=\r\n",
                replies[0], replies[1], replies[2]
            );
            std::fs::write(&script, body).expect("script");
            script
        };
        #[cfg(unix)]
        let script = {
            let script = dir.path().join("devin");
            let body = format!(
                "#!/bin/sh\n[ \"$1\" = acp ] || exit 1\nread -r request\nprintf '%s\\n' '{}'\n\
                 read -r request\nprintf '%s\\n' '{}' '{}'\nread -r request\n",
                replies[0], replies[1], replies[2]
            );
            crate::test_script::write_executable(&script, &body);
            script
        };
        // Keep the probe away from any real sign-in on this machine.
        let home = dir.path().to_string_lossy().into_owned();
        let env: BTreeMap<String, String> = ["APPDATA", "XDG_DATA_HOME", "HOME", "USERPROFILE"]
            .map(|name| (name.to_owned(), home.clone()))
            .into();

        let overlay = probe_devin(Some(&script), None, Some(&env));
        let caps = overlay.capabilities;
        let caps = json!([caps.slash_commands, caps.presentation_capabilities]).to_string();
        // Each command carries its description twice, for chat and terminal.
        assert_eq!(caps.matches("Review changes").count(), 4, "{caps}");
    }

    #[test]
    fn muse_models_are_read_again_until_the_refreshed_catalog_holds() {
        let dir = tempfile::tempdir().expect("dir");
        // The cached catalog answers the first two reads.
        let host = r#"
let reads = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const modelId = method === 'model/list' && ++reads > 2 ? 'fresh' : 'cached';
  const result = method === 'model/list' ? { models: [{ modelId }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
});
"#;
        std::fs::write(dir.path().join("muse.js"), host).expect("host");
        #[cfg(windows)]
        let script = {
            let script = dir.path().join("muse.cmd");
            std::fs::write(&script, "@node \"%~dp0muse.js\" %*\r\n").expect("script");
            script
        };
        #[cfg(unix)]
        let script = {
            let script = dir.path().join("muse");
            crate::test_script::write_executable(
                &script,
                "#!/bin/sh\nexec node \"$(dirname \"$0\")/muse.js\" \"$@\"\n",
            );
            script
        };

        let probed = probe_muse_msp(&script, &BTreeMap::new()).expect("catalog");

        let models = json!(probed.models).to_string();
        assert!(
            models.contains("fresh") && !models.contains("cached"),
            "{models}"
        );
    }

    #[test]
    fn devin_offers_sign_out_once_installed() {
        let dir = tempfile::tempdir().expect("dir");
        let home = dir.path().to_string_lossy().into_owned();
        let env: BTreeMap<String, String> = ["APPDATA", "XDG_DATA_HOME", "HOME", "USERPROFILE"]
            .map(|name| (name.to_owned(), home.clone()))
            .into();
        let missing = dir.path().join("devin");

        let installed = probe_devin(Some(&missing), None, Some(&env));
        assert_eq!(installed.auth_logout_supported, Some(true));
        assert_eq!(
            probe_devin(None, None, Some(&env)).auth_logout_supported,
            None
        );
    }

    #[test]
    fn commandcode_model_names_cache_coalesces_and_preserves_stale_public_names() {
        use std::sync::{
            Arc, Barrier,
            atomic::{AtomicUsize, Ordering},
        };

        let cache = Arc::new(CommandCodeModelNamesCache::default());
        let barrier = Arc::new(Barrier::new(8));
        let calls = Arc::new(AtomicUsize::new(0));
        let names = HashMap::from([("model".to_owned(), "Model".to_owned())]);
        thread::scope(|scope| {
            for _ in 0..8 {
                let (cache, barrier, calls, names) = (&cache, &barrier, &calls, &names);
                scope.spawn(move || {
                    barrier.wait();
                    let result = cache.get(|| {
                        calls.fetch_add(1, Ordering::SeqCst);
                        names.clone()
                    });
                    assert_eq!(result.as_ref(), names);
                });
            }
        });
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        cache.state.lock().unwrap().refreshed = None;
        assert_eq!(*cache.get(HashMap::new), names);
        assert_eq!(
            *cache.get(|| HashMap::from([("new".to_owned(), "New".to_owned())])),
            HashMap::from([("new".to_owned(), "New".to_owned())])
        );
    }

    #[test]
    fn commandcode_model_names_cache_retries_after_initial_failure() {
        let cache = CommandCodeModelNamesCache::default();
        assert!(cache.get(HashMap::new).is_empty());
        assert_eq!(
            cache
                .get(|| HashMap::from([("model".to_owned(), "Model".to_owned())]))
                .len(),
            1
        );
    }

    #[test]
    fn commandcode_version_fallback_requires_the_matching_launcher_and_package() {
        let dir = tempfile::tempdir().unwrap();
        let shim = dir.path().join("command-code.cmd");
        let package = dir.path().join("node_modules/command-code");
        fs::create_dir_all(package.join("dist")).unwrap();
        fs::write(
            package.join("package.json"),
            r#"{"name":"command-code","version":"1.100.1"}"#,
        )
        .unwrap();
        fs::write(
            &shim,
            r#""%dp0%\node_modules\command-code\dist\index.mjs" %*"#,
        )
        .unwrap();
        assert!(commandcode_shim_version(&shim).is_none());
        fs::write(package.join("dist/index.mjs"), "").unwrap();
        assert_eq!(commandcode_shim_version(&shim).as_deref(), Some("1.100.1"));
        fs::write(&shim, "other.cmd").unwrap();
        assert!(commandcode_shim_version(&shim).is_none());
    }

    #[test]
    fn commandcode_maps_mixed_case_and_dated_acp_ids_without_guessing_effort() {
        let models = [
            json!({"id":"moonshotai/kimi-k3"}),
            json!({"id":"claude-haiku-4-5"}),
            json!({"id":"unknown"}),
        ];
        let efforts = json!({
            "moonshotai/Kimi-K3":["low", "default"],
            "claude-haiku-4-5-20251001":[],
        });
        let shared = commandcode_terminal_efforts(&models, efforts.as_object().expect("levels"));
        assert_eq!(
            json!(shared),
            json!({"moonshotai/kimi-k3":["low","default"],"claude-haiku-4-5":[]})
        );
    }

    #[test]
    fn devin_credentials_follow_the_platform_data_root() {
        let env = BTreeMap::from([
            ("APPDATA".to_owned(), "roaming".to_owned()),
            ("XDG_DATA_HOME".to_owned(), "xdg".to_owned()),
        ]);
        let root = if cfg!(windows) { "roaming" } else { "xdg" };
        assert_eq!(
            devin_credentials_path(&env),
            Some(Path::new(root).join("devin/credentials.toml"))
        );
    }

    #[test]
    fn commandcode_preserves_decimal_model_version_label() {
        assert_eq!(
            humanize_commandcode_label("claude-haiku-4-5"),
            "Claude Haiku 4.5"
        );
        assert_eq!(
            humanize_commandcode_label("provider/claude-haiku-4-5"),
            "Claude Haiku 4.5"
        );
    }

    #[test]
    fn devin_credentials_require_a_nonempty_toml_key() {
        assert!(has_devin_credentials("windsurf_api_key = ' token '"));
        assert!(!has_devin_credentials("windsurf_api_key = '  '"));
        assert!(!has_devin_credentials("other_key = 'token'"));
        assert!(!has_devin_credentials("windsurf_api_key = ["));
    }

    #[test]
    fn parses_pi_list_models_table() {
        let table = "\nprovider\t model\t\t ctx\t max\t think\t price\nanthropic\t claude-sonnet-4-5\t\t 200k\t 64k\t yes\t $3/$15\nopenai           gpt-5.4-mini             400k    16k     no      $0.5\n";
        let rows = parse_pi_list_models(table);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], ("anthropic/claude-sonnet-4-5".to_owned(), true));
        assert_eq!(rows[1], ("openai/gpt-5.4-mini".to_owned(), false));
        assert_eq!(
            humanize_pi_model_id("anthropic/claude-sonnet-4-5"),
            "Sonnet 4.5"
        );
        assert_eq!(
            humanize_pi_model_id("gpt-5.3-codex-spark"),
            "Codex 5.3 Spark"
        );
        assert_eq!(humanize_pi_model_id("composer-2.5"), "Composer 2.5");
    }

    #[test]
    fn pi_settings_and_uninstalled_probe_match_node() {
        let raw_bom = "\u{feff}{\"defaultProvider\":\"openrouter\",\"defaultModel\":\"anthropic/claude-sonnet-4-5\",\"enabledModels\":[\"ollama/qwen2.5:32b\",\"ollama/qwen2.5:32b\",\"anthropic/claude:high\",\"openrouter/*\",\"bad/\"]}";
        let (models, def) = parse_pi_settings_json(raw_bom);
        assert_eq!(
            def.as_deref(),
            Some("openrouter/anthropic/claude-sonnet-4-5")
        );
        assert_eq!(models, vec![("ollama/qwen2.5:32b".to_owned(), true)]);

        let overlay = probe_pi(None, None, None);
        assert_eq!(overlay.auth_state.as_deref(), Some("missing"));
        assert!(overlay.capabilities.replace_models);
        assert!(overlay.capabilities.models.is_empty());
        assert_eq!(overlay.capabilities.utility_rank, Some(75));
    }

    #[test]
    fn fx_parsers_efforts_and_connected_providers_match_node() {
        assert_eq!(
            parse_fx_status_json("{\"kind\":\"other\",\"model\":\"x\",\"auth\":\"ok\"}"),
            (None, None)
        );
        assert_eq!(
            parse_fx_status_json("{\"kind\":\"status\",\"model\":\"m1\",\"auth\":\"missing\"}"),
            (Some("m1".to_owned()), Some("missing".to_owned()))
        );
        assert!(parse_fx_models_json("{\"kind\":\"other\",\"models\":[]}").is_none());
        let connected = parse_fx_connected_providers(
            "{\"kind\":\"status\",\"connected_providers\":[\"grok\",\"vercel-ai-gateway\",\"google\"]}",
        )
        .expect("connected");
        assert_eq!(
            connected,
            vec![
                json!({ "id": "vercel", "label": "Vercel AI Gateway" }),
                json!({ "id": "google", "label": "Google" }),
                json!({ "id": "grok", "label": "Grok" }),
            ]
        );

        let mut caps = ProbedCapabilities::default();
        let entries = vec![json!({
            "id": "openai/gpt-5",
            "name": "GPT 5",
            "efforts": ["high", "low"],
            "fast": true
        })];
        populate_fx_capabilities(&mut caps, None, Some(&entries));
        assert_eq!(
            caps.model_efforts.as_ref().unwrap().get("openai/gpt-5"),
            Some(&json!(["low", "high", "auto"]))
        );

        let uninstalled = probe_fx(None, None, None);
        assert_eq!(uninstalled.auth_state.as_deref(), Some("missing"));
        assert!(uninstalled.capabilities.replace_models);
        assert!(uninstalled.capabilities.models.is_empty());
        assert_eq!(uninstalled.capabilities.utility_rank, Some(110));
    }

    #[test]
    fn parses_muse_msp_model_list_and_profiles() {
        let model_msg = json!({
            "result": {
                "models": [
                    {
                        "modelId": "muse-ember-1.1",
                        "displayLabel": "muse-ember-1.1",
                        "contextLimit": 1007997,
                        "variants": ["minimal", "low", "medium", "high", "xhigh", "max"],
                        "defaultReasoningEffort": "high"
                    }
                ]
            }
        });
        let perm_msg = json!({
            "result": {
                "profiles": [
                    { "profileId": ":read-only", "label": "Read only" },
                    { "profileId": ":ask-me", "label": "Ask me" }
                ]
            }
        });
        let parsed = parse_muse_msp_responses(&model_msg, Some(&perm_msg), true).expect("muse msp");
        assert_eq!(parsed.models.len(), 1);
        assert_eq!(parsed.models[0]["id"], "muse-ember-1.1");
        assert_eq!(parsed.models[0]["label"], "Muse Ember 1.1");
        assert!(parsed.granted_mcp);
        assert!(parsed.has_read_only);
        assert_eq!(
            parsed.model_default_efforts.get("muse-ember-1.1"),
            Some(&json!("high"))
        );

        let no_mcp = parse_muse_msp_responses(&model_msg, None, false).expect("no mcp");
        assert!(!no_mcp.granted_mcp);
        assert!(!no_mcp.has_read_only);
        assert_eq!(
            parse_muse_help_efforts("  --reasoning-effort <minimal|low|medium|high>"),
            Some(vec![
                "minimal".to_owned(),
                "low".to_owned(),
                "medium".to_owned(),
                "high".to_owned()
            ])
        );
    }

    /// Losing the early reply made read-only permissions come and go, and held
    /// detection up until its deadline.
    #[test]
    fn muse_skills_are_invoked_through_the_skill_command() {
        let commands = muse_skill_commands(
            r#"{"skills":[
                {"name":"review","scope":"project","short_description":"Short","description":"Long"},
                {"name":"ship","scope":"user","description":"Ship it","activation":"on"},
                {"name":"off","activation":"off"}
            ]}"#,
        );
        assert_eq!(
            commands,
            [
                json!({"id":"muse-skill-review","label":"review","description":"Short",
                    "section":"skills","skillName":"review","skillInvocation":"/skill review",
                    "skillProvider":"muse","skillScope":"project"}),
                json!({"id":"muse-skill-ship","label":"ship","description":"Ship it",
                    "section":"skills","skillName":"ship","skillInvocation":"/skill ship",
                    "skillProvider":"muse","skillScope":"global"}),
            ]
        );
        assert!(muse_skill_commands("not json").is_empty());
    }

    #[test]
    fn muse_sign_in_follows_the_auth_path_override() {
        let env = BTreeMap::from([("MUSE_AUTH_PATH".to_owned(), "/moved/auth.json".to_owned())]);
        assert_eq!(
            muse_auth_path(&env),
            Some(PathBuf::from("/moved/auth.json"))
        );
    }

    #[test]
    fn muse_replies_are_kept_in_any_order() {
        let (send, replies) = std::sync::mpsc::channel();
        send.send(json!({"id": 3, "result": "profiles"})).unwrap();
        send.send(json!({"id": 2, "method": "host/ask"})).unwrap();
        send.send(json!({"id": 2, "result": "models"})).unwrap();
        drop(send);
        let mut early = BTreeMap::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut wait = |id| wait_for_reply(&replies, &mut early, id, deadline);
        assert_eq!(wait(2).unwrap()["result"], "models");
        assert_eq!(wait(3).unwrap()["result"], "profiles");
        assert!(wait(4).is_none());
    }
}
