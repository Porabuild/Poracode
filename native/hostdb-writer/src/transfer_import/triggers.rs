//! Only batch history revisions when the item and revision triggers have
//! the effects audited here. Keep this list independent of migration builders
//! so a change to a trigger body requires a fresh review of the shortcut.

use std::sync::LazyLock;

use rusqlite::Connection;

use crate::migrations::sql::normalize_schema_sql;

pub(super) fn has_standard_import_triggers(connection: &Connection) -> bool {
    check_triggers(connection).unwrap_or(false)
}

fn check_triggers(connection: &Connection) -> rusqlite::Result<bool> {
    if connection
        .prepare("SELECT 1 FROM sqlite_temp_schema WHERE type = 'trigger'")?
        .exists([])?
    {
        return Ok(false);
    }
    let mut statement = connection.prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'
         AND tbl_name COLLATE NOCASE IN ('thread_runtime_items', 'thread_history_revisions')
         ORDER BY name",
    )?;
    let mut rows = statement.query([])?;
    for (name, sql) in AUDITED_TRIGGERS.iter() {
        let Some(row) = rows.next()? else {
            return Ok(false);
        };
        if row.get_ref(0)?.as_str()? != *name
            || normalize_schema_sql(row.get_ref(1)?.as_str()?) != *sql
        {
            return Ok(false);
        }
    }
    Ok(rows.next()?.is_none())
}

// In SQLite's name order. No trigger on thread_history_revisions is allowed.
static AUDITED_TRIGGERS: LazyLock<Vec<(&str, String)>> = LazyLock::new(|| {
    let history = |event: &str, ids: &str| {
        format!(
            "{event} ON thread_runtime_items BEGIN
               INSERT INTO thread_history_revisions(thread_id)
               SELECT id FROM threads WHERE id IN ({ids})
               ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1;
             END"
        )
    };
    let search = |event: &str, row: &str| {
        format!(
            "AFTER {event} ON thread_runtime_items BEGIN
               DELETE FROM conversation_search_documents
               WHERE thread_id = {row}.thread_id AND item_id = {row}.item_id;
               INSERT INTO conversation_search_pending(thread_id, item_id)
               SELECT thread_id, item_id FROM thread_runtime_items
               WHERE thread_id = {row}.thread_id AND item_id = {row}.item_id
                 AND parent_item_id IS NULL AND type IN ('user_message', 'assistant_message')
               ON CONFLICT(thread_id, item_id) DO UPDATE SET revision = excluded.revision;
             END"
        )
    };
    let definitions = [
        (
            "history_revision_thread_runtime_items_delete",
            history("BEFORE DELETE", "SELECT OLD.thread_id"),
        ),
        (
            "history_revision_thread_runtime_items_insert",
            history("AFTER INSERT", "SELECT NEW.thread_id"),
        ),
        (
            "history_revision_thread_runtime_items_update",
            history(
                "AFTER UPDATE",
                "SELECT OLD.thread_id UNION SELECT NEW.thread_id",
            ),
        ),
        (
            "runtime_payload_origin_insert_reset",
            "AFTER INSERT ON thread_runtime_items BEGIN
            DELETE FROM thread_runtime_item_payload_origins
            WHERE thread_id = NEW.thread_id AND item_id = NEW.item_id;
          END"
            .into(),
        ),
        (
            "runtime_payload_origin_update_reset",
            "AFTER UPDATE OF payload, type, thread_id, item_id ON thread_runtime_items BEGIN
            DELETE FROM thread_runtime_item_payload_origins
            WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
            DELETE FROM thread_runtime_item_payload_origins
            WHERE thread_id = NEW.thread_id AND item_id = NEW.item_id;
          END"
            .into(),
        ),
        (
            "runtime_stream_head_seed_reset",
            "BEFORE UPDATE OF streams ON thread_runtime_items BEGIN
            DELETE FROM thread_runtime_item_stream_heads
            WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
          END"
            .into(),
        ),
        (
            "search_runtime_item_key_move",
            "BEFORE UPDATE OF thread_id, item_id ON thread_runtime_items
          WHEN OLD.thread_id != NEW.thread_id OR OLD.item_id != NEW.item_id BEGIN
            DELETE FROM conversation_search_documents
            WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
            DELETE FROM conversation_search_pending
            WHERE thread_id = OLD.thread_id AND item_id = OLD.item_id;
          END"
            .into(),
        ),
        (
            "search_thread_runtime_items_DELETE",
            search("DELETE", "OLD"),
        ),
        (
            "search_thread_runtime_items_INSERT",
            search("INSERT", "NEW"),
        ),
        (
            "search_thread_runtime_items_UPDATE",
            search("UPDATE", "NEW"),
        ),
    ];
    definitions
        .into_iter()
        .map(|(name, body)| {
            let sql = format!("CREATE TRIGGER {name} {body}");
            (name, normalize_schema_sql(&sql))
        })
        .collect()
});
