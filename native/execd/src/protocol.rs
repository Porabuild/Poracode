//! Closed, bounded executor protocol and durable identity types.
use std::collections::BTreeMap;
use std::io::{self, BufRead};

use base64::engine::general_purpose::STANDARD;
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value, json};
use uuid::Uuid;

pub mod v3;

pub const PROTOCOL_VERSION: u64 = 4;
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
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
    use std::io::{BufReader, Cursor};
    #[test]
    fn strict_v3_envelopes_and_nested_duplicates() {
        let root = "3b241101-e2bb-4255-8caf-4136c566a962";
        let frame = json!({"v":4,"rootId":root,"type":"open","rootEpoch":1,
            "authorityInstanceId":"3b241101-e2bb-4255-8caf-4136c566a963"});
        assert!(v3::parse(frame.to_string().as_bytes(), root).is_ok());
        let legacy = format!(
            r#"{{"v":2,"serviceNonce":"{}","rootId":"{}","type":"epoch-offer"}}"#,
            "a".repeat(48),
            root
        );
        assert!(v3::parse(legacy.as_bytes(), root).is_err());
        let duplicate =
            format!(r#"{{"v":4,"rootId":"{root}","type":"start","env":{{"x":"a","x":"b"}}}}"#);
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
