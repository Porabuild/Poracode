use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    // `plan` is not a permission mode: `/plan` is typed after startup.
    let permission = if request.plan_mode() {
        "normal"
    } else {
        match request.approval_policy() {
            None | Some("bypassPermissions" | "bypass") => "bypass",
            Some(policy @ ("normal" | "accept-edits")) => policy,
            Some(_) => "smart",
        }
    };
    launch.push(&["--respect-workspace-trust", "false"]);
    launch.push(&["--permission-mode", permission]);
    // The cloud CLI picks its own default model.
    launch.flag(
        "--model",
        request
            .model()
            .filter(|model| *model != "devin-cloud-native-default"),
    );
    launch
}
