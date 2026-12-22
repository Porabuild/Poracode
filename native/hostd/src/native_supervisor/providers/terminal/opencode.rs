use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

/// The TUI takes no model, agent or permission flags.
fn argv(_request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    TerminalArgv::default()
}
