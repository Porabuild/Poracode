//! The settings an agent opens with once its profile is applied. Threads and
//! the children delegated from them resolve them the same way.

use super::launch::pin_model;
use super::*;

/// What was asked for, before the profile has its say.
pub(super) struct InstanceRequest<'a> {
    pub(super) instance: Option<AgentInstanceLaunch>,
    pub(super) plan: &'a RuntimeLaunchPlan,
    pub(super) thread_id: &'a str,
    pub(super) command_override: Option<String>,
    pub(super) args_override: Vec<String>,
    pub(super) collected_env: BTreeMap<String, String>,
    pub(super) payload_env: BTreeMap<String, String>,
    pub(super) saved_sdk_key: Option<BTreeMap<String, String>>,
}

pub(super) struct InstanceLaunch {
    pub(super) model: Option<String>,
    pub(super) command_override: Option<String>,
    pub(super) args_override: Vec<String>,
    pub(super) args_prefix: Vec<String>,
    pub(super) args_suffix: Vec<String>,
    pub(super) env: BTreeMap<String, String>,
    pub(super) sidecar_profile_env: Option<BTreeMap<String, String>>,
    pub(super) local_profile: Option<Value>,
    pub(super) local_claude: bool,
}

/// Apply the profile to `config` and collect what the agent is opened with.
pub(super) fn apply_instance(
    config: &mut Value,
    request: InstanceRequest<'_>,
) -> Result<InstanceLaunch, String> {
    let InstanceRequest {
        instance,
        plan,
        thread_id,
        mut command_override,
        mut args_override,
        collected_env: mut env,
        payload_env,
        saved_sdk_key,
    } = request;
    let mut model = config
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut profile_env = BTreeMap::new();
    let mut args_prefix = Vec::new();
    let mut args_suffix = Vec::new();
    let mut local_profile = None;
    let mut local_claude = false;
    let mut sidecar_profile_env = None;
    if let Some(inst) = instance {
        let support = inst.profile;
        args_prefix = support.args;
        args_suffix = support.runtime_args;
        if let Some(pinned) = support.model {
            pin_model(config, &pinned);
            model = Some(pinned);
        }
        if let Some(CodexProfileLaunch {
            env: resolved_env,
            args: profile_args,
            model: profile_model,
        }) = inst.codex
        {
            profile_env = resolved_env;
            if !profile_args.is_empty() {
                if args_override.is_empty() && inst.args.is_empty() {
                    args_override = vec![
                        "-c".into(),
                        "features.realtime_conversation=true".into(),
                        "-c".into(),
                        "features.goals=true".into(),
                        "app-server".into(),
                    ];
                } else if args_override.is_empty() {
                    args_override = inst.args.clone();
                }
                args_override.splice(0..0, profile_args);
            }
            if let Some(pinned_model) = profile_model {
                if let Some(object) = config.as_object_mut() {
                    for key in ["effort", "reasoningEffort", "fast", "contextSize"] {
                        object.remove(key);
                    }
                    if let Some(length) = inst
                        .codex_local
                        .as_ref()
                        .and_then(|route| route["contextLength"].as_u64())
                    {
                        let size = profile_context_size(length);
                        object.insert("contextSize".into(), json!(size));
                    }
                }
                config["model"] = json!(pinned_model);
                model = Some(pinned_model);
                local_profile = inst.codex_local.clone();
            }
        }
        if let Some(account) = super::launch_profile::plan_sidecar_account(plan) {
            // A profile borrowing another provider's SDK signs in only with
            // its own key, never with the saved or inherited one.
            let borrowed =
                super::super::providers::sidecar_provider_id(&plan.provider_id) != plan.provider_id;
            if borrowed && !inst.env.contains_key(account.key_env) {
                return Err(format!(
                    "This profile's SDK runtime requires a {}.",
                    account.key_env
                ));
            }
            if !inst.env.is_empty() {
                sidecar_profile_env = Some(inst.env.clone());
            }
        }
        if let Some(profile) = inst.claude {
            if let Some(pinned) = profile.model {
                local_claude = true;
                model = Some(pinned.clone());
                config["model"] = json!(pinned);
                if let Some(fields) = config.as_object_mut() {
                    for key in ["effort", "reasoningEffort", "fast"] {
                        fields.remove(key);
                    }
                }
                if let Some(length) = profile.context_length {
                    config["contextSize"] = json!(profile_context_size(length));
                }
            }
            profile_env = profile.env;
            if plan.lane == RuntimeLane::NodeSidecar {
                sidecar_profile_env = Some(profile_env.clone());
            }
        }
        if command_override.is_none() {
            command_override = inst.binary;
        }
        if args_override.is_empty() && !inst.args.is_empty() {
            args_override = inst.args;
        }
        env.extend(inst.env);
        profile_env.extend(support.env);
    }
    sidecar_profile_env = sidecar_profile_env.or(saved_sdk_key);
    env.extend(payload_env);
    for (key, value) in profile_env {
        env.retain(|existing, _| !existing.eq_ignore_ascii_case(&key));
        env.insert(key, value);
    }
    env.insert("PORACODE_THREAD_ID".to_owned(), thread_id.to_owned());
    Ok(InstanceLaunch {
        model,
        command_override,
        args_override,
        args_prefix,
        args_suffix,
        env,
        sidecar_profile_env,
        local_profile,
        local_claude,
    })
}
