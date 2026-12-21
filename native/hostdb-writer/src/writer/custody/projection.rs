//! Secret-free point-in-time projection of execution custody state.

use rusqlite::Transaction;
use serde_json::{Value, json};

use super::{
    OpResult, RETIREMENT_MARKERS, UNPROVEN_RETIREMENT, failed, normalized_uuid, sql_failed,
};

pub(super) fn read(tx: &Transaction<'_>) -> OpResult<Value> {
    let global: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM executor_contradictions WHERE global=1)",
            [],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;

    // Match the scope-local portion of `is_scope_quarantined` in one indexed
    // union, including unproven retirement markers, without a query per row.
    let quarantined_sql = format!(
        "SELECT scope_key FROM executor_quarantined_scopes
         UNION SELECT scope_key FROM inventory_v6_quarantine
         UNION SELECT scope_key FROM executor_rejected_constraints
         UNION SELECT scope_key FROM executor_contradiction_scopes
         UNION SELECT c.scope_key FROM execution_claims c JOIN execution_operations o
           ON o.execution_generation_id=c.execution_generation_id AND o.kind='launch'
           WHERE {UNPROVEN_RETIREMENT} ORDER BY 1"
    );
    let quarantined = tx
        .prepare(&quarantined_sql)
        .map_err(sql_failed)?
        .query_map(rusqlite::params_from_iter(RETIREMENT_MARKERS), |row| {
            row.get::<_, String>(0)
        })
        .map_err(sql_failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_failed)?;
    if quarantined.iter().any(|scope| scope.trim().is_empty()) {
        return Err(failed("Malformed execution custody scope evidence"));
    }

    let missing_claim: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM execution_operations o
             LEFT JOIN execution_claims c ON c.execution_generation_id=o.execution_generation_id
             WHERE o.kind='launch' AND c.execution_generation_id IS NULL)",
            [],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    if missing_claim {
        return Err(failed("Launch operation is missing its execution claim"));
    }

    let mut statement = tx
        .prepare(
            "SELECT o.operation_id,o.execution_generation_id,o.scope_key,o.state,
                    c.scope_key,c.state
             FROM execution_claims c
             JOIN execution_operations o ON o.execution_generation_id=c.execution_generation_id
             WHERE c.state<>'retired' AND o.kind='launch'
             ORDER BY c.scope_key,o.operation_id",
        )
        .map_err(sql_failed)?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut active = Vec::new();
    for row in rows {
        let (operation, generation, operation_scope, _operation_state, claim_scope, claim_state) =
            row.map_err(sql_failed)?;
        let operation = normalized_uuid(&operation)
            .map_err(|_| failed("Malformed execution custody operation evidence"))?;
        let generation = normalized_uuid(&generation)
            .map_err(|_| failed("Malformed execution custody generation evidence"))?;
        let claim_scope =
            claim_scope.ok_or_else(|| failed("Launch operation is missing its execution claim"))?;
        let claim_state = claim_state
            .ok_or_else(|| failed("Launch operation is missing its execution claim state"))?;
        if operation_scope.trim().is_empty()
            || claim_scope.trim().is_empty()
            || operation_scope != claim_scope
        {
            return Err(failed("Malformed execution custody launch scope evidence"));
        }
        if !matches!(
            claim_state.as_str(),
            "prepared"
                | "dispatching"
                | "running"
                | "exit_observed"
                | "retiring"
                | "retired"
                | "reconciling"
                | "unresolved"
        ) {
            return Err(failed("Malformed execution custody claim state"));
        }
        active.push(json!({
            "scopeKey": claim_scope,
            "operationId": operation,
            "executionGenerationId": generation,
            "state": claim_state,
        }));
    }

    Ok(json!({"global":global,"quarantined":quarantined,"active":active}))
}

#[cfg(test)]
mod tests {
    use rusqlite::{Connection, params};
    use serde_json::{Value, json};
    use uuid::Uuid;

    fn fixture()
    -> Result<(tempfile::TempDir, Connection, Value, String), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("execution-custody.sqlite");
        let owner = Connection::open(dir.path().join("state.sqlite"))?;
        let authority = super::super::open(
            &owner,
            &json!({
                "path": path,
                "ownerGeneration": Uuid::new_v4().to_string(),
                "writerGeneration": Uuid::new_v4().to_string(),
            }),
        )
        .map_err(|error| error.message)?;
        Ok((dir, owner, authority, path.to_string_lossy().into_owned()))
    }

    fn insert_active_launch(
        path: &str,
        authority: &Value,
        operation: &str,
        generation: &str,
        scope: &str,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let db = Connection::open(path)?;
        db.execute(
            "INSERT INTO execution_claims
             (execution_generation_id,root_id,scope_kind,scope_key,launch_digest,
              launch_schema_version,root_epoch,state,desired_state,created_at,updated_at)
             VALUES(?1,?2,'controlled-windows-terminal',?3,?4,1,?5,'prepared','run',1,1)",
            params![
                generation,
                authority["rootId"].as_str(),
                scope,
                "a".repeat(64),
                authority["rootEpoch"].as_i64()
            ],
        )?;
        db.execute(
            "INSERT INTO execution_operations
             (operation_id,execution_generation_id,scope_kind,scope_key,kind,request_digest,
              root_epoch,state,created_at,updated_at)
             VALUES(?1,?2,'controlled-windows-terminal',?3,'launch',?4,?5,'prepared',1,1)",
            params![
                operation,
                generation,
                scope,
                "b".repeat(64),
                authority["rootEpoch"].as_i64()
            ],
        )?;
        Ok(())
    }

    #[test]
    fn projection_tracks_active_quarantined_and_global_state()
    -> Result<(), Box<dyn std::error::Error>> {
        let (_dir, owner, authority, path) = fixture()?;
        let operation = Uuid::new_v4().to_string();
        let generation = Uuid::new_v4().to_string();
        insert_active_launch(&path, &authority, &operation, &generation, "scope-active")?;
        let db = Connection::open(&path)?;
        let instance = Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO executor_instances
             (executor_instance_id,root_id,authority_instance_id,root_epoch,highest_accepted_epoch,
              executor_store_id,highest_admitted_operation_seq,pid,boot_id,created_at,updated_at)
             VALUES(?1,?2,?3,?4,1,'test-store',0,1,'test-boot',1,1)",
            params![
                instance,
                authority["rootId"].as_str(),
                authority["authorityInstanceId"].as_str(),
                authority["rootEpoch"].as_i64()
            ],
        )?;
        db.execute(
            "INSERT INTO executor_contradictions(id,executor_instance_id,root_epoch,global,reason,evidence,created_at)
             VALUES(1,?1,?2,1,'test','{}',1),
                   (2,?1,?2,0,'test','{}',1)",
            params![instance, authority["rootEpoch"].as_i64()],
        )?;
        db.execute(
            "INSERT INTO executor_contradiction_scopes(contradiction_id,scope_key,execution_generation_id)
             VALUES(2,'scope-quarantined','test-generation')",
            [],
        )?;

        let session = super::super::ManagedCustodySession::new(&owner, path.as_ref())
            .map_err(|e| e.message)?;
        let blocked = session
            .read(&json!({"path":path,"authority":authority,"query":"startupBlockedScopes"}))
            .map_err(|e| e.message)?;
        assert_eq!(blocked, json!(["scope-active", "scope-quarantined"]));
        for (query, key, expected) in [
            ("executionScopesClear", "unrelated", false),
            ("recoveryScopesClear", "unrelated", true),
            ("recoveryScopesClear", "scope-quarantined", false),
            ("recoveryScopesClear", "scope-active", false),
        ] {
            let clear = session
                .read(&json!({"path":path,"authority":authority,"query":query,"scopeKeys":[key]}))
                .map_err(|e| e.message)?;
            assert_eq!(clear, expected);
        }

        let projection = super::super::read(
            &owner,
            &json!({"path":path,"authority":authority,"query":"projection"}),
        )
        .map_err(|error| error.message)?;
        assert_eq!(projection["global"], true);
        assert_eq!(projection["quarantined"], json!(["scope-quarantined"]));
        assert_eq!(
            projection["active"],
            json!([{
                "scopeKey":"scope-active",
                "operationId":operation,
                "executionGenerationId":generation,
                "state":"prepared"
            }])
        );
        Ok(())
    }

    #[test]
    fn commit_returns_receipt_and_projection_from_the_same_mutation()
    -> Result<(), Box<dyn std::error::Error>> {
        let (_dir, owner, authority, path) = fixture()?;
        let operation = Uuid::new_v4().to_string();
        let generation = Uuid::new_v4().to_string();
        insert_active_launch(&path, &authority, &operation, &generation, "scope-active")?;
        let result = super::super::commit(
            &owner,
            &json!({
                "path":path,
                "authority":authority,
                "action":"classifyWsl",
                "executionGenerationId":generation,
                "distro":"Debian",
            }),
        )
        .map_err(|error| error.message)?;
        assert_eq!(result["receipt"], json!(["scope-active"]));
        assert_eq!(result["projection"]["active"][0]["state"], "prepared");
        assert_eq!(
            result["projection"]["active"][0]["scopeKey"],
            "scope-active"
        );
        Ok(())
    }
}
