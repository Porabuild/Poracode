use serde_json::{Value, json};

use super::{OneShotCall, OneShotCommand, OneShotLane, OneShotProvider, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    title: Some(TitleModel {
        model: r#"["deepseek-account","deepseek-flash"]"#,
        effort: "low",
    }),
    effort: true,
    retries_any_failure: true,
    ..OneShotProvider::command(None, command)
};

/// Denies every tool but, for a read-only workspace, reading inside it.
const POLICY: &str = include_str!("deepseek_policy.mjs");

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    // The model picker's value is a `["provider", "model"]` route.
    let route: Vec<String> = serde_json::from_str(call.model)
        .ok()
        .filter(|route: &Vec<String>| {
            route.len() == 2 && route.iter().all(|part| !part.trim().is_empty())
        })
        .ok_or_else(|| {
            "DeepSeek Harness requires a provider/model route from its model picker.".to_owned()
        })?;
    let mut model = json!({"provider": route[0], "model": route[1]});
    if let Some(effort) = call.effort {
        model["reasoningEffort"] = Value::from(effort);
    }
    // The headless profile ignores stored credentials; turn those services on
    // for this run only, without rewriting the user's profile.
    let patch = json!([
        {"id": "agent-default-model", "config": model},
        {"id": "session-title-llm", "disabled": true},
        {"id": "headless-runner", "inject": ["headlessStartup", "poracodeGenerationPolicy"]},
        {"id": "credentials", "disabled": false},
        {"id": "authorization", "disabled": false},
        {"id": "deepseek-account", "disabled": false},
        {"insert": [{
            "id": "poracode-generation-policy",
            "name": "./policy.mjs",
            "config": {"readOnlyWorkspace": call.lane == OneShotLane::ReadOnlyWorkspace},
        }]},
    ]);
    let staged = tempfile::tempdir().map_err(|error| error.to_string())?;
    let patch_path = staged.path().join("generation.yml");
    std::fs::write(&patch_path, patch.to_string()).map_err(|error| error.to_string())?;
    std::fs::write(staged.path().join("policy.mjs"), POLICY).map_err(|error| error.to_string())?;
    let patch_path = super::agent_path(&patch_path, call.wsl)?;
    let mut command = OneShotCommand::new(["--profile", "headless", "--patch", &patch_path, "-"]);
    command.stdin = call.prompt.to_owned();
    command
        .env
        .insert("DSH_PERMISSION_MODE".to_owned(), "read-only".to_owned());
    command.clean = Some(without_account_preamble);
    command.staged = Some(staged);
    Ok(command)
}

/// The harness writes account catalog diagnostics to stdout before the answer.
fn without_account_preamble(mut output: &str) -> &str {
    while let Some((line, rest)) = output.split_once('\n')
        && line.starts_with("[llm-deepseek-account] model listing from ")
    {
        output = rest;
    }
    output
}
