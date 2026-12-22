use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    launch.push(&["--allow-all-paths"]);
    // Saved models scraped from the status line can carry overlay glyphs.
    launch.flag(
        "--model",
        request.model().filter(|model| is_model_name(model)),
    );
    launch.flag("--effort", request.effort());
    if request.plan_mode() {
        launch.push(&["--plan"]);
    }
    if request.approval_policy() == Some("never") {
        launch.push(&["--yolo"]);
    }
    launch
}

fn is_model_name(model: &str) -> bool {
    let model = model.trim();
    model.len() <= 80
        && model.chars().any(|c| c.is_ascii_alphanumeric())
        && !model.chars().any(|c| {
            // Box drawing, geometric shapes, symbols and dingbats.
            c.is_control()
                || ('\u{2500}'..='\u{25ff}').contains(&c)
                || ('\u{2600}'..='\u{27bf}').contains(&c)
        })
}
