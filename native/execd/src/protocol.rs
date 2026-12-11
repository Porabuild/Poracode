//! Closed, bounded executor protocol and durable identity types.
use std::collections::BTreeMap;
use std::io::{self, BufRead};
use std::sync::atomic::{AtomicU8, Ordering};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use poracode_framing::{FrameLimit, encode_json_frame, encode_pty_output_frame};
use poracode_terminal::{OscEvent, OscShellEvent};
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value, json};
use uuid::Uuid;

pub mod v3;

pub const PROTOCOL_VERSION: u64 = 5;
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const FRAME_LIMIT: FrameLimit = FrameLimit::new(MAX_FRAME_BYTES);

/// Wire framing for executor replies. The executor process serves exactly one
/// mode, chosen at startup, so the mode is process-wide rather than carried on
/// every frame. Requests stay newline-delimited JSON in both modes; the
/// handshake frames (`server-challenge`, `connect`, `connect-accept`) are
/// always newline-delimited and binary framing begins after authentication.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Framing {
    Ndjson = 0,
    Binary = 1,
}

static FRAMING: AtomicU8 = AtomicU8::new(Framing::Ndjson as u8);

pub fn set_framing(framing: Framing) {
    FRAMING.store(framing as u8, Ordering::Release);
}

pub fn framing() -> Framing {
    if FRAMING.load(Ordering::Acquire) == Framing::Binary as u8 {
        Framing::Binary
    } else {
        Framing::Ndjson
    }
}

/// The opt-in switch is `PORACODE_EXECD_BINARY_FRAMING=1` (or `true`); every
/// other value keeps the backward-compatible newline-delimited protocol.
pub fn framing_value(value: Option<&str>) -> Framing {
    match value {
        Some(value) if value == "1" || value.eq_ignore_ascii_case("true") => Framing::Binary,
        _ => Framing::Ndjson,
    }
}

pub fn framing_from_env() -> Framing {
    framing_value(
        std::env::var("PORACODE_EXECD_BINARY_FRAMING")
            .ok()
            .as_deref(),
    )
}

/// Encode one control reply in the active framing. Newline framing keeps its
/// historical bound, which includes the terminating newline.
pub fn encode_control_frame(
    identity: &Identity,
    framing: Framing,
    kind: &str,
    fields: Value,
) -> Result<Vec<u8>, ()> {
    let frame = identity.frame(kind, fields);
    match framing {
        Framing::Ndjson => {
            let mut bytes = frame.to_string().into_bytes();
            bytes.push(b'\n');
            if bytes.len() > MAX_FRAME_BYTES {
                return Err(());
            }
            Ok(bytes)
        }
        Framing::Binary => {
            encode_json_frame(FRAME_LIMIT, frame.to_string().as_bytes()).map_err(|_| ())
        }
    }
}

/// Encode one PTY output chunk. Binary framing carries the raw bytes; the
/// newline path keeps its base64 JSON field for older clients.
pub fn encode_output_frame(
    identity: &Identity,
    framing: Framing,
    execution: &Execution,
    from_byte: u64,
    data: &[u8],
) -> Result<Vec<u8>, ()> {
    let length = u64::try_from(data.len()).map_err(|_| ())?;
    let to_byte = from_byte.checked_add(length).ok_or(())?;
    match framing {
        Framing::Binary => encode_pty_output_frame(
            FRAME_LIMIT,
            &execution.generation_id,
            from_byte,
            to_byte,
            data,
        )
        .map_err(|_| ()),
        Framing::Ndjson => {
            let mut fields = match execution.fields() {
                Value::Object(fields) => fields,
                _ => return Err(()),
            };
            fields.insert("fromByte".to_owned(), json!(from_byte));
            fields.insert("toByte".to_owned(), json!(to_byte));
            fields.insert("data".to_owned(), json!(STANDARD.encode(data)));
            encode_control_frame(identity, framing, "output", Value::Object(fields))
        }
    }
}
/// The opt-in switch for structured OSC control events is
/// `PORACODE_EXECD_TERMINAL_OSC=1` (or `true`); every other value keeps the
/// historical control-frame set.
pub fn terminal_osc_value(value: Option<&str>) -> bool {
    match value {
        Some(value) => value == "1" || value.eq_ignore_ascii_case("true"),
        None => false,
    }
}

pub fn terminal_osc_enabled() -> bool {
    terminal_osc_value(std::env::var("PORACODE_EXECD_TERMINAL_OSC").ok().as_deref())
}

fn shell_event_fields(event: &OscShellEvent) -> Value {
    match event {
        OscShellEvent::PromptStart => json!({"kind":"prompt-start"}),
        OscShellEvent::PromptEnd => json!({"kind":"prompt-end"}),
        OscShellEvent::CommandPreExec => json!({"kind":"command-pre-exec"}),
        OscShellEvent::CommandFinished { exit_code } => {
            json!({"kind":"command-finished","exitCode":exit_code})
        }
        OscShellEvent::CommandLine { command, nonce } => {
            json!({"kind":"command-line","command":command,"nonce":nonce})
        }
        OscShellEvent::Property { key, value } => {
            json!({"kind":"property","key":key,"value":value})
        }
    }
}

fn osc_event_fields(event: &OscEvent) -> Value {
    match event {
        OscEvent::Title { code, text } => json!({"kind":"title","code":code,"text":text}),
        OscEvent::Cwd { path } => json!({"kind":"cwd","path":path}),
        OscEvent::Notification {
            code,
            title,
            body,
            payload,
        } => json!({"kind":"notification","code":code,"title":title,"body":body,"payload":payload}),
        OscEvent::Shell { code, event } => json!({
            "kind":"shell","code":code,"event":shell_event_fields(event)
        }),
        OscEvent::ProgramStatus {
            code,
            state,
            kind,
            app,
        } => json!({
            "kind":"program-status","code":code,"state":state.as_str(),"reason":kind,"app":app
        }),
    }
}

/// Encode one opt-in `terminal-osc` control frame carrying OSC events
/// extracted from a PTY output chunk. The frame is additive: PTY output
/// payload frames keep their existing shape in both framings. An empty event
/// list is never encoded.
pub fn encode_terminal_osc_frame(
    identity: &Identity,
    framing: Framing,
    execution: &Execution,
    events: &[OscEvent],
    latest_title: Option<&str>,
    latest_cwd: Option<&str>,
) -> Result<Vec<u8>, ()> {
    if events.is_empty() {
        return Err(());
    }
    let Value::Object(mut fields) = execution.fields() else {
        return Err(());
    };
    fields.insert(
        "events".to_owned(),
        Value::Array(events.iter().map(osc_event_fields).collect()),
    );
    fields.insert("latestTitle".to_owned(), json!(latest_title));
    fields.insert("latestCwd".to_owned(), json!(latest_cwd));
    encode_control_frame(identity, framing, "terminal-osc", Value::Object(fields))
}

#[derive(Clone, Debug)]
pub struct Identity {
    pub root_id: String,
}

impl Identity {
    pub fn new(root_id: String) -> Result<Self, ()> {
        if !is_uuid(&root_id) {
            return Err(());
        }
        Ok(Self { root_id })
    }

    pub fn frame(&self, kind: &str, fields: Value) -> Value {
        let mut frame = fields.as_object().cloned().unwrap_or_default();
        frame.insert("v".into(), json!(PROTOCOL_VERSION));
        frame.insert("rootId".into(), json!(self.root_id));
        frame.insert("type".into(), json!(kind));
        Value::Object(frame)
    }
}

pub fn is_uuid(s: &str) -> bool {
    Uuid::parse_str(s).is_ok_and(|id| {
        let bytes = id.as_bytes();
        id.hyphenated().to_string().eq_ignore_ascii_case(s)
            && (bytes.iter().all(|byte| *byte == 0)
                || bytes.iter().all(|byte| *byte == 0xff)
                || ((1..=8).contains(&(bytes[6] >> 4)) && bytes[8] & 0xc0 == 0x80))
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Authority {
    pub epoch: u64,
    pub instance: String,
}
impl Authority {
    pub fn fields(&self) -> Value {
        json!({"rootEpoch": self.epoch, "authorityInstanceId": self.instance})
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Execution {
    pub operation_id: String,
    pub operation_seq: u64,
    pub generation_id: String,
    pub lease_id: String,
    pub stream_id: String,
}
impl Execution {
    pub fn fields(&self) -> Value {
        json!({"operationId":self.operation_id, "operationSeq":self.operation_seq,
            "executionGenerationId":self.generation_id, "leaseId":self.lease_id,
            "streamGenerationId":self.stream_id})
    }
}

#[derive(Debug)]
pub struct Start {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug)]
pub enum Action {
    Input { seq: u64, bytes: Vec<u8> },
    Resize { cols: u16, rows: u16 },
    Pause,
    Resume,
    Clear,
    Close,
}

#[derive(Debug)]
pub enum Request {
    Open(Authority),
    Inventory(Authority),
    Shutdown(Authority),
    Start {
        authority: Authority,
        execution: Execution,
        scope: String,
        start: Start,
    },
    Readopt {
        authority: Authority,
        execution: Execution,
        executor_instance_id: String,
        executor_store_id: String,
        pid: u32,
        creation_ticks: String,
        incarnation: u64,
        new_lease_id: String,
        committed_high_water_byte: u64,
        preserved_stream_generation_id: String,
    },
    Renew(Execution),
    OutputAck {
        execution: Execution,
        committed_high_water_byte: u64,
    },
    CollectFinal {
        execution: Execution,
        committed_high_water_byte: u64,
    },
    Action {
        execution: Execution,
        action: Action,
    },
}

impl From<v3::Request> for Request {
    fn from(request: v3::Request) -> Self {
        match request {
            v3::Request::Open(a) => Self::Open(a),
            v3::Request::Inventory(a) => Self::Inventory(a),
            v3::Request::Shutdown(a) => Self::Shutdown(a),
            v3::Request::Start {
                authority,
                execution,
                scope,
                start,
            } => Self::Start {
                authority,
                execution,
                scope,
                start,
            },
            v3::Request::Readopt {
                authority,
                execution,
                executor_instance_id,
                executor_store_id,
                pid,
                creation_ticks,
                incarnation,
                new_lease_id,
                committed_high_water_byte,
                preserved_stream_generation_id,
            } => Self::Readopt {
                authority,
                execution,
                executor_instance_id,
                executor_store_id,
                pid,
                creation_ticks,
                incarnation,
                new_lease_id,
                committed_high_water_byte,
                preserved_stream_generation_id,
            },
            v3::Request::Renew(execution) => Self::Renew(execution),
            v3::Request::OutputAck {
                execution,
                committed_high_water_byte,
            } => Self::OutputAck {
                execution,
                committed_high_water_byte,
            },
            v3::Request::CollectFinal {
                execution,
                committed_high_water_byte,
            } => Self::CollectFinal {
                execution,
                committed_high_water_byte,
            },
            v3::Request::Action { execution, action } => Self::Action { execution, action },
        }
    }
}

// serde_json::Value alone silently accepts duplicate keys, including in env.
struct Unique(Value);
impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct UniqueVisitor;
        impl<'de> Visitor<'de> for UniqueVisitor {
            type Value = Unique;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON value without duplicate object keys")
            }
            fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<Unique, E> {
                Ok(Unique(Value::Bool(v)))
            }
            fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Unique, E> {
                Number::from_f64(v)
                    .map(|n| Unique(Value::Number(n)))
                    .ok_or_else(|| E::custom("invalid number"))
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_none<E: serde::de::Error>(self) -> Result<Unique, E> {
                Ok(Unique(Value::Null))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Unique, E> {
                Ok(Unique(Value::Null))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
                let mut values = Vec::new();
                while let Some(Unique(v)) = a.next_element()? {
                    values.push(v);
                }
                Ok(Unique(Value::Array(values)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
                let mut values = Map::new();
                while let Some((key, Unique(value))) = a.next_entry::<String, Unique>()? {
                    if values.insert(key, value).is_some() {
                        return Err(serde::de::Error::custom("duplicate field"));
                    }
                }
                Ok(Unique(Value::Object(values)))
            }
        }
        deserializer.deserialize_any(UniqueVisitor)
    }
}

fn take_string(fields: &mut Map<String, Value>, key: &str) -> Result<String, ()> {
    fields
        .remove(key)
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or(())
}
fn take_number(fields: &mut Map<String, Value>, key: &str) -> Result<u64, ()> {
    fields
        .remove(key)
        .and_then(|v| v.as_u64())
        .filter(|v| *v <= MAX_SAFE_INTEGER)
        .ok_or(())
}
fn positive(fields: &mut Map<String, Value>, key: &str) -> Result<u64, ()> {
    take_number(fields, key).and_then(|v| if v > 0 { Ok(v) } else { Err(()) })
}
/// Byte positions and high-waters are zero-based: zero is the valid initial
/// value, unlike the strictly-positive sequence and epoch numbers.
fn cursor(fields: &mut Map<String, Value>, key: &str) -> Result<u64, ()> {
    take_number(fields, key)
}
fn uuid(fields: &mut Map<String, Value>, key: &str) -> Result<String, ()> {
    let value = take_string(fields, key)?;
    if is_uuid(&value) { Ok(value) } else { Err(()) }
}
fn dimension(fields: &mut Map<String, Value>, key: &str) -> Result<u16, ()> {
    let n = positive(fields, key)?;
    if n > 32767 {
        return Err(());
    }
    u16::try_from(n).map_err(|_| ())
}
fn text_valid(value: &str, max: usize, nonempty: bool) -> bool {
    (!nonempty || !value.is_empty()) && !value.contains('\0') && value.encode_utf16().count() <= max
}
/// The byte limit includes the terminating newline.
pub fn read_frame(reader: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    let mut result = Vec::new();
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return if result.is_empty() {
                Ok(None)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "incomplete frame",
                ))
            };
        }
        let len = chunk
            .iter()
            .position(|b| *b == b'\n')
            .map_or(chunk.len(), |i| i + 1);
        if result.len().saturating_add(len) > MAX_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "frame too large",
            ));
        }
        let ended = chunk[len - 1] == b'\n';
        result.extend_from_slice(&chunk[..len]);
        reader.consume(len);
        if ended {
            result.pop();
            return Ok(Some(result));
        }
    }
}

// Used only for tests that exercise the map's duplicate-key behavior.
#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use poracode_framing::{FRAME_KIND_JSON, FRAME_KIND_PTY_OUTPUT, Frame, decode_frame};
    use std::io::{BufReader, Cursor};

    const ROOT: &str = "3b241101-e2bb-4255-8caf-4136c566a962";
    const GENERATION: &str = "3b241101-e2bb-4255-8caf-4136c566a963";
    const LEASE: &str = "3b241101-e2bb-4255-8caf-4136c566a964";
    const STREAM: &str = "3b241101-e2bb-4255-8caf-4136c566a965";

    fn execution() -> Execution {
        Execution {
            operation_id: GENERATION.to_owned(),
            operation_seq: 3,
            generation_id: GENERATION.to_owned(),
            lease_id: LEASE.to_owned(),
            stream_id: STREAM.to_owned(),
        }
    }

    #[test]
    fn control_frames_keep_ndjson_and_add_binary_framing() {
        let identity = Identity::new(ROOT.to_owned()).unwrap();
        let fields = json!({"remainingLeaseMs": 20000});
        let frame = identity.frame("renewed", fields.clone());
        let binary =
            encode_control_frame(&identity, Framing::Binary, "renewed", fields.clone()).unwrap();
        let decoded = decode_frame(FRAME_LIMIT, &binary).unwrap().unwrap();
        assert_eq!(decoded.1, binary.len());
        let Frame::Json(payload) = decoded.0 else {
            assert_eq!(decoded.0.kind(), FRAME_KIND_JSON);
            return;
        };
        assert_eq!(
            serde_json::from_slice::<Value>(payload).unwrap(),
            frame,
            "binary control payload is the same JSON object"
        );
        assert_ne!(payload.last(), Some(&b'\n'));

        let ndjson = encode_control_frame(&identity, Framing::Ndjson, "renewed", fields).unwrap();
        assert_eq!(ndjson.last(), Some(&b'\n'));
        assert_eq!(
            serde_json::from_slice::<Value>(&ndjson[..ndjson.len() - 1]).unwrap(),
            frame
        );
    }

    #[test]
    fn output_frames_carry_raw_bytes_in_binary_and_base64_in_ndjson() {
        let identity = Identity::new(ROOT.to_owned()).unwrap();
        let execution = execution();
        let data = [0xff, 0x00, 0x1b, b'[', b'3', b'2', b'm', 0xc3, 0xa9];
        let binary =
            encode_output_frame(&identity, Framing::Binary, &execution, 12, &data).unwrap();
        let decoded = decode_frame(FRAME_LIMIT, &binary).unwrap().unwrap().0;
        match decoded {
            Frame::PtyOutput(output) => {
                assert_eq!(output.exec_id, GENERATION);
                assert_eq!((output.from_byte, output.to_byte), (12, 21));
                assert_eq!(output.data, data);
            }
            Frame::Json(_) => assert_eq!(decoded.kind(), FRAME_KIND_PTY_OUTPUT),
        }

        let ndjson =
            encode_output_frame(&identity, Framing::Ndjson, &execution, 12, &data).unwrap();
        assert_eq!(ndjson.last(), Some(&b'\n'));
        let frame: Value = serde_json::from_slice(&ndjson[..ndjson.len() - 1]).unwrap();
        assert_eq!(frame["type"], "output");
        assert_eq!(frame["executionGenerationId"], GENERATION);
        assert_eq!(frame["fromByte"], 12);
        assert_eq!(frame["toByte"], 21);
        assert_eq!(frame["data"], STANDARD.encode(data));
    }

    #[test]
    fn output_frames_are_bounded_in_either_framing() {
        let identity = Identity::new(ROOT.to_owned()).unwrap();
        let execution = execution();
        let data = vec![b'x'; MAX_FRAME_BYTES];
        assert_eq!(
            encode_output_frame(&identity, Framing::Binary, &execution, 0, &data),
            Err(())
        );
        assert_eq!(
            encode_output_frame(&identity, Framing::Ndjson, &execution, 0, &data),
            Err(())
        );
        // The binary payload also carries the id and cursor header.
        let fits = vec![b'x'; MAX_FRAME_BYTES - 56];
        assert!(encode_output_frame(&identity, Framing::Binary, &execution, 0, &fits).is_ok());
        let overflows = vec![b'x'; MAX_FRAME_BYTES - 55];
        assert_eq!(
            encode_output_frame(&identity, Framing::Binary, &execution, 0, &overflows),
            Err(())
        );
    }

    #[test]
    fn framing_is_opt_in() {
        assert_eq!(framing_value(None), Framing::Ndjson);
        assert_eq!(framing_value(Some("0")), Framing::Ndjson);
        assert_eq!(framing_value(Some("false")), Framing::Ndjson);
        assert_eq!(framing_value(Some("1")), Framing::Binary);
        assert_eq!(framing_value(Some("TRUE")), Framing::Binary);
    }

    #[test]
    fn terminal_osc_frames_are_opt_in_and_structured() {
        assert!(!terminal_osc_value(None));
        assert!(!terminal_osc_value(Some("0")));
        assert!(terminal_osc_value(Some("1")));
        assert!(terminal_osc_value(Some("TRUE")));

        let identity = Identity::new(ROOT.to_owned()).unwrap();
        let execution = execution();
        let events = [
            OscEvent::Title {
                code: 0,
                text: "Build".to_owned(),
            },
            OscEvent::Cwd {
                path: "/work/project".to_owned(),
            },
            OscEvent::Notification {
                code: 99,
                title: "T".to_owned(),
                body: "B".to_owned(),
                payload: Some("{\"k\":1}".to_owned()),
            },
            OscEvent::Shell {
                code: 633,
                event: OscShellEvent::CommandFinished { exit_code: Some(0) },
            },
            OscEvent::ProgramStatus {
                code: 7501,
                state: poracode_terminal::OscProgramState::Working,
                kind: None,
                app: Some("demo".to_owned()),
            },
        ];
        assert_eq!(
            encode_terminal_osc_frame(&identity, Framing::Ndjson, &execution, &[], None, None),
            Err(()),
            "empty event batches are not emitted"
        );
        let frame = encode_terminal_osc_frame(
            &identity,
            Framing::Ndjson,
            &execution,
            &events,
            Some("Build"),
            Some("/work/project"),
        )
        .unwrap();
        assert_eq!(frame.last(), Some(&b'\n'));
        let decoded: Value = serde_json::from_slice(&frame[..frame.len() - 1]).unwrap();
        assert_eq!(decoded["type"], "terminal-osc");
        assert_eq!(decoded["executionGenerationId"], GENERATION);
        assert_eq!(decoded["latestTitle"], "Build");
        assert_eq!(decoded["latestCwd"], "/work/project");
        assert_eq!(decoded["events"][0]["kind"], "title");
        assert_eq!(decoded["events"][1]["path"], "/work/project");
        assert_eq!(decoded["events"][2]["payload"], "{\"k\":1}");
        assert_eq!(decoded["events"][3]["event"]["exitCode"], 0);
        assert_eq!(decoded["events"][4]["state"], "working");

        let binary =
            encode_terminal_osc_frame(&identity, Framing::Binary, &execution, &events, None, None)
                .unwrap();
        let decoded = decode_frame(FRAME_LIMIT, &binary).unwrap().unwrap().0;
        match decoded {
            Frame::Json(payload) => {
                assert_eq!(
                    serde_json::from_slice::<Value>(payload).unwrap()["type"],
                    "terminal-osc"
                );
            }
            Frame::PtyOutput(_) => assert_eq!(decoded.kind(), FRAME_KIND_JSON),
        }
    }

    #[test]
    fn strict_v3_envelopes_and_nested_duplicates() {
        let root = "3b241101-e2bb-4255-8caf-4136c566a962";
        let frame = json!({"v":5,"rootId":root,"type":"open","rootEpoch":1,
            "authorityInstanceId":"3b241101-e2bb-4255-8caf-4136c566a963"});
        assert!(v3::parse(frame.to_string().as_bytes(), root).is_ok());
        let legacy = format!(
            r#"{{"v":2,"serviceNonce":"{}","rootId":"{}","type":"epoch-offer"}}"#,
            "a".repeat(48),
            root
        );
        assert!(v3::parse(legacy.as_bytes(), root).is_err());
        let duplicate =
            format!(r#"{{"v":5,"rootId":"{root}","type":"start","env":{{"x":"a","x":"b"}}}}"#);
        assert!(v3::parse(duplicate.as_bytes(), root).is_err());
    }
    #[test]
    fn frame_limit_and_incomplete_eof() {
        let mut valid = vec![b'x'; MAX_FRAME_BYTES - 1];
        valid.push(b'\n');
        assert_eq!(
            read_frame(&mut BufReader::new(Cursor::new(valid)))
                .unwrap()
                .unwrap()
                .len(),
            MAX_FRAME_BYTES - 1
        );
        assert!(
            read_frame(&mut BufReader::new(Cursor::new(vec![
                b'x';
                MAX_FRAME_BYTES + 1
            ])))
            .is_err()
        );
        assert!(read_frame(&mut BufReader::new(Cursor::new(b"partial"))).is_err());
    }
}
