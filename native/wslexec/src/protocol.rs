//! Versioned NDJSON wire surface for the WSL execution-custody service.
//!
//! Request field names mirror `src/supervisor/wsl/wslexec/protocol.ts` so the
//! supervisor client translation stays mechanical. Responses are correlated by
//! `id`; `output`, `exited`, `retired`, and `retirement-unresolved` are
//! unsolicited events routed by `executionId`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const WSLEXEC_PROTOCOL_VERSION: u32 = 1;
pub const HELLO_HELPER: &str = "poracode-wslexec";

fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// The hello line the daemon prints before serving (`--hello` or the first line
/// of `--serve-v1`). The supervisor pins helper identity and protocol version.
pub fn hello_line() -> String {
    json!({
        "helper": HELLO_HELPER,
        "helperVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": WSLEXEC_PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
    })
    .to_string()
}

/// One request line. A `protocolVersion` field is validated by the daemon from
/// the raw frame before this typed envelope is built, so a mismatching future
/// client fails closed even when its request shape is not v1.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestEnvelope {
    pub id: u64,
    pub request: RequestBody,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum RequestBody {
    Spawn(SpawnFields),
    Input(InputFields),
    Resize(ResizeFields),
    Close(CloseFields),
    Shutdown,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnFields {
    /// Absent means the daemon mints a UUID v4.
    #[serde(default)]
    pub execution_id: Option<String>,
    pub command: String,
    #[serde(default)]
    pub argv: Vec<String>,
    pub cwd: String,
    /// Overrides applied on top of the daemon's inherited environment. The
    /// shipped client sends `{}`, which keeps the distro session environment.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub cols: u32,
    pub rows: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputFields {
    pub execution_id: String,
    pub data_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizeFields {
    pub execution_id: String,
    pub cols: u32,
    pub rows: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseFields {
    pub execution_id: String,
    pub mode: String,
}

#[derive(Debug, Clone, Copy)]
pub enum ErrorCode {
    NoExecution,
    Invalid,
    Internal,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoExecution => "ENOEXECUTION",
            Self::Invalid => "EINVAL",
            Self::Internal => "EINTERNAL",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ResponseError>,
}

#[derive(Debug, Serialize)]
pub struct ResponseError {
    pub code: &'static str,
    pub detail: String,
}

impl Response {
    pub fn ok(id: u64, result: Option<Value>) -> Self {
        Self {
            id,
            ok: true,
            result,
            error: None,
        }
    }

    pub fn ack(id: u64) -> Self {
        Self::ok(id, None)
    }

    pub fn err(id: u64, code: ErrorCode, detail: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(ResponseError {
                code: code.as_str(),
                detail: detail.into(),
            }),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "event")]
pub enum Event {
    #[serde(rename = "output")]
    Output {
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    #[serde(rename = "exited")]
    Exited {
        #[serde(rename = "executionId")]
        execution_id: String,
        #[serde(rename = "exitCode", skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        signal: Option<i32>,
    },
    #[serde(rename = "retired")]
    Retired {
        #[serde(rename = "executionId")]
        execution_id: String,
        proof: RetirementProof,
    },
    #[serde(rename = "retirement-unresolved")]
    RetirementUnresolved {
        #[serde(rename = "executionId")]
        execution_id: String,
        detail: String,
    },
}

/// Retirement evidence. `reaped_count` counts tracked pids (leader included)
/// this execution reaped; `empty_since_ms` is how long the descendant set was
/// observed empty before `retired` was emitted.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetirementProof {
    pub reaped_count: u64,
    pub empty_since_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_matches_client_contract() -> Result<(), Box<dyn std::error::Error>> {
        let value: Value = serde_json::from_str(&hello_line())?;
        assert_eq!(
            value.get("helper").and_then(Value::as_str),
            Some(HELLO_HELPER)
        );
        assert_eq!(
            value.get("helperVersion").and_then(Value::as_str),
            Some(env!("CARGO_PKG_VERSION"))
        );
        assert_eq!(
            value.get("protocolVersion").and_then(Value::as_u64),
            Some(u64::from(WSLEXEC_PROTOCOL_VERSION))
        );
        assert!(value.get("platform").and_then(Value::as_str).is_some());
        assert!(value.get("arch").and_then(Value::as_str).is_some());
        assert!(value.get("id").is_none());
        Ok(())
    }

    #[test]
    fn parses_nested_request_envelope() -> Result<(), Box<dyn std::error::Error>> {
        let envelope: RequestEnvelope = serde_json::from_str(
            r#"{"id":7,"request":{"op":"spawn","executionId":"exec-1","command":"/bin/sh","argv":["-l"],"cwd":"/tmp","env":{"TERM":"xterm"},"cols":80,"rows":24}}"#,
        )?;
        assert_eq!(envelope.id, 7);
        match envelope.request {
            RequestBody::Spawn(fields) => {
                assert_eq!(fields.execution_id.as_deref(), Some("exec-1"));
                assert_eq!(fields.command, "/bin/sh");
                assert_eq!(fields.argv, ["-l"]);
                assert_eq!(fields.env.get("TERM").map(String::as_str), Some("xterm"));
                assert_eq!(fields.cols, 80);
                assert_eq!(fields.rows, 24);
            }
            _ => unreachable!("expected spawn"),
        }
        Ok(())
    }

    #[test]
    fn parses_control_requests_and_version() -> Result<(), Box<dyn std::error::Error>> {
        let input: RequestEnvelope = serde_json::from_str(
            r#"{"id":1,"protocolVersion":1,"request":{"op":"input","executionId":"e","dataBase64":"aGk="}}"#,
        )?;
        assert!(matches!(input.request, RequestBody::Input(_)));

        let resize: RequestEnvelope = serde_json::from_str(
            r#"{"id":2,"request":{"op":"resize","executionId":"e","cols":10,"rows":5}}"#,
        )?;
        match resize.request {
            RequestBody::Resize(fields) => {
                assert_eq!(fields.cols, 10);
                assert_eq!(fields.rows, 5);
            }
            _ => unreachable!("expected resize"),
        }

        let close: RequestEnvelope = serde_json::from_str(
            r#"{"id":3,"request":{"op":"close","executionId":"e","mode":"force"}}"#,
        )?;
        match close.request {
            RequestBody::Close(fields) => assert_eq!(fields.mode, "force"),
            _ => unreachable!("expected close"),
        }

        let shutdown: RequestEnvelope =
            serde_json::from_str(r#"{"id":4,"request":{"op":"shutdown"}}"#)?;
        assert!(matches!(shutdown.request, RequestBody::Shutdown));
        Ok(())
    }

    #[test]
    fn events_serialize_exact_contract_names() -> Result<(), Box<dyn std::error::Error>> {
        let output = serde_json::to_value(Event::Output {
            execution_id: "exec-1".to_string(),
            data_base64: "aGk=".to_string(),
        })?;
        assert_eq!(output.get("event").and_then(Value::as_str), Some("output"));
        assert_eq!(
            output.get("executionId").and_then(Value::as_str),
            Some("exec-1")
        );
        assert_eq!(
            output.get("dataBase64").and_then(Value::as_str),
            Some("aGk=")
        );

        let exited = serde_json::to_value(Event::Exited {
            execution_id: "exec-1".to_string(),
            exit_code: Some(42),
            signal: None,
        })?;
        assert_eq!(exited.get("event").and_then(Value::as_str), Some("exited"));
        assert_eq!(exited.get("exitCode").and_then(Value::as_i64), Some(42));
        assert!(exited.get("signal").is_none());

        let retired = serde_json::to_value(Event::Retired {
            execution_id: "exec-1".to_string(),
            proof: RetirementProof {
                reaped_count: 2,
                empty_since_ms: 50,
            },
        })?;
        assert_eq!(
            retired.get("event").and_then(Value::as_str),
            Some("retired")
        );
        assert_eq!(
            retired
                .get("proof")
                .and_then(|proof| proof.get("reapedCount"))
                .and_then(Value::as_u64),
            Some(2)
        );

        let unresolved = serde_json::to_value(Event::RetirementUnresolved {
            execution_id: "exec-1".to_string(),
            detail: "still alive".to_string(),
        })?;
        assert_eq!(
            unresolved.get("event").and_then(Value::as_str),
            Some("retirement-unresolved")
        );
        Ok(())
    }

    #[test]
    fn error_response_uses_pinned_codes() -> Result<(), Box<dyn std::error::Error>> {
        let value = serde_json::to_value(Response::err(3, ErrorCode::NoExecution, "unknown"))?;
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(false));
        assert_eq!(
            value
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Value::as_str),
            Some("ENOEXECUTION")
        );
        assert!(value.get("result").is_none());
        Ok(())
    }
}
