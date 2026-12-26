use super::super::upsert_tombstone_row;
use super::{
    Connection, Entry, OpResult, RepoKeys, Value, entries, failed, json, parse, remove, sql_failed,
    statement,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tombstone {
    id: String,
    scope: String,
    project_id: Option<String>,
    repo_key: Option<String>,
    deleted_at: String,
}

#[derive(Serialize, Deserialize)]
struct State {
    entries: Vec<Entry>,
    tombstones: Vec<Tombstone>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    project_repo_keys: RepoKeys,
    state: Option<State>,
    #[serde(default)]
    omit_snapshot: bool,
}

fn tombstones(db: &Connection) -> OpResult<Vec<Tombstone>> {
    let mut stmt = db
        .prepare_cached("SELECT id,scope,project_id,repo_key,deleted_at FROM memory_tombstones")
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Tombstone {
                id: r.get(0)?,
                scope: r.get(1)?,
                project_id: r.get(2)?,
                repo_key: r.get(3)?,
                deleted_at: r.get(4)?,
            })
        })
        .map_err(sql_failed)?;
    rows.collect::<Result<_, _>>().map_err(sql_failed)
}

fn scope_key<'a>(scope: &str, repo: Option<&'a str>) -> Option<&'a str> {
    match scope {
        "global" => Some(""),
        "project" => repo.filter(|s| !s.trim().is_empty()),
        _ => None,
    }
}

fn snapshot(db: &Connection, keys: &RepoKeys) -> OpResult<State> {
    let mut rows = entries(db, true)?;
    for row in &mut rows {
        if row.scope == "global" {
            row.project_id = None;
            row.repo_key = None;
        } else if row.repo_key.is_none()
            && let Some(key) = row.project_id.as_ref().and_then(|id| keys.get(id))
        {
            db.execute(
                "UPDATE memory_entries SET repo_key=?1 WHERE id=?2 AND repo_key IS NULL",
                (key, &row.id),
            )
            .map_err(sql_failed)?;
            row.repo_key = Some(key.clone());
        }
    }
    let mut deleted = tombstones(db)?;
    for t in &mut deleted {
        if t.scope == "global" {
            t.project_id = None;
            t.repo_key = None;
        } else if t.repo_key.is_none() {
            t.repo_key = t.project_id.as_ref().and_then(|id| keys.get(id)).cloned();
        }
    }

    Ok(State {
        entries: rows,
        tombstones: deleted,
    })
}

fn export(mut state: State) -> State {
    state
        .tombstones
        .retain(|t| scope_key(&t.scope, t.repo_key.as_deref()).is_some());
    state.entries.retain(|e| {
        scope_key(&e.scope, e.repo_key.as_deref()).is_some()
            && !(e.scope == "global" && e.category == "project")
    });
    state
}

fn wins(incoming: &Entry, current: &Entry) -> bool {
    use std::cmp::Reverse;
    (
        &incoming.updated_at,
        incoming.locked_by_user,
        Reverse(&incoming.id),
    ) > (
        &current.updated_at,
        current.locked_by_user,
        Reverse(&current.id),
    )
}

pub(in super::super) fn sync(db: &Connection, input: &Value) -> OpResult<Value> {
    let Input {
        project_repo_keys: keys,
        state,
        omit_snapshot,
    } = parse(input)?;
    let local = snapshot(db, &keys)?;
    let Some(incoming) = state else {
        return super::value(export(local));
    };
    let mut projects = HashMap::new();
    let mut stmt = db
        .prepare_cached("SELECT id FROM projects ORDER BY sort_order,rowid")
        .map_err(sql_failed)?;
    for id in stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(sql_failed)?
    {
        let id = id.map_err(sql_failed)?;
        if let Some(key) = keys.get(&id) {
            projects.entry(key.as_str()).or_insert(id);
        }
    }
    let mut changed = false;
    let mut rows: indexmap::IndexMap<_, _> = local
        .entries
        .into_iter()
        .map(|e| (e.id.clone(), e))
        .collect();
    let mut deleted: HashMap<_, _> = local
        .tombstones
        .into_iter()
        .map(|t| (t.id.clone(), t))
        .collect();
    for mut t in incoming.tombstones {
        let Some(scope) = scope_key(&t.scope, t.repo_key.as_deref()) else {
            continue;
        };
        if let Some(old) = deleted.get(&t.id)
            && (scope_key(&old.scope, old.repo_key.as_deref()) != Some(scope)
                || old.deleted_at >= t.deleted_at)
        {
            continue;
        }
        if let Some(old) = rows.get(&t.id) {
            if scope_key(&old.scope, old.repo_key.as_deref()) != Some(scope)
                || old.updated_at > t.deleted_at
            {
                continue;
            }
            remove(db, &t.id, &t.deleted_at)?;
            rows.shift_remove(&t.id);
        } else {
            t.project_id = projects.get(scope).cloned();
            if t.scope == "global" {
                t.repo_key = None;
            }
            upsert_tombstone_row(
                db,
                &t.id,
                &t.scope,
                t.project_id.clone(),
                t.repo_key.clone(),
                &t.deleted_at,
            )?;
        }
        deleted.insert(t.id.clone(), t);
        // Even a deletion for an absent entry must reach the next peer.
        changed = true;
    }
    let mut semantic = HashMap::<(String, String), String>::new();
    for row in rows.values() {
        if let Some(scope) = scope_key(&row.scope, row.repo_key.as_deref()) {
            let key = (scope.to_owned(), statement(&row.summary));
            if semantic
                .get(&key)
                .and_then(|id| rows.get(id))
                .is_none_or(|e| e.archived && !row.archived)
            {
                semantic.insert(key, row.id.clone());
            }
        }
    }
    for mut entry in incoming.entries {
        if entry.scope == "global" {
            if entry.category == "project" {
                continue;
            }
            entry.repo_key = None;
        }
        let Some(scope) = scope_key(&entry.scope, entry.repo_key.as_deref()) else {
            continue;
        };
        if let Some(t) = deleted.get(&entry.id)
            && (scope_key(&t.scope, t.repo_key.as_deref()) != Some(scope)
                || t.deleted_at >= entry.updated_at)
        {
            continue;
        }
        entry.project_id = projects.get(scope).cloned();
        let key = (scope.to_owned(), statement(&entry.summary));
        let existing = rows
            .get(&entry.id)
            .or_else(|| semantic.get(&key).and_then(|id| rows.get(id)));
        if let Some(old) = existing {
            if scope_key(&old.scope, old.repo_key.as_deref()) != Some(scope) || !wins(&entry, old) {
                continue;
            }
            let old_key = (scope.to_owned(), statement(&old.summary));
            if semantic.get(&old_key) == Some(&old.id) {
                semantic.remove(&old_key);
            }
            if old.id != entry.id {
                remove(db, &old.id, &old.updated_at)?;
                let id = old.id.clone();
                let removed = rows
                    .shift_remove(&id)
                    .ok_or_else(|| failed("Memory merge lost the replaced entry"))?;
                deleted.insert(
                    id,
                    Tombstone {
                        id: removed.id,
                        scope: removed.scope,
                        repo_key: removed.repo_key,
                        project_id: removed.project_id,
                        deleted_at: removed.updated_at,
                    },
                );
            }
        }
        entry.save(db)?;
        changed = true;
        semantic.insert(key, entry.id.clone());
        rows.insert(entry.id.clone(), entry);
    }
    if omit_snapshot {
        return Ok(json!({"changed":changed,"state":{"entries":[],"tombstones":[]}}));
    }
    Ok(json!({"changed":changed,"state":export(snapshot(db,&keys)?)}))
}
