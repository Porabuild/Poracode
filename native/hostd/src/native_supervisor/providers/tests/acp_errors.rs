//! A failed ACP request says why, and offers sign-in when that is the reason.

use super::super::acp_errors::{failure, resume_failure};
use super::super::*;

fn rpc(code: i64, message: &str, data: Option<Value>) -> AcpClientError {
    AcpClientError::Rpc {
        code,
        message: message.to_owned(),
        data,
    }
}

#[test]
fn the_standard_auth_error_offers_sign_in() {
    let found = failure(&rpc(-32000, "Authentication required", None), None);
    assert!(found.auth_required);
    assert_eq!(found.message, "Authentication required");
    assert!(!failure(&rpc(-32000, "Server busy", None), None).auth_required);
}

#[test]
fn details_replace_a_bare_internal_error() {
    let error = rpc(
        -32603,
        "Internal error",
        Some(json!({"details":" Quota used up "})),
    );
    assert_eq!(failure(&error, None).message, "Quota used up");
    let private = rpc(
        -32603,
        "internal error: RPC",
        Some(json!({"details":" ", "detail":" 401 Bearer private ", "debug":"hidden"})),
    );
    assert_eq!(failure(&private, None).message, "401 Bearer [redacted]");
    let structured = rpc(
        -32603,
        "Internal error",
        Some(json!({"details":{"key":"private"}})),
    );
    assert_eq!(failure(&structured, None).message, "Internal error");
    let named = rpc(
        -32603,
        "Model unavailable",
        Some(json!({"details":"trace"})),
    );
    assert_eq!(failure(&named, None).message, "Model unavailable");
}

#[test]
fn a_provider_recognizes_its_own_sign_in_errors() {
    let check = super::super::acp_profiles::sign_in_check("gemini");
    let denied = rpc(-32603, "Request failed", Some(json!({"status":"403"})));
    assert!(failure(&denied, check).auth_required);
    let expired = rpc(-32603, "OAuth token expired", None);
    assert!(failure(&expired, check).auth_required);
    assert!(!failure(&expired, super::super::acp_profiles::sign_in_check("qwen")).auth_required);
}

#[test]
fn a_plan_without_the_model_is_not_a_missing_sign_in() {
    let check = super::super::acp_profiles::sign_in_check("kimi");
    let reason = "Your current subscription does not have access to Kimi Code right now. \
                  Upgrade your plan: https://www.kimi.com/code/#pricing";
    let refused = rpc(-32000, &format!("Authentication required: {reason}"), None);
    let found = failure(&refused, check);
    assert!(!found.auth_required);
    assert_eq!(found.message, reason);
    let signed_out = rpc(-32000, "Authentication required: log in first", None);
    let found = failure(&signed_out, check);
    assert!(found.auth_required);
    assert_eq!(found.message, "Authentication required: log in first");
}

#[test]
fn a_rejected_mcp_credential_says_how_to_fix_it() {
    let error = rpc(-32603, "MCP load failed for docs: 401 Unauthorized", None);
    let message = failure(&error, None).message;
    assert!(message.contains("MCP server \"docs\" rejected its saved sign-in"));
}

#[test]
fn a_lost_conversation_is_explained() {
    let lost = rpc(
        -32602,
        "Invalid params",
        Some(json!({"message":"Session not found"})),
    );
    assert!(resume_failure(&lost).contains("no longer recognizes this session"));
    let other = rpc(-32603, "disk full", None);
    assert_eq!(
        resume_failure(&other),
        "This conversation can't be resumed: disk full. Start a new thread to continue."
    );
}
