//! Provider-neutral hook forwarder for Poracode.
//!
//! Args: `poracode-hook <event-name> [--config <path>]`, or `--hello`.
//! Reads a bounded JSON payload from stdin, maps it through the provider's
//! declarative `hook-spec.json`, and POSTs the universal envelope to the
//! loopback hook ingress. Static stdout is emitted even when the POST fails.

pub mod http;
pub mod spec;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Map, Value};

pub use http::{ATTEMPTS, POST_TIMEOUT, RETRY_BACKOFF};
pub use spec::HookSpec;

/// Wire protocol version shared with the supervisor hook ingress.
pub const HOOK_PROTOCOL_VERSION: u64 = 1;
/// Bounded stdin read, matching `MAX_STDIN_CHARS` in the Node runtime.
pub const MAX_STDIN_BYTES: u64 = 2 * 1024 * 1024;
/// Filename of a provider's declarative mapping next to the binary.
pub const HOOK_SPEC_FILE: &str = "hook-spec.json";

/// Environment access, injected for tests.
pub trait Env {
    /// Read an environment variable.
    fn get(&self, key: &str) -> Option<String>;
}

/// Process environment.
pub struct ProcessEnv;

impl Env for ProcessEnv {
    fn get(&self, key: &str) -> Option<String> {
        std::env::var(key).ok()
    }
}

impl Env for HashMap<String, String> {
    fn get(&self, key: &str) -> Option<String> {
        HashMap::get(self, key).cloned()
    }
}

/// Parsed CLI options.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Options {
    /// Native event name.
    pub event: Option<String>,
    /// Explicit `--config` path.
    pub config: Option<PathBuf>,
    /// Print the helper handshake instead of forwarding.
    pub hello: bool,
}

/// Parse CLI arguments (already excluding `argv[0]`).
#[must_use]
pub fn parse_args(args: &[String]) -> Options {
    let mut options = Options::default();
    let mut index = 0;
    while index < args.len() {
        let argument = &args[index];
        if argument == "--hello" {
            options.hello = true;
        } else if argument == "--config" {
            if let Some(value) = args.get(index + 1) {
                options.config = Some(PathBuf::from(value));
                index += 1;
            }
        } else if let Some(value) = argument.strip_prefix("--config=") {
            options.config = Some(PathBuf::from(value));
        } else if options.event.is_none() && !argument.starts_with("--") {
            options.event = Some(argument.clone());
        }
        index += 1;
    }
    options
}

/// `--hello` payload, matching the native helper prepare handshake.
#[must_use]
pub fn hello_payload() -> Value {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    serde_json::json!({
        "helper": "poracode-hook",
        "helperVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": HOOK_PROTOCOL_VERSION,
        "platform": platform,
        "arch": arch,
    })
}

/// Read a bounded JSON payload. Truncated, empty, non-UTF-8, and unparseable
/// input all become `None`, matching the shared Node runtime.
#[must_use]
pub fn read_bounded_json<R: Read>(reader: &mut R, max_bytes: u64) -> Option<Value> {
    let mut bytes = Vec::new();
    let read = reader
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes);
    if read.is_err() {
        return None;
    }
    let truncated = bytes.len() as u64 > max_bytes;
    // Drain the rest so a provider writing a large payload never sees EPIPE
    // when this process exits early. The discarded tail is never buffered.
    if truncated {
        let mut sink = std::io::sink();
        if std::io::copy(reader, &mut sink).is_err() {
            return None;
        }
    }
    if truncated {
        return None;
    }
    let text = String::from_utf8(bytes).ok()?;
    if text.trim().is_empty() {
        return None;
    }
    serde_json::from_str(&text).ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    protocol_version: u64,
    agent_kind: String,
    plugin_version: String,
    ts: u64,
    intent: String,
    extra: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as u64)
}

fn debug_enabled(env: &dyn Env) -> bool {
    match env.get("PORACODE_HOOK_DEBUG") {
        Some(value) => {
            value == "1"
                || value == "true"
                || (!value.is_empty() && value != "0" && value != "false")
        }
        None => false,
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

fn negotiate_protocol(env: &dyn Env) -> u64 {
    let supervisor = env
        .get("PORACODE_HOOK_PROTOCOL_VERSION")
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value != 0)
        .unwrap_or(HOOK_PROTOCOL_VERSION);
    supervisor.min(HOOK_PROTOCOL_VERSION)
}

fn load_spec(config: Option<&Path>) -> Option<HookSpec> {
    let path = match config {
        Some(path) => path.to_path_buf(),
        None => default_config_path()?,
    };
    let raw = std::fs::read_to_string(path).ok()?;
    HookSpec::from_json(&raw).ok()
}

fn default_config_path() -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let directory = executable.parent()?;
    Some(directory.join(HOOK_SPEC_FILE))
}

fn summarize(payload: Option<&Value>) -> String {
    match payload {
        None => "(empty stdin or unparseable JSON)".into(),
        Some(value) => {
            let serialized = value.to_string();
            if serialized.chars().count() <= 2000 {
                serialized
            } else {
                let prefix: String = serialized.chars().take(2000).collect();
                format!("{prefix}... ({} chars total)", serialized.chars().count())
            }
        }
    }
}

/// Run the forwarder with injected IO and environment. Always returns `0` so a
/// provider hook never fails a user turn because the ingress was unreachable.
pub fn run<R: Read, W: Write>(
    args: &[String],
    stdin: &mut R,
    stdout: &mut W,
    env: &dyn Env,
) -> i32 {
    let options = parse_args(args);
    if options.hello {
        let _ = serde_json::to_writer(&mut *stdout, &hello_payload());
        let _ = stdout.write_all(b"\n");
        return 0;
    }
    let Some(event) = options.event.as_deref() else {
        return 0;
    };
    let debug = debug_enabled(env);
    let payload = read_bounded_json(stdin, MAX_STDIN_BYTES);
    let Some(hook_spec) = load_spec(options.config.as_deref()) else {
        if debug {
            let _ = writeln!(
                std::io::stderr(),
                "[poracode-hook] skip: hook spec not found or invalid"
            );
        }
        return 0;
    };
    let resolved_event = hook_spec.resolve_event(event, payload.as_ref());
    let intent = hook_spec.intent_for(&resolved_event, payload.as_ref(), debug);
    let session_id = hook_spec.session_id_for(payload.as_ref());
    let thread_id = non_empty(env.get("PORACODE_THREAD_ID"));
    let agent_kind =
        non_empty(env.get("PORACODE_AGENT_KIND")).unwrap_or_else(|| hook_spec.agent_kind.clone());
    let label = &hook_spec.agent_kind;
    if debug {
        let _ = writeln!(
            std::io::stderr(),
            "[poracode-hook] {label} {event} threadId={} sessionId={} mappedIntent={}",
            thread_id.as_deref().unwrap_or("-"),
            session_id.unwrap_or("-"),
            intent.unwrap_or("-"),
        );
        let _ = writeln!(
            std::io::stderr(),
            "[poracode-hook] payload {}",
            summarize(payload.as_ref())
        );
    }
    let url = non_empty(env.get("PORACODE_HOOK_URL"));
    let secret = non_empty(env.get("PORACODE_HOOK_SECRET"))
        .or_else(|| non_empty(env.get("PORACODE_HOOK_NONCE")));
    if debug && (url.is_none() || secret.is_none()) {
        let _ = writeln!(
            std::io::stderr(),
            "[poracode-hook] skip POST: missing PORACODE_HOOK_URL or PORACODE_HOOK_SECRET"
        );
    }
    if let (Some(url), Some(secret), Some(intent)) = (url, secret, intent) {
        let envelope = Envelope {
            protocol_version: negotiate_protocol(env),
            agent_kind,
            plugin_version: hook_spec.plugin_version.clone(),
            ts: now_ms(),
            intent: intent.to_string(),
            extra: hook_spec.build_extra(event, payload.as_ref()),
            thread_id,
            session_id: session_id.map(str::to_string),
        };
        match serde_json::to_string(&envelope) {
            Ok(body) => {
                let outcome = http::post_with_retry(
                    &url,
                    &secret,
                    &body,
                    ATTEMPTS,
                    RETRY_BACKOFF,
                    POST_TIMEOUT,
                );
                if debug {
                    if outcome.ok {
                        let _ = writeln!(
                            std::io::stderr(),
                            "[poracode-hook] posted intent={intent} for {event}"
                        );
                    } else {
                        let _ = writeln!(
                            std::io::stderr(),
                            "[poracode-status] forward failed: {}",
                            outcome.error.as_deref().unwrap_or("unknown error")
                        );
                    }
                }
            }
            Err(error) => {
                if debug {
                    let _ = writeln!(
                        std::io::stderr(),
                        "[poracode-status] forward failed: {error}"
                    );
                }
            }
        }
    }
    if let Some(response) = hook_spec.stdout_for(event) {
        let _ = stdout.write_all(response.as_bytes());
    }
    0
}
