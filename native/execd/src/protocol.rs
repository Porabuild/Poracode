//! Closed, bounded v2 protocol on the supervisor's private inherited pipes.
use std::collections::BTreeMap;
use std::io::{self, BufRead};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value, json};
use uuid::Uuid;

pub const PROTOCOL_VERSION: u64 = 2;
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const CAPABILITIES: [&str; 4] = [
    "windows-conpty-v2",
    "executor-inventory-v2",
    "epoch-barrier-v1",
    "named-job-custody-v1",
];
// The build-time hello remains the R2 baseline; service-ready negotiates the
// stronger inventory contract before any executor request can be sent.
pub const HELLO_CAPABILITIES: [&str; 4] = [
    "windows-conpty-v2",
    "executor-inventory-v1",
    "epoch-barrier-v1",
    "named-job-custody-v1",
];

#[derive(Clone, Debug)]
pub struct Identity {
    pub nonce: String,
    pub root_id: String,
}

impl Identity {
    pub fn new(nonce: String, root_id: String) -> Result<Self, ()> {
        if nonce.len() != 48
            || !nonce
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            || !is_uuid(&root_id)
        {
            return Err(());
        }
        Ok(Self { nonce, root_id })
    }

    pub fn frame(&self, kind: &str, fields: Value) -> Value {
        let mut frame = fields.as_object().cloned().unwrap_or_default();
        frame.insert("v".into(), json!(PROTOCOL_VERSION));
        frame.insert("serviceNonce".into(), json!(self.nonce));
        frame.insert("rootId".into(), json!(self.root_id));
        frame.insert("type".into(), json!(kind));
        Value::Object(frame)
    }
}

pub fn is_uuid(s: &str) -> bool {
    Uuid::parse_str(s).is_ok_and(|id| id.hyphenated().to_string().eq_ignore_ascii_case(s))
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
}
impl Execution {
    pub fn fields(&self) -> Value {
        json!({"operationId":self.operation_id, "operationSeq":self.operation_seq,
            "executionGenerationId":self.generation_id, "leaseId":self.lease_id,
            "streamGenerationId":1})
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
    Offer(Authority),
    Open(Authority),
    Inventory(Authority),
    Shutdown(Authority),
    Start {
        authority: Authority,
        execution: Execution,
        scope: String,
        start: Start,
    },
    Action {
        execution: Execution,
        action: Action,
    },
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
fn authority(f: &mut Map<String, Value>) -> Result<Authority, ()> {
    Ok(Authority {
        epoch: positive(f, "rootEpoch")?,
        instance: uuid(f, "authorityInstanceId")?,
    })
}
fn execution(f: &mut Map<String, Value>) -> Result<Execution, ()> {
    let result = Execution {
        operation_id: uuid(f, "operationId")?,
        operation_seq: positive(f, "operationSeq")?,
        generation_id: uuid(f, "executionGenerationId")?,
        lease_id: uuid(f, "leaseId")?,
    };
    if take_number(f, "streamGenerationId")? != 1 {
        return Err(());
    }
    Ok(result)
}

pub fn parse(bytes: &[u8], identity: &Identity) -> Result<Request, ()> {
    let Unique(Value::Object(mut f)) = serde_json::from_slice(bytes).map_err(|_| ())? else {
        return Err(());
    };
    if take_number(&mut f, "v")? != PROTOCOL_VERSION
        || take_string(&mut f, "serviceNonce")? != identity.nonce
        || take_string(&mut f, "rootId")? != identity.root_id
    {
        return Err(());
    }
    let kind = take_string(&mut f, "type")?;
    let request = match kind.as_str() {
        "epoch-offer" => Request::Offer(authority(&mut f)?),
        "epoch-open" => Request::Open(authority(&mut f)?),
        "inventory" => Request::Inventory(authority(&mut f)?),
        "shutdown" => Request::Shutdown(authority(&mut f)?),
        "start" => {
            let authority = authority(&mut f)?;
            let execution = execution(&mut f)?;
            let scope = take_string(&mut f, "scopeKey")?;
            let command = take_string(&mut f, "command")?;
            let cwd = take_string(&mut f, "cwd")?;
            let args: Vec<String> =
                serde_json::from_value(f.remove("args").ok_or(())?).map_err(|_| ())?;
            let env: BTreeMap<String, String> =
                serde_json::from_value(f.remove("env").ok_or(())?).map_err(|_| ())?;
            let cols = dimension(&mut f, "cols")?;
            let rows = dimension(&mut f, "rows")?;
            if execution.operation_id != execution.generation_id
                || !text_valid(&scope, 200, true)
                || !text_valid(&command, 32767, true)
                || !text_valid(&cwd, 32767, true)
                || args.len() > 4096
                || args.iter().any(|a| !text_valid(a, 32767, false))
                || env.iter().any(|(k, v)| {
                    !text_valid(k, 32767, true) || k.contains('=') || !text_valid(v, 32767, false)
                })
            {
                return Err(());
            }
            Request::Start {
                authority,
                execution,
                scope,
                start: Start {
                    command,
                    args,
                    cwd,
                    env,
                    cols,
                    rows,
                },
            }
        }
        "input" | "resize" | "pause" | "resume" | "clear" | "close" => {
            let execution = execution(&mut f)?;
            let action = match kind.as_str() {
                "input" => {
                    let seq = positive(&mut f, "inputSeq")?;
                    let data = take_string(&mut f, "data")?;
                    if data.len() > (64usize * 1024).div_ceil(3) * 4 {
                        return Err(());
                    }
                    let bytes = STANDARD.decode(data).map_err(|_| ())?;
                    if bytes.len() > 64 * 1024 {
                        return Err(());
                    }
                    Action::Input { seq, bytes }
                }
                "resize" => Action::Resize {
                    cols: dimension(&mut f, "cols")?,
                    rows: dimension(&mut f, "rows")?,
                },
                "pause" => Action::Pause,
                "resume" => Action::Resume,
                "clear" => Action::Clear,
                _ => Action::Close,
            };
            Request::Action { execution, action }
        }
        _ => return Err(()),
    };
    if !f.is_empty() {
        return Err(());
    }
    Ok(request)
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
    fn strict_v2_envelopes_and_nested_duplicates() {
        let id = Identity::new(
            "a".repeat(48),
            "3b241101-e2bb-4255-8caf-4136c566a962".into(),
        )
        .unwrap();
        let offer = id.frame(
            "epoch-offer",
            json!({"rootEpoch":1,"authorityInstanceId":"3b241101-e2bb-4255-8caf-4136c566a963"}),
        );
        assert!(parse(offer.to_string().as_bytes(), &id).is_ok());
        let mut wrong = offer.clone();
        wrong["v"] = json!(1);
        assert!(parse(wrong.to_string().as_bytes(), &id).is_err());
        let duplicate = format!(
            "{{\"v\":2,\"serviceNonce\":\"{}\",\"rootId\":\"{}\",\"type\":\"start\",\"env\":{{\"x\":\"a\",\"x\":\"b\"}}}}",
            id.nonce, id.root_id
        );
        assert!(parse(duplicate.as_bytes(), &id).is_err());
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
