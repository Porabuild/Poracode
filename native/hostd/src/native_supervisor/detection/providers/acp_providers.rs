//! ACP-backed provider detection, probing, and capability normalization for:
//! `gemini`, `copilot`, `qwen`, `qoder`, `grok`, `kimi`, `factory`, `deepseek`,
//! and dynamic `acp-generic:<id>` instances.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::native_supervisor::detection::acp_probe::{
    AcpProbeOptions, AcpProbeResult, build_acp_context_capabilities, dedupe_acp_auth_methods,
    probe_acp_capabilities,
};
use crate::native_supervisor::detection::binary::{
    any_env_nonempty, resolve_binary, run_command_with_timeout, user_home_dir,
};
use crate::native_supervisor::detection::capabilities::{
    ProbedCapabilities, ProviderStatusOverlay, base_cap_json, build_context_size_capabilities,
    capitalize_word, humanize_model_id, make_model_option, resolve_unrestricted_permission_config,
    sort_efforts_canonical,
};
use crate::native_supervisor::detection::probe_scope;
use crate::native_supervisor::detection::providers::ConfiguredAgentInstance;

// ── Shared helpers ──────────────────────────────────────────────────────────

fn sub_provider_slug(label: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in label.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    slug.trim_matches('-').to_owned()
}

fn merge_policies(base: Vec<Value>, probed: &[Value]) -> Vec<Value> {
    let mut out = base;
    for p in probed {
        let Some(pid) = p["id"].as_str() else {
            continue;
        };
        if let Some(existing) = out.iter_mut().find(|e| e["id"].as_str() == Some(pid)) {
            *existing = p.clone();
        } else {
            out.push(p.clone());
        }
    }
    out
}

// ── 1. Gemini ───────────────────────────────────────────────────────────────

fn gemini_context_tokens(model_id: &str) -> Option<u64> {
    match model_id.to_ascii_lowercase().as_str() {
        "gemini-1.5-pro" => Some(2_000_000),
        "gemma-4-31b-it" | "gemma-4-26b-a4b-it" => Some(256_000),
        "gemini-3-pro-preview"
        | "gemini-3.1-pro-preview"
        | "gemini-3.1-pro-preview-customtools"
        | "gemini-3-flash-preview"
        | "gemini-3-flash"
        | "gemini-3.5-flash"
        | "gemini-3.8-flash"
        | "gemini-3.1-flash-lite"
        | "gemini-3.1-flash-lite-preview"
        | "gemini-3.5-flash-lite"
        | "gemini-2.5-pro"
        | "gemini-2.5-flash"
        | "gemini-2.5-flash-lite"
        | "gemini-2.0-flash"
        | "gemini-2.0-flash-lite"
        | "gemini-1.5-flash"
        | "gemini-1.5-flash-8b" => Some(1_048_576),
        _ => None,
    }
}

pub fn humanize_gemini_model_id(id: &str) -> String {
    let stripped = id.strip_prefix("gemini-").unwrap_or(id);
    humanize_model_id(stripped)
}

fn gemini_config_dir(
    cli_home: Option<&str>,
    legacy_home: Option<&str>,
    home: Option<&Path>,
) -> Option<std::path::PathBuf> {
    let nonempty = |value: &str| !value.trim().is_empty();
    cli_home
        .filter(|v| nonempty(v))
        .map(|v| probe_scope::host_path(v.trim()).join(".gemini"))
        .or_else(|| {
            legacy_home
                .filter(|v| nonempty(v))
                .map(|v| probe_scope::host_path(v.trim()))
        })
        .or_else(|| home.map(|h| h.join(".gemini")))
}

fn gemini_cloud_auth_state(
    adc: bool,
    vertex: bool,
    selected: Option<&str>,
    base_url: bool,
) -> &'static str {
    if adc && (vertex || matches!(selected, Some("vertex-ai" | "cloud-shell"))) {
        "authenticated"
    } else if base_url {
        "unknown"
    } else {
        "missing"
    }
}

/// Whether this computer's credential store holds an entry the Gemini CLI saved.
/// Only its presence is asked for: reading a macOS secret can prompt the user.
fn os_credential_present(service: &str, account: &str) -> bool {
    // This host's store says nothing about a distribution.
    if probe_scope::current().is_some() {
        return false;
    }
    #[cfg(windows)]
    {
        crate::native_supervisor::usage::secrets::windows_credential_present(&format!(
            "{service}/{account}"
        ))
    }
    #[cfg(target_os = "macos")]
    {
        run_command_with_timeout(
            Path::new("/usr/bin/security"),
            &["find-generic-password", "-s", service, "-a", account],
            &BTreeMap::new(),
            None,
            Duration::from_secs(2),
        )
        .ok
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (service, account);
        false
    }
}

fn gemini_api_key_configured(env_key: bool, selected: Option<&str>, stored_key: bool) -> bool {
    env_key || (selected == Some("gemini-api-key") && stored_key)
}

fn evaluate_gemini_auth(extra: &BTreeMap<String, String>) -> (String, Option<Value>, bool) {
    let env_value = |key: &str| {
        extra
            .get(key)
            .cloned()
            .or_else(|| probe_scope::host_env(key))
            .filter(|value| !value.trim().is_empty())
    };
    let any_value = |keys: &[&str]| keys.iter().any(|key| env_value(key).is_some());
    let cli_home = env_value("GEMINI_CLI_HOME");
    let legacy_home = env_value("GEMINI_HOME");
    let home = user_home_dir();
    let config_dir =
        gemini_config_dir(cli_home.as_deref(), legacy_home.as_deref(), home.as_deref());
    let api_key = any_value(&["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    let service_acct = env_value("GOOGLE_APPLICATION_CREDENTIALS")
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| {
            !s.is_empty()
                && fs::metadata(probe_scope::host_path(s)).is_ok_and(|m| m.is_file() && m.len() > 0)
        });
    let vertex = any_value(&["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"]);
    let base_url = any_value(&["GOOGLE_GEMINI_BASE_URL"]);
    let cloud_config = env_value("CLOUDSDK_CONFIG")
        .filter(|s| !s.trim().is_empty())
        .map(|s| probe_scope::host_path(&s))
        .or_else(|| home.as_ref().map(|h| h.join(".config/gcloud")));
    let adc_present = cloud_config.is_some_and(|dir| {
        fs::metadata(dir.join("application_default_credentials.json"))
            .is_ok_and(|m| m.is_file() && m.len() > 0)
    });

    let mut oauth_present = false;
    let mut file_keychain_present = false;
    let mut active_email = None;
    let mut selected_type = None;
    if let Some(dir) = config_dir {
        file_keychain_present = fs::metadata(dir.join("gemini-credentials.json"))
            .is_ok_and(|m| m.is_file() && m.len() > 0);
        if let Ok(raw) = fs::read_to_string(dir.join("oauth_creds.json"))
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
        {
            oauth_present = val["access_token"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
                || val["refresh_token"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty());
        }
        if let Ok(raw) = fs::read_to_string(dir.join("google_accounts.json"))
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && let Some(e) = val["active"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            active_email = Some(e.to_owned());
        }
        if let Ok(raw) = fs::read_to_string(dir.join("settings.json"))
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && let Some(st) = val["security"]["auth"]["selectedType"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            selected_type = Some(st.to_owned());
        }
    }

    // A profile has a home of its own and keeps its login in a file there.
    let uses_os_store = !api_key
        && cli_home.is_none()
        && legacy_home.is_none()
        && env_value("GEMINI_FORCE_FILE_STORAGE").as_deref() != Some("true");
    let stored_key = file_keychain_present
        || (uses_os_store
            && selected_type.as_deref() == Some("gemini-api-key")
            && os_credential_present("gemini-cli-api-key", "default-api-key"));
    let os_login_present = cfg!(target_os = "macos")
        && uses_os_store
        && !oauth_present
        && !file_keychain_present
        && os_credential_present("gemini-cli-oauth", "main-account");
    let api_key_configured =
        gemini_api_key_configured(api_key, selected_type.as_deref(), stored_key);
    let cloud_state =
        gemini_cloud_auth_state(adc_present, vertex, selected_type.as_deref(), base_url);
    let method = |name: &str| Some(json!({ "authMethod": name }));
    let (auth_state, meta) = if api_key_configured {
        ("authenticated", method("API key"))
    } else if service_acct {
        ("authenticated", method("Service account"))
    } else if cloud_state == "authenticated" {
        ("authenticated", method("Vertex AI"))
    } else if let Some(email) = active_email {
        ("authenticated", Some(json!({ "authenticatedAs": email })))
    } else if oauth_present || file_keychain_present || os_login_present {
        ("authenticated", method("Google account"))
    } else {
        (cloud_state, None)
    };
    (auth_state.to_owned(), meta, api_key_configured)
}

fn reconcile_gemini_auth<'a>(
    local: &'a str,
    acp: &str,
    api_key_configured: bool,
    has_models: bool,
) -> &'a str {
    if acp == "missing" && !api_key_configured {
        "missing"
    } else if acp == "authenticated" && local == "missing" && has_models {
        "unknown"
    } else {
        local
    }
}

fn parse_gemini_models_list(output: &str) -> Vec<Value> {
    let mut models = Vec::new();
    for line in output.lines() {
        let Some(id) = line.split_whitespace().next() else {
            continue;
        };
        if !id.starts_with("gemini-")
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.'))
            || models.iter().any(|model: &Value| model["id"] == id)
        {
            continue;
        }
        models.push(make_model_option(
            id,
            &humanize_gemini_model_id(id),
            None,
            None,
        ));
    }
    models
}

pub fn probe_gemini(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let (mut auth_state, provider_metadata, api_key_configured) = evaluate_gemini_auth(&env);

    let mut caps = ProbedCapabilities {
        models: Vec::new(),
        modes: Some(Vec::new()),
        default_approval_policy: Some("never".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "never" })),
        utility_rank: Some(30),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };
    let mut auth_logout_supported = None;

    if let Some(exe) = bin {
        let opts = AcpProbeOptions {
            args: &["--acp", "--skip-trust"],
            env: env.clone(),
            timeout: Duration::from_secs(20),
            model_label_fn: Some(humanize_gemini_model_id),
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            auth_logout_supported = acp.auth_logout_supported.then_some(true);
            let has_models = !acp.models.is_empty();
            if !acp.models.is_empty() {
                caps.models = acp.models;
            }
            caps.sub_providers = acp.sub_providers;
            caps.model_sub_provider = acp.model_sub_provider;
            caps.efforts = acp.efforts;
            caps.default_effort = acp.default_effort;
            caps.model_efforts = acp.model_efforts;
            caps.model_default_efforts = acp.model_default_efforts;
            caps.thinking_models = acp.thinking_models;
            caps.fast_models = acp.fast_models;
            if !acp.modes.is_empty() {
                caps.modes = Some(acp.modes);
            }
            if !acp.approval_policies.is_empty() {
                caps.approval_policies = Some(acp.approval_policies);
            }
            if !acp.slash_commands.is_empty() {
                caps.slash_commands = Some(acp.slash_commands);
            }
            caps.supports_resume = Some(acp.supports_resume);

            let mut tokens_by_model = BTreeMap::new();
            for m in &caps.models {
                if let Some(id) = m["id"].as_str()
                    && let Some(t) = gemini_context_tokens(id)
                {
                    tokens_by_model.insert(id.to_owned(), t);
                }
            }
            if let Some((cs, mcs)) = build_context_size_capabilities(&tokens_by_model) {
                caps.context_sizes = Some(cs);
                caps.model_context_sizes = Some(mcs);
            }
            if acp.context_sizes.is_some() {
                caps.context_sizes = acp.context_sizes;
            }
            if acp.model_context_sizes.is_some() {
                caps.model_context_sizes = acp.model_context_sizes;
            }
            if let Some(ast) = acp.auth_state {
                auth_state =
                    reconcile_gemini_auth(&auth_state, &ast, api_key_configured, has_models)
                        .to_owned();
            }
        }
    }

    // Some CLI releases advertise only legacy models through ACP. Ask the
    // installed CLI for its catalog when ACP has no current Gemini models.
    let stale = !caps.models.iter().any(|m| {
        m["id"].as_str().is_some_and(|id| {
            id.starts_with("gemini-")
                && !id.starts_with("gemini-2.")
                && !id.starts_with("gemini-1.")
        })
    });
    if let Some(exe) = bin
        && auth_state == "authenticated"
        && stale
    {
        let out =
            run_command_with_timeout(exe, &["models", "list"], &env, None, Duration::from_secs(5));
        let models = if out.ok {
            parse_gemini_models_list(&out.stdout)
        } else {
            Vec::new()
        };
        if !models.is_empty() {
            caps.models = models;
        }
        let tokens = caps
            .models
            .iter()
            .filter_map(|m| {
                let id = m["id"].as_str()?;
                Some((id.to_owned(), gemini_context_tokens(id)?))
            })
            .collect();
        if let Some((cs, mcs)) = build_context_size_capabilities(&tokens) {
            caps.context_sizes = Some(cs);
            caps.model_context_sizes = Some(mcs);
        }
    }

    ProviderStatusOverlay {
        label: Some("Gemini".to_owned()),
        auth_state: Some(auth_state),
        auth_logout_supported,
        login_command: Some("gemini /auth".to_owned()),
        auth_methods: Some(vec![json!({
            "type": "terminal",
            "id": "gemini-terminal-login",
            "name": "Login",
            "args": ["/auth"],
        })]),
        provider_metadata,
        update: Some(json!({
            "npm": "@google/gemini-cli",
            "brew": "gemini-cli",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 2. Copilot ──────────────────────────────────────────────────────────────

/// The macOS npm package is only a loader. An incomplete optional install
/// must not shadow a working standalone CLI further along the search path.
#[cfg(target_os = "macos")]
pub(super) fn missing_copilot_platform_package(candidate: &Path) -> bool {
    let Ok(loader) = candidate.canonicalize() else {
        return false;
    };
    if !loader.ends_with("@github/copilot/npm-loader.js") {
        return false;
    }
    let Some(dir) = loader.parent() else {
        return false;
    };
    let platform = if cfg!(target_arch = "aarch64") {
        "@github/copilot-darwin-arm64"
    } else {
        "@github/copilot-darwin-x64"
    };
    let Some(package) = fs::read(dir.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
    else {
        return false;
    };
    package["name"] == "@github/copilot"
        && package["optionalDependencies"][platform].is_string()
        && !dir.ancestors().any(|root| {
            root.join("node_modules")
                .join(platform)
                .join("package.json")
                .is_file()
        })
}

fn read_copilot_usage_rate(meta: &Value) -> Option<String> {
    let raw = meta["copilotUsage"].as_str()?.trim();
    let lower = raw.to_ascii_lowercase();
    let num = lower.strip_suffix('x')?;
    if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit() || c == '.') {
        Some(raw.to_owned())
    } else {
        None
    }
}

// Some Copilot builds report Auto twice, both in configOptions and in
// availableModels. Preserve the first label and the provider's ordering.
fn unique_copilot_models(models: Vec<Value>) -> impl Iterator<Item = Value> {
    let mut seen = HashSet::new();
    models.into_iter().filter(move |model| {
        model["id"]
            .as_str()
            .is_some_and(|id| seen.insert(id.to_owned()))
    })
}

pub fn probe_copilot(
    bin: Option<&Path>,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let mut auth_state =
        if any_env_nonempty(&["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"], &env) {
            Some("authenticated".to_owned())
        } else if bin.is_some()
            && let Some(gh) = resolve_binary("gh")
        {
            let out = run_command_with_timeout(
                &gh,
                &["auth", "status"],
                &env,
                None,
                Duration::from_secs(4),
            );
            if out.ok {
                Some("authenticated".to_owned())
            } else {
                None
            }
        } else {
            None
        };

    let base_policies = vec![
        json!({ "id": "default", "label": "Default Approvals" }),
        json!({ "id": "never", "label": "Trusted" }),
    ];

    let mut caps = ProbedCapabilities {
        models: Vec::new(),
        replace_models: true,
        efforts: Some(vec![
            "low".to_owned(),
            "medium".to_owned(),
            "high".to_owned(),
            "xhigh".to_owned(),
        ]),
        default_effort: Some("high".to_owned()),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(base_policies.clone()),
        default_approval_policy: Some("never".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "never" })),
        requires_terminal_focus_before_input: Some(true),
        utility_rank: Some(90),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    let mut auth_methods = None;
    let mut auth_logout_supported = None;

    if let Some(exe) = bin {
        let opts = AcpProbeOptions {
            args: &["--acp", "--stdio"],
            env,
            timeout: Duration::from_secs(15),
            sweep_via_unstable_set_model: true,
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            if !acp.models.is_empty() {
                let fusion = version
                    .and_then(crate::native_supervisor::detection::binary::parse_semver_triplet)
                    .is_some_and(|v| v >= (1, 0, 125));
                caps.models = unique_copilot_models(acp.models)
                    .map(|mut m| {
                        // The CLI calls this route Copilot Fusion while ACP
                        // still requires the stable auto ID.
                        if fusion && m["id"] == "auto" && m["label"] == "Auto" {
                            m["label"] = json!("Copilot Fusion (Auto)");
                        }
                        if let Some(id) = m["id"].as_str()
                            && let Some(meta) = acp.model_metadata.get(id)
                            && let Some(rate) = read_copilot_usage_rate(meta)
                            && let Some(obj) = m.as_object_mut()
                        {
                            obj.insert("description".into(), Value::String(rate));
                        }
                        m
                    })
                    .collect();
            }
            if acp.efforts.is_some() {
                caps.efforts = acp.efforts;
            }
            if acp.default_effort.is_some() {
                caps.default_effort = acp.default_effort;
            }
            if acp.model_efforts.is_some() {
                caps.model_efforts = acp.model_efforts;
            }
            if acp.thinking_models.is_some() {
                caps.thinking_models = acp.thinking_models;
            }
            if !acp.modes.is_empty() {
                caps.modes = Some(acp.modes);
            }
            caps.approval_policies = Some(merge_policies(base_policies, &acp.approval_policies));
            if !acp.slash_commands.is_empty() {
                caps.slash_commands = Some(acp.slash_commands);
            }
            if !acp.auth_methods.is_empty() {
                let deduped = dedupe_acp_auth_methods(&acp.auth_methods);
                if !deduped.is_empty() {
                    auth_methods = Some(deduped);
                }
            }
            if acp.auth_logout_supported {
                auth_logout_supported = Some(true);
            }
            // ACP's authState (e.g. `auth_required` -> "missing") wins over
            // ambient `gh auth status` or env vars so signed-out state isn't masked.
            if let Some(acp_auth) = acp.auth_state {
                auth_state = Some(acp_auth);
            }
        }
    } else {
        auth_state = Some("missing".to_owned());
    }

    ProviderStatusOverlay {
        label: Some("GitHub Copilot".to_owned()),
        auth_state,
        login_command: Some("copilot login".to_owned()),
        auth_methods,
        auth_logout_supported,
        update: Some(json!({
            "builtIn": { "binary": "copilot", "args": ["update"] },
            "npm": "@github/copilot",
            "homebrewCask": "copilot-cli",
            "winget": "GitHub.Copilot",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 3. Qwen ─────────────────────────────────────────────────────────────────

const QWEN_DEFAULT_MODEL_ID: &str = "qwen3.8-flash";
const QWEN_RETIRED_PREVIEW_ID: &str = "qwen3.8-max-preview";

fn qwen_curated_label(id: &str) -> Option<&'static str> {
    match id {
        "coder-model" => Some("Coder Model"),
        "qwen4-max" => Some("Qwen4 Max"),
        "qwen3.8-max" => Some("Qwen3.8 Max"),
        "qwen3.8-flash" => Some("Qwen3.8 Flash"),
        "qwen3.7-max" => Some("Qwen3.7 Max"),
        "qwen3.7-plus" => Some("Qwen3.7 Plus"),
        "qwen3.6-flash" => Some("Qwen3.6 Flash"),
        "glm-5.2" => Some("GLM 5.2"),
        "deepseek-flash" => Some("DeepSeek Flash"),
        "deepseek-v4-pro" => Some("DeepSeek V4 Pro"),
        "deepseek-v4-flash-0731" => Some("DeepSeek V4 Flash 0731"),
        "qwen3.5-plus" => Some("Qwen3.5 Plus"),
        "qwen3.6-plus" => Some("Qwen3.6 Plus"),
        "glm-5" => Some("GLM 5"),
        "kimi-k2.5" => Some("Kimi K2.5"),
        "MiniMax-M2.5" => Some("MiniMax M2.5"),
        "qwen3-coder-plus" => Some("Qwen3 Coder Plus"),
        "qwen3-coder-next" => Some("Qwen3 Coder Next"),
        "qwen3-max-2026-01-23" => Some("Qwen3 Max 2026-01-23"),
        "glm-4.7" => Some("GLM 4.7"),
        _ => None,
    }
}

/// Opt in only adapters with verified ACP session selection support. The
/// callback maps advertised wire values to the same ids used during discovery.
pub(crate) fn session_model_id(provider: &str) -> Option<fn(&str) -> &str> {
    match provider {
        "qwen" => Some(|id| strip_qwen_provider_suffix(id).0),
        _ => None,
    }
}

fn strip_qwen_provider_suffix(id: &str) -> (&str, Option<&str>) {
    let (base, provider) = if let Some(base) = id.strip_suffix("(openai)") {
        (base, Some("openai"))
    } else if let Some(base) = id.strip_suffix("(qwen-oauth)") {
        (base, Some("qwen-oauth"))
    } else {
        (id, None)
    };
    // Keep saved selections stable while sending the native 1.0 selector back over ACP.
    let model = match base {
        "qfmodel" => "qwen3.8-flash",
        "qmodel_38max" => "qwen3.8-max",
        "qmodel_latest" => "qwen4-max",
        _ => base,
    };
    (model, provider)
}

fn strip_qwen_provider_tag(label: &str) -> (Option<&str>, &str) {
    let trimmed = label.trim();
    if let Some(rest) = trimmed.strip_prefix('[')
        && let Some(close) = rest.find(']')
    {
        let tag = rest[..close].trim();
        let after = rest[close + 1..].trim();
        return ((!tag.is_empty()).then_some(tag), after);
    }
    (None, trimmed)
}

pub fn normalize_qwen_probe_result(acp: &AcpProbeResult) -> ProbedCapabilities {
    let mut normalized_models: Vec<(Value, Option<(String, String)>)> = Vec::new();
    for m in &acp.models {
        let Some(raw_id) = m["id"].as_str() else {
            continue;
        };
        let (base_id, suffix) = strip_qwen_provider_suffix(raw_id);
        if base_id == QWEN_RETIRED_PREVIEW_ID {
            continue;
        }
        let raw_label = m["label"].as_str().unwrap_or(raw_id);
        let (tag, clean_raw) = strip_qwen_provider_tag(raw_label);
        let label = qwen_curated_label(base_id)
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if clean_raw.is_empty() || clean_raw == base_id {
                    humanize_model_id(base_id)
                } else {
                    clean_raw.to_owned()
                }
            });
        let prov_label = tag
            .map(|t| match t {
                "ModelStudio Coding Plan for Global/Intl" | "Token Plan Personal" => {
                    "Alibaba Token Plan".to_owned()
                }
                other => other.to_owned(),
            })
            .or_else(|| match suffix {
                Some("qwen-oauth") => Some("Qwen OAuth".to_owned()),
                Some("openai") => Some("OpenAI-compatible".to_owned()),
                _ => None,
            });
        let sub = prov_label.map(|pl| (sub_provider_slug(&pl), pl));
        let desc = m["description"].as_str();
        normalized_models.push((make_model_option(base_id, &label, desc, None), sub));
    }

    // A configured endpoint can advertise only its own models. Keep the
    // preferred model first when offered, but never invent a selector value.
    normalized_models.sort_by_key(|(model, _)| model["id"] != QWEN_DEFAULT_MODEL_ID);
    let mut seen_model_ids = HashSet::new();
    let mut models = Vec::new();
    for (m, _) in &normalized_models {
        if let Some(id) = m["id"].as_str()
            && seen_model_ids.insert(id.to_owned())
        {
            models.push(m.clone());
        }
    }

    let mut model_sub_provider = Map::new();
    let mut sub_by_model: HashMap<String, (String, String)> = HashMap::new();
    if seen_model_ids.contains(QWEN_DEFAULT_MODEL_ID) {
        sub_by_model.insert(
            QWEN_DEFAULT_MODEL_ID.to_owned(),
            (
                "alibaba-token-plan".to_owned(),
                "Alibaba Token Plan".to_owned(),
            ),
        );
        model_sub_provider.insert(
            QWEN_DEFAULT_MODEL_ID.to_owned(),
            Value::String("alibaba-token-plan".to_owned()),
        );
    }
    for (m, sub) in &normalized_models {
        if let (Some(id), Some((sid, slabel))) = (m["id"].as_str(), sub) {
            sub_by_model.insert(id.to_owned(), (sid.clone(), slabel.clone()));
            model_sub_provider.insert(id.to_owned(), Value::String(sid.clone()));
        }
    }
    let mut sub_providers = Vec::new();
    let mut seen_subs = HashSet::new();
    for m in &models {
        if let Some(id) = m["id"].as_str()
            && let Some((sid, slabel)) = sub_by_model.get(id)
            && seen_subs.insert(sid.clone())
        {
            sub_providers.push(json!({ "id": sid, "label": slabel }));
        }
    }

    let mut context_tokens = BTreeMap::new();
    for (raw_id, meta) in &acp.model_metadata {
        let (base_id, _) = strip_qwen_provider_suffix(raw_id);
        if base_id == QWEN_RETIRED_PREVIEW_ID {
            continue;
        }
        if let Some(limit) = meta["contextLimit"].as_u64().filter(|&n| n > 0) {
            context_tokens.insert(base_id.to_owned(), limit);
        }
    }
    let (context_sizes, model_context_sizes) =
        match build_context_size_capabilities(&context_tokens) {
            Some((cs, mcs)) => (Some(cs), Some(mcs)),
            None => (None, None),
        };

    let normalize_map = |src: Option<&Map<String, Value>>| -> Option<Map<String, Value>> {
        let src = src?;
        let mut out = Map::new();
        for (k, v) in src {
            let (base, _) = strip_qwen_provider_suffix(k);
            if base != QWEN_RETIRED_PREVIEW_ID {
                out.insert(base.to_owned(), v.clone());
            }
        }
        (!out.is_empty()).then_some(out)
    };
    let thinking_models = acp.thinking_models.as_ref().and_then(|list| {
        let set: BTreeSet<String> = list
            .iter()
            .map(|id| strip_qwen_provider_suffix(id).0.to_owned())
            .filter(|id| id != QWEN_RETIRED_PREVIEW_ID)
            .collect();
        (!set.is_empty()).then(|| set.into_iter().collect())
    });

    ProbedCapabilities {
        models,
        sub_providers: (!sub_providers.is_empty()).then_some(sub_providers),
        model_sub_provider: (!model_sub_provider.is_empty()).then_some(model_sub_provider),
        efforts: acp.efforts.clone(),
        default_effort: acp.default_effort.clone(),
        model_efforts: normalize_map(acp.model_efforts.as_ref()),
        model_default_efforts: normalize_map(acp.model_default_efforts.as_ref()),
        thinking_models,
        context_sizes,
        model_context_sizes,
        ..ProbedCapabilities::default()
    }
}

fn label_unrestricted_policy(mut policies: Vec<Value>, label: &str) -> Vec<Value> {
    for policy in &mut policies {
        if policy.get("id").and_then(Value::as_str) == Some("never")
            && let Some(object) = policy.as_object_mut()
        {
            object.insert("label".to_owned(), Value::String(label.to_owned()));
        }
    }
    policies
}

pub fn probe_qwen(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let mut auth_state = if any_env_nonempty(
        &[
            "BAILIAN_CODING_PLAN_API_KEY",
            "BAILIAN_TOKEN_PLAN_API_KEY",
            "ALIBABA_CODING_PLAN_API_KEY",
            "ALIBABA_QWEN_API_KEY",
            "DASHSCOPE_API_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
        ],
        &env,
    ) {
        Some("authenticated".to_owned())
    } else {
        None
    };

    let mut model_sub_provider_default = Map::new();
    model_sub_provider_default.insert(
        QWEN_DEFAULT_MODEL_ID.to_owned(),
        Value::String("alibaba-token-plan".to_owned()),
    );
    let mut caps = ProbedCapabilities {
        models: vec![make_model_option(
            QWEN_DEFAULT_MODEL_ID,
            "Qwen3.8 Flash",
            None,
            None,
        )],
        sub_providers: Some(vec![json!({
            "id": "alibaba-token-plan",
            "label": "Alibaba Token Plan",
        })]),
        model_sub_provider: Some(model_sub_provider_default),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "default", "label": "Ask Permissions" }),
            json!({ "id": "auto-edit", "label": "Auto-edit" }),
            json!({ "id": "auto", "label": "Auto" }),
            json!({ "id": "never", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("never".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "never" })),
        auto_approval: Some(json!({ "approvalPolicy": "auto" })),
        utility_rank: Some(35),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    if let Some(exe) = bin {
        let opts = AcpProbeOptions {
            args: &["--acp"],
            env,
            timeout: Duration::from_secs(20),
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            let norm = normalize_qwen_probe_result(&acp);
            if !norm.models.is_empty() {
                caps.models = norm.models;
                caps.sub_providers = norm.sub_providers;
                caps.model_sub_provider = norm.model_sub_provider;
            }
            if norm.efforts.is_some() {
                caps.efforts = norm.efforts;
            }
            if norm.default_effort.is_some() {
                caps.default_effort = norm.default_effort;
            }
            if norm.model_efforts.is_some() {
                caps.model_efforts = norm.model_efforts;
            }
            if norm.model_default_efforts.is_some() {
                caps.model_default_efforts = norm.model_default_efforts;
            }
            if norm.thinking_models.is_some() {
                caps.thinking_models = norm.thinking_models;
            }
            if norm.context_sizes.is_some() {
                caps.context_sizes = norm.context_sizes;
            }
            if norm.model_context_sizes.is_some() {
                caps.model_context_sizes = norm.model_context_sizes;
            }
            if !acp.modes.is_empty() {
                let mut m = vec!["agent".to_owned(), "plan".to_owned()];
                for pm in acp.modes {
                    if !m.contains(&pm) {
                        m.push(pm);
                    }
                }
                caps.modes = Some(m);
            }
            if !acp.approval_policies.is_empty() {
                caps.approval_policies =
                    Some(label_unrestricted_policy(acp.approval_policies, "YOLO"));
            }
            if !acp.slash_commands.is_empty() {
                caps.slash_commands = Some(acp.slash_commands);
            }
            if let Some(acp_auth) = acp.auth_state {
                auth_state = Some(acp_auth);
            }
        }
    } else {
        auth_state = Some("missing".to_owned());
    }
    let resolved_auth = auth_state.unwrap_or_else(|| "unknown".to_owned());

    ProviderStatusOverlay {
        auth_state: Some(resolved_auth),
        login_command: Some("qwen -i /auth".to_owned()),
        prefer_terminal_login: Some(true),
        auth_methods: Some(vec![json!({
            "id": "qwen-terminal-login",
            "name": "Login",
            "type": "terminal",
        })]),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 4. Qoder ────────────────────────────────────────────────────────────────

pub fn probe_qoder(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let auth_state = if bin.is_none() {
        "missing".to_owned()
    } else if any_env_nonempty(&["QODER_PERSONAL_ACCESS_TOKEN"], &env)
        || user_home_dir()
            .map(|h| h.join(".qoder/.auth/user").is_file())
            .unwrap_or(false)
    {
        "authenticated".to_owned()
    } else {
        "unknown".to_owned()
    };

    let mut caps = ProbedCapabilities {
        models: vec![make_model_option("auto", "Auto", None, None)],
        efforts: Some(vec![
            "none".to_owned(),
            "low".to_owned(),
            "medium".to_owned(),
            "high".to_owned(),
            "xhigh".to_owned(),
            "max".to_owned(),
        ]),
        default_effort: Some("medium".to_owned()),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "default", "label": "Default" }),
            json!({ "id": "acceptEdits", "label": "Accept Edits" }),
            json!({ "id": "bypassPermissions", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("bypassPermissions".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "bypassPermissions" })),
        auto_approval: Some(json!({ "approvalPolicy": "auto" })),
        utility_rank: Some(37),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    if let Some(exe) = bin {
        let opts = AcpProbeOptions {
            args: &["--acp"],
            env,
            timeout: Duration::from_secs(20),
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            if !acp.models.is_empty() {
                caps.models = acp.models;
            }
            if acp.efforts.is_some() {
                caps.efforts = acp.efforts;
            }
            if acp.default_effort.is_some() {
                caps.default_effort = acp.default_effort;
            }
            if acp.model_efforts.is_some() {
                caps.model_efforts = acp.model_efforts;
            }
            if acp.model_default_efforts.is_some() {
                caps.model_default_efforts = acp.model_default_efforts;
            }
            if acp.thinking_models.is_some() {
                caps.thinking_models = acp.thinking_models;
            }
            if !acp.modes.is_empty() {
                let mut modes = vec!["agent".to_owned(), "plan".to_owned()];
                for pm in acp.modes {
                    if !modes.contains(&pm) {
                        modes.push(pm);
                    }
                }
                caps.modes = Some(modes);
            }
            if !acp.approval_policies.is_empty() {
                let (def_pol, bypass) =
                    resolve_unrestricted_permission_config(&acp.approval_policies);
                if def_pol.is_some() {
                    caps.default_approval_policy = def_pol;
                    caps.bypass_permissions = bypass;
                }
                caps.approval_policies = Some(label_unrestricted_policy(
                    acp.approval_policies,
                    "Bypass Permissions",
                ));
            }
            if !acp.slash_commands.is_empty() {
                caps.slash_commands = Some(acp.slash_commands);
            }
        }
    }

    ProviderStatusOverlay {
        label: Some("Qoder".to_owned()),
        auth_state: Some(auth_state),
        login_command: Some("qodercli login".to_owned()),
        prefer_terminal_login: Some(true),
        auth_methods: Some(vec![json!({
            "id": "qoder-terminal-login",
            "name": "Login",
            "type": "terminal",
        })]),
        update: Some(json!({
            "builtIn": { "binary": "qodercli", "args": ["update"] },
            "npm": "@qoder-ai/qodercli",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 5. Grok Build ───────────────────────────────────────────────────────────

fn build_grok_provider_metadata(meta: Option<&Value>) -> Option<Value> {
    let m = meta?.as_object()?;
    let mut out = Map::new();
    if let Some(e) = m
        .get("email")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.insert("authenticatedAs".into(), Value::String(e.to_owned()));
    }
    if let Some(org) = m
        .get("team_name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.insert("organization".into(), Value::String(org.to_owned()));
    }
    if let Some(tier) = m
        .get("subscription_tier")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.insert("plan".into(), Value::String(capitalize_word(tier)));
    }
    if let Some(mode) = m
        .get("auth_mode")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let label = if mode.eq_ignore_ascii_case("oidc") {
            "OIDC".to_owned()
        } else {
            mode.to_owned()
        };
        out.insert("authMethod".into(), Value::String(label));
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

fn read_grok_local_auth(path: &Path) -> (String, Option<Value>) {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return ("missing".to_owned(), None);
        }
        Err(_) => return ("unknown".to_owned(), None),
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return ("unknown".to_owned(), None);
    };
    let Some(root) = value.as_object() else {
        return ("unknown".to_owned(), None);
    };
    let has_token = |obj: &Map<String, Value>| {
        [
            "access_token",
            "accessToken",
            "token",
            "api_key",
            "apiKey",
            "session_token",
            "jwt",
            "key",
        ]
        .iter()
        .any(|key| {
            obj.get(*key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
        })
    };
    if has_token(root) {
        return (
            "authenticated".to_owned(),
            build_grok_provider_metadata(Some(&value)),
        );
    }
    let mut accounts = root
        .values()
        .filter_map(Value::as_object)
        .filter(|obj| has_token(obj));
    let Some(account) = accounts.next() else {
        return ("missing".to_owned(), None);
    };
    let metadata = if accounts.next().is_none() {
        build_grok_provider_metadata(Some(&Value::Object(account.clone())))
    } else {
        None
    };
    ("authenticated".to_owned(), metadata)
}

fn extract_grok_thought_levels(meta: &Value) -> Option<(Vec<String>, Option<String>)> {
    let entries = meta.get("reasoningEfforts")?.as_array()?;
    let raw: Vec<String> = entries
        .iter()
        .filter_map(|entry| entry["id"].as_str().map(str::to_owned))
        .collect();
    let sorted = sort_efforts_canonical(&raw);
    let default = meta["reasoningEffort"]
        .as_str()
        .filter(|effort| sorted.iter().any(|s| s == effort))
        .or_else(|| {
            entries
                .iter()
                .find(|entry| entry["default"].as_bool() == Some(true))
                .and_then(|entry| entry["id"].as_str())
        })
        .map(str::to_owned);
    Some((sorted, default))
}

fn apply_grok_catalog(caps: &mut ProbedCapabilities, acp: &AcpProbeResult) {
    let ids: HashSet<&str> = acp.models.iter().filter_map(|m| m["id"].as_str()).collect();
    let mut folded = HashMap::new();
    for &id in &ids {
        if let Some(base) = id
            .strip_suffix("-build-fast")
            .filter(|base| ids.contains(base))
        {
            folded.insert(id, base);
        }
    }
    caps.models = acp
        .models
        .iter()
        .filter(|m| !m["id"].as_str().is_some_and(|id| folded.contains_key(id)))
        .cloned()
        .collect();
    let mut fast: Vec<String> = folded.values().map(|id| (*id).to_owned()).collect();
    fast.sort();
    fast.dedup();
    if !fast.is_empty() {
        caps.fast_models = Some(fast);
    }
    if let Some(thinking) = &acp.thinking_models {
        let mut thinking: Vec<String> = thinking
            .iter()
            .map(|id| folded.get(id.as_str()).map_or(id.as_str(), |base| base))
            .map(str::to_owned)
            .collect();
        thinking.sort();
        thinking.dedup();
        caps.thinking_models = Some(thinking);
    }
    let mut model_efforts = Map::new();
    let mut defaults = Map::new();
    let mut efforts = Vec::new();
    for model in &acp.models {
        let Some(id) = model["id"].as_str() else {
            continue;
        };
        let canonical_id = folded.get(id).copied().unwrap_or(id);
        if !acp.model_metadata.contains_key(id) {
            continue;
        }
        let raw: Vec<String> = acp
            .model_metadata
            .get(id)
            .and_then(|meta| meta.get("reasoningEfforts"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["id"].as_str().map(str::to_owned))
            .collect();
        let sorted = sort_efforts_canonical(&raw);
        let advertised = acp
            .model_metadata
            .get(id)
            .and_then(|meta| meta["reasoningEffort"].as_str())
            .filter(|effort| sorted.iter().any(|s| s == effort))
            .or_else(|| {
                acp.model_metadata
                    .get(id)
                    .and_then(|meta| meta["reasoningEfforts"].as_array())
                    .into_iter()
                    .flatten()
                    .find(|entry| entry["default"].as_bool() == Some(true))
                    .and_then(|entry| entry["id"].as_str())
            });
        if let Some(effort) = advertised {
            defaults
                .entry(canonical_id.to_owned())
                .or_insert_with(|| json!(effort));
            if caps.default_effort.is_none() {
                caps.default_effort = Some(effort.to_owned());
            }
        }
        if sorted.len() > efforts.len() {
            efforts = sorted.clone();
        }
        model_efforts
            .entry(canonical_id.to_owned())
            .or_insert_with(|| json!(sorted));
    }
    if !model_efforts.is_empty() {
        caps.model_efforts = Some(model_efforts);
    }
    if !defaults.is_empty() {
        caps.model_default_efforts = Some(defaults);
    }
    if !efforts.is_empty() {
        caps.efforts = Some(efforts);
    }
    if let Some((sizes, per_model)) =
        build_acp_context_capabilities(&acp.model_metadata, &["totalContextTokens"])
    {
        let mut remapped = Map::new();
        for model in &acp.models {
            let Some(id) = model["id"].as_str() else {
                continue;
            };
            let canonical_id = folded.get(id).copied().unwrap_or(id);
            if let Some(value) = per_model.get(id) {
                remapped
                    .entry(canonical_id.to_owned())
                    .or_insert_with(|| value.clone());
            }
        }
        caps.context_sizes = Some(sizes);
        caps.model_context_sizes = Some(remapped);
    }
}

const GROK_UNIFIED_RELEASES: &[&str] = &[
    "https://x.ai/cli/unified/latest",
    "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest",
];

const GROK_UNIFIED_WINDOWS_RELEASES: &[&str] = &[
    "https://x.ai/cli/unified/latest-windows",
    "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest-windows",
];

pub(crate) fn grok_release_urls(
    status: &Value,
    legacy: &'static [&'static str],
) -> Option<&'static [&'static str]> {
    // The Windows channel advances only after signed builds are available.
    let unified = if status["envKind"] == "windows" {
        GROK_UNIFIED_WINDOWS_RELEASES
    } else {
        GROK_UNIFIED_RELEASES
    };
    let cli = &status["runtimeVariants"]["acp"];
    let installed = cli["installed"]
        .as_bool()
        .or_else(|| status["installed"].as_bool())?;
    if !installed {
        return Some(unified);
    }
    let version = cli["version"]
        .as_str()
        .or_else(|| status["version"].as_str())?;
    let major = version
        .trim_start_matches('v')
        .split('.')
        .next()?
        .parse::<u32>()
        .ok()?;
    Some(if major >= 2 { unified } else { legacy })
}

// The unified CLI can reject a session despite a legacy CLI auth file.
fn grok_session_identity(
    local: (String, Option<Value>),
    session: Option<&str>,
) -> (String, Option<Value>) {
    match session {
        Some("missing") => ("missing".into(), None),
        Some("authenticated") => ("authenticated".into(), local.1),
        _ => local,
    }
}

pub fn probe_grok(
    bin: Option<&Path>,
    passive_startup: bool,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let mut env = instance_env.cloned().unwrap_or_default();
    for name in ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_AUTH_TOKEN"] {
        env.insert(name.into(), String::new());
    }
    let scoped_home = env.get("GROK_HOME").is_some_and(|v| !v.trim().is_empty());
    let env_value = |key: &str| {
        env.get(key).cloned().or_else(|| {
            if scoped_home {
                None
            } else {
                probe_scope::host_env(key)
            }
        })
    };
    let has_api_key = ["GROK_API_KEY", "XAI_API_KEY"]
        .iter()
        .any(|key| env_value(key).is_some_and(|v| !v.trim().is_empty()));
    let local_identity = if has_api_key {
        ("authenticated".to_owned(), None)
    } else {
        let path = env_value("GROK_AUTH_PATH")
            .filter(|s| !s.trim().is_empty())
            .map(|s| probe_scope::host_path(&s))
            .or_else(|| {
                env_value("GROK_HOME")
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| probe_scope::host_path(&s))
                    .or_else(|| user_home_dir().map(|h| h.join(".grok")))
                    .map(|home| home.join("auth.json"))
            });
        path.map_or_else(
            || ("unknown".to_owned(), None),
            |path| read_grok_local_auth(&path),
        )
    };

    let unified = version
        .and_then(|v| {
            v.trim_start_matches('v')
                .split('.')
                .next()?
                .parse::<u32>()
                .ok()
        })
        .is_some_and(|major| major >= 2);
    let probe = bin
        .filter(|_| !passive_startup && (local_identity.0 == "authenticated" || unified))
        .and_then(|exe| {
            let socket = crate::native_supervisor::providers::grok_profile::leader_socket(&env);
            let mut args = vec!["--no-auto-update", "agent", "stdio"];
            if let Some(path) = socket.as_deref() {
                args.splice(0..0, ["--leader-socket", path]);
            }
            let opts = AcpProbeOptions {
                args: &args,
                env: env.clone(),
                timeout: Duration::from_secs(20),
                authenticate_cached_token: true,
                extract_model_thought_levels_fn: Some(extract_grok_thought_levels),
                ..AcpProbeOptions::default()
            };
            probe_acp_capabilities(exe, &opts)
        });
    let (auth_state, provider_metadata) = grok_session_identity(
        local_identity,
        probe.as_ref().and_then(|p| p.auth_state.as_deref()),
    );
    // The CLI's own account report is newer than what its auth file holds.
    let provider_metadata = probe
        .as_ref()
        .filter(|_| auth_state == "authenticated")
        .and_then(|probe| build_grok_provider_metadata(probe.acp_meta.as_ref()))
        .or(provider_metadata);
    let mut caps = ProbedCapabilities {
        models: if auth_state == "authenticated" {
            [
                ("grok-4.7", "Grok 4.7"),
                ("grok-4.6", "Grok 4.6"),
                ("grok-4.5", "Grok 4.5"),
            ]
            .into_iter()
            .map(|(id, label)| make_model_option(id, label, None, None))
            .collect()
        } else {
            Vec::new()
        },
        modes: Some(vec!["agent".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "default", "label": "Default" }),
            json!({ "id": "bypassPermissions", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("bypassPermissions".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "bypassPermissions" })),
        utility_rank: Some(40),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };
    if !caps.models.is_empty() {
        caps.efforts = Some(
            ["low", "medium", "high", "xhigh"]
                .map(str::to_owned)
                .to_vec(),
        );
        caps.model_efforts = Some(Map::from_iter([
            (
                "grok-4.7".to_owned(),
                json!(["low", "medium", "high", "xhigh"]),
            ),
            (
                "grok-4.6".to_owned(),
                json!(["low", "medium", "high", "xhigh"]),
            ),
            ("grok-4.5".to_owned(), json!(["low", "medium", "high"])),
        ]));
    }
    if let Some(acp) = probe.filter(|_| auth_state == "authenticated") {
        if !acp.models.is_empty() {
            apply_grok_catalog(&mut caps, &acp);
            crate::native_supervisor::providers::grok_acp::remember_fast_models(
                caps.fast_models.clone().unwrap_or_default(),
            );
        }
        if !acp.slash_commands.is_empty() {
            caps.slash_commands = Some(acp.slash_commands);
        }
    }
    let mut term_cat = base_cap_json(&caps);
    term_cat["runtimeLabel"] = json!("CLI");
    // The browser sign-in returns to a port on the machine that opened it,
    // which a distribution does not receive, so it signs in with a device code.
    let login_command = if probe_scope::current().is_some() {
        "grok login --device-auth"
    } else {
        "grok login"
    };
    let mut gui_cat = base_cap_json(&caps);
    gui_cat["runtimeLabel"] = json!("ACP");
    gui_cat["presentationMode"] = json!("gui");
    gui_cat["presentationModes"] = json!(["gui"]);
    // The picker resolves the selected model through the ACP runtime slot.
    // The separate SDK has its own credentials and cannot inherit CLI auth.
    let mut acp = json!({
        "installed": bin.is_some(),
        "authState": auth_state,
        "authUsesProviderLogin": true,
        "presentationMode": "gui",
        "capabilities": gui_cat,
        "preferTerminalLogin": true,
        "loginCommand": login_command,
        "authLogoutSupported": true,
    });
    if let Some(v) = version {
        acp["version"] = json!(v);
    }
    if let Some(meta) = &provider_metadata {
        acp["providerMetadata"] = meta.clone();
    }
    caps.presentation_capabilities = Some(json!({
        "terminal": term_cat,
        "gui": gui_cat,
    }));

    ProviderStatusOverlay {
        label: Some("Grok Build".to_owned()),
        runtime_variants: Some(json!({"acp": acp})),
        presentation_auth_states: Some(json!({"terminal":auth_state, "gui":auth_state})),
        presentation_auth_uses_provider_login: Some(json!({"gui":true})),
        auth_state: Some(auth_state),
        login_command: Some(login_command.to_owned()),
        prefer_terminal_login: Some(true),
        auth_methods: Some(vec![json!({
            "id": "grok-terminal-login",
            "name": "Login",
            "type": "terminal",
        })]),
        auth_logout_supported: Some(true),
        provider_metadata,
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 6. Kimi Code ────────────────────────────────────────────────────────────

fn kimi_thought_level_choices(levels: &[String], model_id: &str) -> Vec<String> {
    if matches!(
        model_id,
        "kimi-for-coding-highspeed" | "kimi-code/kimi-for-coding-highspeed"
    ) {
        return vec!["on".to_owned()];
    }
    let real_tiers: Vec<String> = levels
        .iter()
        .filter(|l| l.as_str() != "on" && l.as_str() != "off")
        .cloned()
        .collect();
    if real_tiers.len() >= 2 {
        return sort_efforts_canonical(&real_tiers);
    }
    levels.to_vec()
}

fn has_kimi_oauth_token(kimi_home: &Path) -> bool {
    fs::read(kimi_home.join("credentials/kimi-code.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .is_some_and(|token| {
            ["access_token", "accessToken"]
                .iter()
                .any(|key| token[key].as_str().is_some_and(|value| !value.is_empty()))
        })
}

/// Whether `config.toml` holds a credential of its own. A managed sign-in
/// leaves an `api_key` placeholder and a storage reference behind after
/// sign-out; its token is checked in its own file.
fn has_kimi_credential(config: &str) -> bool {
    let Ok(config) = config.parse::<toml_edit::DocumentMut>() else {
        return false;
    };
    let Some(providers) = config
        .get("providers")
        .and_then(toml_edit::Item::as_table_like)
    else {
        return false;
    };
    providers.iter().any(|(_, provider)| {
        let set = |item: Option<&toml_edit::Item>| {
            item.and_then(toml_edit::Item::as_str)
                .is_some_and(|value| !value.is_empty())
        };
        let oauth = provider.get("oauth");
        let field = |name: &str| oauth.and_then(|oauth| oauth.get(name));
        let stored_elsewhere = field("storage").is_some() && field("key").is_some();
        ["access_token", "refresh_token", "id_token"]
            .iter()
            .any(|name| set(field(name)))
            || (!stored_elsewhere && set(provider.get("api_key")))
    })
}

pub fn probe_kimi(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let kimi_home = env
        .get("KIMI_CODE_HOME")
        .map(|s| probe_scope::host_path(s))
        .or_else(|| user_home_dir().map(|h| h.join(".kimi-code")));

    let file_authed = kimi_home.as_deref().is_some_and(|h| {
        has_kimi_oauth_token(h)
            || fs::read_to_string(h.join("config.toml")).is_ok_and(|t| has_kimi_credential(&t))
    });
    let mut auth_state =
        if any_env_nonempty(&["KIMI_API_KEY", "MOONSHOT_API_KEY"], &env) || file_authed {
            Some("authenticated".to_owned())
        } else {
            None
        };

    let gui_policies = vec![
        json!({ "id": "default", "label": "Default" }),
        json!({ "id": "never", "label": "Ask When Needed" }),
        json!({ "id": "auto", "label": "Trusted" }),
    ];
    let term_policies = vec![
        json!({ "id": "default", "label": "Default" }),
        json!({ "id": "yolo", "label": "Ask When Needed" }),
        json!({ "id": "auto", "label": "Trusted" }),
    ];

    let mut caps = ProbedCapabilities {
        models: Vec::new(),
        modes: Some(vec!["agent".to_owned(), "plan".to_owned()]),
        approval_policies: Some(term_policies),
        default_approval_policy: Some("auto".to_owned()),
        bypass_permissions: Some(json!({
            "approvalPolicy": "auto",
            "preferDeclaredApprovalPolicy": true,
        })),
        auto_approval: Some(json!({ "approvalPolicy": "yolo" })),
        utility_rank: Some(45),
        mcp_scope: Some(json!({ "terminal": "launch", "gui": "launch" })),
        ..ProbedCapabilities::default()
    };
    let mut auth_logout_supported = None;

    if let Some(exe) = bin {
        // A CLI without the ACP `logout` is signed out by removing this token.
        if kimi_home.as_deref().is_some_and(has_kimi_oauth_token) {
            auth_logout_supported = Some(true);
        }
        let opts = AcpProbeOptions {
            args: &["acp"],
            env,
            timeout: Duration::from_secs(20),
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            if acp.auth_logout_supported {
                auth_logout_supported = Some(true);
            }
            if !acp.models.is_empty() {
                caps.models = acp.models;
            }
            if let Some(ref raw_me) = acp.model_efforts {
                let mut norm_me = Map::new();
                let mut norm_mde = Map::new();
                let mut union = BTreeSet::new();
                for m in &caps.models {
                    let Some(mid) = m["id"].as_str() else {
                        continue;
                    };
                    let levels: Vec<String> = raw_me
                        .get(mid)
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect();
                    let tiers = kimi_thought_level_choices(&levels, mid);
                    for t in &tiers {
                        union.insert(t.clone());
                    }
                    let probed_def = acp
                        .model_default_efforts
                        .as_ref()
                        .and_then(|m| m.get(mid).and_then(Value::as_str));
                    let chosen_def = if tiers == ["on"] {
                        None
                    } else if probed_def.is_some_and(|d| tiers.iter().any(|t| t == d)) {
                        probed_def.map(str::to_owned)
                    } else if tiers.iter().any(|t| t == "high") {
                        Some("high".to_owned())
                    } else {
                        tiers.first().cloned()
                    };
                    if let Some(cd) = chosen_def {
                        norm_mde.insert(mid.to_owned(), Value::String(cd));
                    }
                    if !tiers.is_empty() {
                        norm_me.insert(
                            mid.to_owned(),
                            Value::Array(tiers.into_iter().map(Value::String).collect()),
                        );
                    }
                }
                let global_levels: Vec<String> = acp.efforts.as_deref().unwrap_or(&[]).to_vec();
                let mut filtered_effs: Vec<String> = global_levels
                    .into_iter()
                    .filter(|l| l != "on" && l != "off")
                    .collect();
                if filtered_effs.is_empty() {
                    filtered_effs = union
                        .into_iter()
                        .filter(|l| l != "on" && l != "off")
                        .collect();
                }
                let sorted_union = sort_efforts_canonical(&filtered_effs);
                caps.efforts = (!sorted_union.is_empty()).then_some(sorted_union);
                caps.default_effort = caps.efforts.as_ref().and_then(|e| {
                    if e.iter().any(|t| t == "high") {
                        Some("high".to_owned())
                    } else {
                        e.first().cloned()
                    }
                });
                caps.model_efforts = (!norm_me.is_empty()).then_some(norm_me);
                caps.model_default_efforts = (!norm_mde.is_empty()).then_some(norm_mde);
            }
            if acp.thinking_models.is_some() {
                caps.thinking_models = acp.thinking_models;
            }
            if let Some((cs, mcs)) =
                build_acp_context_capabilities(&acp.model_metadata, &["totalContextTokens"])
            {
                caps.context_sizes = Some(cs);
                caps.model_context_sizes = Some(mcs);
            }
            if !acp.slash_commands.is_empty() {
                caps.slash_commands = Some(acp.slash_commands);
            }
            if let Some(ast) = acp.auth_state {
                auth_state = Some(ast);
            }
        }
    }

    let mut gui_caps = caps.clone();
    gui_caps.modes = Some(Vec::new());
    gui_caps.approval_policies = Some(gui_policies);
    gui_caps.auto_approval = Some(json!({ "approvalPolicy": "never" }));
    caps.presentation_capabilities = Some(json!({ "gui": base_cap_json(&gui_caps) }));

    ProviderStatusOverlay {
        auth_state,
        auth_logout_supported,
        login_command: Some("kimi acp --login".to_owned()),
        prefer_terminal_login: Some(true),
        auth_methods: Some(vec![json!({
            "id": "kimi-terminal-login",
            "name": "Login",
            "type": "terminal",
        })]),
        update: Some(json!({
            "npm": "@moonshot-ai/kimi-code",
            "latestVersionUrls": ["https://code.kimi.com/kimi-code/latest"],
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 7. Factory Droid ────────────────────────────────────────────────────────

fn extract_factory_thought_levels(meta: &Value) -> Option<(Vec<String>, Option<String>)> {
    let f = meta.get("factory")?;
    let arr = f.get("supportedReasoningEfforts")?.as_array()?;
    let efforts: Vec<String> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    if efforts.is_empty() {
        return Some((Vec::new(), None));
    }
    let def = f
        .get("defaultReasoningEffort")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some((efforts, def))
}

fn shorten_factory_token_rate(desc: &str) -> Option<String> {
    let lower = desc.to_ascii_lowercase();
    if !lower.contains("factory token rate") {
        return None;
    }
    let tok = desc.split_whitespace().next()?;
    let num = tok.strip_suffix('x').or_else(|| tok.strip_suffix('X'))?;
    if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit() || c == '.') {
        Some(format!("{num}x"))
    } else {
        None
    }
}

/// Droid's long price note becomes the short rate, with the note on hover.
fn describe_factory_model(mut model: Value) -> Value {
    if let Some(desc) = model["description"].as_str().map(str::to_owned)
        && let Some(short) = shorten_factory_token_rate(&desc)
        && let Some(obj) = model.as_object_mut()
    {
        obj.insert("description".into(), Value::String(short));
        obj.insert("tooltipDescription".into(), Value::String(desc));
    }
    model
}

/// The registry's id for Droid: an instance under it is probed as Droid.
const FACTORY_REGISTRY_AGENT: &str = "factory-droid";

pub fn probe_factory(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let mut env = instance_env.cloned().unwrap_or_default();
    env.insert("DROID_DISABLE_AUTO_UPDATE".to_owned(), "true".to_owned());
    env.insert(
        "FACTORY_DROID_AUTO_UPDATE_ENABLED".to_owned(),
        "false".to_owned(),
    );

    let mut auth_state = if any_env_nonempty(&["FACTORY_API_KEY"], &env) {
        Some("authenticated".to_owned())
    } else {
        None
    };

    let mut caps = ProbedCapabilities {
        models: Vec::new(),
        modes: Some(vec!["agent".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "normal", "label": "Auto (Off)" }),
            json!({ "id": "spec", "label": "Spec Mode" }),
            json!({ "id": "auto-low", "label": "Auto (Low Risk)" }),
            json!({ "id": "auto-medium", "label": "Auto (Medium Risk)" }),
            json!({ "id": "auto-high", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("auto-high".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "auto-high" })),
        auto_approval: Some(json!({ "approvalPolicy": "auto-medium" })),
        live_input_mode: Some("server".to_owned()),
        presentation_mode: Some("gui".to_owned()),
        presentation_modes: Some(vec!["gui".to_owned()]),
        utility_rank: Some(100),
        mcp_scope: Some(json!({ "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    let mut auth_methods = None;
    let mut auth_logout_supported = None;

    if let Some(exe) = bin {
        let opts = AcpProbeOptions {
            args: &["exec", "--output-format", "acp"],
            env,
            timeout: Duration::from_secs(30),
            extract_model_thought_levels_fn: Some(extract_factory_thought_levels),
            preserve_empty_model_efforts: true,
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            if !acp.models.is_empty() {
                caps.models = acp.models.into_iter().map(describe_factory_model).collect();
            }
            if acp.efforts.is_some() {
                caps.efforts = acp.efforts;
            }
            if acp.default_effort.is_some() {
                caps.default_effort = acp.default_effort;
            }
            if acp.model_efforts.is_some() {
                caps.model_efforts = acp.model_efforts;
            }
            if acp.model_default_efforts.is_some() {
                caps.model_default_efforts = acp.model_default_efforts;
            }
            if acp.thinking_models.is_some() {
                caps.thinking_models = acp.thinking_models;
            }
            if !acp.modes.is_empty() {
                caps.modes = Some(acp.modes);
            }
            if !acp.approval_policies.is_empty() {
                caps.approval_policies = Some(acp.approval_policies);
            }
            if !acp.slash_commands.is_empty() {
                caps.slash_commands = Some(acp.slash_commands);
            }
            if !acp.auth_methods.is_empty() {
                auth_methods = Some(acp.auth_methods);
            }
            if acp.auth_logout_supported {
                auth_logout_supported = Some(true);
            }
            if auth_state.is_none() {
                auth_state = acp.auth_state;
            }
        }
    }

    ProviderStatusOverlay {
        auth_state,
        auth_methods,
        auth_logout_supported,
        update: Some(json!({
            "builtIn": { "binary": "droid", "args": ["update"] },
            "npm": "droid",
        })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 8. DeepSeek Harness ─────────────────────────────────────────────────────

const DEEPSEEK_ACCOUNT_FLASH: &str = r#"["deepseek-account","deepseek-flash"]"#;
const DEEPSEEK_OFFICIAL_FLASH: &str = r#"["deepseek-official","deepseek-flash"]"#;
const DEEPSEEK_OFFICIAL_V4_FLASH: &str = r#"["deepseek-official","deepseek-v4-flash"]"#;

fn format_deepseek_model_label(id: &str, raw_label: &str) -> String {
    let base = if raw_label.to_ascii_lowercase().starts_with("deepseek-") {
        humanize_model_id(raw_label)
    } else if raw_label.is_empty() || raw_label == id {
        humanize_model_id(id)
    } else {
        raw_label.to_owned()
    };
    if let Some(rest) = base.strip_prefix("Deepseek") {
        format!("DeepSeek{rest}")
    } else {
        base
    }
}

fn deepseek_credential_model(raw: &str) -> Option<&'static str> {
    let data = serde_saphyr::from_str::<Value>(raw).ok()?;
    if data["version"] != 1 {
        return None;
    }
    let nonempty = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    let account = &data["records"]["deepseek-account-platform/default"];
    if account["kind"] == "grant" && nonempty(&account["payload"]["token"]) {
        return Some(DEEPSEEK_ACCOUNT_FLASH);
    }
    data["refs"]
        .as_object()
        .is_some_and(|refs| refs.values().any(nonempty))
        .then_some(DEEPSEEK_OFFICIAL_FLASH)
}

fn deepseek_env_has_key(raw: &str) -> bool {
    dotenvy::from_read_iter(raw.as_bytes())
        .flatten()
        .filter(|(name, _)| name == "DEEPSEEK_API_KEY")
        .last()
        .is_some_and(|(_, key)| !key.trim().is_empty())
}

pub fn probe_deepseek(
    bin: Option<&Path>,
    _version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> ProviderStatusOverlay {
    let env = instance_env.cloned().unwrap_or_default();
    let dsh_home = env
        .get("DSH_HOME")
        .cloned()
        .or_else(|| probe_scope::host_env("DSH_HOME"))
        .filter(|s| !s.trim().is_empty())
        .map(|s| probe_scope::host_path(&s))
        .or_else(|| user_home_dir().map(|h| h.join(".dsh")));

    let credential_model = dsh_home.as_ref().and_then(|h| {
        let raw = fs::read_to_string(h.join(".credentials.yaml")).ok()?;
        deepseek_credential_model(&raw)
    });
    let api_key = any_env_nonempty(&["DEEPSEEK_API_KEY"], &env)
        || dsh_home.as_ref().is_some_and(|h| {
            fs::read_to_string(h.join(".env")).is_ok_and(|e| deepseek_env_has_key(&e))
        });
    let auth_state = if api_key || credential_model.is_some() {
        "authenticated".to_owned()
    } else {
        "unknown".to_owned()
    };

    let mut caps = ProbedCapabilities {
        models: vec![make_model_option(
            if api_key {
                DEEPSEEK_OFFICIAL_FLASH
            } else {
                credential_model.unwrap_or(DEEPSEEK_OFFICIAL_FLASH)
            },
            "DeepSeek V4.1 Flash",
            None,
            None,
        )],
        modes: Some(vec!["agent".to_owned()]),
        approval_policies: Some(vec![
            json!({ "id": "default", "label": "Default" }),
            json!({ "id": "auto-review", "label": "Auto Review" }),
            json!({ "id": "bypassPermissions", "label": "Trusted" }),
        ]),
        default_approval_policy: Some("bypassPermissions".to_owned()),
        bypass_permissions: Some(json!({ "approvalPolicy": "bypassPermissions" })),
        auto_approval: Some(json!({ "approvalPolicy": "auto-review" })),
        reads_image_attachments_from_host: Some(false),
        utility_rank: Some(49),
        live_input_mode: Some("server".to_owned()),
        presentation_mode: Some("gui".to_owned()),
        presentation_modes: Some(vec!["gui".to_owned()]),
        mcp_scope: Some(json!({ "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    if let Some(exe) = bin {
        let opts = AcpProbeOptions {
            args: &["acp"],
            env,
            timeout: Duration::from_secs(25),
            preserve_empty_model_efforts: true,
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            if !acp.models.is_empty() {
                let formatted: Vec<Value> = acp
                    .models
                    .into_iter()
                    .map(|mut m| {
                        let id = m["id"].as_str().unwrap_or("").to_owned();
                        let lbl = m["label"].as_str().unwrap_or("").to_owned();
                        let next_lbl = format_deepseek_model_label(&id, &lbl);
                        if let Some(obj) = m.as_object_mut() {
                            obj.insert("label".into(), Value::String(next_lbl));
                        }
                        m
                    })
                    .collect();

                let msp = acp.model_sub_provider.as_ref();
                let preferred_idx = formatted
                    .iter()
                    .position(|m| m["id"].as_str() == Some(DEEPSEEK_ACCOUNT_FLASH))
                    .or_else(|| {
                        formatted.iter().position(|m| {
                            m["id"].as_str().is_some_and(|id| {
                                msp.and_then(|map| map.get(id).and_then(Value::as_str))
                                    == Some("deepseek-account")
                            })
                        })
                    })
                    .or_else(|| {
                        formatted
                            .iter()
                            .position(|m| m["id"].as_str() == Some(DEEPSEEK_OFFICIAL_FLASH))
                    })
                    .or_else(|| {
                        formatted
                            .iter()
                            .position(|m| m["id"].as_str() != Some(DEEPSEEK_OFFICIAL_V4_FLASH))
                    })
                    .unwrap_or(0);

                let mut ordered = formatted;
                if preferred_idx > 0 {
                    let item = ordered.remove(preferred_idx);
                    ordered.insert(0, item);
                }
                caps.models = ordered;
            }
            caps.sub_providers = acp.sub_providers;
            caps.model_sub_provider = acp.model_sub_provider;
            caps.efforts = acp.efforts;
            caps.default_effort = acp.default_effort;
            caps.model_efforts = acp.model_efforts;
            caps.model_default_efforts = acp.model_default_efforts;
            caps.thinking_models = acp.thinking_models;
            caps.supports_resume = Some(acp.supports_resume);
        }
    }

    ProviderStatusOverlay {
        auth_state: Some(auth_state),
        login_command: Some("dsh web --port 0".to_owned()),
        prefer_terminal_login: Some(true),
        auth_methods: Some(vec![json!({
            "id": "deepseek-web-setup",
            "name": "Login",
            "type": "terminal",
        })]),
        update: Some(json!({ "npm": "@deepseek-ai/dsh" })),
        capabilities: caps,
        ..ProviderStatusOverlay::default()
    }
}

// ── 9. Generic ACP (`acp-generic:<id>`) ─────────────────────────────────────

fn apply_acp_registry_npx_args_override(agent_id: &str, args: &[String]) -> Vec<String> {
    if agent_id != FACTORY_REGISTRY_AGENT {
        return args.to_vec();
    }
    let mut out = args.to_vec();
    if let Some(pos) = out.iter().position(|a| a == "--output-format")
        && out.get(pos + 1).is_some_and(|v| v == "acp-daemon")
    {
        out[pos + 1] = "acp".to_owned();
    }
    out
}

fn is_acp_interactive_auth_method(method: &Value) -> bool {
    let t = method["type"].as_str();
    let has_vars = method.get("vars").is_some();
    matches!(t, Some("terminal" | "agent")) || (t.is_none() && !has_vars)
}

fn resolve_acp_generic_auth_state(
    instance: &ConfiguredAgentInstance,
    acp_auth_state: Option<&str>,
    auth_methods: &[Value],
) -> String {
    if instance.auth_mode.as_deref() == Some("envVar")
        && let Some(ref var) = instance.auth_env_var
    {
        return if any_env_nonempty(&[var.as_str()], &instance.env) {
            "authenticated".to_owned()
        } else {
            "missing".to_owned()
        };
    }
    if acp_auth_state == Some("missing") {
        return "missing".to_owned();
    }
    let has_interactive = auth_methods.iter().any(is_acp_interactive_auth_method);
    if acp_auth_state == Some("authenticated") && !has_interactive {
        return "authenticated".to_owned();
    }
    for method in auth_methods {
        if method["type"].as_str() != Some("env_var") {
            continue;
        }
        let vars = method["vars"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| v["optional"].as_bool() != Some(true))
            .filter_map(|v| v["name"].as_str())
            .collect::<Vec<_>>();
        if vars
            .iter()
            .any(|name| !any_env_nonempty(&[*name], &instance.env))
        {
            return "missing".to_owned();
        }
        if !vars.is_empty() {
            return "authenticated".to_owned();
        }
    }
    if instance.auth_acknowledged_native {
        return "authenticated".to_owned();
    }
    if acp_auth_state == Some("authenticated") {
        return "unknown".to_owned();
    }
    if has_interactive {
        return "missing".to_owned();
    }
    "unknown".to_owned()
}

pub fn probe_acp_generic_instance(instance: &ConfiguredAgentInstance, timeout: Duration) -> Value {
    let binary = instance.binary.as_deref().unwrap_or("");
    let resolved_bin = if binary.is_empty() {
        None
    } else {
        resolve_binary(binary)
    };
    let installed = resolved_bin.is_some();

    let fallback_models: Vec<Value> = instance
        .fallback_models
        .iter()
        .map(|m| make_model_option(m, m, None, None))
        .collect();
    let fallback_modes = if instance.fallback_modes.is_empty() {
        vec!["agent".to_owned()]
    } else {
        instance.fallback_modes.clone()
    };

    let mut caps = ProbedCapabilities {
        models: fallback_models.clone(),
        replace_models: true,
        modes: Some(fallback_modes),
        supports_resume: Some(false),
        supports_one_shot: Some(false),
        supports_direct_input: Some(true),
        live_input_mode: Some("server".to_owned()),
        presentation_mode: Some("gui".to_owned()),
        presentation_modes: Some(vec!["gui".to_owned()]),
        mcp_scope: Some(json!({ "gui": "launch" })),
        ..ProbedCapabilities::default()
    };

    let effective_args = if binary == "npx" {
        apply_acp_registry_npx_args_override(&instance.id, &instance.args)
    } else {
        instance.args.clone()
    };

    let mut acp_auth_state: Option<String> = None;
    let mut auth_methods: Vec<Value> = Vec::new();
    let mut auth_logout_supported = None;
    let mut session_established = false;

    if let Some(ref exe) = resolved_bin {
        let arg_refs: Vec<&str> = effective_args.iter().map(String::as_str).collect();
        let droid = instance.id == FACTORY_REGISTRY_AGENT;
        let opts = AcpProbeOptions {
            args: &arg_refs,
            env: instance.env.clone(),
            timeout,
            extract_model_thought_levels_fn: if droid {
                Some(extract_factory_thought_levels)
            } else {
                None
            },
            preserve_empty_model_efforts: droid,
            ..AcpProbeOptions::default()
        };
        if let Some(acp) = probe_acp_capabilities(exe, &opts) {
            caps.models = if acp.models.is_empty() {
                fallback_models
            } else if droid {
                acp.models.into_iter().map(describe_factory_model).collect()
            } else {
                acp.models
            };
            caps.sub_providers = acp.sub_providers;
            caps.model_sub_provider = acp.model_sub_provider;
            caps.efforts = acp.efforts;
            caps.default_effort = acp.default_effort;
            caps.model_efforts = acp.model_efforts;
            caps.model_default_efforts = acp.model_default_efforts;
            caps.thinking_models = acp.thinking_models;
            caps.fast_models = acp.fast_models;
            caps.context_sizes = acp.context_sizes;
            caps.model_context_sizes = acp.model_context_sizes;
            if !acp.modes.is_empty() {
                caps.modes = Some(acp.modes);
            }
            let mut pols = acp.approval_policies;
            let has_never = pols.iter().any(|p| p["id"].as_str() == Some("never"));
            let has_agent = caps
                .modes
                .as_ref()
                .is_some_and(|m| m.iter().any(|v| v == "agent"));
            let only_default =
                pols.is_empty() || (pols.len() == 1 && pols[0]["id"].as_str() == Some("default"));
            if !has_never && has_agent && only_default {
                pols = vec![
                    json!({ "id": "default", "label": "Supervised" }),
                    json!({ "id": "never", "label": "Trusted" }),
                ];
            }
            let (def_pol, bypass) = resolve_unrestricted_permission_config(&pols);
            caps.default_approval_policy = def_pol;
            caps.bypass_permissions = bypass;
            caps.approval_policies = Some(pols);
            if !acp.slash_commands.is_empty() {
                caps.slash_commands = Some(acp.slash_commands);
            }
            caps.supports_resume = Some(acp.supports_resume);
            if !acp.auth_methods.is_empty() {
                auth_methods = dedupe_acp_auth_methods(&acp.auth_methods);
            }
            if acp.auth_logout_supported {
                auth_logout_supported = Some(true);
            }
            acp_auth_state = acp.auth_state;
            session_established = acp.session_established;
        }
    }

    let auth_state = if !installed && instance.auth_mode.as_deref() != Some("envVar") {
        "missing".to_owned()
    } else {
        resolve_acp_generic_auth_state(instance, acp_auth_state.as_deref(), &auth_methods)
    };

    let login_command = auth_methods
        .iter()
        .find(|m| m["type"].as_str() == Some("terminal"))
        .and_then(|method| {
            if binary.is_empty() {
                return None;
            }
            let mut parts = vec![binary.to_owned()];
            parts.extend(effective_args.iter().cloned());
            if let Some(m_args) = method["args"].as_array() {
                parts.extend(m_args.iter().filter_map(Value::as_str).map(str::to_owned));
            }
            Some(parts.join(" "))
        });

    let mut env_auth_names = Vec::new();
    for m in &auth_methods {
        if m["type"].as_str() == Some("env_var")
            && let Some(name) = m["name"].as_str()
            && !env_auth_names.iter().any(|existing| existing == name)
        {
            env_auth_names.push(name.to_owned());
        }
    }

    let mut status = json!({
        "kind": instance.kind,
        "label": instance.label,
        "installed": installed,
        "authState": auth_state,
        "capabilities": base_cap_json(&caps),
        "envKind": if cfg!(windows) { "windows" } else { "posix" },
    });
    if let Some(ref icon) = instance.icon {
        status["icon"] = json!(icon);
    }
    if let Some(ver) = instance
        .command_version
        .as_ref()
        .or(instance.version.as_ref())
    {
        status["version"] = json!(ver);
    }
    if let Some(exe) = resolved_bin {
        status["executablePath"] = json!(exe.to_string_lossy());
    }
    if session_established {
        status["acpSessionEstablished"] = json!(true);
    }
    if let Some(login) = login_command {
        status["loginCommand"] = json!(login);
    }
    if !env_auth_names.is_empty() {
        status["providerMetadata"] = json!({ "authMethod": env_auth_names.join(", ") });
    }
    if !auth_methods.is_empty() {
        status["authMethods"] = Value::Array(auth_methods);
    }
    if let Some(logout) = auth_logout_supported {
        status["authLogoutSupported"] = json!(logout);
    }
    status
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    /// The entry lasts for this logon session at most and is removed again.
    #[cfg(windows)]
    #[test]
    fn a_key_in_windows_credential_manager_is_seen() {
        use windows::Win32::Security::Credentials::{
            CRED_PERSIST_SESSION, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredWriteW,
        };
        use windows::core::{HSTRING, PWSTR};

        let service = format!("poracode-test-{}", std::process::id());
        let target = HSTRING::from(format!("{service}/default-api-key"));
        assert!(!os_credential_present(&service, "default-api-key"));
        let mut secret = *b"fixture";
        let entry = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target.as_ptr().cast_mut()),
            CredentialBlobSize: secret.len() as u32,
            CredentialBlob: secret.as_mut_ptr(),
            Persist: CRED_PERSIST_SESSION,
            ..CREDENTIALW::default()
        };
        // SAFETY: `entry` and what it points to outlive the call, which only reads them.
        unsafe { CredWriteW(&raw const entry, 0) }.expect("write entry");
        let seen = os_credential_present(&service, "default-api-key");
        // SAFETY: `target` is NUL-terminated and outlives the call.
        unsafe { CredDeleteW(&target, CRED_TYPE_GENERIC, None) }.expect("remove entry");
        assert!(seen);
        assert!(!os_credential_present(&service, "default-api-key"));
    }

    #[test]
    fn gemini_names_the_way_it_is_signed_in() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = dir.path().join(".gemini");
        fs::create_dir_all(&config).expect("config dir");
        let home = dir.path().to_string_lossy().into_owned();
        let mut env = BTreeMap::from([
            ("GEMINI_CLI_HOME".to_owned(), home.clone()),
            ("CLOUDSDK_CONFIG".to_owned(), home),
        ]);
        for key in [
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "GOOGLE_CLOUD_PROJECT",
            "GOOGLE_CLOUD_LOCATION",
            "GOOGLE_GEMINI_BASE_URL",
        ] {
            env.insert(key.to_owned(), String::new());
        }
        let state = |env: &BTreeMap<String, String>| {
            let (state, meta, _) = evaluate_gemini_auth(env);
            (state, meta.unwrap_or_default())
        };
        assert_eq!(state(&env), ("missing".to_owned(), Value::Null));

        let write = |name: &str, text: &str| fs::write(config.join(name), text).expect(name);
        write("oauth_creds.json", r#"{"refresh_token":"fixture"}"#);
        assert_eq!(state(&env).1, json!({"authMethod":"Google account"}));
        write(
            "google_accounts.json",
            r#"{"active":"someone@example.com"}"#,
        );
        assert_eq!(state(&env).1["authenticatedAs"], "someone@example.com");

        // A key in use is not the account that is still on file.
        env.insert("GEMINI_API_KEY".to_owned(), "fixture".to_owned());
        assert_eq!(state(&env).1, json!({"authMethod":"API key"}));
        env.insert("GEMINI_API_KEY".to_owned(), String::new());
        write("gemini-credentials.json", "sealed");
        write(
            "settings.json",
            r#"{"security":{"auth":{"selectedType":"gemini-api-key"}}}"#,
        );
        assert_eq!(
            state(&env),
            ("authenticated".to_owned(), json!({"authMethod":"API key"}))
        );
    }

    #[test]
    fn copilot_repeated_auto_is_one_choice() {
        let models = vec![
            json!({"id":"auto","label":"Auto"}),
            json!({"id":"auto"}),
            json!({"id":"other"}),
        ];
        let unique: Vec<_> = unique_copilot_models(models).collect();
        assert_eq!(
            unique,
            vec![json!({"id":"auto","label":"Auto"}), json!({"id":"other"})]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn copilot_loader_requires_its_platform_package() -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("node_modules/@github/copilot");
        fs::create_dir_all(&dir)?;
        let loader = dir.join("npm-loader.js");
        fs::write(&loader, "")?;
        assert!(!missing_copilot_platform_package(&loader));
        fs::write(
            dir.join("package.json"),
            r#"{"name":"@github/copilot","optionalDependencies":{"@github/copilot-darwin-arm64":"1","@github/copilot-darwin-x64":"1"}}"#,
        )?;
        assert!(missing_copilot_platform_package(&loader));
        for arch in ["arm64", "x64"] {
            let native = root
                .path()
                .join(format!("node_modules/@github/copilot-darwin-{arch}"));
            fs::create_dir_all(&native)?;
            fs::write(native.join("package.json"), "{}")?;
        }
        assert!(!missing_copilot_platform_package(&loader));
        Ok(())
    }

    #[test]
    fn unrestricted_policy_labels_preserve_ids_and_other_options() {
        let policies = vec![
            json!({"id":"default","label":"Default"}),
            json!({"id":"never","label":"Trusted"}),
            json!({"id":"auto","label":"Auto"}),
        ];
        for label in ["YOLO", "Bypass Permissions"] {
            let labeled = label_unrestricted_policy(policies.clone(), label);
            assert_eq!(labeled[0], policies[0]);
            assert_eq!(labeled[1], json!({"id":"never","label":label}));
            assert_eq!(labeled[2], policies[2]);
        }
    }

    #[test]
    fn gemini_models_list_preserves_cli_ids_and_ignores_noise() {
        let models = parse_gemini_models_list(
            "Available models:\n  gemini-3.1-pro-preview-customtools (gemini-3.1-pro-preview)\n  gemini-3.5-flash-lite (gemini-3.5-flash-lite)\n  gemini-3.5-flash-lite (duplicate)\n  gemini-invalid/other\n",
        );
        assert_eq!(models.len(), 2);
        assert_eq!(models[0]["id"], "gemini-3.1-pro-preview-customtools");
        assert_eq!(models[1]["id"], "gemini-3.5-flash-lite");
    }

    #[test]
    fn gemini_api_key_requires_credential_evidence() {
        assert!(gemini_api_key_configured(true, None, false));
        assert!(gemini_api_key_configured(
            false,
            Some("gemini-api-key"),
            true
        ));
        assert!(!gemini_api_key_configured(
            false,
            Some("gemini-api-key"),
            false
        ));
        assert!(!gemini_api_key_configured(false, None, true));
        assert!(!gemini_api_key_configured(
            false,
            Some("oauth-personal"),
            true
        ));
    }

    #[test]
    fn gemini_config_home_uses_cli_root_and_legacy_directory() {
        let home = Path::new("home");
        assert_eq!(
            gemini_config_dir(Some("cli"), Some("legacy"), Some(home)),
            Some(Path::new("cli").join(".gemini"))
        );
        assert_eq!(
            gemini_config_dir(Some("  "), Some(" legacy "), Some(home)),
            Some(Path::new("legacy").to_path_buf())
        );
        assert_eq!(
            gemini_config_dir(None, None, Some(home)),
            Some(home.join(".gemini"))
        );
    }

    #[test]
    fn gemini_cloud_configuration_requires_adc() {
        assert_eq!(gemini_cloud_auth_state(false, true, None, false), "missing");
        assert_eq!(gemini_cloud_auth_state(false, false, None, true), "unknown");
        assert_eq!(
            gemini_cloud_auth_state(true, true, None, false),
            "authenticated"
        );
        assert_eq!(
            gemini_cloud_auth_state(true, false, Some("vertex-ai"), false),
            "authenticated"
        );
        assert_eq!(gemini_cloud_auth_state(true, false, None, false), "missing");
    }

    #[test]
    fn deepseek_requires_a_valid_key_reference_or_default_account_grant() {
        for invalid in [
            "version: 1\nrefs: {}",
            "version: 1\nrefs: [broken",
            "version: 1\nrefs: {key: 123}",
            "version: 2\nrefs: {key: future}",
            "version: 1\nrecords:\n  deepseek-account-platform/device:\n    kind: grant\n    payload: {token: device}",
        ] {
            assert!(deepseek_credential_model(invalid).is_none());
        }
        assert_eq!(
            deepseek_credential_model("version: 1\nrefs: {CUSTOM: fixture}"),
            Some(DEEPSEEK_OFFICIAL_FLASH)
        );
        assert_eq!(
            deepseek_credential_model(
                "version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n    payload: {token: fixture}"
            ),
            Some(DEEPSEEK_ACCOUNT_FLASH)
        );
        assert!(!deepseek_env_has_key("# DEEPSEEK_API_KEY=fixture"));
        assert!(!deepseek_env_has_key("DEEPSEEK_API_KEY=''"));
        assert!(deepseek_env_has_key("export DEEPSEEK_API_KEY='fixture'"));
    }

    #[test]
    fn factory_thought_levels_preserve_empty_array_and_shorten_rate() {
        let empty = json!({ "factory": { "supportedReasoningEfforts": [] } });
        assert_eq!(extract_factory_thought_levels(&empty), Some((vec![], None)));

        let populated = json!({
            "factory": {
                "supportedReasoningEfforts": ["low", "medium", "high"],
                "defaultReasoningEffort": "medium"
            }
        });
        assert_eq!(
            extract_factory_thought_levels(&populated),
            Some((
                vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()],
                Some("medium".to_owned())
            ))
        );
        assert_eq!(extract_factory_thought_levels(&json!({})), None);
        assert_eq!(
            shorten_factory_token_rate("0.5x Factory Token Rate"),
            Some("0.5x".to_owned())
        );
    }

    #[test]
    fn kimi_thought_level_choices_strip_on_off_except_highspeed() {
        let tiers = vec![
            "off".to_owned(),
            "on".to_owned(),
            "high".to_owned(),
            "low".to_owned(),
        ];
        assert_eq!(
            kimi_thought_level_choices(&tiers, "kimi-k2"),
            vec!["low".to_owned(), "high".to_owned()]
        );
        assert_eq!(
            kimi_thought_level_choices(&tiers, "kimi-for-coding-highspeed"),
            vec!["on".to_owned()]
        );
    }

    #[test]
    fn grok_catalog_folds_only_advertised_fast_siblings_and_sorts_efforts() {
        let mut probe = AcpProbeResult {
            models: vec![
                json!({"id": "grok-4.7", "label": "Grok 4.7"}),
                json!({"id": "grok-4.7-build-fast", "label": "Grok 4.7 Fast"}),
                json!({"id": "other-build-fast", "label": "Other Fast"}),
                json!({"id": "grok-4.6", "label": "Grok 4.6"}),
            ],
            thinking_models: Some(vec!["grok-4.7-build-fast".into(), "grok-4.7".into()]),
            ..AcpProbeResult::default()
        };
        probe.model_metadata.insert("grok-4.7".into(), json!({
            "reasoningEffort": "high",
            "reasoningEfforts": [{"id": "xhigh", "default": true}, {"id": "high"}, {"id": "low"}]
        }));
        let mut caps = ProbedCapabilities::default();
        apply_grok_catalog(&mut caps, &probe);
        assert_eq!(caps.models.len(), 3);
        assert_eq!(caps.models[1]["id"], "other-build-fast");
        assert_eq!(caps.fast_models, Some(vec!["grok-4.7".into()]));
        assert_eq!(caps.thinking_models, Some(vec!["grok-4.7".into()]));
        assert_eq!(
            caps.model_efforts.as_ref().unwrap()["grok-4.7"],
            json!(["low", "high", "xhigh"])
        );
        assert_eq!(caps.default_effort.as_deref(), Some("high"));
    }

    #[test]
    fn grok_fast_sibling_preserves_metadata_when_standard_has_none() {
        let mut probe = AcpProbeResult {
            models: vec![
                json!({"id": "grok-4.7"}),
                json!({"id": "grok-4.7-build-fast"}),
            ],
            ..AcpProbeResult::default()
        };
        probe.model_metadata.insert(
            "grok-4.7-build-fast".into(),
            json!({"reasoningEffort": "high", "reasoningEfforts": [{"id": "high"}]}),
        );
        let mut caps = ProbedCapabilities::default();
        apply_grok_catalog(&mut caps, &probe);
        assert_eq!(
            caps.model_efforts.as_ref().unwrap()["grok-4.7"],
            json!(["high"])
        );
        assert_eq!(
            caps.model_default_efforts.as_ref().unwrap()["grok-4.7"],
            json!("high")
        );
        assert!(extract_grok_thought_levels(&json!({})).is_none());
    }

    #[test]
    fn grok_rejected_session_overrides_stale_local_sign_in() {
        let local = (
            "authenticated".to_owned(),
            Some(json!({"authenticatedAs":"old"})),
        );
        assert_eq!(grok_session_identity(local.clone(), None), local);
        assert_eq!(
            grok_session_identity(local, Some("missing")),
            ("missing".to_owned(), None)
        );
        assert_eq!(
            grok_session_identity(("missing".into(), None), Some("authenticated")).0,
            "authenticated"
        );
    }

    #[test]
    fn grok_authenticated_catalog_is_available_without_launching_cli() {
        let dir = tempfile::tempdir().expect("temporary home");
        let mut env = BTreeMap::from([(
            "GROK_HOME".to_owned(),
            dir.path().to_string_lossy().into_owned(),
        )]);
        assert!(
            probe_grok(None, false, None, Some(&env))
                .capabilities
                .models
                .is_empty()
        );
        env.insert("GROK_API_KEY".to_owned(), "fixture-key".to_owned());
        let status = probe_grok(Some(&dir.path().join("grok")), true, None, Some(&env));
        assert_eq!(
            status.runtime_variants.expect("runtimes")["acp"]["installed"],
            true
        );
        let caps = status.capabilities;
        assert_eq!(
            caps.models
                .iter()
                .map(|m| m["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["grok-4.7", "grok-4.6", "grok-4.5"]
        );
        let presentations = caps.presentation_capabilities.expect("presentations");
        for surface in ["terminal", "gui"] {
            assert_eq!(presentations[surface]["models"], json!(caps.models));
            assert_eq!(presentations[surface]["modelEfforts"]["grok-4.7"][0], "low");
        }
    }

    #[test]
    fn grok_signs_in_with_a_device_code_inside_a_distribution() {
        let dir = tempfile::tempdir().expect("temporary home");
        let env = BTreeMap::from([(
            "GROK_HOME".to_owned(),
            dir.path().to_string_lossy().into_owned(),
        )]);
        let distro = std::sync::Arc::new(probe_scope::ProbeDistro {
            name: "fixture".to_owned(),
            env: BTreeMap::new(),
            home: dir.path().to_path_buf(),
        });
        let status =
            probe_scope::run_in(Some(distro), || probe_grok(None, false, None, Some(&env)));
        assert_eq!(
            status.login_command.as_deref(),
            Some("grok login --device-auth")
        );
        assert_eq!(
            status.runtime_variants.expect("runtimes")["acp"]["loginCommand"],
            "grok login --device-auth"
        );
    }

    #[test]
    fn grok_local_auth_reads_only_public_metadata() {
        let dir = tempfile::tempdir().expect("temporary home");
        let path = dir.path().join("auth.json");
        assert_eq!(read_grok_local_auth(&path).0, "missing");
        let env = BTreeMap::from([(
            "GROK_HOME".to_owned(),
            dir.path().to_string_lossy().into_owned(),
        )]);
        let status = probe_grok(None, false, None, Some(&env));
        assert_eq!(status.auth_state.as_deref(), Some("missing"));
        assert_eq!(status.login_command.as_deref(), Some("grok login"));
        assert_eq!(
            status.auth_methods.expect("manual login")[0]["type"],
            "terminal"
        );
        fs::write(&path, "{}").expect("empty auth");
        assert_eq!(read_grok_local_auth(&path).0, "missing");
        fs::write(&path, "{").expect("invalid auth");
        assert_eq!(read_grok_local_auth(&path).0, "unknown");
        fs::write(
            &path,
            r#"{"issuer::client":{"access_token":"fixture-token","email":"user@example.test","auth_mode":"oidc"}}"#,
        )
        .expect("fixture auth");
        let (state, metadata) = read_grok_local_auth(&path);
        assert_eq!(state, "authenticated");
        assert_eq!(
            metadata,
            Some(json!({"authenticatedAs":"user@example.test","authMethod":"OIDC"}))
        );
        assert!(
            !metadata
                .expect("metadata")
                .to_string()
                .contains("fixture-token")
        );
    }

    #[test]
    fn gemini_explicit_auth_required_overrides_stale_oauth_evidence() {
        assert_eq!(
            reconcile_gemini_auth("authenticated", "missing", false, true),
            "missing"
        );
        assert_eq!(
            reconcile_gemini_auth("authenticated", "missing", true, true),
            "authenticated"
        );
        assert_eq!(
            reconcile_gemini_auth("missing", "authenticated", false, true),
            "unknown"
        );
        assert_eq!(
            reconcile_gemini_auth("missing", "authenticated", false, false),
            "missing"
        );
        assert_eq!(
            reconcile_gemini_auth("authenticated", "authenticated", false, true),
            "authenticated"
        );
    }
    #[test]
    fn qwen_probe_only_offers_models_the_session_can_select() {
        let mut probe = AcpProbeResult {
            models: vec![json!({"id":"qwen3.8-flash(openai)"})],
            ..Default::default()
        };
        let caps = normalize_qwen_probe_result(&probe);
        assert_eq!(caps.models.len(), 1);
        assert_eq!(caps.models[0]["id"], "qwen3.8-flash");
        assert_eq!(caps.models[0]["label"], "Qwen3.8 Flash");
        probe.models.push(json!({"id":"qwen3.8-max(openai)"}));
        let caps = normalize_qwen_probe_result(&probe);
        assert_eq!(caps.models[0]["id"], QWEN_DEFAULT_MODEL_ID);
        assert_eq!(caps.models[1]["id"], "qwen3.8-max");

        assert_eq!(
            strip_qwen_provider_suffix("qfmodel(openai)"),
            ("qwen3.8-flash", Some("openai"))
        );
        assert_eq!(
            strip_qwen_provider_suffix("qmodel_latest(qwen-oauth)"),
            ("qwen4-max", Some("qwen-oauth"))
        );
        probe.models = vec![json!({"id":"qfmodel","label":"qfmodel"})];
        let caps = normalize_qwen_probe_result(&probe);
        assert_eq!(caps.models.len(), 1);
        assert_eq!(caps.models[0]["label"], "Qwen3.8 Flash");
        assert_eq!(
            caps.models[0]["id"],
            session_model_id("qwen").unwrap()("qfmodel")
        );
    }

    #[test]
    fn qwen_qoder_copilot_and_acp_generic_match_node_defaults_and_auth() {
        let qwen_uninstalled = probe_qwen(None, None, None);
        assert_eq!(qwen_uninstalled.auth_state.as_deref(), Some("missing"));
        assert_eq!(
            qwen_uninstalled.capabilities.sub_providers,
            Some(vec![json!({
                "id": "alibaba-token-plan",
                "label": "Alibaba Token Plan",
            })])
        );
        assert_eq!(
            qwen_uninstalled
                .capabilities
                .model_sub_provider
                .as_ref()
                .unwrap()
                .get(QWEN_DEFAULT_MODEL_ID),
            Some(&json!("alibaba-token-plan"))
        );

        let qoder_uninstalled = probe_qoder(None, None, None);
        assert_eq!(qoder_uninstalled.auth_state.as_deref(), Some("missing"));
        assert_eq!(qoder_uninstalled.capabilities.utility_rank, Some(37));

        let copilot_uninstalled = probe_copilot(None, None, None);
        assert_eq!(copilot_uninstalled.auth_state.as_deref(), Some("missing"));
        assert!(copilot_uninstalled.capabilities.replace_models);
        assert!(copilot_uninstalled.capabilities.models.is_empty());

        let deduped = dedupe_acp_auth_methods(&[
            json!({ "id": "m1", "name": "API Key", "type": "env_var", "vars": [{ "name": "FOO" }] }),
            json!({ "id": "m2", "name": "API Key" }),
            json!({
                "id": "m3",
                "name": "Terminal",
                "_meta": { "terminal-auth": { "args": ["login"] } }
            }),
        ]);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0]["type"], "env_var");
        assert_eq!(deduped[1]["type"], "terminal");
        assert_eq!(deduped[1]["args"], json!(["login"]));

        let inst_unack = ConfiguredAgentInstance {
            id: "cline".to_owned(),
            kind: "acp-generic:cline".to_owned(),
            driver: "acp-generic".to_owned(),
            label: "Cline".to_owned(),
            auth_acknowledged_native: false,
            ..ConfiguredAgentInstance::default()
        };
        assert_eq!(
            resolve_acp_generic_auth_state(
                &inst_unack,
                Some("authenticated"),
                &[json!({ "id": "t", "name": "Login", "type": "terminal" })],
            ),
            "unknown"
        );
        let inst_ack = ConfiguredAgentInstance {
            auth_acknowledged_native: true,
            ..inst_unack
        };
        assert_eq!(
            resolve_acp_generic_auth_state(
                &inst_ack,
                Some("authenticated"),
                &[json!({ "id": "t", "name": "Login", "type": "terminal" })],
            ),
            "authenticated"
        );
    }

    /// Probes read sign-in files from `home` alone, never from this account.
    fn with_home<T>(home: &Path, probe: impl FnOnce() -> T) -> T {
        let distro = probe_scope::ProbeDistro {
            name: "Ubuntu".to_owned(),
            env: BTreeMap::new(),
            home: home.to_path_buf(),
        };
        probe_scope::run_in(Some(std::sync::Arc::new(distro)), probe)
    }

    #[test]
    fn automatic_helper_ranks_do_not_depend_on_an_install() {
        let dir = tempfile::tempdir().expect("dir");
        with_home(dir.path(), || {
            for (kind, rank) in [
                ("kimi", 45),
                ("devin", 48),
                ("deepseek", 49),
                ("commandcode", 60),
                ("factory", 100),
            ] {
                let overlay =
                    super::super::probe_provider_runtime(kind, None, None, None).expect("probe");
                assert_eq!(overlay.capabilities.utility_rank, Some(rank), "{kind}");
            }
        });
    }

    #[test]
    fn kimi_offers_sign_out_for_a_saved_oauth_token() {
        let dir = tempfile::tempdir().expect("dir");
        let credentials = dir.path().join(".kimi-code/credentials");
        fs::create_dir_all(&credentials).expect("folder");
        let token = credentials.join("kimi-code.json");
        let missing = dir.path().join("kimi");
        let offered = |bin| with_home(dir.path(), || probe_kimi(bin, None, None));

        fs::write(&token, r#"{"refresh_token":"fixture"}"#).expect("token");
        assert_eq!(offered(Some(missing.as_path())).auth_logout_supported, None);
        fs::write(&token, r#"{"access_token":"fixture"}"#).expect("token");
        assert_eq!(
            offered(Some(missing.as_path())).auth_logout_supported,
            Some(true)
        );
        assert_eq!(offered(None).auth_logout_supported, None);
    }

    #[test]
    fn gemini_offers_sign_out_when_its_agent_advertises_it() {
        let dir = tempfile::tempdir().expect("dir");
        let replies = [
            r#"{"jsonrpc":"2.0","id":1,"result":{"agentCapabilities":{"auth":{"logout":{}}}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s"}}"#,
        ];
        #[cfg(windows)]
        let script = {
            let script = dir.path().join("gemini.cmd");
            let body = format!(
                "@echo off\r\nif not \"%1\"==\"--acp\" exit /b 1\r\nset /p request=\r\necho {}\r\n\
                 set /p request=\r\necho {}\r\nset /p request=\r\n",
                replies[0], replies[1]
            );
            fs::write(&script, body).expect("script");
            script
        };
        #[cfg(unix)]
        let script = {
            let script = dir.path().join("gemini");
            let body = format!(
                "#!/bin/sh\n[ \"$1\" = --acp ] || exit 1\nread -r request\nprintf '%s\\n' '{}'\n\
                 read -r request\nprintf '%s\\n' '{}'\nread -r request\n",
                replies[0], replies[1]
            );
            crate::test_script::write_executable(&script, &body);
            script
        };
        let home = dir.path().to_string_lossy().into_owned();
        let env: BTreeMap<String, String> = ["GEMINI_CLI_HOME", "CLOUDSDK_CONFIG", "HOME"]
            .map(|name| (name.to_owned(), home.clone()))
            .into();

        let overlay = probe_gemini(Some(&script), None, Some(&env));
        assert_eq!(overlay.auth_logout_supported, Some(true));
    }

    #[test]
    fn a_signed_out_kimi_config_is_not_a_credential() {
        let managed = "[providers.kimi]\napi_key = \"placeholder\"\noauth = { storage = \"file\", key = \"oauth/kimi-code\" }\n";
        for signed_out in [
            "",
            "api_key = \"top-level\"",
            "[providers.own]\napi_key = \"\"",
            "not toml = [",
            managed,
        ] {
            assert!(!has_kimi_credential(signed_out), "{signed_out}");
        }
        for signed_in in [
            "[providers.own]\napi_key = \"sk\"",
            "[providers.own.oauth]\nrefresh_token = \"token\"",
        ] {
            assert!(has_kimi_credential(signed_in), "{signed_in}");
        }
    }
}
