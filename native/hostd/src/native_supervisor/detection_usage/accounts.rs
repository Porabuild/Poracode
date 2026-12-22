//! Account operations: what each provider supports comes from
//! `providers::account_support`.

use super::super::agent_cli::AgentTarget;
use super::super::providers::account_support::credential_support;
use super::*;

impl DetectionUsageService {
    pub(super) fn manage_agent_credentials(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let remove = match params["action"].as_str() {
            Some("list") => None,
            Some("remove") => Some(
                params["credentialId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| "A credential is required.".to_owned())?,
            ),
            _ => return Err("action is required".to_owned()),
        };
        let manage = credential_support(agent_kind)
            .ok_or_else(|| "This provider does not support credential management.".to_owned())?;
        let target = AgentTarget::from_env(&params["env"])?;
        Self::refuse_account_change_in_mock_mode()?;
        let providers = manage(&target, remove);
        if remove.is_some() {
            self.forget_account_status();
        }
        Ok(json!({ "providers": providers? }))
    }

    /// The next status read must not repeat a sign-in state from before.
    fn forget_account_status(&self) {
        if let Ok(mut cache) = self.account_cache.lock() {
            cache.clear();
        }
    }

    /// Mock agents never sign in or out of a real account.
    fn refuse_account_change_in_mock_mode() -> Result<(), String> {
        if Self::is_mock_agents_mode() {
            return Err(
                "Sign-in changes are unavailable while mock agents are enabled.".to_owned(),
            );
        }
        Ok(())
    }
}
