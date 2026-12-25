//! Whether a thread may start with the runtime it asks for, given the session it
//! saved (`shared/providerRuntimeSelection.ts`). The host applies this before
//! it records or launches anything; a provider declares its own rules.

use poracode_hostdb_writer::writer::normalize_thread_selection;
use serde_json::{Value, json};

/// One provider's rules. A provider that declares none accepts every selection.
pub(super) struct RuntimeSelectionPolicy {
    /// The provider resumes its saved session with its saved runtime.
    pub(super) owns: fn(&str) -> bool,
    /// Why the saved session can never be resumed.
    pub(super) saved_refusal: fn(&Value) -> Option<&'static str>,
    /// Why this configuration and presentation cannot launch.
    pub(super) launch_refusal: fn(&Value, Option<&str>) -> Option<&'static str>,
}

const POLICIES: [RuntimeSelectionPolicy; 1] = [super::grok_selection::POLICY];

#[derive(Debug)]
pub(crate) struct Refusal {
    pub(crate) message: &'static str,
    /// The saved session belongs to another provider.
    pub(crate) owner_changed: bool,
}

fn kind(selection: &Value) -> &str {
    selection["agentKind"].as_str().unwrap_or_default()
}

fn policy(selection: &Value) -> Option<&'static RuntimeSelectionPolicy> {
    POLICIES.iter().find(|p| (p.owns)(kind(selection)))
}

/// Why `selection` (`agentKind`, `config`, `presentationMode`) cannot launch.
pub(crate) fn launch_refusal(selection: &Value) -> Option<Refusal> {
    let selection = normalize_thread_selection(selection);
    let policy = policy(&selection)?;
    (policy.launch_refusal)(&selection["config"], selection["presentationMode"].as_str()).map(
        |message| Refusal {
            message,
            owner_changed: false,
        },
    )
}

/// The selection to launch for `draft` against the `saved` thread row, with the
/// saved session and runtime pinned (`resolveProviderRuntimeStart`).
pub(crate) fn resolve_start(
    draft: &Value,
    saved: &Value,
    allow_provider_switch: bool,
) -> Result<Value, Refusal> {
    let mut requested = normalize_thread_selection(draft);
    let saved = (!saved.is_null()).then(|| normalize_thread_selection(saved));
    let has_session = |value: &Value| value["sessionRef"].is_object();
    let fresh_switch = allow_provider_switch
        && !has_session(&requested)
        && saved
            .as_ref()
            .is_some_and(|saved| kind(saved) != kind(&requested));
    if let Some(saved) = saved.as_ref().filter(|_| !fresh_switch)
        && let Some(message) = policy(saved).and_then(|p| (p.saved_refusal)(&saved["config"]))
    {
        return Err(Refusal {
            message,
            owner_changed: false,
        });
    }
    let saved = saved.filter(|_| !allow_provider_switch);
    let pinned = saved
        .as_ref()
        .filter(|saved| has_session(saved) && policy(saved).is_some());
    if let Some(pinned) = pinned {
        if kind(pinned) != kind(&requested) {
            return Err(Refusal {
                message: "The saved session must resume on its original provider.",
                owner_changed: true,
            });
        }
        if !requested["config"].is_object() {
            requested["config"] = json!({});
        }
        let variant = &pinned["config"]["runtimeVariant"];
        if !variant.is_null() {
            requested["config"]["runtimeVariant"] = variant.clone();
        }
        requested["sessionRef"] = pinned["sessionRef"].clone();
        if !pinned["presentationMode"].is_null() {
            requested["presentationMode"] = pinned["presentationMode"].clone();
        }
        requested = normalize_thread_selection(&requested);
    } else if let Some(saved) = saved
        .as_ref()
        .filter(|saved| kind(saved) == kind(&requested))
    {
        let variant = &saved["config"]["runtimeVariant"];
        if !variant.is_null() && requested["config"]["runtimeVariant"].is_null() {
            requested["config"]["runtimeVariant"] = variant.clone();
            requested = normalize_thread_selection(&requested);
        }
    }
    match launch_refusal(&requested) {
        Some(refusal) => Err(refusal),
        None => Ok(requested),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    fn saved(variant: &str, session: &str) -> Value {
        json!({
            "agentKind": "grok",
            "presentationMode": "gui",
            "config": { "model": "m", "runtimeVariant": variant },
            "sessionRef": { "providerSessionId": session },
        })
    }

    fn draft(kind: &str) -> Value {
        json!({ "agentKind": kind, "config": { "model": "m" }, "presentationMode": "gui" })
    }

    #[test]
    fn retired_and_unresumable_histories_never_launch() {
        for variant in ["retired", "history-without-session"] {
            let row = saved(variant, "old");
            assert!(launch_refusal(&row).is_some(), "{variant}");
            assert!(resolve_start(&draft("grok"), &row, false).is_err());
            // Switching to the same owner cannot revive it; another one can.
            assert!(resolve_start(&draft("grok"), &row, true).is_err());
            assert!(resolve_start(&draft("claude"), &row, true).is_ok());
        }
        // A row still carrying the former provider name is marked on read.
        let legacy = json!({
            "agentKind": "cursor",
            "config": { "model": "m" },
            "sessionRef": { "providerSessionId": "plain" },
        });
        assert!(launch_refusal(&legacy).is_some_and(|r| r.message.contains("retired")));
    }

    #[test]
    fn a_saved_session_keeps_its_owner_runtime_and_reference() {
        let row = saved("sdk", "sdk:1");
        let refused = resolve_start(&draft("claude"), &row, false).expect_err("owner");
        assert!(refused.owner_changed);
        let mut other = draft("grok");
        other["config"]["runtimeVariant"] = json!("cli");
        other["presentationMode"] = json!("terminal");
        let pinned = resolve_start(&other, &row, false).expect("pinned");
        assert_eq!(pinned["config"]["runtimeVariant"], "sdk");
        assert_eq!(pinned["presentationMode"], "gui");
        assert_eq!(pinned["sessionRef"]["providerSessionId"], "sdk:1");
    }

    #[test]
    fn unknown_runtimes_and_terminal_sdk_are_refused() {
        let mut terminal = draft("grok");
        terminal["config"]["runtimeVariant"] = json!("sdk");
        terminal["presentationMode"] = json!("terminal");
        assert!(resolve_start(&terminal, &Value::Null, false).is_err());
        let mut unknown = draft("grok:work");
        unknown["config"]["runtimeVariant"] = json!("next");
        assert!(launch_refusal(&unknown).is_some());
        assert!(launch_refusal(&draft("grok")).is_none());
        // Providers without rules are untouched.
        let mut free = draft("claude");
        free["config"]["runtimeVariant"] = json!("anything");
        assert!(launch_refusal(&free).is_none());
    }
}
