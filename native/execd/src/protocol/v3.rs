//! Closed v3 provisioning, handshake and control messages.
use super::{
    Action, Authority, BTreeMap, Execution, INVENTORY_PROTOCOL_VERSION, Map, STANDARD, Start,
    StartMode, StartRules, Unique, Value, cursor, dimension, migration_id, positive,
    protocol_version, take_number, take_start_rules, take_string, text_valid, uuid,
};
use base64::Engine as _;

pub const VERSION: u64 = super::PROTOCOL_VERSION;
pub const INVENTORY_CAPABILITY: &str = "executor-inventory-pages-v1";
pub const ORPHAN_RECONCILE_CAPABILITY: &str = "orphan-reconcile-v1";
#[cfg(windows)]
pub const CAPABILITIES: [&str; 12] = [
    "windows-conpty-v2",
    "executor-inventory-v2",
    "epoch-barrier-v1",
    "named-job-custody-v1",
    "named-pipe-custody-v1",
    "mutual-hmac-v1",
    "lease-renewal-v1",
    "execution-readoption-v1",
    "stream-writeback-v1",
    "pipe-custody-v1",
    "pipe-stderr-merge-v1",
    "pipe-stderr-tail-v1",
];
#[cfg(unix)]
pub const CAPABILITIES: [&str; 12] = [
    "posix-pty-v1",
    "executor-inventory-v2",
    "epoch-barrier-v1",
    "process-group-custody-v1",
    "pipe-custody-v1",
    "unix-socket-custody-v1",
    "mutual-hmac-v1",
    "lease-renewal-v1",
    "execution-readoption-v1",
    "stream-writeback-v1",
    "pipe-stderr-merge-v1",
    "pipe-stderr-tail-v1",
];
#[cfg(not(any(windows, unix)))]
pub const CAPABILITIES: [&str; 9] = [
    "posix-pty-v1",
    "executor-inventory-v2",
    "epoch-barrier-v1",
    "process-group-custody-v1",
    "unix-socket-custody-v1",
    "mutual-hmac-v1",
    "lease-renewal-v1",
    "execution-readoption-v1",
    "stream-writeback-v1",
];

pub fn capabilities(version: u64) -> Vec<&'static str> {
    let mut capabilities = CAPABILITIES.to_vec();
    if version == INVENTORY_PROTOCOL_VERSION {
        capabilities.push(INVENTORY_CAPABILITY);
        capabilities.push(ORPHAN_RECONCILE_CAPABILITY);
    }
    capabilities
}

fn object(bytes: &[u8]) -> Result<Map<String, Value>, ()> {
    match serde_json::from_slice(bytes).map_err(|_| ())? {
        Unique(Value::Object(fields)) => Ok(fields),
        _ => Err(()),
    }
}

fn hex(fields: &mut Map<String, Value>, name: &str, len: usize) -> Result<String, ()> {
    let value = take_string(fields, name)?;
    if value.len() != len
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(());
    }
    Ok(value)
}

fn decode_key(value: &str) -> Result<[u8; 32], ()> {
    let mut result = [0; 32];
    for (index, byte) in result.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16).map_err(|_| ())?;
    }
    Ok(result)
}

pub struct Provisioning {
    pub root_id: String,
    pub executor_instance_id: String,
    pub endpoint: String,
    pub control_key: [u8; 32],
    pub create: bool,
    pub protocol_version: u64,
    pub migration_id: Option<String>,
}

fn canonical_uuid(fields: &mut Map<String, Value>, key: &str) -> Result<String, ()> {
    let value = uuid(fields, key)?;
    if value.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(());
    }
    Ok(value)
}

impl Provisioning {
    pub fn parse(bytes: &[u8]) -> Result<Self, ()> {
        let mut f = object(bytes)?;
        let root_id = uuid(&mut f, "rootId")?;
        let executor_instance_id = uuid(&mut f, "executorInstanceId")?;
        let endpoint = take_string(&mut f, "pipeEndpoint")?;
        let key = hex(&mut f, "controlKey", 64)?;
        let version = take_number(&mut f, "protocolVersion")?;
        let migration_id = match version {
            VERSION => None,
            INVENTORY_PROTOCOL_VERSION => Some(canonical_uuid(&mut f, "migrationId")?),
            _ => return Err(()),
        };
        let create = match take_string(&mut f, "storeMode")?.as_str() {
            "create" => true,
            "open" => false,
            _ => return Err(()),
        };
        #[cfg(windows)]
        let endpoint_valid =
            endpoint == format!(r"\\.\pipe\poracode-execd-{root_id}-{executor_instance_id}");
        #[cfg(unix)]
        let endpoint_valid = endpoint.len() <= 100
            && endpoint.starts_with('/')
            && endpoint.ends_with(".sock")
            && !endpoint.contains('\0');
        #[cfg(not(any(windows, unix)))]
        let endpoint_valid = false;
        if !f.is_empty() || !endpoint_valid {
            return Err(());
        }
        Ok(Self {
            root_id,
            executor_instance_id,
            endpoint,
            control_key: decode_key(&key)?,
            create,
            protocol_version: version,
            migration_id,
        })
    }
}

pub struct Connect {
    pub root_id: String,
    pub executor_instance_id: String,
    pub authority: Authority,
    pub incarnation: u64,
    pub client_nonce: String,
    pub client_proof: [u8; 32],
    pub migration_id: Option<String>,
}

impl Connect {
    pub fn parse(bytes: &[u8]) -> Result<Self, ()> {
        Self::parse_version(bytes, protocol_version(), migration_id())
    }

    fn parse_version(
        bytes: &[u8],
        version: u64,
        expected_migration: Option<&str>,
    ) -> Result<Self, ()> {
        let mut f = object(bytes)?;
        if take_string(&mut f, "type")? != "connect"
            || take_number(&mut f, "protocolVersion")? != version
        {
            return Err(());
        }
        let migration_id = match version {
            VERSION if expected_migration.is_none() => None,
            INVENTORY_PROTOCOL_VERSION => {
                let id = canonical_uuid(&mut f, "migrationId")?;
                if Some(id.as_str()) != expected_migration {
                    return Err(());
                }
                Some(id)
            }
            _ => return Err(()),
        };
        let root_id = uuid(&mut f, "rootId")?;
        let executor_instance_id = uuid(&mut f, "executorInstanceId")?;
        let client_nonce = hex(&mut f, "clientNonce", 48)?;
        let authority = Authority {
            epoch: positive(&mut f, "rootEpoch")?,
            instance: uuid(&mut f, "authorityInstanceId")?,
        };
        let incarnation = positive(&mut f, "incarnation")?;
        let client_proof = decode_key(&hex(&mut f, "clientProof", 64)?)?;
        if !f.is_empty() {
            return Err(());
        }
        Ok(Self {
            root_id,
            executor_instance_id,
            authority,
            incarnation,
            client_nonce,
            client_proof,
            migration_id,
        })
    }

    pub fn transcript(&self, challenge: &[u8], endpoint: &str) -> Vec<u8> {
        let mut transcript = Vec::new();
        if let Some(id) = &self.migration_id {
            transcript.extend_from_slice(b"execd-v6\0");
            transcript.extend_from_slice(id.as_bytes());
            transcript.push(0);
        } else {
            transcript.extend_from_slice(b"execd-v3\0");
        }
        for field in [
            challenge,
            endpoint.as_bytes(),
            self.root_id.as_bytes(),
            self.authority.epoch.to_string().as_bytes(),
            self.authority.instance.as_bytes(),
            self.incarnation.to_string().as_bytes(),
            self.client_nonce.as_bytes(),
        ] {
            transcript.extend_from_slice(field);
            transcript.push(0);
        }
        transcript
    }
}

fn authority(f: &mut Map<String, Value>) -> Result<Authority, ()> {
    Ok(Authority {
        epoch: positive(f, "rootEpoch")?,
        instance: uuid(f, "authorityInstanceId")?,
    })
}

fn execution(f: &mut Map<String, Value>) -> Result<Execution, ()> {
    Ok(Execution {
        operation_id: uuid(f, "operationId")?,
        operation_seq: positive(f, "operationSeq")?,
        generation_id: uuid(f, "executionGenerationId")?,
        lease_id: uuid(f, "leaseId")?,
        stream_id: uuid(f, "streamGenerationId")?,
    })
}

/// Optional `mode` on `start`; absent keeps the historical PTY launch.
fn start_mode(fields: &mut Map<String, Value>) -> Result<StartMode, ()> {
    match fields.remove("mode") {
        None => Ok(StartMode::Pty),
        Some(Value::String(mode)) => match mode.as_str() {
            "pty" => Ok(StartMode::Pty),
            "pipe" => Ok(StartMode::Pipe),
            "pipe-merged" => Ok(StartMode::PipeMerged),
            "pipe-tail" => Ok(StartMode::PipeTail),
            _ => Err(()),
        },
        Some(_) => Err(()),
    }
}

pub enum Request {
    Open(Authority),
    Inventory(Authority),
    InventoryNext(Authority, Value),
    InventoryCommit(Authority, Value),
    RecoveryOpen(Authority, Value),
    Shutdown(Authority),
    Start {
        authority: Authority,
        execution: Execution,
        scope: String,
        start: Start,
        rules: StartRules,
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
    StderrTake {
        execution: Execution,
        take_id: u64,
    },
    OutputAck {
        execution: Execution,
        committed_high_water_byte: u64,
    },
    CollectFinal {
        execution: Execution,
        committed_high_water_byte: u64,
    },
    RetireOrphan {
        authority: Authority,
        operation_id: String,
        operation_seq: u64,
        generation_id: String,
        lease_id: String,
    },
    ReconcileScope {
        authority: Authority,
        operation_id: String,
        operation_seq: u64,
        generation_id: String,
        lease_id: String,
    },
    Action {
        execution: Execution,
        action: Action,
    },
}

pub fn parse(bytes: &[u8], root_id: &str) -> Result<Request, ()> {
    parse_version(bytes, root_id, protocol_version())
}

fn parse_version(bytes: &[u8], root_id: &str, version: u64) -> Result<Request, ()> {
    let mut f = object(bytes)?;
    if take_number(&mut f, "v")? != version || take_string(&mut f, "rootId")? != root_id {
        return Err(());
    }
    let kind = take_string(&mut f, "type")?;
    let request = match kind.as_str() {
        "open" if version == INVENTORY_PROTOCOL_VERSION => {
            let authority = authority(&mut f)?;
            let snapshot_id = canonical_uuid(&mut f, "snapshotId")?;
            let receipt_id = canonical_uuid(&mut f, "receiptId")?;
            Request::RecoveryOpen(
                authority,
                serde_json::json!({"snapshotId":snapshot_id,"receiptId":receipt_id}),
            )
        }
        "open" => Request::Open(authority(&mut f)?),
        "inventory" => Request::Inventory(authority(&mut f)?),
        "inventory-next" if version == INVENTORY_PROTOCOL_VERSION => {
            let authority = authority(&mut f)?;
            let snapshot_id = canonical_uuid(&mut f, "snapshotId")?;
            let ordinal = cursor(&mut f, "ordinal")?;
            let after_seq = cursor(&mut f, "afterSeq")?;
            Request::InventoryNext(
                authority,
                serde_json::json!({"snapshotId":snapshot_id,"ordinal":ordinal,"afterSeq":after_seq}),
            )
        }
        "inventory-commit" if version == INVENTORY_PROTOCOL_VERSION => {
            let authority = authority(&mut f)?;
            let snapshot_id = canonical_uuid(&mut f, "snapshotId")?;
            let receipt_id = canonical_uuid(&mut f, "receiptId")?;
            Request::InventoryCommit(
                authority,
                serde_json::json!({"snapshotId":snapshot_id,"receiptId":receipt_id}),
            )
        }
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
            let mode = start_mode(&mut f)?;
            let rules = take_start_rules(&mut f)?;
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
                    mode,
                },
                rules,
            }
        }
        "readopt" => {
            let authority = authority(&mut f)?;
            let execution = execution(&mut f)?;
            let executor_instance_id = uuid(&mut f, "executorInstanceId")?;
            let executor_store_id = uuid(&mut f, "executorStoreId")?;
            let pid = u32::try_from(positive(&mut f, "pid")?).map_err(|_| ())?;
            let creation_ticks = take_string(&mut f, "creationTicks")?;
            if creation_ticks.is_empty()
                || creation_ticks.len() > 20
                || creation_ticks.starts_with('0')
                || !creation_ticks.bytes().all(|b| b.is_ascii_digit())
            {
                return Err(());
            }
            let incarnation = positive(&mut f, "incarnation")?;
            let new_lease_id = uuid(&mut f, "newLeaseId")?;
            if new_lease_id.eq_ignore_ascii_case(&execution.lease_id) {
                return Err(());
            }
            let committed_high_water_byte = cursor(&mut f, "committedHighWaterByte")?;
            let preserved_stream_generation_id = uuid(&mut f, "preservedStreamGenerationId")?;
            Request::Readopt {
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
            }
        }
        "renew" => Request::Renew(execution(&mut f)?),
        "stderr-take" => {
            let execution = execution(&mut f)?;
            let take_id = positive(&mut f, "takeId")?;
            Request::StderrTake { execution, take_id }
        }
        "output-ack" => {
            let execution = execution(&mut f)?;
            let committed_high_water_byte = cursor(&mut f, "committedHighWaterByte")?;
            Request::OutputAck {
                execution,
                committed_high_water_byte,
            }
        }
        "collect-final" => {
            let execution = execution(&mut f)?;
            let committed_high_water_byte = cursor(&mut f, "committedHighWaterByte")?;
            Request::CollectFinal {
                execution,
                committed_high_water_byte,
            }
        }
        "retire-orphan" | "reconcile-scope" if version == INVENTORY_PROTOCOL_VERSION => {
            let authority = authority(&mut f)?;
            let operation_id = uuid(&mut f, "operationId")?;
            let operation_seq = positive(&mut f, "operationSeq")?;
            let generation_id = uuid(&mut f, "executionGenerationId")?;
            let lease_id = uuid(&mut f, "leaseId")?;
            if kind == "retire-orphan" {
                Request::RetireOrphan {
                    authority,
                    operation_id,
                    operation_seq,
                    generation_id,
                    lease_id,
                }
            } else {
                Request::ReconcileScope {
                    authority,
                    operation_id,
                    operation_seq,
                    generation_id,
                    lease_id,
                }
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

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    const ROOT: &str = "3b241101-e2bb-4255-8caf-4136c566a962";
    const INSTANCE: &str = "3b241101-e2bb-4255-8caf-4136c566a963";

    #[test]
    fn provisioning_binds_the_exact_endpoint_and_rejects_v2_or_duplicates() {
        #[cfg(windows)]
        let endpoint = format!(r"\\.\pipe\poracode-execd-{ROOT}-{INSTANCE}");
        #[cfg(not(windows))]
        let endpoint = "/tmp/poracode-execd-test.sock".to_owned();
        let mut frame = json!({"rootId": ROOT, "executorInstanceId": INSTANCE,
            "pipeEndpoint": endpoint, "controlKey": "ab".repeat(32),
            "protocolVersion": 5, "storeMode": "create"});
        let provision = Provisioning::parse(frame.to_string().as_bytes()).unwrap();
        assert_eq!(provision.control_key, [0xab; 32]);
        frame["pipeEndpoint"] = json!("\\\\.\\pipe\\wrong");
        assert!(Provisioning::parse(frame.to_string().as_bytes()).is_err());
        if cfg!(windows) {
            frame["pipeEndpoint"] = json!(format!(r"\\.\pipe\poracode-execd-{ROOT}-{INSTANCE}"));
        } else {
            frame["pipeEndpoint"] = json!("/tmp/poracode-execd-test.sock");
        }
        frame["protocolVersion"] = json!(2);
        assert!(Provisioning::parse(frame.to_string().as_bytes()).is_err());
        frame["protocolVersion"] = json!(5);
        frame["rootId"] = json!("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
        assert!(Provisioning::parse(frame.to_string().as_bytes()).is_err());
        let duplicate = format!(r#"{{"rootId":"{ROOT}","rootId":"{ROOT}"}}"#);
        assert!(Provisioning::parse(duplicate.as_bytes()).is_err());
    }

    #[test]
    fn v6_provisioning_requires_a_canonical_migration_id() {
        #[cfg(windows)]
        let endpoint = format!(r"\\.\pipe\poracode-execd-{ROOT}-{INSTANCE}");
        #[cfg(not(windows))]
        let endpoint = "/tmp/poracode-execd-test.sock".to_owned();
        let mut frame = json!({"rootId": ROOT, "executorInstanceId": INSTANCE,
            "pipeEndpoint": endpoint, "controlKey": "ab".repeat(32),
            "protocolVersion": 6, "storeMode": "open"});
        assert!(Provisioning::parse(frame.to_string().as_bytes()).is_err());
        frame["migrationId"] = json!(ROOT);
        let provision = Provisioning::parse(frame.to_string().as_bytes()).unwrap();
        assert_eq!(provision.protocol_version, 6);
        assert_eq!(provision.migration_id.as_deref(), Some(ROOT));
        frame["migrationId"] = json!(ROOT.to_uppercase());
        assert!(Provisioning::parse(frame.to_string().as_bytes()).is_err());
        frame["migrationId"] = json!(ROOT);
        frame["protocolVersion"] = json!(5);
        assert!(Provisioning::parse(frame.to_string().as_bytes()).is_err());
    }

    #[test]
    fn v6_connect_binds_migration_and_transcript_to_provisioning() {
        let mut frame = json!({"type":"connect","protocolVersion":6,"rootId":ROOT,
            "executorInstanceId":INSTANCE,"migrationId":ROOT,"clientNonce":"ab".repeat(24),
            "rootEpoch":11,"authorityInstanceId":INSTANCE,"incarnation":12,"clientProof":"cd".repeat(32)});
        let connect = Connect::parse_version(frame.to_string().as_bytes(), 6, Some(ROOT)).unwrap();
        let transcript = connect.transcript(b"challenge", "endpoint");
        assert!(
            transcript.starts_with(format!("execd-v6\0{ROOT}\0challenge\0endpoint\0").as_bytes())
        );
        assert!(Connect::parse_version(frame.to_string().as_bytes(), 6, Some(INSTANCE)).is_err());
        assert!(Connect::parse_version(frame.to_string().as_bytes(), 5, None).is_err());
        frame.as_object_mut().unwrap().remove("migrationId");
        assert!(Connect::parse_version(frame.to_string().as_bytes(), 6, Some(ROOT)).is_err());
    }

    #[test]
    fn recovery_requests_are_closed_and_version_bound() {
        let mut frame = json!({"v":6,"rootId":ROOT,"type":"inventory-next","rootEpoch":11,
            "authorityInstanceId":INSTANCE,"snapshotId":ROOT,"ordinal":1,"afterSeq":0});
        let parse_v =
            |frame: &Value, version| parse_version(frame.to_string().as_bytes(), ROOT, version);
        assert!(matches!(
            parse_v(&frame, 6),
            Ok(Request::InventoryNext(_, _))
        ));
        assert!(parse_v(&frame, 5).is_err());
        frame["ordinal"] = json!(0);
        assert!(parse_v(&frame, 6).is_ok());
        frame["ordinal"] = json!(-1);
        assert!(parse_v(&frame, 6).is_err());
        frame["ordinal"] = json!(9_007_199_254_740_992u64);
        assert!(parse_v(&frame, 6).is_err());
        frame = json!({"v":6,"rootId":ROOT,"type":"inventory-commit","rootEpoch":11,
            "authorityInstanceId":INSTANCE,"snapshotId":ROOT,"receiptId":INSTANCE});
        assert!(matches!(
            parse_v(&frame, 6),
            Ok(Request::InventoryCommit(_, _))
        ));
        frame["type"] = json!("open");
        assert!(matches!(
            parse_v(&frame, 6),
            Ok(Request::RecoveryOpen(_, _))
        ));
        frame.as_object_mut().unwrap().remove("receiptId");
        assert!(parse_v(&frame, 6).is_err());
        frame.as_object_mut().unwrap().remove("snapshotId");
        frame["v"] = json!(5);
        assert!(matches!(parse_v(&frame, 5), Ok(Request::Open(_))));
    }

    #[test]
    fn transcript_preserves_exact_challenge_bytes_and_delimits_every_scalar() {
        let connect = Connect {
            root_id: ROOT.into(),
            executor_instance_id: INSTANCE.into(),
            authority: Authority {
                epoch: 11,
                instance: INSTANCE.into(),
            },
            incarnation: 12,
            client_nonce: "ef".repeat(24),
            client_proof: [0; 32],
            migration_id: None,
        };
        let challenge = br#"{ "type":"server-challenge", "pid":123 }"#;
        #[cfg(windows)]
        let endpoint = format!(r"\\.\pipe\poracode-execd-{ROOT}-{INSTANCE}");
        #[cfg(not(windows))]
        let endpoint = "/tmp/poracode-execd-test.sock".to_owned();
        let expected = format!(
            "execd-v3\0{}\0{}\0{}\011\0{}\012\0{}\0",
            std::str::from_utf8(challenge).unwrap(),
            endpoint,
            ROOT,
            INSTANCE,
            connect.client_nonce
        );
        assert_eq!(
            connect.transcript(challenge, &endpoint),
            expected.as_bytes()
        );
    }

    #[test]
    fn start_mode_defaults_to_pty_and_accepts_an_explicit_pipe() {
        fn start_frame(mode: Option<Value>) -> Value {
            let mut frame = json!({"v":5,"rootId":ROOT,"type":"start",
                "rootEpoch":11,"authorityInstanceId":INSTANCE,
                "operationId":INSTANCE,"operationSeq":1,
                "executionGenerationId":INSTANCE,"leaseId":ROOT,
                "streamGenerationId":ROOT,"scopeKey":"scope",
                "command":"/bin/sh","args":["-c","cat"],"cwd":"/tmp",
                "env":{},"cols":80,"rows":24});
            if let Some(mode) = mode {
                frame["mode"] = mode;
            }
            frame
        }
        fn parsed_mode(frame: Value) -> Result<StartMode, ()> {
            match parse(frame.to_string().as_bytes(), ROOT)? {
                Request::Start { start, .. } => Ok(start.mode),
                _ => Err(()),
            }
        }
        assert_eq!(parsed_mode(start_frame(None)), Ok(StartMode::Pty));
        assert_eq!(
            parsed_mode(start_frame(Some(json!("pty")))),
            Ok(StartMode::Pty)
        );
        assert_eq!(
            parsed_mode(start_frame(Some(json!("pipe")))),
            Ok(StartMode::Pipe)
        );
        assert_eq!(
            parsed_mode(start_frame(Some(json!("pipe-merged")))),
            Ok(StartMode::PipeMerged)
        );
        assert_eq!(
            parsed_mode(start_frame(Some(json!("pipe-tail")))),
            Ok(StartMode::PipeTail)
        );
        assert_eq!(parsed_mode(start_frame(Some(json!("screen")))), Err(()));
        assert_eq!(parsed_mode(start_frame(Some(json!(1)))), Err(()));
    }

    #[test]
    fn a_stderr_take_names_one_execution_and_is_closed() {
        let mut frame = json!({"v":5,"rootId":ROOT,"type":"stderr-take",
            "operationId":INSTANCE,"operationSeq":1,"executionGenerationId":INSTANCE,
            "leaseId":ROOT,"streamGenerationId":ROOT,"takeId":7});
        assert!(matches!(
            parse(frame.to_string().as_bytes(), ROOT),
            Ok(Request::StderrTake { take_id: 7, .. })
        ));
        frame["takeId"] = json!(0);
        assert!(parse(frame.to_string().as_bytes(), ROOT).is_err());
        frame["takeId"] = json!(1);
        frame["extra"] = json!(true);
        assert!(parse(frame.to_string().as_bytes(), ROOT).is_err());
    }

    #[test]
    fn closed_v3_frames_refuse_legacy_envelopes_and_stream_numbers() {
        let execution = json!({"operationId":INSTANCE,"operationSeq":1,
            "executionGenerationId":INSTANCE,"leaseId":ROOT,"streamGenerationId":ROOT});
        let mut frame = execution;
        frame.as_object_mut().unwrap().extend(
            json!({"v":5,"rootId":ROOT,"type":"renew"})
                .as_object()
                .unwrap()
                .clone(),
        );
        assert!(matches!(
            parse(frame.to_string().as_bytes(), ROOT),
            Ok(Request::Renew(_))
        ));
        frame["v"] = json!(2);
        frame["serviceNonce"] = json!("a".repeat(48));
        assert!(parse(frame.to_string().as_bytes(), ROOT).is_err());
        frame["v"] = json!(5);
        frame.as_object_mut().unwrap().remove("serviceNonce");
        frame["streamGenerationId"] = json!(1);
        assert!(parse(frame.to_string().as_bytes(), ROOT).is_err());
    }

    #[test]
    fn orphan_reconcile_requests_are_closed_and_v6_only() {
        for kind in ["retire-orphan", "reconcile-scope"] {
            let mut frame = json!({
                "v": 6,
                "rootId": ROOT,
                "type": kind,
                "rootEpoch": 3,
                "authorityInstanceId": INSTANCE,
                "operationId": INSTANCE,
                "operationSeq": 7,
                "executionGenerationId": INSTANCE,
                "leaseId": ROOT
            });
            let parsed = parse_version(frame.to_string().as_bytes(), ROOT, 6);
            if kind == "retire-orphan" {
                assert!(matches!(
                    parsed,
                    Ok(Request::RetireOrphan {
                        operation_seq: 7,
                        ..
                    })
                ));
            } else {
                assert!(matches!(
                    parsed,
                    Ok(Request::ReconcileScope {
                        operation_seq: 7,
                        ..
                    })
                ));
            }
            // Rejected on v5.
            frame["v"] = json!(5);
            assert!(parse_version(frame.to_string().as_bytes(), ROOT, 5).is_err());
            // Rejects extra keys.
            frame["v"] = json!(6);
            frame["extra"] = json!(true);
            assert!(parse_version(frame.to_string().as_bytes(), ROOT, 6).is_err());
        }
    }
}
