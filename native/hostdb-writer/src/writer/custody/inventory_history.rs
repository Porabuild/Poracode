//! Classifies inventory rows that carry sufficient historical retirement proof.

use std::collections::HashSet;

use serde_json::Value;

use super::inventory::{Context, job_matches, proof, same_process};
use super::{OpResult, failed};

pub(super) fn classify(ctx: &mut Context<'_>, snapshots: &[Value]) -> OpResult<()> {
    let root_id = ctx
        .input
        .get("rootId")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Inventory does not match the current closed-barrier authority"))?;
    let store_id = ctx
        .input
        .get("executorStoreId")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Inventory does not match the current closed-barrier authority"))?;
    let items = ctx
        .input
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| failed("Invalid executor inventory size"))?;

    let proven_retired_orphans: HashSet<String> = items
        .iter()
        .filter(|item| {
            let generation = text(item, "executionGenerationId");
            let operation_id = text(item, "operationId");
            let Some(generation) = generation else {
                return false;
            };
            if ctx
                .claims
                .iter()
                .any(|claim| text(claim, "executionGenerationId") == Some(generation))
                || operation_id != Some(generation)
                || !job_matches(root_id, generation, &item["jobName"], &item["pid"])
                || is_null(item, "pid") != is_null(item, "creationTicks")
                || text(item, "state") != Some("retired")
                || !proof(get(item, "proof").unwrap_or(&Value::Null))
            {
                return false;
            }
            let lease = get(item, "leaseId");
            let job = get(item, "jobName");
            let has_claim_identity = ctx.claims.iter().any(|claim| {
                (text(claim, "state") != Some("retired")
                    && (get(claim, "scopeKey") == get(item, "scopeKey")
                        || same_process(item, claim)))
                    || get(claim, "leaseId") == lease
                    || (!is_null(claim, "jobName") && get(claim, "jobName") == job)
            });
            let has_launch_identity = ctx.launches.iter().any(|launch| {
                get(launch, "operationId") == get(item, "operationId")
                    || get(launch, "operationSeq") == get(item, "operationSeq")
            });
            let has_other_process = items
                .iter()
                .any(|other| !std::ptr::eq(other, *item) && same_process(item, other));
            !has_claim_identity && !has_launch_identity && !has_other_process
        })
        .filter_map(|item| text(item, "executionGenerationId").map(ToOwned::to_owned))
        .collect();

    let attested_orphans: Vec<&Value> = snapshots
        .iter()
        .filter(|snapshot| {
            text(snapshot, "rootId") == Some(root_id)
                && text(snapshot, "executorStoreId") == Some(store_id)
                && snapshot
                    .get("provenRetiredOrphanOperationSeqs")
                    .and_then(Value::as_array)
                    .is_some()
        })
        .flat_map(|snapshot| {
            let Some(sequences) = snapshot
                .get("provenRetiredOrphanOperationSeqs")
                .and_then(Value::as_array)
            else {
                return Vec::new();
            };
            snapshot
                .get("items")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|item| {
                    sequences
                        .iter()
                        .any(|seq| get(item, "operationSeq") == Some(seq))
                })
                .collect::<Vec<_>>()
        })
        .collect();

    let historical_orphans: HashSet<String> = items
        .iter()
        .filter(|item| {
            let Some(generation) = text(item, "executionGenerationId") else {
                return false;
            };
            if ctx
                .claims
                .iter()
                .any(|claim| text(claim, "executionGenerationId") == Some(generation))
                || text(item, "state") != Some("retired")
                || !proof(get(item, "proof").unwrap_or(&Value::Null))
            {
                return false;
            }
            let attested = attested_orphans.iter().any(|old| {
                [
                    "executionGenerationId",
                    "operationId",
                    "operationSeq",
                    "scopeKey",
                    "leaseId",
                    "pid",
                    "creationTicks",
                    "jobName",
                    "state",
                ]
                .iter()
                .all(|key| get(old, key) == get(item, key))
                    && proof(get(old, "proof").unwrap_or(&Value::Null))
            });
            if !attested
                || ctx.launches.iter().any(|launch| {
                    get(launch, "operationId") == get(item, "operationId")
                        || get(launch, "operationSeq") == get(item, "operationSeq")
                })
            {
                return false;
            }
            let has_claim_identity = ctx.claims.iter().any(|claim| {
                if get(claim, "leaseId") == get(item, "leaseId")
                    || (!is_null(claim, "jobName") && get(claim, "jobName") == get(item, "jobName"))
                {
                    return true;
                }
                if text(claim, "state") == Some("retired") {
                    return false;
                }
                if same_process(item, claim) {
                    return true;
                }
                let Some(claim_generation) = text(claim, "executionGenerationId") else {
                    return false;
                };
                let launch = ctx
                    .launches
                    .iter()
                    .find(|launch| text(launch, "executionGenerationId") == Some(claim_generation));
                get(claim, "scopeKey") == get(item, "scopeKey")
                    && launch
                        .and_then(|launch| get(launch, "operationSeq"))
                        .and_then(Value::as_i64)
                        .is_some_and(|sequence| {
                            get(item, "operationSeq")
                                .and_then(Value::as_i64)
                                .is_some_and(|item_sequence| sequence <= item_sequence)
                        })
            });
            let has_other_process = items
                .iter()
                .any(|other| !std::ptr::eq(other, *item) && same_process(item, other));
            !has_claim_identity && !has_other_process
        })
        .filter_map(|item| text(item, "executionGenerationId").map(ToOwned::to_owned))
        .collect();

    let historical_retirements: HashSet<String> = items
        .iter()
        .filter(|item| {
            let Some(generation) = text(item, "executionGenerationId") else {
                return false;
            };
            if text(item, "state") == Some("not-admitted")
                || proven_retired_orphans.contains(generation)
                || historical_orphans.contains(generation)
            {
                return true;
            }
            let Some(claim) = ctx
                .claims
                .iter()
                .find(|claim| text(claim, "executionGenerationId") == Some(generation))
            else {
                return false;
            };
            if text(claim, "state") != Some("retired") || is_null(claim, "executorInstanceId") {
                return false;
            }
            let launch = ctx
                .launches
                .iter()
                .find(|launch| text(launch, "executionGenerationId") == Some(generation));
            let Some(launch) = launch else {
                return false;
            };
            let launch_state_not_rejected = text(launch, "state") != Some("rejected");
            launch_state_not_rejected
                && get(launch, "operationId") == get(item, "operationId")
                && get(launch, "operationSeq") == get(item, "operationSeq")
                && get(claim, "leaseId") == get(item, "leaseId")
                && get(claim, "scopeKey") == get(item, "scopeKey")
                && (is_null(claim, "pid") || get(claim, "pid") == get(item, "pid"))
                && (is_null(claim, "creationTicks")
                    || get(claim, "creationTicks") == get(item, "creationTicks"))
                && (is_null(claim, "jobName") || get(claim, "jobName") == get(item, "jobName"))
                && (is_null(item, "pid") == is_null(item, "creationTicks"))
                && !is_null(item, "jobName")
                && job_matches(
                    text(claim, "rootId").unwrap_or(root_id),
                    generation,
                    &item["jobName"],
                    &item["pid"],
                )
                && text(item, "state") == Some("retired")
                && proof(get(item, "proof").unwrap_or(&Value::Null))
        })
        .filter_map(|item| text(item, "executionGenerationId").map(ToOwned::to_owned))
        .collect();

    let releasable_orphans: HashSet<String> = proven_retired_orphans
        .iter()
        .filter(|generation| {
            let item = items
                .iter()
                .find(|item| text(item, "executionGenerationId") == Some(generation.as_str()));
            item.is_some_and(|item| {
                !items.iter().any(|other| {
                    !std::ptr::eq(other, item)
                        && get(other, "scopeKey") == get(item, "scopeKey")
                        && !["retired", "not-admitted"]
                            .contains(&text(other, "state").unwrap_or(""))
                })
            })
        })
        .cloned()
        .collect();

    ctx.releasable_orphans = releasable_orphans;
    ctx.historical_orphans = historical_orphans;
    ctx.historical_retirements = historical_retirements;
    ctx.proven_retired_orphans = proven_retired_orphans;
    Ok(())
}

fn get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key)
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn is_null(value: &Value, key: &str) -> bool {
    get(value, key).is_none_or(Value::is_null)
}
