//! Chrome native-messaging host for the Poracode browser bridge.
//!
//! Chrome starts this process once per `chrome.runtime.sendNativeMessage`
//! call and speaks one 4-byte little-endian length-prefixed UTF-8 JSON frame
//! on stdin and stdout. The reply is the same
//! `{ type: "bridges", version, bridges }` message the generated JavaScript
//! host returned: every live `{ port, token }` bridge entry, newest first.
//! The extension proves the token to the loopback bridge itself; this host
//! never relays bridge traffic, it only hands over the per-launch token.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Mirrors `CHROME_NATIVE_HOST_ARTIFACT_VERSION` in
/// `src/host/browser/external/chromeNativeHost.ts`; bridge entries of any
/// other version are ignored.
pub const ARTIFACT_VERSION: u32 = 1;

/// Mirrors `CHROME_NATIVE_HOST_PROTOCOL_VERSION` in
/// `src/shared/chromeSidebarProtocol.ts`; requests and replies carry it.
pub const PROTOCOL_VERSION: u32 = 1;

/// The generated JavaScript host rejects any declared body above 65,536 bytes
/// (`if (length > 65536) process.exit(1)`), well inside Chrome's message limit.
pub const MAX_REQUEST_BYTES: usize = 65_536;

/// Overrides the `~/.poracode-chrome-bridge` host directory (launcher/tests).
pub const HOST_DIR_ENV: &str = "PORACODE_CHROME_NATIVE_HOST_DIR";

/// Optional comma-separated extra extension IDs, matching
/// `CHROME_SIDEBAR_EXTENSION_IDS_ENV` in the shared protocol.
pub const EXTENSION_IDS_ENV: &str = "PORACODE_CHROME_EXTENSION_IDS";

const BRIDGES_DIR: &str = "bridges";
const HOST_DIR_NAME: &str = ".poracode-chrome-bridge";
const REPLY_FALLBACK: &[u8] = b"{\"type\":\"bridges\",\"version\":1,\"bridges\":[]}";

/// Extension IDs Poracode trusts; mirrors `CHROME_SIDEBAR_EXTENSION_IDS`.
const DEFAULT_EXTENSION_IDS: [&str; 2] = [
    "idhpcefbiobbcccipohielcldnhobcgm",
    "nebjdbpljbmgchnecchddbiondbcdbbd",
];

/// One live bridge that the extension may dial and authenticate to.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Bridge {
    pub port: u32,
    pub token: String,
}

/// The on-disk bridge entry written by `writeChromeBridgeEntry`.
#[derive(Debug, Deserialize)]
struct BridgeEntry {
    version: u32,
    port: u32,
    token: String,
    pid: u32,
}

/// One stdin read: a complete request, a clean early end, or an overlong frame.
#[derive(Debug, Eq, PartialEq)]
pub enum Frame {
    /// One complete request body.
    Complete(Vec<u8>),
    /// stdin ended before a complete frame; exit 0 without a reply.
    Eof,
    /// The declared length exceeds [`MAX_REQUEST_BYTES`]; exit 1.
    TooLarge,
}

/// Read one native-messaging frame from `reader`.
///
/// The header is always consumed first, so an oversized declaration is
/// rejected without allocating or waiting for its body.
pub fn read_request<R: Read>(reader: &mut R) -> io::Result<Frame> {
    let mut header = [0_u8; 4];
    match reader.read_exact(&mut header) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(Frame::Eof),
        Err(error) => return Err(error),
    }
    let length = u32::from_le_bytes(header) as usize;
    if length > MAX_REQUEST_BYTES {
        return Ok(Frame::TooLarge);
    }
    let mut body = vec![0_u8; length];
    match reader.read_exact(&mut body) {
        Ok(()) => Ok(Frame::Complete(body)),
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Ok(Frame::Eof),
        Err(error) => Err(error),
    }
}

/// Write one native-messaging frame to `writer`.
pub fn write_frame<W: Write>(writer: &mut W, body: &[u8]) -> io::Result<()> {
    let length = u32::try_from(body.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "frame exceeds u32 length"))?;
    writer.write_all(&length.to_le_bytes())?;
    writer.write_all(body)?;
    writer.flush()
}

/// Whether `value` is one of Chrome's 32-character `[a-p]` extension IDs.
#[must_use]
pub fn is_extension_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

/// The trusted extension IDs: the pinned defaults plus a development override.
#[must_use]
pub fn resolve_extension_ids(extra: Option<&str>) -> Vec<String> {
    let mut ids: Vec<String> = DEFAULT_EXTENSION_IDS
        .iter()
        .map(|id| (*id).to_owned())
        .collect();
    let extra = extra
        .into_iter()
        .flat_map(|raw| raw.split(','))
        .map(str::trim);
    for id in extra {
        if is_extension_id(id) && !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

/// Whether any Chrome-supplied argument is a pinned extension origin.
///
/// Chrome enforces the manifest's `allowed_origins` before launching the host;
/// this mirrors the generated host's guard against a mis-registered copy.
#[must_use]
pub fn caller_allowed(args: &[String], extension_ids: &[String]) -> bool {
    args.iter().any(|argument| {
        argument
            .strip_prefix("chrome-extension://")
            .and_then(|rest| rest.strip_suffix('/'))
            .is_some_and(|id| extension_ids.iter().any(|allowed| allowed == id))
    })
}

/// Whether the request is a `getBridges` frame for this protocol version.
#[must_use]
pub fn is_bridge_request(body: &[u8]) -> bool {
    let Ok(request) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    let Some(object) = request.as_object() else {
        return false;
    };
    object.get("type").and_then(Value::as_str) == Some("getBridges")
        && object.get("version").and_then(Value::as_f64) == Some(f64::from(PROTOCOL_VERSION))
}

/// The live bridges published under `host_dir`, newest entry first.
///
/// Unreadable, malformed, foreign-version, unauthenticated (empty token) and
/// dead-process entries are skipped, exactly like the generated JavaScript.
#[must_use]
pub fn live_bridges(host_dir: &Path) -> Vec<Bridge> {
    let Ok(entries) = fs::read_dir(host_dir.join(BRIDGES_DIR)) else {
        return Vec::new();
    };
    let mut live: Vec<(SystemTime, Bridge)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().ends_with(".json"))
        {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<BridgeEntry>(&text) else {
            continue;
        };
        if parsed.version != ARTIFACT_VERSION
            || parsed.pid == 0
            || parsed.token.is_empty()
            || !process_alive(parsed.pid)
        {
            continue;
        }
        let Ok(modified) = fs::metadata(&path).and_then(|metadata| metadata.modified()) else {
            continue;
        };
        live.push((
            modified,
            Bridge {
                port: parsed.port,
                token: parsed.token,
            },
        ));
    }
    live.sort_by_key(|left| std::cmp::Reverse(left.0));
    live.into_iter().map(|(_, bridge)| bridge).collect()
}

/// Serialize the reply frame body for one request.
#[must_use]
pub fn reply_body(host_dir: Option<&Path>, caller_allowed: bool, request: &[u8]) -> Vec<u8> {
    let bridges = if caller_allowed && is_bridge_request(request) {
        host_dir.map(live_bridges).unwrap_or_default()
    } else {
        Vec::new()
    };
    let reply = Reply {
        r#type: "bridges",
        version: PROTOCOL_VERSION,
        bridges: &bridges,
    };
    serde_json::to_vec(&reply).unwrap_or_else(|_| REPLY_FALLBACK.to_vec())
}

/// Handle one host invocation over injected streams and return the exit code.
pub fn run<R: Read, W: Write>(
    args: &[String],
    stdin: &mut R,
    stdout: &mut W,
    host_dir: Option<&Path>,
    extension_ids: &[String],
) -> i32 {
    let allowed_caller = caller_allowed(args, extension_ids);
    match read_request(stdin) {
        Ok(Frame::Complete(request)) => {
            let reply = reply_body(host_dir, allowed_caller, &request);
            if write_frame(stdout, &reply).is_ok() {
                0
            } else {
                1
            }
        }
        Ok(Frame::Eof) => 0,
        Ok(Frame::TooLarge) | Err(_) => 1,
    }
}

/// The `--hello` payload consumed by `scripts/lib/native-helper-prepare.mjs`.
#[must_use]
pub fn hello_payload() -> Value {
    json!({
        "helper": env!("CARGO_PKG_NAME"),
        "helperVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": PROTOCOL_VERSION,
        "platform": platform_name(),
        "arch": arch_name(),
    })
}

/// Write the `--hello` line.
pub fn write_hello<W: Write>(writer: &mut W) -> io::Result<()> {
    writeln!(writer, "{}", hello_payload())?;
    writer.flush()
}

/// Resolve the per-user host directory: explicit override, then `/home`.
#[must_use]
pub fn resolve_host_dir(override_dir: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = override_dir.filter(|dir| !dir.as_os_str().is_empty()) {
        return Some(dir.to_path_buf());
    }
    home.filter(|home| !home.as_os_str().is_empty())
        .map(|home| home.join(HOST_DIR_NAME))
}

#[derive(Serialize)]
struct Reply<'a> {
    r#type: &'static str,
    version: u32,
    bridges: &'a [Bridge],
}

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

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 only probes existence and permission; it sends nothing.
    // EPERM means the pid belongs to another OS user now, never to a bridge of
    // this user, so only success counts as alive (matching the JavaScript host).
    unsafe { libc::kill(pid, 0) == 0 }
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    if pid == 0 {
        return false;
    }
    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(handle) => {
            unsafe {
                let _ = CloseHandle(handle);
            }
            true
        }
        Err(_) => false,
    }
}

#[cfg(not(any(unix, windows)))]
fn process_alive(_pid: u32) -> bool {
    false
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use std::io::Cursor;
    use std::path::Path;

    use serde_json::json;

    use super::*;

    fn framed(body: &[u8]) -> Vec<u8> {
        let mut bytes = u32::try_from(body.len()).unwrap().to_le_bytes().to_vec();
        bytes.extend_from_slice(body);
        bytes
    }

    #[test]
    fn frame_round_trip_preserves_the_body() {
        for body in [b"".as_slice(), b"{}", b"{\"type\":\"getBridges\"}"] {
            let mut encoded = Vec::new();
            write_frame(&mut encoded, body).unwrap();
            assert_eq!(encoded, framed(body));
            let mut cursor = Cursor::new(encoded);
            assert_eq!(
                read_request(&mut cursor).unwrap(),
                Frame::Complete(body.to_vec())
            );
        }
    }

    #[test]
    fn read_request_rejects_an_oversized_declaration_without_reading_its_body() {
        let declared = u32::try_from(MAX_REQUEST_BYTES + 1).unwrap();
        let mut cursor = Cursor::new(declared.to_le_bytes());
        assert_eq!(read_request(&mut cursor).unwrap(), Frame::TooLarge);
    }

    #[test]
    fn read_request_accepts_the_maximum_length() {
        let body = vec![b' '; MAX_REQUEST_BYTES];
        let mut cursor = Cursor::new(framed(&body));
        assert_eq!(read_request(&mut cursor).unwrap(), Frame::Complete(body));
    }

    #[test]
    fn read_request_reports_eof_for_partial_frames() {
        for input in [
            Vec::new(),
            b"\x01".to_vec(),
            b"\x01\x02\x03".to_vec(),
            framed(b"{}")[..5].to_vec(),
        ] {
            let mut cursor = Cursor::new(input);
            assert_eq!(read_request(&mut cursor).unwrap(), Frame::Eof);
        }
    }

    #[test]
    fn bridge_requests_require_the_type_and_protocol_version() {
        assert!(is_bridge_request(br#"{"type":"getBridges","version":1}"#));
        assert!(is_bridge_request(br#"{"type":"getBridges","version":1.0}"#));
        assert!(!is_bridge_request(br#"{"type":"getBridges","version":2}"#));
        assert!(!is_bridge_request(
            br#"{"type":"getBridges","version":"1"}"#
        ));
        assert!(!is_bridge_request(br#"{"type":"other","version":1}"#));
        assert!(!is_bridge_request(br#"[]"#));
        assert!(!is_bridge_request(br#"{"#));
        assert!(!is_bridge_request(b""));
    }

    #[test]
    fn only_pinned_extension_origins_are_allowed() {
        let ids = resolve_extension_ids(None);
        let allowed = vec![
            format!("chrome-extension://{}/", ids[0]),
            "--parent-window=0".to_owned(),
        ];
        assert!(caller_allowed(&allowed, &ids));
        let other = vec![
            format!("chrome-extension://{}/", "a".repeat(32)),
            "--parent-window=0".to_owned(),
        ];
        assert!(!caller_allowed(&other, &ids));
        assert!(!caller_allowed(&[], &ids));
        assert!(!caller_allowed(
            &[format!("chrome-extension://{}//", ids[0])],
            &ids
        ));
    }

    #[test]
    fn extension_id_overrides_are_validated_and_deduplicated() {
        let extra = format!(" {},{}", "b".repeat(32), DEFAULT_EXTENSION_IDS[0]);
        let ids = resolve_extension_ids(Some(&extra));
        assert_eq!(ids.len(), 3);
        assert!(ids.contains(&"b".repeat(32)));
        assert!(
            !resolve_extension_ids(Some("BAD"))
                .iter()
                .any(|id| id == "BAD")
        );
        assert!(
            !resolve_extension_ids(Some(&"z".repeat(32)))
                .iter()
                .any(|id| id.len() == 32 && id.starts_with('z'))
        );
    }

    #[test]
    fn host_dir_prefers_the_override_then_the_home_directory() {
        let override_dir = Path::new("/tmp/host");
        assert_eq!(
            resolve_host_dir(Some(override_dir), Some(Path::new("/home/me"))),
            Some(override_dir.to_path_buf())
        );
        assert_eq!(
            resolve_host_dir(None, Some(Path::new("/home/me"))),
            Some(Path::new("/home/me/.poracode-chrome-bridge").to_path_buf())
        );
        assert_eq!(resolve_host_dir(None, None), None);
    }

    #[test]
    fn hello_reports_the_prepare_contract() {
        let hello = hello_payload();
        assert_eq!(hello["helper"], "poracode-chrome-native-host");
        assert_eq!(hello["helperVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(hello["protocolVersion"], PROTOCOL_VERSION);
        assert!(matches!(
            hello["platform"].as_str(),
            Some("darwin" | "win32" | "linux")
        ));
        assert!(matches!(hello["arch"].as_str(), Some("x64" | "arm64")));
    }

    #[test]
    fn run_answers_one_frame_then_stops() {
        let request = framed(br#"{"type":"getBridges","version":1}"#);
        let mut input = Cursor::new([request.clone(), request].concat());
        let mut output = Vec::new();
        let ids = resolve_extension_ids(None);
        let args = vec![format!("chrome-extension://{}/", ids[0])];
        assert_eq!(run(&args, &mut input, &mut output, None, &ids), 0);
        assert_eq!(
            output,
            framed(&reply_body(
                None,
                true,
                br#"{"type":"getBridges","version":1}"#
            ))
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&output[4..]).unwrap(),
            json!({"type": "bridges", "version": 1, "bridges": []})
        );
    }
}
