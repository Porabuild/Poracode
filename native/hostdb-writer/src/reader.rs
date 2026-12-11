//! Read operations served by the Rust writer (`read_bounded_transcript`,
//! `read_projects`, `read_threads`, `read_threads_page`, `read_tray_snapshot`,
//! `read_state_keys`, `read_schedules`, `read_thread_runtime_cursor`,
//! `read_completed_turns`, `read_context_usage`, `read_token_usage`,
//! `read_project_notes`, `read_prompt_index`, `read_schedule_runs`,
//! `read_thread_runtime_items`, `read_thread_runtime_items_after`,
//! `read_thread_runtime_item`, `read_latest_thread_goal`,
//! `read_thread_conversation_page`, `read_legacy_thread_catalog`).
//!
//! Bounded transcript reads price every item from stored lengths (payload JSON
//! plus assembled stream head and retained tail), walk the thread newest-first,
//! and materialize only the contiguous slice whose formatted-text estimate fits
//! `maxChars`. A multi-megabyte transcript never crosses the child-process
//! boundary and never lands in the host's Node heap. Returned rows use the
//! persisted wire shape (`id`, `type`, `state`, `parentItemId`, `payload`,
//! `streams`) the renderer expects from `formatTranscriptItems`, in
//! chronological (oldest-first) order.
//!
//! The catalog/state/tray/schedule reads mirror the TypeScript row mappers in
//! `src/host/db/rowMappers.ts`, `projectsThreads.ts`, `schedules.ts`, and
//! `databaseRpc.ts`. They select only the columns each projection needs and
//! preserve the TypeScript list order (`sort_order ASC, rowid ASC` for
//! projects/threads, `created_at ASC` for schedules) and the JS truthiness
//! rules for optional fields (an empty string is absent).

use std::collections::{BTreeMap, HashMap};

use base64::Engine as _;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Map, Value};

use crate::js_json::json_string;
use crate::writer::{OpResult, failed, req_str, sql_failed};

/// Fixed per-item allowance for the formatted row label, separators, and the
/// elision notice when a stream's middle was dropped.
const ITEM_OVERHEAD_CHARS: i64 = 96;

const CANDIDATE_SQL: &str = "SELECT i.item_id, i.position, i.type, i.state, i.parent_item_id, \
     length(COALESCE(i.payload, '')), length(COALESCE(i.streams, '')), \
     COALESCE((SELECT SUM(h.head_chars) FROM thread_runtime_item_stream_heads h \
               WHERE h.thread_id = i.thread_id AND h.item_id = i.item_id), 0), \
     COALESCE((SELECT SUM(length(c.text)) FROM thread_runtime_item_stream_chunks c \
               WHERE c.thread_id = i.thread_id AND c.item_id = i.item_id), 0) \
     FROM thread_runtime_items i \
     WHERE i.thread_id = ? \
     ORDER BY i.position DESC \
     LIMIT ?";

/// Indexed metadata plus estimated text size for one candidate row. No text
/// column is selected here: only the rows that fit the budget are loaded.
struct Candidate {
    item_id: String,
    position: i64,
    item_type: String,
    state: String,
    parent_item_id: Option<String>,
    payload_chars: i64,
    seed_chars: i64,
    head_chars: i64,
    tail_chars: i64,
}

impl Candidate {
    /// Rough formatted cost: payload text, the effective stream head (indexed
    /// head blocks replace the legacy seed), the retained tail, and overhead.
    fn cost(&self) -> i64 {
        let stream_chars = if self.head_chars > 0 {
            self.head_chars
        } else {
            self.seed_chars
        };
        self.payload_chars + stream_chars + self.tail_chars + ITEM_OVERHEAD_CHARS
    }
}

fn required_chars(params: &Value, key: &str) -> OpResult<i64> {
    params
        .get(key)
        .and_then(Value::as_i64)
        .filter(|value| *value >= 0)
        .ok_or_else(|| failed(format!("params.{key} must be a non-negative integer")))
}

/// Read the newest transcript slice whose estimated formatted size fits
/// `maxChars`, capped at `maxItems` rows. The slice is returned in
/// chronological order; items older than the slice are dropped, not trimmed.
pub fn op_read_bounded_transcript(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let max_chars = required_chars(params, "maxChars")?;
    let max_items = match params.get("maxItems") {
        None | Some(Value::Null) => None,
        Some(_) => Some(required_chars(params, "maxItems")?),
    };

    let total_items: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_runtime_items WHERE thread_id = ?",
            [thread_id.as_str()],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;

    if total_items == 0 || max_items == Some(0) {
        return Ok(serde_json::json!({
            "items": [],
            "totalItems": total_items,
            "truncated": total_items > 0,
            "totalChars": 0,
        }));
    }

    let limit = max_items.unwrap_or(-1);
    let mut stmt = conn.prepare(CANDIDATE_SQL).map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params![thread_id.as_str(), limit], |row| {
            Ok(Candidate {
                item_id: row.get(0)?,
                position: row.get(1)?,
                item_type: row.get(2)?,
                state: row.get(3)?,
                parent_item_id: row.get(4)?,
                payload_chars: row.get(5)?,
                seed_chars: row.get(6)?,
                head_chars: row.get(7)?,
                tail_chars: row.get(8)?,
            })
        })
        .map_err(sql_failed)?;

    // Newest first: keep the tail until the next item would cross the budget.
    let mut selected: Vec<Candidate> = Vec::new();
    let mut used: i64 = 0;
    for row in mapped {
        let candidate = row.map_err(sql_failed)?;
        let cost = candidate.cost();
        if used.saturating_add(cost) > max_chars {
            break;
        }
        used += cost;
        selected.push(candidate);
    }
    drop(stmt);

    // Reverse the newest-first selection back into thread order and load only
    // the chosen rows' text.
    selected.reverse();
    selected.sort_by_key(|candidate| candidate.position);
    let mut items = Vec::with_capacity(selected.len());
    for candidate in &selected {
        let (payload_raw, streams_raw): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT payload, streams FROM thread_runtime_items \
                 WHERE thread_id = ? AND item_id = ?",
                params![thread_id.as_str(), candidate.item_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(sql_failed)?;
        let streams =
            assemble_streams(conn, &thread_id, &candidate.item_id, streams_raw.as_deref())?;
        let mut item = Map::new();
        item.insert("id".into(), Value::String(candidate.item_id.clone()));
        item.insert("type".into(), Value::String(candidate.item_type.clone()));
        item.insert("state".into(), Value::String(candidate.state.clone()));
        if let Some(parent) = &candidate.parent_item_id {
            item.insert("parentItemId".into(), Value::String(parent.clone()));
        }
        if let Some(raw) = payload_raw
            && let Ok(payload) = serde_json::from_str::<Value>(&raw)
        {
            item.insert("payload".into(), payload);
        }
        item.insert("streams".into(), Value::Object(streams));
        items.push(Value::Object(item));
    }

    Ok(serde_json::json!({
        "items": items,
        "totalItems": total_items,
        "truncated": (selected.len() as i64) < total_items,
        "totalChars": used,
    }))
}

/// Elision marker shared with the TypeScript retention policy; it is stored
/// history content, so the wording is a compatibility contract.
fn elision_notice(elided_chars: i64) -> String {
    format!("[... poracode elided {elided_chars} characters of earlier output ...]")
}

/// Drop a trailing partial line so the notice can start on its own line.
/// Text without a line break is kept whole.
fn without_trailing_partial_line(text: &str) -> &str {
    if text.is_empty() || text.ends_with('\n') {
        return text;
    }
    match text.rfind('\n') {
        Some(index) => &text[..=index],
        None => text,
    }
}

/// Drop a leading partial line so retained output resumes at a line start.
fn without_leading_partial_line(text: &str) -> &str {
    if text.is_empty() {
        return text;
    }
    match text.find('\n') {
        Some(index) => &text[index + 1..],
        None => text,
    }
}

fn join_with_elision(head: &str, tail: &str, elided_chars: i64) -> String {
    if elided_chars <= 0 {
        return format!("{head}{tail}");
    }
    let aligned_head = without_trailing_partial_line(head);
    let aligned_tail = without_leading_partial_line(tail);
    let lead = if aligned_head.is_empty() || aligned_head.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    format!(
        "{aligned_head}{lead}{}\n{aligned_tail}",
        elision_notice(elided_chars)
    )
}

/// Rebuild one item's streams from the legacy seed JSON, the indexed head
/// blocks (UTF-16LE), and the retained tail chunks. Mirrors
/// `assembleItemStreams` in `src/host/db/runtimeStreamStore.ts`.
fn assemble_streams(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    seed_raw: Option<&str>,
) -> OpResult<Map<String, Value>> {
    let seed: Map<String, Value> = seed_raw
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();

    let mut heads: Vec<(i64, String, i64)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT head_id, stream_key, seed_chars FROM thread_runtime_item_stream_heads \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream_order",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            heads.push(row.map_err(sql_failed)?);
        }
    }
    let mut result: Map<String, Value> = Map::new();
    if heads.is_empty() {
        return Ok(seed);
    }

    let mut head_texts: HashMap<String, String> = HashMap::new();
    for (head_id, stream_key, seed_chars) in &heads {
        let stream: String = serde_json::from_str(stream_key)
            .ok()
            .and_then(|value: Value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| stream_key.clone());
        let visible_seed = if *seed_chars > 0 {
            seed.get(&stream)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        } else {
            String::new()
        };
        let mut units: Vec<u16> = visible_seed.encode_utf16().collect();
        let mut stmt = conn
            .prepare(
                "SELECT data FROM thread_runtime_item_stream_head_blocks \
                 WHERE head_id = ? ORDER BY seq",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map([head_id], |row| row.get::<_, Vec<u8>>(0))
            .map_err(sql_failed)?;
        for row in mapped {
            let data = row.map_err(sql_failed)?;
            units.extend(
                data.chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
            );
        }
        head_texts.insert(stream, String::from_utf16_lossy(&units));
    }

    let mut elided: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, elided_chars FROM thread_runtime_item_stream_state \
                 WHERE thread_id = ? AND item_id = ?",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, chars) = row.map_err(sql_failed)?;
            elided.insert(stream, chars);
        }
    }

    let mut tail_texts: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, text FROM thread_runtime_item_stream_chunks \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream, seq",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, text) = row.map_err(sql_failed)?;
            tail_texts.entry(stream).or_default().push_str(&text);
        }
    }

    let mut streams: Vec<&String> = Vec::new();
    for key in head_texts.keys() {
        if !streams.contains(&key) {
            streams.push(key);
        }
    }
    for key in tail_texts.keys() {
        if !streams.contains(&key) {
            streams.push(key);
        }
    }
    for key in elided.keys() {
        if !streams.contains(&key) {
            streams.push(key);
        }
    }
    for stream in streams {
        let head = head_texts.get(stream).cloned().unwrap_or_default();
        let tail = tail_texts.get(stream).cloned().unwrap_or_default();
        let elided_chars = elided.get(stream).copied().unwrap_or(0);
        result.insert(
            stream.clone(),
            Value::String(join_with_elision(&head, &tail, elided_chars)),
        );
    }
    Ok(result)
}

// ── Core catalog/state reads ─────────────────────────────────────────

/// JS truthiness for a stored string: only the empty string is falsy.
fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

fn text_or_null(value: Option<String>) -> Value {
    value.map_or(Value::Null, Value::String)
}

fn parse_json_column(raw: Option<String>, column: &str) -> OpResult<Option<Value>> {
    let Some(text) = non_empty(raw) else {
        return Ok(None);
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| failed(format!("{column} is not valid JSON: {error}")))
}

fn required_json_column(raw: &str, column: &str) -> OpResult<Value> {
    serde_json::from_str(raw)
        .map_err(|error| failed(format!("{column} is not valid JSON: {error}")))
}

/// Whether the stored value is the recognized v1 selection-binding record.
/// Mirrors `isRecognizedSelectionBinding` in `src/shared/selectionBinding.ts`
/// closely enough for the read projection: strict keys, literal
/// version/kind, owner shape, nonempty model, and a nonempty carrier map with
/// exact value types.
fn is_recognized_selection_binding(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    if record.len() != 5
        || record.get("version").and_then(Value::as_i64) != Some(1)
        || record.get("kind").and_then(Value::as_str) != Some("family-member")
    {
        return false;
    }
    let Some(owner) = record.get("owner").and_then(Value::as_object) else {
        return false;
    };
    if owner.keys().any(|key| {
        !matches!(
            key.as_str(),
            "agentKind" | "agentInstanceId" | "presentationMode"
        )
    }) {
        return false;
    }
    let Some(agent_kind) = owner.get("agentKind").and_then(Value::as_str) else {
        return false;
    };
    if agent_kind.is_empty() {
        return false;
    }
    match owner.get("agentInstanceId") {
        None => {}
        Some(Value::String(id)) if !id.is_empty() => {}
        _ => return false,
    }
    match owner.get("presentationMode").and_then(Value::as_str) {
        Some("terminal" | "gui") => {}
        _ => return false,
    }
    let Some(model) = record.get("model").and_then(Value::as_str) else {
        return false;
    };
    if model.is_empty() {
        return false;
    }
    let Some(inert) = record.get("inertValues").and_then(Value::as_object) else {
        return false;
    };
    if inert.is_empty() {
        return false;
    }
    inert.iter().all(|(axis, value)| match axis.as_str() {
        "effort" | "contextSize" => value.is_string(),
        "fast" | "thinking" => value.is_boolean(),
        _ => false,
    })
}

/// `projectPersistedSelectionBinding`: remove only an unrecognized stamp.
fn project_selection_binding(mut value: Value) -> Value {
    if let Some(record) = value.as_object_mut() {
        let unrecognized = record
            .get("selectionBinding")
            .is_some_and(|binding| !is_recognized_selection_binding(binding));
        if unrecognized {
            let _ = record.remove("selectionBinding");
        }
    }
    value
}

/// `readPluginOverrides`: malformed or empty overrides are inert, never fatal.
fn plugin_overrides_value(raw: Option<String>) -> Option<Value> {
    let parsed: Value = serde_json::from_str(&non_empty(raw)?).ok()?;
    let overrides = parsed.as_object()?;
    if overrides.is_empty()
        || overrides
            .iter()
            .any(|(name, enabled)| name.is_empty() || !enabled.is_boolean())
    {
        return None;
    }
    Some(parsed)
}

const PROJECT_SELECT: &str = "SELECT id, name, icon, location_kind, location_path, \
     location_distro, location_linux_path, location_unc_path, last_draft_config, scripts, \
     search_settings, worktree_location, mcp_servers, gh_account, worktree_base_branch, \
     pinned_branches, plugin_overrides, workspace_id, disabled, created_at \
     FROM projects ORDER BY sort_order ASC, rowid ASC";

struct ProjectRow {
    id: String,
    name: String,
    icon: Option<String>,
    location_kind: String,
    location_path: Option<String>,
    location_distro: Option<String>,
    location_linux_path: Option<String>,
    location_unc_path: Option<String>,
    last_draft_config: Option<String>,
    scripts: Option<String>,
    search_settings: Option<String>,
    worktree_location: Option<String>,
    mcp_servers: Option<String>,
    gh_account: Option<String>,
    worktree_base_branch: Option<String>,
    pinned_branches: Option<String>,
    plugin_overrides: Option<String>,
    workspace_id: Option<String>,
    disabled: i64,
    created_at: String,
}

fn read_project_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRow> {
    Ok(ProjectRow {
        id: row.get(0)?,
        name: row.get(1)?,
        icon: row.get(2)?,
        location_kind: row.get(3)?,
        location_path: row.get(4)?,
        location_distro: row.get(5)?,
        location_linux_path: row.get(6)?,
        location_unc_path: row.get(7)?,
        last_draft_config: row.get(8)?,
        scripts: row.get(9)?,
        search_settings: row.get(10)?,
        worktree_location: row.get(11)?,
        mcp_servers: row.get(12)?,
        gh_account: row.get(13)?,
        worktree_base_branch: row.get(14)?,
        pinned_branches: row.get(15)?,
        plugin_overrides: row.get(16)?,
        workspace_id: row.get(17)?,
        disabled: row.get(18)?,
        created_at: row.get(19)?,
    })
}

fn project_value(row: ProjectRow) -> OpResult<Value> {
    let mut project = Map::new();
    project.insert("id".into(), Value::String(row.id));
    project.insert("name".into(), Value::String(row.name));
    if let Some(icon) = non_empty(row.icon) {
        project.insert("icon".into(), Value::String(icon));
    }
    let mut location = Map::new();
    match row.location_kind.as_str() {
        "wsl" => {
            location.insert("kind".into(), Value::String("wsl".into()));
            location.insert("distro".into(), text_or_null(row.location_distro));
            location.insert("linuxPath".into(), text_or_null(row.location_linux_path));
            location.insert("uncPath".into(), text_or_null(row.location_unc_path));
        }
        "posix" => {
            location.insert("kind".into(), Value::String("posix".into()));
            location.insert("path".into(), text_or_null(row.location_path));
        }
        // The TypeScript mapper treats every other persisted kind as Windows.
        _ => {
            location.insert("kind".into(), Value::String("windows".into()));
            location.insert("path".into(), text_or_null(row.location_path));
        }
    }
    project.insert("location".into(), Value::Object(location));
    if let Some(value) = parse_json_column(row.last_draft_config, "projects.last_draft_config")? {
        project.insert("lastDraftConfig".into(), project_selection_binding(value));
    }
    if let Some(value) = parse_json_column(row.scripts, "projects.scripts")? {
        project.insert("scripts".into(), value);
    }
    if let Some(value) = parse_json_column(row.search_settings, "projects.search_settings")? {
        project.insert("searchSettings".into(), value);
    }
    if let Some(value) = parse_json_column(row.worktree_location, "projects.worktree_location")? {
        project.insert("worktreeLocation".into(), value);
    }
    if let Some(value) = parse_json_column(row.mcp_servers, "projects.mcp_servers")? {
        project.insert("mcpServers".into(), value);
    }
    if let Some(value) = parse_json_column(row.gh_account, "projects.gh_account")? {
        project.insert("ghAccount".into(), value);
    }
    if let Some(branch) = non_empty(row.worktree_base_branch) {
        project.insert("worktreeBaseBranch".into(), Value::String(branch));
    }
    if let Some(value) = parse_json_column(row.pinned_branches, "projects.pinned_branches")? {
        project.insert("pinnedBranches".into(), value);
    }
    if let Some(value) = plugin_overrides_value(row.plugin_overrides) {
        project.insert("pluginOverrides".into(), value);
    }
    if let Some(workspace_id) = non_empty(row.workspace_id) {
        project.insert("workspaceId".into(), Value::String(workspace_id));
    }
    if row.disabled != 0 {
        project.insert("disabled".into(), Value::Bool(true));
    }
    project.insert("createdAt".into(), Value::String(row.created_at));
    Ok(Value::Object(project))
}

/// Full project catalog, ordered exactly like `dbGetProjects`.
pub fn op_read_projects(conn: &Connection, _params: &Value) -> OpResult<Value> {
    let mut stmt = conn.prepare(PROJECT_SELECT).map_err(sql_failed)?;
    let rows = stmt.query_map([], read_project_row).map_err(sql_failed)?;
    let mut projects = Vec::new();
    for row in rows {
        projects.push(project_value(row.map_err(sql_failed)?)?);
    }
    Ok(Value::Array(projects))
}

const THREAD_COLUMNS: &str = "id, project_id, additional_directories, \
     workspace_grant_revision, workspace_id, title, agent_kind, agent_instance_id, config, \
     status, attention, error_message, thread_status_source, can_resume_with_config, \
     session_ref, worktree_path, worktree_branch, pr_number, group_id, group_name, \
     parent_thread_id, forked_from, archived, archived_at, done, done_at, starred, \
     presentation_mode, created_at, updated_at, active_turn_started_at, last_turn_started_at, \
     last_turn_ended_at, interrupted_turn";

const MAX_WORKSPACE_DIRECTORY_ENTRIES: usize = 16;

struct ThreadRow {
    id: String,
    project_id: String,
    additional_directories: String,
    workspace_grant_revision: i64,
    workspace_id: Option<String>,
    title: String,
    agent_kind: String,
    agent_instance_id: Option<String>,
    config: String,
    status: String,
    attention: String,
    error_message: Option<String>,
    thread_status_source: Option<String>,
    can_resume_with_config: i64,
    session_ref: Option<String>,
    worktree_path: Option<String>,
    worktree_branch: Option<String>,
    pr_number: Option<i64>,
    group_id: Option<String>,
    group_name: Option<String>,
    parent_thread_id: Option<String>,
    forked_from: Option<String>,
    archived: i64,
    archived_at: Option<String>,
    done: i64,
    done_at: Option<String>,
    starred: i64,
    presentation_mode: String,
    created_at: String,
    updated_at: String,
    active_turn_started_at: Option<String>,
    last_turn_started_at: Option<String>,
    last_turn_ended_at: Option<String>,
    interrupted_turn: Option<String>,
}

fn read_thread_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadRow> {
    Ok(ThreadRow {
        id: row.get(0)?,
        project_id: row.get(1)?,
        additional_directories: row.get(2)?,
        workspace_grant_revision: row.get(3)?,
        workspace_id: row.get(4)?,
        title: row.get(5)?,
        agent_kind: row.get(6)?,
        agent_instance_id: row.get(7)?,
        config: row.get(8)?,
        status: row.get(9)?,
        attention: row.get(10)?,
        error_message: row.get(11)?,
        thread_status_source: row.get(12)?,
        can_resume_with_config: row.get(13)?,
        session_ref: row.get(14)?,
        worktree_path: row.get(15)?,
        worktree_branch: row.get(16)?,
        pr_number: row.get(17)?,
        group_id: row.get(18)?,
        group_name: row.get(19)?,
        parent_thread_id: row.get(20)?,
        forked_from: row.get(21)?,
        archived: row.get(22)?,
        archived_at: row.get(23)?,
        done: row.get(24)?,
        done_at: row.get(25)?,
        starred: row.get(26)?,
        presentation_mode: row.get(27)?,
        created_at: row.get(28)?,
        updated_at: row.get(29)?,
        active_turn_started_at: row.get(30)?,
        last_turn_started_at: row.get(31)?,
        last_turn_ended_at: row.get(32)?,
        interrupted_turn: row.get(33)?,
    })
}

fn insert_non_empty(map: &mut Map<String, Value>, key: &str, value: Option<String>) {
    if let Some(text) = non_empty(value) {
        map.insert(key.to_string(), Value::String(text));
    }
}

fn thread_value(row: ThreadRow) -> OpResult<Value> {
    if !(0..=9_007_199_254_740_991).contains(&row.workspace_grant_revision) {
        return Err(failed(
            "threads.workspace_grant_revision is outside the safe integer range",
        ));
    }
    let directories = required_json_column(
        &row.additional_directories,
        "threads.additional_directories",
    )?;
    let Some(directory_list) = directories.as_array() else {
        return Err(failed("threads.additional_directories must be an array"));
    };
    if directory_list.len() > MAX_WORKSPACE_DIRECTORY_ENTRIES {
        return Err(failed(
            "threads.additional_directories exceeds the entry limit",
        ));
    }
    let config = project_selection_binding(required_json_column(&row.config, "threads.config")?);

    let mut thread = Map::new();
    thread.insert("id".into(), Value::String(row.id));
    thread.insert("projectId".into(), Value::String(row.project_id));
    thread.insert("additionalDirectories".into(), directories);
    thread.insert(
        "workspaceGrantRevision".into(),
        Value::from(row.workspace_grant_revision),
    );
    insert_non_empty(&mut thread, "workspaceId", row.workspace_id);
    thread.insert("title".into(), Value::String(row.title));
    thread.insert("agentKind".into(), Value::String(row.agent_kind));
    insert_non_empty(&mut thread, "agentInstanceId", row.agent_instance_id);
    thread.insert("config".into(), config);
    thread.insert("status".into(), Value::String(row.status.clone()));
    thread.insert("attention".into(), Value::String(row.attention));
    if row.status == "error" {
        insert_non_empty(&mut thread, "errorMessage", row.error_message);
    }
    insert_non_empty(&mut thread, "threadStatusSource", row.thread_status_source);
    thread.insert(
        "canResumeWithConfig".into(),
        Value::Bool(row.can_resume_with_config == 1),
    );
    if let Some(value) = parse_json_column(row.session_ref, "threads.session_ref")? {
        thread.insert("sessionRef".into(), value);
    }
    insert_non_empty(&mut thread, "worktreePath", row.worktree_path);
    insert_non_empty(&mut thread, "worktreeBranch", row.worktree_branch);
    if let Some(number) = row.pr_number {
        thread.insert("prNumber".into(), Value::from(number));
    }
    insert_non_empty(&mut thread, "groupId", row.group_id);
    insert_non_empty(&mut thread, "groupName", row.group_name);
    insert_non_empty(&mut thread, "parentThreadId", row.parent_thread_id);
    if let Some(value) = parse_json_column(row.forked_from, "threads.forked_from")? {
        thread.insert("forkedFrom".into(), value);
    }
    thread.insert("archived".into(), Value::Bool(row.archived == 1));
    insert_non_empty(&mut thread, "archivedAt", row.archived_at);
    thread.insert("done".into(), Value::Bool(row.done == 1));
    insert_non_empty(&mut thread, "doneAt", row.done_at);
    thread.insert("starred".into(), Value::Bool(row.starred == 1));
    thread.insert(
        "presentationMode".into(),
        Value::String(if row.presentation_mode == "gui" {
            "gui".into()
        } else {
            "terminal".into()
        }),
    );
    thread.insert("createdAt".into(), Value::String(row.created_at));
    thread.insert("updatedAt".into(), Value::String(row.updated_at));
    insert_non_empty(
        &mut thread,
        "activeTurnStartedAt",
        row.active_turn_started_at,
    );
    insert_non_empty(&mut thread, "lastTurnStartedAt", row.last_turn_started_at);
    insert_non_empty(&mut thread, "lastTurnEndedAt", row.last_turn_ended_at);
    match row.interrupted_turn {
        Some(value) if value == "error" || value == "restart" => {
            thread.insert("interruptedTurn".into(), Value::String(value));
        }
        _ => {}
    }
    Ok(Value::Object(thread))
}

/// Full thread catalog, ordered exactly like `dbGetThreads`.
pub fn op_read_threads(conn: &Connection, _params: &Value) -> OpResult<Value> {
    let sql = format!("SELECT {THREAD_COLUMNS} FROM threads ORDER BY sort_order ASC, rowid ASC");
    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let rows = stmt.query_map([], read_thread_row).map_err(sql_failed)?;
    let mut threads = Vec::new();
    for row in rows {
        threads.push(thread_value(row.map_err(sql_failed)?)?);
    }
    Ok(Value::Array(threads))
}

/// The desktop tray's narrow projection: two project fields and the eight
/// thread fields `dbGetTraySnapshot` exposes.
pub fn op_read_tray_snapshot(conn: &Connection, _params: &Value) -> OpResult<Value> {
    let mut projects_stmt = conn
        .prepare("SELECT id, name FROM projects ORDER BY sort_order ASC, rowid ASC")
        .map_err(sql_failed)?;
    let project_rows = projects_stmt
        .query_map([], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
            }))
        })
        .map_err(sql_failed)?;
    let mut projects = Vec::new();
    for row in project_rows {
        projects.push(row.map_err(sql_failed)?);
    }

    let mut threads_stmt = conn
        .prepare(
            "SELECT id, project_id, title, status, updated_at, archived, done, worktree_branch \
             FROM threads ORDER BY sort_order ASC, rowid ASC",
        )
        .map_err(sql_failed)?;
    let thread_rows = threads_stmt
        .query_map([], |row| {
            let mut thread = Map::new();
            thread.insert("id".into(), Value::String(row.get(0)?));
            thread.insert("projectId".into(), Value::String(row.get(1)?));
            thread.insert("title".into(), Value::String(row.get(2)?));
            thread.insert("status".into(), Value::String(row.get(3)?));
            thread.insert("updatedAt".into(), Value::String(row.get(4)?));
            thread.insert("archived".into(), Value::Bool(row.get::<_, i64>(5)? == 1));
            thread.insert("done".into(), Value::Bool(row.get::<_, i64>(6)? == 1));
            let branch: Option<String> = row.get(7)?;
            if let Some(branch) = non_empty(branch) {
                thread.insert("worktreeBranch".into(), Value::String(branch));
            }
            Ok(Value::Object(thread))
        })
        .map_err(sql_failed)?;
    let mut threads = Vec::new();
    for row in thread_rows {
        threads.push(row.map_err(sql_failed)?);
    }

    Ok(serde_json::json!({
        "projects": projects,
        "threads": threads,
    }))
}

/// Multi-key `app_state` read: `{ "keys": ["a", "b"] }` returns
/// `{ "a": "value", "b": null }` in request order. The single-key
/// `dbGetState` projection selects `state[key] ?? null`.
pub fn op_read_state_keys(conn: &Connection, params: &Value) -> OpResult<Value> {
    let keys = params
        .get("keys")
        .and_then(Value::as_array)
        .ok_or_else(|| failed("params.keys must be an array of strings"))?;
    let mut stmt = conn
        .prepare("SELECT value FROM app_state WHERE key = ?")
        .map_err(sql_failed)?;
    let mut values = Map::new();
    for key in keys {
        let key = key
            .as_str()
            .ok_or_else(|| failed("params.keys must contain only strings"))?;
        let value: Option<String> = stmt
            .query_row([key], |row| row.get(0))
            .optional()
            .map_err(sql_failed)?;
        values.insert(key.to_string(), text_or_null(value));
    }
    Ok(Value::Object(values))
}

/// The default automation `resolveScheduleAutomation(undefined)` returns.
fn default_schedule_automation() -> Value {
    serde_json::json!({
        "version": 1,
        "mode": {"kind": "new-thread"},
        "maxRuntimeSeconds": 3600,
        "maxIterations": Value::Null,
        "stopOnError": false,
        "misfirePolicy": "coalesce",
        "retryPolicy": {"kind": "none"},
        "completionPolicy": {"kind": "none"},
    })
}

const SCHEDULE_SELECT: &str = "SELECT id, name, prompt, agent_kind, config, recurrence, \
     automation, iteration_count, enabled, project_id, next_run_at, last_run_at, \
     last_completed_at, last_status, last_result, last_error, created_at, updated_at \
     FROM scheduled_tasks ORDER BY created_at ASC";

struct ScheduleRow {
    id: String,
    name: String,
    prompt: String,
    agent_kind: String,
    config: String,
    recurrence: String,
    automation: Option<String>,
    iteration_count: i64,
    enabled: i64,
    project_id: Option<String>,
    next_run_at: Option<String>,
    last_run_at: Option<String>,
    last_completed_at: Option<String>,
    last_status: String,
    last_result: Option<String>,
    last_error: Option<String>,
    created_at: String,
    updated_at: String,
}

fn read_schedule_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduleRow> {
    Ok(ScheduleRow {
        id: row.get(0)?,
        name: row.get(1)?,
        prompt: row.get(2)?,
        agent_kind: row.get(3)?,
        config: row.get(4)?,
        recurrence: row.get(5)?,
        automation: row.get(6)?,
        iteration_count: row.get(7)?,
        enabled: row.get(8)?,
        project_id: row.get(9)?,
        next_run_at: row.get(10)?,
        last_run_at: row.get(11)?,
        last_completed_at: row.get(12)?,
        last_status: row.get(13)?,
        last_result: row.get(14)?,
        last_error: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
    })
}

fn schedule_value(row: ScheduleRow) -> OpResult<Value> {
    let config =
        project_selection_binding(required_json_column(&row.config, "scheduled_tasks.config")?);
    let recurrence = normalize_schedule_recurrence(required_json_column(
        &row.recurrence,
        "scheduled_tasks.recurrence",
    )?);
    let automation = match parse_json_column(row.automation, "scheduled_tasks.automation")? {
        Some(value) => value,
        None => default_schedule_automation(),
    };
    let mut schedule = Map::new();
    schedule.insert("id".into(), Value::String(row.id));
    schedule.insert("name".into(), Value::String(row.name));
    schedule.insert("prompt".into(), Value::String(row.prompt));
    schedule.insert("agentKind".into(), Value::String(row.agent_kind));
    schedule.insert("config".into(), config);
    schedule.insert("recurrence".into(), recurrence);
    schedule.insert("automation".into(), automation);
    schedule.insert("iterationCount".into(), Value::from(row.iteration_count));
    schedule.insert("enabled".into(), Value::Bool(row.enabled == 1));
    schedule.insert("projectId".into(), text_or_null(row.project_id));
    schedule.insert("nextRunAt".into(), text_or_null(row.next_run_at));
    schedule.insert("lastRunAt".into(), text_or_null(row.last_run_at));
    schedule.insert(
        "lastCompletedAt".into(),
        text_or_null(row.last_completed_at),
    );
    schedule.insert("lastStatus".into(), Value::String(row.last_status));
    schedule.insert("lastResult".into(), text_or_null(row.last_result));
    schedule.insert("lastError".into(), text_or_null(row.last_error));
    schedule.insert("createdAt".into(), Value::String(row.created_at));
    schedule.insert("updatedAt".into(), Value::String(row.updated_at));
    Ok(Value::Object(schedule))
}

/// Match the TypeScript recurrence schema's trim: a weekly/cron `timeZone`
/// loses surrounding whitespace, and an empty/whitespace-only value is absent.
fn normalize_schedule_recurrence(mut recurrence: Value) -> Value {
    let Some(record) = recurrence.as_object_mut() else {
        return recurrence;
    };
    if !matches!(
        record.get("kind").and_then(Value::as_str),
        Some("weekly" | "cron")
    ) {
        return recurrence;
    }
    if let Some(Value::String(zone)) = record.get("timeZone").cloned() {
        let trimmed = zone.trim();
        if trimmed.is_empty() {
            record.remove("timeZone");
        } else if trimmed != zone {
            record.insert("timeZone".into(), Value::String(trimmed.to_string()));
        }
    }
    recurrence
}

/// All schedules, ordered exactly like `dbGetSchedules`.
pub fn op_read_schedules(conn: &Connection, _params: &Value) -> OpResult<Value> {
    let mut stmt = conn.prepare(SCHEDULE_SELECT).map_err(sql_failed)?;
    let rows = stmt.query_map([], read_schedule_row).map_err(sql_failed)?;
    let mut schedules = Vec::new();
    for row in rows {
        schedules.push(schedule_value(row.map_err(sql_failed)?)?);
    }
    Ok(Value::Array(schedules))
}

// ── Thread metadata, notes, prompt index, and schedule-run reads ─────

const DEFAULT_SCHEDULE_RUN_LIMIT: i64 = 20;
const PROMPT_INDEX_MAX_PROMPTS: i64 = 2_000;
const PROMPT_INDEX_TEXT_LENGTH: i64 = 300;

fn optional_non_negative_int(params: &Value, key: &str, default: i64) -> OpResult<i64> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_i64()
            .filter(|number| *number >= 0)
            .ok_or_else(|| failed(format!("params.{key} must be a non-negative integer"))),
    }
}

/// `dbReadThreadRuntimeItemCursor`: the committed prefix's highest position, or
/// -1 before the first item.
pub fn op_read_thread_runtime_cursor(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let position: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(position), -1) FROM thread_runtime_items WHERE thread_id = ?",
            [thread_id.as_str()],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    Ok(Value::from(position))
}

/// `dbGetThreadCompletedTurns`: one timing row per completed turn in `idx`
/// order. `anchorItemId` is null, never absent.
pub fn op_read_completed_turns(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let mut stmt = conn
        .prepare(
            "SELECT started_at, ended_at, anchor_item_id FROM thread_completed_turns \
             WHERE thread_id = ? ORDER BY idx ASC",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([thread_id.as_str()], |row| {
            Ok(Value::Object(Map::from_iter([
                ("startedAt".to_string(), Value::String(row.get(0)?)),
                ("endedAt".to_string(), Value::String(row.get(1)?)),
                ("anchorItemId".to_string(), text_or_null(row.get(2)?)),
            ])))
        })
        .map_err(sql_failed)?;
    let mut turns = Vec::new();
    for row in rows {
        turns.push(row.map_err(sql_failed)?);
    }
    Ok(Value::Array(turns))
}

/// `dbGetThreadContextUsage`: the stored JSON object, or null when the row is
/// absent or the stored text does not parse to a JS object/array.
pub fn op_read_context_usage(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT usage FROM thread_context_usage WHERE thread_id = ?",
            [thread_id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    Ok(match raw {
        Some(text) => match serde_json::from_str::<Value>(&text) {
            Ok(value) if value.is_object() || value.is_array() => value,
            _ => Value::Null,
        },
        None => Value::Null,
    })
}

/// `dbGetThreadTokenUsage`: per-member ledger totals ordered by
/// `member, provider, model`; null when the thread has no ledger rows.
pub fn op_read_token_usage(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let mut stmt = conn
        .prepare(
            "SELECT member, provider, model, input, output, cache_read, cache_write, total, \
             cost_usd, priced_total FROM thread_token_usage WHERE thread_id = ? \
             ORDER BY member, provider, model",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([thread_id.as_str()], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, i64>(7)?,
                row.get::<_, f64>(8)?,
                row.get::<_, i64>(9)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut members = Vec::new();
    for row in rows {
        let (
            member,
            provider,
            model,
            input,
            output,
            cache_read,
            cache_write,
            total,
            cost_usd,
            priced_total,
        ) = row.map_err(sql_failed)?;
        let mut entry = Map::new();
        entry.insert("member".into(), Value::String(member));
        entry.insert("provider".into(), Value::String(provider));
        if !model.is_empty() {
            entry.insert("model".into(), Value::String(model));
        }
        entry.insert(
            "tokens".into(),
            serde_json::json!({
                "input": input,
                "output": output,
                "cacheRead": cache_read,
                "cacheWrite": cache_write,
            }),
        );
        entry.insert("total".into(), Value::from(total));
        entry.insert("costUsd".into(), Value::from(cost_usd));
        entry.insert("pricedTotal".into(), Value::from(priced_total));
        members.push(Value::Object(entry));
    }
    if members.is_empty() {
        return Ok(Value::Null);
    }
    Ok(serde_json::json!({"version": 1, "members": members}))
}

/// `dbGetProjectNotes`: the parsed doc/todos plus the SHA-256 revision over
/// the raw stored tuple, matching `rowRevision` byte-for-byte.
pub fn op_read_project_notes(conn: &Connection, params: &Value) -> OpResult<Value> {
    let project_id = req_str(params, "projectId")?;
    let row: Option<(Option<String>, Option<String>, String, Option<String>)> = conn
        .query_row(
            "SELECT doc, todos, updated_at, revision FROM project_notes WHERE project_id = ?",
            [project_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((doc_raw, todos_raw, updated_at, revision)) = row else {
        return Ok(Value::Null);
    };
    let doc = match doc_raw.as_deref().filter(|text| !text.is_empty()) {
        Some(text) => serde_json::from_str::<Value>(text).unwrap_or(Value::Null),
        None => Value::Null,
    };
    let todos = match todos_raw.as_deref().filter(|text| !text.is_empty()) {
        Some(text) => match serde_json::from_str::<Value>(text) {
            Ok(Value::Array(items)) => Value::Array(items),
            _ => Value::Array(Vec::new()),
        },
        None => Value::Array(Vec::new()),
    };
    let revision_input = json_string(&Value::Array(vec![
        revision.map_or(Value::Null, Value::String),
        Value::String(updated_at.clone()),
        doc_raw.map_or(Value::Null, Value::String),
        todos_raw.map_or(Value::Null, Value::String),
    ]));
    let revision = crate::migrations::transforms::sha256_hex(revision_input.as_bytes());
    Ok(serde_json::json!({
        "projectId": project_id,
        "doc": doc,
        "todos": todos,
        "updatedAt": updated_at,
        "revision": revision,
    }))
}

/// `dbReadThreadPromptIndex`: the newest top-level user prompts, oldest-first
/// among the returned window, with the same SQLite preview assembly.
pub fn op_read_prompt_index(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let max_prompts = optional_non_negative_int(params, "maxPrompts", PROMPT_INDEX_MAX_PROMPTS)?;
    let limit = max_prompts
        .checked_add(1)
        .ok_or_else(|| failed("params.maxPrompts is too large"))?;
    let mut stmt = conn.prepare(PROMPT_INDEX_SQL).map_err(sql_failed)?;
    let rows = stmt
        .query_map(
            params![
                PROMPT_INDEX_TEXT_LENGTH,
                PROMPT_INDEX_TEXT_LENGTH,
                PROMPT_INDEX_TEXT_LENGTH,
                PROMPT_INDEX_TEXT_LENGTH,
                PROMPT_INDEX_TEXT_LENGTH,
                thread_id,
                limit
            ],
            |row| {
                Ok(serde_json::json!({
                    "itemId": row.get::<_, String>(0)?,
                    "position": row.get::<_, i64>(1)?,
                    "text": row.get::<_, String>(2)?,
                }))
            },
        )
        .map_err(sql_failed)?;
    let mut prompts = Vec::new();
    for row in rows {
        prompts.push(row.map_err(sql_failed)?);
    }
    let truncated = prompts.len() as i64 > max_prompts;
    prompts.truncate(usize::try_from(max_prompts).unwrap_or(usize::MAX));
    prompts.reverse();
    Ok(serde_json::json!({"prompts": prompts, "truncated": truncated}))
}

const PROMPT_INDEX_SQL: &str = r#"SELECT item_id, position,
  COALESCE((
    SELECT CASE
      WHEN trim(preview.text, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8232, 8233, 8239, 8287, 12288, 65279)) = ''
        THEN COALESCE(preview.attachment, '')
      ELSE preview.text END
    FROM (
      SELECT
        substr(COALESCE(group_concat(
          CASE json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].kind')
            WHEN 'text' THEN substr(COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].text'), ''), 1, ?)
            WHEN 'skill' THEN CASE
              WHEN COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].pluginName'), '') <> ''
                THEN '@' || json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].pluginName')
              ELSE COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].invocation'), '') END
            WHEN 'mcp' THEN '@' || COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].name'), '')
            WHEN 'thread' THEN '@' || CASE
              WHEN COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].title'), '') <> '' THEN json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].title')
              ELSE COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].threadId'), '') END
            WHEN 'diff_comment' THEN substr(
              'Review comment on ' || COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].path'), '')
              || ':' || CASE WHEN json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].side') = 'old' THEN '-' ELSE '+' END
              || COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].lineNumber'), '')
              || ' (' || CASE WHEN json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].staged') THEN 'staged' ELSE 'unstaged' END
              || '):' || char(10)
              || trim(COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].body'), ''), char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8232, 8233, 8239, 8287, 12288, 65279)), 1, ?)
            WHEN 'file' THEN CASE
              WHEN json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].source') = 'attachment' THEN ''
              ELSE substr(COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || block.key || '].path'), ''), 1, ?) END
            ELSE ''
          END, '' ORDER BY block.key), ''), 1, ?) AS text,
        (SELECT substr(display, 1, ?)
         FROM (
           SELECT CASE
             WHEN json_extract(thread_runtime_items.payload, '$.content[' || attachment.key || '].name') IS NOT NULL
               THEN json_extract(thread_runtime_items.payload, '$.content[' || attachment.key || '].name')
             ELSE replace(
               replace(COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || attachment.key || '].path'), ''), '\', '/'),
               rtrim(
                 replace(COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || attachment.key || '].path'), ''), '\', '/'),
                 replace(replace(COALESCE(json_extract(thread_runtime_items.payload, '$.content[' || attachment.key || '].path'), ''), '\', '/'), '/', ' ')),
               '')
           END AS display
           FROM json_each(thread_runtime_items.payload, '$.content') AS attachment
           WHERE json_type(thread_runtime_items.payload, '$.content') = 'array'
             AND json_extract(thread_runtime_items.payload, '$.content[' || attachment.key || '].kind') IN ('image', 'file')
             AND json_extract(thread_runtime_items.payload, '$.content[' || attachment.key || '].source') = 'attachment'
           ORDER BY attachment.key
         )
         WHERE display <> ''
         LIMIT 1) AS attachment
      FROM json_each(thread_runtime_items.payload, '$.content') AS block
      WHERE json_type(thread_runtime_items.payload, '$.content') = 'array'
    ) AS preview
  ), '') AS text
FROM thread_runtime_items
WHERE thread_id = ? AND type = 'user_message' AND parent_item_id IS NULL
  AND json_valid(payload)
  AND COALESCE(json_extract(payload, '$.automatic'), 0) <> 1
ORDER BY position DESC
LIMIT ?"#;

const SCHEDULE_RUN_SELECT: &str = "SELECT id, schedule_id, thread_id, scheduled_for, trigger, \
     attempt, iteration, started_at, completed_at, status, summary, error, result, \
     automation_snapshot, unread, archived_at FROM scheduled_task_runs \
     WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?";

struct ScheduleRunRow {
    id: String,
    schedule_id: String,
    thread_id: String,
    scheduled_for: Option<String>,
    trigger: Option<String>,
    attempt: Option<i64>,
    iteration: Option<i64>,
    started_at: String,
    completed_at: Option<String>,
    status: String,
    summary: Option<String>,
    error: Option<String>,
    result: Option<String>,
    automation_snapshot: Option<String>,
    unread: i64,
    archived_at: Option<String>,
}

fn read_schedule_run_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduleRunRow> {
    Ok(ScheduleRunRow {
        id: row.get(0)?,
        schedule_id: row.get(1)?,
        thread_id: row.get(2)?,
        scheduled_for: row.get(3)?,
        trigger: row.get(4)?,
        attempt: row.get(5)?,
        iteration: row.get(6)?,
        started_at: row.get(7)?,
        completed_at: row.get(8)?,
        status: row.get(9)?,
        summary: row.get(10)?,
        error: row.get(11)?,
        result: row.get(12)?,
        automation_snapshot: row.get(13)?,
        unread: row.get(14)?,
        archived_at: row.get(15)?,
    })
}

fn schedule_run_value(row: ScheduleRunRow) -> OpResult<Value> {
    let scheduled_for = non_empty(row.scheduled_for).unwrap_or_else(|| row.started_at.clone());
    let trigger = row.trigger.unwrap_or_else(|| "scheduled".to_string());
    let attempt = row.attempt.unwrap_or(1);
    let iteration = row.iteration.unwrap_or(1);
    let result = match parse_json_column(row.result, "scheduled_task_runs.result")? {
        None => Value::Null,
        Some(value) => {
            let Some(mut result) = value.as_object().cloned() else {
                return Err(failed("scheduled_task_runs.result must be an object"));
            };
            // The ledger columns win over the persisted copy.
            result.insert("unread".into(), Value::Bool(row.unread == 1));
            result.insert("archivedAt".into(), text_or_null(row.archived_at));
            Value::Object(result)
        }
    };
    let automation_snapshot = match parse_json_column(
        row.automation_snapshot,
        "scheduled_task_runs.automation_snapshot",
    )? {
        Some(value) if value.is_object() => value,
        Some(_) => {
            return Err(failed(
                "scheduled_task_runs.automation_snapshot must be an object",
            ));
        }
        None => default_schedule_automation(),
    };
    let mut run = Map::new();
    run.insert("id".into(), Value::String(row.id));
    run.insert("scheduleId".into(), Value::String(row.schedule_id));
    run.insert("threadId".into(), Value::String(row.thread_id));
    run.insert("scheduledFor".into(), Value::String(scheduled_for));
    run.insert("trigger".into(), Value::String(trigger));
    run.insert("attempt".into(), Value::from(attempt));
    run.insert("iteration".into(), Value::from(iteration));
    run.insert("startedAt".into(), Value::String(row.started_at));
    run.insert("completedAt".into(), text_or_null(row.completed_at));
    run.insert("status".into(), Value::String(row.status));
    run.insert("summary".into(), text_or_null(row.summary));
    run.insert("error".into(), text_or_null(row.error));
    run.insert("result".into(), result);
    run.insert("automationSnapshot".into(), automation_snapshot);
    Ok(Value::Object(run))
}

/// `dbListScheduleRuns`: one schedule's run history, newest first, capped by
/// `limit` (20 by default).
pub fn op_read_schedule_runs(conn: &Connection, params: &Value) -> OpResult<Value> {
    let schedule_id = req_str(params, "scheduleId")?;
    let limit = optional_non_negative_int(params, "limit", DEFAULT_SCHEDULE_RUN_LIMIT)?;
    let mut stmt = conn.prepare(SCHEDULE_RUN_SELECT).map_err(sql_failed)?;
    let rows = stmt
        .query_map(params![schedule_id, limit], read_schedule_run_row)
        .map_err(sql_failed)?;
    let mut runs = Vec::new();
    for row in rows {
        runs.push(schedule_run_value(row.map_err(sql_failed)?)?);
    }
    Ok(Value::Array(runs))
}

// ── Thread pages, runtime history, and legacy thread catalog ─────────

const THREAD_PAGE_CURSOR_PREFIX: &str = "tp1.";
const RUST_READ_FALLBACK_KEY: &str = "$poracodeRustReadFallback";
const RUNTIME_ITEM_COLUMNS: &str =
    "item_id, position, type, state, payload, streams, parent_item_id";
const TOP_LEVEL_CONVERSATION_PREDICATE: &str =
    "parent_item_id IS NULL AND type IN ('user_message', 'assistant_message')";

/// Marker result the host turns back into a Node read-worker request. Payload
/// origins and externalized inline images are provider-owned projections this
/// reader cannot reproduce, so it refuses rather than return a wrong payload.
fn rust_read_fallback(reason: &str) -> Value {
    let mut marker = Map::new();
    marker.insert(
        RUST_READ_FALLBACK_KEY.to_string(),
        Value::String(reason.to_string()),
    );
    Value::Object(marker)
}

/// `encodeDbThreadPageCursor`: `tp1.` + base64url of `{s,i}`.
fn encode_thread_page_cursor(sort_order: i64, id: &str) -> String {
    let payload = crate::js_json::json_string(&serde_json::json!({"s": sort_order, "i": id}));
    format!(
        "{THREAD_PAGE_CURSOR_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.as_bytes())
    )
}

/// `decodeDbThreadPageCursor`: strict prefix, base64url JSON, safe-integer
/// `s`, nonempty string `i`.
fn decode_thread_page_cursor(cursor: &str) -> OpResult<(i64, String)> {
    let malformed = || failed("Malformed thread page cursor.");
    let encoded = cursor
        .strip_prefix(THREAD_PAGE_CURSOR_PREFIX)
        .ok_or_else(malformed)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| malformed())?;
    let parsed: Value = serde_json::from_slice(&bytes).map_err(|_| malformed())?;
    let Some(record) = parsed.as_object() else {
        return Err(malformed());
    };
    let sort_order = record
        .get("s")
        .and_then(Value::as_i64)
        .filter(|value| (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(value))
        .ok_or_else(malformed)?;
    let id = record
        .get("i")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .ok_or_else(malformed)?
        .to_string();
    Ok((sort_order, id))
}

fn bind_text(text: &str) -> rusqlite::types::Value {
    rusqlite::types::Value::Text(text.to_string())
}

fn bind_int(value: i64) -> rusqlite::types::Value {
    rusqlite::types::Value::Integer(value)
}

struct ThreadPageQuery {
    limit: i64,
    cursor: Option<(i64, String)>,
    project_id: Option<String>,
}

fn thread_page_query(params: &Value) -> OpResult<ThreadPageQuery> {
    let query = params
        .get("query")
        .and_then(Value::as_object)
        .ok_or_else(|| failed("params.query must be an object"))?;
    let limit = query
        .get("limit")
        .and_then(Value::as_i64)
        .filter(|value| (1..=200).contains(value))
        .ok_or_else(|| failed("Thread page limit must be an integer between 1 and 200."))?;
    let cursor = match query.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(decode_thread_page_cursor(text)?),
        Some(_) => return Err(failed("Malformed thread page cursor.")),
    };
    let project_id = match query.get("projectId") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err(failed("Thread page projectId must be a string.")),
    };
    Ok(ThreadPageQuery {
        limit,
        cursor,
        project_id,
    })
}

struct ThreadPageRow {
    thread: ThreadRow,
    sort_order: i64,
}

/// `dbGetThreadsPage` window: one lookahead row distinguishes "more remain"
/// from "list exactly exhausted".
fn read_thread_page_rows(
    conn: &Connection,
    query: &ThreadPageQuery,
) -> OpResult<(Vec<ThreadPageRow>, Option<String>)> {
    let mut conditions: Vec<&str> = Vec::new();
    let mut bind: Vec<rusqlite::types::Value> = Vec::new();
    if let Some((sort_order, id)) = &query.cursor {
        conditions.push("(sort_order > ? OR (sort_order = ? AND id > ?))");
        bind.push(bind_int(*sort_order));
        bind.push(bind_int(*sort_order));
        bind.push(bind_text(id));
    }
    if let Some(project_id) = &query.project_id {
        conditions.push("project_id = ?");
        bind.push(bind_text(project_id));
    }
    let mut sql = format!("SELECT {THREAD_COLUMNS}, sort_order FROM threads");
    if !conditions.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&conditions.join(" AND "));
    }
    sql.push_str(" ORDER BY sort_order ASC, id ASC LIMIT ?");
    bind.push(bind_int(query.limit + 1));

    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let rows = stmt
        .query_map(params_from_iter(bind.iter()), |row| {
            Ok(ThreadPageRow {
                thread: read_thread_row(row)?,
                sort_order: row.get(34)?,
            })
        })
        .map_err(sql_failed)?;
    let mut page = Vec::new();
    for row in rows {
        page.push(row.map_err(sql_failed)?);
    }
    let has_more = page.len() as i64 > query.limit;
    page.truncate(usize::try_from(query.limit).unwrap_or(usize::MAX));
    let next_cursor = if has_more {
        page.last()
            .map(|row| encode_thread_page_cursor(row.sort_order, &row.thread.id))
    } else {
        None
    };
    Ok((page, next_cursor))
}

/// `dbGetThreadsPage`: bounded, project-scoped, cursor-paginated threads.
pub fn op_read_threads_page(conn: &Connection, params: &Value) -> OpResult<Value> {
    let query = thread_page_query(params)?;
    let (rows, next_cursor) = read_thread_page_rows(conn, &query)?;
    let mut threads = Vec::with_capacity(rows.len());
    for row in rows {
        threads.push(thread_value(row.thread)?);
    }
    Ok(serde_json::json!({
        "threads": threads,
        "nextCursor": next_cursor.map_or(Value::Null, Value::String),
    }))
}

/// `dbReadThreadRuntimeSummaries`: item count, latest item metadata, and the
/// parsed context usage for every requested thread.
fn runtime_summaries(conn: &Connection, thread_ids: &[String]) -> OpResult<Value> {
    let mut unique: Vec<String> = Vec::new();
    for id in thread_ids {
        if !id.is_empty() && !unique.contains(id) {
            unique.push(id.clone());
        }
    }
    let mut summaries = Map::new();
    for id in &unique {
        summaries.insert(id.clone(), serde_json::json!({"itemCount": 0}));
    }
    if unique.is_empty() {
        return Ok(Value::Object(summaries));
    }
    let placeholders = vec!["?"; unique.len()].join(", ");
    let sql = format!(
        "SELECT thread_id, item_count, item_id, type, state FROM (\
           SELECT thread_id, item_id, type, state, \
             COUNT(*) OVER (PARTITION BY thread_id) AS item_count, \
             ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY position DESC) AS rn \
           FROM thread_runtime_items WHERE thread_id IN ({placeholders})\
         ) WHERE rn = 1"
    );
    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let rows = stmt
        .query_map(params_from_iter(unique.iter()), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(sql_failed)?;
    for row in rows {
        let (thread_id, item_count, item_id, item_type, state) = row.map_err(sql_failed)?;
        if let Some(summary) = summaries.get_mut(&thread_id).and_then(Value::as_object_mut) {
            summary.insert("itemCount".into(), Value::from(item_count));
            summary.insert("latestItemId".into(), Value::String(item_id));
            summary.insert("latestItemType".into(), Value::String(item_type));
            summary.insert(
                "latestItemState".into(),
                Value::String(runtime_item_state(&state).to_string()),
            );
        }
    }

    let usage_sql = format!(
        "SELECT thread_id, usage FROM thread_context_usage WHERE thread_id IN ({placeholders})"
    );
    let mut usage_stmt = conn.prepare(&usage_sql).map_err(sql_failed)?;
    let usage_rows = usage_stmt
        .query_map(params_from_iter(unique.iter()), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(sql_failed)?;
    for row in usage_rows {
        let (thread_id, usage) = row.map_err(sql_failed)?;
        let Ok(parsed) = serde_json::from_str::<Value>(&usage) else {
            continue;
        };
        if !parsed.is_object() && !parsed.is_array() {
            continue;
        }
        if let Some(summary) = summaries.get_mut(&thread_id).and_then(Value::as_object_mut) {
            summary.insert("contextUsage".into(), parsed);
        }
    }
    Ok(Value::Object(summaries))
}

/// `readLegacyThreadCatalog`: one thread page plus the runtime summaries the
/// legacy shell renders for its non-archived threads.
pub fn op_read_legacy_thread_catalog(conn: &Connection, params: &Value) -> OpResult<Value> {
    let query = thread_page_query(params)?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let (rows, next_cursor) = read_thread_page_rows(&tx, &query)?;
    let summary_ids: Vec<String> = rows
        .iter()
        .filter(|row| row.thread.archived == 0)
        .map(|row| row.thread.id.clone())
        .collect();
    let summaries = runtime_summaries(&tx, &summary_ids)?;
    let mut threads = Vec::with_capacity(rows.len());
    for row in rows {
        threads.push(thread_value(row.thread)?);
    }
    tx.commit().map_err(sql_failed)?;
    Ok(serde_json::json!({
        "threads": threads,
        "nextCursor": next_cursor.map_or(Value::Null, Value::String),
        "summaries": summaries,
    }))
}

// ── Runtime history reads ───────────────────────────────────────────

struct RuntimeItemRow {
    item_id: String,
    position: i64,
    item_type: String,
    state: String,
    payload: Option<String>,
    streams: Option<String>,
    parent_item_id: Option<String>,
}

fn read_runtime_item_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RuntimeItemRow> {
    Ok(RuntimeItemRow {
        item_id: row.get(0)?,
        position: row.get(1)?,
        item_type: row.get(2)?,
        state: row.get(3)?,
        payload: row.get(4)?,
        streams: row.get(5)?,
        parent_item_id: row.get(6)?,
    })
}

fn query_runtime_items(
    conn: &Connection,
    sql: &str,
    bind: &[rusqlite::types::Value],
) -> OpResult<Vec<RuntimeItemRow>> {
    let mut stmt = conn.prepare(sql).map_err(sql_failed)?;
    let rows = stmt
        .query_map(params_from_iter(bind.iter()), read_runtime_item_row)
        .map_err(sql_failed)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(sql_failed)?);
    }
    Ok(items)
}

fn runtime_items_for_thread(conn: &Connection, thread_id: &str) -> OpResult<Vec<RuntimeItemRow>> {
    let sql = format!(
        "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
         WHERE thread_id = ? ORDER BY position ASC"
    );
    query_runtime_items(conn, &sql, &[bind_text(thread_id)])
}

fn runtime_items_after_cursor(
    conn: &Connection,
    thread_id: &str,
    cursor: i64,
) -> OpResult<Vec<RuntimeItemRow>> {
    let sql = format!(
        "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
         WHERE thread_id = ? AND position > ? \
           AND type IN ('assistant_message', 'file_change') \
         ORDER BY position DESC LIMIT 500"
    );
    let mut items = query_runtime_items(conn, &sql, &[bind_text(thread_id), bind_int(cursor)])?;
    items.reverse();
    Ok(items)
}

fn runtime_item_by_id(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
) -> OpResult<Option<RuntimeItemRow>> {
    let sql = format!(
        "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
         WHERE thread_id = ? AND item_id = ?"
    );
    Ok(
        query_runtime_items(conn, &sql, &[bind_text(thread_id), bind_text(item_id)])?
            .into_iter()
            .next(),
    )
}

fn latest_goal_item(conn: &Connection, thread_id: &str) -> OpResult<Option<RuntimeItemRow>> {
    let sql = format!(
        "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
         WHERE thread_id = ? AND type = 'goal' ORDER BY position DESC LIMIT 1"
    );
    Ok(query_runtime_items(conn, &sql, &[bind_text(thread_id)])?
        .into_iter()
        .next())
}

fn conversation_page_rows(
    conn: &Connection,
    thread_id: &str,
    before_position: Option<i64>,
    limit: i64,
) -> OpResult<Vec<RuntimeItemRow>> {
    let sql = match before_position {
        Some(_) => format!(
            "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
             WHERE thread_id = ? AND position < ? AND {TOP_LEVEL_CONVERSATION_PREDICATE} \
             ORDER BY position DESC LIMIT ?"
        ),
        None => format!(
            "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
             WHERE thread_id = ? AND {TOP_LEVEL_CONVERSATION_PREDICATE} \
             ORDER BY position DESC LIMIT ?"
        ),
    };
    let mut bind = vec![bind_text(thread_id)];
    if let Some(position) = before_position {
        bind.push(bind_int(position));
    }
    bind.push(bind_int(limit + 1));
    query_runtime_items(conn, &sql, &bind)
}

fn runtime_item_state(state: &str) -> &str {
    match state {
        "completed" => "completed",
        "updated" => "updated",
        _ => "started",
    }
}

fn parsed_payload(raw: Option<&str>) -> Option<Value> {
    let text = raw.filter(|text| !text.is_empty())?;
    serde_json::from_str(text).ok()
}

fn selected_has_payload_origins(
    conn: &Connection,
    thread_id: &str,
    rows: &[RuntimeItemRow],
) -> OpResult<bool> {
    if rows.is_empty() {
        return Ok(false);
    }
    let placeholders = vec!["?"; rows.len()].join(", ");
    let sql = format!(
        "SELECT 1 FROM thread_runtime_item_payload_origins \
         WHERE thread_id = ? AND origin_format_version = 1 \
           AND item_id IN ({placeholders}) LIMIT 1"
    );
    let mut bind = vec![bind_text(thread_id)];
    bind.extend(rows.iter().map(|row| bind_text(&row.item_id)));
    Ok(conn
        .query_row(&sql, params_from_iter(bind.iter()), |row| {
            row.get::<_, i64>(0)
        })
        .optional()
        .map_err(sql_failed)?
        .is_some())
}

fn thread_has_inline_image_refs(conn: &Connection, thread_id: &str) -> OpResult<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM thread_runtime_item_image_refs WHERE thread_id = ? LIMIT 1",
            [thread_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(sql_failed)?
        .is_some())
}

/// Refuse reads whose payload/stream projection needs provider-owned code.
fn special_payload_fallback(
    conn: &Connection,
    thread_id: &str,
    rows: &[RuntimeItemRow],
    rehydrate_inline_images: bool,
) -> OpResult<Option<Value>> {
    if rows.is_empty() {
        return Ok(None);
    }
    if selected_has_payload_origins(conn, thread_id, rows)? {
        return Ok(Some(rust_read_fallback("payload-origin")));
    }
    let has_stub = rows.iter().any(|row| {
        row.payload
            .as_deref()
            .is_some_and(|payload| payload.contains("$poracodeInlineImageBlob"))
    });
    if rehydrate_inline_images && has_stub && thread_has_inline_image_refs(conn, thread_id)? {
        return Ok(Some(rust_read_fallback("inline-image")));
    }
    for row in rows {
        let Some(raw) = row.streams.as_deref().filter(|text| !text.is_empty()) else {
            continue;
        };
        let parsed = serde_json::from_str::<Value>(raw);
        let Ok(Value::Object(seed)) = parsed else {
            return Ok(Some(rust_read_fallback("runtime-stream-seed")));
        };
        if seed.values().any(|value| !value.is_string()) {
            return Ok(Some(rust_read_fallback("runtime-stream-seed")));
        }
    }
    Ok(None)
}

/// Rebuild one item's streams exactly like `readRuntimeStreamHeads` plus
/// `assembleItemStreams`, including legacy seeds without an indexed head.
fn assemble_streams_exact(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    seed_raw: Option<&str>,
    include_tails: bool,
) -> OpResult<Map<String, Value>> {
    let mut head: Map<String, Value> = match seed_raw.filter(|text| !text.is_empty()) {
        Some(raw) => match serde_json::from_str::<Value>(raw) {
            Ok(Value::Object(seed)) => seed,
            _ => Map::new(),
        },
        None => Map::new(),
    };

    let mut heads: Vec<(i64, String, i64)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT head_id, stream_key, seed_chars FROM thread_runtime_item_stream_heads \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream_order",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            heads.push(row.map_err(sql_failed)?);
        }
    }
    if !heads.is_empty() {
        let mut indexed: Map<String, Value> = Map::new();
        for (head_id, stream_key, seed_chars) in heads {
            let stream: String = serde_json::from_str(&stream_key)
                .ok()
                .and_then(|value: Value| value.as_str().map(str::to_string))
                .ok_or_else(|| failed("Invalid runtime stream head key."))?;
            let mut units: Vec<u16> = if seed_chars > 0 {
                let visible = head.get(&stream).and_then(Value::as_str).unwrap_or("");
                if i64::try_from(visible.encode_utf16().count()).unwrap_or(-1) != seed_chars {
                    return Err(failed("Invalid runtime stream head seed length."));
                }
                visible.encode_utf16().collect()
            } else {
                Vec::new()
            };
            let mut stmt = conn
                .prepare(
                    "SELECT data FROM thread_runtime_item_stream_head_blocks \
                     WHERE head_id = ? ORDER BY seq",
                )
                .map_err(sql_failed)?;
            let mapped = stmt
                .query_map([head_id], |row| row.get::<_, Vec<u8>>(0))
                .map_err(sql_failed)?;
            for row in mapped {
                let data = row.map_err(sql_failed)?;
                units.extend(
                    data.chunks_exact(2)
                        .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
                );
            }
            indexed.insert(stream, Value::String(String::from_utf16_lossy(&units)));
        }
        head = indexed;
    }

    if !include_tails {
        return Ok(head);
    }

    let mut elided: BTreeMap<String, i64> = BTreeMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, elided_chars FROM thread_runtime_item_stream_state \
                 WHERE thread_id = ? AND item_id = ? AND elided_chars > 0",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, chars) = row.map_err(sql_failed)?;
            elided.insert(stream, chars);
        }
    }
    let mut texts: BTreeMap<String, String> = BTreeMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT stream, text FROM thread_runtime_item_stream_chunks \
                 WHERE thread_id = ? AND item_id = ? ORDER BY stream, seq",
            )
            .map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params![thread_id, item_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (stream, text) = row.map_err(sql_failed)?;
            texts.entry(stream).or_default().push_str(&text);
        }
    }
    if texts.is_empty() && elided.is_empty() {
        return Ok(head);
    }

    let mut streams: Vec<String> = head.keys().cloned().collect();
    for key in texts.keys() {
        if !streams.contains(key) {
            streams.push(key.clone());
        }
    }
    for key in elided.keys() {
        if !streams.contains(key) {
            streams.push(key.clone());
        }
    }
    let mut assembled = Map::new();
    for stream in streams {
        let head_text = head.get(&stream).and_then(Value::as_str).unwrap_or("");
        let tail_text = texts.get(&stream).map(String::as_str).unwrap_or("");
        let elided_chars = elided.get(&stream).copied().unwrap_or(0);
        assembled.insert(
            stream,
            Value::String(join_with_elision(head_text, tail_text, elided_chars)),
        );
    }
    Ok(assembled)
}

fn runtime_item_value(
    conn: &Connection,
    thread_id: &str,
    row: &RuntimeItemRow,
    include_streams: bool,
    include_tails: bool,
) -> OpResult<Value> {
    let streams = if include_streams {
        assemble_streams_exact(
            conn,
            thread_id,
            &row.item_id,
            row.streams.as_deref(),
            include_tails,
        )?
    } else {
        Map::new()
    };
    let mut item = Map::new();
    item.insert("id".into(), Value::String(row.item_id.clone()));
    item.insert("type".into(), Value::String(row.item_type.clone()));
    item.insert(
        "state".into(),
        Value::String(runtime_item_state(&row.state).to_string()),
    );
    if let Some(payload) = parsed_payload(row.payload.as_deref()) {
        item.insert("payload".into(), payload);
    }
    item.insert("streams".into(), Value::Object(streams));
    if let Some(parent) = row
        .parent_item_id
        .as_deref()
        .filter(|text| !text.is_empty())
    {
        item.insert("parentItemId".into(), Value::String(parent.to_string()));
    }
    Ok(Value::Object(item))
}

/// Map rows to the persisted wire shape. A special payload projection returns
/// the fallback marker instead of a wrong item array.
fn materialize_runtime_items(
    conn: &Connection,
    thread_id: &str,
    rows: &[RuntimeItemRow],
    include_streams: bool,
    include_tails: bool,
    rehydrate_inline_images: bool,
) -> OpResult<Value> {
    if let Some(marker) = special_payload_fallback(conn, thread_id, rows, rehydrate_inline_images)?
    {
        return Ok(marker);
    }
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(runtime_item_value(
            conn,
            thread_id,
            row,
            include_streams,
            include_tails,
        )?);
    }
    Ok(Value::Array(items))
}

fn is_rust_read_fallback(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|record| record.contains_key(RUST_READ_FALLBACK_KEY))
}

fn require_cursor(params: &Value) -> OpResult<i64> {
    params
        .get("cursor")
        .and_then(Value::as_i64)
        .ok_or_else(|| failed("params.cursor must be an integer"))
}

/// `dbGetThreadRuntimeItems`: the whole committed transcript in position order.
pub fn op_read_thread_runtime_items(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let rows = runtime_items_for_thread(&tx, &thread_id)?;
    let result = materialize_runtime_items(&tx, &thread_id, &rows, true, true, true)?;
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

/// `dbGetThreadRuntimeItemsAfter`: up to 500 newer assistant/file-change rows.
pub fn op_read_thread_runtime_items_after(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let cursor = require_cursor(params)?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let rows = runtime_items_after_cursor(&tx, &thread_id, cursor)?;
    let result = materialize_runtime_items(&tx, &thread_id, &rows, true, true, true)?;
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

/// `dbGetThreadRuntimeItemCommitted`: one item, or null.
pub fn op_read_thread_runtime_item(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let item_id = req_str(params, "itemId")?;
    let options = params.get("options").and_then(Value::as_object);
    let include_streams = !matches!(
        options.and_then(|map| map.get("includeStreams")),
        Some(Value::Bool(false))
    );
    let rehydrate_inline_images = !matches!(
        options.and_then(|map| map.get("rehydrateInlineImages")),
        Some(Value::Bool(false))
    );
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let Some(row) = runtime_item_by_id(&tx, &thread_id, &item_id)? else {
        tx.commit().map_err(sql_failed)?;
        return Ok(Value::Null);
    };
    let result = materialize_runtime_items(
        &tx,
        &thread_id,
        std::slice::from_ref(&row),
        include_streams,
        true,
        rehydrate_inline_images,
    )?;
    if is_rust_read_fallback(&result) {
        return Ok(result);
    }
    Ok(result
        .as_array()
        .and_then(|items| items.first().cloned())
        .unwrap_or(Value::Null))
}

/// `dbReadLatestThreadGoalItem`: newest goal row with its stored head but no
/// appended stream tails.
pub fn op_read_latest_thread_goal(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let Some(row) = latest_goal_item(&tx, &thread_id)? else {
        tx.commit().map_err(sql_failed)?;
        return Ok(Value::Null);
    };
    let result = materialize_runtime_items(
        &tx,
        &thread_id,
        std::slice::from_ref(&row),
        true,
        false,
        true,
    )?;
    tx.commit().map_err(sql_failed)?;
    if is_rust_read_fallback(&result) {
        return Ok(result);
    }
    Ok(result
        .as_array()
        .and_then(|items| items.first().cloned())
        .unwrap_or(Value::Null))
}

/// `dbGetThreadConversationItemsPage`: newest-first user/assistant page,
/// returned oldest-first with the oldest returned position as its cursor.
pub fn op_read_thread_conversation_page(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let before_position = match params.get("beforePosition") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_i64()
                .ok_or_else(|| failed("params.beforePosition must be an integer"))?,
        ),
    };
    let limit = params
        .get("limit")
        .and_then(Value::as_i64)
        .filter(|value| *value >= 0)
        .ok_or_else(|| failed("params.limit must be a non-negative integer"))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let rows = conversation_page_rows(&tx, &thread_id, before_position, limit)?;
    let has_more = rows.len() as i64 > limit;
    let mut page: Vec<RuntimeItemRow> = rows
        .into_iter()
        .take(usize::try_from(limit).unwrap_or(usize::MAX))
        .collect();
    page.reverse();
    let next_cursor = if has_more {
        page.first().map(|row| row.position)
    } else {
        None
    };
    let result = materialize_runtime_items(&tx, &thread_id, &page, true, true, true)?;
    tx.commit().map_err(sql_failed)?;
    if is_rust_read_fallback(&result) {
        return Ok(result);
    }
    Ok(serde_json::json!({
        "items": result,
        "nextCursor": next_cursor.map_or(Value::Null, Value::from),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;
    use serde_json::json;

    fn migrated_memory_db() -> Result<Connection, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        run_database_migrations(&conn, 0)?;
        Ok(conn)
    }

    fn seed_thread(conn: &Connection) -> Result<(), String> {
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('p1', 'P', 'posix', '/tmp/p1', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) \
             VALUES ('t1', 'p1', 'T', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn insert_item(
        conn: &Connection,
        item_id: &str,
        position: i64,
        item_type: &str,
        payload: Option<&str>,
        streams: &str,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO thread_runtime_items \
               (thread_id, item_id, position, type, state, payload, streams) \
             VALUES ('t1', ?, ?, ?, 'completed', ?, ?)",
            params![item_id, position, item_type, payload, streams],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn op(conn: &Connection, params: Value) -> Result<Value, String> {
        crate::writer::execute_op(conn, "read_bounded_transcript", &params).map_err(|e| e.message)
    }

    #[test]
    fn empty_thread_reads_nothing() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let result = op(&conn, json!({"threadId": "t1", "maxChars": 1000}))?;
        assert_eq!(result["items"].as_array().map(Vec::len), Some(0));
        assert_eq!(result["totalItems"].as_i64(), Some(0));
        assert_eq!(result["truncated"].as_bool(), Some(false));
        assert_eq!(result["totalChars"].as_i64(), Some(0));
        Ok(())
    }

    #[test]
    fn small_transcript_returns_every_item_in_thread_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "u1",
            0,
            "user_message",
            Some(r#"{"content":[{"kind":"text","text":"hello"}]}"#),
            "{}",
        )?;
        insert_item(
            &conn,
            "a1",
            1,
            "assistant_message",
            Some(r#"{"model":"m"}"#),
            r#"{"assistant_text":"hi there"}"#,
        )?;
        insert_item(
            &conn,
            "c1",
            2,
            "command_execution",
            Some(r#"{"command":"bun test"}"#),
            "{}",
        )?;

        let result = op(&conn, json!({"threadId": "t1", "maxChars": 10_000}))?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["u1", "a1", "c1"]);
        assert_eq!(items[0]["type"].as_str(), Some("user_message"));
        assert_eq!(items[1]["state"].as_str(), Some("completed"));
        assert_eq!(
            items[1]["streams"]["assistant_text"].as_str(),
            Some("hi there")
        );
        assert_eq!(
            items[0]["payload"]["content"][0]["text"].as_str(),
            Some("hello")
        );
        assert!(items.iter().all(|item| item.get("parentItemId").is_none()));
        assert_eq!(result["totalItems"].as_i64(), Some(3));
        assert_eq!(result["truncated"].as_bool(), Some(false));
        let total_chars = result["totalChars"].as_i64().ok_or("totalChars missing")?;
        assert!(total_chars > 0);
        assert!(total_chars <= 10_000);
        Ok(())
    }

    #[test]
    fn large_transcript_keeps_the_newest_slice_inside_the_budget() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for index in 0..10 {
            let payload = format!(r#"{{"n":{index}}}"#);
            let streams = format!(r#"{{"assistant_text":"{}"}}"#, "x".repeat(200));
            insert_item(
                &conn,
                &format!("item-{index:02}"),
                index,
                "assistant_message",
                Some(&payload),
                &streams,
            )?;
        }
        let (payload_chars, seed_chars): (i64, i64) = conn
            .query_row(
                "SELECT length(payload), length(streams) FROM thread_runtime_items \
                 WHERE thread_id = 't1' AND item_id = 'item-09'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        let item_cost = payload_chars + seed_chars + ITEM_OVERHEAD_CHARS;
        // Room for exactly two newest items; the third would cross the budget.
        let budget = item_cost * 2 + item_cost / 2;

        let result = op(&conn, json!({"threadId": "t1", "maxChars": budget}))?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["item-08", "item-09"]);
        assert_eq!(result["totalItems"].as_i64(), Some(10));
        assert_eq!(result["truncated"].as_bool(), Some(true));
        let total_chars = result["totalChars"].as_i64().ok_or("totalChars missing")?;
        assert!(total_chars <= budget, "{total_chars} must fit {budget}");
        assert_eq!(total_chars, item_cost * 2);
        Ok(())
    }

    #[test]
    fn max_items_bounds_the_newest_slice() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for index in 0..5 {
            insert_item(
                &conn,
                &format!("item-{index}"),
                index,
                "assistant_message",
                Some("{}"),
                r#"{"assistant_text":"hello"}"#,
            )?;
        }
        let result = op(
            &conn,
            json!({"threadId": "t1", "maxChars": 1_000_000, "maxItems": 2}),
        )?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["item-3", "item-4"]);
        assert_eq!(result["totalItems"].as_i64(), Some(5));
        assert_eq!(result["truncated"].as_bool(), Some(true));
        Ok(())
    }

    #[test]
    fn stream_head_tail_and_elision_are_included() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "s1",
            0,
            "assistant_message",
            Some(r#"{"model":"m"}"#),
            r#"{"assistant_text":"seed-"}"#,
        )?;
        let block: Vec<u8> = "block!"
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_heads \
               (head_id, thread_id, item_id, stream_key, stream_order, seed_chars, head_chars, \
                next_seq, open_seq, open_chars, head_wire_bytes, head_json_units, head_has_content, \
                head_last_unit) \
             VALUES (1, 't1', 's1', '\"assistant_text\"', 0, 5, 11, 1, 0, 6, 6, 6, 1, 33)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_head_blocks (head_id, seq, chars, data) \
             VALUES (1, 0, 6, ?)",
            params![block],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_state \
               (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) \
             VALUES ('t1', 's1', 'assistant_text', 2, 8, 42)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks \
               (thread_id, item_id, stream, seq, chars, text) \
             VALUES ('t1', 's1', 'assistant_text', 0, 5, 'tail-'), \
                    ('t1', 's1', 'assistant_text', 1, 3, 'end')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let result = op(&conn, json!({"threadId": "t1", "maxChars": 10_000}))?;
        let items = result["items"].as_array().ok_or("items must be an array")?;
        assert_eq!(items.len(), 1);
        assert_eq!(
            items[0]["streams"]["assistant_text"].as_str(),
            Some(
                "seed-block!\n[... poracode elided 42 characters of earlier output ...]\ntail-end"
            )
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_parameters() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        assert!(op(&conn, json!({"maxChars": 10})).is_err());
        assert!(op(&conn, json!({"threadId": "t1", "maxChars": -1})).is_err());
        assert!(op(&conn, json!({"threadId": "t1", "maxChars": 1.5})).is_err());
        assert!(
            op(
                &conn,
                json!({"threadId": "t1", "maxChars": 10, "maxItems": -1})
            )
            .is_err()
        );
        Ok(())
    }

    fn read_op(conn: &Connection, name: &str, params: Value) -> Result<Value, String> {
        crate::writer::execute_op(conn, name, &params).map_err(|e| e.message)
    }

    fn object_keys(value: &Value) -> Result<Vec<&str>, String> {
        Ok(value
            .as_object()
            .ok_or("expected a JSON object")?
            .keys()
            .map(String::as_str)
            .collect())
    }

    fn seed_project_row(conn: &Connection) -> Result<(), String> {
        conn.execute(
            "INSERT INTO projects (\
               id, name, icon, location_kind, location_path, location_distro, \
               location_linux_path, location_unc_path, last_draft_config, scripts, \
               search_settings, worktree_location, mcp_servers, gh_account, \
               worktree_base_branch, pinned_branches, plugin_overrides, workspace_id, \
               disabled, sort_order, created_at\
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                "p1",
                "Alpha",
                "lucide:rocket",
                "posix",
                "/tmp/alpha",
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Some(r#"{"model":"m","selectionBinding":{"version":2}}"#),
                Some(r#"{"setupScript":"bun install"}"#),
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Some(r#"{"login":"octo"}"#),
                Some("origin/main"),
                Some(r#"["main"]"#),
                Some(r#"{"plugin-a":true}"#),
                Some("workspace-a"),
                1,
                1,
                "2026-01-02T00:00:00.000Z"
            ],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO projects (\
               id, name, icon, location_kind, location_path, location_distro, \
               location_linux_path, location_unc_path, last_draft_config, scripts, \
               search_settings, worktree_location, mcp_servers, gh_account, \
               worktree_base_branch, pinned_branches, plugin_overrides, workspace_id, \
               disabled, sort_order, created_at\
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                "p2",
                "Beta",
                Option::<String>::None,
                "wsl",
                Option::<String>::None,
                Some("Ubuntu"),
                Some("/home/u/beta"),
                Some(r"\\wsl$\Ubuntu\home\u\beta"),
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                Option::<String>::None,
                0,
                0,
                "2026-01-01T00:00:00.000Z"
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[test]
    fn read_projects_matches_db_get_projects_shape_and_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_project_row(&conn)?;
        let projects = read_op(&conn, "read_projects", json!({}))?;
        let projects = projects.as_array().ok_or("projects must be an array")?;
        let ids: Vec<&str> = projects
            .iter()
            .map(|project| project["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["p2", "p1"]);

        assert_eq!(
            object_keys(&projects[0])?,
            vec!["id", "name", "location", "createdAt"]
        );
        assert_eq!(
            projects[0]["location"],
            json!({
                "kind": "wsl",
                "distro": "Ubuntu",
                "linuxPath": "/home/u/beta",
                "uncPath": r"\\wsl$\Ubuntu\home\u\beta",
            })
        );
        assert!(projects[0].get("disabled").is_none());

        assert_eq!(
            object_keys(&projects[1])?,
            vec![
                "id",
                "name",
                "icon",
                "location",
                "lastDraftConfig",
                "scripts",
                "ghAccount",
                "worktreeBaseBranch",
                "pinnedBranches",
                "pluginOverrides",
                "workspaceId",
                "disabled",
                "createdAt",
            ]
        );
        assert_eq!(
            projects[1]["location"],
            json!({"kind": "posix", "path": "/tmp/alpha"})
        );
        // An unrecognized stamp is projected away; the control stays exact.
        assert_eq!(projects[1]["lastDraftConfig"], json!({"model": "m"}));
        assert_eq!(
            projects[1]["scripts"],
            json!({"setupScript": "bun install"})
        );
        assert_eq!(projects[1]["ghAccount"], json!({"login": "octo"}));
        assert_eq!(projects[1]["pinnedBranches"], json!(["main"]));
        assert_eq!(projects[1]["pluginOverrides"], json!({"plugin-a": true}));
        assert_eq!(projects[1]["disabled"], Value::Bool(true));
        Ok(())
    }

    #[test]
    fn read_threads_matches_db_get_threads_shape_and_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        conn.execute(
            "UPDATE threads SET workspace_id = 'workspace-a', title = 'Alpha', \
               agent_instance_id = 'inst-1', config = '{\"model\":\"m\"}', \
               status = 'error', attention = 'error', error_message = 'boom', \
               thread_status_source = 'server', can_resume_with_config = 1, \
               session_ref = '{\"providerSessionId\":\"s\"}', \
               worktree_path = '/tmp/wt', worktree_branch = 'feat', pr_number = 7, \
               group_id = 'g', group_name = 'G', parent_thread_id = 'parent', \
               forked_from = '{\"version\":1}', archived = 1, \
               archived_at = '2026-01-02T00:00:00.000Z', done = 1, \
               done_at = '2026-01-02T00:00:00.000Z', starred = 1, \
               presentation_mode = 'gui', updated_at = '2026-01-03T00:00:00.000Z', \
               active_turn_started_at = '2026-01-03T00:00:00.000Z', \
               last_turn_started_at = '2026-01-02T00:00:00.000Z', \
               last_turn_ended_at = '2026-01-03T00:00:00.000Z', \
               interrupted_turn = 'restart', \
               additional_directories = '[{\"kind\":\"posix\",\"path\":\"/extra\"}]' \
             WHERE id = 't1'",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (\
               id, project_id, title, agent_kind, config, status, attention, \
               presentation_mode, sort_order, created_at, updated_at\
             ) VALUES ('t2', 'p1', 'Beta', 'codex', '{}', 'inactive', 'none', \
               'terminal', 1, '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let threads = read_op(&conn, "read_threads", json!({}))?;
        let threads = threads.as_array().ok_or("threads must be an array")?;
        let ids: Vec<&str> = threads
            .iter()
            .map(|thread| thread["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["t1", "t2"]);

        assert_eq!(
            object_keys(&threads[0])?,
            vec![
                "id",
                "projectId",
                "additionalDirectories",
                "workspaceGrantRevision",
                "workspaceId",
                "title",
                "agentKind",
                "agentInstanceId",
                "config",
                "status",
                "attention",
                "errorMessage",
                "threadStatusSource",
                "canResumeWithConfig",
                "sessionRef",
                "worktreePath",
                "worktreeBranch",
                "prNumber",
                "groupId",
                "groupName",
                "parentThreadId",
                "forkedFrom",
                "archived",
                "archivedAt",
                "done",
                "doneAt",
                "starred",
                "presentationMode",
                "createdAt",
                "updatedAt",
                "activeTurnStartedAt",
                "lastTurnStartedAt",
                "lastTurnEndedAt",
                "interruptedTurn",
            ]
        );
        assert_eq!(
            threads[0]["additionalDirectories"],
            json!([{"kind": "posix", "path": "/extra"}])
        );
        assert_eq!(threads[0]["config"], json!({"model": "m"}));
        assert_eq!(threads[0]["status"], "error");
        assert_eq!(threads[0]["errorMessage"], "boom");
        assert_eq!(threads[0]["threadStatusSource"], "server");
        assert_eq!(threads[0]["canResumeWithConfig"], Value::Bool(true));
        assert_eq!(threads[0]["prNumber"], json!(7));
        assert_eq!(threads[0]["presentationMode"], "gui");
        assert_eq!(threads[0]["interruptedTurn"], "restart");

        assert_eq!(
            object_keys(&threads[1])?,
            vec![
                "id",
                "projectId",
                "additionalDirectories",
                "workspaceGrantRevision",
                "title",
                "agentKind",
                "config",
                "status",
                "attention",
                "canResumeWithConfig",
                "archived",
                "done",
                "starred",
                "presentationMode",
                "createdAt",
                "updatedAt",
            ]
        );
        assert!(threads[1].get("errorMessage").is_none());
        assert!(threads[1].get("interruptedTurn").is_none());
        Ok(())
    }

    #[test]
    fn read_tray_snapshot_matches_db_get_tray_snapshot_shape() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, disabled, sort_order, created_at) \
             VALUES ('p2', 'Beta', 'posix', '/tmp/p2', 0, 1, '2026-01-02T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (\
               id, project_id, title, agent_kind, config, status, attention, \
               worktree_branch, sort_order, created_at, updated_at, archived, done\
             ) VALUES ('t2', 'p1', 'Beta', 'codex', '{}', 'inactive', 'none', \
               'feat', 1, '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z', 1, 1)",
            [],
        )
        .map_err(|e| e.to_string())?;

        let snapshot = read_op(&conn, "read_tray_snapshot", json!({}))?;
        assert_eq!(
            snapshot,
            json!({
                "projects": [
                    {"id": "p1", "name": "P"},
                    {"id": "p2", "name": "Beta"},
                ],
                "threads": [
                    {
                        "id": "t1",
                        "projectId": "p1",
                        "title": "T",
                        "status": "inactive",
                        "updatedAt": "2026-01-01T00:00:00.000Z",
                        "archived": false,
                        "done": false,
                    },
                    {
                        "id": "t2",
                        "projectId": "p1",
                        "title": "Beta",
                        "status": "inactive",
                        "updatedAt": "2026-01-04T00:00:00.000Z",
                        "archived": true,
                        "done": true,
                        "worktreeBranch": "feat",
                    },
                ],
            })
        );
        Ok(())
    }

    #[test]
    fn read_state_keys_returns_requested_values_in_request_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES ('a', '1'), ('b', '2')",
            [],
        )
        .map_err(|e| e.to_string())?;
        let state = read_op(
            &conn,
            "read_state_keys",
            json!({"keys": ["b", "missing", "a"]}),
        )?;
        assert_eq!(
            crate::js_json::json_string(&state),
            r#"{"b":"2","missing":null,"a":"1"}"#
        );
        assert!(read_op(&conn, "read_state_keys", json!({})).is_err());
        assert!(read_op(&conn, "read_state_keys", json!({"keys": [1]})).is_err());
        Ok(())
    }

    #[test]
    fn read_schedules_matches_db_get_schedules_shape_and_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO scheduled_tasks (\
               id, name, prompt, agent_kind, config, recurrence, automation, \
               iteration_count, enabled, project_id, next_run_at, last_run_at, \
               last_completed_at, last_status, last_result, last_error, created_at, updated_at\
             ) VALUES \
               ('s1', 'First', 'do it', 'claude', \
                 '{\"model\":\"m\",\"selectionBinding\":{\"version\":2}}', \
                 '{\"kind\":\"weekly\",\"days\":[1,3,5],\"time\":\"09:00\",\"timeZone\":\"  UTC  \"}', \
                 '{\"version\":1,\"mode\":{\"kind\":\"new-thread\"},\"maxRuntimeSeconds\":600,\"maxIterations\":2,\"stopOnError\":true,\"misfirePolicy\":\"skip\",\"retryPolicy\":{\"kind\":\"none\"},\"completionPolicy\":{\"kind\":\"none\"}}', \
                 2, 1, 'p1', '2026-01-05T09:00:00.000Z', NULL, NULL, 'never', NULL, NULL, \
                 '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'), \
               ('s2', 'Second', 'later', 'codex', '{\"model\":\"n\"}', \
                 '{\"kind\":\"weekly\",\"days\":[2,4],\"time\":\"10:00\",\"timeZone\":\"   \"}', NULL, 0, 0, NULL, NULL, NULL, \
                 NULL, 'never', NULL, NULL, '2026-01-02T00:00:00.000Z', \
                 '2026-01-02T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let schedules = read_op(&conn, "read_schedules", json!({}))?;
        let schedules = schedules.as_array().ok_or("schedules must be an array")?;
        let ids: Vec<&str> = schedules
            .iter()
            .map(|schedule| schedule["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["s1", "s2"]);
        assert_eq!(
            object_keys(&schedules[0])?,
            vec![
                "id",
                "name",
                "prompt",
                "agentKind",
                "config",
                "recurrence",
                "automation",
                "iterationCount",
                "enabled",
                "projectId",
                "nextRunAt",
                "lastRunAt",
                "lastCompletedAt",
                "lastStatus",
                "lastResult",
                "lastError",
                "createdAt",
                "updatedAt",
            ]
        );
        assert_eq!(schedules[0]["config"], json!({"model": "m"}));
        assert_eq!(schedules[0]["automation"]["maxRuntimeSeconds"], json!(600));
        assert_eq!(schedules[0]["enabled"], Value::Bool(true));
        assert_eq!(schedules[0]["projectId"], "p1");
        assert_eq!(schedules[0]["nextRunAt"], "2026-01-05T09:00:00.000Z");
        assert_eq!(schedules[0]["iterationCount"], json!(2));
        assert_eq!(
            schedules[0]["recurrence"],
            json!({"kind": "weekly", "days": [1, 3, 5], "time": "09:00", "timeZone": "UTC"}),
            "a padded time zone is trimmed"
        );
        assert_eq!(
            schedules[1]["recurrence"],
            json!({"kind": "weekly", "days": [2, 4], "time": "10:00"}),
            "a whitespace-only time zone is absent"
        );

        assert_eq!(schedules[1]["config"], json!({"model": "n"}));
        assert_eq!(schedules[1]["projectId"], Value::Null);
        assert_eq!(
            schedules[1]["automation"],
            json!({
                "version": 1,
                "mode": {"kind": "new-thread"},
                "maxRuntimeSeconds": 3600,
                "maxIterations": Value::Null,
                "stopOnError": false,
                "misfirePolicy": "coalesce",
                "retryPolicy": {"kind": "none"},
                "completionPolicy": {"kind": "none"},
            })
        );
        Ok(())
    }

    #[test]
    fn read_thread_runtime_cursor_returns_max_position_or_minus_one() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_cursor",
                json!({"threadId": "t1"})
            )?,
            json!(-1)
        );
        insert_item(&conn, "i1", 0, "assistant_message", Some("{}"), "{}")?;
        insert_item(&conn, "i7", 7, "assistant_message", Some("{}"), "{}")?;
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_cursor",
                json!({"threadId": "t1"})
            )?,
            json!(7)
        );
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_cursor",
                json!({"threadId": "missing"})
            )?,
            json!(-1)
        );
        assert!(read_op(&conn, "read_thread_runtime_cursor", json!({})).is_err());
        Ok(())
    }

    #[test]
    fn read_completed_turns_matches_db_get_thread_completed_turns_shape() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        conn.execute(
            "INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id) \
             VALUES ('t1', 1, 's2', 'e2', NULL), ('t1', 0, 's1', 'e1', 'a1')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let turns = read_op(&conn, "read_completed_turns", json!({"threadId": "t1"}))?;
        assert_eq!(
            turns,
            json!([
                {"startedAt": "s1", "endedAt": "e1", "anchorItemId": "a1"},
                {"startedAt": "s2", "endedAt": "e2", "anchorItemId": null},
            ])
        );
        assert_eq!(
            object_keys(&turns[0])?,
            vec!["startedAt", "endedAt", "anchorItemId"]
        );
        assert_eq!(
            read_op(
                &conn,
                "read_completed_turns",
                json!({"threadId": "missing"})
            )?,
            json!([])
        );
        assert!(read_op(&conn, "read_completed_turns", json!({})).is_err());
        Ok(())
    }

    #[test]
    fn read_context_usage_returns_the_stored_object_or_null() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        assert_eq!(
            read_op(&conn, "read_context_usage", json!({"threadId": "t1"}))?,
            Value::Null
        );
        conn.execute(
            "INSERT INTO thread_context_usage (thread_id, usage) VALUES ('t1', ?)",
            [r#"{"usedTokens":1200,"maxTokens":20000,"breakdown":[{"id":"system","label":"System","tokens":400}]}"#],
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(
            read_op(&conn, "read_context_usage", json!({"threadId": "t1"}))?,
            json!({
                "usedTokens": 1200,
                "maxTokens": 20000,
                "breakdown": [{"id": "system", "label": "System", "tokens": 400}],
            })
        );
        // Malformed JSON and non-object JSON are inert, matching safeParse.
        for stored in ["{", "null", "5", "\"text\""] {
            conn.execute(
                "UPDATE thread_context_usage SET usage = ? WHERE thread_id = 't1'",
                [stored],
            )
            .map_err(|e| e.to_string())?;
            assert_eq!(
                read_op(&conn, "read_context_usage", json!({"threadId": "t1"}))?,
                Value::Null,
                "{stored} must project as null"
            );
        }
        conn.execute(
            "UPDATE thread_context_usage SET usage = '[1]' WHERE thread_id = 't1'",
            [],
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(
            read_op(&conn, "read_context_usage", json!({"threadId": "t1"}))?,
            json!([1])
        );
        assert_eq!(
            read_op(&conn, "read_context_usage", json!({"threadId": "missing"}))?,
            Value::Null
        );
        Ok(())
    }

    #[test]
    fn read_token_usage_matches_db_get_thread_token_usage_shape() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        assert_eq!(
            read_op(&conn, "read_token_usage", json!({"threadId": "t1"}))?,
            Value::Null
        );
        conn.execute(
            "INSERT INTO thread_token_usage \
               (thread_id, member, provider, model, input, output, cache_read, cache_write, \
                total, cost_usd, priced_total, updated_at) \
             VALUES \
               ('t1', 'role:b', 'codex', 'gpt-5', 10, 20, 3, 4, 37, 0.000003, 30, 1), \
               ('t1', 'lead', 'claude', '', 5, 6, 0, 0, 11, 0.5, 11, 1)",
            [],
        )
        .map_err(|e| e.to_string())?;

        let usage = read_op(&conn, "read_token_usage", json!({"threadId": "t1"}))?;
        assert_eq!(usage["version"], json!(1));
        let members = usage["members"].as_array().ok_or("members missing")?;
        assert_eq!(members.len(), 2);
        assert_eq!(
            members[0],
            json!({
                "member": "lead",
                "provider": "claude",
                "tokens": {"input": 5, "output": 6, "cacheRead": 0, "cacheWrite": 0},
                "total": 11,
                "costUsd": 0.5,
                "pricedTotal": 11,
            })
        );
        assert!(
            members[0].get("model").is_none(),
            "an empty model is absent"
        );
        assert_eq!(members[1]["model"], "gpt-5");
        assert_eq!(members[1]["member"], "role:b");
        assert_eq!(members[1]["tokens"]["cacheRead"], json!(3));
        assert_eq!(
            object_keys(&members[0])?,
            vec![
                "member",
                "provider",
                "tokens",
                "total",
                "costUsd",
                "pricedTotal"
            ]
        );
        // The cost is a JS number: ECMAScript formatting keeps small decimals
        // out of exponent notation.
        assert!(
            crate::js_json::json_string(&usage).contains(r#""costUsd":0.000003"#),
            "small cost must use JSON.stringify formatting"
        );
        assert_eq!(
            read_op(&conn, "read_token_usage", json!({"threadId": "missing"}))?,
            Value::Null
        );
        Ok(())
    }

    #[test]
    fn read_project_notes_matches_db_get_project_notes_shape() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        assert_eq!(
            read_op(&conn, "read_project_notes", json!({"projectId": "p1"}))?,
            Value::Null
        );
        conn.execute(
            "INSERT INTO project_notes (project_id, doc, todos, updated_at, revision) \
             VALUES \
               ('p1', '{\"model\":\"m\"}', '[{\"id\":\"todo-1\",\"text\":\"Ship\",\"done\":false}]', \
                '2026-01-02T00:00:00.000Z', 'rev-1'), \
               ('p2', NULL, 'not-json', '2026-01-03T00:00:00.000Z', NULL)",
            [],
        )
        .map_err(|e| e.to_string())?;

        let notes = read_op(&conn, "read_project_notes", json!({"projectId": "p1"}))?;
        assert_eq!(
            object_keys(&notes)?,
            vec!["projectId", "doc", "todos", "updatedAt", "revision"]
        );
        assert_eq!(notes["projectId"], "p1");
        assert_eq!(notes["doc"], json!({"model": "m"}));
        assert_eq!(
            notes["todos"],
            json!([{"id": "todo-1", "text": "Ship", "done": false}])
        );
        assert_eq!(
            notes["revision"], "190b2d3ab3d39a755921d8a9f9f1e254121598b7c3e493c0e2d556cc7315376f",
            "revision must hash JSON.stringify([revision, updatedAt, doc, todos])"
        );

        let invalid = read_op(&conn, "read_project_notes", json!({"projectId": "p2"}))?;
        assert_eq!(invalid["doc"], Value::Null);
        assert_eq!(invalid["todos"], json!([]));
        assert_eq!(
            invalid["revision"],
            "6f4cededa4a58b8562b9adff408494d7cbb496b946bf2c39931457cb17977167"
        );
        assert!(read_op(&conn, "read_project_notes", json!({})).is_err());
        Ok(())
    }

    fn insert_prompt(
        conn: &Connection,
        item_id: &str,
        position: i64,
        payload: &str,
        parent_item_id: Option<&str>,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO thread_runtime_items \
               (thread_id, item_id, position, type, state, payload, streams, parent_item_id) \
             VALUES ('t1', ?, ?, 'user_message', 'completed', ?, '{}', ?)",
            params![item_id, position, payload, parent_item_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[test]
    fn read_prompt_index_matches_db_read_thread_prompt_index() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_prompt(
            &conn,
            "p1",
            0,
            r#"{"content":[{"kind":"text","text":"hello"}]}"#,
            None,
        )?;
        insert_prompt(
            &conn,
            "p2",
            1,
            r#"{"content":[{"kind":"skill","pluginName":"ops"}]}"#,
            None,
        )?;
        insert_prompt(
            &conn,
            "p3",
            2,
            r#"{"content":[{"kind":"text","text":"   "},{"kind":"image","source":"attachment","name":"shot.png","path":"/tmp/shot.png"}]}"#,
            None,
        )?;
        insert_prompt(
            &conn,
            "p4",
            3,
            r#"{"content":[{"kind":"text","text":"automatic"}],"automatic":true}"#,
            None,
        )?;
        insert_prompt(
            &conn,
            "p5",
            4,
            r#"{"content":[{"kind":"text","text":"see "},{"kind":"mcp","name":"github"},{"kind":"file","path":"src/a.ts","source":"user"}]}"#,
            None,
        )?;
        insert_prompt(
            &conn,
            "child",
            5,
            r#"{"content":[{"kind":"text","text":"child"}]}"#,
            Some("p1"),
        )?;

        let page = read_op(
            &conn,
            "read_prompt_index",
            json!({"threadId": "t1", "maxPrompts": 3}),
        )?;
        assert_eq!(page["truncated"], Value::Bool(true));
        assert_eq!(
            page["prompts"],
            json!([
                {"itemId": "p2", "position": 1, "text": "@ops"},
                {"itemId": "p3", "position": 2, "text": "shot.png"},
                {"itemId": "p5", "position": 4, "text": "see @githubsrc/a.ts"},
            ])
        );
        assert_eq!(
            object_keys(&page["prompts"][0])?,
            vec!["itemId", "position", "text"]
        );

        let all = read_op(&conn, "read_prompt_index", json!({"threadId": "t1"}))?;
        assert_eq!(all["truncated"], Value::Bool(false));
        let ids: Vec<&str> = all["prompts"]
            .as_array()
            .ok_or("prompts missing")?
            .iter()
            .map(|prompt| prompt["itemId"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["p1", "p2", "p3", "p5"]);
        assert_eq!(all["prompts"][0]["text"], "hello");

        assert_eq!(
            read_op(&conn, "read_prompt_index", json!({"threadId": "missing"}))?,
            json!({"prompts": [], "truncated": false})
        );
        assert!(read_op(&conn, "read_prompt_index", json!({})).is_err());
        assert!(
            read_op(
                &conn,
                "read_prompt_index",
                json!({"threadId": "t1", "maxPrompts": -1})
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn read_schedule_runs_matches_db_list_schedule_runs_shape_and_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        for id in ["s1", "s2"] {
            conn.execute(
                "INSERT INTO scheduled_tasks \
                   (id, name, prompt, agent_kind, config, recurrence, enabled, last_status, \
                    created_at, updated_at) \
                 VALUES (?, 'S', 'do', 'claude', '{}', '{\"kind\":\"manual\"}', 1, 'never', \
                    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                [id],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute(
            "INSERT INTO scheduled_task_runs \
               (id, schedule_id, thread_id, scheduled_for, trigger, attempt, iteration, \
                started_at, completed_at, status, summary, error, result, automation_snapshot, \
                unread, archived_at) \
             VALUES \
               ('r1', 's1', 't1', '', 'scheduled', 1, 2, '2026-01-01T00:00:00.000Z', NULL, \
                'running', NULL, NULL, NULL, NULL, 0, NULL), \
               ('r2', 's1', 't1', '2026-01-02T00:00:00.000Z', 'manual', 2, 3, \
                '2026-01-02T00:00:00.000Z', '2026-01-02T01:00:00.000Z', 'succeeded', 'done', NULL, \
                '{\"outcome\":\"findings\",\"summary\":\"done\",\"severity\":\"warning\",\"unread\":false,\"archivedAt\":null,\"changedFiles\":[\"src/a.ts\"],\"stopReason\":null}', \
                '{\"version\":1,\"mode\":{\"kind\":\"new-thread\"},\"maxRuntimeSeconds\":600,\"maxIterations\":2,\"stopOnError\":true,\"misfirePolicy\":\"skip\",\"retryPolicy\":{\"kind\":\"none\"},\"completionPolicy\":{\"kind\":\"none\"}}', \
                1, '2026-01-03T00:00:00.000Z'), \
               ('r3', 's2', 't1', NULL, 'scheduled', 1, 1, '2026-01-04T00:00:00.000Z', NULL, \
                'running', NULL, NULL, NULL, NULL, 0, NULL)",
            [],
        )
        .map_err(|e| e.to_string())?;

        let runs = read_op(&conn, "read_schedule_runs", json!({"scheduleId": "s1"}))?;
        let runs = runs.as_array().ok_or("runs must be an array")?;
        let ids: Vec<&str> = runs
            .iter()
            .map(|run| run["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["r2", "r1"]);

        assert_eq!(
            object_keys(&runs[0])?,
            vec![
                "id",
                "scheduleId",
                "threadId",
                "scheduledFor",
                "trigger",
                "attempt",
                "iteration",
                "startedAt",
                "completedAt",
                "status",
                "summary",
                "error",
                "result",
                "automationSnapshot",
            ]
        );
        assert_eq!(runs[0]["trigger"], "manual");
        assert_eq!(runs[0]["attempt"], json!(2));
        assert_eq!(runs[0]["iteration"], json!(3));
        assert_eq!(runs[0]["completedAt"], "2026-01-02T01:00:00.000Z");
        assert_eq!(runs[0]["result"]["outcome"], "findings");
        assert_eq!(
            runs[0]["result"]["unread"],
            Value::Bool(true),
            "the ledger unread flag wins over the persisted copy"
        );
        assert_eq!(runs[0]["result"]["archivedAt"], "2026-01-03T00:00:00.000Z");
        assert_eq!(runs[0]["result"]["changedFiles"], json!(["src/a.ts"]));
        assert_eq!(
            runs[0]["automationSnapshot"]["maxRuntimeSeconds"],
            json!(600)
        );
        assert_eq!(runs[0]["automationSnapshot"]["misfirePolicy"], "skip");

        assert_eq!(runs[1]["trigger"], "scheduled");
        assert_eq!(
            runs[1]["scheduledFor"], "2026-01-01T00:00:00.000Z",
            "an empty scheduled_for falls back to started_at"
        );
        assert_eq!(runs[1]["completedAt"], Value::Null);
        assert_eq!(runs[1]["result"], Value::Null);
        assert_eq!(
            runs[1]["automationSnapshot"],
            json!({
                "version": 1,
                "mode": {"kind": "new-thread"},
                "maxRuntimeSeconds": 3600,
                "maxIterations": Value::Null,
                "stopOnError": false,
                "misfirePolicy": "coalesce",
                "retryPolicy": {"kind": "none"},
                "completionPolicy": {"kind": "none"},
            })
        );

        let limited = read_op(
            &conn,
            "read_schedule_runs",
            json!({"scheduleId": "s1", "limit": 1}),
        )?;
        assert_eq!(limited.as_array().map(Vec::len), Some(1));
        assert_eq!(limited[0]["id"], "r2");
        assert_eq!(
            read_op(
                &conn,
                "read_schedule_runs",
                json!({"scheduleId": "missing"})
            )?,
            json!([])
        );
        assert!(
            read_op(
                &conn,
                "read_schedule_runs",
                json!({"scheduleId": "s1", "limit": -1})
            )
            .is_err()
        );
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_runtime_item(
        conn: &Connection,
        item_id: &str,
        position: i64,
        item_type: &str,
        state: &str,
        payload: Option<&str>,
        streams: &str,
        parent_item_id: Option<&str>,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO thread_runtime_items \
               (thread_id, item_id, position, type, state, payload, streams, parent_item_id) \
             VALUES ('t1', ?, ?, ?, ?, ?, ?, ?)",
            params![
                item_id,
                position,
                item_type,
                state,
                payload,
                streams,
                parent_item_id
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[test]
    fn read_threads_page_pages_by_sort_order_and_id() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for (id, sort_order) in [("t2", 1), ("t3", 2)] {
            conn.execute(
                "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
                   sort_order, created_at, updated_at) \
                 VALUES (?, 'p1', ?, 'codex', '{}', 'inactive', 'none', ?, \
                   '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                params![id, id, sort_order],
            )
            .map_err(|e| e.to_string())?;
        }

        let first = read_op(&conn, "read_threads_page", json!({"query": {"limit": 2}}))?;
        let ids: Vec<&str> = first["threads"]
            .as_array()
            .ok_or("threads missing")?
            .iter()
            .map(|thread| thread["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["t1", "t2"]);
        let cursor = first["nextCursor"].as_str().ok_or("nextCursor missing")?;
        assert!(cursor.starts_with("tp1."));
        assert_eq!(
            decode_thread_page_cursor(cursor).map_err(|error| error.message)?,
            (1, "t2".to_string()),
            "the cursor names the last returned row"
        );

        let second = read_op(
            &conn,
            "read_threads_page",
            json!({"query": {"limit": 2, "cursor": cursor}}),
        )?;
        let ids: Vec<&str> = second["threads"]
            .as_array()
            .ok_or("threads missing")?
            .iter()
            .map(|thread| thread["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["t3"]);
        assert_eq!(second["nextCursor"], Value::Null);

        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) \
             VALUES ('p2', 'P2', 'posix', '/tmp/p2', 0, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
               sort_order, created_at, updated_at) \
             VALUES ('t4', 'p2', 'T4', 'claude', '{}', 'inactive', 'none', 0, \
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        let scoped = read_op(
            &conn,
            "read_threads_page",
            json!({"query": {"limit": 10, "projectId": "p2"}}),
        )?;
        assert_eq!(scoped["threads"][0]["id"], "t4");

        assert!(
            read_op(&conn, "read_threads_page", json!({"query": {"limit": 0}})).is_err(),
            "limit 0 is refused"
        );
        assert!(
            read_op(&conn, "read_threads_page", json!({"query": {"limit": 201}})).is_err(),
            "limit 201 is refused"
        );
        assert!(
            read_op(
                &conn,
                "read_threads_page",
                json!({"query": {"limit": 2, "cursor": "nope"}})
            )
            .is_err(),
            "a malformed cursor is refused"
        );
        assert!(read_op(&conn, "read_threads_page", json!({})).is_err());
        Ok(())
    }

    #[test]
    fn read_thread_runtime_items_matches_transcript_shape_and_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_runtime_item(
            &conn,
            "u1",
            0,
            "user_message",
            "completed",
            Some(r#"{"content":[{"kind":"text","text":"hello"}]}"#),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "a1",
            1,
            "assistant_message",
            "updated",
            Some(r#"{"model":"m"}"#),
            r#"{"assistant_text":"hi there"}"#,
            None,
        )?;
        insert_runtime_item(
            &conn,
            "sub:1",
            2,
            "tool_call",
            "completed",
            Some(r#"{"isCrossagent":true,"name":"Task — Claude · Opus · Opus · High"}"#),
            "{}",
            Some("a1"),
        )?;

        let items = read_op(
            &conn,
            "read_thread_runtime_items",
            json!({"threadId": "t1"}),
        )?;
        let items = items.as_array().ok_or("items must be an array")?;
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["u1", "a1", "sub:1"]);
        assert_eq!(items[0]["state"], "completed");
        assert_eq!(items[1]["state"], "updated");
        assert_eq!(items[2]["state"], "completed");
        assert_eq!(items[0]["payload"]["content"][0]["text"], "hello");
        assert_eq!(items[1]["streams"]["assistant_text"], "hi there");
        assert!(items[0].get("parentItemId").is_none());
        assert_eq!(items[2]["parentItemId"], "a1");

        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_items",
                json!({"threadId": "missing"})
            )?,
            json!([])
        );
        assert!(read_op(&conn, "read_thread_runtime_items", json!({})).is_err());
        Ok(())
    }

    #[test]
    fn read_thread_runtime_items_assembles_heads_and_elided_tails() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "s1",
            0,
            "assistant_message",
            Some(r#"{"model":"m"}"#),
            r#"{"assistant_text":"seed-"}"#,
        )?;
        let block: Vec<u8> = "block!"
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_heads \
               (head_id, thread_id, item_id, stream_key, stream_order, seed_chars, head_chars, \
                next_seq, open_seq, open_chars, head_wire_bytes, head_json_units, head_has_content, \
                head_last_unit) \
             VALUES (1, 't1', 's1', '\"assistant_text\"', 0, 5, 11, 1, 0, 6, 6, 6, 1, 33)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_head_blocks (head_id, seq, chars, data) \
             VALUES (1, 0, 6, ?)",
            params![block],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_state \
               (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) \
             VALUES ('t1', 's1', 'assistant_text', 2, 8, 42)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks \
               (thread_id, item_id, stream, seq, chars, text) \
             VALUES ('t1', 's1', 'assistant_text', 0, 5, 'tail-'), \
                    ('t1', 's1', 'assistant_text', 1, 3, 'end')",
            [],
        )
        .map_err(|e| e.to_string())?;
        // A legacy seed with no indexed head still joins its appended tail.
        insert_item(
            &conn,
            "legacy",
            1,
            "assistant_message",
            Some("{}"),
            r#"{"assistant_text":""}"#,
        )?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_state \
               (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) \
             VALUES ('t1', 'legacy', 'assistant_text', 1, 4, 4)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks \
               (thread_id, item_id, stream, seq, chars, text) \
             VALUES ('t1', 'legacy', 'assistant_text', 0, 4, 'tail')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let items = read_op(
            &conn,
            "read_thread_runtime_items",
            json!({"threadId": "t1"}),
        )?;
        assert_eq!(
            items[0]["streams"]["assistant_text"],
            "seed-block!\n[... poracode elided 42 characters of earlier output ...]\ntail-end"
        );
        assert_eq!(
            items[1]["streams"]["assistant_text"],
            "[... poracode elided 4 characters of earlier output ...]\ntail"
        );
        Ok(())
    }

    #[test]
    fn read_thread_runtime_items_after_returns_newer_evidence_ascending() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_runtime_item(
            &conn,
            "u1",
            0,
            "user_message",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "a1",
            1,
            "assistant_message",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "f1",
            2,
            "file_change",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "a2",
            3,
            "assistant_message",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;

        let items = read_op(
            &conn,
            "read_thread_runtime_items_after",
            json!({"threadId": "t1", "cursor": 1}),
        )?;
        let ids: Vec<&str> = items
            .as_array()
            .ok_or("items must be an array")?
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(
            ids,
            vec!["f1", "a2"],
            "newest-first query is returned oldest-first"
        );
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_items_after",
                json!({"threadId": "t1", "cursor": 3})
            )?,
            json!([])
        );
        assert!(
            read_op(
                &conn,
                "read_thread_runtime_items_after",
                json!({"threadId": "t1"})
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn read_thread_runtime_item_honors_include_streams_and_missing_rows() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_runtime_item(
            &conn,
            "a1",
            0,
            "assistant_message",
            "updated",
            Some(r#"{"model":"m"}"#),
            r#"{"assistant_text":"hello"}"#,
            Some("parent"),
        )?;

        let full = read_op(
            &conn,
            "read_thread_runtime_item",
            json!({"threadId": "t1", "itemId": "a1"}),
        )?;
        assert_eq!(full["streams"]["assistant_text"], "hello");
        assert_eq!(full["parentItemId"], "parent");

        let metadata = read_op(
            &conn,
            "read_thread_runtime_item",
            json!({"threadId": "t1", "itemId": "a1", "options": {"includeStreams": false}}),
        )?;
        assert_eq!(metadata["streams"], json!({}));
        assert_eq!(metadata["payload"], json!({"model": "m"}));
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_item",
                json!({"threadId": "t1", "itemId": "missing"})
            )?,
            Value::Null
        );
        assert!(read_op(&conn, "read_thread_runtime_item", json!({"threadId": "t1"})).is_err());
        Ok(())
    }

    #[test]
    fn runtime_reads_fall_back_for_payload_origins_and_externalized_images() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_runtime_item(
            &conn,
            "f1",
            0,
            "file_change",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        conn.execute(
            "INSERT INTO thread_runtime_item_payload_origins \
               (thread_id, item_id, format_owner_key, origin_format_version) \
             VALUES ('t1', 'f1', 'fixture.format-a', 1)",
            [],
        )
        .map_err(|e| e.to_string())?;
        let origins = read_op(
            &conn,
            "read_thread_runtime_item",
            json!({"threadId": "t1", "itemId": "f1"}),
        )?;
        assert_eq!(origins["$poracodeRustReadFallback"], "payload-origin");
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_items",
                json!({"threadId": "t1"})
            )?["$poracodeRustReadFallback"],
            "payload-origin"
        );

        // Replacing the item clears its origins; an externalized image stub now
        // needs the Node rehydration path.
        let stub = r#"{"images":[{"$poracodeInlineImageBlob":1,"hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","mime":"image/png","bytes":8}]}"#;
        conn.execute(
            "UPDATE thread_runtime_items SET payload = ? WHERE item_id = 'f1'",
            [stub],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO runtime_inline_image_blobs \
               (blob_hash, encoding, header, mime, raw_bytes, inline_utf8_bytes, width, height) \
             VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', \
               'raw_base64', '', 'image/png', X'00', 8, NULL, NULL)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_image_refs (thread_id, item_id, path_json, blob_hash) \
             VALUES ('t1', 'f1', '\"images[0]\"', \
               'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')",
            [],
        )
        .map_err(|e| e.to_string())?;
        let images = read_op(
            &conn,
            "read_thread_runtime_item",
            json!({"threadId": "t1", "itemId": "f1"}),
        )?;
        assert_eq!(images["$poracodeRustReadFallback"], "inline-image");

        let stubs = read_op(
            &conn,
            "read_thread_runtime_item",
            json!({
                "threadId": "t1",
                "itemId": "f1",
                "options": {"rehydrateInlineImages": false}
            }),
        )?;
        assert_eq!(
            stubs["payload"]["images"][0]["$poracodeInlineImageBlob"], 1,
            "an explicit no-rehydrate read keeps the stub"
        );
        assert!(stubs.get("$poracodeRustReadFallback").is_none());
        Ok(())
    }

    #[test]
    fn read_latest_thread_goal_returns_newest_goal_without_tails() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        assert_eq!(
            read_op(&conn, "read_latest_thread_goal", json!({"threadId": "t1"}))?,
            Value::Null
        );
        insert_runtime_item(
            &conn,
            "goal-1",
            0,
            "goal",
            "completed",
            Some(r#"{"text":"old"}"#),
            r#"{"assistant_text":"old"}"#,
            None,
        )?;
        insert_runtime_item(
            &conn,
            "goal-2",
            1,
            "goal",
            "updated",
            Some(r#"{"text":"new"}"#),
            r#"{"assistant_text":"head"}"#,
            None,
        )?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_state \
               (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) \
             VALUES ('t1', 'goal-2', 'assistant_text', 1, 4, 4)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_chunks \
               (thread_id, item_id, stream, seq, chars, text) \
             VALUES ('t1', 'goal-2', 'assistant_text', 0, 4, 'tail')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let goal = read_op(&conn, "read_latest_thread_goal", json!({"threadId": "t1"}))?;
        assert_eq!(goal["id"], "goal-2");
        assert_eq!(goal["state"], "updated");
        assert_eq!(goal["payload"]["text"], "new");
        assert_eq!(
            goal["streams"]["assistant_text"], "head",
            "stream tails are intentionally excluded from the latest-goal read"
        );
        assert!(read_op(&conn, "read_latest_thread_goal", json!({})).is_err());
        Ok(())
    }

    #[test]
    fn read_thread_conversation_page_pages_top_level_messages() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_runtime_item(
            &conn,
            "u1",
            0,
            "user_message",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "a1",
            1,
            "assistant_message",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "u2",
            2,
            "user_message",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "a2",
            3,
            "assistant_message",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "tool",
            4,
            "tool_call",
            "completed",
            Some("{}"),
            "{}",
            None,
        )?;
        insert_runtime_item(
            &conn,
            "child",
            5,
            "user_message",
            "completed",
            Some("{}"),
            "{}",
            Some("u2"),
        )?;

        let tail = read_op(
            &conn,
            "read_thread_conversation_page",
            json!({"threadId": "t1", "limit": 2}),
        )?;
        let ids: Vec<&str> = tail["items"]
            .as_array()
            .ok_or("items missing")?
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["u2", "a2"]);
        assert_eq!(tail["nextCursor"], json!(2));

        let older = read_op(
            &conn,
            "read_thread_conversation_page",
            json!({"threadId": "t1", "beforePosition": 2, "limit": 2}),
        )?;
        let ids: Vec<&str> = older["items"]
            .as_array()
            .ok_or("items missing")?
            .iter()
            .map(|item| item["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["u1", "a1"]);
        assert_eq!(older["nextCursor"], Value::Null);

        let empty = read_op(
            &conn,
            "read_thread_conversation_page",
            json!({"threadId": "t1", "limit": 0}),
        )?;
        assert_eq!(empty, json!({"items": [], "nextCursor": null}));
        assert_eq!(
            read_op(
                &conn,
                "read_thread_conversation_page",
                json!({"threadId": "missing", "limit": 2})
            )?,
            json!({"items": [], "nextCursor": null})
        );
        Ok(())
    }

    #[test]
    fn read_legacy_thread_catalog_pages_threads_and_summarizes_non_archived() -> Result<(), String>
    {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "i1",
            0,
            "assistant_message",
            Some("{}"),
            r#"{"assistant_text":"one"}"#,
        )?;
        insert_item(
            &conn,
            "i2",
            1,
            "tool_call",
            Some("{}"),
            r#"{"assistant_text":"two"}"#,
        )?;
        conn.execute(
            "INSERT INTO thread_context_usage (thread_id, usage) VALUES ('t1', ?)",
            [r#"{"usedTokens":12,"maxTokens":100}"#],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
               archived, sort_order, created_at, updated_at) \
             VALUES ('t2', 'p1', 'Archived', 'claude', '{}', 'inactive', 'none', 1, 1, \
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let catalog = read_op(
            &conn,
            "read_legacy_thread_catalog",
            json!({"query": {"limit": 10}}),
        )?;
        let ids: Vec<&str> = catalog["threads"]
            .as_array()
            .ok_or("threads missing")?
            .iter()
            .map(|thread| thread["id"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(ids, vec!["t1", "t2"]);
        assert_eq!(catalog["nextCursor"], Value::Null);
        let summaries = catalog["summaries"]
            .as_object()
            .ok_or("summaries missing")?;
        assert_eq!(summaries.len(), 1, "archived threads get no summary");
        let summary = &summaries["t1"];
        assert_eq!(summary["itemCount"], json!(2));
        assert_eq!(summary["latestItemId"], "i2");
        assert_eq!(summary["latestItemType"], "tool_call");
        assert_eq!(summary["latestItemState"], "completed");
        assert_eq!(
            summary["contextUsage"],
            json!({"usedTokens": 12, "maxTokens": 100})
        );

        let scoped = read_op(
            &conn,
            "read_legacy_thread_catalog",
            json!({
                "query": {
                    "limit": 1,
                    "cursor": encode_thread_page_cursor(0, "t1")
                }
            }),
        )?;
        assert_eq!(scoped["threads"][0]["id"], "t2");
        assert_eq!(scoped["summaries"], json!({}));
        assert!(read_op(&conn, "read_legacy_thread_catalog", json!({})).is_err());
        Ok(())
    }
}
