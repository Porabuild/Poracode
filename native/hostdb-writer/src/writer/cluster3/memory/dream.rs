use super::super::{op_insert_dream_run, op_set_meta, op_upsert_suggestion};
use super::learning::Observation;
use super::transcript::sanitize_memory_summary;
use super::{
    Connection, Entry, OpResult, RepoKeys, Value, entries, failed, json, parse, remove, sql_failed,
    statement,
};
use crate::writer::req_str;
use indexmap::IndexMap;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Only project fields that can enter the model prompt. The revision also
/// covers content changed in-place with the same id while inference runs.
fn model_rows(db: &Connection) -> OpResult<Value> {
    let mut pending = db
        .prepare_cached(
            "SELECT id,scope,project_id,category,statement,polarity,confidence,explicit
         FROM memory_candidates WHERE status='pending' ORDER BY created_at,rowid LIMIT 60",
        )
        .map_err(sql_failed)?;
    let pending = pending
        .query_map([], |r| {
            Ok(json!({
                "id":r.get::<_,String>(0)?, "scope":r.get::<_,String>(1)?,
                "projectId":r.get::<_,Option<String>>(2)?, "category":r.get::<_,String>(3)?,
                "statement":r.get::<_,String>(4)?, "polarity":r.get::<_,String>(5)?,
                "confidence":r.get::<_,f64>(6)?, "explicit":r.get::<_,bool>(7)?
            }))
        })
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    let mut existing=db.prepare_cached(
        "SELECT id,scope,project_id,repo_key,category,summary,polarity,locked_by_user,pinned,updated_at
         FROM memory_entries WHERE archived=0
         ORDER BY pinned DESC,confidence DESC,updated_at DESC,rowid LIMIT 100",
    ).map_err(sql_failed)?;
    let existing = existing
        .query_map([], |r| {
            Ok(json!({
                "id":r.get::<_,String>(0)?, "scope":r.get::<_,String>(1)?,
                "projectId":r.get::<_,Option<String>>(2)?, "repoKey":r.get::<_,Option<String>>(3)?,
                "category":r.get::<_,String>(4)?, "summary":r.get::<_,String>(5)?,
                "polarity":r.get::<_,String>(6)?, "lockedByUser":r.get::<_,bool>(7)?,
                "pinned":r.get::<_,bool>(8)?, "updatedAt":r.get::<_,String>(9)?
            }))
        })
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    Ok(json!({"pending":pending,"existing":existing}))
}

fn revision(rows: &Value) -> OpResult<String> {
    use sha2::{Digest, Sha256};
    let bytes = serde_json::to_vec(rows).map_err(|_| failed("Invalid memory snapshot"))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

pub(in super::super) fn context(db: &Connection) -> OpResult<Value> {
    let tx = db.unchecked_transaction().map_err(sql_failed)?;
    let mut rows = model_rows(&tx)?;
    tx.commit().map_err(sql_failed)?;
    // The revision covers the stored rows; the model sees them without secrets.
    let stored = revision(&rows)?;
    redact(&mut rows["pending"], "statement");
    redact(&mut rows["existing"], "summary");
    rows["revision"] = Value::String(stored);
    Ok(rows)
}

fn redact(notes: &mut Value, field: &str) {
    for note in notes.as_array_mut().into_iter().flatten() {
        if let Some(text) = note[field].as_str() {
            let clean: String = sanitize_memory_summary(text).chars().take(220).collect();
            note[field] = Value::String(clean);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    run_id: String,
    revision: Option<String>,
    now: String,
    project_repo_keys: RepoKeys,
    consolidated: Vec<Observation>,
    retire_ids: HashSet<String>,
    reviewed_candidate_ids: HashSet<String>,
    suggest_skills: bool,
    skill_threshold: usize,
    archive_unused_days: i64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Undo {
    restore: Vec<Entry>,
    created_ids: Vec<String>,
    suggestion_ids: Vec<String>,
    candidate_ids: Vec<String>,
}

struct Candidate {
    id: String,
    note: Observation,
    confidence: f64,
}
type Key = (String, Option<String>, String);

fn key(note: &Observation) -> Key {
    (
        note.scope.clone(),
        note.project_id.clone(),
        statement(&note.statement),
    )
}

fn groups(db: &Connection, keys: &RepoKeys) -> OpResult<IndexMap<Key, Vec<Candidate>>> {
    let mut stmt = db
        .prepare_cached(
            "SELECT id,project_id,scope,category,statement,quote,polarity,explicit,confidence
  FROM memory_candidates WHERE status='pending' ORDER BY created_at,rowid",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([], |row| {
            let project_id: Option<String> = row.get(1)?;
            let repo_key = project_id.as_ref().and_then(|id| keys.get(id)).cloned();
            Ok(Candidate {
                id: row.get(0)?,
                note: Observation {
                    project_id,
                    repo_key,
                    scope: row.get(2)?,
                    category: row.get(3)?,
                    statement: row.get(4)?,
                    quote: row.get(5)?,
                    polarity: row.get(6)?,
                    explicit: row.get(7)?,
                },
                confidence: row.get(8)?,
            })
        })
        .map_err(sql_failed)?;
    let mut grouped = IndexMap::<Key, Vec<Candidate>>::new();
    for row in rows {
        let mut c = row.map_err(sql_failed)?;
        c.note.normalize();
        if c.note.valid() {
            grouped.entry(key(&c.note)).or_default().push(c);
        }
    }
    Ok(grouped)
}

struct Dream<'a> {
    db: &'a Connection,
    now: &'a str,
    items: Vec<Entry>,
    undo: Undo,
    updated: HashSet<String>,
    promoted: usize,
    retired: usize,
}
impl Dream<'_> {
    fn remember(&mut self, old: &Entry) {
        if !self.undo.created_ids.contains(&old.id)
            && !self.undo.restore.iter().any(|e| e.id == old.id)
        {
            self.undo.restore.push(old.clone());
        }
    }
    fn promote(&mut self, note: &Observation, confidence: f64) -> OpResult<bool> {
        let normalized = statement(&note.statement);
        let idx = self.items.iter().position(|e| {
            note.matches(e) && note.scope == e.scope && statement(&e.summary) == normalized
        });
        let prior = idx.map(|i| &self.items[i]);
        if prior.is_some_and(|e| e.locked_by_user) {
            return Ok(false);
        }
        let entry = note.entry(prior, confidence, self.now, "dream");
        entry.save(self.db)?;
        self.updated.insert(entry.id.clone());
        if let Some(i) = idx {
            let old = std::mem::replace(&mut self.items[i], entry);
            self.remember(&old);
        } else {
            self.undo.created_ids.push(entry.id.clone());
            self.items.push(entry);
        }
        self.promoted += 1;
        Ok(true)
    }
    fn retire(&mut self, ids: &HashSet<String>, days: i64) -> OpResult<()> {
        let mut expired = HashSet::new();
        if days > 0 {
            let mut stmt = self
                .db
                .prepare_cached(
                    "SELECT id FROM memory_entries WHERE archived=0
   AND julianday(COALESCE(last_used_at,updated_at)) < julianday(?1)-?2",
                )
                .map_err(sql_failed)?;
            for row in stmt
                .query_map((self.now, days), |row| row.get::<_, String>(0))
                .map_err(sql_failed)?
            {
                expired.insert(row.map_err(sql_failed)?);
            }
        }
        for i in 0..self.items.len() {
            let e = &self.items[i];
            if e.archived
                || e.locked_by_user
                || e.pinned
                || self.updated.contains(&e.id)
                || !(ids.contains(&e.id) || expired.contains(&e.id))
            {
                continue;
            }
            self.remember(&self.items[i].clone());
            let entry = &mut self.items[i];
            entry.archived = true;
            self.db
                .execute(
                    "UPDATE memory_entries SET archived=1,updated_at=? WHERE id=?",
                    (self.now, &entry.id),
                )
                .map_err(sql_failed)?;
            self.retired += 1;
        }
        Ok(())
    }
    fn mark(&mut self, id: &str, status: &str) -> OpResult<()> {
        self.db
            .prepare_cached("UPDATE memory_candidates SET status=? WHERE id=? AND status='pending'")
            .map_err(sql_failed)?
            .execute((status, id))
            .map_err(sql_failed)?;
        self.undo.candidate_ids.push(id.into());
        Ok(())
    }
    fn suggest(&mut self, note: &Observation, count: usize) -> OpResult<()> {
        let slug = statement(&note.statement).replace(' ', "-");
        let slug = slug[..slug.len().min(48)].trim_end_matches('-');
        let name = if slug.is_empty() {
            "learned-workflow"
        } else {
            slug
        };
        if self
            .db
            .query_row(
                "SELECT 1 FROM memory_skill_suggestions WHERE name=? AND project_id IS ? LIMIT 1",
                (name, &note.project_id),
                |_| Ok(()),
            )
            .optional()
            .map_err(sql_failed)?
            .is_some()
        {
            return Ok(());
        }
        let description: String = note.statement.chars().take(180).collect();
        let body = format!(
            "---\nname: {name}\ndescription: {}\ndisable-model-invocation: true\n---\n\n# When to use\n\n{}\n\n# Procedure\n\n1. Follow the preference above.\n2. Do not widen it to unrelated work.\n\n# Verification\n\n- The result matches the preference.\n\n# Why this was suggested\n\nSeen in {count} captured notes.\n",
            description.replace('\n', " "),
            note.statement
        );
        let id = Uuid::new_v4().to_string();
        op_upsert_suggestion(
            self.db,
            &json!({"id":id,"projectId":note.project_id,"name":name,"description":description,"body":body,"scope":note.scope,"availability":"poracode","why":format!("Repeated across {count} notes."),"status":"suggested","createdAt":self.now,"updatedAt":self.now}),
        )?;
        self.undo.suggestion_ids.push(id);
        Ok(())
    }
}

pub(in super::super) fn dream(db: &Connection, params: &Value) -> OpResult<Value> {
    let input: Input = parse(params)?;
    if let Some(reviewed) = input.revision
        && reviewed != revision(&model_rows(db)?)?
    {
        return Err(failed("Memory changed during consolidation. Retry Dream."));
    }
    let groups = groups(db, &input.project_repo_keys)?;
    let mut run = Dream {
        db,
        now: &input.now,
        items: entries(db, false)?,
        undo: Undo::default(),
        updated: HashSet::new(),
        promoted: 0,
        retired: 0,
    };
    let known: HashSet<_> = run
        .items
        .iter()
        .filter_map(|e| e.project_id.clone())
        .chain(groups.keys().filter_map(|(_, id, _)| id.clone()))
        .collect();
    let mut accepted = HashSet::new();
    let mut seen = HashSet::new();
    for mut note in input.consolidated {
        note.normalize();
        if !note.valid() {
            continue;
        }
        if let Some(id) = &note.project_id {
            let repo = input.project_repo_keys.get(id);
            if !known.contains(id) || note.repo_key.as_ref().is_some_and(|k| Some(k) != repo) {
                continue;
            }
            note.repo_key = repo.cloned();
        }
        let group_key = key(&note);
        if group_key.2.is_empty()
            || !seen.insert(group_key.clone())
            || run.items.iter().any(|e| note.conflicts(e))
        {
            continue;
        }
        if run.promote(&note, 0.85)? {
            accepted.insert(group_key);
        }
    }
    run.retire(&input.retire_ids, input.archive_unused_days)?;
    for (group_key, group) in groups {
        let mut active = Vec::new();
        for candidate in &group {
            if accepted.contains(&group_key) {
                run.mark(&candidate.id, "promoted")?;
            } else if input.reviewed_candidate_ids.contains(&candidate.id) {
                run.mark(&candidate.id, "reviewed")?;
            } else {
                active.push(candidate);
            }
        }
        if let Some(top) = active
            .iter()
            .copied()
            .reduce(|a, b| if a.confidence >= b.confidence { a } else { b })
            && (top.note.explicit || top.confidence >= 0.7 || active.len() >= 2)
        {
            let confidence = (top.confidence + 0.05 * (active.len() - 1) as f64).min(0.95);
            let promoted = !run.items.iter().any(|e| top.note.conflicts(e))
                && run.promote(&top.note, confidence)?;
            for item in active {
                run.mark(&item.id, if promoted { "promoted" } else { "kept" })?;
            }
        }
        if input.suggest_skills && group.len() >= input.skill_threshold {
            run.suggest(&group[0].note, group.len())?;
        }
    }
    let suggested = run.undo.suggestion_ids.len();
    let mut report = format!(
        "Promoted {}. Suggested {suggested} skill{}.",
        run.promoted,
        if suggested == 1 { "" } else { "s" }
    );
    if run.retired > 0 {
        report.push_str(&format!(" Retired {}.", run.retired));
    }
    let undo =
        serde_json::to_string(&run.undo).map_err(|_| failed("Invalid Dream undo snapshot"))?;
    op_insert_dream_run(
        db,
        &json!({"id":input.run_id,"startedAt":input.now,"finishedAt":input.now,"report":report,"undo":undo,"undone":false}),
    )?;
    op_set_meta(db, &json!({"key":"lastDreamAt","value":input.now}))?;
    Ok(
        json!({"report":report,"runId":input.run_id,"promoted":run.promoted,"retired":run.retired,"suggested":suggested}),
    )
}

pub(in super::super) fn undo(db: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let now = req_str(params, "now")?;
    let row = db
        .query_row(
            "SELECT started_at,undo_json FROM memory_dream_runs
         WHERE id=? AND undone=0 AND undo_json IS NOT NULL",
            [&id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((started, raw)) = row else {
        return Ok(json!({"ok":false}));
    };
    let snapshot: Undo =
        serde_json::from_str(&raw).map_err(|_| failed("Invalid Dream undo snapshot"))?;
    let current: HashMap<_, _> = entries(db, true)?
        .into_iter()
        .map(|e| (e.id.clone(), e))
        .collect();
    // Preserve deletions, user edits and later promotions. Older snapshots did
    // not store the post-image, but every Dream write used the run timestamp.
    let eligible = |key: &str| {
        current
            .get(key)
            .filter(|e| !e.locked_by_user && e.updated_at <= started)
    };
    for key in snapshot.created_ids {
        if eligible(&key).is_some() {
            remove(db, &key, &now)?;
        }
    }
    for mut old in snapshot.restore {
        if let Some(latest) = eligible(&old.id) {
            old.updated_at = now.clone();
            old.usage_count = latest.usage_count;
            old.last_used_at = latest.last_used_at.clone();
            old.save(db)?;
        }
    }
    for suggestion in snapshot.suggestion_ids {
        db.execute(
            "DELETE FROM memory_skill_suggestions WHERE id=? AND status='suggested'",
            [suggestion],
        )
        .map_err(sql_failed)?;
    }
    for candidate in snapshot.candidate_ids {
        db.execute(
            "UPDATE memory_candidates SET status='pending'
  WHERE id=? AND status IN ('promoted','reviewed','kept')",
            [candidate],
        )
        .map_err(sql_failed)?;
    }
    db.execute("UPDATE memory_dream_runs SET undone=1 WHERE id=?", [id])
        .map_err(sql_failed)?;
    Ok(json!({"ok":true}))
}
