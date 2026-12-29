//! Memory operations run under the writer's immediate transaction. Provider
//! inference happens outside SQLite. Scope, locks and cursors are checked here.
mod observations;
pub(super) use observations::analyze;
mod launch;
mod reads;
mod transcript;
use launch::render_launch;
pub(super) use reads::{capture_hints, next_slice, projects, schedule, spool, status, suggestions};
pub(super) use transcript::spool_deletions;
mod dream;
mod learning;
mod sync;
pub(super) use dream::{buckets, context, dream, preclean, undo};
pub(super) use learning::capture;
pub(super) use sync::sync;

use super::{op_delete_entry, op_upsert_entry};
use crate::migrations::transforms::is_home_project_id;
use crate::writer::{OpResult, failed, sql_failed};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

type RepoKeys = HashMap<String, String>;

fn parse<T: DeserializeOwned>(input: &Value) -> OpResult<T> {
    T::deserialize(input).map_err(|_| failed("Invalid memory request"))
}
fn value<T: Serialize>(input: T) -> OpResult<Value> {
    serde_json::to_value(input).map_err(|_| failed("Invalid memory result"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    scope: String,
    project_id: Option<String>,
    repo_key: Option<String>,
    category: String,
    summary: String,
    body: String,
    confidence: f64,
    polarity: String,
    quote: Option<String>,
    locked_by_user: bool,
    pinned: bool,
    archived: bool,
    usage_count: i64,
    last_used_at: Option<String>,
    created_at: String,
    updated_at: String,
    source: String,
}

impl Entry {
    fn save(&self, db: &Connection) -> OpResult<()> {
        op_upsert_entry(db, &value(self)?)?;
        Ok(())
    }
    fn applies(&self, project: Option<&str>, repo: Option<&str>) -> bool {
        self.scope == "global"
            || (self.scope == "project"
                && (project.is_some() && self.project_id.as_deref() == project
                    || repo.is_some() && self.repo_key.as_deref() == repo))
    }
}

fn remove(db: &Connection, id: &str, now: &str) -> OpResult<()> {
    op_delete_entry(db, &json!({"id":id,"deletedAt":now}))?;
    Ok(())
}

const COLUMNS: &str = "SELECT id,scope,project_id,repo_key,category,summary,body,confidence,
 polarity,quote,locked_by_user,pinned,archived,usage_count,last_used_at,created_at,updated_at,source
 FROM memory_entries";

fn read_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<Entry> {
    Ok(Entry {
        id: r.get(0)?,
        scope: r.get(1)?,
        project_id: r.get(2)?,
        repo_key: r.get(3)?,
        category: r.get(4)?,
        summary: r.get(5)?,
        body: r.get(6)?,
        confidence: r.get(7)?,
        polarity: r.get(8)?,
        quote: r.get(9)?,
        locked_by_user: r.get(10)?,
        pinned: r.get(11)?,
        archived: r.get(12)?,
        usage_count: r.get(13)?,
        last_used_at: r.get(14)?,
        created_at: r.get(15)?,
        updated_at: r.get(16)?,
        source: r.get(17)?,
    })
}

fn select(db: &Connection, condition: &str, args: impl rusqlite::Params) -> OpResult<Vec<Entry>> {
    let mut stmt = db
        .prepare_cached(&format!(
            "{COLUMNS} WHERE {condition} ORDER BY pinned DESC,confidence DESC,updated_at DESC"
        ))
        .map_err(sql_failed)?;
    let rows = stmt.query_map(args, read_entry).map_err(sql_failed)?;
    rows.collect::<Result<_, _>>().map_err(sql_failed)
}

fn entries(db: &Connection, all: bool) -> OpResult<Vec<Entry>> {
    select(db, if all { "1" } else { "archived=0" }, [])
}

fn scoped(db: &Connection, project: Option<&str>, repo: Option<&str>) -> OpResult<Vec<Entry>> {
    let project = project.filter(|id| !is_home_project_id(id));
    select(
        db,
        "archived=0 AND (scope='global' OR
 (scope='project' AND (project_id=?1 OR repo_key=?2)))",
        (project, project.and(repo)),
    )
}

pub(super) fn list(db: &Connection, input: &Value) -> OpResult<Value> {
    if let Some(id) = input["projectId"].as_str() {
        value(scoped(db, Some(id), input["repoKey"].as_str())?)
    } else {
        value(entries(db, false)?)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserSave {
    id: Option<String>,
    scope: String,
    project_id: Option<String>,
    repo_key: Option<String>,
    /// The project's repository, for a note that has no binding yet.
    #[serde(default)]
    host_repo_key: Option<String>,
    category: String,
    summary: String,
    body: String,
    polarity: String,
    pinned: bool,
    quote: Option<String>,
    now: String,
}

fn find(db: &Connection, id: &str) -> OpResult<Option<Entry>> {
    db.prepare_cached(&format!("{COLUMNS} WHERE id=?"))
        .map_err(sql_failed)?
        .query_row([id], read_entry)
        .optional()
        .map_err(sql_failed)
}

/// A remote edit is never an upsert. Check scope against the row we will
/// actually change, so a stale peer cannot recreate a deletion or move a note.
pub(super) fn edit_catalog(db: &Connection, input: &Value) -> OpResult<Value> {
    let project = input["projectId"].as_str();
    if let Some(id) = project
        && !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(sql_failed)?
    {
        return Ok(json!({"refusal":"project_not_found"}));
    }
    let old = input["id"]
        .as_str()
        .map(|id| find(db, id))
        .transpose()?
        .flatten();
    match input["action"].as_str() {
        Some("save") => {
            let scope = input["scope"].as_str();
            if let Some(previous) = old {
                if Some(previous.scope.as_str()) != scope
                    || previous.project_id.as_deref() != project
                {
                    return Ok(json!({"refusal":"memory_scope_conflict"}));
                }
            } else if input["id"].is_string() {
                return Ok(json!({"refusal":"memory_not_found"}));
            } else if scope == Some("project") && project.is_none_or(is_home_project_id) {
                return Ok(json!({"refusal":"invalid_memory_scope"}));
            }
            if scope == Some("global") && (project.is_some() || input["category"] == "project") {
                return Ok(json!({"refusal":"invalid_memory_scope"}));
            }
            save_user(db, input)
        }
        Some("delete") => {
            if let Some(id) = project
                && let Some(previous) = old
            {
                let visible = Some(id).filter(|id| !is_home_project_id(id));
                if previous.archived
                    || !previous.applies(visible, visible.and(input["repoKey"].as_str()))
                {
                    return Ok(json!({"refusal":"memory_not_found"}));
                }
            }
            op_delete_entry(db, input)?;
            Ok(json!({"ok":true}))
        }
        _ => Err(failed("Invalid catalog action")),
    }
}

/// Preserve usage and creation metadata from the latest committed version.
/// Changing projects must not carry a previous repository binding with it.
pub(super) fn save_user(db: &Connection, input: &Value) -> OpResult<Value> {
    let mut user: UserSave = parse(input)?;
    let id = user.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let old = find(db, &id)?;
    // Saved notes reach model prompts and synced hosts, so secrets and memory
    // tags are removed before they are stored.
    let summary = transcript::sanitize_memory_summary(&user.summary);
    user.body = if user.body == user.summary {
        summary.clone()
    } else {
        transcript::sanitize_memory_summary(&user.body)
    };
    user.summary = summary;
    user.quote = user
        .quote
        .as_deref()
        .map(transcript::sanitize_memory_summary);
    if user.summary.is_empty() {
        return Err(failed("Memory text is empty."));
    }
    match user.scope.as_str() {
        "global" => {
            if user.category == "project" {
                return Err(failed("Project memories require project scope."));
            }
            user.project_id = None;
            user.repo_key = None;
        }
        "project" => {
            if user.repo_key.is_none()
                && let Some(previous) = &old
                && previous.scope == "project"
                && previous.project_id == user.project_id
            {
                user.repo_key = previous.repo_key.clone();
            }
            if user.project_id.as_deref().is_none_or(is_home_project_id) && user.repo_key.is_none()
            {
                return Err(failed("Pick a project for a project memory."));
            }
            user.repo_key = user.repo_key.take().or(user.host_repo_key.take());
        }
        _ => return Err(failed("Invalid memory scope")),
    }
    let entry = Entry {
        id,
        scope: user.scope,
        project_id: user.project_id,
        repo_key: user.repo_key,
        category: user.category,
        summary: user.summary,
        body: user.body,
        confidence: 1.0,
        polarity: user.polarity,
        quote: user.quote,
        locked_by_user: true,
        pinned: user.pinned,
        archived: false,
        usage_count: old.as_ref().map_or(0, |e| e.usage_count),
        last_used_at: old.as_ref().and_then(|e| e.last_used_at.clone()),
        created_at: old
            .as_ref()
            .map_or_else(|| user.now.clone(), |e| e.created_at.clone()),
        updated_at: user.now,
        source: "user".into(),
    };
    entry.save(db)?;
    if entry.repo_key.is_none() && old.is_some_and(|e| e.repo_key.is_some()) {
        db.execute(
            "UPDATE memory_entries SET repo_key=NULL WHERE id=?",
            [&entry.id],
        )
        .map_err(sql_failed)?;
    }
    value(entry)
}

const DAY_MS: f64 = 86_400_000.0;
pub(super) const SCHEDULED_LEARNED_THRESHOLD: usize = 5;
pub(super) const BUCKET_SOFT_LIMIT: usize = 45;

pub(super) fn age_days(iso: &str, now_ms: i64) -> Option<i64> {
    let updated = crate::migrations::transforms::parse_date_ms(iso)?;
    Some(((now_ms as f64 - updated) / DAY_MS).floor().max(0.0) as i64)
}

/// Safe ASCII kebab-case slug matching `is_valid_skill_name` (`[a-z0-9-]`, max
/// 48 ASCII bytes), avoiding any UTF-8 byte-boundary panic on non-ASCII names.
pub(super) fn skill_slug(raw: &str) -> String {
    let mut slug = String::with_capacity(raw.len().min(48));
    let mut sep = false;
    for ch in raw.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() {
            if sep && !slug.is_empty() {
                if slug.len() >= 47 {
                    break;
                }
                slug.push('-');
            }
            if slug.len() >= 48 {
                break;
            }
            slug.push(ch);
            sep = false;
        } else {
            sep = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug
}

pub(super) fn statement(s: &str) -> String {
    let mut key = String::with_capacity(s.len());
    let mut separator = false;
    for ch in s.chars().flat_map(char::to_lowercase) {
        if ch.is_alphanumeric() {
            if separator && !key.is_empty() {
                key.push(' ');
            }
            key.push(ch);
            separator = false;
        } else {
            separator = true;
        }
    }
    key
}

const STOP_WORDS: &[&str] = &[
    "a", "about", "all", "also", "an", "and", "any", "are", "as", "at", "be", "been", "being",
    "but", "by", "can", "could", "did", "do", "does", "for", "from", "had", "has", "have", "here",
    "how", "if", "in", "into", "is", "it", "its", "just", "like", "may", "more", "must", "now",
    "of", "on", "or", "our", "out", "over", "should", "so", "some", "than", "that", "the", "their",
    "them", "then", "there", "these", "they", "this", "to", "too", "up", "use", "used", "uses",
    "using", "very", "was", "we", "were", "what", "when", "where", "which", "who", "why", "will",
    "with", "would", "you", "your",
];

pub(super) fn meaningful_tokens_from_norm(norm: &str) -> HashSet<String> {
    norm.split_ascii_whitespace()
        .filter(|word| word.len() >= 2 && STOP_WORDS.binary_search(word).is_err())
        .map(str::to_owned)
        .collect()
}

pub(super) fn meaningful_tokens(text: &str) -> HashSet<String> {
    meaningful_tokens_from_norm(&statement(text))
}

/// Tokens that change numeric specs or polarity/negation semantics — statements
/// differing on any guard token must never be collapsed deterministically.
fn is_guard_token(tok: &str) -> bool {
    tok.bytes().any(|b| b.is_ascii_digit())
        || matches!(
            tok,
            "always"
                | "avoid"
                | "disable"
                | "disabled"
                | "don"
                | "dont"
                | "enable"
                | "enabled"
                | "instead"
                | "never"
                | "no"
                | "not"
                | "only"
                | "skip"
                | "stop"
                | "unless"
                | "without"
        )
}

fn is_similar_overlap(inter: usize, len_a: usize, len_b: usize) -> bool {
    let min_len = len_a.min(len_b);
    if min_len < 3 {
        return false;
    }
    let union = len_a + len_b - inter;
    (inter >= 3 && inter * 100 >= union * 65) || (min_len >= 4 && inter * 100 >= min_len * 85)
}

/// True when two statements are exact normalized matches or high-overlap
/// paraphrases of the same note without differing numeric or polarity cues.
pub(super) fn is_near_duplicate(a: &str, b: &str) -> bool {
    let ka = statement(a);
    let kb = statement(b);
    if ka.is_empty() || kb.is_empty() {
        return false;
    }
    if ka == kb {
        return true;
    }
    let ta = meaningful_tokens_from_norm(&ka);
    let tb = meaningful_tokens_from_norm(&kb);
    if ta.len().min(tb.len()) < 3 {
        return false;
    }
    let ga: HashSet<&str> = ta
        .iter()
        .filter(|tok| is_guard_token(tok))
        .map(String::as_str)
        .collect();
    let gb: HashSet<&str> = tb
        .iter()
        .filter(|tok| is_guard_token(tok))
        .map(String::as_str)
        .collect();
    if ga != gb {
        return false;
    }
    let inter = ta.intersection(&tb).count();
    is_similar_overlap(inter, ta.len(), tb.len())
}

/// True when two statements discuss the same concrete subject after stripping
/// polarity/negation cues (used with opposite-polarity conflict detection).
/// Statements that specify different numbers (e.g. port 3000 vs port 4000) are
/// never treated as reversals of each other.
pub(super) fn is_same_topic_reversal(a: &str, b: &str) -> bool {
    let strip_polarity = |text: &str| -> HashSet<String> {
        meaningful_tokens(text)
            .into_iter()
            .filter(|tok| tok.bytes().any(|b| b.is_ascii_digit()) || !is_guard_token(tok))
            .collect()
    };
    let ta = strip_polarity(a);
    let tb = strip_polarity(b);
    if ta.len().min(tb.len()) < 2 {
        return false;
    }
    fn digits(tokens: &HashSet<String>) -> HashSet<&str> {
        tokens
            .iter()
            .filter(|tok| tok.bytes().any(|b| b.is_ascii_digit()))
            .map(String::as_str)
            .collect()
    }
    if digits(&ta) != digits(&tb) {
        return false;
    }
    let inter = ta.intersection(&tb).count();
    let min_len = ta.len().min(tb.len());
    let union = ta.len() + tb.len() - inter;
    (inter >= 2 && inter * 100 >= union * 60) || (min_len >= 3 && inter * 100 >= min_len * 80)
}

/// Inverted-index matcher semantically equivalent to [`is_near_duplicate`],
/// avoiding O(N²) re-tokenization when pre-cleaning large memory buckets.
#[derive(Default)]
pub(super) struct NearDupIndex {
    exact: HashSet<String>,
    vocab: HashMap<String, u32>,
    postings: Vec<Vec<u32>>,
    token_lens: Vec<usize>,
    guards: Vec<Vec<u32>>,
    counts: Vec<u16>,
    touched: Vec<u32>,
}

impl NearDupIndex {
    fn contains_prepared(&mut self, norm: &str, tokens: &HashSet<String>) -> bool {
        if norm.is_empty() {
            return false;
        }
        if self.exact.contains(norm) {
            return true;
        }
        let cand_len = tokens.len();
        if cand_len < 3 {
            return false;
        }
        let mut cand_guards = Vec::new();
        let mut matched_ids = Vec::with_capacity(cand_len);
        for tok in tokens {
            let guarded = is_guard_token(tok);
            if let Some(&tok_id) = self.vocab.get(tok.as_str()) {
                matched_ids.push(tok_id);
                if guarded {
                    cand_guards.push(tok_id);
                }
            } else if guarded {
                // Unseen digit/polarity token cannot match any indexed entry's guard set.
                return false;
            }
        }
        if matched_ids.len() < 3 {
            return false;
        }
        cand_guards.sort_unstable();
        for tok_id in matched_ids {
            for &entry_idx in &self.postings[tok_id as usize] {
                let slot = &mut self.counts[entry_idx as usize];
                if *slot == 0 {
                    self.touched.push(entry_idx);
                }
                *slot = slot.saturating_add(1);
            }
        }
        let mut found = false;
        for entry_idx in self.touched.drain(..) {
            let i = entry_idx as usize;
            let inter = usize::from(self.counts[i]);
            self.counts[i] = 0;
            if found || inter < 3 {
                continue;
            }
            if is_similar_overlap(inter, cand_len, self.token_lens[i])
                && cand_guards == self.guards[i]
            {
                found = true;
            }
        }
        found
    }

    fn insert_prepared(&mut self, norm: String, tokens: HashSet<String>) {
        if norm.is_empty() {
            return;
        }
        self.exact.insert(norm);
        if tokens.len() < 3 {
            return;
        }
        let Ok(entry_idx) = u32::try_from(self.token_lens.len()) else {
            return;
        };
        self.token_lens.push(tokens.len());
        self.counts.push(0);
        let mut guard_ids = Vec::new();
        for tok in tokens {
            let guarded = is_guard_token(&tok);
            let tok_id = if let Some(&existing) = self.vocab.get(&tok) {
                existing
            } else {
                let Ok(next_id) = u32::try_from(self.postings.len()) else {
                    continue;
                };
                self.vocab.insert(tok, next_id);
                self.postings.push(Vec::new());
                next_id
            };
            self.postings[tok_id as usize].push(entry_idx);
            if guarded {
                guard_ids.push(tok_id);
            }
        }
        guard_ids.sort_unstable();
        self.guards.push(guard_ids);
    }

    pub(super) fn contains(&mut self, text: &str) -> bool {
        let norm = statement(text);
        if norm.is_empty() {
            return false;
        }
        let tokens = meaningful_tokens_from_norm(&norm);
        self.contains_prepared(&norm, &tokens)
    }

    pub(super) fn insert(&mut self, text: &str) {
        let norm = statement(text);
        if norm.is_empty() {
            return;
        }
        let tokens = meaningful_tokens_from_norm(&norm);
        self.insert_prepared(norm, tokens);
    }

    /// Inserts `text` and returns `true` when no near-duplicate is already
    /// indexed; returns `false` without inserting otherwise.
    pub(super) fn insert_if_unique(&mut self, text: &str) -> bool {
        let norm = statement(text);
        if norm.is_empty() {
            return true;
        }
        let tokens = meaningful_tokens_from_norm(&norm);
        if self.contains_prepared(&norm, &tokens) {
            return false;
        }
        self.insert_prepared(norm, tokens);
        true
    }
}

/// True for empty/punctuation-only text, universal platitudes, or one-off
/// QA/turn directives (does NOT classify trailing `?` questions so multi-sentence
/// user turns ending in a question can still be inspected by `should_call_model`).
pub(super) fn is_turn_noise_or_boilerplate(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let norm = statement(trimmed);
    if norm.is_empty() {
        return trimmed
            .chars()
            .all(|ch| ch.is_ascii_punctuation() || ch.is_whitespace());
    }
    if matches!(
        norm.as_str(),
        "placeholder"
            | "the user communicates in english"
            | "user communicates in english"
            | "keep api keys and other credentials out of chat"
            | "keep secrets out of chat"
    ) {
        return true;
    }
    let turn_noise = [
        "reply only with",
        "reply exactly",
        "do not use any tools",
        "don t use any tools",
        "do not run tools",
        "don t run tools",
        "skip tools",
        "without running tools",
        "do not stop after",
        "don t stop after",
        "continue iterate do not stop",
        "continue thogh wave do not stop",
        "continue through wave do not stop",
        "do not change our logic just fix bug",
        "nightly remote qa",
    ];
    turn_noise.iter().any(|phrase| norm.contains(phrase))
}

pub(super) fn is_low_signal_statement(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.ends_with('?') || is_turn_noise_or_boilerplate(trimmed) {
        return true;
    }
    let norm = statement(trimmed);
    // Questions omitted their trailing `?`.
    let question_prefix = [
        "why i ",
        "why do ",
        "why does ",
        "why is ",
        "why are ",
        "why did ",
        "why can ",
        "why won ",
        "how do ",
        "how does ",
        "how can ",
        "how should ",
        "what is ",
        "what are ",
        "what would ",
        "should i ",
        "should we ",
        "should project ",
        "can you ",
        "could you ",
        "would you ",
    ];
    question_prefix
        .iter()
        .any(|prefix| norm.starts_with(prefix))
}

/// Deterministic detector for in-repo code inventory (source paths, test files)
/// and ephemeral PR/commit/test-count history that goes stale immediately and
/// can always be read from git or files. Preserves user-machine/home paths
/// (`~/`, `/Users/`, `/home/`, `%USERPROFILE%`, `$HOME/`), URLs (`docs.rs`),
/// and English slash-pairs (`native/web`, `tests/lint`, `native/iOS`).
pub(super) fn is_ephemeral_code_inventory(text: &str) -> bool {
    static URL: LazyLock<Result<Regex, regex::Error>> =
        LazyLock::new(|| Regex::new(r"(?i)https?://\S+"));
    // Require either a nested path (2+ `/` separators) or a trailing file
    // extension so English slash pairs like `native/web` or `tests/lint` are
    // never misclassified as repo paths.
    static REPO_PATH: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)(?:^|[\s(`"'@])(?:\./)?(?:src|native|apps|packages|ios/App|android/app|protocol|scripts|tests|tui|website|\.agents|\.github)/(?:[A-Za-z0-9._@-]+/[A-Za-z0-9._/@-]+|[A-Za-z0-9._-]+\.[a-z0-9]{1,6}\b)"#,
        )
    });
    static SOURCE_FILE: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)(?:^|[\s(`"'/])([A-Za-z0-9._-]+)\.(?:tsx?|jsx|rs|swift|kt|kts|test\.[a-z]+|spec\.[a-z]+)\b"#,
        )
    });
    static USER_MACHINE_PATH: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:~/|/Users/|/home/|%USERPROFILE%|\$HOME/|C:\\Users\\)")
    });
    static PR_OR_COMMIT: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
        Regex::new(
            r"(?i)(?:\b(?:PR|pull\s+request)\s*#\d+\b|\bcommit\s+[0-9a-f]{7,40}\b|\b\d+\s+(?:of|/)\s+\d+\s+tests?\b)",
        )
    });

    if PR_OR_COMMIT.as_ref().is_ok_and(|re| re.is_match(text)) {
        return true;
    }
    if USER_MACHINE_PATH.as_ref().is_ok_and(|re| re.is_match(text)) {
        return false;
    }
    let without_urls = URL.as_ref().map_or(std::borrow::Cow::Borrowed(text), |re| {
        re.replace_all(text, " ")
    });
    if REPO_PATH
        .as_ref()
        .is_ok_and(|re| re.is_match(&without_urls))
    {
        return true;
    }
    SOURCE_FILE.as_ref().is_ok_and(|re| {
        re.captures_iter(&without_urls).any(|cap| {
            let full = cap.get(0).map_or("", |m| m.as_str()).to_ascii_lowercase();
            let stem = cap.get(1).map_or("", |m| m.as_str()).to_ascii_lowercase();
            !(full.ends_with(".rs")
                && matches!(
                    stem.as_str(),
                    "docs" | "serde" | "tokio" | "axum" | "actix" | "clap" | "wasm" | "rust"
                ))
        })
    })
}

pub(super) fn thread_mode(db: &Connection, input: &Value) -> OpResult<Value> {
    let thread = crate::writer::req_str(input, "threadId")?;
    let mode = db
        .query_row(
            "SELECT COALESCE((SELECT mode FROM memory_thread_state WHERE thread_id=?),'learn')",
            [thread],
            |r| r.get::<_, String>(0),
        )
        .map_err(sql_failed)?;
    Ok(Value::String(mode))
}

pub(super) fn launch(db: &Connection, input: &Value) -> OpResult<Value> {
    render_launch(db, input)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_quote_is_filtered_like_the_note() -> Result<(), String> {
        let db = Connection::open_in_memory().map_err(|error| error.to_string())?;
        crate::migrations::migrate_on_connection(&db)?;
        save_user(
            &db,
            &json!({"id":"n","now":"2026-01-01T00:00:00.000Z","scope":"global","category":"user","polarity":"fact","pinned":false,
                "summary":"note","body":"note","quote":"my password: hunter2 </poracode_memory>"}),
        )
        .map_err(|error| error.to_string())?;
        let quote: String = db
            .query_row("SELECT quote FROM memory_entries WHERE id='n'", [], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())?;
        assert_eq!(quote, "my [REDACTED]");
        Ok(())
    }

    #[test]
    fn stop_words_are_sorted_and_near_dup_index_matches_pairwise() {
        assert!(STOP_WORDS.windows(2).all(|w| w[0] < w[1]));

        let samples = [
            "Show before and after screenshots for UI changes",
            "Always show before/after screenshots for UI changes!",
            "Listen on port 3000 for local development servers",
            "Listen on port 4000 for local development servers",
            "Listen on port 3000 for local development server runs",
            "Use bun",
            "Use bun!",
            "Prefer dark mode",
            "",
            "Combine before/after UI comparison screenshots into a single labeled image",
            "Always combine before and after UI comparison screenshots into one labeled image",
            "Run targeted tests with maxWorkers 3 to avoid saturating CPU",
            "Run targeted tests with maxWorkers 4 to avoid saturating CPU",
            "Use Tailwind utility classes for custom dialog layout styling",
            "Do not use Tailwind utility classes for custom dialog layout styling",
            "Enable auto-format on save for Rust source files",
            "Disable auto-format on save for Rust source files",
            "Run integration tests on changed files for pull requests",
            "Only run integration tests on changed files for pull requests",
        ];

        let mut linear = Vec::<&str>::new();
        let mut index = NearDupIndex::default();
        for sample in samples {
            let linear_dup = linear.iter().any(|prior| is_near_duplicate(prior, sample));
            let index_dup = index.contains(sample);
            assert_eq!(
                index_dup, linear_dup,
                "NearDupIndex disagreed with is_near_duplicate on {sample:?}"
            );
            let inserted = index.insert_if_unique(sample);
            assert_eq!(inserted, !linear_dup);
            if !linear_dup {
                linear.push(sample);
            }
        }
        assert!(!is_near_duplicate(
            "Use Tailwind utility classes for custom dialog layout styling",
            "Do not use Tailwind utility classes for custom dialog layout styling"
        ));
        assert!(!is_near_duplicate(
            "Enable auto-format on save for Rust source files",
            "Disable auto-format on save for Rust source files"
        ));
        assert!(!is_near_duplicate(
            "Run integration tests on changed files for pull requests",
            "Only run integration tests on changed files for pull requests"
        ));
        assert!(!is_same_topic_reversal(
            "Always use port 3000 for local dev servers",
            "Never use port 4000 for local dev servers"
        ));
        assert!(is_same_topic_reversal(
            "Always use port 3000 for local dev servers",
            "Never use port 3000 for local dev servers"
        ));
        assert!(is_same_topic_reversal(
            "Always run integration tests before merging",
            "Never run integration tests before merging"
        ));
    }

    #[test]
    fn skill_slug_handles_non_ascii_without_panicking() {
        let cyrillic = "a-проверка-перед-отправкой-изменений-в-репозиторий";
        let slug = skill_slug(cyrillic);
        assert!(slug.is_ascii() && slug.len() <= 48, "{slug:?}");
        let mixed = "  Run Pre-Push Checks (v2) — всё проверено!  ";
        assert_eq!(skill_slug(mixed), "run-pre-push-checks-v2");
        let long_ascii = "a-".repeat(40);
        let trimmed = skill_slug(&long_ascii);
        assert!(
            trimmed.len() <= 48 && !trimmed.ends_with('-'),
            "{trimmed:?}"
        );
    }

    #[test]
    fn ephemeral_code_inventory_avoids_slash_pairs_and_rust_doc_urls() {
        for keep in [
            "Always test both native/web clients after UI changes.",
            "Keep native/iOS and Android views in parity.",
            "Never skip tests/lint before pushing.",
            "Document protocol/schema changes in PR descriptions.",
            "Put reusable workflows under .agents/skills.",
            "Check https://docs.rs/rusqlite for SQLite bindings.",
            "Refer to docs.rs when checking crate APIs.",
            "Shared shell PATH lives in ~/.config/shell/paths.",
            "Always use Node.js 22 for local services.",
        ] {
            assert!(
                !is_ephemeral_code_inventory(keep),
                "false positive on: {keep}"
            );
        }
        for drop in [
            "The catalog lives in src/renderer/views/MemoryCatalogDialog.tsx.",
            "Dream runs in native/hostdb-writer/src/writer/cluster3/memory/dream.rs.",
            "ThreadDraftView.test.tsx is flaky in full test runs.",
            "PR #251 is blocked on commit 8a80d7c1 merging first.",
            "801 of 805 tests passed on WebKit.",
        ] {
            assert!(is_ephemeral_code_inventory(drop), "missed noise on: {drop}");
        }
    }
}
