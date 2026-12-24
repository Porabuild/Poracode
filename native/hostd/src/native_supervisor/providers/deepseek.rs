//! DeepSeek launch policy and settings.

use super::acp_modes::{ModeProfile, Posture, STANDARD};
use super::*;

/// A thread that states no approval policy is Trusted, the default this agent
/// declares. A stated policy is taken as it is.
pub(super) const MODES: ModeProfile = ModeProfile {
    resolve: |posture, available| (STANDARD.resolve)(&trusted_unless_stated(posture), available),
    host_approves: |posture, available| {
        (STANDARD.host_approves)(&trusted_unless_stated(posture), available)
    },
};

fn trusted_unless_stated<'a>(posture: &Posture<'a>) -> Posture<'a> {
    Posture {
        policy: posture.policy.or(Some("bypassPermissions")),
        ..*posture
    }
}

pub(super) const DEEPSEEK_SESSION_POLICY: &str = r#"import { readFileSync } from "node:fs";
export const name = "poracode-session-policy";
export const inject = ["agents", "sandboxPolicy", "approval", "permissionPresets"];
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function apply(ctx, config) {
  const directory = new URL(config.sessionPolicyDir, import.meta.url);
  // One pooled process hosts several Poracode threads; each writes the policy
  // of its own session, keyed by the native session id.
  const readPolicy = (session) => {
    const id = session.header.id;
    if (typeof id !== "string" || !SESSION_ID.test(id))
      throw new Error("Poracode session policy: invalid session id");
    try {
      return JSON.parse(readFileSync(new URL("session-" + id + ".json", directory), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    }
  };
  const applyPolicy = (session, required) => {
    if (session.header.origin === "subagent" || session.header.parentSession !== undefined) return;
    const policy = readPolicy(session);
    if (policy === undefined) {
      if (required) throw new Error("Poracode session policy: no policy for session " + session.header.id);
      return;
    }
    const { sandboxMode, autoReview } = policy;
    if (autoReview) {
      ctx.permissionPresets.set(session, "auto");
      return;
    }
    if (ctx.permissionPresets.current(session) === "auto")
      ctx.permissionPresets.set(session, sandboxMode);
    if (ctx.sandboxPolicy.resolve({ session }).mode !== sandboxMode)
      session.append("sandbox/mode", { mode: sandboxMode });
    // Route every approval through ACP so Poracode's current policy decides.
    if (ctx.approval.effectivePolicy(session) !== "ask")
      session.append("approval/policy", { policy: "ask" });
  };
  // A new session's id reaches Poracode only when session/new returns, so its
  // policy can land after creation; nothing runs before the first prompt.
  ctx.on("agent/created", ({ agent }) => {
    applyPolicy(agent.session, false);
  });
  // Input is claimed outside session-event publication, before prompt assembly.
  ctx.on("agent/inbox/claimed", ({ agent }) => {
    applyPolicy(agent.session, false);
  });
  // The awaited hook fails the step closed when the policy is missing or unreadable.
  ctx.on("agent/pre-step", ({ agent }, next) => {
    applyPolicy(agent.session, true);
    return next();
  });
  ctx.provide("poracodeSessionPolicy", { ready: true });
}
"#;

pub(super) fn deepseek_setting_patches(
    settings: &Value,
    windows: bool,
    patch: &mut Vec<Value>,
    inserts: &mut Vec<Value>,
) {
    let enabled = |key: &str| settings[key].as_bool() == Some(true);
    let choice = |key: &str, allowed: &[&str]| {
        settings[key]
            .as_str()
            .map(str::trim)
            .filter(|value| allowed.contains(value))
            .map(str::to_owned)
    };
    let number = |key: &str, min: u64, max: u64| {
        let value = settings[key].as_str()?.trim();
        if value.is_empty() || !value.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        value
            .parse::<u64>()
            .ok()
            .filter(|n| (min..=max).contains(n))
    };
    let parallel = number("maxParallelToolCalls", 1, 64);
    if enabled("codeMode") {
        patch.push(json!({"id":"tool-executor-native","disabled":true}));
        let mut ptc = json!({"id":"tool-executor-ptc","disabled":false});
        if let Some(n) = parallel {
            ptc["config"] = json!({"maxParallelSubCalls":n});
        }
        patch.push(ptc);
    }
    if enabled("applyPatch") {
        patch.push(json!({"id":"tool-fs","config":{"applyPatch":true}}));
    }
    if enabled("readBeforeEdit") {
        patch.push(json!({"id":"fs-observation-policy","disabled":false}));
    }
    if enabled("subagentInterrupt") {
        patch.push(json!({"id":"tool-subagent-control","config":{"interrupt":true}}));
    }
    let search = choice(
        "webSearchProvider",
        &["deepseek-search-api", "deepseek-official"],
    );
    let fetch = choice("webFetchProvider", &["http", "deepseek-fetch-api"]).filter(|v| v != "http");
    let billing = choice("webBilling", &["auto", "account", "api-key"]).filter(|v| v != "auto");
    if search.is_some() || fetch.is_some() {
        let mut config = json!({"fetchProvider":fetch.as_deref().unwrap_or("http")});
        if let Some(search) = search {
            config["searchProvider"] = json!(search);
        }
        patch.push(json!({"id":"web","config":config}));
    }
    let count = number("webSearchCount", 1, 50);
    if billing.is_some() || count.is_some() {
        let mut config = json!({});
        if let Some(billing) = billing {
            config["searchBilling"] = json!(billing);
            config["fetchBilling"] = json!(billing);
        }
        if let Some(count) = count {
            config["count"] = json!(count);
        }
        patch.push(json!({"id":"web-deepseek-api","config":config}));
    }
    let depth = number("maxSubagentDepth", 0, 16);
    let active = number("maxActiveSubagents", 1, 64);
    if depth.is_some() || active.is_some() {
        let mut config = json!({});
        if let Some(depth) = depth {
            config["maxDepth"] = json!(depth);
        }
        if let Some(active) = active {
            config["maxActiveSubagents"] = json!(active);
        }
        patch.push(json!({"id":"subagent","config":config}));
    }
    if let Some(parallel) = parallel {
        patch.push(
            json!({"id":"agent-loop","config":{"agents":[],"maxParallelToolCalls":parallel}}),
        );
    }
    if let Some(timeout) = number("shellTimeoutSeconds", 5, 600) {
        patch.push(json!({"id":if windows { "pwsh-sandbox" } else { "bash-sandbox" },"config":{"timeoutMs":timeout * 1000}}));
    }
    if enabled("sessionSearch") {
        inserts.push(json!({"id":"optional-session-search","name":"cordis:group","group":true,"isolate":{"sessionQuery":true},"config":[
            {"id":"optional-session-query-sqlite","name":"@deepseek-ai/dsh-session-query-sqlite","config":{"path":":memory:","openAt":"first-search"}},
            {"id":"optional-tool-session-query","name":"@deepseek-ai/dsh-tool-session-query"}]}));
    }
    if enabled("ralphLoop") {
        inserts.push(json!({"id":"optional-ralph","name":"cordis:group","group":true,"isolate":{"workflowEngine":true},"config":[
            {"id":"optional-ralph-workflow","name":"@deepseek-ai/dsh-workflow-ptc","config":{"provider":"spawn"}},
            {"id":"tool-ralph","name":"@deepseek-ai/dsh-tool-ralph","config":{"subagentProvider":"spawn","maxRounds":64}}]}));
    }
    if enabled("officeTools") {
        inserts.extend([json!({"id":"office-kit","name":"@deepseek-ai/dsh-office-kit"}),
            json!({"id":"skill-office","name":"@deepseek-ai/dsh-skill-office","config":{"pythonEnvironment":"user"}}),
            json!({"id":"tool-office","name":"@deepseek-ai/dsh-tool-office"})]);
    }
}

pub(super) fn stage_deepseek_policy(
    args: &mut Vec<String>,
    settings: &Value,
    windows: bool,
) -> Result<tempfile::TempDir, String> {
    if args
        .iter()
        .any(|arg| arg == "--patch" || arg.starts_with("--patch="))
    {
        return Err("DeepSeek session policy cannot be enforced with a custom patch.".to_owned());
    }
    let dir = tempfile::tempdir().map_err(|err| err.to_string())?;
    std::fs::write(dir.path().join("policy.mjs"), DEEPSEEK_SESSION_POLICY)
        .map_err(|err| err.to_string())?;
    let mut patch = vec![
        json!({"id":"acp","inject":["acpAppStartup","poracodeSessionPolicy"]}),
        json!({"id":"session-telemetry-otel","config":{"mode":"DISABLED"}}),
    ];
    let mut inserts = vec![
        json!({"id":"auto-review","name":"@deepseek-ai/dsh-experimental-auto-review"}),
        json!({"id":"time-context","name":"@deepseek-ai/dsh-time-context"}),
        json!({"id":"poracode-session-policy","name":"./policy.mjs","config":{"sessionPolicyDir":"./"}}),
    ];
    deepseek_setting_patches(settings, windows, &mut patch, &mut inserts);
    if settings["uploadSessionLog"].as_bool() == Some(false) {
        patch.push(json!({"id":"session-log-deepseek","config":{"enabled":false}}));
    }
    patch.push(json!({"insert":inserts}));
    let path = dir.path().join("permissions.json");
    std::fs::write(
        &path,
        serde_json::to_vec(&patch).map_err(|err| err.to_string())?,
    )
    .map_err(|err| err.to_string())?;
    let path = path
        .to_str()
        .ok_or_else(|| "DeepSeek patch path is not valid UTF-8.".to_owned())?;
    args.extend(["--patch".to_owned(), path.to_owned()]);
    Ok(dir)
}

pub(super) fn write_deepseek_policy(
    dir: &std::path::Path,
    session: &str,
    approval: Option<&str>,
    home: bool,
) -> Result<(), String> {
    if session.is_empty()
        || session.len() > 128
        || !session.as_bytes()[0].is_ascii_alphanumeric()
        || !session
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
    {
        return Err("Invalid DeepSeek session id.".to_owned());
    }
    let bypass = home || matches!(approval, None | Some("never" | "bypassPermissions"));
    let auto_review = !bypass && approval == Some("auto-review");
    let policy = json!({"sandboxMode":if bypass || auto_review { "danger-full-access" } else { "workspace-write" }, "autoReview":auto_review});
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|err| err.to_string())?;
    file.write_all(policy.to_string().as_bytes())
        .map_err(|err| err.to_string())?;
    file.persist(dir.join(format!("session-{session}.json")))
        .map_err(|err| err.to_string())?;
    Ok(())
}

pub(in crate::native_supervisor) fn deepseek_home_location(location: &Value) -> bool {
    let path = if location["kind"] == "wsl" {
        &location["linuxPath"]
    } else {
        &location["path"]
    };
    home_directory(path.as_str().unwrap_or(""), location["kind"] == "windows")
}
