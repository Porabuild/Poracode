//! How a prompt gets into a terminal CLI: on its command line, or typed into
//! its composer once that is on screen.

use std::time::Duration;

use serde_json::Value;

/// How a launch prompt reaches the CLI.
#[derive(Clone, Copy)]
pub(crate) enum LaunchPrompt {
    /// The command line cannot carry it, or not on resume.
    Typed,
    /// The last argument, after these.
    Argument(&'static [&'static str]),
}

impl LaunchPrompt {
    /// The arguments that carry `prompt`; `None` when it has to be typed.
    pub(crate) fn arguments(self, prompt: &str) -> Option<Vec<String>> {
        /// Windows rejects a command line much longer than this.
        const MAX_BYTES: usize = 16 * 1024;
        let Self::Argument(before) = self else {
            return None;
        };
        // A bare prompt that starts with a dash would be read as a flag.
        if prompt.len() > MAX_BYTES
            || prompt.contains('\0')
            || (before.is_empty() && prompt.starts_with('-'))
        {
            return None;
        }
        Some(
            before
                .iter()
                .copied()
                .chain([prompt])
                .map(str::to_owned)
                .collect(),
        )
    }
}

/// When typed text is wrapped in bracketed-paste markers.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Paste {
    Never,
    Multiline,
    Always,
}

/// TUIs read text arriving in one burst as a paste, where Enter is one more
/// newline, so Enter is written on its own after a pause.
pub(crate) struct Composer {
    /// Whether ANSI-free output shows a composer that takes input; `None`
    /// types right after launch.
    pub(crate) ready: Option<fn(&str) -> bool>,
    /// Whether it shows a dialog that reads keys and must not be typed into.
    pub(crate) dialog: Option<fn(&str) -> bool>,
    pub(crate) paste: Paste,
    pub(crate) pause_ms: u64,
    /// The pause while the CLI loads an attached file, when it needs longer.
    pub(crate) attachment_pause_ms: u64,
    pub(crate) enter: &'static str,
    /// A command typed before the first prompt, for config the command line
    /// cannot express.
    pub(crate) setup: Option<fn(&Value) -> Option<&'static str>>,
}

impl Composer {
    pub(crate) const DEFAULT: Self = Self {
        ready: None,
        dialog: None,
        paste: Paste::Never,
        pause_ms: 40,
        attachment_pause_ms: 0,
        enter: "\r",
        setup: None,
    };

    /// The bytes that put `text` into the composer, without submitting it.
    pub(crate) fn typed(&self, text: &str) -> String {
        let text = text.trim_end_matches(['\r', '\n']);
        let paste = match self.paste {
            Paste::Never => false,
            Paste::Multiline => text.contains('\n'),
            Paste::Always => true,
        };
        if paste {
            format!("\x1b[200~{text}\x1b[201~")
        } else {
            text.to_owned()
        }
    }

    /// How long to wait before Enter after text with `attachments` files.
    pub(crate) fn pause(&self, attachments: usize) -> Duration {
        let extra = u64::try_from(attachments.saturating_sub(1)).unwrap_or(u64::MAX);
        Duration::from_millis(if attachments > 0 && self.attachment_pause_ms > 0 {
            self.attachment_pause_ms
                .saturating_add(extra.saturating_mul(150))
        } else {
            self.pause_ms
        })
    }
}
