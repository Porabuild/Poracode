//! Versioned NDJSON wire surface for the WSL filesystem service.
//!
//! Paths are relative to a distro-local root. The Windows client preserves
//! filesystem error codes because callers branch on them.

use serde::{Deserialize, Serialize};

pub const WSLFS_PROTOCOL_VERSION: u32 = 2;
pub const HELLO_HELPER: &str = "poracode-wslfs";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsRequest {
    pub protocol_version: u32,
    pub id: u64,
    pub kind: String,
    #[serde(default)]
    pub project_root: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub content_base64: Option<String>,
    #[serde(default)]
    pub expected_mtime_ms: Option<f64>,
    #[serde(default)]
    pub max_bytes: Option<u64>,
    #[serde(default)]
    pub recursive: Option<bool>,
    #[serde(default)]
    pub force: Option<bool>,
    #[serde(default)]
    pub follow: Option<bool>,
    #[serde(default)]
    pub include_child_count: Option<bool>,
    pub max_entries: Option<usize>,
    #[serde(default)]
    pub ignore: Vec<String>,
    pub file_name: Option<String>,
    pub newest_first: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsResponse {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
}

impl FsResponse {
    pub fn ok(id: u64, result: serde_json::Value) -> Self {
        Self {
            id,
            error: None,
            code: None,
            status: None,
            result: Some(result),
        }
    }

    pub fn err(id: u64, status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            id,
            error: Some(message.into()),
            code: Some(code.to_string()),
            status: Some(status),
            result: None,
        }
    }

    pub fn internal(id: u64, message: impl Into<String>) -> Self {
        Self::err(id, 500, "EINTERNAL", message)
    }
}
