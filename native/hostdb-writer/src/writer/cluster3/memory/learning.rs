use super::super::{op_insert_candidate, op_set_thread_state};
use super::{
    Connection, Entry, OpResult, Value, failed, is_ephemeral_code_inventory, is_home_project_id,
    is_low_signal_statement, is_near_duplicate, is_same_topic_reversal, json, meaningful_tokens,
    meaningful_tokens_from_norm, parse, scoped, sql_failed, statement,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use uuid::Uuid;

/// Hard ceiling per capture pass so a single verbose PR summary cannot dump
/// dozens of ephemeral notes into memory.
const MAX_OBSERVATIONS_PER_CAPTURE: usize = 5;
/// Ceiling on immediate active (`source='learned'`) promotions per capture
/// slice; additional observations stay staged as pending candidates for Dream.
const MAX_IMMEDIATE_PROMOTIONS_PER_CAPTURE: usize = 3;

/// Token matches either exactly or by simple stem prefix (`ship`/`ships`,
/// `release`/`releases`) for tokens of at least 4 chars.
fn token_matches_user(tok: &str, user_tokens: &std::collections::HashSet<String>) -> bool {
    user_tokens.contains(tok)
        || (tok.len() >= 4
            && user_tokens
                .iter()
                .any(|u| u.len() >= 4 && (u.starts_with(tok) || tok.starts_with(u.as_str()))))
}

/// True when an `explicit=true` observation genuinely traces back to the user's
/// own lines in the captured slice rather than an assistant summary or doc echo.
fn grounded_in_user_text(
    note: &Observation,
    user_norm: &str,
    user_tokens: &std::collections::HashSet<String>,
) -> bool {
    if user_norm.is_empty() {
        return false;
    }
    if let Some(quote) = note.quote.as_deref() {
        let quote_norm = statement(quote);
        if quote_norm.len() >= 8 && user_norm.contains(&quote_norm) {
            return true;
        }
        let quote_tokens = meaningful_tokens_from_norm(&quote_norm);
        if quote_tokens.len() >= 2 {
            let shared = quote_tokens
                .iter()
                .filter(|tok| token_matches_user(tok, user_tokens))
                .count();
            if shared >= 2 && shared * 100 >= quote_tokens.len() * 50 {
                return true;
            }
        }
    }
    let stmt_tokens = meaningful_tokens(&note.statement);
    if stmt_tokens.is_empty() {
        return false;
    }
    let shared = stmt_tokens
        .iter()
        .filter(|tok| token_matches_user(tok, user_tokens))
        .count();
    let min_shared = stmt_tokens.len().min(2);
    shared >= min_shared && shared * 100 >= stmt_tokens.len() * 40
}

pub(super) fn polarities_compatible(a: &str, b: &str) -> bool {
    a == b || (a != "negative" && b != "negative")
}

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
        let trimmed = self.statement.trim();
        !trimmed.is_empty()
            && !is_low_signal_statement(trimmed)
            && !is_ephemeral_code_inventory(trimmed)
            && (self.scope == "global"
                || (self.scope == "project"
                    && (self
                        .project_id
                        .as_deref()
                        .is_some_and(|id| !id.is_empty() && !is_home_project_id(id))
                        || self
                            .repo_key
                            .as_deref()
                            .is_some_and(|key| !key.trim().is_empty()))))
    }
    pub(super) fn matches(&self, e: &Entry) -> bool {
        e.applies(self.project_id.as_deref(), self.repo_key.as_deref()) && !e.archived
    }
    pub(super) fn conflicts(&self, e: &Entry) -> bool {
        if !self.matches(e)
            || polarities_compatible(&e.polarity, &self.polarity)
            || (!e.locked_by_user && e.confidence < 0.75)
        {
            return false;
        }
        let key = statement(&self.statement);
        let other = statement(&e.summary);
        if key == other {
            return true;
        }
        let other_topic = topic(&other);
        (!other_topic.is_empty() && other_topic == topic(&key))
            || is_same_topic_reversal(&e.summary, &self.statement)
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
    #[serde(default)]
    user_text: Option<String>,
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
        user_text,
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
          AND NOT EXISTS (SELECT 1 FROM scheduled_task_runs r WHERE r.thread_id=t.id)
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
    let mut pending_statements: Vec<(String, String)> = if observations.is_empty() {
        Vec::new()
    } else {
        let mut stmt = db
            .prepare_cached(
                "SELECT scope, statement FROM memory_candidates
                 WHERE status IN ('pending','conflict') AND (scope='global' OR project_id IS ?1)",
            )
            .map_err(sql_failed)?;
        let rows = stmt
            .query_map([project_id.as_deref()], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(sql_failed)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(sql_failed)?
    };
    let user_grounding = user_text.as_deref().map(|ut| {
        let norm = statement(ut);
        let tokens = meaningful_tokens_from_norm(&norm);
        (norm, tokens)
    });
    // Prefer direct user-stated rules first when trimming oversized model bursts.
    let mut ordered = observations;
    ordered.sort_by_key(|note| !note.explicit);
    let mut seen: Vec<(String, String, String)> = Vec::new();
    let mut accepted_count = 0usize;
    let mut immediate_promotions = 0usize;
    for mut note in ordered {
        if accepted_count >= MAX_OBSERVATIONS_PER_CAPTURE {
            break;
        }
        note.project_id = project_id.clone();
        note.repo_key = repo_key.clone();
        note.normalize();
        let key = statement(&note.statement);
        if !note.valid()
            || seen.iter().any(|(scope, pol, prior)| {
                *scope == note.scope
                    && polarities_compatible(pol, &note.polarity)
                    && is_near_duplicate(prior, &note.statement)
            })
        {
            continue;
        }
        seen.push((
            note.scope.clone(),
            note.polarity.clone(),
            note.statement.clone(),
        ));
        // Require user-turn grounding when `userText` is available so facts
        // harvested from Assistant summaries are staged for Dream instead of
        // jumping straight into active memory.
        if note.explicit
            && let Some((user_norm, user_tokens)) = &user_grounding
            && !grounded_in_user_text(&note, user_norm, user_tokens)
        {
            note.explicit = false;
        }
        let mut prior_count = 0usize;
        let mut matching_idx = None;
        let mut conflict = false;
        for (i, e) in existing.iter().enumerate() {
            if note.conflicts(e) {
                conflict = true;
            }
            if e.applies(project_id.as_deref(), repo_key.as_deref())
                && polarities_compatible(&e.polarity, &note.polarity)
                && is_near_duplicate(&e.summary, &note.statement)
            {
                prior_count += 1;
                if matching_idx.is_none() && note.matches(e) && e.scope == note.scope {
                    matching_idx = Some(i);
                }
            }
        }
        let prior = prior_count as f64;
        let confidence = if note.explicit {
            0.75 + 0.05 * prior
        } else {
            0.45 + 0.15 * prior
        }
        .min(0.95);
        if note.explicit && !conflict && immediate_promotions < MAX_IMMEDIATE_PROMOTIONS_PER_CAPTURE
        {
            let old = matching_idx.map(|i| &existing[i]);
            if old.is_some_and(|e| e.locked_by_user) {
                continue;
            }
            let entry = if let Some(prev) = old
                && statement(&prev.summary) != key
            {
                // Reinforce the existing wording instead of thrashing or duplicating it.
                let mut reinforced = prev.clone();
                reinforced.confidence = prev.confidence.max(confidence).min(0.90);
                reinforced.updated_at = now.clone();
                if reinforced.repo_key.is_none() {
                    reinforced.repo_key = note.repo_key.clone();
                }
                reinforced
            } else {
                note.entry(old, confidence, &now, "learned")
            };
            entry.save(db)?;
            if let Some(i) = matching_idx {
                existing[i] = entry;
            } else {
                existing.push(entry);
            }
            immediate_promotions += 1;
            accepted_count += 1;
        } else {
            if !conflict
                && (matching_idx.is_some()
                    || pending_statements.iter().any(|(scope, prior)| {
                        *scope == note.scope && is_near_duplicate(prior, &note.statement)
                    }))
            {
                continue;
            }
            op_insert_candidate(
                db,
                &json!({"id":Uuid::new_v4().to_string(),"threadId":thread_id,"projectId":note.project_id,"scope":note.scope,"category":note.category,"statement":note.statement,"quote":note.quote,"polarity":note.polarity,"confidence":confidence,"explicit":note.explicit,"status":if conflict{"conflict"}else{"pending"},"createdAt":now}),
            )?;
            if !conflict {
                pending_statements.push((note.scope.clone(), note.statement.clone()));
            }
            accepted_count += 1;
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
