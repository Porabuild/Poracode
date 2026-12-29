//! Reconcile authenticated Windows executor evidence in the writer transaction.
pub(super) use super::has_retirement_proof as proof;
use super::{
    INVENTORY_NOT_ADMITTED_OUTCOME, NOT_ADMITTED_OUTCOME, NOT_ATTEMPTED_OUTCOME, OpResult, failed,
    now_ms, sql_failed,
};
use rusqlite::{Transaction, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

pub(super) struct Context<'a> {
    pub(super) input: &'a Value,
    pub(super) claims: &'a [Value],
    pub(super) launches: &'a [Value],
    pub(super) previous: &'a [Value],
    pub(super) proven_rejected: Vec<i64>,
    pub(super) releasable_orphans: HashSet<String>,
    pub(super) historical_orphans: HashSet<String>,
    pub(super) historical_retirements: HashSet<String>,
    pub(super) proven_retired_orphans: HashSet<String>,
    histories: HashMap<String, Vec<String>>,
}

pub(super) fn job_matches(root: &str, generation: &str, job: &Value, pid: &Value) -> bool {
    job.as_str()
        .is_some_and(|name| super::expected_job_name(root, generation, name, pid.as_i64()))
}
pub(super) fn same_process(a: &Value, b: &Value) -> bool {
    !a["pid"].is_null()
        && a["pid"] == b["pid"]
        && (a["creationTicks"].is_null()
            || b["creationTicks"].is_null()
            || a["creationTicks"] == b["creationTicks"])
}
pub(super) fn lease_advanced(
    ctx: &Context<'_>,
    generation: &Value,
    old: &Value,
    new: &Value,
) -> bool {
    if old == new {
        return true;
    }
    let Some(history) = ctx.histories.get(string(generation)) else {
        return false;
    };
    let index = |lease: &Value| history.iter().position(|v| lease == v);
    matches!((index(old),index(new)),(Some(a),Some(b)) if b>a)
}
pub(super) fn no_admission(item: &Value, claim: &Value, launch: &Value, highest: i64) -> bool {
    item["state"] == "not-admitted"
        && ["pid", "creationTicks", "proof"]
            .iter()
            .all(|k| item[k].is_null())
        && ["pid", "creationTicks", "jobName"]
            .iter()
            .all(|k| claim[k].is_null())
        && matches!(
            string(&launch["state"]),
            "dispatching" | "acknowledged" | "ambiguous" | "rejected"
        )
        && !claim["executorInstanceId"].is_null()
        && claim["rootEpoch"]
            .as_i64()
            .is_some_and(|epoch| epoch <= highest)
        && ["executionGenerationId", "scopeKey", "leaseId"]
            .iter()
            .all(|k| item[k] == claim[k])
        && item["operationId"] == launch["operationId"]
        && item["operationSeq"] == launch["operationSeq"]
        && job_matches(
            string(&claim["rootId"]),
            generation(claim),
            &item["jobName"],
            &item["pid"],
        )
}

// Called only for a previously retired executor claim with a non-rejected launch.
pub(super) fn exact_retirement(tx: &Transaction<'_>, launch: &Value) -> OpResult<bool> {
    tx.query_row("SELECT EXISTS(SELECT 1 FROM execution_claims c JOIN execution_operations o ON o.execution_generation_id=c.execution_generation_id
 WHERE o.operation_id=?1 AND o.kind='launch' AND o.state<>'rejected' AND c.state='retired' AND c.desired_state='retire'
 AND c.executor_instance_id IS NOT NULL AND o.operation_seq IS NOT NULL AND c.lease_id IS NOT NULL AND c.root_epoch IS NOT NULL
 AND ((o.state='completed' AND o.outcome=?2) OR EXISTS(SELECT 1 FROM execution_operations r WHERE r.operation_id=?3 AND r.kind='retire' AND r.state='completed' AND r.outcome=?4)))",
 params![string(&launch["operationId"]),super::INVENTORY_RETIREMENT_OUTCOME,super::retirement::retirement_id(string(&launch["operationId"])),super::EXECUTOR_RETIREMENT_OUTCOME],|row|row.get(0)).map_err(sql_failed)
}
pub(super) fn quarantine_conflicts(tx: &Transaction<'_>) -> OpResult<()> {
    super::quarantine_conflicting_inventory(tx, now_ms()).map_err(sql_failed)
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
fn generation(value: &Value) -> &str {
    string(&value["executionGenerationId"])
}
fn items(input: &Value) -> &[Value] {
    input["items"].as_array().map_or(&[], Vec::as_slice)
}
fn seq(value: &Value) -> i64 {
    value["operationSeq"].as_i64().unwrap_or_default()
}

fn rows(tx: &Transaction<'_>, query: &str) -> OpResult<Vec<Value>> {
    let mut stmt = tx.prepare(query).map_err(sql_failed)?;
    stmt.query_map([], |row| row.get::<_, String>(0))
        .map_err(sql_failed)?
        .map(|row| {
            serde_json::from_str(&row.map_err(sql_failed)?)
                .map_err(|_| failed("Invalid executor inventory evidence"))
        })
        .collect()
}
#[derive(Default)]
struct Conflicts {
    reasons: Vec<&'static str>,
    scopes: BTreeSet<(String, String)>,
    global: bool,
}
impl Conflicts {
    fn scope(&mut self, item: &Value) {
        self.scopes
            .insert((string(&item["scopeKey"]).into(), generation(item).into()));
    }
    fn conflict(&mut self, reason: &'static str, related: &[&Value], index: &Index<'_>) {
        self.reasons.push(reason);
        self.global |= related.is_empty();
        for item in related {
            self.scope(item);
            for (claim, launch) in &index.pairs {
                if related_launch(item, claim, launch)
                    || (!claim["jobName"].is_null() && claim["jobName"] == item["jobName"])
                    || same_process(item, claim)
                {
                    self.scope(claim)
                }
            }
        }
    }
    fn persist(self, tx: &Transaction<'_>, ctx: &Context<'_>) -> OpResult<Value> {
        let mut evidence = ctx.input.clone();
        evidence
            .as_object_mut()
            .ok_or_else(|| failed("Invalid inventory"))?
            .retain(|key, _| {
                matches!(
                    key.as_str(),
                    "rootId"
                        | "rootEpoch"
                        | "authorityInstanceId"
                        | "executorStoreId"
                        | "highestAcceptedEpoch"
                        | "highestAdmittedOperationSeq"
                        | "items"
                )
            });
        evidence["reasons"] = json!(self.reasons);
        let scopes: Vec<_> = if self.global {
            vec![]
        } else {
            self.scopes.into_iter().collect()
        };
        let id = super::record_contradiction(
            tx,
            string(&ctx.input["executorInstanceId"]),
            self.reasons[0],
            &evidence,
            &scopes,
        )?;
        if !self.global {
            let mut insert=tx.prepare("INSERT OR IGNORE INTO executor_rejected_constraints(contradiction_id,scope_key,execution_generation_id) VALUES (?1,?2,?3)").map_err(sql_failed)?;
            for item in items(ctx.input) {
                if item["state"] == "not-admitted"
                    || super::has_prior_executor_retirement(tx, item).map_err(sql_failed)?
                {
                    continue;
                }
                for row in std::iter::once(item)
                    .chain(ctx.claims.iter().filter(|claim| same_process(item, claim)))
                {
                    insert
                        .execute(params![id, string(&row["scopeKey"]), generation(item)])
                        .map_err(sql_failed)?;
                }
            }
        }
        Ok(json!({"contradiction":self.reasons[0]}))
    }
}

fn related_launch(item: &Value, claim: &Value, launch: &Value) -> bool {
    generation(item) == generation(claim)
        || item["operationId"] == launch["operationId"]
        || item["operationSeq"] == launch["operationSeq"]
        || item["leaseId"] == claim["leaseId"]
}
struct Index<'a> {
    pairs: Vec<(&'a Value, &'a Value)>,
    by_seq: HashMap<i64, &'a Value>,
    by_generation: HashMap<&'a str, &'a Value>,
}

fn check_identities<'a>(ctx: &Context<'a>, index: &mut Index<'a>, errors: &mut Conflicts) {
    let root = string(&ctx.input["rootId"]);
    let mut operations = HashMap::new();
    let mut leases = HashMap::new();
    let mut jobs = HashMap::new();
    for item in items(ctx.input) {
        if item["state"] == "not-admitted"
            && (!item["pid"].is_null()
                || !item["creationTicks"].is_null()
                || !item["proof"].is_null()
                || item["operationId"] != item["executionGenerationId"]
                || !job_matches(root, generation(item), &item["jobName"], &item["pid"]))
        {
            errors.conflict(
                "Executor inventory contradicts non-admission identity",
                &[item],
                index,
            )
        }
        let duplicates = [
            index.by_seq.insert(seq(item), item),
            index.by_generation.insert(generation(item), item),
            operations.insert(string(&item["operationId"]), item),
            leases.insert(string(&item["leaseId"]), item),
            item["jobName"]
                .as_str()
                .and_then(|job| jobs.insert(job, item)),
        ];
        if duplicates.iter().any(Option::is_some) {
            let related: Vec<_> = std::iter::once(item)
                .chain(duplicates.into_iter().flatten())
                .collect();
            errors.conflict(
                "Executor inventory contains duplicate identities",
                &related,
                index,
            );
        }
    }
    // Rejected evidence can constrain future identities, never prove retirement.
    for old in ctx.previous {
        let matched = index.by_seq.get(&seq(old)).copied();
        if matched.is_none_or(|item| {
            !lease_advanced(
                ctx,
                &old["executionGenerationId"],
                &old["leaseId"],
                &item["leaseId"],
            ) || super::inventory_identity_changed(old, item)
        }) {
            let mut related = vec![old];
            related.extend(
                [
                    matched,
                    index.by_generation.get(generation(old)).copied(),
                    operations.get(string(&old["operationId"])).copied(),
                    leases.get(string(&old["leaseId"])).copied(),
                ]
                .into_iter()
                .flatten(),
            );
            errors.conflict(
                "Executor inventory contradicts previously witnessed rows",
                &related,
                index,
            );
        }
    }
}
fn refused(launch: &Value) -> bool {
    matches!(
        string(&launch["outcome"]),
        NOT_ADMITTED_OUTCOME | INVENTORY_NOT_ADMITTED_OUTCOME
    )
}
fn check_launches(ctx: &Context<'_>, index: &Index<'_>, errors: &mut Conflicts) {
    let highest = ctx.input["highestAcceptedEpoch"]
        .as_i64()
        .unwrap_or_default();
    for item in items(ctx.input) {
        for &(claim, launch) in &index.pairs {
            if !related_launch(item, claim, launch) {
                continue;
            }
            let reason = if claim["state"] == "retired" && launch["state"] == "rejected" {
                if refused(launch) && no_admission(item, claim, launch, highest) {
                    continue;
                }
                if claim["executorInstanceId"].is_null() {
                    "Executor inventory contradicts a non-executor launch"
                } else {
                    "Executor inventory contradicts a rejected launch"
                }
            } else if item["state"] == "not-admitted" && !no_admission(item, claim, launch, highest)
            {
                "Executor inventory contradicts non-admission identity"
            } else if generation(item) != generation(claim)
                || item["operationId"] != launch["operationId"]
                || (!launch["operationSeq"].is_null() && seq(item) != seq(launch))
                || item["scopeKey"] != claim["scopeKey"]
                || (!claim["leaseId"].is_null()
                    && !lease_advanced(
                        ctx,
                        &claim["executionGenerationId"],
                        &claim["leaseId"],
                        &item["leaseId"],
                    ))
                || ["pid", "creationTicks", "jobName"]
                    .iter()
                    .any(|k| !claim[k].is_null() && !item[k].is_null() && claim[k] != item[k])
                || (!claim["executorInstanceId"].is_null()
                    && !item["jobName"].is_null()
                    && !job_matches(
                        string(&ctx.input["rootId"]),
                        generation(claim),
                        &item["jobName"],
                        &item["pid"],
                    ))
            {
                "Executor inventory contradicts immutable launch identity"
            } else if claim["state"] == "retired"
                && (item["state"] != "retired" || !proof(&item["proof"]))
            {
                "Executor inventory contradicts a retired launch"
            } else {
                continue;
            };
            errors.conflict(reason, &[item], index);
        }
    }
}

fn check_coverage(
    ctx: &mut Context<'_>,
    index: &Index<'_>,
    snapshots: &[Value],
    readoptions: &[Value],
    errors: &mut Conflicts,
) {
    let witness = ctx.input["highestAdmittedOperationSeq"]
        .as_i64()
        .unwrap_or_default();
    let highest = ctx.input["highestAcceptedEpoch"]
        .as_i64()
        .unwrap_or_default();
    let mut covered: Vec<_> = index.by_seq.keys().copied().collect();
    for &(claim, launch) in &index.pairs {
        let sequence = seq(launch);
        if sequence == 0 || sequence > witness {
            continue;
        }
        let item = index.by_seq.get(&sequence).copied();
        if claim["executorInstanceId"].is_null() {
            if let Some(row) = item {
                errors.conflict(
                    "Executor inventory contradicts a non-executor launch",
                    &[row],
                    index,
                );
            }
            covered.push(sequence);
        } else if launch["state"] == "rejected" {
            if let Some(row) = item {
                if !refused(launch) || !no_admission(row, claim, launch, highest) {
                    errors.conflict(
                        "Executor inventory contradicts a rejected launch",
                        &[row],
                        index,
                    )
                }
            } else if launch["outcome"] == NOT_ATTEMPTED_OUTCOME
                && snapshots.iter().all(|s| {
                    s["highestAdmittedOperationSeq"]
                        .as_i64()
                        .is_some_and(|w| w < sequence)
                        || s["provenRejectedOperationSeqs"]
                            .as_array()
                            .is_some_and(|a| a.contains(&launch["operationSeq"]))
                })
            {
                ctx.proven_rejected.push(sequence);
                covered.push(sequence);
            }
        }
    }
    // A re-adoption advances the witness without creating a second launch row.
    for op in readoptions {
        if seq(op) > witness {
            continue;
        }
        let Some(&(claim, launch)) = index
            .pairs
            .iter()
            .find(|(c, _)| generation(c) == generation(op))
        else {
            continue;
        };
        if matches!(string(&op["state"]), "completed" | "failed")
            || index.by_generation.get(generation(op)).is_some_and(|item| {
                ["pid", "creationTicks", "jobName", "scopeKey"]
                    .iter()
                    .all(|k| !claim[k].is_null() && item[k] == claim[k])
                    && item["operationId"] == launch["operationId"]
                    && seq(item) == seq(launch)
                    && (item["leaseId"] == claim["leaseId"] || item["leaseId"] == op["leaseId"])
            })
        {
            covered.push(seq(op))
        }
    }
    covered.sort_unstable();
    if covered.len() as i64 != witness
        || covered.iter().enumerate().any(|(i, v)| *v != i as i64 + 1)
    {
        let covered: HashSet<_> = covered.into_iter().collect();
        let mut missing = HashSet::new();
        for launch in ctx.launches {
            if seq(launch) > 0 && seq(launch) <= witness && !covered.contains(&seq(launch)) {
                errors.scope(launch);
                missing.insert(seq(launch));
            }
        }
        errors
            .reasons
            .push("Executor inventory does not cover its admission witness");
        errors.global |= witness != (covered.len() + missing.len()) as i64;
    }
}

// Include both sides of quarantine changes. A rejected snapshot can affect a
// different thread through PID reuse even when its own scope is unchanged.
// A managed session keeps its connection, and with it the temporary objects.
fn track_changes(tx: &Transaction<'_>) -> OpResult<()> {
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS inventory_changes(scope TEXT PRIMARY KEY) WITHOUT ROWID;
         DELETE FROM inventory_changes;",
    )
    .map_err(sql_failed)?;
    for table in [
        "execution_claims",
        "execution_operations",
        "executor_quarantined_scopes",
        "executor_rejected_constraints",
        "executor_contradiction_scopes",
    ] {
        for (action, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
            tx.execute_batch(&format!(
                "CREATE TEMP TRIGGER IF NOT EXISTS track_{table}_{action} AFTER {action} ON main.{table}
 BEGIN INSERT INTO inventory_changes VALUES({row}.scope_key) ON CONFLICT DO NOTHING; END;"
            ))
            .map_err(sql_failed)?;
        }
    }
    Ok(())
}

pub(super) fn apply(tx: &Transaction<'_>, params: &Value) -> OpResult<Value> {
    let input = super::inventory_input::validate(params)?;
    let text = input["items"].to_string();
    if super::control_keys(tx)?
        .iter()
        .any(|key| text.contains(key))
    {
        return Err(failed("Invalid executor inventory evidence"));
    }
    let store = string(&input["executorStoreId"]);
    let witness = input["highestAdmittedOperationSeq"]
        .as_i64()
        .unwrap_or_default();
    let valid:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM executor_instances WHERE executor_instance_id=?1 AND executor_store_id=?2)",params![string(&input["executorInstanceId"]),store],|row|row.get(0)).map_err(sql_failed)?;
    if !valid {
        return Err(failed("Executor store witness is missing or rolled back"));
    }
    let (highest,observed_store,observed):(i64,String,i64)=tx.query_row("SELECT MAX(highest_accepted_epoch),executor_store_id,MAX(highest_admitted_operation_seq) FROM executor_instances",[],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).map_err(sql_failed)?;
    let snapshots = rows(tx, "SELECT evidence FROM executor_inventory ORDER BY id")?;
    let mut previous: Vec<_> = snapshots.iter().flat_map(items).cloned().collect();
    for rejected in rows(
        tx,
        "SELECT evidence FROM executor_contradictions ORDER BY id",
    )? {
        if rejected["rootId"] == input["rootId"]
            && rejected["executorStoreId"] == input["executorStoreId"]
        {
            previous.extend_from_slice(items(&rejected));
        }
    }
    let claims = rows(
        tx,
        "SELECT json_object('executionGenerationId',execution_generation_id,'scopeKey',scope_key,'rootId',root_id,'rootEpoch',root_epoch,'executorInstanceId',executor_instance_id,'leaseId',lease_id,'pid',os_pid,'creationTicks',os_creation_time,'jobName',job_name,'state',state,'desiredState',desired_state) FROM execution_claims",
    )?;
    let operations = rows(
        tx,
        "SELECT json_object('executionGenerationId',execution_generation_id,'operationId',operation_id,'operationSeq',operation_seq,'leaseId',lease_id,'scopeKey',scope_key,'state',state,'kind',kind,'outcome',outcome) FROM execution_operations WHERE kind IN ('launch','re-adopt') ORDER BY operation_seq",
    )?;
    let mut histories: HashMap<String, Vec<String>> = HashMap::new();
    let mut launches = Vec::new();
    let mut readoptions = Vec::new();
    let instances:HashSet<_>=tx.prepare("SELECT executor_instance_id FROM executor_instances WHERE root_id=?1 AND executor_store_id=?2").map_err(sql_failed)?.query_map(params![string(&input["rootId"]),store],|row|row.get::<_,String>(0)).map_err(sql_failed)?.collect::<rusqlite::Result<_>>().map_err(sql_failed)?;
    for op in operations {
        let launch = op["kind"] == "launch";
        if !launch && (seq(&op) == 0 || seq(&op) > witness) {
            continue;
        }
        if let Some(lease) = op["leaseId"].as_str()
            && (launch
                || matches!(
                    string(&op["state"]),
                    "dispatching" | "acknowledged" | "ambiguous" | "completed"
                ))
        {
            histories
                .entry(generation(&op).into())
                .or_default()
                .push(lease.into());
        }
        if launch {
            launches.push(op)
        } else if claims.iter().any(|c| {
            generation(c) == generation(&op) && instances.contains(string(&c["executorInstanceId"]))
        }) {
            readoptions.push(op)
        }
    }
    let mut ctx = Context {
        input: &input,
        claims: &claims,
        launches: &launches,
        previous: &previous,
        histories,
        proven_rejected: vec![],
        releasable_orphans: HashSet::new(),
        historical_orphans: HashSet::new(),
        historical_retirements: HashSet::new(),
        proven_retired_orphans: HashSet::new(),
    };
    let by_id: HashMap<_, _> = launches.iter().map(|l| (generation(l), l)).collect();
    let pairs = claims
        .iter()
        .map(|c| {
            by_id
                .get(generation(c))
                .map(|l| (c, *l))
                .ok_or_else(|| failed("Execution claim has no launch operation"))
        })
        .collect::<OpResult<Vec<_>>>()?;
    let mut index = Index {
        pairs,
        by_seq: HashMap::new(),
        by_generation: HashMap::new(),
    };
    let mut errors = Conflicts::default();
    if input["highestAcceptedEpoch"].as_i64().unwrap_or_default() < highest {
        errors.conflict("Executor high-water rolled back", &[], &index)
    }
    if store != observed_store || witness < observed {
        errors.conflict(
            "Executor store witness is missing or rolled back",
            &[],
            &index,
        )
    }
    check_identities(&ctx, &mut index, &mut errors);
    check_coverage(&mut ctx, &index, &snapshots, &readoptions, &mut errors);
    check_launches(&ctx, &index, &mut errors);
    track_changes(tx)?;
    let global = errors.global || (!errors.reasons.is_empty() && errors.scopes.is_empty());
    let mut receipt = if errors.reasons.is_empty() {
        tx.execute(
            "UPDATE execution_operations SET outcome=NULL,updated_at=?1 WHERE outcome=?2",
            params![now_ms(), super::LEGACY_UNVERIFIED_PREDISPATCH],
        )
        .map_err(sql_failed)?;
        super::inventory_history::classify(&mut ctx, &snapshots)?;
        json!({"result":super::inventory_finish::finish(tx,&ctx)?})
    } else {
        errors.persist(tx, &ctx)?
    };
    receipt["changed"] = if global {
        Value::Null
    } else {
        let scopes = tx
            .prepare("SELECT scope FROM inventory_changes ORDER BY scope")
            .map_err(sql_failed)?
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(sql_failed)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_failed)?;
        json!(scopes)
    };
    Ok(receipt)
}
