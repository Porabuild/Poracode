//! Bounded inventory transfer for an authenticated executor connection.

use crate::protocol::{Authority, MAX_SAFE_INTEGER, is_uuid};
use crate::store::Store;
use serde_json::{Value, json};

const PAGE_RECORDS: usize = 128;
const PAGE_BYTES: usize = 256 * 1024;
// Account for the newline or binary frame header.
const FRAME_OVERHEAD: usize = 8;

pub struct SnapshotBinding {
    pub root_id: String,
    pub authority: Authority,
    pub executor_instance_id: String,
    pub incarnation: u64,
    pub snapshot_id: String,
}

enum Phase {
    Streaming,
    Ended,
    Fenced(String),
    Opened(String),
}

pub struct RecoverySnapshot {
    binding: Value,
    snapshot_id: String,
    revision: u64,
    highest_seq: u64,
    count: u64,
    emitted: u64,
    ordinal: u64,
    after_seq: u64,
    phase: Phase,
    last_request: Option<Value>,
    last_reply: Option<Value>,
}

impl RecoverySnapshot {
    fn authenticated(&self, mut frame: Value) -> Value {
        frame["rootEpoch"] = self.binding["rootEpoch"].clone();
        frame["authorityInstanceId"] = self.binding["authorityInstanceId"].clone();
        frame
    }
}

fn fields(value: &Value, names: &[&str]) -> Result<(), ()> {
    let object = value.as_object().ok_or(())?;
    if object.len() != names.len() || names.iter().any(|name| !object.contains_key(*name)) {
        return Err(());
    }
    Ok(())
}

fn number(value: &Value) -> Result<u64, ()> {
    value.as_u64().filter(|n| *n <= MAX_SAFE_INTEGER).ok_or(())
}

fn uuid(value: &Value) -> Result<&str, ()> {
    value.as_str().filter(|s| is_uuid(s)).ok_or(())
}

impl RecoverySnapshot {
    pub fn begin(store: &Store, input: SnapshotBinding) -> Result<Self, ()> {
        if !is_uuid(&input.root_id)
            || !is_uuid(&input.authority.instance)
            || !is_uuid(&input.executor_instance_id)
            || !is_uuid(&input.snapshot_id)
            || input.authority.epoch == 0
            || input.authority.epoch > MAX_SAFE_INTEGER
            || input.incarnation == 0
            || input.incarnation > MAX_SAFE_INTEGER
            || store.highest_epoch > input.authority.epoch
        {
            return Err(());
        }
        let migration = store.migration_id().filter(|id| is_uuid(id)).ok_or(())?;
        let revision = store.inventory_revision()?;
        let count = store.inventory_count()?;
        if revision > MAX_SAFE_INTEGER
            || count > MAX_SAFE_INTEGER
            || store.highest_seq > MAX_SAFE_INTEGER
        {
            return Err(());
        }
        let binding = json!({
            "snapshotId":input.snapshot_id,"rootId":input.root_id,
            "executorStoreId":store.store_id,"migrationId":migration,
            "rootEpoch":input.authority.epoch,"authorityInstanceId":input.authority.instance,
            "executorInstanceId":input.executor_instance_id,"incarnation":input.incarnation,
            "revision":revision,"recordCount":count,
            "highestAdmittedOperationSeq":store.highest_seq,"highestAcceptedEpoch":store.highest_epoch
        });
        if !store.inventory_revision().is_ok_and(|r| r == revision) {
            return Err(());
        }
        Ok(Self {
            binding,
            snapshot_id: input.snapshot_id,
            revision,
            highest_seq: store.highest_seq,
            count,
            emitted: 0,
            ordinal: 0,
            after_seq: 0,
            phase: Phase::Streaming,
            last_request: None,
            last_reply: None,
        })
    }

    pub fn begin_frame(&self) -> Value {
        self.authenticated(json!({"type":"inventory-begin","binding":self.binding}))
    }

    pub fn is_current(&self, store: &Store) -> bool {
        store.highest_seq == self.highest_seq
            && store.highest_epoch
                == self.binding["highestAcceptedEpoch"]
                    .as_u64()
                    .unwrap_or(u64::MAX)
            && store.inventory_revision().is_ok_and(|r| r == self.revision)
    }

    pub fn next(
        &mut self,
        store: &Store,
        request: &Value,
        mut overlay: impl FnMut(&mut Value) -> Result<(), ()>,
    ) -> Result<Value, ()> {
        fields(request, &["snapshotId", "ordinal", "afterSeq"])?;
        if uuid(&request["snapshotId"])? != self.snapshot_id || !self.is_current(store) {
            return Err(());
        }
        if matches!(self.phase, Phase::Streaming | Phase::Ended)
            && self.last_request.as_ref() == Some(request)
        {
            return self.last_reply.clone().ok_or(());
        }
        let ordinal = number(&request["ordinal"])?;
        let after = number(&request["afterSeq"])?;
        if !matches!(self.phase, Phase::Streaming)
            || ordinal != self.ordinal
            || after != self.after_seq
        {
            return Err(());
        }
        let records = store.inventory_page(after, PAGE_RECORDS)?;
        let mut items = Vec::new();
        let mut last = after;
        let mut bytes = json!({"v":crate::protocol::INVENTORY_PROTOCOL_VERSION,
            "rootId":self.binding["rootId"],"rootEpoch":self.binding["rootEpoch"],
            "authorityInstanceId":self.binding["authorityInstanceId"],
            "type":"inventory-page","snapshotId":self.snapshot_id,
            "ordinal":ordinal,"afterSeq":after,"items":[]})
        .to_string()
        .len();
        for record in records {
            let seq = record.execution.operation_seq;
            if seq <= last
                || seq > self.highest_seq
                || self.emitted + items.len() as u64 >= self.count
            {
                return Err(());
            }
            let mut item = record.inventory();
            overlay(&mut item)?;
            let next_bytes = bytes
                .checked_add(item.to_string().len())
                .and_then(|n| n.checked_add(usize::from(!items.is_empty())))
                .ok_or(())?;
            if next_bytes + FRAME_OVERHEAD > PAGE_BYTES {
                if items.is_empty() {
                    return Err(());
                }
                break;
            }
            bytes = next_bytes;
            items.push(item);
            last = seq;
        }
        if !self.is_current(store) {
            return Err(());
        }
        let reply = if items.is_empty() {
            if self.emitted != self.count {
                return Err(());
            }
            self.phase = Phase::Ended;
            json!({"type":"inventory-end","snapshotId":self.snapshot_id,
                "pageCount":self.ordinal,"lastSeq":self.after_seq})
        } else {
            self.emitted = self.emitted.checked_add(items.len() as u64).ok_or(())?;
            self.after_seq = last;
            self.ordinal = self.ordinal.checked_add(1).ok_or(())?;
            json!({"type":"inventory-page","snapshotId":self.snapshot_id,
                "ordinal":ordinal,"afterSeq":after,"items":items})
        };
        self.last_request = Some(request.clone());
        let reply = self.authenticated(reply);
        self.last_reply = Some(reply.clone());
        Ok(reply)
    }

    fn receipt<'a>(&self, request: &'a Value) -> Result<&'a str, ()> {
        fields(request, &["snapshotId", "receiptId"])?;
        if uuid(&request["snapshotId"])? != self.snapshot_id {
            return Err(());
        }
        uuid(&request["receiptId"])
    }

    fn receipt_key(&self, receipt: &str) -> String {
        json!({"binding":self.binding,"receiptId":receipt}).to_string()
    }

    pub fn commit(&mut self, store: &Store, request: &Value) -> Result<Value, ()> {
        let receipt = self.receipt(request)?;
        if !self.is_current(store) {
            return Err(());
        }
        match &self.phase {
            Phase::Ended => {
                store.fence_receipt(&self.receipt_key(receipt), self.revision)?;
                self.phase = Phase::Fenced(receipt.to_owned());
            }
            Phase::Fenced(previous) if previous == receipt => (),
            _ => return Err(()),
        }
        Ok(self.authenticated(
            json!({"type":"inventory-fenced","snapshotId":self.snapshot_id,"receiptId":receipt}),
        ))
    }

    pub fn open(&mut self, store: &Store, request: &Value) -> Result<Value, ()> {
        let receipt = self.receipt(request)?;
        if !self.is_current(store) {
            return Err(());
        }
        match &self.phase {
            Phase::Fenced(previous) if previous == receipt => {
                store.accept_receipt(&self.receipt_key(receipt), self.revision)?;
                self.phase = Phase::Opened(receipt.to_owned());
            }
            Phase::Opened(previous) if previous == receipt => (),
            _ => return Err(()),
        }
        Ok(self.authenticated(
            json!({"type":"opened","snapshotId":self.snapshot_id,"receiptId":receipt}),
        ))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn request_fields_and_numbers_are_strict() {
        assert!(
            fields(
                &json!({"snapshotId":"id","ordinal":0,"afterSeq":0}),
                &["snapshotId", "ordinal", "afterSeq"]
            )
            .is_ok()
        );
        assert!(
            fields(
                &json!({"snapshotId":"id","ordinal":0,"afterSeq":0,"extra":true}),
                &["snapshotId", "ordinal", "afterSeq"]
            )
            .is_err()
        );
        assert!(number(&json!(-1)).is_err());
        assert!(number(&json!(MAX_SAFE_INTEGER + 1)).is_err());
        assert!(number(&json!(1.5)).is_err());
        assert!(uuid(&json!("not-a-uuid")).is_err());
    }

    #[test]
    fn receipt_is_bound_to_snapshot_and_full_authority() {
        let snapshot_id = "00000000-0000-4000-8000-000000000001";
        let receipt_id = "00000000-0000-4000-8000-000000000002";
        let snapshot = RecoverySnapshot {
            binding: json!({"snapshotId":snapshot_id,"rootEpoch":7}),
            snapshot_id: snapshot_id.into(),
            revision: 1,
            highest_seq: 0,
            count: 0,
            emitted: 0,
            ordinal: 0,
            after_seq: 0,
            phase: Phase::Ended,
            last_request: None,
            last_reply: None,
        };
        assert_eq!(
            snapshot.receipt(&json!({"snapshotId":snapshot_id,"receiptId":receipt_id})),
            Ok(receipt_id)
        );
        assert!(
            snapshot
                .receipt(&json!({"snapshotId":receipt_id,"receiptId":receipt_id}))
                .is_err()
        );
        let key: Value = serde_json::from_str(&snapshot.receipt_key(receipt_id)).unwrap();
        assert_eq!(key["binding"]["rootEpoch"], 7);
        assert_eq!(key["receiptId"], receipt_id);
    }

    #[test]
    fn new_incarnation_invalidates_abandoned_fence() {
        use uuid::Uuid;

        struct TempDir(std::path::PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let path = std::env::temp_dir().join(format!("poracode-recovery-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        let dir = TempDir(path);
        let id = || Uuid::new_v4().to_string();
        let instance = id();
        let mut store = Store::open_v6(
            &dir.0,
            &id(),
            true,
            &instance,
            &id(),
            (std::process::id(), "1"),
            "test-session",
            &id(),
        )
        .unwrap();
        store.bind_incarnation_instance(&instance).unwrap();
        let authority = Authority {
            epoch: 1,
            instance: id(),
        };
        store.open_incarnation(&authority, 1).unwrap();
        let revision = store.inventory_revision().unwrap();
        store.fence_receipt("old", revision).unwrap();
        store.open_incarnation(&authority, 2).unwrap();
        assert!(store.accept_receipt("old", revision).is_err());
        let next_revision = store.inventory_revision().unwrap();
        assert!(next_revision > revision);
        store.fence_receipt("new", next_revision).unwrap();
        store.accept_receipt("new", next_revision).unwrap();
    }

    #[test]
    fn paged_snapshot_replays_only_last_request_and_fences_revision() {
        use crate::protocol::Execution;
        use uuid::Uuid;

        struct TempDir(std::path::PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let path = std::env::temp_dir().join(format!("poracode-recovery-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        let dir = TempDir(path);
        let id = || Uuid::new_v4().to_string();
        let root = id();
        let authority = Authority {
            epoch: 1,
            instance: id(),
        };
        let mut store = Store::open_v6(
            &dir.0,
            &root,
            true,
            &id(),
            &id(),
            (std::process::id(), "1"),
            "test-session",
            &id(),
        )
        .unwrap();
        store.open_epoch(&authority).unwrap();
        for seq in 1..=129 {
            let generation = id();
            let execution = Execution {
                operation_id: generation.clone(),
                operation_seq: seq,
                generation_id: generation.clone(),
                lease_id: id(),
                stream_id: id(),
            };
            let job = format!("Local\\poracode-execd-{root}-{generation}");
            assert!(
                store
                    .refuse(&authority, &execution, "scope", &job, 80, 24)
                    .unwrap()
            );
        }
        let snapshot_id = id();
        let mut snapshot = RecoverySnapshot::begin(
            &store,
            SnapshotBinding {
                root_id: root,
                authority,
                executor_instance_id: id(),
                incarnation: 1,
                snapshot_id: snapshot_id.clone(),
            },
        )
        .unwrap();
        let first = json!({"snapshotId":snapshot_id,"ordinal":0,"afterSeq":0});
        let page = snapshot.next(&store, &first, |_| Ok(())).unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), PAGE_RECORDS);
        assert_eq!(snapshot.next(&store, &first, |_| Ok(())).unwrap(), page);
        let receipt = json!({"snapshotId":snapshot_id,"receiptId":id()});
        assert!(snapshot.commit(&store, &receipt).is_err());
        assert!(
            snapshot
                .next(
                    &store,
                    &json!({"snapshotId":snapshot_id,"ordinal":2,"afterSeq":128}),
                    |_| Ok(())
                )
                .is_err()
        );
        let second = snapshot
            .next(
                &store,
                &json!({"snapshotId":snapshot_id,"ordinal":1,"afterSeq":128}),
                |_| Ok(()),
            )
            .unwrap();
        assert_eq!(second["items"].as_array().unwrap().len(), 1);
        let end = snapshot
            .next(
                &store,
                &json!({"snapshotId":snapshot_id,"ordinal":2,"afterSeq":129}),
                |_| Ok(()),
            )
            .unwrap();
        assert_eq!(end["type"], "inventory-end");
        assert_eq!(end["pageCount"], 2);
        assert!(snapshot.open(&store, &receipt).is_err());
        snapshot.commit(&store, &receipt).unwrap();
        snapshot.open(&store, &receipt).unwrap();
        store.bump_inventory_revision().unwrap();
        assert!(snapshot.open(&store, &receipt).is_err());
    }
}
