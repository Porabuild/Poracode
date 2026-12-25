use super::super::{op_insert_dream_run, op_set_meta, op_upsert_suggestion};
use super::learning::{Observation, polarities_compatible};
use super::transcript::sanitize_memory_summary;
use super::{
    BUCKET_SOFT_LIMIT, Connection, Entry, NearDupIndex, OpResult, RepoKeys,
    SCHEDULED_LEARNED_THRESHOLD, Value, age_days, entries, failed, is_near_duplicate, json,
    meaningful_tokens, parse, remove, skill_slug, sql_failed, statement,
};
use crate::migrations::transforms::is_home_project_id;
use crate::writer::req_str;
use indexmap::IndexMap;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const DEFAULT_BUCKET_PENDING_LIMIT: usize = 80;
const DEFAULT_BUCKET_EXISTING_LIMIT: usize = 160;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BucketFilter {
    scope: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    repo_key: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ContextRequest {
    #[serde(default)]
    bucket: Option<BucketFilter>,
    #[serde(default)]
    project_repo_keys: RepoKeys,
    #[serde(default)]
    exclude_ids: HashSet<String>,
    #[serde(default)]
    now_ms: Option<i64>,
    #[serde(default)]
    pending_limit: Option<usize>,
    #[serde(default)]
    existing_limit: Option<usize>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BucketsRequest {
    #[serde(default)]
    project_repo_keys: RepoKeys,
}

#[derive(Clone, Hash, PartialEq, Eq)]
enum BucketKey {
    Global,
    Repo(String),
    Project(String),
}

fn bucket_key(
    scope: &str,
    project_id: Option<&str>,
    repo_key: Option<&str>,
    keys: &RepoKeys,
) -> Option<BucketKey> {
    if scope == "global" {
        return Some(BucketKey::Global);
    }
    let clean_project = project_id.filter(|id| !id.is_empty() && !is_home_project_id(id));
    if let Some(repo) = repo_key
        .filter(|s| !s.trim().is_empty())
        .or_else(|| clean_project.and_then(|id| keys.get(id).map(String::as_str)))
    {
        return Some(BucketKey::Repo(repo.to_owned()));
    }
    clean_project.map(|id| BucketKey::Project(id.to_owned()))
}

fn repo_to_project(db: &Connection, keys: &RepoKeys) -> OpResult<HashMap<String, String>> {
    let mut map = HashMap::new();
    let mut stmt = db
        .prepare_cached("SELECT id FROM projects ORDER BY sort_order,rowid")
        .map_err(sql_failed)?;
    for row in stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(sql_failed)?
    {
        let id = row.map_err(sql_failed)?;
        if let Some(repo) = keys.get(&id) {
            map.entry(repo.clone()).or_insert(id);
        }
    }
    for (id, repo) in keys {
        map.entry(repo.clone()).or_insert_with(|| id.clone());
    }
    Ok(map)
}

#[derive(Default)]
struct BucketStats {
    scope: String,
    project_id: Option<String>,
    repo_key: Option<String>,
    pending_count: usize,
    editable_count: usize,
    learned_count: usize,
    total_active: usize,
}

fn bucket_stats<'a>(
    map: &'a mut IndexMap<BucketKey, BucketStats>,
    key: BucketKey,
    repo_projects: &HashMap<String, String>,
    project_repo_keys: &RepoKeys,
) -> &'a mut BucketStats {
    map.entry(key.clone()).or_insert_with(|| match &key {
        BucketKey::Global => BucketStats {
            scope: "global".into(),
            ..BucketStats::default()
        },
        BucketKey::Repo(repo) => BucketStats {
            scope: "project".into(),
            project_id: repo_projects.get(repo).cloned(),
            repo_key: Some(repo.clone()),
            ..BucketStats::default()
        },
        BucketKey::Project(id) => BucketStats {
            scope: "project".into(),
            project_id: Some(id.clone()),
            repo_key: project_repo_keys.get(id).cloned(),
            ..BucketStats::default()
        },
    })
}

/// Partition active memories and pending candidates into independent scope
/// buckets (global + one bucket per repository/project) ordered by priority.
pub(in super::super) fn buckets(db: &Connection, params: &Value) -> OpResult<Value> {
    let req: BucketsRequest = parse(params).unwrap_or_default();
    let repo_projects = repo_to_project(db, &req.project_repo_keys)?;
    let mut map = IndexMap::<BucketKey, BucketStats>::new();

    for entry in entries(db, false)? {
        let Some(key) = bucket_key(
            &entry.scope,
            entry.project_id.as_deref(),
            entry.repo_key.as_deref(),
            &req.project_repo_keys,
        ) else {
            continue;
        };
        let stats = bucket_stats(&mut map, key, &repo_projects, &req.project_repo_keys);
        stats.total_active += 1;
        if !entry.locked_by_user && !entry.pinned {
            stats.editable_count += 1;
            if entry.source == "learned" {
                stats.learned_count += 1;
            }
        }
    }

    let mut stmt = db
        .prepare_cached(
            "SELECT scope, project_id FROM memory_candidates WHERE status IN ('pending','conflict')",
        )
        .map_err(sql_failed)?;
    for row in stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(sql_failed)?
    {
        let (scope, project_id) = row.map_err(sql_failed)?;
        let Some(key) = bucket_key(&scope, project_id.as_deref(), None, &req.project_repo_keys)
        else {
            continue;
        };
        bucket_stats(&mut map, key, &repo_projects, &req.project_repo_keys).pending_count += 1;
    }

    let mut list: Vec<BucketStats> = map.into_values().collect();
    // Always prioritize Global first (affects every project and takes 1-2 calls),
    // then largest project backlogs first.
    list.sort_by(|a, b| {
        let global_rank = |scope: &str| usize::from(scope != "global");
        (
            global_rank(&a.scope),
            std::cmp::Reverse(a.pending_count + a.learned_count),
            std::cmp::Reverse(a.editable_count),
            &a.project_id,
            &a.repo_key,
        )
            .cmp(&(
                global_rank(&b.scope),
                std::cmp::Reverse(b.pending_count + b.learned_count),
                std::cmp::Reverse(b.editable_count),
                &b.project_id,
                &b.repo_key,
            ))
    });
    let out: Vec<Value> = list
        .into_iter()
        .map(|b| {
            let needs_scheduled = b.pending_count > 0
                || b.learned_count >= SCHEDULED_LEARNED_THRESHOLD
                || b.editable_count > BUCKET_SOFT_LIMIT;
            json!({
                "scope": b.scope,
                "projectId": b.project_id,
                "repoKey": b.repo_key,
                "pendingCount": b.pending_count,
                "editableCount": b.editable_count,
                "learnedCount": b.learned_count,
                "totalActive": b.total_active,
                "needsScheduledDream": needs_scheduled,
            })
        })
        .collect();
    Ok(Value::Array(out))
}

/// Group entries by `(category, topic_token)` so near-duplicates and notes on
/// the same subsystem land adjacent inside the same Dream batch without cloning
/// `Entry` values.
fn order_for_simplification(entries: Vec<Entry>) -> Vec<Entry> {
    let mut doc_freq = HashMap::<String, usize>::new();
    let token_sets: Vec<Vec<String>> = entries
        .iter()
        .map(|e| {
            let mut tokens: Vec<String> = meaningful_tokens(&e.summary).into_iter().collect();
            tokens.sort();
            for token in &tokens {
                *doc_freq.entry(token.clone()).or_insert(0) += 1;
            }
            tokens
        })
        .collect();
    let clusters: Vec<String> = token_sets
        .iter()
        .map(|tokens| {
            tokens
                .iter()
                .filter_map(|tok| {
                    let freq = *doc_freq.get(tok)?;
                    (freq >= 2).then_some((freq, tok.as_str()))
                })
                .min_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)))
                .map_or_else(|| "~".to_owned(), |(_, tok)| tok.to_owned())
        })
        .collect();
    let learned_first = |e: &Entry| usize::from(e.source != "learned");
    let mut paired: Vec<(Entry, String)> = entries.into_iter().zip(clusters).collect();
    paired.sort_by(|(ea, ca), (eb, cb)| {
        (
            ea.category.as_str(),
            ca.as_str(),
            learned_first(ea),
            ea.usage_count,
            eb.updated_at.as_str(),
        )
            .cmp(&(
                eb.category.as_str(),
                cb.as_str(),
                learned_first(eb),
                eb.usage_count,
                ea.updated_at.as_str(),
            ))
    });
    paired.into_iter().map(|(e, _)| e).collect()
}

/// Legacy unscoped projection (used when `bucket` is omitted).
fn unscoped_model_rows(db: &Connection) -> OpResult<Value> {
    let mut pending = db
        .prepare_cached(
            "SELECT id,scope,project_id,category,statement,polarity,confidence,explicit,status
         FROM memory_candidates WHERE status IN ('pending','conflict')
         ORDER BY CASE WHEN status='conflict' THEN 0 ELSE 1 END, created_at, rowid LIMIT 60",
        )
        .map_err(sql_failed)?;
    let pending = pending
        .query_map([], |r| {
            let status: String = r.get(8)?;
            let mut item = json!({
                "id":r.get::<_,String>(0)?, "scope":r.get::<_,String>(1)?,
                "projectId":r.get::<_,Option<String>>(2)?, "category":r.get::<_,String>(3)?,
                "statement":r.get::<_,String>(4)?, "polarity":r.get::<_,String>(5)?,
                "confidence":r.get::<_,f64>(6)?, "explicit":r.get::<_,bool>(7)?
            });
            if status == "conflict" {
                item["conflict"] = json!(true);
            }
            Ok(item)
        })
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    let mut existing = db
        .prepare_cached(
            "SELECT id,scope,project_id,repo_key,category,summary,polarity,locked_by_user,pinned,updated_at
         FROM memory_entries WHERE archived=0
         ORDER BY pinned DESC,confidence DESC,updated_at DESC,rowid LIMIT 100",
        )
        .map_err(sql_failed)?;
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
    Ok(json!({"pending":pending,"existing":existing,"protected":[]}))
}

struct PendingCandidateRow {
    id: String,
    scope: String,
    project_id: Option<String>,
    category: String,
    statement: String,
    polarity: String,
    confidence: f64,
    explicit: bool,
    status: String,
}

fn read_bucket_candidates(
    db: &Connection,
    target: &BucketKey,
    keys: &RepoKeys,
) -> OpResult<Vec<PendingCandidateRow>> {
    let mut stmt = db
        .prepare_cached(
            "SELECT id,scope,project_id,category,statement,polarity,confidence,explicit,status
             FROM memory_candidates WHERE status IN ('pending','conflict') ORDER BY created_at,rowid",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(PendingCandidateRow {
                id: r.get(0)?,
                scope: r.get(1)?,
                project_id: r.get(2)?,
                category: r.get(3)?,
                statement: r.get(4)?,
                polarity: r.get(5)?,
                confidence: r.get(6)?,
                explicit: r.get(7)?,
                status: r.get(8)?,
            })
        })
        .map_err(sql_failed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_failed)?;
    Ok(rows
        .into_iter()
        .filter(|row| {
            bucket_key(&row.scope, row.project_id.as_deref(), None, keys).as_ref() == Some(target)
        })
        .collect())
}

fn compute_bucket_revision(
    bucket_entries: &[&Entry],
    bucket_candidates: &[PendingCandidateRow],
) -> OpResult<String> {
    let mut existing_rows: Vec<Value> = bucket_entries
        .iter()
        .map(|e| {
            json!({
                "id": e.id,
                "summary": e.summary,
                "category": e.category,
                "polarity": e.polarity,
                "lockedByUser": e.locked_by_user,
                "pinned": e.pinned,
                "updatedAt": e.updated_at,
            })
        })
        .collect();
    existing_rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let pending_rows: Vec<Value> = bucket_candidates
        .iter()
        .map(|c| {
            json!({
                "id": c.id, "scope": c.scope, "projectId": c.project_id, "category": c.category,
                "statement": c.statement, "polarity": c.polarity, "confidence": c.confidence,
                "explicit": c.explicit, "status": c.status,
            })
        })
        .collect();
    revision(&json!({"pending": pending_rows, "existing": existing_rows}))
}

/// Bucket-scoped revision covers every active entry and pending/conflict
/// candidate in that bucket, so an edit in an unrelated project cannot abort
/// consolidation. Reuses already-loaded `active_entries` to avoid double scans.
fn scoped_bucket_revision(
    db: &Connection,
    active_entries: &[Entry],
    bucket: &BucketFilter,
    keys: &RepoKeys,
) -> OpResult<String> {
    let Some(target) = bucket_key(
        &bucket.scope,
        bucket.project_id.as_deref(),
        bucket.repo_key.as_deref(),
        keys,
    ) else {
        return Err(failed("Invalid Dream bucket"));
    };
    let matching_entries: Vec<&Entry> = active_entries
        .iter()
        .filter(|e| {
            bucket_key(
                &e.scope,
                e.project_id.as_deref(),
                e.repo_key.as_deref(),
                keys,
            )
            .as_ref()
                == Some(&target)
        })
        .collect();
    let matching_candidates = read_bucket_candidates(db, &target, keys)?;
    compute_bucket_revision(&matching_entries, &matching_candidates)
}

fn revision(rows: &Value) -> OpResult<String> {
    use sha2::{Digest, Sha256};
    let bytes = serde_json::to_vec(rows).map_err(|_| failed("Invalid memory snapshot"))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

pub(in super::super) fn context(db: &Connection, params: &Value) -> OpResult<Value> {
    let req: ContextRequest = parse(params).unwrap_or_default();
    let tx = db.unchecked_transaction().map_err(sql_failed)?;
    let Some(bucket) = req.bucket.as_ref() else {
        let mut rows = unscoped_model_rows(&tx)?;
        tx.commit().map_err(sql_failed)?;
        let stored = revision(&json!({"pending": rows["pending"], "existing": rows["existing"]}))?;
        redact(&mut rows["pending"], "statement");
        redact(&mut rows["existing"], "summary");
        rows["revision"] = Value::String(stored);
        return Ok(rows);
    };

    let Some(target) = bucket_key(
        &bucket.scope,
        bucket.project_id.as_deref(),
        bucket.repo_key.as_deref(),
        &req.project_repo_keys,
    ) else {
        return Err(failed("Invalid Dream bucket"));
    };

    // Single pass over active entries and pending/conflict candidates per call.
    let bucket_entries: Vec<Entry> = entries(&tx, false)?
        .into_iter()
        .filter(|e| {
            bucket_key(
                &e.scope,
                e.project_id.as_deref(),
                e.repo_key.as_deref(),
                &req.project_repo_keys,
            )
            .as_ref()
                == Some(&target)
        })
        .collect();
    let mut bucket_candidates = read_bucket_candidates(&tx, &target, &req.project_repo_keys)?;
    let entry_refs: Vec<&Entry> = bucket_entries.iter().collect();
    let stored = compute_bucket_revision(&entry_refs, &bucket_candidates)?;
    tx.commit().map_err(sql_failed)?;

    let mut protected = Vec::new();
    let mut editable = Vec::new();
    for entry in bucket_entries {
        if entry.locked_by_user || entry.pinned {
            protected.push(json!({
                "cat": entry.category,
                "text": truncate_clean(&entry.summary, 220),
            }));
        } else if !req.exclude_ids.contains(&entry.id) {
            editable.push(entry);
        }
    }
    let mut editable = order_for_simplification(editable);
    let existing_limit = req
        .existing_limit
        .unwrap_or(DEFAULT_BUCKET_EXISTING_LIMIT)
        .clamp(1, 300);
    let existing_total = editable.len();
    editable.truncate(existing_limit);
    let existing: Vec<Value> = editable
        .into_iter()
        .map(|e| {
            let mut obj = json!({
                "id": e.id,
                "cat": e.category,
                "src": e.source,
                "uses": e.usage_count,
                "text": truncate_clean(&e.summary, 220),
            });
            if e.polarity != "fact" {
                obj["pol"] = json!(e.polarity);
            }
            if let Some(days) = req.now_ms.and_then(|now| age_days(&e.updated_at, now)) {
                obj["age"] = json!(days);
            }
            obj
        })
        .collect();

    // Put conflict reversals first (stable order preserves created_at, rowid).
    bucket_candidates.sort_by_key(|c| usize::from(c.status != "conflict"));
    let pending_total = bucket_candidates.len();
    let pending_limit = req
        .pending_limit
        .unwrap_or(DEFAULT_BUCKET_PENDING_LIMIT)
        .clamp(1, 200);
    let pending: Vec<Value> = bucket_candidates
        .into_iter()
        .take(pending_limit)
        .map(|c| {
            let mut item = json!({
                "id": c.id,
                "cat": c.category,
                "text": truncate_clean(&c.statement, 220),
            });
            if c.polarity != "fact" {
                item["pol"] = json!(c.polarity);
            }
            if c.explicit {
                item["explicit"] = json!(true);
            }
            if c.status == "conflict" {
                item["conflict"] = json!(true);
            }
            item
        })
        .collect();

    Ok(json!({
        "revision": stored,
        "pending": pending,
        "existing": existing,
        "protected": protected,
        "remainingEditable": existing_total.saturating_sub(existing_limit),
        "remainingPending": pending_total.saturating_sub(pending_limit),
    }))
}

fn truncate_clean(text: &str, max_chars: usize) -> String {
    sanitize_memory_summary(text)
        .chars()
        .take(max_chars)
        .collect()
}

fn redact(notes: &mut Value, field: &str) {
    for note in notes.as_array_mut().into_iter().flatten() {
        if let Some(text) = note[field].as_str() {
            note[field] = Value::String(truncate_clean(text, 220));
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ProposedSkill {
    name: String,
    description: String,
    #[serde(default)]
    why: Option<String>,
    #[serde(default)]
    body: Option<String>,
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
    #[serde(default)]
    bucket: Option<BucketFilter>,
    #[serde(default)]
    model_review: bool,
    #[serde(default)]
    append_run: bool,
    #[serde(default = "default_true")]
    expire_unused: bool,
    #[serde(default)]
    skill_suggestions: Vec<ProposedSkill>,
}

fn default_true() -> bool {
    true
}

/// Persisted in `memory_dream_runs.undo_json`.
/// Compatibility: `#[serde(default)]` preserves decoding of pre-upgrade rows
/// lacking `conflictCandidateIds`; `skip_serializing_if = "Vec::is_empty"`
/// keeps serialized JSON identical to the prior schema whenever no conflict
/// candidates were touched, so no schema version bump is required.
#[derive(Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Undo {
    restore: Vec<Entry>,
    created_ids: Vec<String>,
    suggestion_ids: Vec<String>,
    candidate_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    conflict_candidate_ids: Vec<String>,
}

fn extend_unique(dst: &mut Vec<String>, src: Vec<String>) {
    if src.is_empty() {
        return;
    }
    let mut seen: HashSet<String> = dst.iter().cloned().collect();
    for id in src {
        if seen.insert(id.clone()) {
            dst.push(id);
        }
    }
}

impl Undo {
    fn merge(&mut self, next: Undo) {
        if !next.restore.is_empty() {
            let mut known: HashSet<String> = self
                .created_ids
                .iter()
                .chain(self.restore.iter().map(|e| &e.id))
                .cloned()
                .collect();
            for old in next.restore {
                if known.insert(old.id.clone()) {
                    self.restore.push(old);
                }
            }
        }
        extend_unique(&mut self.created_ids, next.created_ids);
        extend_unique(&mut self.suggestion_ids, next.suggestion_ids);
        extend_unique(&mut self.candidate_ids, next.candidate_ids);
        extend_unique(
            &mut self.conflict_candidate_ids,
            next.conflict_candidate_ids,
        );
    }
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

fn remember_entry(undo: &mut Undo, restored_ids: &mut HashSet<String>, old: &Entry) {
    if !undo.created_ids.contains(&old.id) && restored_ids.insert(old.id.clone()) {
        undo.restore.push(old.clone());
    }
}

struct Dream<'a> {
    db: &'a Connection,
    now: &'a str,
    max_written_at: String,
    items: Vec<Entry>,
    undo: Undo,
    restored_ids: HashSet<String>,
    updated: HashSet<String>,
    promoted: usize,
    retired: usize,
}
impl<'a> Dream<'a> {
    fn new(db: &'a Connection, now: &'a str, items: Vec<Entry>) -> Self {
        Self {
            db,
            now,
            max_written_at: now.to_owned(),
            items,
            undo: Undo::default(),
            restored_ids: HashSet::new(),
            updated: HashSet::new(),
            promoted: 0,
            retired: 0,
        }
    }
    /// Keep `updated_at` monotonic even if a long multi-batch run touches an
    /// entry updated after `run_now`, preserving cross-host LWW sync invariants.
    fn monotonic_now(&mut self, prev_updated_at: Option<&str>) -> String {
        let stamp = match prev_updated_at {
            Some(prev) if prev > self.now => prev.to_owned(),
            _ => self.now.to_owned(),
        };
        if stamp > self.max_written_at {
            self.max_written_at = stamp.clone();
        }
        stamp
    }
    fn promote(&mut self, note: &Observation, confidence: f64) -> OpResult<bool> {
        let idx = self.items.iter().position(|e| {
            !e.archived
                && note.matches(e)
                && note.scope == e.scope
                && polarities_compatible(&e.polarity, &note.polarity)
                && is_near_duplicate(&e.summary, &note.statement)
        });
        let prev_updated = idx.map(|i| self.items[i].updated_at.clone());
        if idx.is_some_and(|i| self.items[i].locked_by_user) {
            return Ok(false);
        }
        let stamp = self.monotonic_now(prev_updated.as_deref());
        let prior = idx.map(|i| &self.items[i]);
        let entry = note.entry(prior, confidence, &stamp, "dream");
        entry.save(self.db)?;
        self.updated.insert(entry.id.clone());
        if let Some(i) = idx {
            let old = std::mem::replace(&mut self.items[i], entry);
            remember_entry(&mut self.undo, &mut self.restored_ids, &old);
        } else {
            self.undo.created_ids.push(entry.id.clone());
            self.items.push(entry);
        }
        self.promoted += 1;
        Ok(true)
    }
    fn retire(&mut self, ids: &HashSet<String>, days: i64) -> OpResult<()> {
        let expired = if days > 0 {
            expired_entry_ids(self.db, self.now, days)?
        } else {
            HashSet::new()
        };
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
            let prev_updated = self.items[i].updated_at.clone();
            let stamp = self.monotonic_now(Some(&prev_updated));
            remember_entry(&mut self.undo, &mut self.restored_ids, &self.items[i]);
            let entry = &mut self.items[i];
            entry.archived = true;
            entry.updated_at = stamp.clone();
            self.db
                .execute(
                    "UPDATE memory_entries SET archived=1,updated_at=? WHERE id=?",
                    (&stamp, &entry.id),
                )
                .map_err(sql_failed)?;
            self.retired += 1;
        }
        Ok(())
    }
    fn mark(&mut self, id: &str, status: &str) -> OpResult<()> {
        let prior: Option<String> = self
            .db
            .prepare_cached(
                "SELECT status FROM memory_candidates WHERE id=? AND status IN ('pending','conflict')",
            )
            .map_err(sql_failed)?
            .query_row([id], |r| r.get(0))
            .optional()
            .map_err(sql_failed)?;
        let Some(prior) = prior else {
            return Ok(());
        };
        let changed = self
            .db
            .prepare_cached(
                "UPDATE memory_candidates SET status=? WHERE id=? AND status IN ('pending','conflict')",
            )
            .map_err(sql_failed)?
            .execute((status, id))
            .map_err(sql_failed)?;
        if changed > 0 {
            if prior == "conflict" {
                self.undo.conflict_candidate_ids.push(id.into());
            } else {
                self.undo.candidate_ids.push(id.into());
            }
        }
        Ok(())
    }
    fn suggest(&mut self, note: &Observation, count: usize) -> OpResult<()> {
        let slug = skill_slug(&note.statement);
        let name = if slug.is_empty() {
            "learned-workflow"
        } else {
            slug.as_str()
        };
        let description: String = note.statement.chars().take(180).collect();
        let body = format!(
            "---\nname: {name}\ndescription: {}\ndisable-model-invocation: true\n---\n\n# When to use\n\n{}\n\n# Procedure\n\n1. Follow the preference above.\n2. Do not widen it to unrelated work.\n\n# Verification\n\n- The result matches the preference.\n\n# Why this was suggested\n\nSeen in {count} captured notes.\n",
            description.replace('\n', " "),
            note.statement
        );
        self.save_suggestion(
            name,
            &description,
            &body,
            &note.scope,
            note.project_id.as_deref(),
            &format!("Repeated across {count} notes."),
        )
    }
    fn save_suggestion(
        &mut self,
        name: &str,
        description: &str,
        body: &str,
        scope: &str,
        project_id: Option<&str>,
        why: &str,
    ) -> OpResult<()> {
        if self
            .db
            .query_row(
                "SELECT 1 FROM memory_skill_suggestions WHERE name=? AND project_id IS ? LIMIT 1",
                (name, project_id),
                |_| Ok(()),
            )
            .optional()
            .map_err(sql_failed)?
            .is_some()
        {
            return Ok(());
        }
        let id = Uuid::new_v4().to_string();
        op_upsert_suggestion(
            self.db,
            &json!({
                "id": id,
                "projectId": project_id,
                "name": name,
                "description": description,
                "body": body,
                "scope": scope,
                "availability": "poracode",
                "why": why,
                "status": "suggested",
                "createdAt": self.now,
                "updatedAt": self.now,
            }),
        )?;
        self.undo.suggestion_ids.push(id);
        Ok(())
    }
}

fn expired_entry_ids(db: &Connection, now: &str, days: i64) -> OpResult<HashSet<String>> {
    let mut expired = HashSet::new();
    let mut stmt = db
        .prepare_cached(
            "SELECT id FROM memory_entries WHERE archived=0
   AND julianday(COALESCE(last_used_at,updated_at)) < julianday(?1)-?2",
        )
        .map_err(sql_failed)?;
    for row in stmt
        .query_map((now, days), |row| row.get::<_, String>(0))
        .map_err(sql_failed)?
    {
        expired.insert(row.map_err(sql_failed)?);
    }
    Ok(expired)
}

pub(super) fn parse_report_counts(report: &str) -> Option<(u64, u64, u64)> {
    let count = |label: &str| {
        let rest = report.split_once(label)?.1;
        let end = rest.find(|digit: char| !digit.is_ascii_digit());
        rest[..end.unwrap_or(rest.len())].parse::<u64>().ok()
    };
    let [promoted, suggested, retired] = ["Promoted ", "Suggested ", "Retired "].map(count);
    promoted.or(suggested).or(retired)?;
    Some((
        promoted.unwrap_or(0),
        suggested.unwrap_or(0),
        retired.unwrap_or(0),
    ))
}

fn format_report(promoted: usize, suggested: usize, retired: usize) -> String {
    let mut report = format!(
        "Promoted {promoted}. Suggested {suggested} skill{}.",
        if suggested == 1 { "" } else { "s" }
    );
    if retired > 0 {
        report.push_str(&format!(" Retired {retired}."));
    }
    report
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrecleanInput {
    run_id: String,
    now: String,
    #[serde(default)]
    project_repo_keys: RepoKeys,
    #[serde(default)]
    archive_unused_days: i64,
    #[serde(default = "default_true")]
    record_last_dream: bool,
}

/// Fast, zero-LLM, fully undoable pre-cleanup pass run at the start of Dream:
/// retires provable low-signal noise, exact/near-duplicates within each bucket,
/// expired unused entries, and redundant pending candidates so LLM calls focus
/// purely on semantic consolidation. Writes nothing when 0 rows change.
pub(in super::super) fn preclean(db: &Connection, params: &Value) -> OpResult<Value> {
    let input: PrecleanInput = parse(params)?;
    let active = entries(db, false)?;
    // Determine expired entries up front so expired rows go straight into
    // `retire_ids` and never deduplicate away fresh entries or candidates.
    let expired = if input.archive_unused_days > 0 {
        expired_entry_ids(db, &input.now, input.archive_unused_days)?
    } else {
        HashSet::new()
    };
    // Partition near-dup indexes by `(bucket, is_negative)` so opposite-polarity
    // rules never collapse each other before Dream's LLM can reconcile them.
    let mut kept_by_bucket: HashMap<(BucketKey, bool), NearDupIndex> = HashMap::new();
    let mut editable_by_bucket: IndexMap<BucketKey, Vec<usize>> = IndexMap::new();
    let mut retire_ids = HashSet::<String>::new();
    for (idx, entry) in active.iter().enumerate() {
        let Some(bkey) = bucket_key(
            &entry.scope,
            entry.project_id.as_deref(),
            entry.repo_key.as_deref(),
            &input.project_repo_keys,
        ) else {
            continue;
        };
        if entry.locked_by_user || entry.pinned {
            kept_by_bucket
                .entry((bkey, entry.polarity == "negative"))
                .or_default()
                .insert(&entry.summary);
        } else if expired.contains(&entry.id) {
            retire_ids.insert(entry.id.clone());
        } else {
            editable_by_bucket.entry(bkey).or_default().push(idx);
        }
    }

    for (bkey, mut group) in editable_by_bucket {
        // Keep the strongest surviving copy when collapsing near-duplicates:
        // dream > higher confidence > higher usage > most recent.
        group.sort_by(|&ia, &ib| {
            let a = &active[ia];
            let b = &active[ib];
            let src_rank = |s: &str| usize::from(s == "dream");
            src_rank(&b.source)
                .cmp(&src_rank(&a.source))
                .then_with(|| b.confidence.total_cmp(&a.confidence))
                .then_with(|| b.usage_count.cmp(&a.usage_count))
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        for idx in group {
            let entry = &active[idx];
            let kept = kept_by_bucket
                .entry((bkey.clone(), entry.polarity == "negative"))
                .or_default();
            if super::is_low_signal_statement(&entry.summary)
                || super::is_ephemeral_code_inventory(&entry.summary)
                || !kept.insert_if_unique(&entry.summary)
            {
                retire_ids.insert(entry.id.clone());
            }
        }
    }

    // Also drop low-signal or already-covered pending candidates deterministically
    // (leaving `status='conflict'` candidates untouched for Dream review).
    let mut redundant_candidates = Vec::<String>::new();
    {
        let mut stmt = db
            .prepare_cached(
                "SELECT id, scope, project_id, statement, polarity FROM memory_candidates
                 WHERE status='pending' ORDER BY created_at, rowid",
            )
            .map_err(sql_failed)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(sql_failed)?;
        let mut seen_pending: HashMap<(BucketKey, bool), NearDupIndex> = HashMap::new();
        for row in rows {
            let (id, scope, pid, statement_text, pol) = row.map_err(sql_failed)?;
            let Some(bkey) = bucket_key(&scope, pid.as_deref(), None, &input.project_repo_keys)
            else {
                continue;
            };
            let key = (bkey, pol == "negative");
            let covered_by_entry = kept_by_bucket
                .get_mut(&key)
                .is_some_and(|index| index.contains(&statement_text));
            let seen = seen_pending.entry(key).or_default();
            if super::is_low_signal_statement(&statement_text)
                || super::is_ephemeral_code_inventory(&statement_text)
                || covered_by_entry
                || !seen.insert_if_unique(&statement_text)
            {
                redundant_candidates.push(id);
            }
        }
    }

    let mut run = Dream::new(db, &input.now, active);
    run.retire(&retire_ids, 0)?;
    for id in &redundant_candidates {
        run.mark(id, "reviewed")?;
    }
    if run.retired == 0 && run.undo.candidate_ids.is_empty() {
        return Ok(json!({
            "changed": false,
            "retired": 0,
            "candidatesCleared": 0,
        }));
    }

    let report = format_report(0, 0, run.retired);
    let undo =
        serde_json::to_string(&run.undo).map_err(|_| failed("Invalid Dream undo snapshot"))?;
    op_insert_dream_run(
        db,
        &json!({
            "id": input.run_id,
            "startedAt": input.now,
            "finishedAt": run.max_written_at,
            "report": report,
            "undo": undo,
            "undone": false,
        }),
    )?;
    if input.record_last_dream {
        op_set_meta(db, &json!({"key":"lastDreamAt","value":input.now}))?;
    }
    Ok(json!({
        "changed": true,
        "report": report,
        "runId": input.run_id,
        "promoted": 0,
        "retired": run.retired,
        "suggested": 0,
        "candidatesCleared": run.undo.candidate_ids.len(),
    }))
}

pub(in super::super) fn dream(db: &Connection, params: &Value) -> OpResult<Value> {
    let input: Input = parse(params)?;
    let active = entries(db, false)?;
    if let Some(reviewed) = &input.revision {
        let current = match &input.bucket {
            Some(bucket) => scoped_bucket_revision(db, &active, bucket, &input.project_repo_keys)?,
            None => {
                let rows = unscoped_model_rows(db)?;
                revision(&json!({"pending": rows["pending"], "existing": rows["existing"]}))?
            }
        };
        if *reviewed != current {
            return Err(failed("Memory changed during consolidation. Retry Dream."));
        }
    }
    let repo_projects = repo_to_project(db, &input.project_repo_keys)?;
    let is_model_review = input.model_review || input.bucket.is_some();
    let groups = if is_model_review {
        IndexMap::new()
    } else {
        groups(db, &input.project_repo_keys)?
    };
    let mut known: HashSet<String> = active
        .iter()
        .filter_map(|e| e.project_id.clone())
        .chain(groups.keys().filter_map(|(_, id, _)| id.clone()))
        .chain(input.project_repo_keys.keys().cloned())
        .collect();
    // Include registered projects and projects with waiting candidates so SSH
    // and non-git projects with 0 active entries still promote Dream output.
    {
        let mut stmt = db
            .prepare_cached(
                "SELECT id FROM projects
                 UNION SELECT DISTINCT project_id FROM memory_candidates
                       WHERE status IN ('pending','conflict') AND project_id IS NOT NULL",
            )
            .map_err(sql_failed)?;
        for row in stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(sql_failed)?
        {
            let id = row.map_err(sql_failed)?;
            if !id.is_empty() && !is_home_project_id(&id) {
                known.insert(id);
            }
        }
    }
    let mut run = Dream::new(db, &input.now, active);

    // Retire model-flagged IDs BEFORE promoting consolidated replacements so
    // replacing 5 bloated entries with 1 crisp rule never self-conflicts or
    // triggers near-duplicate collision against the retired rows.
    run.retire(
        &input.retire_ids,
        if input.expire_unused {
            input.archive_unused_days
        } else {
            0
        },
    )?;

    let mut accepted = HashSet::new();
    let mut seen: Vec<(String, Option<String>, Option<String>, String)> = Vec::new();
    for mut note in input.consolidated {
        if let Some(bucket) = &input.bucket {
            // In scoped consolidation, the host bucket is authoritative for scope/project/repo.
            note.scope = bucket.scope.clone();
            note.project_id = bucket.project_id.clone();
            note.repo_key = bucket.repo_key.clone();
        }
        note.normalize();
        if note.scope == "project"
            && note.project_id.is_none()
            && let Some(repo) = &note.repo_key
        {
            note.project_id = repo_projects.get(repo).cloned();
        }
        if !note.valid() {
            continue;
        }
        if let Some(id) = &note.project_id {
            let repo = input.project_repo_keys.get(id);
            if !known.contains(id) || note.repo_key.as_ref().is_some_and(|k| Some(k) != repo) {
                continue;
            }
            if note.repo_key.is_none() {
                note.repo_key = repo.cloned();
            }
        }
        let group_key = key(&note);
        if group_key.2.is_empty()
            || seen.iter().any(|(scope, pid, rk, prev)| {
                *scope == note.scope
                    && *pid == note.project_id
                    && *rk == note.repo_key
                    && is_near_duplicate(prev, &note.statement)
            })
            || run.items.iter().any(|e| note.conflicts(e))
        {
            continue;
        }
        seen.push((
            note.scope.clone(),
            note.project_id.clone(),
            note.repo_key.clone(),
            note.statement.clone(),
        ));
        if run.promote(&note, 0.85)? {
            accepted.insert(group_key);
        }
    }

    if is_model_review {
        // Mark only the candidates shown to the model in this batch; leave
        // candidates in other buckets or later batches pending for their turn.
        let mut reviewed_ids: Vec<&String> = input.reviewed_candidate_ids.iter().collect();
        reviewed_ids.sort();
        for id in reviewed_ids {
            run.mark(id, "reviewed")?;
        }
        if input.suggest_skills {
            let scope = input.bucket.as_ref().map_or("global", |b| b.scope.as_str());
            let project_id = input
                .bucket
                .as_ref()
                .filter(|b| b.scope == "project")
                .and_then(|b| b.project_id.as_deref());
            for skill in input.skill_suggestions {
                let name = skill_slug(&skill.name);
                if name.len() < 3 || skill.description.trim().is_empty() {
                    continue;
                }
                let why = skill
                    .why
                    .as_deref()
                    .unwrap_or("Repeated across saved workflow notes.");
                let body = skill.body.unwrap_or_else(|| {
                    format!(
                        "---\nname: {name}\ndescription: {}\ndisable-model-invocation: true\n---\n\n# When to use\n\n{}\n\n# Why this was suggested\n\n{why}\n",
                        skill.description.replace('\n', " "),
                        skill.description,
                    )
                });
                run.save_suggestion(&name, &skill.description, &body, scope, project_id, why)?;
            }
        }
    } else {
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
    }

    let touched_ids: Vec<String> = run.updated.into_iter().collect();
    let batch_suggested = run.undo.suggestion_ids.len();
    let (report, total_promoted, total_suggested, total_retired) = if input.append_run
        && let Some((existing_report, existing_finished, existing_undo_raw)) = db
            .query_row(
                "SELECT report_json, finished_at, undo_json FROM memory_dream_runs WHERE id=? AND undone=0",
                [&input.run_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(sql_failed)?
    {
        let (prev_p, prev_s, prev_r) = parse_report_counts(&existing_report).unwrap_or((0, 0, 0));
        let mut merged_undo: Undo = existing_undo_raw
            .as_deref()
            .and_then(|raw| serde_json::from_str(raw).ok())
            .unwrap_or_default();
        merged_undo.merge(run.undo);
        let total_p = prev_p as usize + run.promoted;
        let total_s = prev_s as usize + batch_suggested;
        let total_r = prev_r as usize + run.retired;
        let report = format_report(total_p, total_s, total_r);
        let finished_at = match existing_finished.as_deref() {
            Some(prev) if prev > run.max_written_at.as_str() => prev.to_owned(),
            _ => run.max_written_at.clone(),
        };
        let undo_str = serde_json::to_string(&merged_undo)
            .map_err(|_| failed("Invalid Dream undo snapshot"))?;
        db.execute(
            "UPDATE memory_dream_runs SET finished_at=?1, report_json=?2, undo_json=?3 WHERE id=?4",
            (&finished_at, &report, &undo_str, &input.run_id),
        )
        .map_err(sql_failed)?;
        (report, total_p, total_s, total_r)
    } else {
        let report = format_report(run.promoted, batch_suggested, run.retired);
        let undo =
            serde_json::to_string(&run.undo).map_err(|_| failed("Invalid Dream undo snapshot"))?;
        op_insert_dream_run(
            db,
            &json!({
                "id": input.run_id,
                "startedAt": input.now,
                "finishedAt": run.max_written_at,
                "report": report,
                "undo": undo,
                "undone": false,
            }),
        )?;
        (report, run.promoted, batch_suggested, run.retired)
    };
    op_set_meta(db, &json!({"key":"lastDreamAt","value":input.now}))?;
    Ok(json!({
        "report": report,
        "runId": input.run_id,
        "promoted": total_promoted,
        "retired": total_retired,
        "suggested": total_suggested,
        "batchPromoted": run.promoted,
        "batchRetired": run.retired,
        "batchSuggested": batch_suggested,
        "touchedIds": touched_ids,
    }))
}

pub(in super::super) fn undo(db: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "id")?;
    let now = req_str(params, "now")?;
    let row = db
        .query_row(
            "SELECT COALESCE(finished_at, started_at), undo_json FROM memory_dream_runs
         WHERE id=? AND undone=0 AND undo_json IS NOT NULL",
            [&id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((finished, raw)) = row else {
        return Ok(json!({"ok":false}));
    };
    let snapshot: Undo =
        serde_json::from_str(&raw).map_err(|_| failed("Invalid Dream undo snapshot"))?;
    let current: HashMap<_, _> = entries(db, true)?
        .into_iter()
        .map(|e| (e.id.clone(), e))
        .collect();
    // Preserve deletions, user edits and later promotions. Every Dream write
    // during this run stamped `updated_at <= finished`.
    let eligible = |key: &str| {
        current
            .get(key)
            .filter(|e| !e.locked_by_user && e.updated_at <= finished)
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
    for candidate in snapshot.conflict_candidate_ids {
        db.execute(
            "UPDATE memory_candidates SET status='conflict'
  WHERE id=? AND status IN ('promoted','reviewed','kept')",
            [candidate],
        )
        .map_err(sql_failed)?;
    }
    db.execute("UPDATE memory_dream_runs SET undone=1 WHERE id=?", [id])
        .map_err(sql_failed)?;
    Ok(json!({"ok":true}))
}
