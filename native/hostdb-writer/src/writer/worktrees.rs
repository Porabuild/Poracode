//! Repair only links confirmed by a Git worktree listing. A path match
//! takes precedence. Branch-only moves must identify a unique linked tree.
use super::{OpResult, failed, project_mutable, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tree {
    path: String,
    branch: String,
    is_main: bool,
}

fn key(path: &str, windows: bool) -> String {
    let path = path.trim_end_matches(['/', '\\']).replace('\\', "/");
    if windows { path.to_lowercase() } else { path }
}

pub(super) fn reconcile(db: &Connection, input: &Value) -> OpResult<Value> {
    let project = req_str(input, "projectId")?;
    let listing = Vec::<Tree>::deserialize(&input["worktrees"])
        .map_err(|_| failed("Invalid worktree listing"))?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate).map_err(sql_failed)?;
    let Some(kind) = tx
        .query_row(
            "SELECT location_kind FROM projects WHERE id=?",
            [&project],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(sql_failed)?
    else {
        return Ok(Value::Null);
    };
    if input.get("location").is_some() {
        let expected = project_mutable(input)?;
        let current = tx
            .query_row(
                "SELECT location_kind=? AND location_path IS ? AND location_distro IS ?
               AND location_linux_path IS ? AND location_unc_path IS ? FROM projects WHERE id=?",
                params![
                    expected.location_kind,
                    expected.location_path,
                    expected.location_distro,
                    expected.location_linux_path,
                    expected.location_unc_path,
                    project
                ],
                |row| row.get::<_, bool>(0),
            )
            .map_err(sql_failed)?;
        if !current {
            return Ok(Value::Null);
        }
    }
    let windows = kind == "windows";
    let mut paths = HashMap::new();
    let mut branches = HashMap::new();
    for tree in &listing {
        paths.entry(key(&tree.path, windows)).or_insert(tree);
        if !tree.is_main && !tree.branch.is_empty() && tree.branch != "detached" {
            branches
                .entry(tree.branch.as_str())
                .and_modify(|candidate| *candidate = None)
                .or_insert(Some(tree));
        }
    }
    let mut changed = Vec::new();
    {
        let mut query = tx
            .prepare(
                "SELECT id,worktree_path,worktree_branch FROM threads
          WHERE project_id=? AND worktree_path IS NOT NULL ORDER BY rowid",
            )
            .map_err(sql_failed)?;
        let mut rows = query.query([&project]).map_err(sql_failed)?;
        while let Some(row) = rows.next().map_err(sql_failed)? {
            let path: String = row.get(1).map_err(sql_failed)?;
            let branch: Option<String> = row.get(2).map_err(sql_failed)?;
            let registration = paths
                .get(&key(&path, windows))
                .copied()
                .or_else(|| *branches.get(branch.as_deref()?)?);
            if let Some(tree) = registration
                && !tree.is_main
                && (path != tree.path || branch.as_deref() != Some(&tree.branch))
            {
                changed.push((row.get::<_, String>(0).map_err(sql_failed)?, tree));
            }
        }
    }
    if !changed.is_empty() {
        let mut update = tx
            .prepare(
                "UPDATE threads SET worktree_path=?,worktree_branch=? WHERE id=? AND project_id=?",
            )
            .map_err(sql_failed)?;
        for (id, tree) in &changed {
            if update
                .execute(params![tree.path, tree.branch, id, project])
                .map_err(sql_failed)?
                != 1
            {
                return Err(failed("Worktree link update failed"));
            }
        }
    }
    tx.commit().map_err(sql_failed)?;
    Ok(json!(
        changed.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::writer::tests::thread_fixture;
    #[test]
    fn worktree_windows_path_precedes_branch_and_relocation_refuses() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute_batch(r"UPDATE projects SET location_kind='windows',location_path='C:\repo';
            UPDATE threads SET worktree_path='C:\Repo\WT\',worktree_branch='topic',updated_at='original';").map_err(|e|e.to_string())?;
        let mut input = json!({"projectId":"p1","location":{"kind":"windows","path":"C:\\moved"},"worktrees":[
            {"path":"c:/other","branch":"topic","isMain":false},{"path":"c:/repo/wt","branch":"renamed","isMain":false}]});
        assert_eq!(reconcile(&db, &input).map_err(|e| e.message)?, Value::Null);
        input["location"]["path"] = json!("C:\\repo");
        assert_eq!(
            reconcile(&db, &input).map_err(|e| e.message)?,
            json!(["t1"])
        );
        db.query_row("SELECT 1 FROM threads WHERE id='t1' AND worktree_branch='renamed' AND updated_at='original'",[],|_|Ok(())).map_err(|e|e.to_string())
    }

    #[test]
    fn worktree_ambiguous_branch_is_not_a_move() -> Result<(), String> {
        let db = thread_fixture()?;
        db.execute(
            "UPDATE threads SET worktree_path='/prior',worktree_branch='topic'",
            [],
        )
        .map_err(|e| e.to_string())?;
        let input = json!({"projectId":"p1","worktrees":[
            {"path":"/a","branch":"topic","isMain":false},{"path":"/b","branch":"topic","isMain":false}]});
        assert_eq!(reconcile(&db, &input).map_err(|e| e.message)?, json!([]));
        Ok(())
    }
}
