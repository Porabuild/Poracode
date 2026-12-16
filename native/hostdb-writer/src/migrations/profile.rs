//! Validate the migrated profile before arming a runtime epoch. No schema
//! repairs are allowed here, especially for custody and history evidence.
use super::{LATEST_SCHEMA_VERSION, sql};
use rusqlite::{Connection, OptionalExtension};
use std::collections::{BTreeMap, HashSet};

pub fn validate_managed_profile(conn: &Connection) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let version: String = tx
        .query_row(
            "SELECT value FROM app_state WHERE key='schema_version'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if version != LATEST_SCHEMA_VERSION.to_string() {
        return Err("Native host returned an incompatible database schema.".into());
    }
    sql::workspace_grants_preflight(&tx)?;
    sql::assert_conversation_search_ready(&tx)?;
    validate_columns(&tx)?;
    validate_definitions(&tx)?;
    tx.commit().map_err(|e| e.to_string())
}

fn validate_columns(conn: &Connection) -> Result<(), String> {
    let columns: BTreeMap<String, Vec<String>> =
        serde_json::from_str(include_str!("required_columns.json")).map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT name FROM pragma_table_info(?1)")
        .map_err(|e| e.to_string())?;
    let mut missing = Vec::new();
    for (table, required) in columns {
        let actual = stmt
            .query_map([&table], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<HashSet<_>>>()
            .map_err(|e| e.to_string())?;
        for column in required {
            if !actual.contains(&column) {
                missing.push(format!("{table}.{column}"));
            }
        }
    }
    if !missing.is_empty() {
        return Err(format!(
            "Database schema is incomplete; missing: {}.",
            missing.join(", ")
        ));
    }
    Ok(())
}

fn validate_definitions(conn: &Connection) -> Result<(), String> {
    // Reuse the migration definitions, including composite keys, reset triggers
    // and check constraints. Comparing only column names misses those guarantees.
    let reference = Connection::open_in_memory().map_err(|e| e.to_string())?;
    reference.execute_batch("CREATE TABLE thread_runtime_items(thread_id TEXT,item_id TEXT,payload TEXT,type TEXT);").map_err(|e|e.to_string())?;
    sql::create_runtime_payload_origin_schema(&reference)?;
    sql::create_runtime_inline_image_schema(&reference)?;
    let mut actual = conn
        .prepare("SELECT sql FROM sqlite_schema WHERE name=?1 AND type=?2")
        .map_err(|e| e.to_string())?;
    let mut check = |name: &str, kind: &str, definition: &str| -> Result<(), String> {
        let found = actual
            .query_row([name, kind], |row| row.get::<_, String>(0))
            .optional()
            .map_err(|e| e.to_string())?;
        if found.is_none_or(|value| {
            sql::normalize_schema_sql(&value) != sql::normalize_schema_sql(definition)
        }) {
            return Err(format!(
                "Database schema has a missing or invalid {kind}: {name}."
            ));
        }
        Ok(())
    };
    let mut objects = reference.prepare("SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name <> 'thread_runtime_items'").map_err(|e|e.to_string())?;
    let rows = objects
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (name, kind, definition) = row.map_err(|e| e.to_string())?;
        check(&name, &kind, &definition)?;
    }
    for (name, definition) in sql::history_revision_trigger_sql() {
        check(&name, "trigger", &definition)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_drift_before_runtime_admission() -> Result<(), Box<dyn std::error::Error>> {
        for change in [
            "DROP TRIGGER runtime_payload_origin_insert_reset",
            "DROP INDEX idx_runtime_item_image_refs_blob",
            "UPDATE app_state SET value='084' WHERE key='schema_version'",
            "ALTER TABLE memory_entries RENAME COLUMN confidence TO ignored_confidence",
        ] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("state.sqlite");
            super::super::migrate_database(&path)?;
            let db = Connection::open(&path)?;
            validate_managed_profile(&db)?;

            db.execute_batch(change)?;
            assert!(validate_managed_profile(&db).is_err(), "{change}");
        }
        Ok(())
    }
}
