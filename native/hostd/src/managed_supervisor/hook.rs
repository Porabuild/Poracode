//! Managed-host adapter for the shared provider-neutral hook coordinator.
use poracode_supervisor::hook_coordinator::{
    AgentEventDisposition, HookCoordinator, HookEventRejection,
};
use serde_json::{Value, json};

pub(super) fn accept(params: &Value) -> Result<Value, String> {
    let body = params
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| "invalid hook request".to_owned())?;
    match HookCoordinator::new().accept(body.as_bytes()) {
        Ok(acceptance) => {
            let reply_body = match acceptance.disposition {
                AgentEventDisposition::Accepted => json!({ "ok": true }),
                AgentEventDisposition::AcceptedDowngraded { supported_protocol } => json!({
                    "ok": true,
                    "downgraded": true,
                    "supportedProtocol": supported_protocol,
                }),
            };
            Ok(json!({
                "status": acceptance.http_status(),
                "body": reply_body,
                "envelope": acceptance.envelope,
                "change": acceptance.transition,
            }))
        }
        Err(rejection) => Ok(rejected(rejection)),
    }
}

fn rejected(rejection: HookEventRejection) -> Value {
    let status = rejection.http_status();
    let mut body = json!({ "error": rejection.error_code() });
    if let Some(object) = body.as_object_mut() {
        match rejection {
            HookEventRejection::UpgradeRequired {
                supported_protocol,
                min_protocol,
            } => {
                object.insert("supportedProtocol".to_owned(), json!(supported_protocol));
                object.insert("minProtocol".to_owned(), json!(min_protocol));
            }
            HookEventRejection::InvalidEnvelope { issues } => {
                object.insert("issues".to_owned(), json!(issues));
            }
            HookEventRejection::PayloadTooLarge { .. } | HookEventRejection::InvalidJson { .. } => {
            }
        }
    }
    json!({ "status": status, "body": body })
}

#[cfg(test)]
mod tests {
    use super::*;
    use poracode_supervisor::hook_coordinator::{MIN_PROTOCOL_VERSION, PROTOCOL_VERSION};

    fn event(protocol_version: i64) -> String {
        json!({
            "protocolVersion": protocol_version,
            "agentKind": "claude",
            "pluginVersion": "1.2.3",
            "sessionId": "session-1",
            "threadId": "thread-1",
            "ts": 1_700_000_000_000_u64,
            "intent": "session.turn_started",
            "extra": { "hook": "UserPromptSubmit" }
        })
        .to_string()
    }

    #[test]
    fn accepts_current_envelopes_and_returns_the_validated_value() -> Result<(), String> {
        let response = accept(&json!({ "body": event(PROTOCOL_VERSION) }))?;
        assert_eq!(response["status"], 202);
        assert_eq!(response["body"], json!({ "ok": true }));
        assert_eq!(response["envelope"]["threadId"], "thread-1");
        assert_eq!(response["envelope"]["intent"], "session.turn_started");
        assert_eq!(
            response["change"],
            json!({ "status": "working", "attention": "working" })
        );
        let mut input: Value =
            serde_json::from_str(&event(PROTOCOL_VERSION)).map_err(|error| error.to_string())?;
        input["futureField"] = json!(true);
        let response = accept(&json!({ "body": input.to_string() }))?;
        assert!(response["envelope"].get("futureField").is_none());
        Ok(())
    }

    #[test]
    fn ignores_untrusted_payload_change_and_computes_change_from_intent() -> Result<(), String> {
        let mut input: Value =
            serde_json::from_str(&event(PROTOCOL_VERSION)).map_err(|error| error.to_string())?;
        input["change"] = json!({ "status": "error", "attention": "error" });

        let response = accept(&json!({ "body": input.to_string() }))?;
        assert_eq!(
            response["change"],
            json!({ "status": "working", "attention": "working" })
        );
        assert!(response["envelope"].get("change").is_none());

        input["intent"] = json!("session.started");
        let response = accept(&json!({ "body": input.to_string() }))?;
        assert_eq!(response["change"], Value::Null);
        assert!(response["envelope"].get("change").is_none());
        Ok(())
    }

    #[test]
    fn accepts_safe_integral_exponents_and_rejects_unsafe_integers() -> Result<(), String> {
        let body = event(PROTOCOL_VERSION)
            .replace("\"protocolVersion\":1,", "\"protocolVersion\":1e3,")
            .replace("\"ts\":1700000000000,", "\"ts\":1.7e12,");
        let accepted = accept(&json!({ "body": body }))?;
        assert_eq!(accepted["status"], 200);
        assert_eq!(accepted["envelope"]["protocolVersion"], 1000);
        assert_eq!(accepted["envelope"]["ts"], 1_700_000_000_000_u64);

        let unsafe_timestamp =
            event(PROTOCOL_VERSION).replace("\"ts\":1700000000000,", "\"ts\":9007199254740992,");
        let rejected = accept(&json!({ "body": unsafe_timestamp }))?;
        assert_eq!(rejected["status"], 400);
        assert_eq!(rejected["body"]["error"], "invalid_envelope");

        let invalid_extra = event(PROTOCOL_VERSION).replace(
            "\"extra\":{\"hook\":\"UserPromptSubmit\"}",
            "\"extra\":[\"not a record\"]",
        );
        let rejected = accept(&json!({ "body": invalid_extra }))?;
        assert_eq!(rejected["status"], 400);
        Ok(())
    }

    #[test]
    fn matches_ingress_error_shapes_and_version_downgrade() -> Result<(), String> {
        let malformed = accept(&json!({ "body": "{oops" }))?;
        assert_eq!(malformed["status"], 400);
        assert_eq!(malformed["body"], json!({ "error": "invalid_json" }));

        let old = accept(&json!({ "body": event(MIN_PROTOCOL_VERSION - 1) }))?;
        assert_eq!(old["status"], 426);
        assert_eq!(old["body"]["error"], "upgrade_required");
        assert_eq!(old["body"]["supportedProtocol"], PROTOCOL_VERSION);
        assert_eq!(old["body"]["minProtocol"], MIN_PROTOCOL_VERSION);

        let future = accept(&json!({ "body": event(PROTOCOL_VERSION + 1) }))?;
        assert_eq!(future["status"], 200);
        assert_eq!(
            future["body"],
            json!({ "ok": true, "downgraded": true, "supportedProtocol": PROTOCOL_VERSION })
        );
        assert!(future.get("envelope").is_some());
        Ok(())
    }

    #[test]
    fn reports_oversized_and_invalid_envelopes_in_flat_ingress_shape() -> Result<(), String> {
        let oversized = accept(&json!({ "body": "x".repeat(64 * 1024 + 1) }))?;
        assert_eq!(oversized["status"], 413);
        assert_eq!(oversized["body"], json!({ "error": "payload_too_large" }));

        let invalid = accept(&json!({ "body": "{}" }))?;
        assert_eq!(invalid["status"], 400);
        assert_eq!(invalid["body"]["error"], "invalid_envelope");
        assert!(invalid["body"]["issues"].is_array());
        assert!(invalid.get("envelope").is_none());
        Ok(())
    }
}
