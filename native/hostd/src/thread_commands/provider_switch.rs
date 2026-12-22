//! Continuing a chat with another provider in the same thread.

use poracode_hostdb_writer::writer::normalize_thread_selection;

use super::*;

/// The previous provider's session state. None of it applies to the new one.
const SESSION_FIELDS: &[&str] = &[
    "sessionRef",
    "agentInstanceId",
    "slashCommands",
    "sessionConfigOptions",
    "errorMessage",
    "doneAt",
    "activeTurnStartedAt",
    "interruptedTurn",
];

#[derive(Debug)]
pub struct SwitchFailure {
    pub error: CommandError,
    /// The switch reached the thread row, so the outcome is not certain.
    pub dispatched: bool,
}

impl ThreadCommands<'_> {
    /// `payload` is a `startThread` payload with a `providerSwitch`. The row
    /// names the new provider before the launch, because state events from a
    /// provider that the row does not name are ignored.
    pub fn switch_provider(&self, payload: &Value) -> Result<Value, SwitchFailure> {
        let refused = |error| SwitchFailure {
            error,
            dispatched: false,
        };
        let thread_id = payload["threadId"].as_str().unwrap_or_default();
        let previous = self.thread(thread_id).map_err(refused)?;
        let target = retargeted(&previous, payload).map_err(refused)?;
        let switched = self
            .save_target(&target, &previous)
            .map_err(|_| refused(stale()))?;
        self.publish_changed(&[thread_id]);

        let mut launch = payload.clone();
        for key in ["agentKind", "config", "presentationMode"] {
            launch[key] = switched[key].clone();
        }
        let error = match (self.supervisor)("startThread", launch) {
            Some(Ok(started)) => {
                self.publish_changed(&[thread_id]);
                return Ok(started);
            }
            Some(Err(error)) => error,
            None => CommandError::new(
                503,
                "supervisor_unavailable",
                "Supervisor is not available.",
            ),
        };
        if let Err(restore) = self.restore(&previous, &switched, refused_before_launch(&error)) {
            eprintln!(
                "poracode-hostd: could not restore thread {thread_id} after a failed provider switch: {}",
                restore.message
            );
        }
        Err(SwitchFailure {
            error,
            dispatched: true,
        })
    }

    /// Puts the previous provider back, unless something else changed the
    /// thread meanwhile. `keep_session` is only true when the launch provably
    /// did not happen, so the previous session was never replaced.
    fn restore(&self, previous: &Value, switched: &Value, keep_session: bool) -> Outcome<()> {
        let current = self.thread(previous["id"].as_str().unwrap_or_default())?;
        let same = |key| current[key] == switched[key];
        let untouched = [
            "createdAt",
            "agentKind",
            "agentInstanceId",
            "config",
            "presentationMode",
        ]
        .into_iter()
        .all(same)
            && current["sessionRef"].is_null();
        if !untouched {
            return Ok(());
        }
        let mut restored = without(&current, SESSION_FIELDS);
        for key in [
            "agentKind",
            "agentInstanceId",
            "config",
            "threadStatusSource",
            "presentationMode",
        ] {
            restored[key] = previous[key].clone();
        }
        if keep_session {
            restored["sessionRef"] = previous["sessionRef"].clone();
        }
        let ended = current["archived"] == true
            || current["status"] == "inactive"
            || matches!(previous["status"].as_str(), Some("working" | "launching"));
        restored["status"] = if ended {
            json!("inactive")
        } else {
            previous["status"].clone()
        };
        restored["attention"] = json!("none");
        restored["canResumeWithConfig"] =
            json!(keep_session && previous["canResumeWithConfig"] == true);
        self.save_target(&without_nulls(restored), &current)?;
        self.publish_changed(&[previous["id"].as_str().unwrap_or_default()]);
        Ok(())
    }

    /// Writes only when the row still equals `expected`.
    fn save_target(&self, thread: &Value, expected: &Value) -> Outcome<Value> {
        self.op(
            "catalog_save_thread",
            &json!({ "kind": "retarget", "thread": thread, "expected": expected }),
        )
    }
}

fn retargeted(current: &Value, payload: &Value) -> Outcome<Value> {
    if current["presentationMode"] != "gui" {
        return Err(CommandError::new(
            409,
            "provider_switch_requires_gui",
            "Only GUI threads can switch provider in place.",
        ));
    }
    let selection = normalize_thread_selection(payload);
    let next = &selection["agentKind"];
    if current["agentKind"] != payload["providerSwitch"]["fromAgentKind"]
        || current["agentKind"] == *next
    {
        return Err(stale());
    }
    if !payload["sessionRef"].is_null() || !next.is_string() || !selection["config"].is_object() {
        return Err(CommandError::new(
            400,
            "unsupported_runtime_selection",
            "A provider switch must start a fresh session.",
        ));
    }
    let now = now_iso();
    let mut target = without(current, SESSION_FIELDS);
    target["agentKind"] = next.clone();
    target["agentInstanceId"] = selection["agentInstanceId"].clone();
    target["config"] = selection["config"].clone();
    // Older clients omit these choices. They belong to the thread.
    for key in RETAINED_CONFIG {
        if target["config"].get(key).is_none() && !current["config"][key].is_null() {
            target["config"][key] = current["config"][key].clone();
        }
    }
    target["presentationMode"] = json!("gui");
    target["threadStatusSource"] = json!("server");
    target["status"] = json!("launching");
    target["attention"] = json!("none");
    target["canResumeWithConfig"] = json!(false);
    target["done"] = json!(false);
    target["updatedAt"] = json!(now);
    target["activeTurnStartedAt"] = json!(now);
    Ok(without_nulls(target))
}

/// The supervisor answers these before it replaces the running session.
fn refused_before_launch(error: &CommandError) -> bool {
    matches!(
        error.code.as_str(),
        "thread_launch_failed"
            | "supervisor_unavailable"
            | "host_resource_busy"
            | "host_resource_policy_unavailable"
    )
}

fn stale() -> CommandError {
    CommandError::new(
        409,
        "provider_switch_stale",
        "The thread provider changed before this switch could start.",
    )
}

fn without(thread: &Value, keys: &[&str]) -> Value {
    let mut thread = thread.clone();
    if let Some(fields) = thread.as_object_mut() {
        fields.retain(|key, _| !keys.contains(&key.as_str()));
    }
    thread
}

fn without_nulls(mut thread: Value) -> Value {
    if let Some(fields) = thread.as_object_mut() {
        fields.retain(|_, value| !value.is_null());
    }
    thread
}
