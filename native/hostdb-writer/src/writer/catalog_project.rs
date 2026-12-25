//! Registration and project settings. Keep comparison, path ownership and
//! mutation under one writer lock. Never round-trip unrelated settings.
use super::{OpResult, failed, project_mutable, run_project_upsert, sql_failed};
use crate::migrations::transforms::project_identity_key;
use crate::reader::catalog_projects_by_ids;
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn read(tx: &Transaction<'_>, id: &str) -> OpResult<Value> {
    catalog_projects_by_ids(tx, &[id.to_owned()])?
        .pop()
        .ok_or_else(|| failed("Project no longer exists."))
}

/// The catalog read leaves MCP definitions out, so an edit compares and
/// returns the complete row instead.
fn read_complete(tx: &Transaction<'_>, id: &str) -> OpResult<Value> {
    let project = crate::reader::lookup::project(tx, &json!({ "id": id }))?;
    if project.is_null() {
        return Err(failed("Project no longer exists."));
    }
    Ok(project)
}

/// Scan only location columns. Home has a distinct identity even if its
/// backing directory is also registered as a user project.
fn find_location(
    tx: &Connection,
    location: &Value,
    exclude: Option<&str>,
) -> OpResult<Option<String>> {
    let kind = location["kind"]
        .as_str()
        .ok_or_else(|| failed("Invalid project location."))?;
    let valid = match kind {
        "posix" | "windows" => location["path"].as_str().is_some_and(|s| !s.is_empty()),
        "wsl" => ["linuxPath", "distro", "uncPath"]
            .iter()
            .all(|k| location[k].as_str().is_some_and(|s| !s.is_empty())),
        _ => false,
    };
    if !valid {
        return Err(failed("Invalid project location."));
    }
    let key = |id: &str, loc: &Value| {
        project_identity_key(
            &serde_json::Map::from_iter([
                ("id".into(), Value::from(id)),
                ("location".into(), loc.clone()),
            ]),
            cfg!(target_os = "macos"),
        )
    };
    let wanted = key("", location);
    let mut stmt = tx
        .prepare(
            "SELECT id, location_path, location_distro, location_linux_path
         FROM projects WHERE location_kind=?",
        )
        .map_err(sql_failed)?;
    let mut rows = stmt.query([kind]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let id: String = row.get(0).map_err(sql_failed)?;
        if Some(id.as_str()) == exclude {
            continue;
        }
        let loc = if kind == "wsl" {
            json!({"kind":kind,"distro":row.get::<_,Option<String>>(2).map_err(sql_failed)?,
                "linuxPath":row.get::<_,Option<String>>(3).map_err(sql_failed)?})
        } else {
            json!({"kind":kind,"path":row.get::<_,Option<String>>(1).map_err(sql_failed)?})
        };
        if key(&id, &loc) == wanted {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

pub(super) fn by_location(conn: &Connection, input: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let value = match find_location(&tx, &input["location"], None)? {
        Some(id) => read(&tx, &id)?,
        None => Value::Null,
    };
    tx.commit().map_err(sql_failed)?;
    Ok(value)
}

/// A collision returns the winner to the caller, which can apply any
/// explicit label or workspace override using the ordinary guarded patch.
pub(super) fn register(conn: &Connection, input: &Value) -> OpResult<Value> {
    let project = &input["project"];
    let id = super::req_str(project, "id")?;
    let order = input["sortOrder"]
        .as_i64()
        .ok_or_else(|| failed("Invalid project sort order."))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    if let Some(existing) = find_location(&tx, &project["location"], None)? {
        return read(&tx, &existing);
    }
    if tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
            [&id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(sql_failed)?
    {
        return Err(failed("Project id already exists."));
    }
    run_project_upsert(&tx, project, order)?;
    // A project made from folders is saved with them or not at all.
    let now = super::now_iso();
    for added in input["addedRepositories"].as_array().into_iter().flatten() {
        tx.execute(
            "INSERT INTO project_repositories(project_id,repository_id,source,path,created_at,updated_at)
             VALUES (?1,?2,'added',?3,?4,?4)",
            params![
                id,
                super::req_str(added, "repositoryId")?,
                super::req_str(added, "path")?,
                now
            ],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

/// The plain spelling of a `\\?\` drive or share path. Other verbatim forms
/// (volume GUIDs, devices) have none.
fn plain_windows_path(path: &str) -> Option<String> {
    if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
        return Some(format!(r"\\{share}"));
    }
    let rest = path.strip_prefix(r"\\?\")?;
    let drive = rest.as_bytes();
    (drive.len() >= 3 && drive[0].is_ascii_alphabetic() && drive[1..3] == *br":\")
        .then(|| rest.to_owned())
}

/// Earlier native hosts could save the `\\?\` path that Windows
/// `canonicalize` returns, which never matches the same folder without it.
/// Only the path text changes, so ids and threads stay. A row whose folder
/// already belongs to another project is left as it is: repairing it would
/// call for merging or deleting one of them.
pub(super) fn repair_verbatim_paths(conn: &Connection) -> OpResult<Value> {
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let rows = tx
        .prepare(
            r"SELECT id, location_path FROM projects
              WHERE location_kind='windows' AND location_path LIKE '\\?\%'
              ORDER BY sort_order, id",
        )
        .map_err(sql_failed)?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    for (id, path) in rows {
        let Some(plain) = plain_windows_path(&path) else {
            continue;
        };
        let location = json!({"kind":"windows","path":plain});
        if find_location(&tx, &location, Some(&id))?.is_some() {
            continue;
        }
        tx.execute(
            "UPDATE projects SET location_path=? WHERE id=?",
            params![plain, id],
        )
        .map_err(sql_failed)?;
    }
    tx.commit().map_err(sql_failed)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Patch {
    id: String,
    created_at: String,
    changes: BTreeMap<String, Change>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    before: Value,
    after: Value,
}

pub(super) fn patch(conn: &Connection, input: &Value) -> OpResult<Value> {
    let Patch {
        id,
        created_at,
        changes,
    } = Patch::deserialize(input).map_err(|_| failed("Invalid project edit."))?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let mut project = read_complete(&tx, &id)?;
    if project["createdAt"] != created_at {
        return Err(failed("The project was replaced. Refresh before editing."));
    }
    for (field, change) in &changes {
        if project[field] != change.before {
            return Err(failed("Project settings changed. Refresh before editing."));
        }
        project[field] = change.after.clone();
    }
    if changes.contains_key("location")
        && find_location(&tx, &project["location"], Some(&id))?.is_some()
    {
        return Err(failed("Another project already owns this location."));
    }
    let mutable = project_mutable(&project)?;
    for field in changes.keys() {
        // The column names are constants. A caller can never select arbitrary
        // SQL or touch identity, draft, ordering or creation fields here.
        let (column, value) = match field.as_str() {
            "name" if !mutable.name.is_empty() => ("name", Some(&mutable.name)),
            "icon" => ("icon", mutable.icon.as_ref()),
            "scripts" => ("scripts", mutable.scripts.as_ref()),
            "searchSettings" => ("search_settings", mutable.search_settings.as_ref()),
            "worktreeLocation" => ("worktree_location", mutable.worktree_location.as_ref()),
            "mcpServers" => ("mcp_servers", mutable.mcp_servers.as_ref()),
            "ghAccount" => ("gh_account", mutable.gh_account.as_ref()),
            "worktreeBaseBranch" => (
                "worktree_base_branch",
                mutable.worktree_base_branch.as_ref(),
            ),
            "pinnedBranches" => ("pinned_branches", mutable.pinned_branches.as_ref()),
            "pluginOverrides" => ("plugin_overrides", mutable.plugin_overrides.as_ref()),
            "workspaceId" => ("workspace_id", mutable.workspace_id.as_ref()),
            "location" => {
                tx.execute(
                    "UPDATE projects SET location_kind=?,location_path=?,location_distro=?,
                    location_linux_path=?,location_unc_path=? WHERE id=?",
                    params![
                        mutable.location_kind,
                        mutable.location_path,
                        mutable.location_distro,
                        mutable.location_linux_path,
                        mutable.location_unc_path,
                        id
                    ],
                )
                .map_err(sql_failed)?;
                continue;
            }
            "disabled" => {
                tx.execute(
                    "UPDATE projects SET disabled=? WHERE id=?",
                    params![mutable.disabled, id],
                )
                .map_err(sql_failed)?;
                continue;
            }
            _ => return Err(failed("Invalid project edit field.")),
        };
        tx.execute(
            &format!("UPDATE projects SET {column}=? WHERE id=?"),
            params![value, id],
        )
        .map_err(sql_failed)?;
    }
    let saved = read_complete(&tx, &id)?;
    tx.commit().map_err(sql_failed)?;
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::super::{execute_op, tests::thread_fixture};
    use super::*;

    #[test]
    fn edits_preserve_opaque_fields_and_guard_competing_writes() -> Result<(), String> {
        let db = thread_fixture()?;
        let created = "2026-01-01T00:00:00.000Z";
        let account = json!({"host":"example.test","login":"alice"});
        execute_op(
            &db,
            "upsert_project",
            &json!({"project":{
            "id":"p1","createdAt":created,"name":"P","location":{"kind":"posix","path":"/tmp/p1"},
            "ghAccount":account
        },"sortOrder":31}),
        )
        .map_err(|e| e.message)?;
        let future = r#"{ "selectionBinding": {"version":99}, "model":"m" }"#;
        db.execute(
            "UPDATE projects SET last_draft_config=?,sort_order=2.5",
            [future],
        )
        .map_err(|e| e.to_string())?;
        let edit =
            json!({"id":"p1","createdAt":created,"changes":{"name":{"before":"P","after":"New"}}});
        let result = patch(&db, &edit).map_err(|e| e.message)?;
        assert_eq!(result["ghAccount"], account);
        assert_eq!(result["name"], "New");
        assert!(patch(&db, &edit).is_err());
        assert!(patch(&db,&json!({"id":"p1","createdAt":created,"changes":{"name":{"before":"New","after":"Other"},"sortOrder":{"before":null,"after":1}}})).is_err());
        let raw = db
            .query_row(
                "SELECT name,last_draft_config,sort_order FROM projects WHERE id='p1'",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, f64>(2)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(raw, ("New".into(), future.into(), 2.5));
        Ok(())
    }

    #[test]
    fn mcp_edits_compare_the_stored_definitions() -> Result<(), String> {
        let db = thread_fixture()?;
        let (first, second) = (json!([{"id":"a"}]), json!([{"id":"b"}]));
        execute_op(
            &db,
            "upsert_project",
            &json!({"project":{"id":"p1","createdAt":"now","name":"P",
                "location":{"kind":"posix","path":"/tmp/p1"},"mcpServers":first},"sortOrder":0}),
        )
        .map_err(|e| e.message)?;
        let created = read_complete(
            &db.unchecked_transaction().map_err(|e| e.to_string())?,
            "p1",
        )
        .map_err(|e| e.message)?["createdAt"]
            .clone();
        let edit = json!({"id":"p1","createdAt":created,
            "changes":{"mcpServers":{"before":first,"after":second}}});
        assert_eq!(
            patch(&db, &edit).map_err(|e| e.message)?["mcpServers"],
            second
        );
        assert!(patch(&db, &edit).is_err());
        Ok(())
    }

    #[test]
    fn registration_checks_normalized_paths_and_relocation_under_lock() -> Result<(), String> {
        let db = thread_fixture()?;
        let input = |id: &str, path: &str| json!({"project":{"id":id,"createdAt":"now","name":"Test","location":{"kind":"windows","path":path}},"sortOrder":-2});
        assert_eq!(
            register(&db, &input("p2", r"C:\Repo")).map_err(|e| e.message)?,
            Value::Null
        );
        assert_eq!(
            register(&db, &input("p3", "c:/repo/")).map_err(|e| e.message)?["id"],
            "p2"
        );
        assert!(register(&db, &input("p2", "D:/other")).is_err());
        let request = json!({"id":"p2","createdAt":"now","changes":{"location":{"before":{"kind":"windows","path":r"C:\Repo"},"after":{"kind":"posix","path":"/tmp/p1"}}}});
        assert!(patch(&db, &request).is_err_and(|e| e.message.contains("location")));
        assert_eq!(
            db.query_row("SELECT count(*) FROM projects", [], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())?,
            2
        );
        Ok(())
    }

    #[test]
    fn verbatim_windows_prefixes_are_removed_without_merging_rows() -> Result<(), String> {
        let db = thread_fixture()?;
        // The shape earlier native hosts wrote from `canonicalize`.
        let rows = [
            ("plain-later", r"\\?\C:\Work\App"),
            ("share", r"\\?\UNC\server\share\repo"),
            ("shadowed", r"\\?\D:\Dup"),
            ("shadowing", r"d:\dup"),
            ("first", r"\\?\E:\Twice"),
            ("second", r"\\?\e:\twice"),
            ("volume", r"\\?\Volume{0000}\repo"),
        ];
        for (order, (id, path)) in rows.iter().enumerate() {
            execute_op(
                &db,
                "upsert_project",
                &json!({"project":{"id":id,"createdAt":"now","name":id,
                    "location":{"kind":"windows","path":path}},"sortOrder":order}),
            )
            .map_err(|e| e.message)?;
        }
        db.execute(
            "UPDATE threads SET project_id='plain-later' WHERE id='t1'",
            [],
        )
        .map_err(|e| e.to_string())?;
        let paths = || -> Result<Vec<String>, String> {
            rows.iter()
                .map(|(id, _)| {
                    db.query_row("SELECT location_path FROM projects WHERE id=?", [id], |r| {
                        r.get(0)
                    })
                    .map_err(|e| e.to_string())
                })
                .collect()
        };
        let repaired = [
            r"C:\Work\App",
            r"\\server\share\repo",
            r"\\?\D:\Dup",
            r"d:\dup",
            r"E:\Twice",
            r"\\?\e:\twice",
            r"\\?\Volume{0000}\repo",
        ];
        for _ in 0..2 {
            execute_op(&db, "repair_project_paths", &json!({})).map_err(|e| e.message)?;
            assert_eq!(paths()?, repaired);
        }
        assert_eq!(
            db.query_row("SELECT project_id FROM threads WHERE id='t1'", [], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())?,
            "plain-later"
        );
        let location = json!({"kind":"windows","path":r"C:\Work\App"});
        assert_eq!(
            by_location(&db, &json!({ "location": location })).map_err(|e| e.message)?["id"],
            "plain-later"
        );
        Ok(())
    }
}
