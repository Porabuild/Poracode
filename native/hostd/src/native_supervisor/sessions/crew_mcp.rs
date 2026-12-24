//! A crew's lead delegates through Crossagents, so a thread whose agent can
//! lead its crew gets that server whether or not it asked for it.

use super::*;
use crate::native_supervisor::crossagent_crew::Crew;

/// Whether an agent reaches Crossagents in this presentation, from what it
/// declares about MCP servers.
fn can_lead(
    capabilities: &Value,
    declared: Option<(&str, &str)>,
    presentation: PresentationMode,
) -> bool {
    let gui = presentation.is_gui();
    if capabilities["mcpConfigSource"] == "agentSettings" {
        return gui && capabilities["crossagentMcpRouting"] == "provider-session";
    }
    let mode = if gui { "gui" } else { "terminal" };
    capabilities["mcpScope"][mode]
        .as_str()
        .or(declared.map(|(gui_scope, terminal)| if gui { gui_scope } else { terminal }))
        .unwrap_or(if gui { "launch" } else { "none" })
        != "none"
}

/// `config` with Crossagents switched on when it names a crew this thread leads.
pub(super) fn with_crew_tools(mut config: Value, leads_crews: bool) -> Value {
    if leads_crews
        && config["crossagentMcp"] != true
        && Crew::parse(&config).is_some()
        && let Some(fields) = config.as_object_mut()
    {
        fields.insert("crossagentMcp".to_owned(), Value::Bool(true));
    }
    config
}

impl ThreadSessionInner {
    /// Whether a thread of this agent can lead a crew. Never once the user has
    /// switched Crossagents off for it.
    pub(super) fn leads_crews(
        &self,
        agent_kind: &str,
        provider_id: &str,
        location: &Value,
        presentation: PresentationMode,
        disabled_servers: &[String],
    ) -> bool {
        if disabled_servers.iter().any(|id| id == "crossagents") {
            return false;
        }
        let capabilities =
            super::terminal_status::detected_capabilities(self, agent_kind, location)
                .unwrap_or_default();
        let declared = super::super::detection_usage::find_detection_spec(provider_id)
            .map(|spec| (spec.mcp_scope_gui, spec.mcp_scope_terminal));
        can_lead(&capabilities, declared, presentation)
    }
}

impl ThreadSessionService {
    /// Whether a chat thread not yet started could lead a crew here. An agent
    /// with no detected status counts as able to: a move is never blocked on
    /// what is not known.
    pub(crate) fn can_lead_crew(&self, agent_kind: &str, location: &Value) -> bool {
        let Some(mut capabilities) =
            super::terminal_status::detected_capabilities(&self.inner, agent_kind, location)
        else {
            return true;
        };
        let chat = capabilities["presentationCapabilities"]["gui"].clone();
        if let (Some(all), Value::Object(chat)) = (capabilities.as_object_mut(), chat) {
            all.extend(chat);
        }
        let (provider_id, _) = split_provider_instance_parts(agent_kind);
        let declared = super::super::detection_usage::find_detection_spec(provider_id)
            .map(|spec| (spec.mcp_scope_gui, spec.mcp_scope_terminal));
        can_lead(&capabilities, declared, PresentationMode::Gui)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_leads_where_it_can_be_given_the_server() {
        let gui = PresentationMode::Gui;
        let terminal = PresentationMode::Terminal;
        let none = json!({});
        assert!(can_lead(&none, None, gui));
        assert!(!can_lead(&none, None, terminal));
        assert!(can_lead(&none, Some(("always", "launch")), terminal));
        let detected = json!({"mcpScope":{"gui":"none","terminal":"launch"}});
        assert!(!can_lead(&detected, Some(("launch", "none")), gui));
        assert!(can_lead(&detected, Some(("launch", "none")), terminal));
        let own = json!({"mcpConfigSource":"agentSettings"});
        assert!(!can_lead(&own, None, gui));
        let routed = json!({"mcpConfigSource":"agentSettings",
            "crossagentMcpRouting":"provider-session"});
        assert!(can_lead(&routed, None, gui));
        assert!(!can_lead(&routed, None, terminal));
    }

    #[test]
    fn only_a_lead_with_a_crew_is_given_the_server() {
        let crew = json!({"crew":{"version":1,"policy":"crew-first","roles":[
            {"id":"build","label":"Build","selection":{"agentKind":"a","model":"m"}}]}});
        assert_eq!(with_crew_tools(crew.clone(), true)["crossagentMcp"], true);
        assert!(with_crew_tools(crew, false)["crossagentMcp"].is_null());
        assert!(with_crew_tools(json!({}), true)["crossagentMcp"].is_null());
    }
}
