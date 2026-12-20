//! Launch helper configuration envelopes, ported from
//! `src/supervisor/mcp/mcpToolFilterConfig.ts` and `mcpStdioWorker.ts`.
//!
//! Supported envelopes:
//! - `PORACODE_MCP_HTTP_RELAY_CONFIG`: streamable-HTTP host endpoint relay
//!   (`http:` and `https:` URLs)
//! - `PORACODE_MCP_STDIO_CONFIG`: execution-only stdio `cwd`/`env` wrapper
//! - `PORACODE_MCP_FILTER_CONFIG_V3` / `V2` / `V1` / `PORACODE_MCP_FILTER_CONFIG`:
//!   protocol-preserving schema proxy (`schemaOnly: true`), schema depth
//!   limiting (`maxSchemaDepth`), and tool-filtering proxy (`stdio`, streamable
//!   HTTP `http:`/`https:`, or legacy `sse` upstream), including
//!   `isolateConnectionFailures: true`.

use base64::Engine;
use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;

/// `Number.isSafeInteger` upper bound: 2^53 - 1.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Matches `DEFAULT_REQUEST_TIMEOUT_MSEC` in `@modelcontextprotocol/client`.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_millis(60_000);

/// Matches `MCP_STDIO_CONFIG_VERSION` in `mcpToolFilterConfig.ts`; staging
/// verifies `--hello` and the binary refuses every other version before exec.
pub const STDIO_CONFIG_VERSION: u64 = 1;

/// Envelope keys of every Poracode MCP launch helper, matching
/// `MCP_HELPER_CONFIG_ENVS` in `mcpToolFilterConfig.ts`.
pub const MCP_HELPER_CONFIG_ENVS: &[&str] = &[
    "PORACODE_MCP_FILTER_CONFIG",
    "PORACODE_MCP_FILTER_CONFIG_V1",
    "PORACODE_MCP_FILTER_CONFIG_V2",
    "PORACODE_MCP_FILTER_CONFIG_V3",
    "PORACODE_MCP_STDIO_CONFIG",
    "PORACODE_MCP_HTTP_RELAY_CONFIG",
    "PORACODE_PI_MCP",
    "PORACODE_PI_MCP_FILE",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    Missing,
    Unsupported,
    MissingStdio,
    UnsupportedStdio,
    MissingFilter,
    UnsupportedFilterVersion,
    UnsupportedSchemaDepth,
    InvalidSchemaOnly,
    UnsupportedFilter,
}

impl ConfigError {
    pub fn message(self) -> &'static str {
        match self {
            ConfigError::Missing => "Missing MCP relay configuration",
            ConfigError::Unsupported => "Unsupported MCP relay configuration",
            ConfigError::MissingStdio => "Missing MCP stdio launch configuration",
            ConfigError::UnsupportedStdio => "Unsupported MCP stdio launch configuration",
            ConfigError::MissingFilter => "Missing MCP filter configuration",
            ConfigError::UnsupportedFilterVersion => "Unsupported MCP filter configuration version",
            ConfigError::UnsupportedSchemaDepth => "Unsupported MCP schema depth limit",
            ConfigError::InvalidSchemaOnly => {
                "Schema-only MCP configuration cannot filter tools or isolate failures"
            }
            ConfigError::UnsupportedFilter => "Unsupported MCP filter configuration",
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct RelayConfig {
    pub url: String,
    /// Configured headers in document order; session/protocol headers are
    /// appended per request, replacing any same-named configured entry.
    pub headers: Vec<(String, String)>,
    pub timeout: Duration,
    pub disabled_tools: HashSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StdioTransportConfig {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpTransportConfig {
    pub url: String,
    pub headers: Vec<(String, String)>,
}

/// Legacy MCP SSE upstream: the client `GET`s `url` for the `text/event-stream`
/// (the server announces its `endpoint` event with the POST target) and every
/// JSON-RPC message is `POST`ed there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseTransportConfig {
    pub url: String,
    pub headers: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpstreamTransportConfig {
    Stdio(StdioTransportConfig),
    Http(HttpTransportConfig),
    Sse(SseTransportConfig),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StdioLauncherConfig {
    pub transport: StdioTransportConfig,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilterConfig {
    pub server_name: String,
    pub timeout: Duration,
    pub transport: UpstreamTransportConfig,
    pub disabled_tools: HashSet<String>,
    pub omit_invalid_schema_patterns: bool,
    pub max_schema_depth: Option<usize>,
    pub schema_only: bool,
    pub isolate_connection_failures: bool,
}

pub enum LaunchConfig {
    Filter(FilterConfig),
    Stdio(StdioLauncherConfig),
    HttpRelay(RelayConfig),
}

pub fn parse_launch_config(encoded: Option<&str>) -> Result<LaunchConfig, ConfigError> {
    let object = encoded
        .and_then(decode_json_object)
        .ok_or(ConfigError::Unsupported)?;
    if let Some(kind) = object.get("kind") {
        if kind.as_str() != Some("httpRelay")
            || object.get("version").and_then(Value::as_u64) != Some(1)
            || object.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "version" | "kind" | "url" | "headers" | "timeoutMs" | "disabledTools"
                )
            })
            || parse_string_vec(object.get("disabledTools")).is_none()
        {
            return Err(ConfigError::Unsupported);
        }
        return parse_relay_config(encoded).map(LaunchConfig::HttpRelay);
    }
    if object.contains_key("url") {
        return Err(ConfigError::Unsupported);
    }
    match object.get("version").and_then(Value::as_u64) {
        Some(1) => parse_stdio_config(encoded).map(LaunchConfig::Stdio),
        Some(3) => parse_filter_config(encoded, None, None, None).map(LaunchConfig::Filter),
        _ => Err(ConfigError::Unsupported),
    }
}

pub fn load_launch_file(path: &std::path::Path) -> Result<LaunchConfig, ConfigError> {
    use std::fs::{self, OpenOptions};
    use std::io::Read;

    fn is_link(metadata: &fs::Metadata) -> bool {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        }
        #[cfg(not(windows))]
        {
            metadata.file_type().is_symlink()
        }
    }

    if !path.is_absolute()
        || path
            .ancestors()
            .any(|part| !fs::symlink_metadata(part).is_ok_and(|metadata| !is_link(&metadata)))
    {
        return Err(ConfigError::Unsupported);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path).map_err(|_| ConfigError::Unsupported)?;
    let metadata = file.metadata().map_err(|_| ConfigError::Unsupported)?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err(ConfigError::Unsupported);
    }
    const MAX_CONFIG_BYTES: u64 = 1024 * 1024;
    let mut encoded = String::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_string(&mut encoded)
        .map_err(|_| ConfigError::Unsupported)?;
    if encoded.len() as u64 > MAX_CONFIG_BYTES {
        return Err(ConfigError::Unsupported);
    }
    parse_launch_config(Some(&encoded))
}

fn decode_base64url(encoded: &str) -> Option<Vec<u8>> {
    use base64::engine::DecodePaddingMode;
    use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
    let engine = GeneralPurpose::new(
        &base64::alphabet::URL_SAFE,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    engine.decode(encoded).ok()
}

fn decode_json_object(encoded: &str) -> Option<serde_json::Map<String, Value>> {
    let bytes = decode_base64url(encoded)?;
    let text = String::from_utf8(bytes).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    match value {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

/// `new URL(url).protocol` is `"http:"` or `"https:"` with a non-empty
/// authority — the only HTTP(S) shapes the native helper serves.
pub fn is_http_or_https_url(url: &str) -> bool {
    let Ok(uri) = url.parse::<ureq::http::Uri>() else {
        return false;
    };
    matches!(uri.scheme_str(), Some("http" | "https"))
        && uri
            .authority()
            .is_some_and(|authority| !authority.as_str().is_empty())
}

/// Every map value must be a string — the JS helpers reject non-string header
/// and env values, so both helpers fail closed identically.
fn parse_string_map(value: Option<&Value>) -> Option<Vec<(String, String)>> {
    let map = value?.as_object()?;
    let mut entries = Vec::with_capacity(map.len());
    for (name, entry_value) in map {
        entries.push((name.clone(), entry_value.as_str()?.to_string()));
    }
    Some(entries)
}

fn parse_string_vec(value: Option<&Value>) -> Option<Vec<String>> {
    let list = value?.as_array()?;
    let mut items = Vec::with_capacity(list.len());
    for item in list {
        items.push(item.as_str()?.to_string());
    }
    Some(items)
}

fn parse_positive_timeout_ms(value: Option<&Value>) -> Option<Duration> {
    let ms = value
        .and_then(Value::as_f64)
        .filter(|ms| ms.fract() == 0.0 && *ms >= 1.0 && *ms <= MAX_SAFE_INTEGER)?;
    Some(Duration::from_millis(ms as u64))
}

fn parse_stdio_transport(
    transport: &serde_json::Map<String, Value>,
) -> Option<StdioTransportConfig> {
    if transport.get("type").and_then(Value::as_str) != Some("stdio") {
        return None;
    }
    let command = transport
        .get("command")
        .and_then(Value::as_str)
        .filter(|cmd| !cmd.is_empty())?
        .to_string();
    let args = match transport.get("args") {
        None | Some(Value::Null) => Vec::new(),
        other => parse_string_vec(other)?,
    };
    let cwd = match transport.get("cwd") {
        None | Some(Value::Null) => None,
        Some(Value::String(dir)) if dir.is_empty() => None,
        Some(Value::String(dir)) => Some(dir.clone()),
        Some(_) => return None,
    };
    let env = match transport.get("env") {
        None | Some(Value::Null) => Vec::new(),
        other => parse_string_map(other)?,
    };
    Some(StdioTransportConfig {
        command,
        args,
        cwd,
        env,
    })
}

fn parse_upstream_transport(value: Option<&Value>) -> Option<UpstreamTransportConfig> {
    let transport = value?.as_object()?;
    match transport.get("type").and_then(Value::as_str)? {
        "stdio" => parse_stdio_transport(transport).map(UpstreamTransportConfig::Stdio),
        "http" | "sse" => {
            let url = transport
                .get("url")
                .and_then(Value::as_str)
                .filter(|url| is_http_or_https_url(url))?
                .to_string();
            let headers = match transport.get("headers") {
                None | Some(Value::Null) => Vec::new(),
                other => parse_string_map(other)?,
            };
            if transport.get("type").and_then(Value::as_str) == Some("sse") {
                Some(UpstreamTransportConfig::Sse(SseTransportConfig {
                    url,
                    headers,
                }))
            } else {
                Some(UpstreamTransportConfig::Http(HttpTransportConfig {
                    url,
                    headers,
                }))
            }
        }
        _ => None,
    }
}

/// Parses and validates the `PORACODE_MCP_HTTP_RELAY_CONFIG` envelope.
/// `encoded` is the raw env value; `None` or an empty string is the missing
/// case, everything else malformed is unsupported and fails closed before any
/// network use.
pub fn parse_relay_config(encoded: Option<&str>) -> Result<RelayConfig, ConfigError> {
    let Some(encoded) = encoded.filter(|value| !value.is_empty()) else {
        return Err(ConfigError::Missing);
    };
    let object = decode_json_object(encoded).ok_or(ConfigError::Unsupported)?;

    if object.get("version").and_then(Value::as_f64) != Some(1.0) {
        return Err(ConfigError::Unsupported);
    }
    let url = object
        .get("url")
        .and_then(Value::as_str)
        .filter(|url| is_http_or_https_url(url))
        .map(str::to_string);
    let headers = parse_string_map(object.get("headers")).ok_or(ConfigError::Unsupported)?;
    let timeout = parse_positive_timeout_ms(object.get("timeoutMs"));
    let disabled_tools = object
        .get("disabledTools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        });

    let (Some(url), Some(timeout), Some(disabled_tools)) = (url, timeout, disabled_tools) else {
        return Err(ConfigError::Unsupported);
    };

    Ok(RelayConfig {
        url,
        headers,
        timeout,
        disabled_tools,
    })
}

/// Reads `PORACODE_MCP_HTTP_RELAY_CONFIG` from the process environment.
pub fn read_relay_config() -> Result<RelayConfig, ConfigError> {
    parse_relay_config(
        std::env::var("PORACODE_MCP_HTTP_RELAY_CONFIG")
            .ok()
            .as_deref(),
    )
}

/// Parses and validates `PORACODE_MCP_STDIO_CONFIG` (version 1).
pub fn parse_stdio_config(encoded: Option<&str>) -> Result<StdioLauncherConfig, ConfigError> {
    let Some(encoded) = encoded.filter(|value| !value.is_empty()) else {
        return Err(ConfigError::MissingStdio);
    };
    let object = decode_json_object(encoded).ok_or(ConfigError::UnsupportedStdio)?;
    if object.get("version").and_then(Value::as_f64) != Some(STDIO_CONFIG_VERSION as f64) {
        return Err(ConfigError::UnsupportedStdio);
    }
    let transport = object
        .get("server")
        .and_then(Value::as_object)
        .and_then(|server| server.get("transport"))
        .and_then(Value::as_object)
        .and_then(parse_stdio_transport)
        .ok_or(ConfigError::UnsupportedStdio)?;
    Ok(StdioLauncherConfig { transport })
}

/// Reads `PORACODE_MCP_STDIO_CONFIG` from the process environment.
pub fn read_stdio_config() -> Result<StdioLauncherConfig, ConfigError> {
    parse_stdio_config(std::env::var("PORACODE_MCP_STDIO_CONFIG").ok().as_deref())
}

/// Parses and validates `PORACODE_MCP_FILTER_CONFIG_V3` / `V2` / `V1` /
/// unversioned envelopes, matching `readMcpToolFilterConfig` in
/// `mcpToolFilterConfig.ts`.
pub fn parse_filter_config(
    v3: Option<&str>,
    v2: Option<&str>,
    v1: Option<&str>,
    unversioned: Option<&str>,
) -> Result<FilterConfig, ConfigError> {
    let v3 = v3.filter(|value| !value.is_empty());
    let v2 = v2.filter(|value| !value.is_empty());
    let v1 = v1.filter(|value| !value.is_empty());
    let unversioned = unversioned.filter(|value| !value.is_empty());
    let versioned = v3.or(v2).or(v1);
    let Some(encoded) = versioned.or(unversioned) else {
        return Err(ConfigError::MissingFilter);
    };
    let object = decode_json_object(encoded).ok_or(ConfigError::UnsupportedFilter)?;

    if versioned.is_some() {
        let expected = if v3.is_some() {
            3.0
        } else if v2.is_some() {
            2.0
        } else {
            1.0
        };
        if object.get("version").and_then(Value::as_f64) != Some(expected) {
            return Err(ConfigError::UnsupportedFilterVersion);
        }
    }

    let max_schema_depth = match object.get("maxSchemaDepth") {
        None => None,
        Some(other) => {
            let depth = other
                .as_f64()
                .filter(|n| v3.is_some() && n.fract() == 0.0 && *n >= 1.0 && *n <= MAX_SAFE_INTEGER)
                .ok_or(ConfigError::UnsupportedSchemaDepth)?;
            Some(depth as usize)
        }
    };

    let disabled_tools: HashSet<String> = object
        .get("disabledTools")
        .and_then(Value::as_array)
        .ok_or(ConfigError::UnsupportedFilter)?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect();

    let isolate_connection_failures = match object.get("isolateConnectionFailures") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        Some(_) => return Err(ConfigError::UnsupportedFilter),
    };
    let raw_omit_invalid_schema_patterns = match object.get("omitInvalidSchemaPatterns") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err(ConfigError::UnsupportedFilter),
    };
    let schema_only = match object.get("schemaOnly") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        Some(_) => return Err(ConfigError::UnsupportedFilter),
    };

    if schema_only
        && ((v3.is_none() && v2.is_none())
            || !disabled_tools.is_empty()
            || isolate_connection_failures)
    {
        return Err(ConfigError::InvalidSchemaOnly);
    }

    // Matches `mcpToolFilterWorker.ts`: schema-only defaults `omitInvalidSchemaPatterns`
    // to `config.maxSchemaDepth === undefined`, while filter mode defaults to `false`.
    let omit_invalid_schema_patterns = match raw_omit_invalid_schema_patterns {
        Some(flag) => flag,
        None => schema_only && max_schema_depth.is_none(),
    };

    let server = object
        .get("server")
        .and_then(Value::as_object)
        .ok_or(ConfigError::UnsupportedFilter)?;
    let server_name = server
        .get("name")
        .and_then(Value::as_str)
        .ok_or(ConfigError::UnsupportedFilter)?
        .to_string();
    let timeout = match server.get("timeoutMs") {
        None | Some(Value::Null) => DEFAULT_REQUEST_TIMEOUT,
        other => parse_positive_timeout_ms(other).ok_or(ConfigError::UnsupportedFilter)?,
    };
    let transport =
        parse_upstream_transport(server.get("transport")).ok_or(ConfigError::UnsupportedFilter)?;

    Ok(FilterConfig {
        server_name,
        timeout,
        transport,
        disabled_tools,
        omit_invalid_schema_patterns,
        max_schema_depth,
        schema_only,
        isolate_connection_failures,
    })
}

/// Reads the highest-precedence MCP filter envelope from the environment.
pub fn read_filter_config() -> Result<FilterConfig, ConfigError> {
    let v3 = std::env::var("PORACODE_MCP_FILTER_CONFIG_V3").ok();
    let v2 = std::env::var("PORACODE_MCP_FILTER_CONFIG_V2").ok();
    let v1 = std::env::var("PORACODE_MCP_FILTER_CONFIG_V1").ok();
    let unversioned = std::env::var("PORACODE_MCP_FILTER_CONFIG").ok();
    parse_filter_config(
        v3.as_deref(),
        v2.as_deref(),
        v1.as_deref(),
        unversioned.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(config: &str) -> String {
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        URL_SAFE_NO_PAD.encode(config)
    }

    #[test]
    fn scoped_launch_accepts_only_v1_and_v3_envelopes() {
        let server = r#""server":{"name":"test","transport":{"type":"stdio","command":"test"}}"#;
        let stdio = encode(&format!(r#"{{"version":1,{server}}}"#));
        let filter = encode(&format!(r#"{{"version":3,"disabledTools":[],{server}}}"#));
        assert!(matches!(
            parse_launch_config(Some(&stdio)),
            Ok(LaunchConfig::Stdio(_))
        ));
        assert!(matches!(
            parse_launch_config(Some(&filter)),
            Ok(LaunchConfig::Filter(_))
        ));
        assert!(parse_launch_config(Some(&encode(r#"{"version":3}"#))).is_err());
        assert!(parse_launch_config(Some(&encode(r#"{"version":2}"#))).is_err());
        assert!(parse_launch_config(None).is_err());
    }

    #[test]
    fn scoped_http_relay_requires_unambiguous_explicit_kind() {
        let valid = encode(
            r#"{"version":1,"kind":"httpRelay","url":"http://127.0.0.1:8123/mcp","headers":{"Authorization":"Bearer fixture"},"timeoutMs":5000,"disabledTools":[]}"#,
        );
        let parsed = parse_launch_config(Some(&valid));
        assert!(matches!(&parsed, Ok(LaunchConfig::HttpRelay(_))));
        if let Ok(LaunchConfig::HttpRelay(config)) = parsed {
            assert_eq!(config.url, "http://127.0.0.1:8123/mcp");
            assert_eq!(
                config.headers,
                vec![("Authorization".to_owned(), "Bearer fixture".to_owned())]
            );
            assert_eq!(config.timeout, Duration::from_millis(5000));
        }

        for invalid in [
            r#"{"version":1,"kind":"unknown","url":"http://127.0.0.1/mcp","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"kind":"httpRelay","server":{},"url":"http://127.0.0.1/mcp","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":3,"kind":"httpRelay","url":"http://127.0.0.1/mcp","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"kind":null,"server":{}}"#,
            r#"{"version":1,"kind":"httpRelay","url":"http://127.0.0.1/mcp","headers":{},"timeoutMs":1,"disabledTools":[null]}"#,
            r#"{"version":1,"url":"http://127.0.0.1/mcp","server":{}}"#,
        ] {
            assert!(parse_launch_config(Some(&encode(invalid))).is_err());
        }
    }

    fn valid_json() -> String {
        r#"{"version":1,"url":"http://127.0.0.1:8123/mcp","headers":{"x-a":"b"},"timeoutMs":5000,"disabledTools":["slow_tool"]}"#
            .to_string()
    }

    #[test]
    fn parses_valid_config() {
        let config = parse_relay_config(Some(&encode(&valid_json()))).unwrap();
        assert_eq!(config.url, "http://127.0.0.1:8123/mcp");
        assert_eq!(config.headers, vec![("x-a".to_string(), "b".to_string())]);
        assert_eq!(config.timeout, Duration::from_millis(5000));
        assert!(config.disabled_tools.contains("slow_tool"));
    }

    #[test]
    fn accepts_padded_base64url() {
        use base64::engine::general_purpose::URL_SAFE;
        let padded = URL_SAFE.encode(valid_json());
        assert!(parse_relay_config(Some(&padded)).is_ok());
    }

    #[test]
    fn missing_or_empty_is_missing() {
        assert_eq!(parse_relay_config(None), Err(ConfigError::Missing));
        assert_eq!(parse_relay_config(Some("")), Err(ConfigError::Missing));
    }

    #[test]
    fn rejects_bad_envelopes() {
        for json in [
            r#"{"version":2,"url":"http://h/","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":"1","url":"http://h/","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"url":"https:///no-authority","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"url":"ftp://h/","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"url":"not a url","headers":{},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1}"#,
            r#"{"version":1,"url":"http://h/","headers":{},"timeoutMs":0,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":{},"timeoutMs":-5,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":{},"timeoutMs":1.5,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":{},"timeoutMs":"500","disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":{},"timeoutMs":9007199254740992,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":[],"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":"x","timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":{"a":5},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":{"a":null},"timeoutMs":1,"disabledTools":[]}"#,
            r#"{"version":1,"url":"http://h/","headers":{},"timeoutMs":1,"disabledTools":{}}"#,
            r#"[1,2,3]"#,
            r#""str""#,
            r#"null"#,
        ] {
            assert_eq!(
                parse_relay_config(Some(&encode(json))),
                Err(ConfigError::Unsupported),
                "expected rejection: {json}"
            );
        }
    }

    #[test]
    fn rejects_malformed_base64_and_json() {
        assert_eq!(
            parse_relay_config(Some("!!!not-base64!!!")),
            Err(ConfigError::Unsupported)
        );
        let not_json = encode("this is not json");
        assert_eq!(
            parse_relay_config(Some(&not_json)),
            Err(ConfigError::Unsupported)
        );
    }

    #[test]
    fn non_string_disabled_tools_are_ignored_like_the_js_set() {
        let config = parse_relay_config(Some(&encode(
            r#"{"version":1,"url":"http://h/","headers":{},"timeoutMs":1,"disabledTools":["a",5,null,{"x":1}]}"#,
        )))
        .unwrap();
        assert_eq!(config.disabled_tools.len(), 1);
        assert!(config.disabled_tools.contains("a"));
    }

    #[test]
    fn parses_stdio_launcher_config_and_rejects_bad_versions() {
        let ok = parse_stdio_config(Some(&encode(
            r#"{"version":1,"server":{"transport":{"type":"stdio","command":"node","args":["s.js"],"cwd":"/tmp","env":{"A":"1"}}}}"#,
        )))
        .unwrap();
        assert_eq!(ok.transport.command, "node");
        assert_eq!(ok.transport.args, vec!["s.js"]);
        assert_eq!(ok.transport.cwd.as_deref(), Some("/tmp"));
        assert_eq!(ok.transport.env, vec![("A".to_string(), "1".to_string())]);

        assert_eq!(
            parse_stdio_config(Some(&encode(
                r#"{"version":0,"server":{"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
            ))),
            Err(ConfigError::UnsupportedStdio)
        );
    }

    #[test]
    fn parses_filter_configs_and_enforces_version_and_schema_only_guards() {
        let v2_schema = encode(
            r#"{"version":2,"schemaOnly":true,"omitInvalidSchemaPatterns":true,"disabledTools":[],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        let parsed = parse_filter_config(None, Some(&v2_schema), None, None).unwrap();
        assert!(parsed.schema_only);
        assert!(parsed.omit_invalid_schema_patterns);
        assert_eq!(parsed.max_schema_depth, None);

        // V3 schema-only with maxSchemaDepth and omitted omitInvalidSchemaPatterns defaults
        // omit_invalid_schema_patterns to false, matching `mcpToolFilterWorker.ts`.
        let v3_depth_only = encode(
            r#"{"version":3,"schemaOnly":true,"maxSchemaDepth":10,"disabledTools":[],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        let parsed_v3 = parse_filter_config(Some(&v3_depth_only), None, None, None).unwrap();
        assert!(parsed_v3.schema_only);
        assert!(!parsed_v3.omit_invalid_schema_patterns);
        assert_eq!(parsed_v3.max_schema_depth, Some(10));

        // V3 with both maxSchemaDepth and omitInvalidSchemaPatterns: true enables both.
        let v3_both = encode(
            r#"{"version":3,"schemaOnly":true,"maxSchemaDepth":10,"omitInvalidSchemaPatterns":true,"disabledTools":[],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        let parsed_v3_both = parse_filter_config(Some(&v3_both), None, None, None).unwrap();
        assert!(parsed_v3_both.omit_invalid_schema_patterns);
        assert_eq!(parsed_v3_both.max_schema_depth, Some(10));

        // Invalid maxSchemaDepth or maxSchemaDepth outside V3 fails closed.
        let v3_zero = encode(
            r#"{"version":3,"schemaOnly":true,"maxSchemaDepth":0,"disabledTools":[],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        assert_eq!(
            parse_filter_config(Some(&v3_zero), None, None, None),
            Err(ConfigError::UnsupportedSchemaDepth)
        );
        let v2_with_depth = encode(
            r#"{"version":2,"schemaOnly":true,"maxSchemaDepth":10,"disabledTools":[],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        assert_eq!(
            parse_filter_config(None, Some(&v2_with_depth), None, None),
            Err(ConfigError::UnsupportedSchemaDepth)
        );

        // schemaOnly with disabled tools fails closed.
        let bad_schema = encode(
            r#"{"version":2,"schemaOnly":true,"disabledTools":["x"],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        assert_eq!(
            parse_filter_config(None, Some(&bad_schema), None, None),
            Err(ConfigError::InvalidSchemaOnly)
        );

        // Failure isolation is a native filter mode; schema-only still refuses it.
        let isolated = encode(
            r#"{"version":1,"isolateConnectionFailures":true,"disabledTools":[],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        let parsed_isolated = parse_filter_config(None, None, Some(&isolated), None).unwrap();
        assert!(parsed_isolated.isolate_connection_failures);
        assert!(!parsed_isolated.schema_only);
        let schema_isolated = encode(
            r#"{"version":2,"schemaOnly":true,"isolateConnectionFailures":true,"disabledTools":[],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"stdio","command":"node","args":[],"env":{}}}}"#,
        );
        assert_eq!(
            parse_filter_config(None, Some(&schema_isolated), None, None),
            Err(ConfigError::InvalidSchemaOnly)
        );

        // https upstreams are accepted natively (TLS via rustls).
        let https_filter = encode(
            r#"{"disabledTools":["x"],"server":{"name":"s","timeoutMs":1000,"transport":{"type":"http","url":"https://example.com/mcp","headers":{}}}}"#,
        );
        let parsed_https = parse_filter_config(None, None, None, Some(&https_filter)).unwrap();
        assert_eq!(
            parsed_https.transport,
            UpstreamTransportConfig::Http(HttpTransportConfig {
                url: "https://example.com/mcp".to_string(),
                headers: Vec::new(),
            })
        );

        // Legacy SSE upstreams are accepted natively over http and https.
        for url in ["http://127.0.0.1:8123/sse", "https://example.com/sse"] {
            let sse_filter = encode(&format!(
                r#"{{"disabledTools":[],"server":{{"name":"s","timeoutMs":1000,"transport":{{"type":"sse","url":"{url}","headers":{{"x-a":"b"}}}}}}}}"#
            ));
            let parsed_sse = parse_filter_config(None, None, None, Some(&sse_filter)).unwrap();
            assert_eq!(
                parsed_sse.transport,
                UpstreamTransportConfig::Sse(SseTransportConfig {
                    url: url.to_string(),
                    headers: vec![("x-a".to_string(), "b".to_string())],
                })
            );
        }

        // Unsupported upstream schemes and missing authorities fail closed.
        for transport in [
            r#"{"type":"sse","url":"ftp://example.com/sse","headers":{}}"#,
            r#"{"type":"http","url":"https:///mcp","headers":{}}"#,
            r#"{"type":"websocket","url":"http://127.0.0.1:8123/mcp","headers":{}}"#,
        ] {
            let bad = encode(&format!(
                r#"{{"disabledTools":[],"server":{{"name":"s","timeoutMs":1000,"transport":{transport}}}}}"#
            ));
            assert_eq!(
                parse_filter_config(None, None, None, Some(&bad)),
                Err(ConfigError::UnsupportedFilter),
                "expected rejection: {transport}"
            );
        }
    }

    #[test]
    fn accepts_https_relay_config() {
        let config = parse_relay_config(Some(&encode(
            r#"{"version":1,"url":"https://example.com/mcp","headers":{},"timeoutMs":5000,"disabledTools":[]}"#,
        )))
        .unwrap();
        assert_eq!(config.url, "https://example.com/mcp");
        assert!(is_http_or_https_url("https://example.com/mcp"));
        assert!(is_http_or_https_url("http://127.0.0.1:8123/mcp"));
        assert!(!is_http_or_https_url("https:///mcp"));
        assert!(!is_http_or_https_url("ftp://example.com/mcp"));
        assert!(!is_http_or_https_url("/relative/path"));
    }
}
