use super::{Arc, ExecdClientConfig, ExecdConnection, ExecdRecovery, Value, json, lock_unpoisoned};

const MAX_PAGE_BYTES: usize = 256 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub(super) fn parse(bytes: &[u8]) -> Result<Value, String> {
    struct Unique(Value);
    impl<'de> serde::Deserialize<'de> for Unique {
        fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
            use serde::de::{MapAccess, SeqAccess, Visitor};
            struct UniqueVisitor;
            impl<'de> Visitor<'de> for UniqueVisitor {
                type Value = Unique;
                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("JSON without duplicate keys")
                }
                fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<Unique, E> {
                    Ok(Unique(json!(v)))
                }
                fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Unique, E> {
                    Ok(Unique(json!(v)))
                }
                fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Unique, E> {
                    Ok(Unique(json!(v)))
                }
                fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Unique, E> {
                    serde_json::Number::from_f64(v)
                        .map(|n| Unique(Value::Number(n)))
                        .ok_or_else(|| E::custom("Invalid number"))
                }
                fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Unique, E> {
                    Ok(Unique(json!(v)))
                }
                fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Unique, E> {
                    Ok(Unique(json!(v)))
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
                    let mut values = serde_json::Map::new();
                    while let Some((key, Unique(value))) = a.next_entry::<String, Unique>()? {
                        if values.insert(key, value).is_some() {
                            return Err(serde::de::Error::custom("Duplicate field"));
                        }
                    }
                    Ok(Unique(Value::Object(values)))
                }
            }
            d.deserialize_any(UniqueVisitor)
        }
    }
    serde_json::from_slice::<Unique>(bytes)
        .map(|v| v.0)
        .map_err(|_| "Invalid executor recovery JSON.".into())
}

fn exact(value: &Value, fields: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
    })
}

fn number(value: &Value, field: &str) -> Result<u64, String> {
    value
        .get(field)
        .and_then(Value::as_u64)
        .filter(|n| *n <= MAX_SAFE_INTEGER)
        .ok_or_else(|| "Invalid executor recovery number.".into())
}

fn uuid(value: &Value, field: &str) -> Result<String, String> {
    let text = value
        .get(field)
        .and_then(Value::as_str)
        .ok_or("Missing executor recovery identity.")?;
    let id = uuid::Uuid::parse_str(text).map_err(|_| "Invalid executor recovery identity.")?;
    if id.to_string() != text {
        return Err("Invalid executor recovery identity.".into());
    }
    Ok(text.to_owned())
}

fn envelope(conn: &ExecdConnection, frame: &Value, fields: &[&str]) -> Result<(), String> {
    let mut keys = vec!["v", "type", "rootId", "rootEpoch", "authorityInstanceId"];
    keys.extend_from_slice(fields);
    if !exact(frame, &keys)
        || frame["v"].as_u64() != Some(6)
        || frame["rootId"].as_str() != Some(conn.root_id.as_str())
        || frame["rootEpoch"].as_u64() != Some(conn.authority.root_epoch)
        || frame["authorityInstanceId"].as_str()
            != Some(conn.authority.authority_instance_id.as_str())
    {
        return Err("Executor recovery authority differs.".into());
    }
    Ok(())
}

fn request(conn: &ExecdConnection, kind: &str, body: Value) -> Result<(), String> {
    let mut frame = authority(conn);
    frame["v"] = json!(6);
    frame["type"] = json!(kind);
    for (key, value) in body.as_object().ok_or("Invalid recovery request.")? {
        frame[key] = value.clone();
    }
    conn.send_json_line(&frame)
}

fn action(
    conn: &ExecdConnection,
    action: &str,
    binding: &Value,
    extra: Value,
) -> Result<Value, String> {
    let recovery = conn
        .recovery
        .as_deref()
        .ok_or("Missing executor recovery owner.")?;
    let mut payload = json!({"authority":authority(conn),"binding":binding});
    for (key, value) in extra.as_object().ok_or("Invalid recovery action.")? {
        payload[key] = value.clone();
    }
    commit(recovery, action, payload)
}

type ReleaseCallback = Arc<dyn Fn(&[&str]) -> Result<(), String> + Send + Sync>;

pub(super) struct FencedInventory {
    binding: Value,
    receipt: Value,
    pub(super) orphans: std::collections::HashMap<String, Value>,
    /// Already-retired orphan identities and proofs retained so duplicate
    /// `orphan-retired` frames (e.g. concurrent `retire-orphan` / lease expiry)
    /// validate and succeed idempotently instead of failing the connection.
    pub(super) retired_orphans: std::collections::HashMap<String, (Value, Value)>,
    /// Ended executions whose last output the executor still holds.
    pub(super) finals: std::collections::HashMap<String, Value>,
    /// The newest launch sequence the executor knows for each scope.
    pub(super) latest: std::collections::HashMap<String, u64>,
    pub(super) on_release: Option<ReleaseCallback>,
    active: bool,
}

#[cfg(test)]
impl FencedInventory {
    pub(super) fn test_active(orphans: std::collections::HashMap<String, Value>) -> Self {
        Self {
            binding: json!({}),
            receipt: json!({}),
            orphans,
            retired_orphans: Default::default(),
            finals: Default::default(),
            latest: Default::default(),
            on_release: None,
            active: true,
        }
    }
}

pub(super) struct Transfer {
    owner: Arc<ExecdConnection>,
    binding: Option<Value>,
    ordinal: u64,
    last_seq: u64,
    count: u64,
    receipt: Option<Value>,
    orphans: std::collections::HashMap<String, Value>,
    finals: std::collections::HashMap<String, Value>,
    latest: std::collections::HashMap<String, u64>,
}

impl Transfer {
    pub(super) fn new(owner: Arc<ExecdConnection>) -> Self {
        Self {
            owner,
            binding: None,
            ordinal: 0,
            last_seq: 0,
            count: 0,
            receipt: None,
            orphans: Default::default(),
            finals: Default::default(),
            latest: Default::default(),
        }
    }
    pub(super) fn receive(
        &mut self,
        conn: &ExecdConnection,
        frame: Value,
        bytes: usize,
    ) -> Result<bool, String> {
        let kind = frame["type"]
            .as_str()
            .ok_or("Missing executor recovery frame type.")?;
        match kind {
            "inventory-begin" if self.binding.is_none() => {
                envelope(conn, &frame, &["binding"])?;
                let b = &frame["binding"];
                let fields = [
                    "snapshotId",
                    "rootId",
                    "executorStoreId",
                    "migrationId",
                    "rootEpoch",
                    "authorityInstanceId",
                    "executorInstanceId",
                    "incarnation",
                    "revision",
                    "recordCount",
                    "highestAdmittedOperationSeq",
                    "highestAcceptedEpoch",
                ];
                if !exact(b, &fields) {
                    return Err("Invalid executor recovery binding.".into());
                }
                for field in [
                    "snapshotId",
                    "rootId",
                    "executorStoreId",
                    "migrationId",
                    "authorityInstanceId",
                    "executorInstanceId",
                ] {
                    uuid(b, field)?;
                }
                let recovery = conn
                    .recovery
                    .as_ref()
                    .ok_or("Missing executor recovery owner.")?;
                if b["rootId"] != json!(conn.root_id)
                    || b["executorStoreId"] != json!(conn.identity.executor_store_id)
                    || b["migrationId"] != json!(recovery.migration_id())
                    || b["authorityInstanceId"] != json!(conn.authority.authority_instance_id)
                    || b["executorInstanceId"] != json!(conn.identity.executor_instance_id)
                    || number(b, "rootEpoch")? != conn.authority.root_epoch
                    || number(b, "incarnation")? != conn.incarnation
                    || number(b, "highestAcceptedEpoch")? > conn.authority.root_epoch
                    || number(b, "highestAdmittedOperationSeq")?
                        < conn.identity.highest_admitted_operation_seq
                    || number(b, "highestAcceptedEpoch")? < conn.identity.highest_accepted_epoch
                {
                    return Err("Executor recovery binding differs.".into());
                }
                number(b, "revision")?;
                number(b, "recordCount")?;
                action(conn, "beginInventoryV6", b, json!({}))?;
                self.binding = Some(b.clone());
                request(
                    conn,
                    "inventory-next",
                    json!({"snapshotId":b["snapshotId"],"ordinal":0,"afterSeq":0}),
                )?;
            }
            "inventory-page" => {
                envelope(
                    conn,
                    &frame,
                    &["snapshotId", "ordinal", "afterSeq", "items"],
                )?;
                let b = self
                    .binding
                    .as_ref()
                    .ok_or("Executor recovery page has no binding.")?;
                let items = frame["items"]
                    .as_array()
                    .filter(|items| !items.is_empty() && items.len() <= 128)
                    .ok_or("Invalid executor recovery page size.")?;
                if bytes > MAX_PAGE_BYTES
                    || frame["snapshotId"] != b["snapshotId"]
                    || number(&frame, "ordinal")? != self.ordinal
                    || number(&frame, "afterSeq")? != self.last_seq
                    || self.receipt.is_some()
                {
                    return Err("Executor recovery page is out of order.".into());
                }
                let mut last = self.last_seq;
                for item in items {
                    let seq = number(item, "operationSeq")?;
                    if seq <= last || seq > number(b, "highestAdmittedOperationSeq")? {
                        return Err("Executor recovery sequence is out of order.".into());
                    }
                    last = seq;
                }
                self.count = self
                    .count
                    .checked_add(items.len() as u64)
                    .ok_or("Executor recovery count overflow.")?;
                if self.count > number(b, "recordCount")? {
                    return Err("Executor recovery count exceeded.".into());
                }
                let reply = action(
                    conn,
                    "stageInventoryPageV6",
                    b,
                    json!({
                        "page":{"ordinal":self.ordinal,"afterSeq":self.last_seq,"items":items}
                    }),
                )?;
                // A leader can exit before the executor finishes joining its workers,
                // or a previous crash may have left an unresolved record that can
                // now be re-verified once the prior executor/process ends.
                for item in items.iter().filter(|item| {
                    matches!(
                        item["state"].as_str(),
                        Some("starting" | "orphaned" | "exited" | "retiring" | "unresolved")
                    )
                }) {
                    let generation = uuid(item, "executionGenerationId")?;
                    self.orphans.insert(generation, item.clone());
                }
                for item in items {
                    if let Some(scope) = item["scopeKey"].as_str() {
                        let latest = self.latest.entry(scope.to_owned()).or_default();
                        *latest = (*latest).max(number(item, "operationSeq")?);
                    }
                    if item["outputDisposition"] == "pending" {
                        let generation = uuid(item, "executionGenerationId")?;
                        self.finals.insert(generation, item.clone());
                    }
                }
                self.ordinal += 1;
                self.last_seq = last;
                if number(&reply, "nextOrdinal")? != self.ordinal
                    || number(&reply, "lastSeq")? != self.last_seq
                {
                    return Err("Writer inventory cursor differs.".into());
                }
                request(
                    conn,
                    "inventory-next",
                    json!({"snapshotId":b["snapshotId"],
                    "ordinal":self.ordinal,"afterSeq":self.last_seq}),
                )?;
            }
            "inventory-end" => {
                envelope(conn, &frame, &["snapshotId", "pageCount", "lastSeq"])?;
                let b = self
                    .binding
                    .as_ref()
                    .ok_or("Executor recovery end has no binding.")?;
                if frame["snapshotId"] != b["snapshotId"]
                    || number(&frame, "pageCount")? != self.ordinal
                    || number(&frame, "lastSeq")? != self.last_seq
                    || self.count != number(b, "recordCount")?
                    || self.receipt.is_some()
                {
                    return Err("Executor recovery snapshot is incomplete.".into());
                }
                let receipt = action(
                    conn,
                    "prepareInventoryV6",
                    b,
                    json!({
                        "end":{"pageCount":self.ordinal,"lastSeq":self.last_seq}
                    }),
                )?;
                if !exact(&receipt, &["receiptId", "digest", "claimRevision"]) {
                    return Err("Invalid writer inventory receipt.".into());
                }
                uuid(&receipt, "receiptId")?;
                number(&receipt, "claimRevision")?;
                if !receipt["digest"]
                    .as_str()
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err("Invalid writer inventory digest.".into());
                }
                request(
                    conn,
                    "inventory-commit",
                    json!({"snapshotId":b["snapshotId"],"receiptId":receipt["receiptId"]}),
                )?;
                self.receipt = Some(receipt);
            }
            "inventory-fenced" => {
                envelope(conn, &frame, &["snapshotId", "receiptId"])?;
                let b = self
                    .binding
                    .as_ref()
                    .ok_or("Executor recovery fence has no binding.")?;
                let receipt = self
                    .receipt
                    .as_ref()
                    .ok_or("Executor recovery fence has no receipt.")?;
                if frame["snapshotId"] != b["snapshotId"]
                    || frame["receiptId"] != receipt["receiptId"]
                {
                    return Err("Executor recovery fence differs.".into());
                }
                action(conn, "fenceInventoryV6", b, json!({"receipt":receipt}))?;
                *lock_unpoisoned(&conn.recovery_receipt) = Some(FencedInventory {
                    binding: b.clone(),
                    receipt: receipt.clone(),
                    orphans: std::mem::take(&mut self.orphans),
                    retired_orphans: Default::default(),
                    finals: std::mem::take(&mut self.finals),
                    latest: std::mem::take(&mut self.latest),
                    on_release: None,
                    active: false,
                });
                self.binding = None;
                return Ok(true);
            }
            _ => return Err("Unexpected executor recovery frame.".into()),
        }
        Ok(false)
    }

    pub(super) fn abandon(&self, conn: &ExecdConnection) {
        if let Some(binding) = &self.binding {
            let _ = action(conn, "abandonInventoryV6", binding, json!({}));
        }
    }
}

impl Drop for Transfer {
    fn drop(&mut self) {
        self.abandon(&self.owner);
    }
}

pub(super) fn open(conn: &ExecdConnection) -> Result<(), String> {
    let mut req = authority(conn);
    req["v"] = json!(6);
    req["type"] = json!("open");
    let binding = {
        let guard = lock_unpoisoned(&conn.recovery_receipt);
        let state = guard.as_ref().ok_or("Missing fenced recovery receipt.")?;
        req["snapshotId"] = state.binding["snapshotId"].clone();
        req["receiptId"] = state.receipt["receiptId"].clone();
        state.binding.clone()
    };
    // This round trip includes activation of the full staged inventory.
    if let Err(error) =
        conn.request_global_with_timeout("opened", &req, std::time::Duration::from_secs(120))
    {
        let _ = action(conn, "abandonInventoryV6", &binding, json!({}));
        return Err(error);
    }
    Ok(())
}

// Activate on the reader before accepting a retirement in the same socket read.
pub(super) fn opened(conn: &ExecdConnection, reply: &Value) -> Result<(), String> {
    envelope(conn, reply, &["snapshotId", "receiptId"])?;
    let mut guard = lock_unpoisoned(&conn.recovery_receipt);
    let state = guard.as_mut().ok_or("Missing fenced recovery receipt.")?;
    if state.active
        || reply["snapshotId"] != state.binding["snapshotId"]
        || reply["receiptId"] != state.receipt["receiptId"]
    {
        return Err("Executor opened a different inventory receipt.".into());
    }
    action(
        conn,
        "activateInventoryV6",
        &state.binding,
        json!({"receipt":state.receipt}),
    )?;
    confirm(conn)?;
    state.active = true;
    Ok(())
}

pub(super) fn scopes_clear(
    conn: &ExecdConnection,
    mut scopes: Vec<String>,
    query: &str,
) -> Result<bool, String> {
    scopes.retain(|scope| scope.encode_utf16().count() <= 200);
    conn.recovery
        .as_ref()
        .ok_or("Missing recovery authority")?
        .read(
            query,
            json!({"authority":authority(conn), "scopeKeys":scopes}),
        )?
        .as_bool()
        .ok_or_else(|| "Invalid execution scope result".to_owned())
}

// The reader also delivers launch acknowledgements. Never wait for admission_order here.
fn project_retirement(
    conn: &ExecdConnection,
    key: &str,
    notify: &ReleaseCallback,
) -> Result<(), String> {
    let mut released = Vec::new();
    for id in super::ExecdClient::thread_ids_for_scope(key) {
        if scopes_clear(
            conn,
            super::ExecdClient::thread_scopes(id),
            "recoveryScopesClear",
        )? {
            released.push(id);
        }
    }
    if !released.is_empty() {
        notify(&released)?;
    }
    Ok(())
}

pub(super) fn orphan_retired(
    conn: &Arc<ExecdConnection>,
    frame: &Value,
) -> Result<(String, bool), String> {
    let generation = uuid(frame, "executionGenerationId")?;
    let mut guard = lock_unpoisoned(&conn.recovery_receipt);
    let state = guard
        .as_mut()
        .filter(|s| s.active)
        .ok_or("No active recovery snapshot.")?;
    let valid_envelope = |item: &Value| {
        frame["v"] == 6
            && frame["rootId"] == conn.root_id
            && ["operationId", "operationSeq", "leaseId"]
                .iter()
                .all(|key| frame[*key] == item[*key])
            && exact(
                &frame["proof"],
                &[
                    "executorConfirmed",
                    "kernelEmpty",
                    "resourcesJoined",
                    "launchEffectsFenced",
                ],
            )
    };
    let Some(item) = state.orphans.get(&generation) else {
        if let Some((retired_item, recorded_proof)) = state.retired_orphans.get(&generation) {
            if !valid_envelope(retired_item) || frame["proof"] != *recorded_proof {
                return Err("Orphan retirement differs from the active inventory.".into());
            }
            return Ok((generation, true));
        }
        return Err("Unknown orphan retirement.".into());
    };
    if !valid_envelope(item) {
        return Err("Orphan retirement differs from the active inventory.".into());
    }
    let mut proof = frame["proof"].clone();
    proof["leaseId"] = item["leaseId"].clone();
    proof["operationSeq"] = item["operationSeq"].clone();
    let completed = super::lifecycle::retire(
        conn,
        item["operationId"]
            .as_str()
            .ok_or("Missing orphan operation.")?,
        &proof,
        Some((&state.binding["snapshotId"], item)),
    )?;
    if completed {
        if let Some(notify) = &state.on_release
            && let Some(key) = item["scopeKey"].as_str()
            && project_retirement(conn, key, notify).is_err()
        {
            // Retry only the projection, rechecking custody each time. The
            // retirement proof has already been committed exactly once.
            let weak = Arc::downgrade(conn);
            let notify = Arc::clone(notify);
            let key = key.to_owned();
            tokio::spawn(async move {
                for delay in [100, 500, 2000] {
                    tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                    let Some(conn) = weak.upgrade() else { return };
                    if conn.stopping.load(std::sync::atomic::Ordering::Acquire)
                        || conn.failed.load(std::sync::atomic::Ordering::Acquire)
                        || project_retirement(&conn, &key, &notify).is_ok()
                    {
                        return;
                    }
                }
                eprintln!("Failed to project retired execution status");
            });
        }
        if let Some(retired_item) = state.orphans.remove(&generation) {
            state
                .retired_orphans
                .insert(generation.clone(), (retired_item, frame["proof"].clone()));
        }
        if state.orphans.is_empty() {
            state.on_release = None;
        }
    }
    Ok((generation, completed))
}

pub(super) fn reconcile_unresolved(
    conn: &ExecdConnection,
    frame: &Value,
) -> Result<String, String> {
    if !exact(
        frame,
        &[
            "v",
            "type",
            "rootId",
            "operationId",
            "operationSeq",
            "executionGenerationId",
            "leaseId",
            "state",
        ],
    ) || frame["v"] != 6
        || frame["rootId"] != conn.root_id
        || frame["state"].as_str().is_none()
    {
        return Err("Invalid executor reconcile-unresolved frame.".into());
    }
    let generation = uuid(frame, "executionGenerationId")?;
    let guard = lock_unpoisoned(&conn.recovery_receipt);
    if let Some(state) = guard.as_ref().filter(|s| s.active) {
        let expected = state
            .orphans
            .get(&generation)
            .or_else(|| state.retired_orphans.get(&generation).map(|(item, _)| item));
        if let Some(item) = expected
            && ["operationId", "operationSeq", "leaseId"]
                .iter()
                .any(|key| frame[*key] != item[*key])
        {
            return Err("Executor reconcile-unresolved differs from the active inventory.".into());
        }
    }
    Ok(generation)
}

fn orphan_control_frame(conn: &ExecdConnection, kind: &str, item: &Value) -> Option<Value> {
    Some(json!({
        "v": 6,
        "type": kind,
        "rootId": conn.root_id,
        "rootEpoch": conn.authority.root_epoch,
        "authorityInstanceId": conn.authority.authority_instance_id,
        "operationId": item["operationId"].as_str()?,
        "operationSeq": item["operationSeq"].as_u64()?,
        "executionGenerationId": item["executionGenerationId"].as_str()?,
        "leaseId": item["leaseId"].as_str()?,
    }))
}

/// Immediately ask `execd` to retire non-terminal orphan executions (structured
/// GUI / ACP / provider scopes) instead of waiting for their 30s orphan lease.
pub(super) fn retire_non_terminal_orphans(conn: &ExecdConnection) {
    if !conn
        .orphan_reconcile
        .load(std::sync::atomic::Ordering::Acquire)
        || conn.failed.load(std::sync::atomic::Ordering::Acquire)
    {
        return;
    }
    let frames: Vec<Value> = {
        let guard = lock_unpoisoned(&conn.recovery_receipt);
        let Some(state) = guard.as_ref().filter(|s| s.active) else {
            return;
        };
        state
            .orphans
            .values()
            .filter(|item| {
                matches!(
                    item["state"].as_str(),
                    Some("orphaned" | "starting" | "exited" | "retiring")
                ) && item["scopeKey"]
                    .as_str()
                    .is_some_and(|scope| scope.contains(':'))
            })
            .filter_map(|item| orphan_control_frame(conn, "retire-orphan", item))
            .collect()
    };
    for frame in frames {
        let _ = conn.send_json_line(&frame);
    }
}

/// Actively retire or re-verify any inventory orphans/unresolved records that
/// block `scopes`, waiting up to `timeout` for `orphan-retired` or
/// `reconcile-unresolved` replies before rechecking custody clearance.
pub(super) fn reconcile_scopes(
    conn: &ExecdConnection,
    scopes: &[String],
    timeout: std::time::Duration,
) {
    if !conn
        .orphan_reconcile
        .load(std::sync::atomic::Ordering::Acquire)
        || conn.failed.load(std::sync::atomic::Ordering::Acquire)
    {
        return;
    }
    let mut requests: Vec<(String, u64, Value, std::sync::mpsc::Receiver<bool>)> = Vec::new();
    {
        let guard = lock_unpoisoned(&conn.recovery_receipt);
        let Some(state) = guard.as_ref().filter(|s| s.active) else {
            return;
        };
        // Always acquire `recovery_receipt` before `reconcile_waiters` to match
        // reader lock ordering and prevent a lost wakeup between lookup and insert.
        let mut waiters = lock_unpoisoned(&conn.reconcile_waiters);
        for (generation, item) in &state.orphans {
            let Some(scope) = item["scopeKey"].as_str() else {
                continue;
            };
            if !scopes.iter().any(|candidate| candidate == scope) {
                continue;
            }
            let kind = match item["state"].as_str() {
                Some("orphaned" | "starting" | "exited" | "retiring") => "retire-orphan",
                Some("unresolved") => "reconcile-scope",
                _ => continue,
            };
            let Some(frame) = orphan_control_frame(conn, kind, item) else {
                continue;
            };
            let (tx, rx) = std::sync::mpsc::channel();
            let waiter_id = conn
                .next_reconcile_waiter
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let key = generation.to_ascii_lowercase();
            waiters
                .entry(key.clone())
                .or_default()
                .push((waiter_id, tx));
            requests.push((key, waiter_id, frame, rx));
        }
    }
    if requests.is_empty() {
        return;
    }
    let remove_waiter = |key: &str, waiter_id: u64| {
        let mut waiters = lock_unpoisoned(&conn.reconcile_waiters);
        if let Some(list) = waiters.get_mut(key) {
            list.retain(|(id, _)| *id != waiter_id);
            if list.is_empty() {
                waiters.remove(key);
            }
        }
    };
    let deadline = std::time::Instant::now() + timeout;
    let mut pending = Vec::with_capacity(requests.len());
    for (key, waiter_id, frame, rx) in requests {
        if conn.send_json_line(&frame).is_ok() {
            pending.push((key, waiter_id, rx));
        } else {
            remove_waiter(&key, waiter_id);
        }
    }
    for (key, waiter_id, rx) in pending {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() || rx.recv_timeout(remaining).is_err() {
            remove_waiter(&key, waiter_id);
        }
    }
}

pub(super) fn authority(conn: &ExecdConnection) -> Value {
    json!({
        "rootId": conn.root_id,
        "rootEpoch": conn.authority.root_epoch,
        "authorityInstanceId": conn.authority.authority_instance_id,
    })
}

fn commit(recovery: &dyn ExecdRecovery, action: &str, payload: Value) -> Result<Value, String> {
    let result = recovery.commit(action, payload)?;
    let receipt = result.get("receipt").ok_or("Missing custody receipt.")?;
    if receipt.get("contradiction").is_some() {
        return Err("Executor custody evidence conflicts with the journal.".into());
    }
    Ok(receipt.clone())
}

pub(super) fn provision(
    config: &ExecdClientConfig,
    endpoint: &str,
    executor_id: &str,
    key: &str,
) -> Result<u64, String> {
    let Some(recovery) = config.recovery.as_deref() else {
        return Ok(config.incarnation);
    };
    let receipt = commit(
        recovery,
        "provision",
        json!({
            "authority": {"rootId":config.root_id,"rootEpoch":config.root_epoch,
                "authorityInstanceId":config.authority_instance_id},
            "executorInstanceId":executor_id,"pipeEndpoint":endpoint,"controlKey":key,
        }),
    )?;
    receipt
        .as_u64()
        .filter(|n| (1..=MAX_SAFE_INTEGER).contains(n))
        .ok_or_else(|| "Invalid executor controller incarnation.".into())
}

pub(super) fn record(conn: &ExecdConnection, challenge: &Value) -> Result<(), String> {
    let Some(recovery) = conn.recovery.as_deref() else {
        return Ok(());
    };
    let store = challenge["executorStoreId"]
        .as_str()
        .ok_or("Missing executor store.")?;
    recovery.bind_store(store)?;
    commit(
        recovery,
        "recordExecutorInstance",
        json!({
            "authority":authority(conn), "rootId":conn.root_id,
            "executorInstanceId":conn.identity.executor_instance_id,
            "currentExecutorInstanceId":conn.identity.executor_instance_id,
            "executorStoreId":store, "pid":challenge["pid"], "creationTicks":challenge["creationTicks"],
            "bootId":challenge["bootId"], "highestAcceptedEpoch":challenge["highestAcceptedEpoch"],
            "highestAdmittedOperationSeq":challenge["highestAdmittedOperationSeq"],
        }),
    )?;
    Ok(())
}

pub(super) fn confirm(conn: &ExecdConnection) -> Result<(), String> {
    let Some(recovery) = conn.recovery.as_deref() else {
        return Ok(());
    };
    commit(
        recovery,
        "confirmExecutorEpochOpened",
        json!({
            "authority":authority(conn), "rootId":conn.root_id,
            "rootEpoch":conn.authority.root_epoch,
            "authorityInstanceId":conn.authority.authority_instance_id,
            "executorInstanceId":conn.identity.executor_instance_id,
            "currentExecutorInstanceId":conn.identity.executor_instance_id,
            "controllerIncarnation":conn.incarnation, "currentExecutorInventoryRequired":false,
        }),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_json_rejects_duplicate_nested_fields() {
        assert!(parse(br#"{"binding":{"snapshotId":"a","snapshotId":"b"}}"#).is_err());
        assert!(parse(br#"{"items":[{"operationSeq":1,"operationSeq":2}]}"#).is_err());
        assert!(
            parse(br#"{"items":[{"operationSeq":1}]}"#)
                .is_ok_and(|value| value["items"][0]["operationSeq"] == 1)
        );
    }

    #[test]
    fn reconnect_binding_rejects_mismatches_and_redacts_key() {
        let mut config = ExecdClientConfig::new(std::env::temp_dir());
        let executor = uuid::Uuid::new_v4().to_string();
        let store = uuid::Uuid::new_v4().to_string();
        let boot = uuid::Uuid::new_v4().to_string();
        let key = "ab".repeat(32);
        let binding = json!({
            "executorInstanceId":executor,"rootId":config.root_id,
            "pipeEndpoint":super::super::select_endpoint(&config.state_dir, &config.root_id, &executor),
            "controlKey":key,"highestMintedControllerIncarnation":1,"executorStoreId":store,
            "pid":123,"bootId":boot,"creationTicks":"123456"
        });
        for (field, invalid) in [
            ("rootId", json!(uuid::Uuid::new_v4().to_string())),
            ("executorStoreId", json!(uuid::Uuid::new_v4().to_string())),
            ("pipeEndpoint", json!("untrusted")),
            ("controlKey", json!("invalid")),
            ("pid", json!(0)),
            ("bootId", json!("invalid")),
            ("creationTicks", json!("0123")),
            ("highestMintedControllerIncarnation", json!(0)),
        ] {
            let mut bad = binding.clone();
            bad[field] = invalid;
            assert!(config.bind_reconnect(&bad, &store).is_err());
            assert!(config.control_key.is_none());
            assert!(config.reconnect_endpoint.is_none());
        }
        assert!(config.bind_reconnect(&binding, &store).is_ok());
        assert!(!format!("{config:?}").contains(&key));
    }
}
