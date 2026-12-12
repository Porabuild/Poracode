//! Structured terminal events shared by live POSIX and ConPTY streams.
use crate::protocol::{Execution, Identity, StartRules};
use poracode_terminal::{
    AnsiStripper, AutoResponseMatch, AutoResponseTable, OscEvent, StatusMatch, StatusMatcher,
    TerminalStatus,
};

/// Per-controller OSC extraction state. The stripper scans the same decoded
/// stream retention counts, so escape sequences split across PTY chunks are
/// handled once, in order, without re-parsing retained bytes.
pub(crate) struct TerminalOsc {
    stripper: AnsiStripper,
    pub(crate) latest_title: Option<String>,
    pub(crate) latest_cwd: Option<String>,
}

/// One scanned output chunk: the OSC events it carried and the ANSI-stripped
/// text that data-driven status rules evaluate.
pub(crate) struct ScannedOutput {
    pub(crate) events: Vec<OscEvent>,
    pub(crate) text: String,
}

impl TerminalOsc {
    pub(crate) fn new() -> Self {
        Self {
            stripper: AnsiStripper::new(),
            latest_title: None,
            latest_cwd: None,
        }
    }

    /// Scan one decoded chunk, returning its events and stripped text, and
    /// recording the latest title and cwd for controller state.
    pub(crate) fn scan(&mut self, units: &[u16]) -> ScannedOutput {
        if units.is_empty() {
            return ScannedOutput {
                events: Vec::new(),
                text: String::new(),
            };
        }
        let text = String::from_utf16_lossy(units);
        let chunk = self.stripper.push(&text);
        for event in &chunk.events {
            match event {
                OscEvent::Title { text, .. } => self.latest_title = Some(text.clone()),
                OscEvent::Cwd { path } => self.latest_cwd = Some(path.clone()),
                _ => {}
            }
        }
        ScannedOutput {
            events: chunk.events,
            text: chunk.text,
        }
    }
}

/// Per-controller data-driven rule state. Both tables come from the `start`
/// request; when unset, output evaluation costs one emptiness check.
pub(crate) struct TerminalRules {
    matcher: Option<StatusMatcher>,
    auto_response: Option<AutoResponseTable>,
}

impl TerminalRules {
    pub(crate) fn new(rules: StartRules) -> Self {
        Self {
            matcher: rules.status.map(StatusMatcher::new),
            auto_response: rules.auto_response,
        }
    }

    #[cfg(unix)]
    pub(crate) fn is_empty(&self) -> bool {
        self.matcher.is_none() && self.auto_response.is_none()
    }

    #[cfg(windows)]
    pub(crate) fn reset_status(&mut self) {
        if let Some(matcher) = &mut self.matcher {
            matcher.set_state(
                TerminalStatus::Inactive,
                poracode_terminal::StatusAttention::None,
            );
        }
    }

    /// Evaluate one ANSI-stripped chunk. The auto-response table observes the
    /// status the status table established for this chunk.
    pub(crate) fn evaluate(
        &mut self,
        text: &str,
    ) -> (Option<StatusMatch>, Option<AutoResponseMatch>) {
        if text.is_empty() {
            return (None, None);
        }
        let status_match = self
            .matcher
            .as_mut()
            .and_then(|matcher| matcher.evaluate(text));
        let status = match &self.matcher {
            Some(matcher) => matcher.status(),
            None => TerminalStatus::Inactive,
        };
        let auto_response = self
            .auto_response
            .as_ref()
            .and_then(|table| table.first_match(text, status));
        (status_match, auto_response)
    }
}

/// The host consumes OSC and status hints synchronously when it receives
/// the corresponding output. Auto-responses follow it. Replay stays byte-only.
pub(crate) fn live_frames(
    identity: &Identity,
    framing: crate::protocol::Framing,
    execution: &Execution,
    osc: Option<Vec<u8>>,
    output: Vec<u8>,
    status: Option<&StatusMatch>,
    auto_response: Option<&AutoResponseMatch>,
) -> [Option<Vec<u8>>; 4] {
    let status = status.and_then(|matched| {
        crate::protocol::encode_terminal_status_frame(identity, framing, execution, matched).ok()
    });
    let response = auto_response.and_then(|matched| {
        crate::protocol::encode_terminal_auto_response_frame(identity, framing, execution, matched)
            .ok()
    });
    [osc, status, Some(output), response]
}

impl TerminalOsc {
    pub(crate) fn frame(
        &self,
        identity: &Identity,
        execution: &Execution,
        events: &[OscEvent],
    ) -> Option<Vec<u8>> {
        if events.is_empty() || !crate::protocol::terminal_osc_enabled() {
            return None;
        }
        crate::protocol::encode_terminal_osc_frame(
            identity,
            crate::protocol::framing(),
            execution,
            events,
            self.latest_title.as_deref(),
            self.latest_cwd.as_deref(),
        )
        .ok()
    }
}
