//! Which saved Grok Build selections may start again
//! (`shared/agents/grok/runtimeSelection.ts`). Saved threads are renamed to this
//! provider and marked when they are read; nothing here rewrites them.

use serde_json::Value;

use super::runtime_selection::RuntimeSelectionPolicy;

/// A session of a runtime that no longer exists.
const RETIRED: &str = "retired";
/// Saved history whose session reference was never recorded.
const HISTORY_WITHOUT_SESSION: &str = "history-without-session";

fn owns(kind: &str) -> bool {
    kind == "grok" || kind.starts_with("grok:")
}

fn saved_refusal(config: &Value) -> Option<&'static str> {
    match config["runtimeVariant"].as_str()? {
        HISTORY_WITHOUT_SESSION => Some(
            "This Cursor thread has saved history without a session reference. Start a new Grok Build thread.",
        ),
        RETIRED => Some(
            "This session belongs to the retired Cursor CLI or ACP runtime and cannot be resumed.",
        ),
        _ => None,
    }
}

fn launch_refusal(config: &Value, presentation: Option<&str>) -> Option<&'static str> {
    if let Some(refusal) = saved_refusal(config) {
        return Some(refusal);
    }
    let variant = config.get("runtimeVariant").filter(|v| !v.is_null())?;
    match variant.as_str() {
        Some("sdk") if presentation == Some("terminal") => {
            Some("Grok Build SDK only supports Chat. Use Grok Build CLI for new terminal threads.")
        }
        Some("cli" | "acp" | "sdk") => None,
        _ => Some("The selected Grok Build runtime is unavailable."),
    }
}

pub(super) const POLICY: RuntimeSelectionPolicy = RuntimeSelectionPolicy {
    owns,
    saved_refusal,
    launch_refusal,
};
