//! Makes the shared skills reach a thread's provider: copies in its folders
//! before a launch, and the invoked skill with a prompt it could not load.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::launch_profile::AgentInstanceLaunch;
use super::{ThreadSessionInner, ThreadSessionService, lock_unpoisoned, parse_env_map};

/// The project folder the thread's agent runs in: its worktree when it has one.
pub(super) fn skill_location(payload: &Value, cwd: &str) -> Value {
    let mut location = payload["projectLocation"].clone();
    let key = if location["kind"] == "wsl" {
        "linuxPath"
    } else {
        "path"
    };
    if location[key] != cwd
        && let Some(fields) = location.as_object_mut()
    {
        fields.insert(key.to_owned(), json!(cwd));
        fields.remove("uncPath");
    }
    location
}

impl ThreadSessionService {
    /// Brings the provider's skill folders up to date before it launches.
    pub(super) fn prepare_skills(
        &self,
        agent_kind: &str,
        location: &Value,
        payload: &Value,
        instance: Option<&AgentInstanceLaunch>,
    ) {
        if let Some(plugins) = self.inner.plugins.get() {
            plugins.prepare_launch(
                Some(location),
                agent_kind,
                &skill_environment(payload, instance),
            );
        }
    }

    /// The segments of a launch prompt as the provider should receive them.
    pub(super) fn launch_skill_segments(
        &self,
        agent_kind: &str,
        location: &Value,
        terminal: bool,
        segments: Option<Value>,
    ) -> Option<Value> {
        match (self.inner.plugins.get(), segments) {
            (Some(plugins), Some(segments)) => {
                Some(plugins.prompt_segments(agent_kind, location, terminal, &segments))
            }
            (_, segments) => segments,
        }
    }
}

impl ThreadSessionInner {
    fn skill_thread(&self, thread_id: &str) -> Option<(String, Value, bool)> {
        lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .map(|session| {
                (
                    session.agent_kind.clone(),
                    session.skill_location.clone(),
                    !session.presentation_mode.is_gui(),
                )
            })
    }

    /// The segments of a thread's prompt as its provider should receive them.
    pub(super) fn skill_segments(&self, thread_id: &str, segments: Option<Value>) -> Option<Value> {
        let (Some(plugins), Some(segments)) = (self.plugins.get(), segments.as_ref()) else {
            return segments;
        };
        Some(match self.skill_thread(thread_id) {
            Some((agent_kind, location, terminal)) => {
                plugins.prompt_segments(&agent_kind, &location, terminal, segments)
            }
            None => segments.clone(),
        })
    }

    /// A structured prompt with the invoked skills its provider would not load
    /// itself. The stored message stays as the user wrote it.
    pub(super) fn with_inline_skills(
        &self,
        thread_id: &str,
        prompt: &str,
        segments: Option<&Value>,
    ) -> (String, Option<Value>) {
        let inline = self
            .plugins
            .get()
            .zip(segments)
            .and_then(|(plugins, segments)| {
                let (agent_kind, location, _) = self.skill_thread(thread_id)?;
                plugins.inline_skills(&agent_kind, &location, segments)
            });
        let Some(inline) = inline else {
            return (prompt.to_owned(), segments.cloned());
        };
        let suffix = format!("\n\n{inline}");
        // Some providers rebuild the text from the segments.
        let segments = segments.cloned().map(|mut segments| {
            if let Some(list) = segments.as_array_mut() {
                list.push(json!({ "kind": "text", "content": suffix }));
            }
            segments
        });
        (format!("{prompt}{suffix}"), segments)
    }
}

/// The variables of a launch that can move a provider's skill folder, in the
/// order the launch applies them.
fn skill_environment(
    payload: &Value,
    instance: Option<&AgentInstanceLaunch>,
) -> BTreeMap<String, String> {
    let mut env = instance.map_or_else(BTreeMap::new, |instance| instance.env.clone());
    env.extend(parse_env_map(payload.get("env")));
    if let Some(profile) = instance.and_then(|instance| instance.claude.as_ref()) {
        env.extend(profile.env.clone());
    }
    env
}
