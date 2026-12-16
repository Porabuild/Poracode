use super::super::{op_insert_candidate, op_set_thread_state};
use super::{
    Connection, Entry, OpResult, Value, failed, is_home_project_id, json, parse, scoped,
    sql_failed, statement,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct Observation {
    pub scope: String,
    pub project_id: Option<String>,
    pub repo_key: Option<String>,
    pub category: String,
    pub statement: String,
    pub quote: Option<String>,
    pub polarity: String,
    pub explicit: bool,
}

fn topic(key: &str) -> String {
    let mut words = key.split_ascii_whitespace().peekable();
    let mut result = Vec::new();
    while let Some(word) = words.next() {
        if matches!(word, "always" | "never") {
            continue;
        }
        if matches!(
            (word, words.peek().copied()),
            ("do", Some("not"))
                | ("don", Some("t"))
                | ("stop", Some("using"))
                | ("i", Some("prefer"))
                | ("we", Some("use"))
                | ("instead", Some("of"))
        ) {
            words.next();
        } else if word == "we" && words.clone().take(2).eq(["don", "t"]) {
            words.nth(1);
        } else {
            result.push(word);
        }
    }
    result.join(" ")
}

impl Observation {
    pub(super) fn normalize(&mut self) {
        if self.category == "project" {
            self.scope = "project".into();
        }
        if self.scope == "global" {
            self.project_id = None;
            self.repo_key = None;
        }
    }
    pub(super) fn valid(&self) -> bool {
        !self.statement.trim().is_empty()
            && (self.scope == "global"
                || (self.scope == "project"
                    && self
                        .project_id
                        .as_deref()
                        .is_some_and(|id| !id.is_empty() && !is_home_project_id(id))))
    }
    pub(super) fn matches(&self, e: &Entry) -> bool {
        e.applies(self.project_id.as_deref(), self.repo_key.as_deref()) && !e.archived
    }
    pub(super) fn conflicts(&self, e: &Entry) -> bool {
        if !self.matches(e)
            || e.polarity == self.polarity
            || (!e.locked_by_user && e.confidence < 0.75)
        {
            return false;
        }
        let key = statement(&self.statement);
        let other = statement(&e.summary);
        key == other || (!topic(&other).is_empty() && topic(&other) == topic(&key))
    }
    pub(super) fn entry(
        &self,
        current: Option<&Entry>,
        confidence: f64,
        now: &str,
        source: &str,
    ) -> Entry {
        Entry {
            id: current.map_or_else(|| Uuid::new_v4().to_string(), |e| e.id.clone()),
            scope: self.scope.clone(),
            project_id: self.project_id.clone(),
            repo_key: self
                .repo_key
                .clone()
                .or_else(|| current.and_then(|e| e.repo_key.clone())),
            category: self.category.clone(),
            summary: self.statement.clone(),
            body: self.quote.clone().unwrap_or_else(|| self.statement.clone()),
            confidence: current.map_or(confidence, |e| e.confidence.max(confidence)),
            polarity: self.polarity.clone(),
            quote: self.quote.clone(),
            locked_by_user: false,
            pinned: current.is_some_and(|e| e.pinned),
            archived: false,
            usage_count: current.map_or(0, |e| e.usage_count),
            last_used_at: current.and_then(|e| e.last_used_at.clone()),
            created_at: current.map_or_else(|| now.to_owned(), |e| e.created_at.clone()),
            updated_at: now.into(),
            source: source.into(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capture {
    thread_id: String,
    project_id: Option<String>,
    repo_key: Option<String>,
    now: String,
    observations: Vec<Observation>,
    #[serde(flatten)]
    origin: Origin,
}
#[derive(Deserialize)]
#[serde(
    tag = "origin",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Origin {
    Thread { expected_cursor: i64, cursor: i64 },
    Spool { spool_id: String },
}

pub(in super::super) fn capture(db: &Connection, input: &Value) -> OpResult<Value> {
    let Capture {
        thread_id,
        project_id,
        repo_key,
        now,
        observations,
        origin,
    } = parse(input)?;
    // Recheck after inference. A thread can disappear, change mode, or have
    // its history consumed by another pass while the model is working.
    let active = match &origin {
        Origin::Spool { spool_id } => db.query_row(
            "SELECT 1 FROM memory_capture_spool WHERE id=?1 AND thread_id=?2 AND project_id IS ?3",
            (spool_id, &thread_id, &project_id),
            |_| Ok(()),
        ),
        Origin::Thread {
            expected_cursor,
            cursor,
        } => {
            if cursor <= expected_cursor {
                return Err(failed("Invalid memory capture cursor"));
            }
            db.query_row(
                "SELECT 1 FROM threads t LEFT JOIN memory_thread_state s ON s.thread_id=t.id
          WHERE t.id=?1 AND t.project_id IS ?2 AND t.parent_thread_id IS NULL
          AND COALESCE(s.mode,'learn')='learn' AND COALESCE(s.last_item_position,-1)=?3
          AND EXISTS(SELECT 1 FROM thread_runtime_items WHERE thread_id=t.id AND position=?4)",
                (&thread_id, &project_id, expected_cursor, cursor),
                |_| Ok(()),
            )
        }
    }
    .optional()
    .map_err(sql_failed)?;
    if active.is_none() {
        return Ok(Value::Bool(false));
    }
    let mut existing = if observations.is_empty() {
        Vec::new()
    } else {
        scoped(db, project_id.as_deref(), repo_key.as_deref())?
    };
    let mut seen = HashSet::new();
    for mut note in observations {
        note.project_id = project_id.clone();
        note.repo_key = repo_key.clone();
        note.normalize();
        let key = statement(&note.statement);
        if !note.valid() || !seen.insert((note.scope.clone(), key.clone())) {
            continue;
        }
        let prior = existing
            .iter()
            .filter(|e| {
                e.applies(project_id.as_deref(), repo_key.as_deref())
                    && statement(&e.summary) == key
            })
            .count() as f64;
        let confidence = if note.explicit {
            0.75 + 0.05 * prior
        } else {
            0.45 + 0.15 * prior
        }
        .min(0.95);
        let conflict = existing.iter().any(|e| note.conflicts(e));
        if note.explicit && !conflict {
            let idx = existing.iter().position(|e| {
                note.matches(e) && e.scope == note.scope && statement(&e.summary) == key
            });
            let old = idx.map(|i| &existing[i]);
            if old.is_some_and(|e| e.locked_by_user) {
                continue;
            }
            let entry = note.entry(old, confidence, &now, "learned");
            entry.save(db)?;
            if let Some(i) = idx {
                existing[i] = entry;
            } else {
                existing.push(entry);
            }
        } else {
            op_insert_candidate(
                db,
                &json!({"id":Uuid::new_v4().to_string(),"threadId":thread_id,"projectId":note.project_id,"scope":note.scope,"category":note.category,"statement":note.statement,"quote":note.quote,"polarity":note.polarity,"confidence":confidence,"explicit":note.explicit,"status":if conflict{"conflict"}else{"pending"},"createdAt":now}),
            )?;
        }
    }
    match origin {
        Origin::Spool { spool_id } => {
            db.execute("DELETE FROM memory_capture_spool WHERE id=?", [spool_id])
                .map_err(sql_failed)?;
        }
        Origin::Thread { cursor, .. } => {
            op_set_thread_state(
                db,
                &json!({"threadId":thread_id,"cursor":cursor,"nextAttemptAt":null,"updatedAt":now}),
            )?;
        }
    }
    Ok(Value::Bool(true))
}
