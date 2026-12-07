//! Private v1 wire protocol. Each executor and peer are upgraded together;
//! no earlier execd wire artifacts exist. Unknown versions fail closed.
//! Windows alias handling and bounded input keep the v1 frame shapes unchanged.
use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufRead};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::{Map, Value, json};
use uuid::Uuid;

pub const PROTOCOL_VERSION: u64 = 1;
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    pub nonce: String,
    pub lease_id: String,
    pub control_epoch: String,
}

impl Identity {
    pub fn new(nonce: String, lease_id: String, control_epoch: String) -> Result<Self, ()> {
        if nonce.len() != 48
            || !nonce
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            || !is_uuid(&lease_id)
            || !is_uuid(&control_epoch)
        {
            return Err(());
        }
        Ok(Self {
            nonce,
            lease_id,
            control_epoch,
        })
    }

    pub fn frame(&self, kind: &str, fields: Value) -> Value {
        let mut frame = match fields {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        frame.insert("v".into(), json!(PROTOCOL_VERSION));
        frame.insert("nonce".into(), json!(self.nonce));
        frame.insert("leaseId".into(), json!(self.lease_id));
        frame.insert("controlEpoch".into(), json!(self.control_epoch));
        frame.insert("executionGeneration".into(), json!(1));
        frame.insert("streamGeneration".into(), json!(1));
        frame.insert("type".into(), json!(kind));
        Value::Object(frame)
    }
}

fn is_uuid(s: &str) -> bool {
    Uuid::parse_str(s).is_ok_and(|id| id.hyphenated().to_string().eq_ignore_ascii_case(s))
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
pub enum Request {
    Start(Start),
    Input { seq: u64, bytes: Vec<u8> },
    Resize { cols: u16, rows: u16 },
    Pause,
    Resume,
    Clear,
    Close,
}

// serde_json's normal Value decoder silently accepts duplicate keys. Reject
// duplicates in the envelope so fencing cannot depend on parser precedence.
struct UniqueObject(HashMap<String, Value>);
impl<'de> Deserialize<'de> for UniqueObject {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor;
        impl<'de> Visitor<'de> for ObjectVisitor {
            type Value = UniqueObject;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an object with unique keys")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut access: M) -> Result<Self::Value, M::Error> {
                let mut values = HashMap::new();
                while let Some((key, value)) = access.next_entry::<String, Value>()? {
                    if values.insert(key, value).is_some() {
                        return Err(serde::de::Error::custom("duplicate field"));
                    }
                }
                Ok(UniqueObject(values))
            }
        }
        deserializer.deserialize_map(ObjectVisitor)
    }
}

fn take_string(fields: &mut HashMap<String, Value>, key: &str) -> Result<String, ()> {
    fields
        .remove(key)
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or(())
}
fn take_number(fields: &mut HashMap<String, Value>, key: &str) -> Result<u64, ()> {
    fields.remove(key).and_then(|v| v.as_u64()).ok_or(())
}
fn dimension(fields: &mut HashMap<String, Value>, key: &str) -> Result<u16, ()> {
    let n = take_number(fields, key)?;
    if !(1..=32767).contains(&n) {
        return Err(());
    }
    u16::try_from(n).map_err(|_| ())
}
fn string_valid(value: &str) -> bool {
    !value.contains('\0')
}

pub fn parse(bytes: &[u8], identity: &Identity) -> Result<Request, ()> {
    let UniqueObject(mut f) = serde_json::from_slice(bytes).map_err(|_| ())?;
    if take_number(&mut f, "v")? != PROTOCOL_VERSION
        || take_string(&mut f, "nonce")? != identity.nonce
        || take_string(&mut f, "leaseId")? != identity.lease_id
        || take_string(&mut f, "controlEpoch")? != identity.control_epoch
        || take_number(&mut f, "executionGeneration")? != 1
        || take_number(&mut f, "streamGeneration")? != 1
    {
        return Err(());
    }
    let kind = take_string(&mut f, "type")?;
    let request = match kind.as_str() {
        "start" => {
            let command = take_string(&mut f, "command")?;
            let cwd = take_string(&mut f, "cwd")?;
            let args: Vec<String> =
                serde_json::from_value(f.remove("args").ok_or(())?).map_err(|_| ())?;
            let env: BTreeMap<String, String> =
                serde_json::from_value(f.remove("env").ok_or(())?).map_err(|_| ())?;
            let cols = dimension(&mut f, "cols")?;
            let rows = dimension(&mut f, "rows")?;
            if command.is_empty()
                || cwd.is_empty()
                || !string_valid(&command)
                || !string_valid(&cwd)
                || args.iter().any(|a| !string_valid(a))
                || env.iter().any(|(k, v)| {
                    k.is_empty() || k.contains('=') || !string_valid(k) || !string_valid(v)
                })
            {
                return Err(());
            }
            Request::Start(Start {
                command,
                args,
                cwd,
                env,
                cols,
                rows,
            })
        }
        "input" => {
            let seq = take_number(&mut f, "inputSeq")?;
            if seq == 0 || seq > 9_007_199_254_740_991 {
                return Err(());
            }
            let data = take_string(&mut f, "data")?;
            if data.len() > (64usize * 1024).div_ceil(3) * 4 {
                return Err(());
            }
            let bytes = STANDARD.decode(data).map_err(|_| ())?;
            if bytes.len() > 64 * 1024 {
                return Err(());
            }
            Request::Input { seq, bytes }
        }
        "resize" => Request::Resize {
            cols: dimension(&mut f, "cols")?,
            rows: dimension(&mut f, "rows")?,
        },
        "pause" => Request::Pause,
        "resume" => Request::Resume,
        "clear" => Request::Clear,
        "close" => Request::Close,
        _ => return Err(()),
    };
    if !f.is_empty() {
        return Err(());
    }
    Ok(request)
}

/// The bound includes the terminating newline. No unbounded read_until call.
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Bound,
    Starting,
    Running,
    Exited,
    Retiring,
    Retired,
}

pub struct Machine {
    pub state: State,
    next_input: u64,
    natural_exit: bool,
}
impl Machine {
    pub fn new() -> Self {
        Self {
            state: State::Bound,
            next_input: 1,
            natural_exit: false,
        }
    }
    pub fn natural_exit(&mut self) {
        self.natural_exit = true;
        self.state = State::Exited;
    }
    pub fn accept(&mut self, req: &Request) -> Result<(), ()> {
        match req {
            Request::Input { .. }
            | Request::Resize { .. }
            | Request::Pause
            | Request::Resume
            | Request::Clear
                if self.natural_exit && matches!(self.state, State::Exited | State::Retiring) => {}
            Request::Start(_) if self.state == State::Bound => self.state = State::Starting,
            Request::Close if self.state != State::Retired => self.state = State::Retiring,
            Request::Input { seq, .. }
                if self.state == State::Running && *seq == self.next_input =>
            {
                self.next_input = self.next_input.checked_add(1).ok_or(())?;
            }
            Request::Resize { .. } | Request::Pause | Request::Resume | Request::Clear
                if self.state == State::Running => {}
            _ => return Err(()),
        }
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::io::{BufReader, Cursor};

    fn identity() -> Identity {
        Identity::new(
            "a".repeat(48),
            "3b241101-e2bb-4255-8caf-4136c566a962".into(),
            "3b241101-e2bb-4255-8caf-4136c566a963".into(),
        )
        .unwrap()
    }
    fn request(kind: &str, fields: Value) -> Vec<u8> {
        identity().frame(kind, fields).to_string().into_bytes()
    }
    #[test]
    fn strict_identity_and_versions() {
        let id = identity();
        assert!(parse(&request("pause", json!({})), &id).is_ok());
        for (field, value) in [
            ("v", json!(2)),
            ("nonce", json!("b".repeat(48))),
            ("leaseId", json!("bad")),
            ("controlEpoch", json!("bad")),
            ("executionGeneration", json!(2)),
            ("streamGeneration", json!(0)),
            ("extra", json!(1)),
        ] {
            let mut frame = id.frame("pause", json!({}));
            frame[field] = value;
            assert!(parse(frame.to_string().as_bytes(), &id).is_err(), "{field}");
        }
        let duplicate = format!("{{\"v\":1,\"v\":2,\"nonce\":\"{}\"}}", id.nonce);
        assert!(parse(duplicate.as_bytes(), &id).is_err());
        assert!(parse(&[0xff], &id).is_err());
    }
    #[test]
    fn validates_payloads() {
        let id = identity();
        let start = json!({"command":"cmd.exe","args":["/c","exit"],"cwd":"C:\\\\","env":{},"cols":80,"rows":24});
        assert!(parse(&request("start", start.clone()), &id).is_ok());
        let mut bad = start;
        bad["cols"] = json!(32768);
        assert!(parse(&request("start", bad), &id).is_err());
        assert!(parse(&request("input", json!({"inputSeq":1,"data":"!"})), &id).is_err());
        assert!(parse(&request("resize", json!({"cols":0,"rows":24})), &id).is_err());
        assert!(parse(&request("flow-control", json!({})), &id).is_err());
        assert!(
            parse(
                &request(
                    "input",
                    json!({"inputSeq":1,"data":STANDARD.encode(vec![0u8; 64 * 1024])})
                ),
                &id
            )
            .is_ok()
        );
        assert!(
            parse(
                &request(
                    "input",
                    json!({"inputSeq":1,"data":STANDARD.encode(vec![0u8; 64 * 1024 + 1])})
                ),
                &id
            )
            .is_err()
        );
    }
    #[test]
    fn bounded_framing_and_eof() {
        let mut valid = vec![b'x'; MAX_FRAME_BYTES - 1];
        valid.push(b'\n');
        let mut r = BufReader::with_capacity(3, Cursor::new(valid));
        assert_eq!(
            read_frame(&mut r).unwrap().unwrap().len(),
            MAX_FRAME_BYTES - 1
        );
        assert!(read_frame(&mut r).unwrap().is_none());
        let mut r = BufReader::new(Cursor::new(vec![b'x'; MAX_FRAME_BYTES + 1]));
        assert_eq!(
            read_frame(&mut r).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        let mut r = BufReader::new(Cursor::new(b"partial"));
        assert_eq!(
            read_frame(&mut r).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }
    #[test]
    fn transitions_are_fenced() {
        let mut m = Machine::new();
        assert!(
            m.accept(&Request::Input {
                seq: 1,
                bytes: vec![]
            })
            .is_err()
        );
        let s = Request::Start(Start {
            command: "x".into(),
            args: vec![],
            cwd: "x".into(),
            env: BTreeMap::new(),
            cols: 1,
            rows: 1,
        });
        assert!(m.accept(&s).is_ok());
        assert!(m.accept(&s).is_err());
        m.state = State::Running;
        assert!(
            m.accept(&Request::Input {
                seq: 2,
                bytes: vec![]
            })
            .is_err()
        );
        assert!(
            m.accept(&Request::Input {
                seq: 1,
                bytes: vec![]
            })
            .is_ok()
        );
        assert!(
            m.accept(&Request::Input {
                seq: 1,
                bytes: vec![]
            })
            .is_err()
        );
        assert!(m.accept(&Request::Close).is_ok());
        assert!(m.accept(&Request::Close).is_ok());
        assert!(
            m.accept(&Request::Input {
                seq: 2,
                bytes: vec![]
            })
            .is_err()
        );
        let mut natural = Machine::new();
        natural.state = State::Running;
        natural.natural_exit();
        assert!(
            natural
                .accept(&Request::Input {
                    seq: 1,
                    bytes: vec![]
                })
                .is_ok()
        );
        assert!(
            natural
                .accept(&Request::Resize { cols: 1, rows: 1 })
                .is_ok()
        );
        assert!(natural.accept(&Request::Close).is_ok());
        assert!(natural.accept(&Request::Pause).is_ok());
    }
}
