//! What the host last saw of each environment: the `connecting` and failed
//! states of `src/shared/environments.ts` with their `lastError`. Held in memory
//! only; a live connection always wins over anything recorded here.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use serde_json::{Value, json};

/// The schema's limit for `lastError.message`.
const MAX_MESSAGE_CHARS: usize = 240;

#[derive(Clone, Copy)]
pub(super) enum Failure {
    CredentialMissing,
    HostKeyMismatch,
    IdentityChanged,
    Transport,
    TrustRequired,
}

impl Failure {
    /// The state, the public code, and the fixed message.
    fn describe(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::CredentialMissing => (
                "credential-missing",
                "environment/credential-missing",
                "The referenced host credential is not available.",
            ),
            Self::HostKeyMismatch => (
                "hostkey-mismatch",
                "environment/hostkey-mismatch",
                "The SSH host key does not match the accepted fingerprint.",
            ),
            Self::IdentityChanged => (
                "identity-changed",
                "environment/identity-changed",
                "The remote child identity changed; access was closed.",
            ),
            Self::Transport => (
                "error",
                "environment/transport-error",
                "The SSH transport failed before the environment connected.",
            ),
            Self::TrustRequired => (
                "trust-required",
                "environment/trust-required",
                "Confirm the SSH host key fingerprint before provisioning.",
            ),
        }
    }
}

enum Observation {
    Connecting,
    /// The reason, when given, was written for the user.
    Failed(Failure, Option<String>),
}

#[derive(Default)]
pub(super) struct Observations(Mutex<HashMap<String, Observation>>);

impl Observations {
    fn entries(&self) -> MutexGuard<'_, HashMap<String, Observation>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn connecting(&self, id: &str) {
        self.entries()
            .insert(id.to_owned(), Observation::Connecting);
    }

    pub(super) fn failed(&self, id: &str, failure: Failure, reason: Option<&str>) {
        let reason = reason
            .map(|reason| reason.trim().chars().take(MAX_MESSAGE_CHARS).collect())
            .filter(|reason: &String| !reason.is_empty());
        self.entries()
            .insert(id.to_owned(), Observation::Failed(failure, reason));
    }

    pub(super) fn forget(&self, id: &str) {
        self.entries().remove(id);
    }

    /// Ends an attempt that stopped without a failure of its own.
    pub(super) fn settle(&self, id: &str) {
        let mut entries = self.entries();
        if matches!(entries.get(id), Some(Observation::Connecting)) {
            entries.remove(id);
        }
    }

    /// Adds the observed state to the projection of an unconnected record.
    pub(super) fn overlay(&self, record: &Value, projection: &mut Value) {
        let Some(id) = record["environmentId"].as_str() else {
            return;
        };
        let (failure, reason) = match self.entries().get(id) {
            Some(Observation::Connecting) => {
                projection["state"] = json!("connecting");
                return;
            }
            Some(Observation::Failed(failure, reason)) => (*failure, reason.clone()),
            // Saved by the former host from known_hosts. It does not connect
            // until confirmed, so say that rather than only "disconnected".
            None if record["desired"] == "enabled" && record["trust"]["state"] == "observed" => {
                (Failure::TrustRequired, None)
            }
            None => return,
        };
        let (state, code, message) = failure.describe();
        projection["state"] = json!(state);
        projection["lastError"] = json!({
            "code": code,
            "message": reason.as_deref().unwrap_or(message),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn overlaid(observations: &Observations, record: &Value) -> Value {
        let mut projection = json!({"state": "disconnected"});
        observations.overlay(record, &mut projection);
        projection
    }

    #[test]
    fn an_attempt_shows_its_progress_and_why_it_failed() {
        let observations = Observations::default();
        let record = json!({"environmentId": "e", "desired": "enabled",
            "trust": {"state": "pinned"}});
        assert_eq!(overlaid(&observations, &record)["state"], "disconnected");
        observations.connecting("e");
        assert_eq!(overlaid(&observations, &record)["state"], "connecting");
        observations.settle("e");
        assert_eq!(overlaid(&observations, &record)["state"], "disconnected");

        let long = "x".repeat(400);
        observations.failed("e", Failure::Transport, Some(&long));
        observations.settle("e");
        let shown = overlaid(&observations, &record);
        assert_eq!(shown["state"], "error");
        assert_eq!(shown["lastError"]["code"], "environment/transport-error");
        assert_eq!(
            shown["lastError"]["message"].as_str().map(str::len),
            Some(MAX_MESSAGE_CHARS)
        );
        observations.failed("e", Failure::HostKeyMismatch, Some("  "));
        let shown = overlaid(&observations, &record);
        assert_eq!(shown["state"], "hostkey-mismatch");
        assert_eq!(
            shown["lastError"]["message"],
            "The SSH host key does not match the accepted fingerprint."
        );
        observations.forget("e");
        assert!(overlaid(&observations, &record).get("lastError").is_none());
    }

    #[test]
    fn known_hosts_trust_from_the_former_host_asks_for_confirmation() {
        let observations = Observations::default();
        let mut record = json!({"environmentId": "e", "desired": "enabled",
            "trust": {"state": "observed"}});
        assert_eq!(overlaid(&observations, &record)["state"], "trust-required");
        record["desired"] = json!("disabled");
        assert_eq!(overlaid(&observations, &record)["state"], "disconnected");
    }
}
