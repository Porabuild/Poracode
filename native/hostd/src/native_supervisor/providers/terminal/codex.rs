use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};
use crate::native_supervisor::providers::codex_context_tokens;

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

const DEFAULT_CONTEXT_WINDOW: u32 = 400_000;

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    // A local profile has exactly one model and sets its own window.
    if !request.model_pinned {
        launch.flag("-m", request.model());
        if let Some(effort) = request.effort() {
            launch.push(&["-c", &format!("model_reasoning_effort=\"{effort}\"")]);
        }
        if request.config["fast"] == true {
            launch.push(&["-c", "service_tier=\"fast\""]);
        }
        let window = request
            .text("contextSize")
            .and_then(codex_context_tokens)
            .unwrap_or(DEFAULT_CONTEXT_WINDOW);
        launch.push(&["-c", &format!("model_context_window={window}")]);
        let compact = u64::from(window) * 95 / 100;
        launch.push(&["-c", &format!("model_auto_compact_token_limit={compact}")]);
    }
    launch.flag("-a", request.approval_policy());
    let reviewer = if request.approval_policy() == Some("never") {
        Some("user")
    } else {
        request.text("approvalsReviewer")
    };
    if let Some(reviewer) = reviewer {
        launch.push(&["-c", &format!("approvals_reviewer=\"{reviewer}\"")]);
    }
    launch.flag("-s", request.text("sandboxMode"));
    launch
}
