//! Makes the shared skills reach a thread's provider: copies in its folders
//! before a launch, and the invoked skill with a prompt it could not load.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::launch_profile::AgentInstanceLaunch;
use super::{ThreadSessionInner, ThreadSessionService, lock_unpoisoned, parse_env_map};
use crate::native_supervisor::wsl::location_unc_path;
use crate::worktree_location::directory_key;

/// The project folder the thread's agent runs in: its worktree when it has one.
pub(super) fn skill_location(payload: &Value, cwd: &str) -> Value {
    let mut location = payload["projectLocation"].clone();
    let key = directory_key(&location);
    if location[key] != cwd
        && let Some(fields) = location.as_object_mut()
    {
        fields.insert(key.to_owned(), json!(cwd));
        if let Some(distro) = fields.get("distro").and_then(Value::as_str) {
            let unc = location_unc_path(distro, cwd);
            fields.insert("uncPath".to_owned(), json!(unc));
        }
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
        thread_id: &str,
        agent_kind: &str,
        location: &Value,
        config: &Value,
        terminal: bool,
        segments: Option<Value>,
    ) -> Option<Value> {
        // Finding a provider's own plugins can run its CLI, so a launch that
        // will be refused keeps its segments as they are.
        if self.inner.backend.launch_guard().refuses() {
            return segments;
        }
        match (self.inner.plugins.get(), segments) {
            (Some(plugins), Some(segments)) => {
                let overrides = self.inner.plugin_overrides(thread_id, config);
                let segments = plugins.permitted_segments(location, &overrides, &segments);
                Some(plugins.prompt_segments(agent_kind, location, terminal, &segments))
            }
            (_, segments) => segments,
        }
    }
}

impl ThreadSessionInner {
    /// The project's plugin switches beneath the thread's own.
    fn plugin_overrides(&self, thread_id: &str, config: &Value) -> Value {
        let read = |op: &str, id: &str| {
            self.db
                .execute_op(op, &json!({ "id": id }))
                .unwrap_or_default()
        };
        let thread = read("read_thread", thread_id);
        let project = thread["projectId"]
            .as_str()
            .map(|id| read("read_project", id))
            .unwrap_or_default();
        let mut overrides = Map::new();
        for layer in [&project["pluginOverrides"], &config["pluginOverrides"]] {
            overrides.extend(layer.as_object().cloned().unwrap_or_default());
        }
        Value::Object(overrides)
    }

    fn skill_thread(&self, thread_id: &str) -> Option<(String, Value, bool, Value)> {
        lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .map(|session| {
                (
                    session.agent_kind.clone(),
                    session.skill_location.clone(),
                    !session.presentation_mode.is_gui(),
                    session.config.clone(),
                )
            })
    }

    /// The segments of a thread's prompt as its provider should receive them.
    pub(super) fn skill_segments(&self, thread_id: &str, segments: Option<Value>) -> Option<Value> {
        let (Some(plugins), Some(segments)) = (self.plugins.get(), segments.as_ref()) else {
            return segments;
        };
        Some(match self.skill_thread(thread_id) {
            Some((agent_kind, location, terminal, config)) => {
                let overrides = self.plugin_overrides(thread_id, &config);
                let segments = plugins.permitted_segments(&location, &overrides, segments);
                plugins.prompt_segments(&agent_kind, &location, terminal, &segments)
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
                let (agent_kind, location, ..) = self.skill_thread(thread_id)?;
                let inline = plugins.inline_skills(&agent_kind, &location, segments)?;
                let mut sent = segments.clone();
                plugins.request_inlined_skills(&agent_kind, &location, &mut sent);
                Some((inline, sent))
            });
        let Some((inline, mut segments)) = inline else {
            return (prompt.to_owned(), segments.cloned());
        };
        let suffix = format!("\n\n{inline}");
        // Some providers rebuild the text from the segments.
        if let Some(list) = segments.as_array_mut() {
            list.push(json!({ "kind": "text", "content": suffix }));
        }
        (format!("{prompt}{suffix}"), Some(segments))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wsl_worktree_keeps_a_path_this_host_can_open() {
        let project = json!({ "projectLocation": {
            "kind": "wsl", "distro": "Ubuntu", "linuxPath": "/srv/app",
            "uncPath": r"\\wsl.localhost\Ubuntu\srv\app",
        }});
        let location = skill_location(&project, "/srv/app-worktree");
        assert_eq!(location["linuxPath"], "/srv/app-worktree");
        assert_eq!(
            location["uncPath"],
            r"\\wsl.localhost\Ubuntu\srv\app-worktree"
        );
    }
}
