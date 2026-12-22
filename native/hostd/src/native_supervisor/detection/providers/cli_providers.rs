//! Non-ACP CLI / JSON / MSP provider detection and capability probing:
//! `devin`, `muse`, `pi`, `commandcode`, and `fx`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::env;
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
    any_env_nonempty, build_probe_command, parse_semver_triplet, run_command_with_timeout,
    spawn_interactive_probe, user_home_dir,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, base_cap_json, build_context_size_capabilities,
    capitalize_segment, capitalize_word, is_dotted_number, make_model_option,
    sort_efforts_canonical, strip_ansi, strip_bracket_params,
};

// ── 1. Devin ────────────────────────────────────────────────────────────────

const DEVIN_EFFORT_ORDER: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];

fn devin_credentials_path(extra: &BTreeMap<String, String>) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let root = extra
            .get("APPDATA")
            .cloned()
            .or_else(|| env::var("APPDATA").ok())
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| user_home_dir().map(|home| home.join("AppData/Roaming")))?;
        Some(root.join("devin/credentials.toml"))
    }
    #[cfg(not(windows))]
    {
        if let Some(xdg) = extra
            .get("XDG_DATA_HOME")
            .cloned()
            .or_else(|| env::var("XDG_DATA_HOME").ok())
            .filter(|s| !s.trim().is_empty())
        {
            return Some(PathBuf::from(xdg).join("devin").join("credentials.toml"));
        }
        let home = user_home_dir()?;
        Some(home.join(".local/share/devin/credentials.toml"))
    }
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

struct ParsedDevinVariantTail {
    effort: Option<String>,
    fast: bool,
    thinking: bool,
    context: Option<String>,
    composite: Option<String>,
}

fn parse_devin_variant_tail(tail: &str) -> ParsedDevinVariantTail {
    let mut work = tail.trim().to_owned();
    let mut fast = false;
    let mut context: Option<String> = None;

    // Strip `Fast` and `1M` markers when not composite (`+`)
    if !work.contains(" + ") {
        let words: Vec<&str> = work.split_whitespace().collect();
        let mut kept = Vec::new();
        for w in words {
            if w.eq_ignore_ascii_case("fast") {
                fast = true;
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
            thinking: true,
            context,
            composite: None,
        };
    }
    if lower == "no thinking" {
        return ParsedDevinVariantTail {
            effort: Some("none".to_owned()),
            fast,
            thinking: false,
            context,
            composite: None,
        };
    }
    let trimmed_thinking = lower.strip_suffix(" thinking").unwrap_or(&lower).trim();
    if DEVIN_EFFORT_ORDER.contains(&trimmed_thinking) {
        return ParsedDevinVariantTail {
            effort: Some(trimmed_thinking.to_owned()),
            fast,
            thinking: false,
            context,
            composite: None,
        };
    }
    ParsedDevinVariantTail {
        effort: None,
        fast: false,
        thinking: false,
        context: None,
        composite: Some(tail.trim().to_owned()),
    }
}

fn parse_devin_slug_family(slug: &str) -> Option<(String, Vec<u32>)> {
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
    let normalized_tier = if *matched_prefix == "swe" && tier_str == "fast" {
        ""
    } else {
        tier_str
    };
    Some((format!("{matched_prefix}:{normalized_tier}"), nums))
}

#[derive(Default)]
struct DevinVariants {
    costs: HashMap<String, String>,
    fast: HashSet<String>,
    effortless: HashSet<String>,
}

fn parse_devin_models_json(raw: &str) -> Option<(ProbedCapabilities, DevinVariants)> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let families = val["families"].as_array()?;
    if families.is_empty() {
        return None;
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

    for fam in families {
        let Some(fam_label) = fam["family_label"].as_str() else {
            continue;
        };
        let fam_slug = fam["slug"].as_str().unwrap_or("");
        let Some(variants) = fam["variants"].as_array() else {
            continue;
        };
        let Some(first_uid) = variants.first().and_then(|v| v["model_uid"].as_str()) else {
            continue;
        };

        let mut fam_uids = Vec::new();
        let mut regular_efforts = Vec::new();
        let mut has_fast = false;
        let mut has_thinking = false;
        let mut has_1m = false;
        let mut has_default_ctx = false;
        let mut unique_costs = Vec::new();
        let mut composites = Vec::new();
        let mut regular = Vec::new();
        let mut pairs = Vec::new();
        let mut fast_pairs = HashSet::new();

        for v in variants {
            let Some(uid) = v["model_uid"].as_str() else {
                continue;
            };
            fam_uids.push(uid.to_owned());
            if let Some(cost) = v["cost_summary"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                gui.costs.insert(uid.to_owned(), cost.to_owned());
                if !unique_costs.contains(&cost.to_owned()) {
                    unique_costs.push(cost.to_owned());
                }
            }
            let vlabel = v["label"].as_str().unwrap_or(uid);
            let tail = vlabel
                .strip_prefix(fam_label)
                .map(str::trim)
                .unwrap_or(vlabel);
            let parsed_tail = parse_devin_variant_tail(tail);
            if let Some(comp) = parsed_tail.composite {
                // The GUI exposes speed separately for matching Fusion pairs.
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
                    }
                    pairs.push((uid, key));
                }
                composites.push((uid.to_owned(), comp));
            } else {
                regular.push(uid);
                if parsed_tail.fast {
                    has_fast = true;
                }
                if parsed_tail.thinking {
                    has_thinking = true;
                }
                if parsed_tail.context.as_deref() == Some("1m") {
                    has_1m = true;
                } else {
                    has_default_ctx = true;
                }
                if let Some(eff) = parsed_tail.effort {
                    if !regular_efforts.contains(&eff) {
                        regular_efforts.push(eff.clone());
                    }
                    all_efforts.insert(eff);
                }
            }
        }

        for (uid, key) in pairs {
            if fast_pairs.contains(&key) {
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
        if !fam_slug.is_empty() {
            family_slugs.push((fam_slug.to_owned(), fam_uids));
        }

        if composites.len() == variants.len() && !composites.is_empty() {
            model_efforts.insert(first_uid.to_owned(), json!([]));
            for (uid, comp_label) in composites {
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
            if has_fast {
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
            for (uid, comp_label) in composites {
                models.push(make_model_option(&uid, &comp_label, None, None));
            }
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

    let caps = ProbedCapabilities {
        models,
        default_hidden_models: (!hidden.is_empty()).then_some(hidden),
        efforts: (!ordered_efforts.is_empty()).then_some(ordered_efforts),
        model_efforts: (!model_efforts.is_empty()).then_some(model_efforts),
        model_default_efforts: (!model_default_efforts.is_empty()).then_some(model_default_efforts),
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
fn devin_gui_catalog(base: &ProbedCapabilities) -> ProbedCapabilities {
    ProbedCapabilities {
        default_effort: None,
        model_default_efforts: None,
        ..base.clone()
    }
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
        mcp_scope: Some(json!({ "terminal": "none", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    let mut variants = DevinVariants::default();
    if let Some(exe) = bin {
        let catalog_out = run_command_with_timeout(
            exe,
            &["models", "list", "--format", "json"],
            &env,
            None,
            Duration::from_secs(20),
        );
        if catalog_out.ok
            && let Some((parsed, catalog)) = parse_devin_models_json(&catalog_out.stdout)
        {
            caps.models = parsed.models;
            caps.default_hidden_models = parsed.default_hidden_models;
            caps.efforts = parsed.efforts;
            caps.model_efforts = parsed.model_efforts;
            caps.model_default_efforts = parsed.model_default_efforts;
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
            }
            if caps.sub_providers.is_none() {
                caps.sub_providers = acp.sub_providers.clone();
            }
            if caps.model_sub_provider.is_none() {
                caps.model_sub_provider = acp.model_sub_provider.clone();
            }
            gui_caps.sub_providers = acp.sub_providers;
            gui_caps.model_sub_provider = acp.model_sub_provider;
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
            let mut fast_ids = variants.fast;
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
        None,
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

    if deadline.saturating_duration_since(Instant::now()) > Duration::from_millis(600) {
        thread::sleep(Duration::from_millis(350));
        if probe
            .send(r#"{"jsonrpc":"2.0","id":4,"method":"model/list","params":{}}"#)
            .is_some()
            && let Some(refreshed) = wait_id(4)
            && refreshed["result"]["models"]
                .as_array()
                .is_some_and(|arr| !arr.is_empty())
        {
            model_msg = Some(refreshed);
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

pub fn probe_muse(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let mut env = instance_env.cloned().unwrap_or_default();
    env.retain(|key, _| !key.eq_ignore_ascii_case("MUSE_NO_AUTO_UPDATE"));
    env.insert("MUSE_NO_AUTO_UPDATE".to_owned(), "1".to_owned());

    let auth_file_ok = user_home_dir()
        .and_then(|h| fs::read_to_string(h.join(".config/muse/auth.json")).ok())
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
        if skills_out.ok
            && let Ok(parsed) = serde_json::from_str::<Value>(&skills_out.stdout)
            && let Some(arr) = parsed.as_array().or_else(|| parsed["skills"].as_array())
        {
            let cmds: Vec<Value> = arr
                .iter()
                .filter(|s| s["activation"].as_str().is_none_or(|a| a == "on"))
                .filter_map(|s| {
                    let name = s["name"]
                        .as_str()
                        .map(str::trim)
                        .filter(|n| !n.is_empty())?;
                    let desc = s["description"].as_str().unwrap_or("");
                    let label = if desc.is_empty() {
                        name.to_owned()
                    } else {
                        format!("{name} — {desc}")
                    };
                    Some(json!({
                        "id": name,
                        "label": label,
                        "section": "skills",
                        "skillName": name,
                        "skillInvocation": format!("/{name}"),
                        "skillProvider": "Muse",
                    }))
                })
                .collect();
            if !cmds.is_empty() {
                slash_commands = Some(cmds);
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
        .or_else(|| env::var("PI_CODING_AGENT_DIR").ok())
        .filter(|s| !s.trim().is_empty())
    {
        return Some(PathBuf::from(dir));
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

    let supports_acp = commandcode_supports_acp(version);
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

        let (status_out, (models_out, conn_out)) = std::thread::scope(|s| {
            let exe_ref = exe;
            let env_ref = &env;
            let conn_env_ref = &conn_env;
            let status_h = s.spawn(move || {
                run_command_with_timeout(
                    exe_ref,
                    &["status", "--json"],
                    env_ref,
                    None,
                    Duration::from_secs(15),
                )
            });
            let models_h = s.spawn(move || {
                run_command_with_timeout(
                    exe_ref,
                    &["models", "--json"],
                    env_ref,
                    None,
                    Duration::from_secs(15),
                )
            });
            let conn_h = s.spawn(move || {
                run_command_with_timeout(
                    exe_ref,
                    &["status", "--json"],
                    conn_env_ref,
                    None,
                    Duration::from_secs(15),
                )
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
    }

    #[test]
    fn devin_gui_does_not_inherit_terminal_effort_defaults() {
        let base = ProbedCapabilities {
            default_effort: Some("max".into()),
            model_default_efforts: Some(Map::from_iter([("model".into(), json!("max"))])),
            efforts: Some(vec!["low".into(), "max".into()]),
            ..Default::default()
        };
        let gui = base_cap_json(&devin_gui_catalog(&base));
        assert!(gui.get("defaultEffort").is_none());
        assert!(gui.get("modelDefaultEfforts").is_none());
        assert_eq!(gui["efforts"], json!(["low", "max"]));
        assert_eq!(base.default_effort.as_deref(), Some("max"));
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
    fn devin_credentials_require_a_nonempty_toml_key() {
        assert!(has_devin_credentials("windsurf_api_key = ' token '"));
        assert!(!has_devin_credentials("windsurf_api_key = '  '"));
        assert!(!has_devin_credentials("other_key = 'token'"));
        assert!(!has_devin_credentials("windsurf_api_key = ["));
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
            "{\"kind\":\"status\",\"connected_providers\":[\"grok\",\"vercel-ai-gateway\"]}",
        )
        .expect("connected");
        assert_eq!(
            connected,
            vec![
                json!({ "id": "vercel", "label": "Vercel AI Gateway" }),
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
