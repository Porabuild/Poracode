//! Makes the shared skills reach a thread's provider.

use std::collections::BTreeMap;

use serde_json::Value;

use super::launch_profile::AgentInstanceLaunch;
use super::{ThreadSessionService, parse_env_map};

impl ThreadSessionService {
    /// Brings the provider's skill folders up to date before it launches.
    pub(super) fn prepare_skills(
        &self,
        agent_kind: &str,
        payload: &Value,
        instance: Option<&AgentInstanceLaunch>,
    ) {
        if let Some(plugins) = self.inner.plugins.get() {
            plugins.prepare_launch(
                payload.get("projectLocation"),
                agent_kind,
                &skill_environment(payload, instance),
            );
        }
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
