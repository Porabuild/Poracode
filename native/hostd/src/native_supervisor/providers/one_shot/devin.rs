use std::path::PathBuf;

use super::{OneShotCall, OneShotCommand, OneShotProvider, TitleModel};
use crate::native_supervisor::binary_exec::resolve_binary;
use crate::native_supervisor::detection::providers::{cli_providers, devin_models};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    variant_controls: true,
    title: Some(TitleModel {
        model: "swe-1-6-fast",
        effort: "",
    }),
    detached: true,
    retries_any_failure: true,
    ..OneShotProvider::command(Some("swe-1-6-fast"), command)
};

fn command(call: &OneShotCall<'_>) -> Result<OneShotCommand, String> {
    let model = model(call)?;
    Ok(OneShotCommand::new([
        "--respect-workspace-trust",
        "false",
        "--model",
        &model,
        "-p",
        call.prompt,
    ]))
}

/// Devin takes effort and Fast as part of the model id.
fn model(call: &OneShotCall<'_>) -> Result<String, String> {
    let fast = call.fast == Some(true);
    let picked = call.effort.is_some_and(|effort| effort != "default") || fast;
    if picked && !call.wsl && !devin_models::has_launch_catalog() {
        let binary = resolve_binary(call.command).unwrap_or_else(|| PathBuf::from(call.command));
        cli_providers::load_devin_catalog(&binary, call.env);
    }
    let variant = devin_models::launch_variant(
        call.model,
        devin_models::LaunchPick {
            effort: call.effort,
            fast: call.fast,
            ..devin_models::LaunchPick::default()
        },
    )?;
    Ok(variant.unwrap_or_else(|| call.model.to_owned()))
}
