//! The `manageModelProviders` contract: validates the request and the
//! provider's answer. Which providers have model routes comes from
//! `providers::account_support`.

use serde::{Deserialize, Serialize};

use super::super::agent_cli::AgentTarget;
use super::super::providers::account_support::model_provider_support;
use super::*;

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Operation {
    List,
    Save {
        create: bool,
        revision: String,
        provider: ProviderConfig,
        /// Write-only: omitted keeps the saved credential.
        #[serde(rename = "apiKey", default, skip_serializing_if = "Option::is_none")]
        api_key: Option<String>,
    },
    Remove {
        revision: String,
        #[serde(rename = "providerId")]
        provider_id: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderConfig {
    id: String,
    name: String,
    #[serde(rename = "baseURL")]
    base_url: String,
    protocol: Protocol,
    model_ids: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Protocol {
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
}

#[derive(Deserialize, Serialize)]
struct Listing {
    revision: String,
    catalog: Vec<CatalogEntry>,
    providers: Vec<ConfiguredProvider>,
}

#[derive(Deserialize, Serialize)]
struct CatalogEntry {
    id: String,
    name: String,
    #[serde(rename = "baseURL")]
    base_url: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfiguredProvider {
    #[serde(flatten)]
    config: ProviderConfig,
    custom: bool,
    removable: bool,
    credential_configured: bool,
}

impl DetectionUsageService {
    pub(super) fn manage_model_providers(&self, params: &Value) -> Result<Value, String> {
        let agent_kind = params["agentKind"]
            .as_str()
            .ok_or_else(|| "agentKind is required".to_owned())?;
        let manage = model_provider_support(agent_kind).ok_or_else(|| {
            "This provider does not support model provider management.".to_owned()
        })?;
        let target = AgentTarget::from_env(&params["env"])?;
        let request = validated(params)?;
        Self::refuse_account_change_in_mock_mode()?;
        let answer = manage(&target, &request)?;
        if !matches!(request["action"].as_str(), Some("list")) {
            self.forget_account_status();
        }
        Ok(result(&answer))
    }
}

/// The operation with only its contract fields. Errors name the field and never
/// quote a value: one of them is an API key.
fn validated(params: &Value) -> Result<Value, String> {
    let invalid = |field: &str| format!("Invalid model provider request: {field}.");
    let mut operation: Operation =
        serde_json::from_value(params.clone()).map_err(|_| invalid("operation"))?;
    let bounded = |text: &str, max: usize| !text.is_empty() && text.chars().count() <= max;
    match &mut operation {
        Operation::List => {}
        Operation::Remove {
            revision,
            provider_id,
        } => {
            if !bounded(revision, 128) {
                return Err(invalid("revision"));
            }
            if !bounded(provider_id, 128) {
                return Err(invalid("providerId"));
            }
        }
        Operation::Save {
            revision,
            provider,
            api_key,
            ..
        } => {
            if !bounded(revision, 128) {
                return Err(invalid("revision"));
            }
            if !bounded(&provider.id, 128)
                || provider.id.chars().any(char::is_control)
                || matches!(
                    provider.id.as_str(),
                    "__proto__" | "constructor" | "prototype"
                )
            {
                return Err(invalid("provider.id"));
            }
            provider.name = provider.name.trim().to_owned();
            if provider.name.chars().count() > 256 {
                return Err(invalid("provider.name"));
            }
            if !provider.base_url.is_empty() && !is_provider_url(&provider.base_url) {
                return Err(invalid("provider.baseURL"));
            }
            for model in &mut provider.model_ids {
                *model = model.trim().to_owned();
            }
            if provider.model_ids.len() > 200
                || !provider.model_ids.iter().all(|model| bounded(model, 512))
            {
                return Err(invalid("provider.modelIds"));
            }
            *api_key = api_key
                .take()
                .map(|key| key.trim().to_owned())
                .filter(|key| !key.is_empty());
            if api_key.as_ref().is_some_and(|key| !bounded(key, 16_384)) {
                return Err(invalid("apiKey"));
            }
        }
    }
    serde_json::to_value(operation).map_err(|_| invalid("operation"))
}

fn is_provider_url(value: &str) -> bool {
    value.len() <= 2048
        && url::Url::parse(value).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
        })
}

/// The provider's answer reduced to the result contract, so nothing else it
/// wrote reaches a client.
fn result(answer: &Value) -> Value {
    if answer["ok"] == true
        && let Ok(listing) = Listing::deserialize(answer)
        && let Ok(Value::Object(mut listing)) = serde_json::to_value(listing)
    {
        listing.insert("ok".to_owned(), Value::Bool(true));
        return Value::Object(listing);
    }
    let reason = answer["reason"]
        .as_str()
        .filter(|reason| matches!(*reason, "conflict" | "credential"))
        .unwrap_or("rejected");
    json!({ "ok": false, "reason": reason })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn save(provider: Value, key: &str) -> Value {
        json!({
            "agentKind": "deepseek", "env": { "kind": "native" }, "action": "save",
            "create": true, "revision": "r1", "provider": provider, "apiKey": key,
        })
    }

    fn route() -> Value {
        json!({
            "id": "local", "name": " Local ", "baseURL": "http://localhost:8000/v1",
            "protocol": "openai-completions", "modelIds": ["model"],
        })
    }

    #[test]
    fn requests_keep_only_contract_fields_and_omit_a_blank_key() {
        let request = validated(&save(route(), "  ")).unwrap();
        assert_eq!(request["provider"]["name"], "Local");
        assert!(request.get("apiKey").is_none());
        assert!(request.get("agentKind").is_none());
        assert_eq!(validated(&save(route(), " key ")).unwrap()["apiKey"], "key");
    }

    #[test]
    fn invalid_requests_name_the_field_and_not_the_value() {
        for (field, value) in [
            ("id", json!("__proto__")),
            ("baseURL", json!("http://user:pw@host/v1")),
            ("baseURL", json!("file:///etc/passwd")),
            ("modelIds", json!([" "])),
        ] {
            let mut provider = route();
            provider[field] = value;
            let error = validated(&save(provider, "fixture-secret")).unwrap_err();
            assert_eq!(
                error,
                format!("Invalid model provider request: provider.{field}.")
            );
        }
    }

    #[test]
    fn answers_are_reduced_to_the_result_contract() {
        let mut configured = route();
        configured["custom"] = json!(true);
        configured["removable"] = json!(true);
        configured["credentialConfigured"] = json!(true);
        configured["apiKey"] = json!("fixture-secret");
        let answer = result(&json!({
            "ok": true, "revision": "r2", "catalog": [], "providers": [configured],
            "diagnostics": "fixture-secret",
        }));
        assert_eq!(answer["providers"][0]["credentialConfigured"], true);
        assert!(!answer.to_string().contains("fixture-secret"), "{answer}");
        assert_eq!(
            result(&json!({ "ok": true, "providers": "bad" })),
            json!({ "ok": false, "reason": "rejected" })
        );
        assert_eq!(
            result(&json!({ "ok": false, "reason": "conflict" }))["reason"],
            "conflict"
        );
    }
}
