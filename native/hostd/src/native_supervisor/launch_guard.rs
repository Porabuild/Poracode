//! Mock-QA sessions must not run a real agent.
//!
//! The mock smoke profile sandboxes the home directory and the keychain, but an
//! agent CLI still finds credentials outside that sandbox. Every place that
//! starts an agent process asks this first. It never matches binary or provider
//! names. The host reads it once from its environment and passes it down.

const MOCK_AGENTS_ENV: &str = "PORACODE_MOCK_AGENTS";

/// Whether agent processes may start. Allows unless built otherwise.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LaunchGuard {
    refuse: bool,
}

impl LaunchGuard {
    /// The guard of an enforced mock session.
    pub const REFUSE: Self = Self { refuse: true };

    /// The guard of this host process.
    #[must_use]
    pub fn from_env() -> Self {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    /// Enforced only for a development session that asked for mock agents, so
    /// the flag alone never changes a packaged app.
    fn from_vars(var: impl Fn(&str) -> Option<String>) -> Self {
        let requested = var(MOCK_AGENTS_ENV).is_some_and(|value| {
            matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true")
        });
        Self {
            refuse: requested && is_dev_session(&var),
        }
    }

    pub(crate) const fn refuses(self) -> bool {
        self.refuse
    }

    /// Ask immediately before creating an agent process. `what` names the kind
    /// of launch in the refusal.
    pub(crate) fn check(self, what: &str) -> Result<(), String> {
        if !self.refuse {
            return Ok(());
        }
        Err(format!(
            "Agent launch refused: this is a mock QA session ({MOCK_AGENTS_ENV}=1), so Poracode \
             will not start provider sessions or run model turns. Refused at the {what} boundary. \
             Launch without the mock smoke profile (or use --mode real) to run agents."
        ))
    }
}

/// Whether the host serves a development session, the only kind the QA
/// overrides apply to.
pub(super) fn is_dev_session(var: &impl Fn(&str) -> Option<String>) -> bool {
    var("PORACODE_IS_DEV").as_deref() == Some("1")
        || var("VITE_DEV_SERVER_URL").is_some_and(|url| !url.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_development_session_that_asks_for_mocks_is_refused() {
        let guard = |vars: &[(&str, &str)]| {
            LaunchGuard::from_vars(|name| {
                vars.iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_owned())
            })
        };
        assert_eq!(
            guard(&[("PORACODE_MOCK_AGENTS", "1"), ("PORACODE_IS_DEV", "1")]),
            LaunchGuard::REFUSE
        );
        assert_eq!(
            guard(&[
                ("PORACODE_MOCK_AGENTS", "1"),
                ("VITE_DEV_SERVER_URL", "http://127.0.0.1:1")
            ]),
            LaunchGuard::REFUSE
        );
        for allowed in [
            &[("PORACODE_MOCK_AGENTS", "1")][..],
            &[("PORACODE_MOCK_AGENTS", "1"), ("PORACODE_IS_DEV", "0")],
            &[("PORACODE_MOCK_AGENTS", "0"), ("PORACODE_IS_DEV", "1")],
            &[("PORACODE_IS_DEV", "1")],
            &[],
        ] {
            assert_eq!(guard(allowed), LaunchGuard::default(), "{allowed:?}");
        }
        assert!(LaunchGuard::default().check("test").is_ok());
        assert!(LaunchGuard::REFUSE.check("test").is_err());
    }
}
