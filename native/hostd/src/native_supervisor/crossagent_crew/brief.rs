//! What a running lead is told when its crew is set, changed or removed, and
//! which crew each thread's agent was last told of. Kept while the host runs.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};

use serde_json::Value;

use super::Crew;

const REMOVED_TEXT: &str =
    "[crew] The user removed this thread's crew. Delegate to other agents only if the user asks.";

/// Text for the next prompt, to record with [`CrewBriefs::delivered`] once the
/// provider accepts that prompt.
pub(crate) struct CrewBrief {
    pub(crate) text: String,
    agent_kind: String,
    /// Empty once the crew is removed.
    fingerprint: String,
}

/// By thread: the agent told, and the crew it was told of.
#[derive(Default)]
pub(crate) struct CrewBriefs(Mutex<HashMap<String, (String, String)>>);

impl CrewBriefs {
    /// What this turn owes the lead. `attached` says whether it can reach the
    /// Crossagents tools.
    pub(crate) fn owed(
        &self,
        thread_id: &str,
        agent_kind: &str,
        config: &Value,
        attached: bool,
    ) -> Option<CrewBrief> {
        if !attached {
            return None;
        }
        let crew = Crew::parse(config);
        let fingerprint = crew
            .as_ref()
            .map(|crew| format!("{crew:?}"))
            .unwrap_or_default();
        let delivered = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        // An agent that took the thread over was told of no crew.
        let told = delivered
            .get(thread_id)
            .filter(|(kind, _)| kind == agent_kind)
            .map(|(_, told)| told.as_str())
            .filter(|told| !told.is_empty());
        if told.unwrap_or_default() == fingerprint {
            return None;
        }
        let text = match (&crew, told) {
            (None, _) => REMOVED_TEXT.to_owned(),
            (Some(crew), None) => crew.instructions(),
            (Some(crew), Some(_)) => crew.changed(),
        };
        Some(CrewBrief {
            text,
            agent_kind: agent_kind.to_owned(),
            fingerprint,
        })
    }

    pub(crate) fn delivered(&self, thread_id: &str, brief: CrewBrief) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(thread_id.to_owned(), (brief.agent_kind, brief.fingerprint));
    }
}

impl Crew {
    fn changed(&self) -> String {
        let name = match &self.name {
            Some(name) => Value::from(name.as_str()).to_string(),
            None => "an unsaved crew".to_owned(),
        };
        format!(
            "[crew] The user changed this thread's crew. It is now {name} ({}). This supersedes earlier crew instructions.{}",
            self.policy_name(),
            self.rules()
        )
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(name: &str, model: &str) -> Value {
        json!({"crew":{"version":3, "policy":"crew-only", "name":name, "roles":[
            {"id":"build", "label":"Build", "selection":{"agentKind":"codex", "model":model}}]}})
    }

    fn tell(briefs: &CrewBriefs, agent: &str, config: &Value) -> Option<String> {
        let brief = briefs.owed("lead", agent, config, true)?;
        let text = brief.text.clone();
        briefs.delivered("lead", brief);
        Some(text)
    }

    #[test]
    fn a_running_lead_hears_of_each_change_to_its_crew_once() {
        let briefs = CrewBriefs::default();
        assert_eq!(tell(&briefs, "claude", &json!({})), None);

        let set = tell(&briefs, "claude", &config("Ship", "m1")).expect("set");
        assert!(
            set.starts_with(
                "[crew] The user gave this thread a Poracode crew named \"Ship\" (Crew only)."
            ),
            "{set}"
        );
        assert_eq!(tell(&briefs, "claude", &config("Ship", "m1")), None);

        let changed = tell(&briefs, "claude", &config("Ship", "m2")).expect("changed");
        assert!(changed.starts_with("[crew] The user changed this thread's crew. It is now \"Ship\" (Crew only). This supersedes earlier crew instructions. Crew only:"), "{changed}");
        assert!(
            changed.contains("\nRoles:\n- build (Build): codex/m2."),
            "{changed}"
        );

        assert_eq!(
            tell(&briefs, "claude", &json!({"crew": null})).as_deref(),
            Some(REMOVED_TEXT)
        );
        assert_eq!(tell(&briefs, "claude", &json!({})), None);
        let again = tell(&briefs, "claude", &config("Ship", "m2")).expect("set again");
        assert!(again.starts_with("[crew] The user gave"), "{again}");

        // Another agent taking the thread over is introduced to the crew.
        let switched = tell(&briefs, "devin", &config("Ship", "m2")).expect("new agent");
        assert!(switched.starts_with("[crew] The user gave"), "{switched}");
    }

    #[test]
    fn a_brief_stays_owed_until_it_is_delivered_to_an_attached_lead() {
        let briefs = CrewBriefs::default();
        let crew = config("Ship", "m1");
        assert!(briefs.owed("lead", "claude", &crew, false).is_none());
        for _ in 0..2 {
            assert!(briefs.owed("lead", "claude", &crew, true).is_some());
        }
    }
}
