//! Durable finalization for an authenticated executor inventory.
use std::collections::{HashMap, HashSet};

use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Value, json};

use super::super::{OpResult, failed, sql_failed};
use super::inventory::Context;
use super::{MAX_SAFE_INTEGER, now_ms};

pub(super) fn finish(tx: &Transaction<'_>, ctx: &Context<'_>) -> OpResult<Value> {
    let input = ctx.input;
    let items = input["items"]
        .as_array()
        .ok_or_else(|| failed("Invalid executor inventory items"))?;
    let root_id = input["rootId"]
        .as_str()
        .ok_or_else(|| failed("Missing execution root"))?;
    let root_epoch = input["rootEpoch"]
        .as_i64()
        .filter(|value| (1..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Invalid execution epoch"))?;
    let authority_instance_id = input["authorityInstanceId"]
        .as_str()
        .ok_or_else(|| failed("Invalid execution authority"))?;
    let executor_id = input["executorInstanceId"]
        .as_str()
        .ok_or_else(|| failed("Invalid executor identity"))?;
    let executor_store_id = input["executorStoreId"]
        .as_str()
        .ok_or_else(|| failed("Invalid executor identity"))?;
    let highest = input["highestAcceptedEpoch"]
        .as_i64()
        .filter(|value| (0..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Invalid executor epoch"))?;
    let witness = input["highestAdmittedOperationSeq"]
        .as_i64()
        .filter(|value| (0..=MAX_SAFE_INTEGER).contains(value))
        .ok_or_else(|| failed("Invalid executor epoch"))?;

    // The evidence snapshot is the exact authenticated projection committed
    // with its derived retirement attestations.
    let releasable_sequences: Vec<i64> = items
        .iter()
        .filter(|item| {
            ctx.releasable_orphans
                .contains(item["executionGenerationId"].as_str().unwrap_or_default())
        })
        .filter_map(|item| item["operationSeq"].as_i64())
        .collect();
    let evidence = json!({
        "rootId": root_id,
        "rootEpoch": root_epoch,
        "authorityInstanceId": authority_instance_id,
        "executorInstanceId": executor_id,
        "executorStoreId": executor_store_id,
        "highestAcceptedEpoch": highest,
        "highestAdmittedOperationSeq": witness,
        "provenRejectedOperationSeqs": ctx.proven_rejected,
        "provenRetiredOrphanOperationSeqs": releasable_sequences,
        "items": items,
    });
    let evidence_text = serde_json::to_string(&evidence)
        .map_err(|_| failed("Invalid executor inventory evidence"))?;
    tx.execute(
        "INSERT INTO executor_inventory (executor_instance_id,root_id,root_epoch,authority_instance_id,
         highest_accepted_epoch,executor_store_id,highest_admitted_operation_seq,evidence,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![executor_id, root_id, root_epoch, authority_instance_id, highest, executor_store_id, witness, evidence_text, now_ms()],
    )
    .map_err(sql_failed)?;
    let inventory_id = tx.last_insert_rowid();

    let known: HashMap<&str, &Value> = ctx
        .claims
        .iter()
        .filter_map(|claim| Some((claim["executionGenerationId"].as_str()?, claim)))
        .collect();
    let launches: HashMap<&str, &Value> = ctx
        .launches
        .iter()
        .filter_map(|launch| Some((launch["executionGenerationId"].as_str()?, launch)))
        .collect();

    let mut historically_confirmed = HashSet::<String>::new();
    for item in items {
        let generation = item["executionGenerationId"].as_str().unwrap_or_default();
        if item["state"] != "retired" || !ctx.historical_retirements.contains(generation) {
            continue;
        }
        if !known.contains_key(generation) {
            continue;
        }
        let Some(launch) = launches.get(generation) else {
            continue;
        };
        if launch["state"] != "rejected" && super::inventory::exact_retirement(tx, launch)? {
            historically_confirmed.insert(generation.to_owned());
        }
    }

    for generation in ctx
        .releasable_orphans
        .iter()
        .chain(ctx.historical_orphans.iter())
        .chain(historically_confirmed.iter())
    {
        tx.execute(
            "DELETE FROM executor_rejected_constraints WHERE execution_generation_id=?1",
            [generation],
        )
        .map_err(sql_failed)?;
    }
    for item in items {
        let generation = item["executionGenerationId"]
            .as_str()
            .ok_or_else(|| failed("Invalid executor inventory item"))?;
        let is_not_admitted = item["state"] == "not-admitted";
        if is_not_admitted && !known.contains_key(generation) {
            // An unclaimed refusal neither quarantines nor releases prior evidence.
            continue;
        }
        tx.execute(
            "DELETE FROM executor_quarantined_scopes WHERE execution_generation_id=?1",
            [generation],
        )
        .map_err(sql_failed)?;
        if ctx.proven_retired_orphans.contains(generation)
            || ctx.historical_orphans.contains(generation)
        {
            continue;
        }
        let should_quarantine = match known.get(generation) {
            None => true,
            Some(claim) => {
                claim["state"] == "prepared"
                    || (claim["state"] == "retired"
                        && !ctx.historical_retirements.contains(generation))
            }
        };
        if should_quarantine {
            tx.execute(
                "INSERT OR IGNORE INTO executor_quarantined_scopes
                 (scope_key,execution_generation_id,inventory_id,created_at) VALUES (?1,?2,?3,?4)",
                params![
                    item["scopeKey"].as_str().unwrap_or_default(),
                    generation,
                    inventory_id,
                    now_ms()
                ],
            )
            .map_err(sql_failed)?;
        }
    }

    super::inventory::quarantine_conflicts(tx)?;

    let mut no_effect = Vec::<Value>::new();
    let mut retired_ids = Vec::<Value>::new();
    let mut unresolved = Vec::<Value>::new();
    let mut unclaimed = Vec::<Value>::new();
    let active_claims: Vec<&Value> = ctx
        .claims
        .iter()
        .filter(|claim| {
            !claim["executorInstanceId"].is_null()
                && claim["state"] != "retired"
                && claim["state"] != "prepared"
        })
        .collect();
    for claim in active_claims {
        let generation = claim["executionGenerationId"]
            .as_str()
            .ok_or_else(|| failed("Invalid execution claim"))?;
        let launch = launches
            .get(generation)
            .ok_or_else(|| failed("Execution claim has no launch operation"))?;
        let launch_id = launch["operationId"]
            .as_str()
            .ok_or_else(|| failed("Execution claim has no launch operation"))?;
        let launch_seq = launch["operationSeq"].as_i64();

        let candidate_indices: Vec<usize> = items
            .iter()
            .enumerate()
            .filter_map(|(index, item)| {
                let related = item["executionGenerationId"] == claim["executionGenerationId"]
                    || item["operationId"] == launch["operationId"]
                    || (launch_seq.is_some() && item["operationSeq"].as_i64() == launch_seq)
                    || (!claim["leaseId"].is_null() && item["leaseId"] == claim["leaseId"])
                    || (item["scopeKey"] == claim["scopeKey"]
                        && !ctx
                            .historical_retirements
                            .contains(item["executionGenerationId"].as_str().unwrap_or_default()))
                    || super::inventory::same_process(item, claim);
                related.then_some(index)
            })
            .collect();
        let candidate = (candidate_indices.len() == 1).then(|| &items[candidate_indices[0]]);
        let collision = candidate.is_some_and(|item| {
            items.iter().any(|other| {
                if std::ptr::eq(item, other) {
                    return false;
                }
                other["executionGenerationId"] == item["executionGenerationId"]
                    || other["operationId"] == item["operationId"]
                    || other["operationSeq"] == item["operationSeq"]
                    || other["leaseId"] == item["leaseId"]
                    || (other["scopeKey"] == item["scopeKey"]
                        && !ctx
                            .historical_retirements
                            .contains(other["executionGenerationId"].as_str().unwrap_or_default()))
                    || super::inventory::same_process(item, other)
            })
        });
        let prior_items: Vec<&Value> = ctx
            .previous
            .iter()
            .filter(|old| {
                old["executionGenerationId"] == claim["executionGenerationId"]
                    || old["operationId"] == launch["operationId"]
                    || (launch_seq.is_some() && old["operationSeq"].as_i64() == launch_seq)
                    || (!claim["leaseId"].is_null() && old["leaseId"] == claim["leaseId"])
            })
            .collect();
        let conflicting = candidate.is_some_and(|item| {
            prior_items.iter().any(|old| {
                old["executionGenerationId"] != item["executionGenerationId"]
                    || old["operationId"] != item["operationId"]
                    || old["operationSeq"] != item["operationSeq"]
                    || old["scopeKey"] != item["scopeKey"]
                    || !super::inventory::lease_advanced(
                        ctx,
                        &claim["executionGenerationId"],
                        &old["leaseId"],
                        &item["leaseId"],
                    )
                    || (!old["pid"].is_null() && old["pid"] != item["pid"])
                    || (!old["creationTicks"].is_null()
                        && old["creationTicks"] != item["creationTicks"])
                    || (!old["jobName"].is_null() && old["jobName"] != item["jobName"])
            })
        });

        let allow_rejected = candidate.is_some_and(|item| {
            item["executionGenerationId"] == claim["executionGenerationId"]
                && item["state"] == "retired"
                && super::inventory::proof(&item["proof"])
        });
        let quarantined = super::is_scope_quarantined(
            tx,
            claim["scopeKey"].as_str().unwrap_or_default(),
            allow_rejected.then_some(generation),
            true,
        )?;
        let retired = candidate.filter(|item| {
            !quarantined
                && !collision
                && !conflicting
                && claim["rootEpoch"]
                    .as_i64()
                    .is_some_and(|epoch| epoch <= highest)
                && launch_seq.is_some()
                && item["operationSeq"].as_i64() == launch_seq
                && item["executionGenerationId"] == claim["executionGenerationId"]
                && item["operationId"] == launch["operationId"]
                && item["scopeKey"] == claim["scopeKey"]
                && !claim["leaseId"].is_null()
                && item["leaseId"] == claim["leaseId"]
                && (item["pid"].is_null() == item["creationTicks"].is_null())
                && !item["jobName"].is_null()
                && super::inventory::job_matches(
                    root_id,
                    generation,
                    &item["jobName"],
                    &item["pid"],
                )
                && (claim["pid"].is_null() || item["pid"] == claim["pid"])
                && (claim["creationTicks"].is_null()
                    || item["creationTicks"] == claim["creationTicks"])
                && (claim["jobName"].is_null() || item["jobName"] == claim["jobName"])
                && item["state"] == "retired"
                && super::inventory::proof(&item["proof"])
        });
        let no_admitted = candidate.filter(|item| {
            !quarantined
                && !collision
                && !conflicting
                && super::inventory::no_admission(item, claim, launch, highest)
        });
        let retirement_id = super::retirement::retirement_id(launch_id);
        let retirement: Option<(String, String)> = tx
            .query_row(
                "SELECT operation_id,state FROM execution_operations WHERE operation_id=?1 AND kind='retire'",
                [&retirement_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(sql_failed)?;

        if no_admitted.is_some() {
            tx.execute(
                "UPDATE execution_operations SET state='rejected',updated_at=?1 WHERE operation_id=?2",
                params![now_ms(), launch_id],
            )
            .map_err(sql_failed)?;
            tx.execute(
                "UPDATE execution_operations SET outcome=?1 WHERE operation_id=?2",
                params![super::INVENTORY_NOT_ADMITTED_OUTCOME, launch_id],
            )
            .map_err(sql_failed)?;
            if let Some((retire_id, state)) = retirement {
                if state == "prepared" {
                    set_operation(tx, &retire_id, "rejected")?;
                } else if matches!(state.as_str(), "dispatching" | "acknowledged" | "ambiguous") {
                    set_operation(tx, &retire_id, "completed")?;
                }
            }
            set_claim(tx, generation, "retired", "retire")?;
            no_effect.push(json!(generation));
        } else if let Some(item) = retired {
            tx.execute(
                "UPDATE execution_claims SET os_pid=?1,os_creation_time=?2,job_name=?3,updated_at=?4
                 WHERE execution_generation_id=?5",
                params![item["pid"].as_i64(), item["creationTicks"].as_str(), item["jobName"].as_str(), now_ms(), generation],
            )
            .map_err(sql_failed)?;
            if matches!(
                launch["state"].as_str(),
                Some("dispatching" | "acknowledged" | "ambiguous")
            ) {
                set_operation(tx, launch_id, "completed")?;
            }
            tx.execute(
                "UPDATE execution_operations SET outcome=?1 WHERE operation_id=?2",
                params![super::INVENTORY_RETIREMENT_OUTCOME, launch_id],
            )
            .map_err(sql_failed)?;
            if let Some((retire_id, state)) = retirement {
                if state == "prepared" {
                    set_operation(tx, &retire_id, "rejected")?;
                } else if matches!(state.as_str(), "dispatching" | "acknowledged" | "ambiguous") {
                    set_operation(tx, &retire_id, "completed")?;
                }
            }
            set_claim(tx, generation, "retired", "retire")?;
            tx.execute(
                "DELETE FROM executor_rejected_constraints WHERE execution_generation_id=?1",
                [generation],
            )
            .map_err(sql_failed)?;
            retired_ids.push(json!(generation));
        } else {
            if matches!(
                launch["state"].as_str(),
                Some("dispatching" | "acknowledged")
            ) {
                set_operation(tx, launch_id, "ambiguous")?;
            }
            if let Some((retire_id, state)) = retirement
                && matches!(state.as_str(), "dispatching" | "acknowledged")
            {
                set_operation(tx, &retire_id, "ambiguous")?;
            }
            let claim_state = if claim["state"] == "unresolved" {
                "unresolved"
            } else {
                "reconciling"
            };
            set_claim(
                tx,
                generation,
                claim_state,
                claim["desiredState"].as_str().unwrap_or("run"),
            )?;
            unresolved.push(json!(generation));
        }
    }

    let known_ids: HashSet<&str> = known.keys().copied().collect();
    for item in items {
        let generation = item["executionGenerationId"].as_str().unwrap_or_default();
        if !known_ids.contains(generation) {
            unclaimed.push(json!(generation));
        }
    }
    tx.execute(
        "UPDATE executor_instances SET highest_accepted_epoch=?1,highest_admitted_operation_seq=?2,
         root_epoch=?3,updated_at=?4 WHERE executor_instance_id=?5",
        params![highest, witness, root_epoch, now_ms(), executor_id],
    )
    .map_err(sql_failed)?;
    tx.execute(
        "UPDATE execution_sequence SET highest_assigned=MAX(highest_assigned,?1) WHERE id=1",
        [witness],
    )
    .map_err(sql_failed)?;
    Ok(
        json!({"noEffect":no_effect,"retired":retired_ids,"unresolved":unresolved,"unclaimed":unclaimed}),
    )
}

fn set_operation(tx: &Transaction<'_>, operation_id: &str, state: &str) -> OpResult<()> {
    tx.execute(
        "UPDATE execution_operations SET state=?1,updated_at=?2 WHERE operation_id=?3",
        params![state, now_ms(), operation_id],
    )
    .map_err(sql_failed)?;
    Ok(())
}

fn set_claim(tx: &Transaction<'_>, generation: &str, state: &str, desired: &str) -> OpResult<()> {
    tx.execute(
        "UPDATE execution_claims SET state=?1,desired_state=?2,updated_at=?3 WHERE execution_generation_id=?4",
        params![state, desired, now_ms(), generation],
    )
    .map_err(sql_failed)?;
    Ok(())
}
