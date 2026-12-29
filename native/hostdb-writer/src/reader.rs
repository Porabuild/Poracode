//! Read operations served by the Rust writer (`read_handoff_transcript`,
//! `read_projects`, `read_threads`, `read_threads_page`, `read_tray_snapshot`,
//! `read_state_keys`, `read_schedules`, `read_thread_runtime_cursor`,
//! `read_completed_turns`, `read_context_usage`, `read_token_usage`,
//! `read_project_notes`, `read_prompt_index`, `read_schedule_runs`,
//! `read_thread_open_request_items`,
//! `read_thread_runtime_items`, `read_thread_runtime_items_after`,
//! `read_thread_runtime_item`, `read_latest_thread_goal`,
//! `read_thread_conversation_page`, `read_legacy_thread_catalog`,
//! `read_thread_runtime_page`, `read_committed_runtime_snapshot`,
//! `read_conversation_search`,
//! `read_profile_core_stats`, `read_profile_token_stats`,
//! `read_legacy_shell_catalog`, `read_catalog_thread_page`,
//! `read_catalog_project_page`, `read_catalog_project_phase1`,
//! `read_catalog_project_summaries`, `read_catalog_shell`,
//! `read_bounded_snapshot`, `read_bounded_history_items`,
//! `read_completed_turn_page`).
//!
//! Handoff returns a budgeted plain-text transcript. Only the rows selected
//! for display cross the process boundary, without their raw payloads.
//!
//! The catalog/state/tray/schedule reads mirror the TypeScript row mappers in
//! `src/host/db/rowMappers.ts`, `projectsThreads.ts`, `schedules.ts`, and
//! `databaseRpc.ts`. They select only the columns each projection needs and
//! preserve the TypeScript list order (`sort_order ASC, rowid ASC` for
//! projects/threads, `created_at ASC` for schedules) and the JS truthiness
//! rules for optional fields (an empty string is absent).

use std::collections::HashMap;

use base64::Engine as _;
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::js_json::json_string;
use crate::writer::{Cached, OpResult, failed, req_str, sql_failed};

pub(crate) mod fork;
pub(crate) mod handoff;
pub(crate) mod lookup;
pub(crate) mod timers;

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
pub(crate) fn assemble_streams(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    seed_raw: Option<&str>,
) -> OpResult<Map<String, Value>> {
    let seed: Map<String, Value> = seed_raw
        .and_then(crate::export_session::parse_stored)
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default();

    let mut heads: Vec<(i64, String, i64)> = Vec::new();
    {
        let mut stmt = conn
            .prepare_cached(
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
            .prepare_cached(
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
                data.as_chunks::<2>()
                    .0
                    .iter()
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
            );
        }
        head_texts.insert(stream, String::from_utf16_lossy(&units));
    }

    let mut elided: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare_cached(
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
            .prepare_cached(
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

/// The message catalog's `modelSelection.unsupportedStoredData`.
pub const UNSUPPORTED_SELECTION: &str =
    "These model settings contain unsupported selection data. Update the app before changing them.";

/// Whether the stored value is the recognized v1 selection-binding record.
/// Mirrors `isRecognizedSelectionBinding` in `src/shared/selectionBinding.ts`
/// closely enough for the read projection: strict keys, literal
/// version/kind, owner shape, nonempty model, and a nonempty carrier map with
/// exact value types.
pub fn is_recognized_selection_binding(value: &Value) -> bool {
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

/// Canonical values accepted by `threadModeSchema` (`src/shared/contracts/common.ts`).
pub const VALID_THREAD_MODES: [&str; 3] = ["agent", "plan", "autopilot"];

/// Whether `value` is a recognized `threadModeSchema` mode.
pub fn is_recognized_thread_mode(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|mode| VALID_THREAD_MODES.contains(&mode))
}

/// Remove an unrecognized `mode` key from a config map without touching
/// `approvalPolicy` or any other field.
pub fn strip_unrecognized_thread_mode(record: &mut Map<String, Value>) {
    if record
        .get("mode")
        .is_some_and(|mode| !is_recognized_thread_mode(mode))
    {
        let _ = record.remove("mode");
    }
}

/// Reject an explicit `mode` field on a config object when it is not one of
/// `VALID_THREAD_MODES` (including explicit `null`). Omitted `mode` or a
/// non-object `config` is accepted.
pub fn validate_optional_thread_mode(config: &Value, field: &str) -> Result<(), String> {
    if let Some(mode) = config.get("mode")
        && !is_recognized_thread_mode(mode)
    {
        return Err(format!(
            "Invalid {field}; expected {}.",
            VALID_THREAD_MODES.join(", ")
        ));
    }
    Ok(())
}

/// Project a persisted thread/draft/schedule config for read responses:
/// removes unrecognized `selectionBinding` stamps and legacy/invalid `mode`
/// values (treating them as unset without changing `approvalPolicy` or other
/// keys) so older rows never fail client wire validation.
pub(crate) fn project_persisted_config(mut value: Value) -> Value {
    if let Some(record) = value.as_object_mut() {
        let unrecognized_binding = record
            .get("selectionBinding")
            .is_some_and(|binding| !is_recognized_selection_binding(binding));
        if unrecognized_binding {
            let _ = record.remove("selectionBinding");
        }
        strip_unrecognized_thread_mode(record);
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

const PROJECT_COLUMNS: &str = "id, name, icon, location_kind, location_path, \
     location_distro, location_linux_path, location_unc_path, last_draft_config, scripts, \
     search_settings, worktree_location, mcp_servers, gh_account, worktree_base_branch, \
     pinned_branches, plugin_overrides, workspace_id, disabled, created_at";

pub(crate) struct ProjectRow {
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

pub(crate) fn project_location(
    kind: &str,
    path: Option<String>,
    distro: Option<String>,
    linux_path: Option<String>,
    unc_path: Option<String>,
) -> Value {
    let mut location = Map::new();
    match kind {
        "wsl" => {
            location.insert("kind".into(), Value::String("wsl".into()));
            location.insert("distro".into(), text_or_null(distro));
            location.insert("linuxPath".into(), text_or_null(linux_path));
            location.insert("uncPath".into(), text_or_null(unc_path));
        }
        "posix" => {
            location.insert("kind".into(), Value::String("posix".into()));
            location.insert("path".into(), text_or_null(path));
        }
        // The TypeScript mapper treats every other persisted kind as Windows.
        _ => {
            location.insert("kind".into(), Value::String("windows".into()));
            location.insert("path".into(), text_or_null(path));
        }
    }
    Value::Object(location)
}

const PROJECT_ICON_CACHE_KEY: &str = "project-icon-cache:v1";
const MAX_PROJECT_ICON_DATA_URL_BYTES: usize = 64 * 1024;
const WSL_DRVFS_MOUNT_PREFIX: &str = "/mnt/";

#[derive(Clone)]
pub(crate) struct CachedProjectIconEntry {
    key: String,
    data_url: Option<String>,
}

fn is_valid_project_icon_data_url(value: &str) -> bool {
    if value.is_empty() || value.len() > MAX_PROJECT_ICON_DATA_URL_BYTES {
        return false;
    }
    let Some(rest) = value.strip_prefix("data:image/") else {
        return false;
    };
    let Some((mime, payload)) = rest.split_once(";base64,") else {
        return false;
    };
    if !matches!(
        mime,
        "png" | "webp" | "svg+xml" | "jpeg" | "x-icon" | "vnd.microsoft.icon"
    ) {
        return false;
    }
    !payload.is_empty()
        && payload
            .bytes()
            .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' | b'='))
}

fn parse_project_icon_cache(raw: &str) -> HashMap<String, CachedProjectIconEntry> {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return HashMap::new();
    };
    let Some(obj) = parsed.as_object() else {
        return HashMap::new();
    };
    if obj.get("version").and_then(Value::as_f64) != Some(1.0) {
        return HashMap::new();
    }
    let Some(entries_obj) = obj.get("entries").and_then(Value::as_object) else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for (project_id, entry_val) in entries_obj {
        let Some(entry) = entry_val.as_object() else {
            continue;
        };
        let Some(key) = entry.get("key").and_then(Value::as_str) else {
            continue;
        };
        let Some(version) = entry.get("discoveryVersion") else {
            continue;
        };
        if !version.is_number() {
            continue;
        }
        let data_url = match entry.get("dataUrl") {
            Some(Value::Null) => None,
            Some(Value::String(url)) if is_valid_project_icon_data_url(url) => Some(url.clone()),
            _ => continue,
        };
        out.insert(
            project_id.clone(),
            CachedProjectIconEntry {
                key: key.to_string(),
                data_url,
            },
        );
    }
    out
}

pub(crate) fn read_project_icon_cache_entries(
    conn: &Connection,
) -> HashMap<String, CachedProjectIconEntry> {
    let Ok(Some(raw)) = conn
        .prepare_cached("SELECT value FROM app_state WHERE key = ?")
        .and_then(|mut stmt| {
            stmt.query_row([PROJECT_ICON_CACHE_KEY], |row| row.get::<_, String>(0))
                .optional()
        })
    else {
        return HashMap::new();
    };
    parse_project_icon_cache(&raw)
}

fn is_project_icon_token(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

enum ParsedProjectIconSpec<'a> {
    Disabled,
    File(&'a str),
    Auto,
}

fn parse_project_icon_spec(icon: Option<&str>) -> ParsedProjectIconSpec<'_> {
    let Some(icon) = icon.filter(|value| !value.is_empty()) else {
        return ParsedProjectIconSpec::Auto;
    };
    if icon == "auto" {
        return ParsedProjectIconSpec::Auto;
    }
    if icon == "none" {
        return ParsedProjectIconSpec::Disabled;
    }
    if let Some(rest) = icon.strip_prefix("lucide:") {
        let mut parts = rest.split(':');
        let Some(name) = parts.next() else {
            return ParsedProjectIconSpec::Auto;
        };
        let color = parts.next();
        if parts.next().is_some() || !is_project_icon_token(name) {
            return ParsedProjectIconSpec::Auto;
        }
        if color.is_some_and(|c| !is_project_icon_token(c)) {
            return ParsedProjectIconSpec::Auto;
        }
        return ParsedProjectIconSpec::Disabled;
    }
    if let Some(path) = icon.strip_prefix("file:") {
        let bytes = path.as_bytes();
        let has_drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
        if path.is_empty()
            || path.contains('\0')
            || path.starts_with('/')
            || has_drive
            || path.contains('\\')
            || path.split('/').any(|seg| seg.is_empty() || seg == "..")
        {
            return ParsedProjectIconSpec::Auto;
        }
        return ParsedProjectIconSpec::File(path);
    }
    ParsedProjectIconSpec::Auto
}

fn wsl_drvfs_to_windows_path(linux_path: &str) -> Option<String> {
    let after_mnt = linux_path.strip_prefix(WSL_DRVFS_MOUNT_PREFIX)?;
    let mut bytes = after_mnt.bytes();
    let drive = bytes.next()?;
    if !drive.is_ascii_lowercase() {
        return None;
    }
    let rest = match bytes.next() {
        None => "",
        Some(b'/') => &after_mnt[2..],
        Some(_) => return None,
    };
    let windows_rest: Vec<&str> = rest.split('/').filter(|seg| !seg.is_empty()).collect();
    Some(format!(
        "{}:\\{}",
        (drive as char).to_ascii_uppercase(),
        windows_rest.join("\\")
    ))
}

/// What a cached icon was resolved for: `{folder}|auto` or `{folder}|file:{path}`.
pub fn project_icon_cache_key(
    id: &str,
    icon: Option<&str>,
    location_kind: &str,
    location_path: Option<&str>,
    location_linux_path: Option<&str>,
    location_unc_path: Option<&str>,
) -> Option<String> {
    if crate::migrations::transforms::is_home_project_id(id) {
        return None;
    }
    let spec_key = match parse_project_icon_spec(icon) {
        ParsedProjectIconSpec::Disabled => return None,
        ParsedProjectIconSpec::File(path) => format!("file:{path}"),
        ParsedProjectIconSpec::Auto => "auto".to_string(),
    };
    let root_path = if location_kind == "wsl" {
        location_linux_path
            .and_then(wsl_drvfs_to_windows_path)
            .or_else(|| location_unc_path.map(str::to_string))
    } else {
        location_path.map(str::to_string)
    }?;
    if root_path.is_empty() {
        return None;
    }
    Some(format!("{root_path}|{spec_key}"))
}

fn cached_project_icon_url<'a>(
    icon_cache: &'a HashMap<String, CachedProjectIconEntry>,
    id: &str,
    icon: Option<&str>,
    location_kind: &str,
    location_path: Option<&str>,
    location_linux_path: Option<&str>,
    location_unc_path: Option<&str>,
) -> Option<&'a str> {
    let entry = icon_cache.get(id)?;
    let key = project_icon_cache_key(
        id,
        icon,
        location_kind,
        location_path,
        location_linux_path,
        location_unc_path,
    )?;
    if entry.key != key {
        return None;
    }
    entry.data_url.as_deref()
}

pub(crate) fn project_value_with_icon_cache(
    row: ProjectRow,
    icon_cache: Option<&HashMap<String, CachedProjectIconEntry>>,
) -> OpResult<Value> {
    let cached_icon_url = icon_cache.and_then(|cache| {
        cached_project_icon_url(
            cache,
            &row.id,
            row.icon.as_deref(),
            &row.location_kind,
            row.location_path.as_deref(),
            row.location_linux_path.as_deref(),
            row.location_unc_path.as_deref(),
        )
        .map(str::to_string)
    });
    let mut project = Map::new();
    project.insert("id".into(), Value::String(row.id));
    project.insert("name".into(), Value::String(row.name));
    if let Some(icon) = non_empty(row.icon) {
        project.insert("icon".into(), Value::String(icon));
    }
    if let Some(icon_data_url) = cached_icon_url {
        project.insert("iconDataUrl".into(), Value::String(icon_data_url));
    }
    project.insert(
        "location".into(),
        project_location(
            &row.location_kind,
            row.location_path,
            row.location_distro,
            row.location_linux_path,
            row.location_unc_path,
        ),
    );
    if let Some(value) = parse_json_column(row.last_draft_config, "projects.last_draft_config")? {
        project.insert("lastDraftConfig".into(), project_persisted_config(value));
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
pub fn op_read_projects(conn: &Connection, params: &Value) -> OpResult<Value> {
    let limit = match params.get("limit") {
        Some(value) => value
            .as_i64()
            .filter(|n| *n > 0)
            .ok_or_else(|| crate::writer::failed("invalid project limit"))?,
        None => -1,
    };
    let icon_cache = read_project_icon_cache_entries(conn);
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {PROJECT_COLUMNS} FROM projects ORDER BY sort_order ASC, rowid ASC LIMIT ?"
        ))
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([limit], read_project_row)
        .map_err(sql_failed)?;
    let mut projects = Vec::new();
    for row in rows {
        projects.push(project_value_with_icon_cache(
            row.map_err(sql_failed)?,
            Some(&icon_cache),
        )?);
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
    let config = project_persisted_config(required_json_column(&row.config, "threads.config")?);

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

/// Read the admin response before releasing the edit transaction.
pub(crate) fn edited_thread(conn: &Connection, id: &str) -> OpResult<Value> {
    let sql = format!("SELECT {THREAD_COLUMNS} FROM threads WHERE id=?");
    let mut thread = thread_value(
        conn.query_row(&sql, [id], read_thread_row)
            .map_err(sql_failed)?,
    )?;
    crate::writer::thread_pull_requests::attach_for_thread(conn, &mut thread)?;
    Ok(thread)
}

/// One read transaction for all lookups of a list, unless the caller has one.
/// Otherwise each lookup locks the file again, and may see a later state.
fn read_snapshot(conn: &Connection) -> OpResult<Option<rusqlite::Transaction<'_>>> {
    if !conn.is_autocommit() {
        return Ok(None);
    }
    conn.unchecked_transaction().map(Some).map_err(sql_failed)
}

/// Full thread catalog, ordered exactly like `dbGetThreads`.
pub fn op_read_threads(conn: &Connection, _params: &Value) -> OpResult<Value> {
    let _snapshot = read_snapshot(conn)?;
    let sql = format!("SELECT {THREAD_COLUMNS} FROM threads ORDER BY sort_order ASC, rowid ASC");
    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let rows = stmt.query_map([], read_thread_row).map_err(sql_failed)?;
    let mut threads = Vec::new();
    for row in rows {
        threads.push(thread_value(row.map_err(sql_failed)?)?);
    }
    crate::writer::thread_pull_requests::attach_for_threads(conn, &mut threads)?;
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
     last_completed_at, last_status, last_result, last_error, created_at, updated_at, \
     repositories FROM scheduled_tasks";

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
    repositories: Option<String>,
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
        repositories: row.get(18)?,
    })
}

fn schedule_value(row: ScheduleRow) -> OpResult<Value> {
    let config =
        project_persisted_config(required_json_column(&row.config, "scheduled_tasks.config")?);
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
    if let Some(chosen) = parse_json_column(row.repositories, "scheduled_tasks.repositories")? {
        schedule.insert("repositories".into(), chosen);
    }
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

pub fn read_schedule(conn: &Connection, id: &str) -> OpResult<Option<Value>> {
    timers::get(conn, id)?.map(schedule_value).transpose()
}

/// All schedules, ordered exactly like `dbGetSchedules`.
pub fn op_read_schedules(conn: &Connection, _params: &Value) -> OpResult<Value> {
    let mut stmt = conn
        .prepare(&format!("{SCHEDULE_SELECT} ORDER BY created_at ASC"))
        .map_err(sql_failed)?;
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
    crate::writer::notes::read(conn, params)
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

pub(crate) mod schedule_runs;
pub use schedule_runs::{op_read_schedule_runs, schedule_run_result};

// ── Thread pages, runtime history, and legacy thread catalog ─────────

const THREAD_PAGE_CURSOR_PREFIX: &str = "tp1.";
// Full-image reads cross the hostdb writer bridge. Its batch capture budget
// is 256 MiB (rustWriter.ts). This is separate from the legacy stored-byte
// reservation: base64 and multiple placements can expand a valid selection.
pub(crate) const INLINE_IMAGE_RESPONSE_BUDGET: i64 = 256 * 1024 * 1024;
const RUNTIME_ITEM_COLUMNS: &str =
    "item_id, position, type, state, payload, streams, parent_item_id";
const TOP_LEVEL_CONVERSATION_PREDICATE: &str =
    "parent_item_id IS NULL AND type IN ('user_message', 'assistant_message')";

/// `encodeDbThreadPageCursor`: `tp1.` + base64url of `{s,i}`.
fn encode_thread_page_cursor(sort_order: SortKey, id: &str) -> String {
    let payload = crate::js_json::json_string(&sort_order.cursor(id));
    format!(
        "{THREAD_PAGE_CURSOR_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.as_bytes())
    )
}

/// `decodeDbThreadPageCursor`: strict prefix, base64url JSON, a sort key,
/// nonempty string `i`.
fn decode_thread_page_cursor(cursor: &str) -> OpResult<(SortKey, String)> {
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
    let sort_order = SortKey::from_cursor(record).ok_or_else(malformed)?;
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
    cursor: Option<(SortKey, String)>,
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
    sort_order: SortKey,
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
        bind.push(sort_order.bind());
        bind.push(sort_order.bind());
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
                sort_order: SortKey::read(row, 34)?,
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
    let _snapshot = read_snapshot(conn)?;
    let (rows, next_cursor) = read_thread_page_rows(conn, &query)?;
    let mut threads = Vec::with_capacity(rows.len());
    for row in rows {
        threads.push(thread_value(row.thread)?);
    }
    crate::writer::thread_pull_requests::attach_for_threads(conn, &mut threads)?;
    Ok(serde_json::json!({
        "threads": threads,
        "nextCursor": next_cursor.map_or(Value::Null, Value::String),
    }))
}

/// `dbReadThreadRuntimeSummaries`: item count, latest item metadata, and the
/// parsed context usage for every requested thread.
fn runtime_summaries(conn: &Connection, thread_ids: &[String]) -> OpResult<Value> {
    let mut seen = std::collections::HashSet::with_capacity(thread_ids.len());
    let unique: Vec<&str> = thread_ids
        .iter()
        .map(String::as_str)
        .filter(|id| !id.is_empty() && seen.insert(*id))
        .collect();
    let mut summaries = Map::new();
    for id in &unique {
        summaries.insert((*id).to_owned(), serde_json::json!({"itemCount": 0}));
    }
    if unique.is_empty() {
        return Ok(Value::Object(summaries));
    }
    let placeholders = vec!["?"; unique.len()].join(", ");
    let wanted = vec!["(?)"; unique.len()].join(", ");
    let sql = format!(
        "WITH wanted(thread_id) AS (VALUES {wanted}) \
         SELECT w.thread_id, \
           (SELECT count(*) FROM thread_runtime_items WHERE thread_id = w.thread_id), \
           r.item_id, r.type, r.state \
         FROM wanted w JOIN thread_runtime_items r ON r.thread_id = w.thread_id \
           AND r.item_id = (SELECT item_id FROM thread_runtime_items \
             WHERE thread_id = w.thread_id ORDER BY position DESC, rowid ASC LIMIT 1)"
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
    crate::writer::thread_pull_requests::attach_for_threads(&tx, &mut threads)?;
    tx.commit().map_err(sql_failed)?;
    Ok(serde_json::json!({
        "threads": threads,
        "nextCursor": next_cursor.map_or(Value::Null, Value::String),
        "summaries": summaries,
    }))
}

// ── Runtime history reads ───────────────────────────────────────────

#[derive(Clone)]
struct RuntimeItemRow {
    item_id: String,
    position: i64,
    item_type: String,
    state: String,
    payload: Option<String>,
    streams: Option<String>,
    parent_item_id: Option<String>,
    has_children: bool,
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
        has_children: false,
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
    crate::export_session::parse_stored(raw.filter(|text| !text.is_empty())?)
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

fn runtime_item_value(
    conn: &Connection,
    thread_id: &str,
    row: &RuntimeItemRow,
    include_streams: bool,
    include_tails: bool,
) -> OpResult<Value> {
    let streams = if include_streams {
        crate::export_session::live_streams(
            conn,
            thread_id,
            &row.item_id,
            row.streams.as_deref(),
            include_tails,
        )
        .map_err(|e| failed(e.message))?
    } else {
        Some(Value::Object(Map::new()))
    };
    let mut item = Map::new();
    item.insert("id".into(), Value::String(row.item_id.clone()));
    item.insert("type".into(), Value::String(row.item_type.clone()));
    item.insert(
        "state".into(),
        Value::String(runtime_item_state(&row.state).to_string()),
    );
    if let Some(mut payload) = parsed_payload(row.payload.as_deref()) {
        // Older hosts dropped the source. Only attachment segments carried a MIME type.
        if row.item_type == "user_message"
            && let Some(blocks) = payload.get_mut("content").and_then(Value::as_array_mut)
        {
            for block in blocks {
                if block["kind"] == "file"
                    && block.get("source").is_none()
                    && block["mimeType"]
                        .as_str()
                        .is_some_and(|mime| mime.starts_with("image/"))
                {
                    block["source"] = Value::from("attachment");
                }
            }
        }
        item.insert("payload".into(), payload);
    }
    if let Some(streams) = streams {
        item.insert("streams".into(), streams);
    }
    if let Some(parent) = row
        .parent_item_id
        .as_deref()
        .filter(|text| !text.is_empty())
    {
        item.insert("parentItemId".into(), Value::String(parent.to_string()));
    }
    Ok(Value::Object(item))
}

#[path = "reader/transfer.rs"]
pub(crate) mod transfer;

/// Stage a settled thread transcript (`items.json.gz`) for a thread transfer.
pub fn stage_thread_transfer(database: &std::path::Path, params: &Value) -> OpResult<Value> {
    transfer::Export::pin(database, params)?.stage()
}

#[path = "reader/inline_images.rs"]
pub(crate) mod inline_images;

/// The history reference projection, for a payload already persisted but still
/// travelling inline on a live event.
pub fn reference_inline_images(thread_id: &str, item_id: &str, payload: &mut Value) {
    inline_images::reference_inline_images(
        thread_id,
        item_id,
        payload,
        &mut inline_images::Previews::default(),
    );
}

/// Whether an item of the thread has output after its stored head. Only streams of
/// more than 256,000 characters do, and without one no item needs its own lookups.
fn has_stream_tails(conn: &Connection, thread_id: &str) -> OpResult<bool> {
    conn.query_row_cached(
        "SELECT EXISTS(SELECT 1 FROM thread_runtime_item_stream_chunks WHERE thread_id = ?1) \
         OR EXISTS(SELECT 1 FROM thread_runtime_item_stream_state WHERE thread_id = ?1)",
        [thread_id],
        |row| row.get(0),
    )
    .map_err(sql_failed)
}

/// Map rows to the persisted wire shape in one database snapshot.
fn materialize_runtime_items(
    conn: &Connection,
    thread_id: &str,
    rows: &[RuntimeItemRow],
    include_streams: bool,
    include_tails: bool,
    rehydrate_inline_images: bool,
) -> OpResult<Value> {
    let mut budget = INLINE_IMAGE_RESPONSE_BUDGET;
    let mut items = Vec::with_capacity(rows.len());
    // For one or two items their own lookups cost no more than this check.
    let include_tails = include_tails && (rows.len() < 3 || has_stream_tails(conn, thread_id)?);
    for row in rows {
        let mut item = runtime_item_value(conn, thread_id, row, include_streams, include_tails)?;
        if let (Some(raw), Some(payload)) = (row.payload.as_deref(), item.get_mut("payload")) {
            let delta = if rehydrate_inline_images && raw.contains(INLINE_IMAGE_STUB_MARKER) {
                let Some(delta) =
                    inline_images::rehydrate(conn, thread_id, &row.item_id, payload, &mut budget)?
                else {
                    return Err(failed(
                        "Expanded image data exceeds the native response limit. Read a smaller page or request image references.",
                    ));
                };
                delta
            } else {
                0
            };
            crate::export_session::projections::project_for_read(
                conn,
                thread_id,
                &row.item_id,
                &row.item_type,
                payload,
                raw,
                delta,
            )
            .map_err(|e| failed(e.message))?;
        }
        items.push(item);
    }
    Ok(Value::Array(items))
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

/// MCP request previews should never materialize the surrounding transcript.
pub fn op_read_thread_open_request_items(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let sql = format!(
        "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
         WHERE thread_id = ? AND type GLOB '*request*' AND state <> 'completed' \
         ORDER BY position ASC"
    );
    let rows = query_runtime_items(&tx, &sql, &[bind_text(&thread_id)])?;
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
    if let Some(request) = params.get("previewSource") {
        let result = inline_images::preview_source(&tx, &thread_id, &item_id, request)?;
        tx.commit().map_err(sql_failed)?;
        return Ok(result);
    }
    let Some(row) = runtime_item_by_id(&tx, &thread_id, &item_id)? else {
        tx.commit().map_err(sql_failed)?;
        return Ok(Value::Null);
    };
    // Return verified metadata separately from the untrusted item payload.
    if rehydrate_inline_images
        && options.and_then(|map| map.get("preserveExternalizedImageStubs"))
            == Some(&Value::Bool(true))
        && row
            .payload
            .as_deref()
            .is_some_and(|raw| raw.contains(INLINE_IMAGE_STUB_MARKER))
        && thread_has_inline_image_refs(&tx, &thread_id)?
    {
        let result = inline_images::preserved_item(&tx, &thread_id, &row, include_streams)?;
        tx.commit().map_err(sql_failed)?;
        return Ok(result);
    }
    let result = materialize_runtime_items(
        &tx,
        &thread_id,
        std::slice::from_ref(&row),
        include_streams,
        true,
        rehydrate_inline_images,
    )?;
    Ok(match result {
        Value::Array(mut items) => items.pop().unwrap_or(Value::Null),
        _ => Value::Null,
    })
}

/// `dbReadLatestThreadGoalItem`: newest goal row with its stored head but no
/// appended stream tails.
pub fn op_read_latest_thread_goal(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let result = read_goal_in_snapshot(&tx, &thread_id)?;
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

fn read_goal_in_snapshot(conn: &Connection, thread_id: &str) -> OpResult<Value> {
    let Some(row) = latest_goal_item(conn, thread_id)? else {
        return Ok(Value::Null);
    };
    let result = materialize_runtime_items(
        conn,
        thread_id,
        std::slice::from_ref(&row),
        true,
        false,
        true,
    )?;

    Ok(match result {
        Value::Array(mut items) => items.pop().unwrap_or(Value::Null),
        _ => Value::Null,
    })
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
    Ok(serde_json::json!({
        "items": result,
        "nextCursor": next_cursor.map_or(Value::Null, Value::from),
    }))
}

// ── Conversation search, runtime pages/snapshots, and profile rollups ─

const CONVERSATION_SEARCH_VERSION: i64 = 1;
const CONVERSATION_SEARCH_LIMIT: i64 = 50;
const CONVERSATION_SEARCH_EXCERPT_CHARS: usize = 320;
/// `CONVERSATION_SEARCH_INDEX_POLICY_VERSION` + `INLINE_VISUAL_SEARCH_VERSION`.
const CONVERSATION_SEARCH_INDEX_GENERATION: &str = "4.visual2";
const SEARCH_INDEX_BATCH_ITEMS: i64 = 32;
const SEARCH_INDEX_BATCH_TEXT_TARGET: usize = 512 * 1024;
const RUNTIME_STREAM_ELISION_NOTICE_PREFIX: &str = "[... poracode elided ";
const RUNTIME_REQUEST_ITEM_TYPE: &str = "pending_request";
const LEGACY_RUNTIME_PAGE_LIMIT: i64 = 500;
const LEGACY_RUNTIME_PAGE_TARGET_ENTRIES: i64 = 40;
const RUNTIME_PAGE_BOUNDARY_SCAN_SIZE: i64 = 200;
const RUNTIME_PAGE_MAX_RAW_ITEMS: usize = 5_000;
const HIDDEN_TIMELINE_TYPES: [&str; 4] = ["plan", "goal", "error", RUNTIME_REQUEST_ITEM_TYPE];
const NAMED_TOOL_TIMELINE_TYPES: [&str; 4] = [
    "tool_call",
    "mcp_tool_call",
    "image_view",
    "dynamic_tool_call",
];
const GROUP_TIMELINE_TYPES: [&str; 8] = [
    "tool_call",
    "mcp_tool_call",
    "image_view",
    "dynamic_tool_call",
    "command_execution",
    "file_change",
    "web_search",
    "reasoning",
];
pub(crate) const INLINE_IMAGE_STUB_MARKER: &str = "$poracodeInlineImageBlob";
const RUST_READ_CURSOR_ERROR_KEY: &str = "$poracodeCursorError";
const LEGACY_READ_RESERVATION_MAX_BYTES: i64 = 64 * 1024 * 1024;
const MAX_PERSISTED_SCROLLBACK_CHARS: usize = 200_000;
const CORE_USAGE_EVENT_KINDS_SQL: &str = "'thread_started', 'turn', 'message', 'goal', \
     'skill', 'workflow', 'subagent', 'mcp', 'ai_commit', 'ai_pr', 'ai_conflict'";
const FINAL_REPLY_CONTROL_TYPES_SQL: &str =
    "'plan', 'goal', 'error', 'pending_request', 'provider_handoff', 'model_switch'";
const DAY_MS: i64 = 86_400_000;

/// `String.prototype.trim`: Unicode whitespace plus the zero-width no-break
/// space that JavaScript trims and `char::is_whitespace` does not.
pub(crate) fn js_trimmed(text: &str) -> &str {
    text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{FEFF}')
}

/// JavaScript `\s`: Unicode whitespace plus the zero-width no-break space.
fn is_js_space(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{FEFF}'
}

fn base64url_encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn sha256_base64url(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    base64url_encode(&digest)
}

/// `String.prototype.slice` window over UTF-16 code units.
fn utf16_prefix(text: &str, max_units: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(max_units).collect();
    String::from_utf16_lossy(&units)
}

fn optional_int(params: &Value, key: &str) -> OpResult<Option<i64>> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| failed(format!("params.{key} must be an integer"))),
    }
}

fn required_int(params: &Value, key: &str) -> OpResult<i64> {
    params
        .get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| failed(format!("params.{key} must be an integer")))
}

fn cursor_error(message: &str) -> Value {
    let mut marker = Map::new();
    marker.insert(
        RUST_READ_CURSOR_ERROR_KEY.to_string(),
        Value::String(message.to_string()),
    );
    Value::Object(marker)
}

// ── Conversation search ─────────────────────────────────────────────

/// `conversationSearchExpression`: NFKC-normalized letter/number/underscore
/// terms, each quoted and prefix-matched, joined with `AND`. `None` when the
/// query has no terms.
fn conversation_search_expression(query: &str) -> Option<String> {
    let normalized: String = query.nfkc().collect();
    let mut terms: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in normalized.chars() {
        if ch == '_' || ch.is_alphabetic() || ch.is_numeric() {
            current.push(ch);
        } else if !current.is_empty() {
            terms.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        terms.push(current);
    }
    if terms.is_empty() {
        return None;
    }
    Some(
        terms
            .into_iter()
            .map(|term| format!("\"{term}\"*"))
            .collect::<Vec<_>>()
            .join(" AND "),
    )
}

/// `queryFingerprint` cursor owner: `sha256` base64url over the generation,
/// query text, project filter, and archive filter.
fn conversation_search_fingerprint(
    query: &str,
    project_id: Option<&str>,
    include_archived: Option<&str>,
) -> String {
    let input = Value::Array(vec![
        Value::String(CONVERSATION_SEARCH_INDEX_GENERATION.to_string()),
        Value::String(query.to_string()),
        project_id.map_or(Value::Null, |value| Value::String(value.to_string())),
        Value::String(include_archived.unwrap_or("true").to_string()),
    ]);
    sha256_base64url(&json_string(&input))
}

/// `cs1.` cursor: base64url JSON `{q, id}`; strict fingerprint match and a
/// safe positive integer id.
fn conversation_search_after(cursor: &str, fingerprint: &str) -> Option<i64> {
    let encoded = cursor.strip_prefix("cs1.")?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let record = parsed.as_object()?;
    if record.get("q").and_then(Value::as_str)? != fingerprint {
        return None;
    }
    let id = record.get("id")?.as_i64()?;
    if id < 1 {
        return None;
    }
    Some(id)
}

fn conversation_search_indexing(conn: &Connection) -> OpResult<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM conversation_search_pending LIMIT 1",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(sql_failed)?
        .is_some())
}

/// The order is by the row of the search index and not by `doc.id`, which is the
/// same number. The index delivers in this order, so the query ends at its limit.
/// By `doc.id` it reads and sorts every match first.
/// Each combination of filters is a statement of its own that stays cached. The
/// unary plus keeps the search driving the query, whatever index a filter has.
fn conversation_search_sql(with_project: bool, with_archived: bool, rows: i64) -> String {
    let project_filter = if with_project {
        "AND +thread.project_id = ?3"
    } else {
        ""
    };
    let archived_filter = if !with_archived {
        "AND +thread.archived = 0"
    } else {
        ""
    };
    format!(
        "SELECT doc.id, doc.thread_id AS threadId, doc.item_id AS itemId, \
           thread.project_id AS projectId, substr(thread.title, 1, 300) AS title, \
           substr(project.name, 1, 200) AS projectName, thread.archived, item.type, \
           snippet(conversation_search_fts, 0, '', '', '…', 42) AS excerpt \
         FROM conversation_search_fts \
         JOIN conversation_search_documents AS doc ON doc.id = conversation_search_fts.rowid \
         JOIN thread_runtime_items AS item \
           ON item.thread_id = doc.thread_id AND item.item_id = doc.item_id \
         JOIN threads AS thread ON thread.id = doc.thread_id \
         JOIN projects AS project ON project.id = thread.project_id \
         WHERE conversation_search_fts MATCH ?1 AND conversation_search_fts.rowid < ?2 \
           {project_filter} {archived_filter} \
           AND thread.parent_thread_id IS NULL AND item.parent_item_id IS NULL \
           AND item.state = 'completed' \
           AND (item.type = 'user_message' OR (item.type = 'assistant_message' AND \
             COALESCE((SELECT next.type FROM thread_runtime_items AS next \
               WHERE next.thread_id = item.thread_id AND next.parent_item_id IS NULL \
                 AND next.position > item.position \
                 AND next.type NOT IN ({FINAL_REPLY_CONTROL_TYPES_SQL}) \
               ORDER BY next.position LIMIT 1), \
               CASE WHEN thread.active_turn_started_at IS NULL THEN 'user_message' ELSE '' END) \
               = 'user_message')) \
         ORDER BY conversation_search_fts.rowid DESC LIMIT {}",
        rows
    )
}

/// `readConversationSearchPage`: FTS5 page over committed conversational
/// messages, newest document id first.
pub fn op_read_conversation_search(conn: &Connection, params: &Value) -> OpResult<Value> {
    const QUERY_ERROR: &str = "The search cursor does not match this query or index version.";
    let query = params
        .get("query")
        .and_then(Value::as_object)
        .ok_or_else(|| failed("params.query must be an object"))?;
    let search_text = query
        .get("query")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("params.query.query must be a string"))?;
    let project_id = match query.get("projectId") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err(failed("params.query.projectId must be a string")),
    };
    let include_archived = match query.get("includeArchived") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err(failed("params.query.includeArchived must be a string")),
    };
    let limit = match query.get("limit") {
        None | Some(Value::Null) => CONVERSATION_SEARCH_LIMIT,
        Some(value) => value
            .as_i64()
            .filter(|number| (1..=CONVERSATION_SEARCH_LIMIT).contains(number))
            .ok_or_else(|| failed("params.query.limit must be an integer between 1 and 50"))?,
    };
    let fingerprint = conversation_search_fingerprint(
        search_text,
        project_id.as_deref(),
        include_archived.as_deref(),
    );
    let after = match query.get("cursor") {
        None | Some(Value::Null) => 9_007_199_254_740_991,
        Some(Value::String(cursor)) => match conversation_search_after(cursor, &fingerprint) {
            Some(id) => id,
            None => return Ok(cursor_error(QUERY_ERROR)),
        },
        Some(_) => return Ok(cursor_error(QUERY_ERROR)),
    };
    let indexing = conversation_search_indexing(conn)?;
    let Some(expression) = conversation_search_expression(search_text) else {
        return Ok(serde_json::json!({
            "version": CONVERSATION_SEARCH_VERSION,
            "entries": [],
            "nextCursor": Value::Null,
            "indexing": indexing,
        }));
    };
    let sql = conversation_search_sql(
        project_id.is_some(),
        include_archived.as_deref() != Some("false"),
        limit + 1,
    );
    let mut stmt = conn.prepare_cached(&sql).map_err(sql_failed)?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = vec![&expression, &after];
    if let Some(project) = &project_id {
        bound.push(project);
    }
    let rows = stmt
        .query_map(bound.as_slice(), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, Option<String>>(8)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut page: Vec<Value> = Vec::new();
    let mut last_id: Option<i64> = None;
    let mut total: i64 = 0;
    for row in rows {
        let (
            id,
            thread_id,
            item_id,
            row_project_id,
            title,
            project_name,
            archived,
            item_type,
            excerpt,
        ) = row.map_err(sql_failed)?;
        total += 1;
        if total > limit {
            continue;
        }
        last_id = Some(id);
        page.push(serde_json::json!({
            "threadId": thread_id,
            "itemId": item_id,
            "projectId": row_project_id,
            "title": title,
            "projectName": project_name,
            "archived": archived == 1,
            "role": if item_type == "user_message" { "user" } else { "assistant" },
            "excerpt": utf16_prefix(&excerpt.unwrap_or_default(), CONVERSATION_SEARCH_EXCERPT_CHARS),
        }));
    }
    let has_more = total > limit;
    let next_cursor = if has_more {
        last_id.map_or(Value::Null, |id| {
            let payload = serde_json::json!({"q": fingerprint, "id": id});
            Value::String(format!(
                "cs1.{}",
                base64url_encode(json_string(&payload).as_bytes())
            ))
        })
    } else {
        Value::Null
    };
    Ok(serde_json::json!({
        "version": CONVERSATION_SEARCH_VERSION,
        "entries": page,
        "nextCursor": next_cursor,
        "indexing": indexing,
    }))
}

/// `assistantDisplayText`: a completed authoritative payload overrides the
/// stream (including an intentional empty text); otherwise the stream wins and
/// the payload is the fallback.
pub(crate) fn assistant_display_text_owned(
    payload: Option<&Value>,
    stream: Option<String>,
    completed: bool,
) -> String {
    let texts: Option<(Vec<String>, bool)> = payload.and_then(|value| {
        let record = value.as_object()?;
        let content = record.get("content")?.as_array()?;
        let texts: Vec<String> = content
            .iter()
            .filter_map(|block| {
                let block = block.as_object()?;
                if block.get("kind").and_then(Value::as_str) != Some("text") {
                    return None;
                }
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect();
        if texts.is_empty() {
            return None;
        }
        Some((
            texts,
            record.get("displayAuthoritative") == Some(&Value::Bool(true)),
        ))
    });
    if let Some((texts, true)) = &texts
        && completed
    {
        // Authoritative payload: joined non-empty blocks, suppressed when blank.
        let text = texts
            .iter()
            .filter(|text| !text.is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        return if text.chars().any(|ch| !is_js_space(ch)) {
            text
        } else {
            String::new()
        };
    }
    if let Some(stream) = stream
        && !stream.is_empty()
    {
        return stream;
    }
    match texts {
        Some((texts, _)) => texts
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        None => String::new(),
    }
}

/// `assistantDisplayText`: a completed authoritative payload overrides the
/// stream (including an intentional empty text); otherwise the stream wins and
/// the payload is the fallback.
pub(crate) fn assistant_display_text(
    payload: Option<&Value>,
    streams: &Map<String, Value>,
    completed: bool,
) -> String {
    assistant_display_text_owned(
        payload,
        streams
            .get("assistant_text")
            .and_then(Value::as_str)
            .map(str::to_string),
        completed,
    )
}

/// `messageReplyFormText` for the stored reply form, used to detect a prompt
/// that is only the form's textual fallback.
fn message_reply_form_text(form: &Value) -> Option<String> {
    let questions = form.as_object()?.get("questions")?.as_array()?;
    let mut rendered: Vec<String> = Vec::new();
    for question in questions {
        let question = question.as_object()?;
        let mut lines: Vec<String> = Vec::new();
        lines.push(question.get("question")?.as_str()?.to_string());
        if let Some(options) = question.get("options").and_then(Value::as_array) {
            for option in options {
                let label = option.as_object()?.get("label")?.as_str()?;
                lines.push(format!("- {label}"));
            }
        }
        rendered.push(lines.join("\n"));
    }
    Some(rendered.join("\n\n"))
}

fn is_message_reply_form_fallback_text(form: Option<&Value>, text: &str) -> bool {
    let Some(form) = form else {
        return false;
    };
    let Some(expected) = message_reply_form_text(form) else {
        return false;
    };
    js_trimmed(text).is_empty() || js_trimmed(text) == js_trimmed(&expected)
}

/// `inlineVisualSearchText`: prose stays, visual fences contribute their title.
fn inline_visual_search_text(text: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut markdown = String::new();
    let mut fence: Option<(char, usize)> = None;
    let mut visual_title: Option<String> = None;
    // `/[^\n]*(?:\n|$)/g` matches: every line with its newline, plus a final
    // unterminated line. The regex's trailing empty match is skipped.
    let mut lines: Vec<&str> = Vec::new();
    let mut start = 0;
    for (index, ch) in text.char_indices() {
        if ch == '\n' {
            lines.push(&text[start..=index]);
            start = index + 1;
        }
    }
    if start < text.len() {
        lines.push(&text[start..]);
    }
    for line in lines {
        let without_newline = line.strip_suffix('\n').unwrap_or(line);
        let body = without_newline
            .strip_suffix('\r')
            .unwrap_or(without_newline);
        let fence_match = parse_fence(body);
        if let Some((marker, length)) = fence {
            let closes = fence_match
                .as_ref()
                .is_some_and(|(close_marker, close_length, info)| {
                    *close_marker == marker && *close_length >= length && info.trim().is_empty()
                });
            if closes {
                if let Some(title) = visual_title.take() {
                    parts.push(format!("\n{title}\n"));
                } else {
                    markdown.push_str(line);
                }
                fence = None;
            } else if visual_title.is_some() {
                // Visual body text never reaches search.
            } else {
                markdown.push_str(line);
            }
            continue;
        }
        if let Some((marker, length, info)) = fence_match
            && !(marker == '`' && info.contains('`'))
        {
            fence = Some((marker, length));
            if let Some(title) = parse_inline_visual_header(info) {
                if !markdown.is_empty() {
                    parts.push(std::mem::take(&mut markdown));
                }
                visual_title = Some(title);
                continue;
            }
        }
        markdown.push_str(line);
    }
    if let Some(title) = visual_title {
        parts.push(format!("\n{title}\n"));
    }
    if !markdown.is_empty() {
        parts.push(markdown);
    }
    parts.join("")
}

/// Opening-fence scan `^ {0,3}(`{3,}|~{3,})(.*)$` over one line body.
fn parse_fence(body: &str) -> Option<(char, usize, &str)> {
    let indent = body.len() - body.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = &body[indent..];
    let marker = rest.chars().next()?;
    if marker != '`' && marker != '~' {
        return None;
    }
    let run = rest.chars().take_while(|ch| *ch == marker).count();
    if run < 3 {
        return None;
    }
    Some((marker, run, &rest[run..]))
}

/// `poracode-(html|visual)-v(\d+)(?:[\t ]+(.*))?` header; returns the trimmed
/// title, truncated to 200 UTF-16 units.
fn parse_inline_visual_header(info: &str) -> Option<String> {
    let trimmed = info.trim();
    let rest = trimmed
        .strip_prefix("poracode-html-v")
        .or_else(|| trimmed.strip_prefix("poracode-visual-v"))?;
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 {
        return None;
    }
    let after = &rest[digits..];
    if !after.is_empty() && !after.starts_with(' ') && !after.starts_with('\t') {
        return None;
    }
    Some(utf16_prefix(js_trimmed(after), 200))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SearchDocument {
    pub thread_id: String,
    pub item_id: String,
    pub revision: i64,
    pub text: String,
}

/// Keep complete message bodies inside Rust. Only search excerpts go over IPC.
pub(crate) fn pending_search_documents(conn: &Connection) -> OpResult<Vec<SearchDocument>> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let pending: Vec<(String, String, i64)> = {
        let mut stmt = tx
            .prepare(
                "SELECT thread_id, item_id, revision FROM conversation_search_pending \
                 ORDER BY rowid DESC LIMIT ?",
            )
            .map_err(sql_failed)?;
        let rows = stmt
            .query_map([SEARCH_INDEX_BATCH_ITEMS], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(sql_failed)?;
        let mut pending = Vec::new();
        for row in rows {
            pending.push(row.map_err(sql_failed)?);
        }
        pending
    };
    let mut documents = Vec::with_capacity(pending.len());
    let mut chars: usize = 0;
    for (thread_id, item_id, revision) in pending {
        let Some(row) = runtime_item_by_id(&tx, &thread_id, &item_id)? else {
            documents.push(SearchDocument {
                thread_id,
                item_id,
                revision,
                text: String::new(),
            });
            continue;
        };
        let payload = parsed_payload(row.payload.as_deref());
        let stream_value = crate::export_session::live_streams(
            &tx,
            &thread_id,
            &item_id,
            row.streams.as_deref(),
            true,
        )
        .map_err(|e| failed(e.message))?;
        let empty = Map::new();
        let streams = stream_value
            .as_ref()
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        let mut text = String::new();
        if row.parent_item_id.is_none() && row.state == "completed" {
            if row.item_type == "assistant_message" {
                let mut displayed = assistant_display_text(payload.as_ref(), streams, true);
                let form = payload
                    .as_ref()
                    .and_then(|value| value.as_object())
                    .and_then(|record| record.get("replyForm"));
                if is_message_reply_form_fallback_text(form, &displayed) {
                    displayed = String::new();
                }
                if let Some(gap) = displayed.find(RUNTIME_STREAM_ELISION_NOTICE_PREFIX) {
                    displayed.truncate(gap);
                } else if streams.get("assistant_text").and_then(Value::as_str)
                    == Some(displayed.as_str())
                {
                    let elided: Option<i64> = tx
                        .query_row(
                            "SELECT elided_chars FROM thread_runtime_item_stream_state \
                             WHERE thread_id = ? AND item_id = ? AND stream = 'assistant_text'",
                            params![thread_id, item_id],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(sql_failed)?;
                    if elided.unwrap_or(0) > 0 {
                        displayed = String::new();
                    }
                }
                text = inline_visual_search_text(&displayed);
            } else if row.item_type == "user_message" {
                let blocks: Vec<String> = payload
                    .as_ref()
                    .and_then(|value| value.as_object())
                    .and_then(|record| record.get("content"))
                    .and_then(Value::as_array)
                    .map(|content| {
                        content
                            .iter()
                            .filter_map(|block| {
                                let block = block.as_object()?;
                                if block.get("kind").and_then(Value::as_str) != Some("text") {
                                    return None;
                                }
                                block
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                text = blocks.join("\n");
            }
        }
        chars += crate::migrations::transforms::js_len(&text);
        documents.push(SearchDocument {
            thread_id,
            item_id,
            revision,
            text,
        });
        if chars >= SEARCH_INDEX_BATCH_TEXT_TARGET {
            break;
        }
    }
    tx.commit().map_err(sql_failed)?;
    Ok(documents)
}

// ── Runtime page and legacy committed snapshot ──────────────────────

fn child_parent_ids(conn: &Connection, thread_id: &str) -> OpResult<HashMap<String, ()>> {
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT parent_item_id FROM thread_runtime_items \
             WHERE thread_id = ? AND parent_item_id IS NOT NULL",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([thread_id], |row| row.get::<_, String>(0))
        .map_err(sql_failed)?;
    let mut ids = HashMap::new();
    for row in rows {
        ids.insert(row.map_err(sql_failed)?, ());
    }
    Ok(ids)
}

fn stream_has_content(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    head: Option<&str>,
) -> OpResult<bool> {
    if head.is_some_and(|text| !js_trimmed(text).is_empty()) {
        return Ok(true);
    }
    let mut stmt = conn
        .prepare(
            "SELECT text FROM thread_runtime_item_stream_chunks \
             WHERE thread_id = ? AND item_id = ? AND stream = ?",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map(params![thread_id, item_id, stream], |row| {
            row.get::<_, String>(0)
        })
        .map_err(sql_failed)?;
    for row in rows {
        if !js_trimmed(&row.map_err(sql_failed)?).is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `runtimeStreamHasContent`: an indexed head answers first, then the retained
/// leader/tail text.
fn runtime_stream_has_content(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    stream: &str,
    legacy_seed: Option<&str>,
) -> OpResult<bool> {
    let stream_key = json_string(&Value::String(stream.to_string()));
    let indexed_head: Option<i64> = conn
        .query_row(
            "SELECT head_has_content FROM thread_runtime_item_stream_heads \
             WHERE thread_id = ? AND item_id = ? AND stream_key = ?",
            params![thread_id, item_id, stream_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_failed)?;
    if indexed_head == Some(1) {
        return Ok(true);
    }
    let indexed = indexed_head.is_some()
        || conn
            .query_row(
                "SELECT 1 FROM thread_runtime_item_stream_heads \
                 WHERE thread_id = ? AND item_id = ? LIMIT 1",
                params![thread_id, item_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(sql_failed)?
            .is_some();
    if indexed {
        return stream_has_content(conn, thread_id, item_id, stream, None);
    }
    let head_text = legacy_seed
        .filter(|seed| !seed.is_empty())
        .and_then(|seed| serde_json::from_str::<Value>(seed).ok())
        .and_then(|head| match head {
            Value::Object(record) => record
                .get(stream)
                .and_then(Value::as_str)
                .map(str::to_string),
            _ => None,
        });
    stream_has_content(conn, thread_id, item_id, stream, head_text.as_deref())
}

/// `parseMcpName` in boolean form: any recognized MCP tool name or server id.
pub(crate) fn payload_is_mcp_tool(payload: &Map<String, Value>) -> bool {
    if payload
        .get("serverId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return true;
    }
    let Some(name) = payload.get("name").and_then(Value::as_str) else {
        return false;
    };
    // Both segments must be nonempty, including names with leading underscores.
    let matches = |value: &str, separator: &str| {
        value.chars().next().is_some_and(|first| {
            value[first.len_utf8()..]
                .split_once(separator)
                .is_some_and(|(_, tool)| !tool.is_empty())
        })
    };
    name.strip_prefix("mcp__")
        .is_some_and(|rest| matches(rest, "__"))
        || matches(name, "-mcp-server-")
}

/// `isSubAgentTool`.
pub(crate) fn payload_is_sub_agent_tool(payload: &Map<String, Value>) -> bool {
    if payload_is_mcp_tool(payload) {
        return false;
    }
    if payload.get("isCrossagent") == Some(&Value::Bool(true)) {
        return false;
    }
    if payload.get("isSubAgent") == Some(&Value::Bool(true))
        || payload.get("name").and_then(Value::as_str) == Some("Workflow")
    {
        return true;
    }
    let Some(args) = payload.get("args").and_then(Value::as_object) else {
        return false;
    };
    ["subagent_type", "agent_type", "agentType"]
        .iter()
        .any(|key| {
            args.get(*key)
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty())
        })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TimelineKind {
    Hidden,
    Group,
    Item,
}

fn classify_runtime_row(
    conn: &Connection,
    thread_id: &str,
    row: &RuntimeItemRow,
    has_children: bool,
    has_image_refs: bool,
) -> OpResult<TimelineKind> {
    if row.parent_item_id.is_some() || HIDDEN_TIMELINE_TYPES.contains(&row.item_type.as_str()) {
        return Ok(TimelineKind::Hidden);
    }
    if row.item_type == "reasoning"
        && row.state == "completed"
        && !runtime_stream_has_content(
            conn,
            thread_id,
            &row.item_id,
            "reasoning_text",
            row.streams.as_deref(),
        )?
    {
        return Ok(TimelineKind::Hidden);
    }
    let payload = if NAMED_TOOL_TIMELINE_TYPES.contains(&row.item_type.as_str()) {
        parsed_payload(row.payload.as_deref())
    } else {
        None
    };
    if NAMED_TOOL_TIMELINE_TYPES.contains(&row.item_type.as_str()) {
        let named = payload
            .as_ref()
            .and_then(|value| value.as_object())
            .and_then(|record| record.get("name"))
            .and_then(Value::as_str)
            .is_some_and(|name| !js_trimmed(name).is_empty());
        if !named {
            return Ok(TimelineKind::Hidden);
        }
    }
    if !GROUP_TIMELINE_TYPES.contains(&row.item_type.as_str()) {
        return Ok(TimelineKind::Item);
    }
    if has_children {
        return Ok(TimelineKind::Item);
    }
    if let Some(payload) = payload.as_ref()
        && (payload.as_object().is_some_and(payload_is_sub_agent_tool)
            || inline_images::renders(
                conn,
                thread_id,
                &row.item_id,
                payload,
                has_image_refs
                    && row
                        .payload
                        .as_deref()
                        .is_some_and(|s| s.contains(INLINE_IMAGE_STUB_MARKER)),
            )?)
    {
        return Ok(TimelineKind::Item);
    }
    Ok(TimelineKind::Group)
}

fn is_timeline_group(kind: TimelineKind) -> bool {
    kind != TimelineKind::Item
}

fn runtime_page_rows(
    conn: &Connection,
    thread_id: &str,
    cursor: Option<i64>,
    row_limit: i64,
) -> OpResult<Vec<RuntimeItemRow>> {
    let sql = match cursor {
        Some(_) => format!(
            "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
             WHERE thread_id = ? AND position < ? ORDER BY position DESC LIMIT ?"
        ),
        None => format!(
            "SELECT {RUNTIME_ITEM_COLUMNS} FROM thread_runtime_items \
             WHERE thread_id = ? ORDER BY position DESC LIMIT ?"
        ),
    };
    let mut bind = vec![bind_text(thread_id)];
    if let Some(position) = cursor {
        bind.push(bind_int(position));
    }
    bind.push(bind_int(row_limit));
    query_runtime_items(conn, &sql, &bind)
}

struct RuntimePageSelection {
    rows: Vec<RuntimeItemRow>,
    has_more: bool,
}

/// `selectRuntimePageRows`: the newest-first candidate window, extended past a
/// trailing group run so a timeline group is never split across pages.
fn select_runtime_page_rows(
    conn: &Connection,
    thread_id: &str,
    child_ids: &HashMap<String, ()>,
    has_image_refs: bool,
    before_position: Option<i64>,
    limit: i64,
    target_timeline_entry_count: Option<i64>,
) -> OpResult<RuntimePageSelection> {
    let classify = |row: &RuntimeItemRow| {
        classify_runtime_row(
            conn,
            thread_id,
            row,
            child_ids.contains_key(&row.item_id),
            has_image_refs,
        )
    };
    select_page(
        before_position,
        limit,
        target_timeline_entry_count,
        |cursor, size| runtime_page_rows(conn, thread_id, cursor, size),
        classify,
    )
}

fn select_page(
    before_position: Option<i64>,
    limit: i64,
    target_timeline_entry_count: Option<i64>,
    mut read_rows: impl FnMut(Option<i64>, i64) -> OpResult<Vec<RuntimeItemRow>>,
    classify: impl Fn(&RuntimeItemRow) -> OpResult<TimelineKind>,
) -> OpResult<RuntimePageSelection> {
    let Some(target) = target_timeline_entry_count else {
        let mut rows = read_rows(before_position, limit + 1)?;
        let take = usize::try_from(limit).unwrap_or(usize::MAX).min(rows.len());
        let mut lookahead = rows.split_off(take);
        while let Some(last) = rows.last() {
            let last_kind = classify(last)?;
            if !is_timeline_group(last_kind) {
                break;
            }
            let Some(first) = lookahead.first() else {
                break;
            };
            let first_kind = classify(first)?;
            if !is_timeline_group(first_kind) {
                break;
            }
            let mut boundary: Option<usize> = None;
            for (index, row) in lookahead.iter().enumerate() {
                let kind = classify(row)?;
                if !is_timeline_group(kind) {
                    boundary = Some(index);
                    break;
                }
            }
            if let Some(boundary) = boundary {
                rows.extend(lookahead.drain(..boundary));
                break;
            }
            rows.append(&mut lookahead);
            let cursor = rows.last().map(|row| row.position);
            let next = read_rows(cursor, RUNTIME_PAGE_BOUNDARY_SCAN_SIZE)?;
            lookahead = next;
        }
        return Ok(RuntimePageSelection {
            rows,
            has_more: !lookahead.is_empty(),
        });
    };

    let mut page_rows: Vec<RuntimeItemRow> = Vec::new();
    let mut entries: i64 = 0;
    let mut inside_group = false;
    let mut cursor = before_position;
    let mut has_more = false;
    let mut completing_target_group = false;
    'page_scan: loop {
        let scan_limit = if completing_target_group {
            RUNTIME_PAGE_BOUNDARY_SCAN_SIZE
        } else {
            limit
        };
        let mut rows = read_rows(cursor, scan_limit + 1)?;
        let has_lookahead = rows.len() as i64 > scan_limit;
        let scan_rows: Vec<RuntimeItemRow> = rows
            .drain(..)
            .take(usize::try_from(scan_limit).unwrap_or(usize::MAX))
            .collect();
        if scan_rows.is_empty() {
            break;
        }
        for (index, row) in scan_rows.iter().enumerate() {
            if completing_target_group {
                let kind = classify(row)?;
                if !is_timeline_group(kind) {
                    has_more = true;
                    break 'page_scan;
                }
            }
            page_rows.push(row.clone());
            cursor = Some(row.position);
            if completing_target_group {
                continue;
            }
            let kind = classify(row)?;
            match kind {
                TimelineKind::Hidden => {}
                TimelineKind::Group => {
                    if !inside_group {
                        entries += 1;
                    }
                    inside_group = true;
                }
                TimelineKind::Item => {
                    entries += 1;
                    inside_group = false;
                }
            }
            if entries >= target {
                completing_target_group = inside_group;
                if !completing_target_group {
                    has_more = index + 1 < scan_rows.len() || has_lookahead;
                    break 'page_scan;
                }
            }
        }
        has_more = has_lookahead;
        if !has_more {
            break;
        }
        if page_rows.len() >= RUNTIME_PAGE_MAX_RAW_ITEMS && !completing_target_group {
            break;
        }
    }
    Ok(RuntimePageSelection {
        rows: page_rows,
        has_more,
    })
}

/// `projectSavedCrossagentRoute`: drop a duplicated provider/group/model label
/// from an older Crossagent sub-agent tool title.
fn project_saved_crossagent_route(item: &mut Value) {
    let Some(record) = item.as_object_mut() else {
        return;
    };
    if record.get("type").and_then(Value::as_str) != Some("tool_call") {
        return;
    }
    let Some(id) = record.get("id").and_then(Value::as_str) else {
        return;
    };
    if !id.starts_with("sub:") {
        return;
    }
    let Some(payload) = record.get_mut("payload").and_then(Value::as_object_mut) else {
        return;
    };
    if payload.get("isCrossagent") != Some(&Value::Bool(true)) {
        return;
    }
    let Some(name) = payload.get("name").and_then(Value::as_str) else {
        return;
    };
    let name = name.to_string();
    let task_separator = " — ";
    let route_start = name
        .rfind(task_separator)
        .map_or(0, |index| index + task_separator.len());
    let separator = " · ";
    let fields: Vec<&str> = name[route_start..].split(separator).collect();
    if fields.len() < 4 || fields.len() > 5 {
        return;
    }
    let (provider, group, model, modifier) = (fields[0], fields[1], fields[2], fields[3]);
    let fast = fields.get(4).copied();
    if group.is_empty()
        || group != model
        || modifier.is_empty()
        || (fast.is_none() && modifier == "Fast")
        || fast.is_some_and(|value| value != "Fast")
    {
        return;
    }
    let mut rebuilt: Vec<&str> = vec![provider, model, modifier];
    if let Some(fast) = fast {
        rebuilt.push(fast);
    }
    let projected = format!("{}{}", &name[..route_start], rebuilt.join(separator));
    payload.insert("name".into(), Value::String(projected));
}

/// Project saved routes after reading complete items in output order.
fn materialize_runtime_rows(
    conn: &Connection,
    thread_id: &str,
    rows: &[RuntimeItemRow],
) -> OpResult<Value> {
    let mut result = materialize_runtime_items(conn, thread_id, rows, true, true, true)?;
    if let Some(items) = result.as_array_mut() {
        for item in items {
            project_saved_crossagent_route(item);
        }
    }
    Ok(result)
}

/// `dbReadThreadRuntimeItemsPage`: a fenced committed-prefix transcript page.
pub fn op_read_thread_runtime_page(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let before_position = optional_int(params, "beforePosition")?;
    let limit = required_int(params, "limit")?;
    if limit < 0 {
        return Err(failed("params.limit must be a non-negative integer"));
    }
    let target = match optional_int(params, "targetTimelineEntryCount")? {
        Some(value) if value < 0 => {
            return Err(failed(
                "params.targetTimelineEntryCount must be a non-negative integer",
            ));
        }
        value => value,
    };
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let child_ids = child_parent_ids(&tx, &thread_id)?;
    let has_image_refs = thread_has_inline_image_refs(&tx, &thread_id)?;
    let mut selection = select_runtime_page_rows(
        &tx,
        &thread_id,
        &child_ids,
        has_image_refs,
        before_position,
        limit,
        target,
    )?;
    selection.rows.reverse();
    let items = materialize_runtime_rows(&tx, &thread_id, &selection.rows)?;
    tx.commit().map_err(sql_failed)?;
    let next_cursor = if selection.has_more {
        selection
            .rows
            .first()
            .map_or(Value::Null, |row| Value::from(row.position))
    } else {
        Value::Null
    };
    Ok(serde_json::json!({
        "items": items,
        "nextCursor": next_cursor,
    }))
}

/// Exact stored-byte reservation, including only guaranteed materializations
/// of a paginated read. Keep the measurement and read in the same transaction.
fn legacy_history_reservation(
    conn: &Connection,
    thread_id: &str,
    runtime_page: bool,
    target_timeline_entry_count: Option<i64>,
    omit_scrollback: bool,
) -> OpResult<i64> {
    let scalar = |sql: &str, bind: &[rusqlite::types::Value]| -> OpResult<i64> {
        conn.query_row(sql, params_from_iter(bind.iter()), |row| row.get(0))
            .map_err(sql_failed)
    };
    let selection = runtime_page.then(|| {
        target_timeline_entry_count
            .unwrap_or(LEGACY_RUNTIME_PAGE_TARGET_ENTRIES)
            .max(0)
    });
    let mut total = crate::export_session::projections::metadata_bytes(conn, thread_id, selection)
        .map_err(sql_failed)?;
    let item_bytes = sum_expressions(
        &[
            "item_id",
            "type",
            "state",
            "payload",
            "streams",
            "parent_item_id",
        ]
        .map(stored_byte_term),
    );
    total += if runtime_page {
        scalar(
            &format!(
                "SELECT COALESCE(SUM({item_bytes}),0) FROM (
          SELECT item_id,type,state,payload,streams,parent_item_id FROM thread_runtime_items
          WHERE thread_id=? ORDER BY position DESC LIMIT ?)"
            ),
            &[
                bind_text(thread_id),
                bind_int(LEGACY_RUNTIME_PAGE_LIMIT + 1),
            ],
        )?
    } else {
        scalar(
            &format!(
                "SELECT COALESCE(SUM({item_bytes}),0) FROM thread_runtime_items WHERE thread_id=?"
            ),
            &[bind_text(thread_id)],
        )?
    };

    let selected_bytes = |query: &str| -> OpResult<i64> {
        match selection {
            Some(0) => Ok(0),
            Some(limit) => scalar(
                &format!(
                    "{query} AND r.item_id IN (SELECT item_id FROM thread_runtime_items WHERE thread_id=?1 ORDER BY position DESC LIMIT ?2)"
                ),
                &[bind_text(thread_id), bind_int(limit)],
            ),
            None => scalar(query, &[bind_text(thread_id)]),
        }
    };
    total += selected_bytes(
        "SELECT COALESCE(SUM(length(CAST(r.thread_id AS BLOB)) + length(CAST(r.item_id AS BLOB)) +
        length(CAST(r.stream_key AS BLOB)) + (SELECT COALESCE(SUM(length(b.data)),0)
        FROM thread_runtime_item_stream_head_blocks b WHERE b.head_id=r.head_id)),0)
        FROM thread_runtime_item_stream_heads r WHERE r.thread_id=?1",
    )?;
    total+=selected_bytes("SELECT COALESCE(SUM(length(b.raw_bytes) + length(CAST(b.header AS BLOB))),0)
        FROM thread_runtime_item_image_refs r JOIN runtime_inline_image_blobs b ON b.blob_hash=r.blob_hash WHERE r.thread_id=?1")?;
    total+=selected_bytes("SELECT COALESCE(SUM(length(CAST(item_id AS BLOB)) + length(CAST(stream AS BLOB)) + length(CAST(text AS BLOB))),0)
        FROM thread_runtime_item_stream_chunks r WHERE thread_id=?1")?;
    total += selected_bytes(
        "SELECT COALESCE(SUM(length(CAST(item_id AS BLOB)) + length(CAST(stream AS BLOB))),0)
        FROM thread_runtime_item_stream_state r WHERE thread_id=?1 AND elided_chars>0",
    )?;
    total += scalar(
        "SELECT COALESCE(SUM(length(CAST(started_at AS BLOB)) + \
           length(CAST(ended_at AS BLOB)) + length(CAST(COALESCE(anchor_item_id, '') AS BLOB))), 0) \
         FROM thread_completed_turns WHERE thread_id = ?",
        &[bind_text(thread_id)],
    )?;
    if !omit_scrollback {
        total += scalar(
            "SELECT COALESCE(SUM(CASE WHEN typeof(transcript) IN ('integer', 'real') THEN 0 \
               ELSE length(CAST(COALESCE(transcript, '') AS BLOB)) END), 0) \
             FROM thread_terminal_scrollback WHERE thread_id = ?",
            &[bind_text(thread_id)],
        )?;
        total += scalar(
            "SELECT COALESCE(SUM(length(data)), 0) FROM thread_terminal_scrollback_chunks \
             WHERE thread_id = ? AND EXISTS (SELECT 1 FROM thread_terminal_scrollback \
               WHERE thread_id = ? AND chunked = 1)",
            &[bind_text(thread_id), bind_text(thread_id)],
        )?;
    }
    total += scalar(
        "SELECT COALESCE(SUM(CASE WHEN typeof(usage) IN ('integer', 'real') THEN 0 \
           ELSE length(CAST(COALESCE(usage, '') AS BLOB)) END), 0) \
         FROM thread_context_usage WHERE thread_id = ?",
        &[bind_text(thread_id)],
    )?;
    Ok(total)
}

/// `dbGetThreadTerminalScrollback`: the retained transcript, including the
/// UTF-16 chunked form.
fn thread_terminal_scrollback(conn: &Connection, thread_id: &str) -> OpResult<String> {
    let row: Option<(Option<String>, i64)> = conn
        .query_row(
            "SELECT transcript, chunked FROM thread_terminal_scrollback WHERE thread_id = ?",
            [thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_failed)?;
    let Some((transcript, chunked)) = row else {
        return Ok(String::new());
    };
    if chunked == 0 {
        return Ok(transcript.unwrap_or_default());
    }
    let mut units: Vec<u16> = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT data FROM thread_terminal_scrollback_chunks \
             WHERE thread_id = ? ORDER BY seq",
        )
        .map_err(sql_failed)?;
    let rows = stmt
        .query_map([thread_id], |row| row.get::<_, Vec<u8>>(0))
        .map_err(sql_failed)?;
    for row in rows {
        let data = row.map_err(sql_failed)?;
        units.extend(
            data.as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]])),
        );
    }
    let start = units.len().saturating_sub(MAX_PERSISTED_SCROLLBACK_CHARS);
    Ok(String::from_utf16_lossy(&units[start..]))
}

/// `readCommittedRuntimeSnapshot`: the legacy thread-history bundle (optional
/// newest transcript page, goal, completed turns, context usage, scrollback).
pub fn op_read_committed_runtime_snapshot(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let options = params.get("options").and_then(Value::as_object);
    let option_bool = |key: &str| {
        options
            .and_then(|record| record.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    let runtime_page = option_bool("runtimePage");
    let terminal_scrollback = option_bool("terminalScrollback");
    let omit_scrollback = option_bool("omitScrollback");
    let target = options
        .and_then(|record| record.get("targetTimelineEntryCount"))
        .and_then(Value::as_i64);
    let target = target.filter(|value| *value >= 0);
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let reservation =
        legacy_history_reservation(&tx, &thread_id, runtime_page, target, omit_scrollback)?;
    if reservation > LEGACY_READ_RESERVATION_MAX_BYTES {
        return Ok(refusal::legacy("thread-history", reservation));
    }
    let page_target = Some(target.unwrap_or(LEGACY_RUNTIME_PAGE_TARGET_ENTRIES));
    let runtime_page_value = if runtime_page {
        let child_ids = child_parent_ids(&tx, &thread_id)?;
        let has_image_refs = thread_has_inline_image_refs(&tx, &thread_id)?;
        let mut selection = select_runtime_page_rows(
            &tx,
            &thread_id,
            &child_ids,
            has_image_refs,
            None,
            LEGACY_RUNTIME_PAGE_LIMIT,
            page_target,
        )?;
        selection.rows.reverse();
        let items = materialize_runtime_rows(&tx, &thread_id, &selection.rows)?;
        let next_cursor = if selection.has_more {
            selection
                .rows
                .first()
                .map_or(Value::Null, |row| Value::from(row.position))
        } else {
            Value::Null
        };
        Some((items, next_cursor))
    } else {
        None
    };

    let runtime_items = match &runtime_page_value {
        Some((items, _)) => items.clone(),
        None => {
            let rows = runtime_items_for_thread(&tx, &thread_id)?;
            materialize_runtime_rows(&tx, &thread_id, &rows)?
        }
    };
    let latest_goal = if runtime_page_value.is_some() {
        read_goal_in_snapshot(&tx, &thread_id)?
    } else {
        Value::Null
    };
    let turns_params = serde_json::json!({"threadId": thread_id});
    let completed_turns = op_read_completed_turns(&tx, &turns_params)?;
    let context_usage = op_read_context_usage(&tx, &turns_params)?;
    let terminal_scrollback_text = if terminal_scrollback {
        thread_terminal_scrollback(&tx, &thread_id)?
    } else {
        String::new()
    };
    tx.commit().map_err(sql_failed)?;
    let runtime_page_json = match runtime_page_value {
        Some((items, next_cursor)) => serde_json::json!({
            "items": items,
            "nextCursor": next_cursor,
        }),
        None => Value::Null,
    };
    Ok(serde_json::json!({
        "runtimePage": runtime_page_json,
        "runtimeItems": runtime_items,
        "latestGoal": latest_goal,
        "completedTurns": completed_turns,
        "contextUsage": context_usage,
        "terminalScrollback": terminal_scrollback_text,
    }))
}

// ── Profile rollups ─────────────────────────────────────────────────

/// The offset comes from the request. An absurd one must not end the host.
fn local_ms(epoch_ms: i64, offset_min: i64) -> i64 {
    epoch_ms.wrapping_add(offset_min.wrapping_mul(60_000))
}

fn local_day_index(epoch_ms: i64, offset_min: i64) -> i64 {
    local_ms(epoch_ms, offset_min).div_euclid(DAY_MS)
}

fn local_hour(epoch_ms: i64, offset_min: i64) -> i64 {
    local_ms(epoch_ms, offset_min).rem_euclid(DAY_MS) / 3_600_000
}

fn base_agent_kind(kind: &str) -> String {
    match kind.find(':') {
        Some(index) if index > 0 => kind[..index].to_string(),
        _ => kind.to_string(),
    }
}

fn model_key(provider: Option<&str>, model: &str) -> String {
    format!("{}\u{1f}{}", provider.unwrap_or(""), model)
}

fn is_generic_mcp_name(name: &str) -> bool {
    let normalized: String = js_trimmed(name)
        .to_lowercase()
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '_' && *ch != '-')
        .collect();
    normalized == "mcp" || normalized == "mcptoolcall"
}

fn title_case(value: &str) -> String {
    value
        .split(|ch: char| ch.is_whitespace() || ch == '_' || ch == ':' || ch == '-')
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn mcp_server_label(server_id: &str) -> String {
    if server_id == "codex_apps" {
        return "Codex Apps".to_string();
    }
    title_case(server_id)
}

fn count_add(entries: &mut Vec<(String, i64)>, key: &str, delta: i64) {
    if let Some(entry) = entries.iter_mut().find(|(existing, _)| existing == key) {
        entry.1 += delta;
        return;
    }
    entries.push((key.to_string(), delta));
}

fn count_add_i64(entries: &mut Vec<(i64, i64)>, key: i64, delta: i64) {
    if let Some(entry) = entries.iter_mut().find(|(existing, _)| *existing == key) {
        entry.1 += delta;
        return;
    }
    entries.push((key, delta));
}

fn tagged_map(entries: impl IntoIterator<Item = (Value, Value)>) -> Value {
    let pairs: Vec<Value> = entries
        .into_iter()
        .map(|(key, value)| Value::Array(vec![key, value]))
        .collect();
    let mut marker = Map::new();
    marker.insert("$map".to_string(), Value::Array(pairs));
    Value::Object(marker)
}

fn string_map(entries: &[(String, i64)]) -> Value {
    tagged_map(
        entries
            .iter()
            .map(|(key, value)| (Value::String(key.clone()), Value::from(*value))),
    )
}

struct AiActionBucket {
    action_type: String,
    count: i64,
    providers: Vec<(String, i64)>,
    models: Vec<(String, i64)>,
}

struct CoreBucket {
    day_index: i64,
    provider: Option<String>,
    total_threads: i64,
    mode_counts: Vec<(String, i64)>,
    messages_sent: i64,
    goals_set: i64,
    total_turns: i64,
    longest_task_ms: i64,
    total_turn_ms: i64,
    hour_counts: Vec<(i64, i64)>,
    model_counts: Vec<(String, i64)>,
    fast_turns: i64,
    effort_turns: i64,
    effort_counts: Vec<(String, i64)>,
    skill_counts: Vec<(String, i64)>,
    total_skills_used: i64,
    workflow_runs: i64,
    subagent_runs: i64,
    mcp_tool_calls: i64,
    mcp_counts: Vec<(String, i64)>,
    ai_actions: Vec<AiActionBucket>,
}

impl CoreBucket {
    fn new(day_index: i64, provider: Option<String>) -> Self {
        Self {
            day_index,
            provider,
            total_threads: 0,
            mode_counts: Vec::new(),
            messages_sent: 0,
            goals_set: 0,
            total_turns: 0,
            longest_task_ms: 0,
            total_turn_ms: 0,
            hour_counts: Vec::new(),
            model_counts: Vec::new(),
            fast_turns: 0,
            effort_turns: 0,
            effort_counts: Vec::new(),
            skill_counts: Vec::new(),
            total_skills_used: 0,
            workflow_runs: 0,
            subagent_runs: 0,
            mcp_tool_calls: 0,
            mcp_counts: Vec::new(),
            ai_actions: Vec::new(),
        }
    }

    fn to_value(&self) -> Value {
        serde_json::json!({
            "dayIndex": self.day_index,
            "provider": self.provider.clone().map_or(Value::Null, Value::String),
            "totalThreads": self.total_threads,
            "modeCounts": string_map(&self.mode_counts),
            "messagesSent": self.messages_sent,
            "goalsSet": self.goals_set,
            "totalTurns": self.total_turns,
            "longestTaskMs": self.longest_task_ms,
            "totalTurnMs": self.total_turn_ms,
            "hourCounts": tagged_map(self.hour_counts.iter().map(|(hour, count)| {
                (Value::from(*hour), Value::from(*count))
            })),
            "modelCounts": string_map(&self.model_counts),
            "fastTurns": self.fast_turns,
            "effortTurns": self.effort_turns,
            "effortCounts": string_map(&self.effort_counts),
            "skillCounts": string_map(&self.skill_counts),
            "totalSkillsUsed": self.total_skills_used,
            "workflowRuns": self.workflow_runs,
            "subagentRuns": self.subagent_runs,
            "mcpToolCalls": self.mcp_tool_calls,
            "mcpCounts": string_map(&self.mcp_counts),
            "aiActions": tagged_map(self.ai_actions.iter().map(|action| {
                (Value::String(action.action_type.clone()), serde_json::json!({
                    "count": action.count,
                    "providers": string_map(&action.providers),
                    "models": string_map(&action.models),
                }))
            })),
        })
    }
}

struct CoreEventRow {
    ts: i64,
    kind: String,
    provider: Option<String>,
    model: Option<String>,
    mode: Option<String>,
    fast: bool,
    effort: Option<String>,
    name: Option<String>,
    value: i64,
}

fn accumulate_ai_action_row(bucket: &mut CoreBucket, row: &CoreEventRow) {
    let Some(action_type) = row.kind.strip_prefix("ai_") else {
        return;
    };
    if !matches!(action_type, "commit" | "pr" | "conflict") {
        return;
    }
    let index = match bucket
        .ai_actions
        .iter()
        .position(|action| action.action_type == action_type)
    {
        Some(index) => index,
        None => {
            bucket.ai_actions.push(AiActionBucket {
                action_type: action_type.to_string(),
                count: 0,
                providers: Vec::new(),
                models: Vec::new(),
            });
            bucket.ai_actions.len() - 1
        }
    };
    let action = &mut bucket.ai_actions[index];
    action.count += 1;
    if let Some(provider) = row.provider.as_deref().filter(|value| !value.is_empty()) {
        count_add(&mut action.providers, provider, 1);
    }
    if let Some(model) = row.model.as_deref().filter(|value| !value.is_empty()) {
        count_add(&mut action.models, model, 1);
    }
}

fn apply_core_event_row(bucket: &mut CoreBucket, row: &CoreEventRow, offset: i64) {
    match row.kind.as_str() {
        "thread_started" => {
            bucket.total_threads += 1;
            let mode = if row.mode.as_deref() == Some("chat") {
                "chat"
            } else {
                "cli"
            };
            count_add(&mut bucket.mode_counts, mode, 1);
        }
        "message" => bucket.messages_sent += 1,
        "goal" => bucket.goals_set += 1,
        "turn" => {
            bucket.total_turns += 1;
            let turn_ms = row.value.max(0);
            if turn_ms > bucket.longest_task_ms {
                bucket.longest_task_ms = turn_ms;
            }
            bucket.total_turn_ms += turn_ms;
            count_add_i64(&mut bucket.hour_counts, local_hour(row.ts, offset), 1);
            if let Some(model) = row.model.as_deref().filter(|value| !value.is_empty()) {
                let key = model_key(row.provider.as_deref(), model);
                count_add(&mut bucket.model_counts, &key, 1);
            }
            if row.fast {
                bucket.fast_turns += 1;
            }
            if let Some(effort) = row.effort.as_deref().filter(|value| !value.is_empty()) {
                bucket.effort_turns += 1;
                count_add(&mut bucket.effort_counts, effort, 1);
            }
        }
        "skill" => {
            let Some(name) = row.name.as_deref().map(js_trimmed) else {
                return;
            };
            if name.is_empty() || name.to_lowercase() == "skill" {
                return;
            }
            count_add(&mut bucket.skill_counts, name, 1);
            bucket.total_skills_used += 1;
        }
        "workflow" => bucket.workflow_runs += 1,
        "subagent" => {
            let is_workflow = row
                .name
                .as_deref()
                .map(js_trimmed)
                .is_some_and(|name| name.to_lowercase() == "workflow");
            if is_workflow {
                bucket.workflow_runs += 1;
            } else {
                bucket.subagent_runs += 1;
            }
        }
        "mcp" => {
            let Some(name) = row.name.as_deref().map(js_trimmed) else {
                return;
            };
            if name.is_empty()
                || is_generic_mcp_name(name)
                || is_generic_mcp_name(&mcp_server_label(name))
            {
                return;
            }
            bucket.mcp_tool_calls += 1;
            if name.to_lowercase() == "codex_apps" {
                return;
            }
            count_add(&mut bucket.mcp_counts, name, 1);
        }
        _ => accumulate_ai_action_row(bucket, row),
    }
}

/// Connection-scoped incremental usage statistics.
pub mod profile;

struct CostTotals {
    tokens: i64,
    unpriced_tokens: i64,
    categorized_tokens: i64,
    observed_tokens: i64,
    estimated_tokens: i64,
    observed_samples: i64,
    estimated_samples: i64,
    observed: Vec<(String, f64)>,
    estimated_usd: f64,
    categories: [i64; 4],
    cache_savings_usd: Option<f64>,
    category_cost_usd: Option<[f64; 4]>,
}

impl CostTotals {
    fn empty() -> Self {
        Self {
            tokens: 0,
            unpriced_tokens: 0,
            categorized_tokens: 0,
            observed_tokens: 0,
            estimated_tokens: 0,
            observed_samples: 0,
            estimated_samples: 0,
            observed: Vec::new(),
            estimated_usd: 0.0,
            categories: [0; 4],
            cache_savings_usd: None,
            category_cost_usd: None,
        }
    }

    fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("tokens".into(), Value::from(self.tokens));
        map.insert("unpricedTokens".into(), Value::from(self.unpriced_tokens));
        map.insert(
            "categorizedTokens".into(),
            Value::from(self.categorized_tokens),
        );
        map.insert("observedTokens".into(), Value::from(self.observed_tokens));
        map.insert("estimatedTokens".into(), Value::from(self.estimated_tokens));
        map.insert("observedSamples".into(), Value::from(self.observed_samples));
        map.insert(
            "estimatedSamples".into(),
            Value::from(self.estimated_samples),
        );
        map.insert(
            "observed".into(),
            Value::Array(
                self.observed
                    .iter()
                    .map(|(currency, amount)| {
                        serde_json::json!({"currency": currency, "amount": amount})
                    })
                    .collect(),
            ),
        );
        map.insert("estimatedUsd".into(), Value::from(self.estimated_usd));
        map.insert(
            "categories".into(),
            serde_json::json!({
                "input": self.categories[0],
                "output": self.categories[1],
                "cacheRead": self.categories[2],
                "cacheWrite": self.categories[3],
            }),
        );
        if let Some(savings) = self.cache_savings_usd {
            map.insert("cacheSavingsUsd".into(), Value::from(savings));
        }
        if let Some(cost) = self.category_cost_usd {
            map.insert(
                "categoryCostUsd".into(),
                serde_json::json!({
                    "input": cost[0],
                    "output": cost[1],
                    "cacheRead": cost[2],
                    "cacheWrite": cost[3],
                }),
            );
        }
        Value::Object(map)
    }
}

struct HistoricalBucket {
    day_index: i64,
    provider: Option<String>,
    token_model_key: String,
    cost_model_key: String,
    totals: CostTotals,
    pricing: Vec<Value>,
}

fn pricing_number(value: &Value, key: &str) -> Option<f64> {
    value
        .get(key)?
        .as_f64()
        .filter(|number| number.is_finite() && *number >= 0.0)
}

fn tokens_categories(value: &Value) -> Option<[i64; 4]> {
    let read =
        |key: &str| -> Option<i64> { value.get(key)?.as_i64().filter(|number| *number >= 0) };
    Some([
        read("input")?,
        read("output")?,
        read("cacheRead")?,
        read("cacheWrite")?,
    ])
}

/// `addCostSample`: fold one token sample into a totals accumulator.
fn add_cost_sample(totals: &mut CostTotals, value: i64, details: Option<&Value>) {
    totals.tokens += value;
    let tokens = details.and_then(|record| record.get("tokens"));
    let observed = details.and_then(|record| record.get("observed"));
    let estimate = details.and_then(|record| record.get("estimate"));
    if observed.is_none() && estimate.is_none() {
        totals.unpriced_tokens += value;
    }
    let categories = tokens.and_then(tokens_categories);
    if let Some(categories) = categories {
        totals.categorized_tokens += value;
        for (total, count) in totals.categories.iter_mut().zip(categories) {
            *total += count;
        }
    }
    if let Some(observed) = observed {
        let currency = observed.get("currency").and_then(Value::as_str);
        let amount = observed.get("amount").and_then(Value::as_f64);
        if let (Some(currency), Some(amount)) = (currency, amount) {
            if let Some(entry) = totals.observed.iter_mut().find(|(key, _)| key == currency) {
                entry.1 += amount;
            } else {
                totals.observed.push((currency.to_string(), amount));
            }
            totals.observed_samples += 1;
            totals.observed_tokens += value;
        }
    }
    if let Some(estimate) = estimate {
        let amount = estimate.get("amount").and_then(Value::as_f64);
        if let Some(amount) = amount {
            totals.estimated_usd += amount;
            totals.estimated_samples += 1;
            totals.estimated_tokens += value;
            if let (Some(categories), Some(pricing)) = (categories, estimate.get("pricing")) {
                let price = |key: &str| pricing_number(pricing, key).unwrap_or(0.0);
                let one_hour = categories[3]
                    .min(
                        tokens
                            .and_then(|tokens| tokens.get("cacheWrite1h"))
                            .and_then(Value::as_i64)
                            .unwrap_or(0),
                    )
                    .max(0);
                let category_cost = [
                    categories[0] as f64 * price("input") / 1_000_000.0,
                    categories[1] as f64 * price("output") / 1_000_000.0,
                    categories[2] as f64 * price("cacheRead") / 1_000_000.0,
                    ((categories[3] - one_hour) as f64 * price("cacheWrite")
                        + one_hour as f64 * price("cacheWrite1h"))
                        / 1_000_000.0,
                ];
                let existing = totals.category_cost_usd.get_or_insert([0.0; 4]);
                for index in 0..4 {
                    existing[index] += category_cost[index];
                }
                let input_price = price("input");
                let cache_read_price = price("cacheRead");
                let savings = if categories[2] <= 0 || input_price <= cache_read_price {
                    0.0
                } else {
                    categories[2] as f64 * (input_price - cache_read_price) / 1_000_000.0
                };
                if savings > 0.0 {
                    *totals.cache_savings_usd.get_or_insert(0.0) += savings;
                }
            }
        }
    }
}

fn fold_bucket_sample(
    buckets: &mut profile::TokenBuckets,
    day_index: i64,
    provider: Option<&str>,
    token_model_key: &str,
    cost_model_key: &str,
    value: i64,
    cost_details: Option<&Value>,
) {
    let key = (
        day_index,
        provider.map(str::to_owned),
        token_model_key.to_owned(),
        cost_model_key.to_owned(),
    );
    let bucket = buckets
        .entry(key)
        .or_insert_with_key(|(day, agent, token, cost)| HistoricalBucket {
            day_index: *day,
            provider: agent.clone(),
            token_model_key: token.clone(),
            cost_model_key: cost.clone(),
            totals: CostTotals::empty(),
            pricing: Vec::new(),
        });
    add_cost_sample(&mut bucket.totals, value, cost_details);
    if let Some(pricing) = cost_details
        .and_then(|record| record.get("estimate"))
        .and_then(|estimate| estimate.get("pricing"))
    {
        let id = pricing.get("id").and_then(Value::as_str).unwrap_or("");
        if let Some(existing) = bucket
            .pricing
            .iter_mut()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some(id))
        {
            *existing = pricing.clone();
        } else {
            bucket.pricing.push(pricing.clone());
        }
    }
}

fn pricing_object_valid(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    for key in ["id", "model", "source", "reviewedAt", "effectiveFrom"] {
        if record.get(key).and_then(Value::as_str).is_none() {
            return false;
        }
    }
    for key in ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] {
        if !record
            .get(key)
            .and_then(Value::as_f64)
            .is_some_and(|number| number.is_finite() && number >= 0.0)
        {
            return false;
        }
    }
    // `z.string().url()`: a scheme-prefixed value without whitespace.
    record
        .get("source")
        .and_then(Value::as_str)
        .is_some_and(|source| {
            !source.chars().any(char::is_whitespace)
                && source
                    .split_once(':')
                    .is_some_and(|(scheme, rest)| !scheme.is_empty() && !rest.is_empty())
        })
}

/// `parseUsageCostRecord`: validated stored cost details with unknown keys
/// dropped, exactly the Zod-parsed shape the profile rollup caches.
fn parse_usage_cost_record(raw: Option<&str>) -> Option<Value> {
    let raw = raw.filter(|text| !text.is_empty())?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let record = parsed.as_object()?;
    if record.get("version").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let mut out = Map::new();
    out.insert("version".into(), Value::from(1));
    if let Some(model) = record.get("model") {
        out.insert("model".into(), Value::String(model.as_str()?.to_string()));
    }
    if let Some(tokens) = record.get("tokens") {
        let tokens = tokens.as_object()?;
        let categories = tokens_categories(&Value::Object(tokens.clone()))?;
        let mut value = Map::new();
        value.insert("input".into(), Value::from(categories[0]));
        value.insert("output".into(), Value::from(categories[1]));
        value.insert("cacheRead".into(), Value::from(categories[2]));
        value.insert("cacheWrite".into(), Value::from(categories[3]));
        if let Some(one_hour) = tokens.get("cacheWrite1h") {
            value.insert(
                "cacheWrite1h".into(),
                Value::from(one_hour.as_i64().filter(|number| *number >= 0)?),
            );
        }
        out.insert("tokens".into(), Value::Object(value));
    }
    if let Some(observed) = record.get("observed") {
        let observed = observed.as_object()?;
        let amount = observed
            .get("amount")
            .and_then(Value::as_f64)
            .filter(|number| number.is_finite() && *number >= 0.0)?;
        let currency = observed.get("currency").and_then(Value::as_str)?;
        if currency.len() != 3 || !currency.chars().all(|ch| ch.is_ascii_uppercase()) {
            return None;
        }
        out.insert(
            "observed".into(),
            serde_json::json!({"amount": amount, "currency": currency}),
        );
    }
    if let Some(estimate) = record.get("estimate") {
        let estimate = estimate.as_object()?;
        let amount = estimate
            .get("amount")
            .and_then(Value::as_f64)
            .filter(|number| number.is_finite() && *number >= 0.0)?;
        let pricing = estimate.get("pricing")?;
        if !pricing_object_valid(pricing) {
            return None;
        }
        out.insert(
            "estimate".into(),
            serde_json::json!({"amount": amount, "pricing": pricing}),
        );
    }
    Some(Value::Object(out))
}

fn pricing_tokens(value: &Value) -> Option<crate::writer::usage_pricing::PricingTokens> {
    let categories = tokens_categories(value)?;
    let one_hour: Option<i64> = match value.get("cacheWrite1h") {
        None => None,
        Some(raw) => Some(raw.as_i64().filter(|number| *number >= 0)?),
    };
    Some(crate::writer::usage_pricing::PricingTokens {
        input: categories[0],
        output: categories[1],
        cache_read: categories[2],
        cache_write: categories[3],
        cache_write_1h: one_hour,
    })
}

/// `costDetailsWithDatedEstimate`: fill a missing list-rate estimate from the
/// historical pricing snapshot (shared with the usage-ledger writer).
fn cost_details_with_dated_estimate(
    details: Option<Value>,
    occurred_at: i64,
    lead_model: Option<&str>,
) -> Option<Value> {
    let mut details = details?;
    let Some(tokens_value) = details.get("tokens").cloned() else {
        return Some(details);
    };
    if details.get("estimate").is_some() {
        return Some(details);
    }
    let recorded = details
        .get("model")
        .and_then(Value::as_str)
        .map(js_trimmed)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let lead = lead_model
        .map(js_trimmed)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let Some(model) = recorded.clone().or(lead) else {
        return Some(details);
    };
    let Some(tokens) = pricing_tokens(&tokens_value) else {
        return Some(details);
    };
    let Some(estimate) = crate::writer::usage_pricing::historical_token_estimate(
        Some(model.as_str()),
        &tokens,
        occurred_at,
    ) else {
        return Some(details);
    };
    let estimate = crate::writer::usage_pricing::estimate_json(&estimate);
    if let Some(record) = details.as_object_mut() {
        if recorded.is_none() {
            record.insert("model".into(), Value::String(model));
        }
        record.insert("estimate".into(), estimate);
    }
    Some(details)
}

// ── B4 bounded catalog and history reads ─────────────────────────────
//
// These readers mirror the TypeScript page builders in
// `src/host/remote/server/{catalogPageBuilders,boundedHistoryDatabaseReads,
// historyReadBudget,catalogShellBody}.ts` and the DB slices in
// `src/host/db/{catalogReads,completedTurnPages,legacyCatalogReads}.ts`.
// Live overlays are supplied by the host as a frozen snapshot.
#[path = "reader/catalog.rs"]
mod catalog;
#[path = "reader/refusal.rs"]
mod refusal;
#[path = "reader/sort_key.rs"]
mod sort_key;
use sort_key::SortKey;

const CATALOG_HOST_WIRE_MAX_BYTES: i64 = 32 * 1024 * 1024;
const CATALOG_HOST_DECODE_MAX_BYTES: i64 = 64 * 1024 * 1024;
const CATALOG_ROW_ENVELOPE_BYTES: i64 = 4096;
const CATALOG_JSON_BOUND_FACTOR: i64 = 6;
const CATALOG_PAGE_MAX_LIMIT: i64 = 200;
const CATALOG_READS_CAPABILITY: &str = "bounded-v1";
const CATALOG_INVENTORY_THREAD_CURSOR_PREFIX: &str = "ti1.";
const CATALOG_INVENTORY_PROJECT_CURSOR_PREFIX: &str = "pi1.";
const CATALOG_PAINT_THREAD_CURSOR_PREFIX: &str = "tp1.";
const CATALOG_PAINT_UPDATED_CURSOR_PREFIX: &str = "tu2.";
const CATALOG_PAINT_CREATED_CURSOR_PREFIX: &str = "tc2.";
const CATALOG_PAINT_PROJECT_CURSOR_PREFIX: &str = "pj1.";
const CATALOG_CURSOR_MAX_LENGTH: usize = 4096;
const CATALOG_SHELL_TIMESTAMP_PLACEHOLDER: &str = "1970-01-01T00:00:00.000Z";
const HISTORY_TURNS_SOFT_PACK_WIRE_BYTES: i64 = 256 * 1024;
const HISTORY_COMPLETED_TURNS_MAX_LIMIT: i64 = 500;
const HISTORY_ITEMS_MAX_LIMIT: i64 = 500;
const HISTORY_TURN_ROW_ENVELOPE_BYTES: i64 = 256;
const HISTORY_TURNS_CURSOR_PREFIX: &str = "ct1.";

#[derive(Clone, Copy)]
struct CatalogCaps {
    max_wire: i64,
    max_decode: i64,
    soft_pack_wire: i64,
}

fn catalog_caps(value: Option<&Value>) -> Option<CatalogCaps> {
    let caps = value?.as_object()?;
    let max_wire = caps.get("maxWireBytes")?.as_i64()?;
    let max_decode = caps.get("maxDecodeBytes")?.as_i64()?;
    let soft_pack_wire = caps.get("softPackWireBytes")?.as_i64()?;
    if max_wire < 0 || max_decode < 0 || soft_pack_wire < 0 {
        return None;
    }
    Some(CatalogCaps {
        max_wire,
        max_decode,
        soft_pack_wire,
    })
}

fn utf16_units(text: &str) -> i64 {
    i64::try_from(text.encode_utf16().count()).unwrap_or(i64::MAX)
}

/// `measureCatalogBody`: UTF-8 wire bytes and `2 × UTF-16 code units`.
fn catalog_measure(body: &str) -> (i64, i64) {
    (
        i64::try_from(body.len()).unwrap_or(i64::MAX),
        utf16_units(body).saturating_mul(2),
    )
}

fn catalog_body_fits(body: &str, caps: &CatalogCaps) -> bool {
    let (wire, decode) = catalog_measure(body);
    wire <= caps.max_wire && decode <= caps.max_decode
}

fn encode_catalog_cursor(prefix: &str, payload: &Value) -> String {
    let json = json_string(payload);
    format!(
        "{prefix}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json.as_bytes())
    )
}

/// Strict prefix, bounded length, base64url payload, JSON object result.
fn decode_catalog_cursor(cursor: &str, prefix: &str) -> Option<Value> {
    if cursor.is_empty() || cursor.len() > CATALOG_CURSOR_MAX_LENGTH || !cursor.starts_with(prefix)
    {
        return None;
    }
    let encoded = &cursor[prefix.len()..];
    if encoded.is_empty()
        || !encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn cursor_non_empty_string(record: &Map<String, Value>, key: &str) -> Option<String> {
    record
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

struct CatalogInventoryCursor {
    id: String,
    frontier: String,
}

fn decode_catalog_inventory_cursor(cursor: &str, prefix: &str) -> Option<CatalogInventoryCursor> {
    let payload = decode_catalog_cursor(cursor, prefix)?;
    let record = payload.as_object()?;
    Some(CatalogInventoryCursor {
        id: cursor_non_empty_string(record, "i")?,
        frontier: cursor_non_empty_string(record, "f")?,
    })
}

struct CatalogThreadPaintCursor {
    sort_order: SortKey,
    key: String,
    id: String,
}

fn decode_catalog_thread_paint_cursor(
    cursor: &str,
    prefix: &str,
    order: &str,
) -> Option<CatalogThreadPaintCursor> {
    let payload = decode_catalog_cursor(cursor, prefix)?;
    let record = payload.as_object()?;
    let id = cursor_non_empty_string(record, "i")?;
    match order {
        "manual" => Some(CatalogThreadPaintCursor {
            sort_order: SortKey::from_cursor(record)?,
            key: String::new(),
            id,
        }),
        "updated" => Some(CatalogThreadPaintCursor {
            sort_order: SortKey::Integer(0),
            key: cursor_non_empty_string(record, "u")?,
            id,
        }),
        "created" => Some(CatalogThreadPaintCursor {
            sort_order: SortKey::Integer(0),
            key: cursor_non_empty_string(record, "c")?,
            id,
        }),
        _ => None,
    }
}

fn decode_catalog_project_paint_cursor(cursor: &str) -> Option<(SortKey, String)> {
    let payload = decode_catalog_cursor(cursor, CATALOG_PAINT_PROJECT_CURSOR_PREFIX)?;
    let record = payload.as_object()?;
    Some((
        SortKey::from_cursor(record)?,
        cursor_non_empty_string(record, "i")?,
    ))
}

const CATALOG_THREAD_RAW_COLUMNS: [&str; 22] = [
    "t.id",
    "t.project_id",
    "t.workspace_id",
    "t.title",
    "t.agent_kind",
    "t.agent_instance_id",
    "t.status",
    "t.attention",
    "(CASE WHEN t.status = 'error' THEN t.error_message ELSE NULL END)",
    "t.thread_status_source",
    "t.worktree_path",
    "t.worktree_branch",
    "t.group_id",
    "t.group_name",
    "t.parent_thread_id",
    "t.archived_at",
    "t.done_at",
    "t.created_at",
    "t.updated_at",
    "t.active_turn_started_at",
    "t.last_turn_started_at",
    "t.last_turn_ended_at",
];

const CATALOG_THREAD_JSON_COLUMNS: [&str; 4] = [
    "t.config",
    "t.session_ref",
    "t.forked_from",
    "t.additional_directories",
];

const CATALOG_PROJECT_RAW_COLUMNS: [&str; 11] = [
    "p.id",
    "p.name",
    "p.icon",
    "p.location_kind",
    "p.location_path",
    "p.location_distro",
    "p.location_linux_path",
    "p.location_unc_path",
    "p.worktree_base_branch",
    "p.workspace_id",
    "p.created_at",
];

const CATALOG_PROJECT_JSON_COLUMNS: [&str; 7] = [
    "p.last_draft_config",
    "p.scripts",
    "p.search_settings",
    "p.worktree_location",
    "p.gh_account",
    "p.pinned_branches",
    "p.plugin_overrides",
];

fn guarded_escaped_bytes(column: &str) -> String {
    format!(
        "CASE WHEN {column} IS NULL OR {column} = '' THEN 0 \
         ELSE length(CAST(json_quote({column}) AS BLOB)) END"
    )
}

fn guarded_escaped_code_points(column: &str) -> String {
    format!(
        "CASE WHEN {column} IS NULL OR {column} = '' THEN 0 \
         ELSE length(json_quote({column})) END"
    )
}

fn sum_expressions(expressions: &[String]) -> String {
    if expressions.is_empty() {
        "0".to_string()
    } else {
        format!("({})", expressions.join(" + "))
    }
}

fn json_quote_byte_sum(columns: &[&str]) -> String {
    sum_expressions(
        &columns
            .iter()
            .map(|column| format!("length(CAST(json_quote(coalesce({column}, '')) AS BLOB))"))
            .collect::<Vec<_>>(),
    )
}

fn stored_byte_sum(columns: &[&str]) -> String {
    sum_expressions(
        &columns
            .iter()
            .map(|column| format!("length(CAST(coalesce({column}, '') AS BLOB))"))
            .collect::<Vec<_>>(),
    )
}

fn catalog_bound_wire_expression(raw: &[&str], json: &[&str]) -> String {
    format!(
        "({} + {CATALOG_JSON_BOUND_FACTOR} * ({}))",
        json_quote_byte_sum(raw),
        stored_byte_sum(json)
    )
}

#[derive(Clone)]
struct CatalogRowMeta {
    id: String,
    sort_order: SortKey,
    updated_at: String,
    created_at: String,
    bound_wire_bytes: i64,
    lower_bound_wire_bytes: i64,
    lower_bound_decode_bytes: i64,
}

struct CatalogPhase1Page {
    rows: Vec<CatalogRowMeta>,
    more_beyond_window: bool,
    frontier: Option<String>,
}

fn catalog_row_meta(
    id: String,
    sort_order: SortKey,
    updated_at: String,
    created_at: String,
    bound_wire: Option<i64>,
    lower_wire: Option<i64>,
    lower_cps: Option<i64>,
) -> CatalogRowMeta {
    let lower_bound_wire_bytes = lower_wire.unwrap_or(0).max(0);
    let lower_units = lower_cps
        .unwrap_or(0)
        .max(0)
        .max((lower_bound_wire_bytes + 2) / 3);
    CatalogRowMeta {
        id,
        sort_order,
        updated_at,
        created_at,
        bound_wire_bytes: CATALOG_ROW_ENVELOPE_BYTES + bound_wire.unwrap_or(0).max(0),
        lower_bound_wire_bytes,
        lower_bound_decode_bytes: lower_units.saturating_mul(2),
    }
}

fn read_catalog_phase1_rows(
    conn: &Connection,
    sql: &str,
    bind: &[rusqlite::types::Value],
    limit: i64,
) -> OpResult<(Vec<CatalogRowMeta>, bool)> {
    let mut stmt = conn.prepare(sql).map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params_from_iter(bind.iter()), |row| {
            Ok((
                row.get::<_, String>(0)?,
                SortKey::read(row, 1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, Option<i64>>(6)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut window = Vec::new();
    for row in mapped {
        let (id, sort_order, updated_at, created_at, bound, lower, lower_cps) =
            row.map_err(sql_failed)?;
        window.push(catalog_row_meta(
            id, sort_order, updated_at, created_at, bound, lower, lower_cps,
        ));
    }
    let more = i64::try_from(window.len()).unwrap_or(i64::MAX) > limit;
    window.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    Ok((window, more))
}

fn catalog_thread_phase1(
    conn: &Connection,
    mode: &str,
    order: &str,
    limit: i64,
    cursor: Option<&str>,
    ids_only: bool,
) -> OpResult<Option<CatalogPhase1Page>> {
    if !(1..=CATALOG_PAGE_MAX_LIMIT).contains(&limit) {
        return Ok(None);
    }
    let mut conditions: Vec<String> = Vec::new();
    let mut bind: Vec<rusqlite::types::Value> = Vec::new();
    let mut frontier: Option<String> = None;
    if mode == "inventory" {
        if let Some(cursor) = cursor {
            let Some(decoded) =
                decode_catalog_inventory_cursor(cursor, CATALOG_INVENTORY_THREAD_CURSOR_PREFIX)
            else {
                return Ok(None);
            };
            conditions.push("t.id > ?".into());
            conditions.push("t.id <= ?".into());
            bind.push(bind_text(&decoded.id));
            bind.push(bind_text(&decoded.frontier));
            frontier = Some(decoded.frontier);
        } else {
            let max_id: Option<String> = conn
                .query_row("SELECT MAX(id) FROM threads", [], |row| row.get(0))
                .map_err(sql_failed)?;
            let Some(max_id) = max_id else {
                return Ok(Some(CatalogPhase1Page {
                    rows: Vec::new(),
                    more_beyond_window: false,
                    frontier: None,
                }));
            };
            conditions.push("t.id <= ?".into());
            bind.push(bind_text(&max_id));
            frontier = Some(max_id);
        }
    } else if mode == "page" {
        if let Some(cursor) = cursor {
            let prefix = match order {
                "updated" => CATALOG_PAINT_UPDATED_CURSOR_PREFIX,
                "created" => CATALOG_PAINT_CREATED_CURSOR_PREFIX,
                _ => CATALOG_PAINT_THREAD_CURSOR_PREFIX,
            };
            let Some(decoded) = decode_catalog_thread_paint_cursor(cursor, prefix, order) else {
                return Ok(None);
            };
            match order {
                "manual" => {
                    conditions.push("(t.sort_order, t.id) > (?, ?)".into());
                    bind.push(decoded.sort_order.bind());
                    bind.push(bind_text(&decoded.id));
                }
                "updated" => {
                    conditions.push("(t.updated_at, t.id) < (?, ?)".into());
                    bind.push(bind_text(&decoded.key));
                    bind.push(bind_text(&decoded.id));
                }
                "created" => {
                    conditions.push("(t.created_at, t.id) < (?, ?)".into());
                    bind.push(bind_text(&decoded.key));
                    bind.push(bind_text(&decoded.id));
                }
                _ => return Ok(None),
            }
        }
    } else {
        return Ok(None);
    }
    let order_by = if mode == "inventory" {
        "t.id ASC"
    } else {
        match order {
            "updated" => "t.updated_at DESC, t.id DESC",
            "created" => "t.created_at DESC, t.id DESC",
            "manual" => "t.sort_order ASC, t.id ASC",
            _ => return Ok(None),
        }
    };
    let where_sql = if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    };
    if ids_only {
        // The inventory cursor only uses the id. Stay on the primary-key
        // index and pack the escaped strings without the full row envelope.
        let sql = format!(
            "SELECT t.id, 0, '', '', 0, {}, {} FROM threads t {where_sql} ORDER BY t.id LIMIT ?",
            guarded_escaped_bytes("t.id"),
            guarded_escaped_code_points("t.id")
        );
        bind.push(bind_int(limit + 1));
        let (mut rows, more_beyond_window) = read_catalog_phase1_rows(conn, &sql, &bind, limit)?;
        for row in &mut rows {
            row.bound_wire_bytes = row.lower_bound_wire_bytes + 3;
        }
        return Ok(Some(CatalogPhase1Page {
            rows,
            more_beyond_window,
            frontier,
        }));
    }
    let sql = format!(
        "SELECT t.id, t.sort_order, t.updated_at, t.created_at, \
         {} AS bound_wire, {} AS lower_wire, {} AS lower_cps \
         FROM threads t {where_sql} ORDER BY {order_by} LIMIT ?",
        catalog_bound_wire_expression(&CATALOG_THREAD_RAW_COLUMNS, &CATALOG_THREAD_JSON_COLUMNS),
        sum_expressions(
            &CATALOG_THREAD_RAW_COLUMNS
                .iter()
                .map(|column| guarded_escaped_bytes(column))
                .collect::<Vec<_>>()
        ),
        sum_expressions(
            &CATALOG_THREAD_RAW_COLUMNS
                .iter()
                .map(|column| guarded_escaped_code_points(column))
                .collect::<Vec<_>>()
        ),
    );
    bind.push(bind_int(limit + 1));
    let (mut rows, more_beyond_window) = read_catalog_phase1_rows(conn, &sql, &bind, limit)?;
    let icon_cache = read_project_icon_cache_entries(conn);
    if !rows.is_empty() && icon_cache.values().any(|entry| entry.data_url.is_some()) {
        let candidate_ids: Vec<&str> = rows
            .iter()
            .filter(|row| {
                icon_cache
                    .get(&row.id)
                    .and_then(|entry| entry.data_url.as_ref())
                    .is_some()
            })
            .map(|row| row.id.as_str())
            .collect();
        if !candidate_ids.is_empty() {
            let placeholders = vec!["?"; candidate_ids.len()].join(", ");
            let meta_sql = format!(
                "SELECT id, icon, location_kind, location_path, location_linux_path, location_unc_path \
                 FROM projects WHERE id IN ({placeholders})"
            );
            let mut meta_stmt = conn.prepare(&meta_sql).map_err(sql_failed)?;
            let mapped = meta_stmt
                .query_map(params_from_iter(candidate_ids.iter()), |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                    ))
                })
                .map_err(sql_failed)?;
            let mut extras: HashMap<String, i64> = HashMap::with_capacity(candidate_ids.len());
            for item in mapped {
                let (id, icon, kind, path, linux_path, unc_path) = item.map_err(sql_failed)?;
                if let Some(url) = cached_project_icon_url(
                    &icon_cache,
                    &id,
                    icon.as_deref(),
                    &kind,
                    path.as_deref(),
                    linux_path.as_deref(),
                    unc_path.as_deref(),
                ) {
                    // Add upper bound for `"iconDataUrl":"..."` (pure ASCII base64, +24 bytes key/quotes/comma).
                    extras.insert(id, (url.len() + 24) as i64);
                }
            }
            for row in &mut rows {
                if let Some(extra) = extras.get(&row.id) {
                    row.bound_wire_bytes += *extra;
                }
            }
        }
    }
    Ok(Some(CatalogPhase1Page {
        rows,
        more_beyond_window,
        frontier,
    }))
}

fn catalog_project_phase1(
    conn: &Connection,
    mode: &str,
    limit: i64,
    cursor: Option<&str>,
) -> OpResult<Option<CatalogPhase1Page>> {
    if !(1..=CATALOG_PAGE_MAX_LIMIT).contains(&limit) {
        return Ok(None);
    }
    let mut conditions: Vec<String> = Vec::new();
    let mut bind: Vec<rusqlite::types::Value> = Vec::new();
    let mut frontier: Option<String> = None;
    if mode == "inventory" {
        if let Some(cursor) = cursor {
            let Some(decoded) =
                decode_catalog_inventory_cursor(cursor, CATALOG_INVENTORY_PROJECT_CURSOR_PREFIX)
            else {
                return Ok(None);
            };
            conditions.push("p.id > ?".into());
            conditions.push("p.id <= ?".into());
            bind.push(bind_text(&decoded.id));
            bind.push(bind_text(&decoded.frontier));
            frontier = Some(decoded.frontier);
        } else {
            let max_id: Option<String> = conn
                .query_row("SELECT MAX(id) FROM projects", [], |row| row.get(0))
                .map_err(sql_failed)?;
            let Some(max_id) = max_id else {
                return Ok(Some(CatalogPhase1Page {
                    rows: Vec::new(),
                    more_beyond_window: false,
                    frontier: None,
                }));
            };
            conditions.push("p.id <= ?".into());
            bind.push(bind_text(&max_id));
            frontier = Some(max_id);
        }
    } else if mode == "page" {
        if let Some(cursor) = cursor {
            let Some((sort_order, id)) = decode_catalog_project_paint_cursor(cursor) else {
                return Ok(None);
            };
            conditions.push("(p.sort_order, p.id) > (?, ?)".into());
            bind.push(sort_order.bind());
            bind.push(bind_text(&id));
        }
    } else {
        return Ok(None);
    }
    let order_by = if mode == "inventory" {
        "p.id ASC"
    } else {
        "p.sort_order ASC, p.id ASC"
    };
    let project_lower_wire = vec![
        guarded_escaped_bytes("p.id"),
        guarded_escaped_bytes("p.name"),
        guarded_escaped_bytes("p.icon"),
        guarded_escaped_bytes("p.created_at"),
        guarded_escaped_bytes("p.workspace_id"),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN 0 ELSE {} END",
            guarded_escaped_bytes("p.location_path")
        ),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN {} ELSE 0 END",
            guarded_escaped_bytes("p.location_distro")
        ),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN {} ELSE 0 END",
            guarded_escaped_bytes("p.location_linux_path")
        ),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN {} ELSE 0 END",
            guarded_escaped_bytes("p.location_unc_path")
        ),
    ];
    let project_lower_cps = vec![
        guarded_escaped_code_points("p.id"),
        guarded_escaped_code_points("p.name"),
        guarded_escaped_code_points("p.icon"),
        guarded_escaped_code_points("p.created_at"),
        guarded_escaped_code_points("p.workspace_id"),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN 0 ELSE {} END",
            guarded_escaped_code_points("p.location_path")
        ),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN {} ELSE 0 END",
            guarded_escaped_code_points("p.location_distro")
        ),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN {} ELSE 0 END",
            guarded_escaped_code_points("p.location_linux_path")
        ),
        format!(
            "CASE WHEN p.location_kind = 'wsl' THEN {} ELSE 0 END",
            guarded_escaped_code_points("p.location_unc_path")
        ),
    ];
    let where_sql = if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    };
    let sql = format!(
        "SELECT p.id, p.sort_order AS sort_order, p.created_at AS created_at, \
         p.created_at AS updated_at, \
         {} AS bound_wire, {} AS lower_wire, {} AS lower_cps \
         FROM projects p {where_sql} ORDER BY {order_by} LIMIT ?",
        catalog_bound_wire_expression(&CATALOG_PROJECT_RAW_COLUMNS, &CATALOG_PROJECT_JSON_COLUMNS),
        sum_expressions(&project_lower_wire),
        sum_expressions(&project_lower_cps),
    );
    bind.push(bind_int(limit + 1));
    let (mut rows, more_beyond_window) = read_catalog_phase1_rows(conn, &sql, &bind, limit)?;
    let icon_cache = read_project_icon_cache_entries(conn);
    if !rows.is_empty() && icon_cache.values().any(|entry| entry.data_url.is_some()) {
        let candidate_ids: Vec<&str> = rows
            .iter()
            .filter(|row| {
                icon_cache
                    .get(&row.id)
                    .and_then(|entry| entry.data_url.as_ref())
                    .is_some()
            })
            .map(|row| row.id.as_str())
            .collect();
        if !candidate_ids.is_empty() {
            let placeholders = vec!["?"; candidate_ids.len()].join(", ");
            let meta_sql = format!(
                "SELECT id, icon, location_kind, location_path, location_linux_path, location_unc_path \
                 FROM projects WHERE id IN ({placeholders})"
            );
            let mut meta_stmt = conn.prepare(&meta_sql).map_err(sql_failed)?;
            let mapped = meta_stmt
                .query_map(params_from_iter(candidate_ids.iter()), |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                    ))
                })
                .map_err(sql_failed)?;
            let mut extras: HashMap<String, i64> = HashMap::with_capacity(candidate_ids.len());
            for item in mapped {
                let (id, icon, kind, path, linux_path, unc_path) = item.map_err(sql_failed)?;
                if let Some(url) = cached_project_icon_url(
                    &icon_cache,
                    &id,
                    icon.as_deref(),
                    &kind,
                    path.as_deref(),
                    linux_path.as_deref(),
                    unc_path.as_deref(),
                ) {
                    // Add upper bound for `"iconDataUrl":"..."` (pure ASCII base64, +24 bytes key/quotes/comma).
                    extras.insert(id, (url.len() + 24) as i64);
                }
            }
            for row in &mut rows {
                if let Some(extra) = extras.get(&row.id) {
                    row.bound_wire_bytes += *extra;
                }
            }
        }
    }
    Ok(Some(CatalogPhase1Page {
        rows,
        more_beyond_window,
        frontier,
    }))
}

fn pack_catalog_rows(
    rows: &[CatalogRowMeta],
    limit: i64,
    soft_pack_wire_bytes: i64,
) -> (Vec<CatalogRowMeta>, bool) {
    let mut packed = Vec::new();
    let mut accumulated = 0i64;
    for row in rows {
        if i64::try_from(packed.len()).unwrap_or(i64::MAX) == limit {
            return (packed, true);
        }
        if !packed.is_empty() && accumulated + row.bound_wire_bytes > soft_pack_wire_bytes {
            return (packed, true);
        }
        packed.push(row.clone());
        accumulated += row.bound_wire_bytes;
    }
    let has_more = rows.len() > packed.len();
    (packed, has_more)
}

fn catalog_row_lower_proves_oversized(row: &CatalogRowMeta, caps: &CatalogCaps) -> bool {
    row.lower_bound_wire_bytes > caps.max_wire || row.lower_bound_decode_bytes > caps.max_decode
}

fn catalog_threads_by_ids(conn: &Connection, ids: &[String]) -> OpResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(", ");
    let sql = format!("SELECT {THREAD_COLUMNS} FROM threads WHERE id IN ({placeholders})");
    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params_from_iter(ids.iter()), read_thread_row)
        .map_err(sql_failed)?;
    let mut by_id: HashMap<String, ThreadRow> = HashMap::new();
    for row in mapped {
        let row = row.map_err(sql_failed)?;
        by_id.insert(row.id.clone(), row);
    }
    let mut threads = Vec::new();
    for id in ids {
        if let Some(row) = by_id.remove(id) {
            threads.push(thread_value(row)?);
        }
    }
    crate::writer::thread_pull_requests::attach_for_threads(conn, &mut threads)?;
    Ok(threads)
}

const CATALOG_PROJECT_PHASE2_COLUMNS: &str = "id, name, icon, location_kind, location_path, \
     location_distro, location_linux_path, location_unc_path, last_draft_config, scripts, \
     search_settings, worktree_location, NULL AS mcp_servers, gh_account, worktree_base_branch, \
     pinned_branches, plugin_overrides, workspace_id, disabled, created_at";

pub(crate) fn catalog_projects_by_ids(conn: &Connection, ids: &[String]) -> OpResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(", ");
    let sql = format!(
        "SELECT {CATALOG_PROJECT_PHASE2_COLUMNS} FROM projects WHERE id IN ({placeholders})"
    );
    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params_from_iter(ids.iter()), read_project_row)
        .map_err(sql_failed)?;
    let mut by_id: HashMap<String, ProjectRow> = HashMap::new();
    for row in mapped {
        let row = row.map_err(sql_failed)?;
        by_id.insert(row.id.clone(), row);
    }
    let icon_cache = read_project_icon_cache_entries(conn);
    let mut projects = Vec::new();
    for id in ids {
        if let Some(row) = by_id.remove(id) {
            projects.push(project_value_with_icon_cache(row, Some(&icon_cache))?);
        }
    }
    Ok(projects)
}

fn catalog_runtime_summaries_for(conn: &Connection, threads: &[Value]) -> OpResult<Value> {
    let ids: Vec<String> = threads
        .iter()
        .filter(|thread| thread.get("archived").and_then(Value::as_bool) != Some(true))
        .filter_map(|thread| thread.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    let all = runtime_summaries(conn, &ids)?;
    let mut summaries = Map::new();
    for id in &ids {
        if let Some(summary) = all.get(id) {
            summaries.insert(id.clone(), summary.clone());
        }
    }
    Ok(Value::Object(summaries))
}

fn catalog_git_summaries_for(all: Option<&Value>, threads: &[Value]) -> Value {
    let ids: std::collections::HashSet<&str> = threads
        .iter()
        .filter_map(|thread| thread.get("id").and_then(Value::as_str))
        .collect();
    let mut sliced = Map::new();
    if let Some(Value::Object(summaries)) = all {
        for (id, summary) in summaries {
            if ids.contains(id.as_str()) {
                sliced.insert(id.clone(), summary.clone());
            }
        }
    }
    Value::Object(sliced)
}

fn catalog_thread_continuation_cursor(
    mode: &str,
    order: &str,
    last: &CatalogRowMeta,
    frontier: Option<&str>,
) -> Option<String> {
    if mode == "inventory" {
        let frontier = frontier?;
        return Some(encode_catalog_cursor(
            CATALOG_INVENTORY_THREAD_CURSOR_PREFIX,
            &serde_json::json!({"i": last.id, "f": frontier}),
        ));
    }
    Some(match order {
        "manual" => encode_catalog_cursor(
            CATALOG_PAINT_THREAD_CURSOR_PREFIX,
            &last.sort_order.cursor(&last.id),
        ),
        "updated" => encode_catalog_cursor(
            CATALOG_PAINT_UPDATED_CURSOR_PREFIX,
            &serde_json::json!({"u": last.updated_at, "i": last.id}),
        ),
        "created" => encode_catalog_cursor(
            CATALOG_PAINT_CREATED_CURSOR_PREFIX,
            &serde_json::json!({"c": last.created_at, "i": last.id}),
        ),
        _ => return None,
    })
}

fn catalog_project_continuation_cursor(
    mode: &str,
    last: &CatalogRowMeta,
    frontier: Option<&str>,
) -> Option<String> {
    if mode == "inventory" {
        let frontier = frontier?;
        return Some(encode_catalog_cursor(
            CATALOG_INVENTORY_PROJECT_CURSOR_PREFIX,
            &serde_json::json!({"i": last.id, "f": frontier}),
        ));
    }
    Some(encode_catalog_cursor(
        CATALOG_PAINT_PROJECT_CURSOR_PREFIX,
        &last.sort_order.cursor(&last.id),
    ))
}

/// Apply the host's frozen projection after selecting the page but before
/// measuring its wire size and hashing the shell. Cursor order belongs to
/// the persisted rows, even when live activity advances updatedAt.
fn overlay_catalog_threads(threads: &mut [Value], projection: &Map<String, Value>) -> Option<()> {
    let removals = match projection.get("pendingRemovalIds") {
        None | Some(Value::Null) => std::collections::HashSet::new(),
        Some(ids) => ids
            .as_array()?
            .iter()
            .map(Value::as_str)
            .collect::<Option<std::collections::HashSet<_>>>()?,
    };
    for key in [
        "sessionConfigEntries",
        "pendingInterruptedTurns",
        "pendingThreadActivities",
    ] {
        if projection
            .get(key)
            .is_some_and(|value| !value.is_null() && !value.is_object())
        {
            return None;
        }
    }
    for thread in threads {
        let row = thread.as_object_mut()?;
        let id = row.get("id")?.as_str()?;
        let entry = |key: &str| projection.get(key).and_then(|map| map.get(id));
        let config = entry("sessionConfigEntries");
        let turn = entry("pendingInterruptedTurns");
        let activity = entry("pendingThreadActivities");
        if removals.contains(id) && row.get("archived") != Some(&Value::Bool(true)) {
            row.insert("archived".into(), Value::Bool(true));
            row.insert("archivedAt".into(), row.get("updatedAt")?.clone());
        }
        if let Some(entry) = config
            && entry.get("agentKind") == row.get("agentKind")
        {
            row.insert("sessionConfigOptions".into(), entry.get("options")?.clone());
        }
        if let Some(entry) = turn
            && entry.get("agentKind") == row.get("agentKind")
        {
            match entry.get("interruptedTurn")? {
                Value::Null => {
                    row.shift_remove("interruptedTurn");
                }
                pending => {
                    row.insert("interruptedTurn".into(), pending.clone());
                }
            }
        }
        if let Some(entry) = activity
            && (entry.get("agentKind").is_none() || entry.get("agentKind") == row.get("agentKind"))
        {
            for key in ["status", "attention"] {
                row.insert(
                    key.into(),
                    Value::String(entry.get(key)?.as_str()?.to_string()),
                );
            }
            if let Some(updated) = entry.get("updatedAt")
                && updated.as_str()? > row.get("updatedAt")?.as_str()?
            {
                row.insert("updatedAt".into(), updated.clone());
            }
        }
    }
    Some(())
}

fn catalog_thread_page(
    conn: &Connection,
    negotiation: &Map<String, Value>,
    cursor: Option<&str>,
    projection: &Map<String, Value>,
    git_for_ids: Option<CatalogGitLookup<'_>>,
) -> OpResult<Option<Value>> {
    let Some(caps) = catalog_caps(negotiation.get("caps")) else {
        return Ok(None);
    };
    let Some(mode) = negotiation.get("mode").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(order) = negotiation.get("order").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(limit) = negotiation.get("limit").and_then(Value::as_i64) else {
        return Ok(None);
    };
    let Some(summaries) = negotiation.get("summaries").and_then(Value::as_bool) else {
        return Ok(None);
    };
    let ids_only =
        mode == "inventory" && negotiation.get("inventoryIds") == Some(&Value::Bool(true));
    let Some(phase1) = catalog_thread_phase1(conn, mode, order, limit, cursor, ids_only)? else {
        return Ok(cursor.map(|_| catalog::cursor_error("thread")));
    };
    let (packed, pack_has_more) = pack_catalog_rows(&phase1.rows, limit, caps.soft_pack_wire);
    let has_more = pack_has_more || phase1.more_beyond_window;
    if let Some(error) = catalog::bound_error("thread", &packed, &caps) {
        return Ok(Some(error));
    }
    let ids: Vec<String> = packed.iter().map(|row| row.id.clone()).collect();
    let next_cursor = if has_more {
        match packed.last() {
            Some(last) => {
                let Some(cursor) = catalog_thread_continuation_cursor(
                    mode,
                    order,
                    last,
                    phase1.frontier.as_deref(),
                ) else {
                    return Ok(None);
                };
                Some(cursor)
            }
            None => None,
        }
    } else {
        None
    };
    if ids_only {
        // The parallel manual-order walk owns row contents. Keep the same
        // inventory frontier and cursor, without loading configs or Git state.
        let mut page = serde_json::json!({
            "reads": CATALOG_READS_CAPABILITY, "threads": [], "inventoryIds": ids,
            "runtimeSummariesByThread": {}, "nextCursor": next_cursor,
        });
        if cursor.is_none()
            && let Some(frontier) = phase1.frontier
        {
            page["inventoryFrontier"] = Value::String(frontier);
        }
        let raw = format!("{}\n", json_string(&page));
        return Ok(Some(if catalog_body_fits(&raw, &caps) {
            Value::String(raw)
        } else {
            refusal::exact_refusal("thread", None, &raw, &caps)
        }));
    }
    let mut threads = catalog_threads_by_ids(conn, &ids)?;
    if overlay_catalog_threads(&mut threads, projection).is_none() {
        return Ok(None);
    }
    catalog::order_rows(&mut threads, false);
    let mut page = Map::new();
    page.insert("threads".into(), Value::Array(threads.clone()));
    page.insert(
        "runtimeSummariesByThread".into(),
        if summaries {
            catalog_runtime_summaries_for(conn, &threads)?
        } else {
            Value::Object(Map::new())
        },
    );
    let git = if let Some(get) = git_for_ids {
        let ids: Vec<&str> = threads.iter().filter_map(|t| t["id"].as_str()).collect();
        get(&ids)
    } else {
        catalog_git_summaries_for(projection.get("gitSummaries"), &threads)
    };
    page.insert("gitSummariesByThread".into(), git);
    page.insert(
        "nextCursor".into(),
        next_cursor.map_or(Value::Null, Value::String),
    );
    page.insert(
        "reads".into(),
        Value::String(CATALOG_READS_CAPABILITY.into()),
    );
    let frontier = phase1.frontier.clone();
    let inventory_frontier = if mode == "inventory" && cursor.is_none() {
        phase1.frontier
    } else {
        None
    };
    if let Some(frontier) = inventory_frontier {
        page.insert("inventoryFrontier".into(), Value::String(frontier));
    }
    Ok(Some(catalog::list(page, "thread", &caps, |id| {
        let row = packed.iter().find(|row| row.id == id)?;
        catalog_thread_continuation_cursor(mode, order, row, frontier.as_deref())
    })))
}

fn catalog_project_page(
    conn: &Connection,
    negotiation: &Map<String, Value>,
    cursor: Option<&str>,
) -> OpResult<Option<Value>> {
    let Some(caps) = catalog_caps(negotiation.get("caps")) else {
        return Ok(None);
    };
    let Some(mode) = negotiation.get("mode").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(limit) = negotiation.get("projectLimit").and_then(Value::as_i64) else {
        return Ok(None);
    };
    let Some(phase1) = catalog_project_phase1(conn, mode, limit, cursor)? else {
        return Ok(cursor.map(|_| catalog::cursor_error("project")));
    };
    let (packed, pack_has_more) = pack_catalog_rows(&phase1.rows, limit, caps.soft_pack_wire);
    let has_more = pack_has_more || phase1.more_beyond_window;
    if let Some(error) = catalog::bound_error("project", &packed, &caps) {
        return Ok(Some(error));
    }
    let ids: Vec<String> = packed.iter().map(|row| row.id.clone()).collect();
    let mut projects = catalog_projects_by_ids(conn, &ids)?;
    let next_cursor = if has_more {
        match packed.last() {
            Some(last) => {
                let Some(cursor) =
                    catalog_project_continuation_cursor(mode, last, phase1.frontier.as_deref())
                else {
                    return Ok(None);
                };
                Some(cursor)
            }
            None => None,
        }
    } else {
        None
    };
    catalog::order_rows(&mut projects, true);
    let mut page = Map::new();
    page.insert("projects".into(), Value::Array(projects));
    page.insert(
        "projectsNextCursor".into(),
        next_cursor.map_or(Value::Null, Value::String),
    );
    page.insert(
        "reads".into(),
        Value::String(CATALOG_READS_CAPABILITY.into()),
    );
    let frontier = phase1.frontier.clone();
    let inventory_frontier = if mode == "inventory" && cursor.is_none() {
        phase1.frontier
    } else {
        None
    };
    if let Some(frontier) = inventory_frontier {
        page.insert("inventoryFrontier".into(), Value::String(frontier));
    }
    Ok(Some(catalog::list(page, "project", &caps, |id| {
        let row = packed.iter().find(|row| row.id == id)?;
        catalog_project_continuation_cursor(mode, row, frontier.as_deref())
    })))
}

/// `createCatalogShellPageBody` + the exact-cap measurement of
/// `serializeCatalogShellPageBody` with the timestamp placeholder.
fn catalog_shell_page_body(
    conn: &Connection,
    projection: &Value,
    negotiation: &Value,
    git_for_ids: Option<CatalogGitLookup<'_>>,
) -> OpResult<Option<Value>> {
    let Some(projection) = projection.as_object() else {
        return Ok(None);
    };
    let Some(negotiation) = negotiation.as_object() else {
        return Ok(None);
    };
    let Some(caps) = catalog_caps(negotiation.get("caps")) else {
        return Ok(None);
    };
    let Some(order) = negotiation.get("order").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(limit) = negotiation.get("limit").and_then(Value::as_i64) else {
        return Ok(None);
    };
    let Some(project_limit) = negotiation.get("projectLimit").and_then(Value::as_i64) else {
        return Ok(None);
    };
    let Some(summaries) = negotiation.get("summaries").and_then(Value::as_bool) else {
        return Ok(None);
    };
    let Some(seq) = projection.get("seq").and_then(Value::as_i64) else {
        return Ok(None);
    };
    let git_summaries = projection.get("gitSummaries");
    if git_summaries.is_none() && git_for_ids.is_none() {
        return Ok(None);
    }
    let Some(thread_phase1) = catalog_thread_phase1(conn, "page", order, limit, None, false)?
    else {
        return Ok(None);
    };
    let (thread_pack, thread_pack_more) =
        pack_catalog_rows(&thread_phase1.rows, limit, caps.soft_pack_wire);
    if let Some(error) = catalog::bound_error("thread", &thread_pack, &caps) {
        return Ok(Some(error));
    }
    let Some(project_phase1) = catalog_project_phase1(conn, "page", project_limit, None)? else {
        return Ok(None);
    };
    let (project_pack, project_pack_more) =
        pack_catalog_rows(&project_phase1.rows, project_limit, caps.soft_pack_wire);
    if let Some(error) = catalog::bound_error("project", &project_pack, &caps) {
        return Ok(Some(error));
    }
    let thread_ids: Vec<String> = thread_pack.iter().map(|row| row.id.clone()).collect();
    let project_ids: Vec<String> = project_pack.iter().map(|row| row.id.clone()).collect();
    let mut threads = catalog_threads_by_ids(conn, &thread_ids)?;
    if overlay_catalog_threads(&mut threads, projection).is_none() {
        return Ok(None);
    }
    let mut projects = catalog_projects_by_ids(conn, &project_ids)?;
    catalog::order_rows(&mut threads, false);
    catalog::order_rows(&mut projects, true);
    let threads_more = thread_pack_more || thread_phase1.more_beyond_window;
    let projects_more = project_pack_more || project_phase1.more_beyond_window;
    let threads_next_cursor = if !threads.is_empty() && threads_more {
        let Some(last) = thread_pack.get(threads.len() - 1) else {
            return Ok(None);
        };
        let Some(cursor) = catalog_thread_continuation_cursor(
            "page",
            order,
            last,
            thread_phase1.frontier.as_deref(),
        ) else {
            return Ok(None);
        };
        Some(cursor)
    } else {
        None
    };
    let projects_next_cursor = if !projects.is_empty() && projects_more {
        let Some(last) = project_pack.get(projects.len() - 1) else {
            return Ok(None);
        };
        let Some(cursor) =
            catalog_project_continuation_cursor("page", last, project_phase1.frontier.as_deref())
        else {
            return Ok(None);
        };
        Some(cursor)
    } else {
        None
    };
    let runtime_summaries = if summaries {
        catalog_runtime_summaries_for(conn, &threads)?
    } else {
        Value::Object(Map::new())
    };
    let git_summaries = if let Some(get) = git_for_ids {
        let ids: Vec<&str> = threads.iter().filter_map(|t| t["id"].as_str()).collect();
        get(&ids)
    } else {
        catalog_git_summaries_for(git_summaries, &threads)
    };
    let mut content = Map::new();
    content.insert("snapshotSeq".into(), Value::from(seq));
    if let Some(epoch) = projection.get("snapshotEpoch").and_then(Value::as_str) {
        content.insert("snapshotEpoch".into(), Value::String(epoch.to_string()));
    }
    content.insert("projects".into(), Value::Array(projects));
    content.insert("threads".into(), Value::Array(threads));
    content.insert(
        "threadsNextCursor".into(),
        threads_next_cursor.map_or(Value::Null, Value::String),
    );
    content.insert(
        "reads".into(),
        Value::String(CATALOG_READS_CAPABILITY.into()),
    );
    content.insert(
        "projectsNextCursor".into(),
        projects_next_cursor.map_or(Value::Null, Value::String),
    );
    content.insert("runtimeSummariesByThread".into(), runtime_summaries);
    content.insert("gitSummariesByThread".into(), git_summaries);
    if let Some(git_state) = projection.get("gitState") {
        content.insert("gitState".into(), git_state.clone());
    }
    if let Some(workspaces) = projection.get("workspaces") {
        content.insert("workspaces".into(), workspaces.clone());
    }
    Ok(Some(
        catalog::Shell {
            content,
            threads: &thread_pack,
            projects: &project_pack,
            order,
            caps: &caps,
        }
        .build(),
    ))
}

fn catalog_snapshot(
    conn: &Connection,
    read: impl FnOnce(&Connection) -> OpResult<Option<Value>>,
) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let body = read(&tx)?.ok_or_else(|| failed("Invalid catalog negotiation or projection."))?;
    tx.commit().map_err(sql_failed)?;
    Ok(body)
}

pub fn op_read_catalog_thread_page(conn: &Connection, params: &Value) -> OpResult<Value> {
    read_catalog_thread_page_with_git(conn, params, None)
}

pub type CatalogGitLookup<'a> = &'a dyn Fn(&[&str]) -> Value;

pub fn read_catalog_thread_page_with_git(
    conn: &Connection,
    params: &Value,
    git_for_ids: Option<CatalogGitLookup<'_>>,
) -> OpResult<Value> {
    let negotiation = params["negotiation"]
        .as_object()
        .ok_or_else(|| failed("params.negotiation must be an object"))?;
    let projection = params["projection"]
        .as_object()
        .ok_or_else(|| failed("params.projection must be an object"))?;
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(cursor)) => Some(cursor.as_str()),
        _ => return Ok(catalog::cursor_error("thread")),
    };
    catalog_snapshot(conn, |tx| {
        catalog_thread_page(tx, negotiation, cursor, projection, git_for_ids)
    })
}

pub fn op_read_catalog_project_phase1(conn: &Connection, params: &Value) -> OpResult<Value> {
    let query = params
        .get("query")
        .and_then(Value::as_object)
        .ok_or_else(|| failed("params.query must be an object"))?;
    let mode = query
        .get("mode")
        .and_then(Value::as_str)
        .filter(|m| *m == "inventory" || *m == "page")
        .ok_or_else(|| failed("params.query.mode must be 'inventory' or 'page'"))?;
    let limit = query
        .get("limit")
        .and_then(Value::as_i64)
        .filter(|l| (1..=CATALOG_PAGE_MAX_LIMIT).contains(l))
        .ok_or_else(|| {
            failed(format!(
                "Catalog page limit must be an integer between 1 and {CATALOG_PAGE_MAX_LIMIT}."
            ))
        })?;
    let cursor = match query.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(cursor)) => Some(cursor.as_str()),
        _ => return Ok(catalog::cursor_error("project")),
    };
    let Some(phase1) = catalog_project_phase1(conn, mode, limit, cursor)? else {
        return Ok(catalog::cursor_error("project"));
    };
    let rows: Vec<Value> = phase1
        .rows
        .into_iter()
        .map(|row| {
            serde_json::json!({
                "id": row.id,
                "sortOrder": row.sort_order.to_json(),
                "updatedAt": row.updated_at,
                "createdAt": row.created_at,
                "boundWireBytes": row.bound_wire_bytes,
                "lowerBoundWireBytes": row.lower_bound_wire_bytes,
                "lowerBoundDecodeBytes": row.lower_bound_decode_bytes,
            })
        })
        .collect();
    let mut page = Map::new();
    page.insert("rows".into(), Value::Array(rows));
    page.insert(
        "moreBeyondWindow".into(),
        Value::Bool(phase1.more_beyond_window),
    );
    if let Some(frontier) = phase1.frontier {
        page.insert("frontier".into(), Value::String(frontier));
    }
    Ok(Value::Object(page))
}

pub fn op_read_catalog_project_summaries(conn: &Connection, params: &Value) -> OpResult<Value> {
    let raw_ids = params
        .get("ids")
        .and_then(Value::as_array)
        .ok_or_else(|| failed("params.ids must be an array"))?;
    let mut ids = Vec::with_capacity(raw_ids.len());
    for entry in raw_ids {
        let Some(id) = entry.as_str() else {
            return Err(failed("params.ids entries must be strings"));
        };
        ids.push(id.to_owned());
    }
    if ids.is_empty() {
        return Ok(Value::Array(Vec::new()));
    }
    let mut unique_ids = Vec::with_capacity(ids.len());
    let mut seen = std::collections::HashSet::with_capacity(ids.len());
    for id in &ids {
        if seen.insert(id.as_str()) {
            unique_ids.push(id.as_str());
        }
    }
    let mut by_id: HashMap<String, Value> = HashMap::with_capacity(unique_ids.len());
    for chunk in unique_ids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT id, name, location_kind, location_path, \
             location_distro, location_linux_path, location_unc_path, disabled, created_at \
             FROM projects WHERE id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
        let mapped = stmt
            .query_map(params_from_iter(chunk.iter()), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, String>(8)?,
                ))
            })
            .map_err(sql_failed)?;
        for row in mapped {
            let (
                id,
                name,
                location_kind,
                location_path,
                location_distro,
                location_linux_path,
                location_unc_path,
                disabled,
                created_at,
            ) = row.map_err(sql_failed)?;
            let summary = serde_json::json!({
                "id": id.clone(),
                "name": name,
                "location": project_location(
                    &location_kind,
                    location_path,
                    location_distro,
                    location_linux_path,
                    location_unc_path,
                ),
                "disabled": disabled != 0,
                "createdAt": created_at,
            });
            by_id.insert(id, summary);
        }
    }
    let mut out = Vec::with_capacity(ids.len());
    for id in &ids {
        if let Some(summary) = by_id.get(id.as_str()) {
            out.push(summary.clone());
        }
    }
    Ok(Value::Array(out))
}

pub fn op_read_catalog_project_page(conn: &Connection, params: &Value) -> OpResult<Value> {
    let negotiation = params["negotiation"]
        .as_object()
        .ok_or_else(|| failed("params.negotiation must be an object"))?;
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(cursor)) => Some(cursor.as_str()),
        _ => return Ok(catalog::cursor_error("project")),
    };
    catalog_snapshot(conn, |tx| catalog_project_page(tx, negotiation, cursor))
}

pub fn op_read_catalog_shell(conn: &Connection, params: &Value) -> OpResult<Value> {
    read_catalog_shell_with_git(conn, params, None)
}

pub fn read_catalog_shell_with_git(
    conn: &Connection,
    params: &Value,
    git_for_ids: Option<CatalogGitLookup<'_>>,
) -> OpResult<Value> {
    catalog_snapshot(conn, |tx| {
        catalog_shell_page_body(
            tx,
            &params["projection"],
            &params["negotiation"],
            git_for_ids,
        )
    })
}

fn legacy_snapshot_reservation(conn: &Connection, thread_list_limit: Option<i64>) -> OpResult<i64> {
    let thread_columns = table_columns(conn, "threads")?;
    let project_columns = table_columns(conn, "projects")?;
    let thread_bytes = sum_expressions(
        &thread_columns
            .iter()
            .map(|column| stored_byte_term(&quoted_identifier(column)))
            .collect::<Vec<_>>(),
    );
    let project_bytes = sum_expressions(
        &project_columns
            .iter()
            .map(|column| stored_byte_term(&quoted_identifier(column)))
            .collect::<Vec<_>>(),
    );
    let threads: i64;
    if let Some(limit) = thread_list_limit {
        let sql = format!(
            "SELECT COALESCE(SUM({thread_bytes}), 0) FROM \
             (SELECT * FROM threads ORDER BY sort_order ASC, id ASC LIMIT ?)"
        );
        threads = conn
            .query_row(&sql, params![limit + 1], |row| row.get(0))
            .map_err(sql_failed)?;
    } else {
        let sql = format!("SELECT COALESCE(SUM({thread_bytes}), 0) FROM threads");
        threads = conn
            .query_row(&sql, [], |row| row.get(0))
            .map_err(sql_failed)?;
    }
    let projects: i64 = conn
        .query_row(
            &format!("SELECT COALESCE(SUM({project_bytes}), 0) FROM projects"),
            [],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    Ok(threads.saturating_add(projects))
}

fn table_columns(conn: &Connection, table: &str) -> OpResult<Vec<String>> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(sql_failed)?;
    let mapped = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(sql_failed)?;
    let mut columns = Vec::new();
    for row in mapped {
        columns.push(row.map_err(sql_failed)?);
    }
    Ok(columns)
}

fn quoted_identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn stored_byte_term(column: &str) -> String {
    format!(
        "CASE WHEN typeof({column}) IN ('integer', 'real') THEN 0 \
         ELSE length(CAST(COALESCE({column}, '') AS BLOB)) END"
    )
}

/// `readLegacyShellCatalog`: projects + one thread page (or all threads) plus
/// the committed runtime summaries for its non-archived rows.
pub fn op_read_legacy_shell_catalog(conn: &Connection, params: &Value) -> OpResult<Value> {
    let query = params.get("query").and_then(Value::as_object);
    let thread_list_limit = match query.and_then(|query| query.get("threadListLimit")) {
        None | Some(Value::Null) => None,
        Some(number) => Some(
            number
                .as_i64()
                .filter(|limit| (1..=200).contains(limit))
                .ok_or_else(|| failed("Thread page limit must be an integer between 1 and 200."))?,
        ),
    };
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let reservation = legacy_snapshot_reservation(&tx, thread_list_limit)?;
    if reservation > LEGACY_READ_RESERVATION_MAX_BYTES {
        return Ok(refusal::legacy("catalog", reservation));
    }
    let (project_rows, (threads, next_cursor)) = if let Some(limit) = thread_list_limit {
        let page_query = ThreadPageQuery {
            limit,
            cursor: None,
            project_id: None,
        };
        let (rows, next_cursor) = read_thread_page_rows(&tx, &page_query)?;
        let mut threads = Vec::with_capacity(rows.len());
        for row in rows {
            threads.push(thread_value(row.thread)?);
        }
        (read_all_projects(&tx)?, (threads, next_cursor))
    } else {
        let mut stmt = tx
            .prepare(&format!(
                "SELECT {THREAD_COLUMNS} FROM threads ORDER BY sort_order ASC, rowid ASC"
            ))
            .map_err(sql_failed)?;
        let mapped = stmt.query_map([], read_thread_row).map_err(sql_failed)?;
        let mut threads = Vec::new();
        for row in mapped {
            threads.push(thread_value(row.map_err(sql_failed)?)?);
        }
        (read_all_projects(&tx)?, (threads, None))
    };
    let mut threads = threads;
    crate::writer::thread_pull_requests::attach_for_threads(&tx, &mut threads)?;
    let summary_ids: Vec<String> = threads
        .iter()
        .filter(|thread| thread.get("archived").and_then(Value::as_bool) != Some(true))
        .filter_map(|thread| thread.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    let summaries = runtime_summaries(&tx, &summary_ids)?;
    tx.commit().map_err(sql_failed)?;
    Ok(serde_json::json!({
        "projects": project_rows,
        "threads": threads,
        "summaries": summaries,
        "nextCursor": next_cursor.map_or(Value::Null, Value::String),
    }))
}

fn read_all_projects(conn: &Connection) -> OpResult<Vec<Value>> {
    let icon_cache = read_project_icon_cache_entries(conn);
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {PROJECT_COLUMNS} FROM projects ORDER BY sort_order ASC, rowid ASC"
        ))
        .map_err(sql_failed)?;
    let mapped = stmt.query_map([], read_project_row).map_err(sql_failed)?;
    let mut projects = Vec::new();
    for row in mapped {
        projects.push(project_value_with_icon_cache(
            row.map_err(sql_failed)?,
            Some(&icon_cache),
        )?);
    }
    Ok(projects)
}

// ── Bounded history reads ────────────────────────────────────────────

#[derive(Clone)]
struct CompletedTurn {
    idx: i64,
    started_at: String,
    ended_at: String,
    anchor_item_id: Option<String>,
}

#[derive(Clone)]
struct CompletedTurnMeta {
    idx: i64,
    bound_wire_bytes: i64,
    lower_bound_wire_bytes: i64,
    lower_bound_decode_bytes: i64,
}

fn completed_turn_lower_wire_expression() -> String {
    sum_expressions(&[
        guarded_escaped_bytes("started_at"),
        guarded_escaped_bytes("ended_at"),
        guarded_escaped_bytes("anchor_item_id"),
    ])
}

fn completed_turn_lower_cps_expression() -> String {
    sum_expressions(&[
        guarded_escaped_code_points("started_at"),
        guarded_escaped_code_points("ended_at"),
        guarded_escaped_code_points("anchor_item_id"),
    ])
}

fn read_completed_turn_phase1(
    conn: &Connection,
    thread_id: &str,
    limit: i64,
    before_idx: Option<i64>,
) -> OpResult<Option<(Vec<CompletedTurnMeta>, bool)>> {
    if !(1..=HISTORY_COMPLETED_TURNS_MAX_LIMIT).contains(&limit) {
        return Ok(None);
    }
    if before_idx.is_some_and(|value| value < 0) {
        return Ok(None);
    }
    let text_byte_sum = "length(CAST(COALESCE(started_at, '') AS BLOB)) + \
         length(CAST(COALESCE(ended_at, '') AS BLOB)) + \
         length(CAST(COALESCE(anchor_item_id, '') AS BLOB))";
    let sql = format!(
        "SELECT idx, {text_byte_sum} AS text_bytes, \
         {} AS lower_wire, {} AS lower_cps \
         FROM thread_completed_turns WHERE thread_id = ?{} \
         ORDER BY idx DESC LIMIT ?",
        completed_turn_lower_wire_expression(),
        completed_turn_lower_cps_expression(),
        if before_idx.is_some() {
            " AND idx < ?"
        } else {
            ""
        },
    );
    let mut bind: Vec<rusqlite::types::Value> = vec![bind_text(thread_id)];
    if let Some(before_idx) = before_idx {
        bind.push(bind_int(before_idx));
    }
    bind.push(bind_int(limit + 1));
    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let mapped = stmt
        .query_map(params_from_iter(bind.iter()), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<i64>>(3)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut window = Vec::new();
    for row in mapped {
        let (idx, text_bytes, lower_wire, lower_cps) = row.map_err(sql_failed)?;
        let lower_bound_wire_bytes = lower_wire.unwrap_or(0).max(0);
        let lower_units = lower_cps
            .unwrap_or(0)
            .max(0)
            .max((lower_bound_wire_bytes + 2) / 3);
        window.push(CompletedTurnMeta {
            idx,
            bound_wire_bytes: HISTORY_TURN_ROW_ENVELOPE_BYTES
                + CATALOG_JSON_BOUND_FACTOR * text_bytes.max(0),
            lower_bound_wire_bytes,
            lower_bound_decode_bytes: lower_units.saturating_mul(2),
        });
    }
    let more = i64::try_from(window.len()).unwrap_or(i64::MAX) > limit;
    window.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    Ok(Some((window, more)))
}

fn pack_completed_turns(
    rows: &[CompletedTurnMeta],
    soft_pack_wire_bytes: i64,
) -> (Vec<CompletedTurnMeta>, bool) {
    let mut packed = Vec::new();
    let mut accumulated = 0i64;
    for row in rows {
        if !packed.is_empty() && accumulated + row.bound_wire_bytes > soft_pack_wire_bytes {
            break;
        }
        packed.push(row.clone());
        accumulated += row.bound_wire_bytes;
    }
    let has_more = rows.len() > packed.len();
    (packed, has_more)
}

fn completed_turn_bound_refused(row: &CompletedTurnMeta) -> bool {
    let upper = row.bound_wire_bytes;
    if upper <= CATALOG_HOST_WIRE_MAX_BYTES
        && upper.saturating_mul(2) <= CATALOG_HOST_DECODE_MAX_BYTES
    {
        return false;
    }
    row.lower_bound_wire_bytes > CATALOG_HOST_WIRE_MAX_BYTES
        || row.lower_bound_decode_bytes > CATALOG_HOST_DECODE_MAX_BYTES
}

/// `dbReadCompletedTurnPhase2`: exact indices in the requested order.
fn completed_turns_by_indices(
    conn: &Connection,
    thread_id: &str,
    indices: &[i64],
) -> OpResult<Vec<CompletedTurn>> {
    if indices.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; indices.len()].join(", ");
    let sql = format!(
        "SELECT idx, started_at, ended_at, anchor_item_id FROM thread_completed_turns \
         WHERE thread_id = ? AND idx IN ({placeholders})"
    );
    let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
    let mut bind: Vec<rusqlite::types::Value> = vec![bind_text(thread_id)];
    bind.extend(indices.iter().map(|idx| bind_int(*idx)));
    let mapped = stmt
        .query_map(params_from_iter(bind.iter()), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(sql_failed)?;
    let mut by_idx: HashMap<i64, (String, String, Option<String>)> = HashMap::new();
    for row in mapped {
        let (idx, started_at, ended_at, anchor_item_id) = row.map_err(sql_failed)?;
        by_idx.insert(
            idx,
            (
                started_at.unwrap_or_default(),
                ended_at.unwrap_or_default(),
                anchor_item_id,
            ),
        );
    }
    let mut turns = Vec::new();
    for idx in indices {
        if let Some((started_at, ended_at, anchor_item_id)) = by_idx.remove(idx) {
            turns.push(CompletedTurn {
                idx: *idx,
                started_at,
                ended_at,
                anchor_item_id,
            });
        }
    }
    Ok(turns)
}

fn encode_completed_turn_cursor(idx: i64) -> String {
    let json = json_string(&serde_json::json!({"i": idx}));
    format!(
        "{HISTORY_TURNS_CURSOR_PREFIX}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json.as_bytes())
    )
}

fn completed_turn_value(turn: &CompletedTurn) -> Value {
    serde_json::json!({
        "idx": turn.idx,
        "startedAt": turn.started_at,
        "endedAt": turn.ended_at,
        "anchorItemId": turn.anchor_item_id,
    })
}

/// Read and budget the whole turn page in the original committed snapshot.
fn bounded_completed_turn_body(conn: &Connection, input: &Map<String, Value>) -> OpResult<Value> {
    let caps = catalog_caps(input.get("caps")).ok_or_else(|| failed("Invalid history caps."))?;
    let thread_id = input
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Missing thread id."))?;
    if !thread_exists(conn, thread_id)? {
        return Ok(history::missing_thread());
    }
    let limit = input.get("limit").and_then(Value::as_i64).unwrap_or(0);
    let cursor_idx = match input.get("cursorIdx") {
        None => None,
        Some(number) => Some(
            number
                .as_i64()
                .filter(|n| (0..=9_007_199_254_740_991).contains(n))
                .ok_or_else(|| {
                    failed("Completed-turn cursor index must be a nonnegative integer.")
                })?,
        ),
    };
    let (phase1_rows, more_beyond_window) =
        read_completed_turn_phase1(conn, thread_id, limit, cursor_idx)?.ok_or_else(|| {
            failed(format!(
                "Completed-turn page limit must be an integer between 1 and {HISTORY_COMPLETED_TURNS_MAX_LIMIT}."
            ))
        })?;
    let soft = HISTORY_TURNS_SOFT_PACK_WIRE_BYTES.min(caps.max_wire);
    let (packed, _pack_has_more) = pack_completed_turns(&phase1_rows, soft);
    if let Some(first) = packed.first().filter(|t| completed_turn_bound_refused(t)) {
        return Ok(history::turn_bound(first, &caps));
    }
    let packed_indices: Vec<i64> = packed.iter().map(|turn| turn.idx).collect();
    let materialized = completed_turns_by_indices(conn, thread_id, &packed_indices)?;
    let kept = materialized;
    let omitted = kept.len() < phase1_rows.len() || more_beyond_window;
    let newest_idx = phase1_rows.first().map(|turn| turn.idx);
    let next_cursor = |count: usize| -> Value {
        if !omitted && count >= kept.len() {
            return Value::Null;
        }
        if count > 0 {
            return kept
                .get(count - 1)
                .map(|turn| Value::String(encode_completed_turn_cursor(turn.idx)))
                .unwrap_or(Value::Null);
        }
        newest_idx.map_or(Value::Null, |idx| {
            Value::String(encode_completed_turn_cursor(idx + 1))
        })
    };
    let serialize = |count: usize| -> String {
        let turns: Vec<Value> = kept
            .iter()
            .take(count)
            .rev()
            .map(|turn| {
                serde_json::json!({
                    "startedAt": turn.started_at,
                    "endedAt": turn.ended_at,
                    "anchorItemId": turn.anchor_item_id,
                })
            })
            .collect();
        format!(
            "{}\n",
            json_string(&serde_json::json!({
                "turns": turns,
                "completedTurnsNextCursor": next_cursor(count),
                "reads": CATALOG_READS_CAPABILITY,
            }))
        )
    };
    if let Some(body) = trim_history_page(kept.len(), serialize, &caps) {
        return Ok(Value::String(body));
    }
    let id = kept.first().map(|t| t.idx.to_string());
    Ok(refusal::exact_refusal(
        "turn",
        id.as_deref(),
        &serialize(kept.len().min(1)),
        &caps,
    ))
}

/// `trimHistoryPrefixToCaps` without timeline groups: binary-search the newest
/// prefix that fits, then extend while the next row still fits. `None` is the
/// typed-refusal path measured against the smallest page.
fn trim_history_page<F>(n: usize, serialize: F, caps: &CatalogCaps) -> Option<String>
where
    F: Fn(usize) -> String,
{
    if n == 0 {
        let body = serialize(0);
        return catalog_body_fits(&body, caps).then_some(body);
    }
    let full = serialize(n);
    if catalog_body_fits(&full, caps) {
        return Some(full);
    }
    let mut best = 0usize;
    let mut best_body = String::new();
    let mut low = 1usize;
    let mut high = n.saturating_sub(1);
    while low <= high {
        let mid = (low + high) / 2;
        let body = serialize(mid);
        if catalog_body_fits(&body, caps) {
            best = mid;
            best_body = body;
            low = mid + 1;
        } else {
            high = mid.saturating_sub(1);
        }
        if mid == 0 {
            break;
        }
    }
    while best > 0 && best < n.saturating_sub(1) {
        let body = serialize(best + 1);
        if !catalog_body_fits(&body, caps) {
            break;
        }
        best += 1;
        best_body = body;
    }
    if best == 0 { None } else { Some(best_body) }
}

fn thread_exists(conn: &Connection, thread_id: &str) -> OpResult<bool> {
    Ok(conn
        .query_row("SELECT 1 FROM threads WHERE id = ?", [thread_id], |row| {
            row.get::<_, i64>(0)
        })
        .optional()
        .map_err(sql_failed)?
        .is_some())
}

pub fn op_read_completed_turn_page(conn: &Connection, params: &Value) -> OpResult<Value> {
    let Some(input) = params.get("input").and_then(Value::as_object) else {
        return Err(failed("params.input must be an object"));
    };
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let result = bounded_completed_turn_body(&tx, input)?;
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

#[path = "reader/history.rs"]
pub(crate) mod history;

fn history_turns(
    conn: &Connection,
    thread_id: &str,
    completed_turns_limit: i64,
    caps: &CatalogCaps,
    soft_limit: i64,
) -> OpResult<Result<(Vec<CompletedTurn>, bool), Value>> {
    let Some((turn_rows, turns_more)) =
        read_completed_turn_phase1(conn, thread_id, completed_turns_limit, None)?
    else {
        return Err(failed("Invalid history page limit or cursor."));
    };
    let turns_soft = soft_limit;
    let (packed_turns, packed_more) = pack_completed_turns(&turn_rows, turns_soft);
    if let Some(first) = packed_turns
        .first()
        .filter(|t| completed_turn_bound_refused(t))
    {
        return Ok(Err(history::turn_bound(first, caps)));
    }
    let packed_indices: Vec<i64> = packed_turns.iter().map(|turn| turn.idx).collect();
    let turns_meta = completed_turns_by_indices(conn, thread_id, &packed_indices)?;
    let turns_omitted = turns_meta.len() < turn_rows.len() || packed_more || turns_more;
    Ok(Ok((turns_meta, turns_omitted)))
}

pub(crate) fn op_read_history_resume(conn: &Connection, params: &Value) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let caps = catalog_caps(params.get("caps")).ok_or_else(|| failed("Invalid history caps."))?;
    let limit = params["limit"]
        .as_i64()
        .ok_or_else(|| failed("Invalid history limit."))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let thread = lookup::thread(&tx, &serde_json::json!({"id":thread_id}))?;
    if thread.is_null() {
        return Ok(history::missing_thread());
    }
    let (turns, more) = match history_turns(
        &tx,
        &thread_id,
        limit,
        &caps,
        HISTORY_TURNS_SOFT_PACK_WIRE_BYTES,
    )? {
        Ok(turns) => turns,
        Err(refusal) => return Ok(refusal),
    };
    let usage = op_read_context_usage(&tx, params)?;
    tx.commit().map_err(sql_failed)?;
    Ok(
        serde_json::json!({"thread":thread,"turns":turns.iter().map(completed_turn_value).collect::<Vec<_>>(),"more":more,"contextUsage":usage}),
    )
}

pub(crate) fn op_read_image_reference(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let result = inline_images::resolve_reference(&tx, params)?;
    tx.commit().map_err(sql_failed)?;
    Ok(result)
}

/// Decode either representation returned by a full image reference read.
pub fn decode_image_reference(reference: &Value) -> Option<(String, Vec<u8>)> {
    use crate::migrations::transforms::{ImageKind, classify_inline_image};
    use base64::engine::general_purpose::STANDARD;

    match reference["kind"].as_str()? {
        "blob" => Some((
            reference["mime"].as_str()?.to_owned(),
            STANDARD.decode(reference["data"].as_str()?).ok()?,
        )),
        "inline" => {
            let value = reference["value"].as_str()?;
            let image = classify_inline_image(value)?;
            let data = match image.kind {
                ImageKind::RawSvg => return Some((image.mime, value.as_bytes().to_vec())),
                ImageKind::Base64 => value,
                ImageKind::DataUrl => {
                    let (header, data) = value.split_once(',')?;
                    if !header.to_ascii_lowercase().ends_with(";base64") {
                        return None;
                    }
                    data
                }
            };
            let bytes = if data.contains(char::is_whitespace) {
                STANDARD.decode(data.replace(char::is_whitespace, ""))
            } else {
                STANDARD.decode(data)
            };
            Some((image.mime, bytes.ok()?))
        }
        _ => None,
    }
}

pub fn op_read_bounded_snapshot(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let mut previews = inline_images::Previews::new(params);
    let result = bounded_snapshot(&tx, params, &mut previews)?;
    tx.commit().map_err(sql_failed)?;
    Ok(previews.finish(result))
}

fn bounded_snapshot(
    conn: &Connection,
    params: &Value,
    previews: &mut inline_images::Previews,
) -> OpResult<Value> {
    let thread_id = req_str(params, "threadId")?;
    let Some(input) = params.get("input").and_then(Value::as_object) else {
        return Err(failed("params.input must be an object"));
    };
    let Some(caps) = catalog_caps(input.get("caps")) else {
        return Err(failed("Invalid history caps."));
    };
    let flag = |name: &str| input.get(name).and_then(Value::as_bool) == Some(true);
    let window = match (history::Request {
        thread_id: &thread_id,
        before: None,
        limit: RUNTIME_PAGE_BOUNDARY_SCAN_SIZE,
        target: history::target(input)?,
        conversation: false,
        compact: flag("compactDetails"),
        defer_files: flag("deferFileChangeBodies"),
        defer_unsettled: flag("deferUnsettledFileChanges"),
        caps: &caps,
    })
    .read(conn, previews)?
    {
        Ok(window) => window,
        Err(refusal) => return Ok(refusal),
    };
    let Some(completed_turns_limit) = input.get("completedTurnsLimit").and_then(Value::as_i64)
    else {
        return Err(failed("Invalid history page limit or cursor."));
    };
    let (turns_meta, turns_omitted) = match history_turns(
        conn,
        &thread_id,
        completed_turns_limit,
        &caps,
        HISTORY_TURNS_SOFT_PACK_WIRE_BYTES.min(caps.max_wire),
    )? {
        Ok(turns) => turns,
        Err(refusal) => return Ok(refusal),
    };
    let goal = read_goal_in_snapshot(conn, &thread_id)?;
    let context_usage = op_read_context_usage(conn, &serde_json::json!({"threadId": thread_id}))?;
    let terminal_scrollback = if input
        .get("includeTerminalScrollback")
        .and_then(Value::as_bool)
        == Some(true)
    {
        thread_terminal_scrollback(conn, &thread_id)?
    } else {
        String::new()
    };
    let newest_position = window.meta.first().map(|first| first["position"].clone());
    let mut result = Map::from_iter([
        ("keptMeta".to_owned(), Value::Array(window.meta)),
        ("projectedDesc".to_owned(), Value::Array(window.items)),
        ("itemsOmitted".to_owned(), Value::Bool(window.omitted)),
        (
            "turnsMeta".to_owned(),
            Value::Array(turns_meta.iter().map(completed_turn_value).collect()),
        ),
        ("turnsOmitted".to_owned(), Value::Bool(turns_omitted)),
        ("goal".to_owned(), goal),
        ("contextUsage".to_owned(), context_usage),
        (
            "terminalScrollback".to_owned(),
            Value::String(terminal_scrollback),
        ),
    ]);
    if let Some(position) = newest_position {
        result.insert("newestCandidatePosition".to_owned(), position);
    }
    Ok(Value::Object(result))
}

pub fn op_read_bounded_history_items(conn: &Connection, params: &Value) -> OpResult<Value> {
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let mut previews = inline_images::Previews::new(params);
    let result = bounded_items(&tx, params, &mut previews)?;
    tx.commit().map_err(sql_failed)?;
    Ok(previews.finish(result))
}

fn bounded_items(
    conn: &Connection,
    params: &Value,
    previews: &mut inline_images::Previews,
) -> OpResult<Value> {
    let Some(input) = params.get("input").and_then(Value::as_object) else {
        return Err(failed("params.input must be an object"));
    };
    let Some(caps) = catalog_caps(params.get("caps")) else {
        return Err(failed("Invalid history caps."));
    };
    let Some(thread_id) = input.get("threadId").and_then(Value::as_str) else {
        return Err(failed("Invalid history input."));
    };
    let Some(limit) = input.get("limit").and_then(Value::as_i64) else {
        return Err(failed("Invalid history page limit or cursor."));
    };
    if !(1..=HISTORY_ITEMS_MAX_LIMIT).contains(&limit) {
        return Err(failed("Invalid history page limit or cursor."));
    }
    let before_position = match input.get("beforePosition") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => match number.as_i64() {
            Some(value) if value >= 0 => Some(value),
            _ => return Err(failed("Invalid history page limit or cursor.")),
        },
        Some(_) => return Err(failed("Invalid history page limit or cursor.")),
    };
    let conversation_only = input
        .get("conversationOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !thread_exists(conn, thread_id)? {
        return Ok(history::missing_thread());
    }
    let flag = |name: &str| params.get(name).and_then(Value::as_bool) == Some(true);
    let compact = flag("compactDetails");
    let defer_files = flag("deferFileChangeBodies");
    let defer_unsettled = if compact && defer_files {
        let active=match params.get("threadTurnActive").and_then(Value::as_bool) {
            Some(active)=>active,
            None=>conn.query_row("SELECT status IN ('launching','working','needs_approval','needs_reply') FROM threads WHERE id=?",[thread_id],|r|r.get::<_,bool>(0)).map_err(sql_failed)?,
        };
        !active || match before_position{
            Some(before)=>conn.query_row("SELECT EXISTS(SELECT 1 FROM thread_runtime_items WHERE thread_id=? AND type='user_message' AND parent_item_id IS NULL AND position>=?)",params![thread_id,before],|r|r.get::<_,bool>(0)).map_err(sql_failed)?,
            None=>false
        }
    } else {
        false
    };
    let window = match (history::Request {
        thread_id,
        before: before_position,
        limit,
        target: history::target(input)?,
        conversation: conversation_only,
        compact,
        defer_files,
        defer_unsettled,
        caps: &caps,
    })
    .read(conn, previews)?
    {
        Ok(window) => window,
        Err(refusal) => return Ok(refusal),
    };
    let notice = params.get("runtimeNotice");
    if let Some(body) = window.page(compact, notice, &caps) {
        return Ok(Value::String(body));
    }
    let id = window.meta.first().and_then(|row| row["itemId"].as_str());
    let smallest = window.body(window.items.len().min(1), compact, notice);
    Ok(refusal::exact_refusal("runtime_item", id, &smallest, &caps))
}

// ── SHA-1 for the catalog shell content hash ─────────────────────────

fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut state: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let mut message = data.to_vec();
    let bit_length = (data.len() as u64).saturating_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_length.to_be_bytes());
    for chunk in message.chunks(64) {
        let mut words = [0u32; 80];
        for (index, word) in words.iter_mut().take(16).enumerate() {
            *word = u32::from_be_bytes([
                chunk[index * 4],
                chunk[index * 4 + 1],
                chunk[index * 4 + 2],
                chunk[index * 4 + 3],
            ]);
        }
        for index in 16..80 {
            words[index] =
                (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16])
                    .rotate_left(1);
        }
        let mut a = state[0];
        let mut b = state[1];
        let mut c = state[2];
        let mut d = state[3];
        let mut e = state[4];
        for (index, word) in words.iter().enumerate() {
            let (f, k) = match index {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
    }
    let mut digest = [0u8; 20];
    for (index, value) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&value.to_be_bytes());
    }
    digest
}

fn sha1_base64url(data: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha1_digest(data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_database_migrations;
    use serde_json::json;

    #[test]
    fn cache_write_hour_cost_uses_token_count() {
        for (one_hour, expected) in [(None, 200.0), (Some(25), 250.0), (Some(200), 400.0)] {
            let mut details = json!({
                "tokens": {"input":0,"output":0,"cacheRead":0,"cacheWrite":100},
                "estimate": {"amount":1.0,"pricing":{
                    "input":0,"output":0,"cacheRead":0,"cacheWrite":2,"cacheWrite1h":4
                }}
            });
            if let Some(count) = one_hour {
                details["tokens"]["cacheWrite1h"] = Value::from(count);
            }
            let mut totals = CostTotals::empty();
            add_cost_sample(&mut totals, 100, Some(&details));
            let actual = totals.category_cost_usd.unwrap_or_default()[3];
            assert!((actual - expected / 1_000_000.0).abs() < 1e-12);
        }
    }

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
        crate::writer::execute_op(conn, "read_handoff_transcript", &params).map_err(|e| e.message)
    }

    #[test]
    fn transfer_anchors_snapshot_before_late_writes_and_filters_descendants() -> Result<(), String>
    {
        use std::io::Read;
        let root = tempfile::tempdir().map_err(|e| e.to_string())?;
        let database = root.path().join("state.sqlite");
        let dir = root.path().join("cache/thread-transfers/owner/exports/job");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join("items.json.gz");
        let conn = crate::migrations::open_and_migrate(&database)?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "u",
            0,
            "user_message",
            Some(
                r#"{"content":[{"kind":"file","path":"/tmp/a"},{"kind":"file","path":"/tmp/a"},{"kind":"image","path":"bad"}]}"#,
            ),
            "{}",
        )?;
        insert_item(&conn, "x", 1, "goal", None, "{}")?;
        insert_item(&conn, "child", 2, "assistant_message", None, "{}")?;
        insert_item(
            &conn,
            "run",
            3,
            "command_execution",
            Some(r#"{"status":"running"}"#),
            "{}",
        )?;
        insert_item(
            &conn,
            "a",
            4,
            "assistant_message",
            None,
            r#"{"assistant_text":"😊"}"#,
        )?;
        conn.execute_batch("UPDATE thread_runtime_items SET parent_item_id='x' WHERE item_id='child';
            INSERT INTO thread_completed_turns(thread_id,idx,started_at,ended_at,anchor_item_id) VALUES('t1',0,'s','e','run'),('t1',1,'s','e','a');").map_err(|e|e.to_string())?;
        let request = json!({"threadId":"t1","itemsGzipPath":path});
        let export = transfer::Export::pin(&database, &request).map_err(|e| e.message)?;
        insert_item(&conn, "late", 5, "assistant_message", None, "{}")?;
        let summary = export.stage().map_err(|e| e.message)?;
        assert_eq!(
            summary,
            json!({"throughItemId":"a","turns":[{"startedAt":"s","endedAt":"e","anchorItemId":"a"}],"itemCount":2,"attachmentCandidatePaths":["/tmp/a"]})
        );
        let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let mut body = String::new();
        flate2::read::GzDecoder::new(file)
            .read_to_string(&mut body)
            .map_err(|e| e.to_string())?;
        let items: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
        assert_eq!(items[0]["id"], "u");
        assert_eq!(items[1]["streams"]["assistant_text"], "😊");
        assert!(
            transfer::Export::pin(&database, &request)
                .and_then(transfer::Export::stage)
                .is_err()
        );
        assert!(path.exists());
        assert!(
            transfer::Export::pin(
                &database,
                &json!({"threadId":"t1","itemsGzipPath":root.path().join("items.json.gz")})
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn empty_or_excluded_thread_has_no_handoff() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let read = || op(&conn, json!({"threadId":"t1","maxChars":10000}));
        assert_eq!(read()?, Value::Null);
        insert_item(
            &conn,
            "secret",
            0,
            "assistant_message",
            Some(r#"{"displayAuthoritative":true,"content":[{"kind":"text","text":""}]}"#),
            r#"{"assistant_text":"hidden"}"#,
        )?;
        insert_item(
            &conn,
            "ignored",
            1,
            "command_execution",
            None,
            r#"{"stdout":"noise"}"#,
        )?;
        insert_item(
            &conn,
            "child",
            2,
            "assistant_message",
            None,
            r#"{"assistant_text":"private"}"#,
        )?;
        conn.execute(
            "UPDATE thread_runtime_items SET parent_item_id='ignored' WHERE item_id='child'",
            [],
        )
        .map_err(|e| e.to_string())?;
        assert_eq!(read()?, Value::Null);
        Ok(())
    }

    #[test]
    fn transcript_includes_only_visible_content_in_order() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "u",
            0,
            "user_message",
            Some(
                r#"{"content":[{"kind":"file","path":"src/a"},{"kind":"image","name":"x","data":"raw"}]}"#,
            ),
            "{}",
        )?;
        insert_item(
            &conn,
            "a",
            1,
            "assistant_message",
            Some(
                r#"{"displayAuthoritative":true,"content":[{"kind":"text","text":"shown"},{"kind":"thread","title":"","threadId":"t2"}]}"#,
            ),
            r#"{"assistant_text":"replaced"}"#,
        )?;
        insert_item(
            &conn,
            "c",
            2,
            "command_execution",
            Some(r#"{"command":"bun test"}"#),
            r#"{"stdout":"private"}"#,
        )?;
        let result = op(&conn, json!({"threadId":"t1","maxChars":1000}))?;
        assert_eq!(
            result,
            "User:\n@src/a\n[image: x]\n\nAssistant:\nshown\n@t2\n\nCommand: bun test"
        );
        Ok(())
    }

    #[test]
    fn preserves_task_and_recent_conversation_ahead_of_large_tools() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "u",
            0,
            "user_message",
            Some(r#"{"content":[{"kind":"text","text":"ask"}]}"#),
            "{}",
        )?;
        for pos in 1..=500 {
            insert_item(
                &conn,
                &format!("c{pos}"),
                pos,
                "command_execution",
                Some(r#"{"command":"check"}"#),
                "{}",
            )?;
        }
        let streams = json!({"assistant_text":format!("{}final","a".repeat(20000))}).to_string();
        insert_item(&conn, "a", 501, "assistant_message", None, &streams)?;
        let result = op(&conn, json!({"threadId":"t1","maxChars":600}))?;
        let text = result.as_str().ok_or("missing transcript")?;
        assert!(
            text.starts_with("User:\nask\n\n[turns omitted]\n\nAssistant:\n[message truncated]\n")
        );
        assert!(text.ends_with("final"));
        assert!(text.len() <= 600);
        Ok(())
    }

    #[test]
    fn activity_keeps_a_contiguous_suffix_with_gaps_for_omissions() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for pos in 0..10 {
            insert_item(
                &conn,
                &format!("c{pos}"),
                pos,
                "command_execution",
                Some(&json!({"command":pos.to_string()}).to_string()),
                "{}",
            )?;
        }
        let result = op(&conn, json!({"threadId":"t1","maxChars":80}))?;
        assert_eq!(
            result,
            "[earlier turns omitted]\n\nCommand: 8\n\nCommand: 9"
        );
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
        assert_eq!(
            result,
            "Assistant:\nseed-block!\n[... poracode elided 42 characters of earlier output ...]\ntail-end"
        );
        Ok(())
    }

    #[test]
    fn handoff_fast_path_ignores_malformed_or_non_string_streams() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(&conn, "bad-json", 0, "assistant_message", None, "not-json")?;
        insert_item(
            &conn,
            "num",
            1,
            "assistant_message",
            None,
            r#"{"assistant_text":123}"#,
        )?;
        insert_item(
            &conn,
            "null",
            2,
            "assistant_message",
            None,
            r#"{"assistant_text":null}"#,
        )?;
        insert_item(
            &conn,
            "obj",
            3,
            "assistant_message",
            None,
            r#"{"assistant_text":{"nested":1}}"#,
        )?;
        insert_item(
            &conn,
            "arr",
            4,
            "assistant_message",
            None,
            r#"{"assistant_text":["a"]}"#,
        )?;
        assert_eq!(
            op(&conn, json!({"threadId": "t1", "maxChars": 10_000}))?,
            Value::Null
        );

        insert_item(
            &conn,
            "fallback",
            5,
            "assistant_message",
            Some(r#"{"content":[{"kind":"text","text":"payload fallback"}]}"#),
            r#"{"assistant_text":{"nested":1}}"#,
        )?;
        assert_eq!(
            op(&conn, json!({"threadId": "t1", "maxChars": 10_000}))?,
            "Assistant:\npayload fallback"
        );
        Ok(())
    }

    #[test]
    fn handoff_clip_ascii_fast_path_matches_non_ascii_boundaries() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        // With budget = 220, limit = 220 - 100 = 120 UTF-16 code units.
        let tail_exact_ascii = format!("prefix-😊{}", "b".repeat(120));
        insert_item(
            &conn,
            "u",
            0,
            "user_message",
            Some(&json!({"content": [{"kind": "text", "text": format!("{}😊tail", "a".repeat(119))}]}).to_string()),
            "{}",
        )?;
        let user_only = op(&conn, json!({"threadId": "t1", "maxChars": 220}))?;
        assert_eq!(
            user_only,
            format!("User:\n{}\n[message truncated]", "a".repeat(119))
        );

        conn.execute("DELETE FROM thread_runtime_items", [])
            .map_err(|e| e.to_string())?;
        insert_item(
            &conn,
            "a1",
            0,
            "assistant_message",
            None,
            &json!({"assistant_text": tail_exact_ascii}).to_string(),
        )?;
        let tail_result = op(&conn, json!({"threadId": "t1", "maxChars": 220}))?;
        assert_eq!(
            tail_result,
            format!("Assistant:\n[message truncated]\n{}", "b".repeat(120))
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_handoff_parameters() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        assert!(op(&conn, json!({"maxChars":10})).is_err());
        for budget in [json!(-1), json!(1.5), json!(4000001), Value::Null] {
            assert!(op(&conn, json!({"threadId":"t1","maxChars":budget})).is_err());
        }
        Ok(())
    }

    fn read_op(conn: &Connection, name: &str, params: Value) -> Result<Value, String> {
        if matches!(
            name,
            "read_profile_core_rollup" | "read_profile_token_rollup"
        ) {
            return profile::Rollups::default()
                .read(conn, name, &params)
                .map_err(|e| e.message);
        }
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
            read_op(&conn, "read_projects", json!({"limit":1}))?,
            json!([projects[0]])
        );
        assert_eq!(
            read_op(
                &conn,
                "read_project_by_location",
                json!({"location":projects[0]["location"]})
            )?,
            projects[0]
        );
        assert_eq!(
            read_op(&conn, "read_location_registry", json!({"kind":"wsl"}))?,
            json!({"projects":[{"id":"p2","location":projects[0]["location"]}],"worktrees":[]})
        );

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

        // A list reads one snapshot and gives it back, also when a row is damaged. An
        // open transaction of the caller stays open.
        for (op, params) in [
            ("read_threads", json!({})),
            ("read_threads_page", json!({"query": {"limit": 9}})),
        ] {
            read_op(&conn, op, params.clone())?;
            assert!(conn.is_autocommit(), "{op}");
            conn.execute_batch("BEGIN; UPDATE threads SET session_ref = '{' WHERE id = 't3';")
                .map_err(|e| e.to_string())?;
            assert!(read_op(&conn, op, params.clone()).is_err());
            assert!(!conn.is_autocommit(), "{op}");
            conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            assert!(read_op(&conn, op, params).is_err());
            assert!(conn.is_autocommit(), "{op}");
            conn.execute_batch("UPDATE threads SET session_ref = NULL WHERE id = 't3'")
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
            (SortKey::Integer(1), "t2".to_string()),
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
    fn read_user_message_recovers_legacy_image_attachments() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let payload = json!({"content":[
            {"kind":"file","path":r"C:\attachments\draft-123\Image 1.png","mimeType":"image/png"},
            {"kind":"file","path":"reference.png"},
            {"kind":"file","path":"explicit.png","mimeType":"image/png","source":"mention"}
        ]});
        insert_runtime_item(
            &conn,
            "u1",
            0,
            "user_message",
            "completed",
            Some(&payload.to_string()),
            "{}",
            None,
        )?;
        let items = read_op(
            &conn,
            "read_thread_runtime_items",
            json!({"threadId": "t1"}),
        )?;
        let mut expected = payload;
        expected["content"][0]["source"] = json!("attachment");
        assert_eq!(items[0]["payload"], expected);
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

        // A longer list asks once whether any item has a tail. It must show the same
        // as each item alone, also when only one of the two tables has rows.
        for (position, id) in [(2, "plain"), (3, "last")] {
            insert_item(
                &conn,
                id,
                position,
                "assistant_message",
                Some("{}"),
                r#"{"assistant_text":"text"}"#,
            )?;
        }
        let list_is_complete = || -> Result<(), String> {
            let params = json!({"threadId": "t1"});
            let list = read_op(&conn, "read_thread_runtime_items", params)?;
            for (item, id) in list
                .as_array()
                .ok_or("items must be an array")?
                .iter()
                .zip(["s1", "legacy", "plain", "last"])
            {
                let params = json!({"threadId": "t1", "itemId": id});
                assert_eq!(
                    *item,
                    read_op(&conn, "read_thread_runtime_item", params)?,
                    "{id}"
                );
            }
            Ok(())
        };
        list_is_complete()?;
        for table in ["state", "chunks"] {
            conn.execute_batch(&format!(
                "CREATE TEMP TABLE saved AS SELECT * FROM thread_runtime_item_stream_{table}; \
                 DELETE FROM thread_runtime_item_stream_{table};"
            ))
            .map_err(|e| e.to_string())?;
            list_is_complete()?;
            conn.execute_batch(&format!(
                "INSERT INTO thread_runtime_item_stream_{table} SELECT * FROM saved; \
                 DROP TABLE saved;"
            ))
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    #[test]
    fn legacy_stream_shapes_preserved_and_indexed_corruption_rejected() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for (i, seed) in [r#"{"text":42}"#, r#"["a",null]"#, "null", "bad"]
            .iter()
            .enumerate()
        {
            insert_item(
                &conn,
                &format!("s{i}"),
                i as i64,
                "assistant_message",
                None,
                seed,
            )?;
        }
        let get = || read_op(&conn, "read_thread_runtime_items", json!({"threadId":"t1"}));
        let rows = get()?;
        assert_eq!(rows[0]["streams"], json!({"text":42}));
        assert_eq!(rows[1]["streams"], json!(["a", null]));
        assert!(rows[2]["streams"].is_null());
        assert!(rows[3].get("streams").is_none());
        conn.execute(r#"INSERT INTO thread_runtime_item_stream_heads (head_id,thread_id,item_id,stream_key,stream_order,seed_chars,head_chars,next_seq,open_seq,open_chars,head_wire_bytes,head_json_units,head_has_content,head_last_unit)
        VALUES (1,'t1','s0','"text"',0,0,0,0,NULL,0,0,0,0,-1)"#,[]).map_err(|e| e.to_string())?;
        assert!(get().is_err());
        let metadata = read_op(
            &conn,
            "read_thread_runtime_item",
            json!({"threadId":"t1","itemId":"s0","options":{"includeStreams":false}}),
        )?;
        assert_eq!(metadata["streams"], json!({}));
        Ok(())
    }

    #[test]
    fn request_previews_exclude_completed_and_non_request_rows() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for (i, kind, state) in [
            (3, "input_request", "updated"),
            (2, "tool_request", "completed"),
            (1, "assistant_message", "started"),
            (0, "request_permission", "started"),
        ] {
            insert_runtime_item(&conn, &format!("r{i}"), i, kind, state, None, "{}", None)?;
        }
        let items = read_op(
            &conn,
            "read_thread_open_request_items",
            json!({"threadId":"t1"}),
        )?;
        assert_eq!(items.as_array().ok_or("expected array")?.len(), 2);
        assert_eq!(items[0]["id"], "r0");
        assert_eq!(items[1]["id"], "r3");
        assert_eq!(
            read_op(
                &conn,
                "read_thread_open_request_items",
                json!({"threadId":"t2"})
            )?,
            json!([])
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
    fn runtime_reads_apply_only_proved_complete_payloads() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let raw = r#"{"changeKind":"create","path":"a","diffSummary":{"added":0,"removed":5},"result":{"changes":[{"path":"a","kind":{"type":"add"},"diff":"one\ntwo\n"}]}}"#;
        insert_runtime_item(
            &conn,
            "f1",
            0,
            "file_change",
            "completed",
            Some(raw),
            "{}",
            None,
        )?;
        let read = || {
            read_op(
                &conn,
                "read_thread_runtime_item",
                json!({"threadId":"t1","itemId":"f1","options":{"includeStreams":false}}),
            )
        };
        assert_eq!(read()?["payload"]["diffSummary"]["removed"], 5);
        conn.execute("INSERT INTO thread_runtime_item_payload_origins (thread_id,item_id,format_owner_key,origin_format_version) VALUES ('t1','f1','codex.file-change/v1',1)",[]).map_err(|e|e.to_string())?;
        let projected = read()?;
        assert_eq!(
            projected["payload"]["diffSummary"],
            json!({"added":2,"removed":0})
        );
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_page",
                json!({"threadId":"t1","limit":10})
            )?["items"][0],
            projected
        );
        let charge = |limit| {
            crate::export_session::projections::metadata_bytes(&conn, "t1", limit)
                .map_err(|e| e.to_string())
        };
        assert_eq!(
            charge(None)?,
            ("f1".len() + "codex.file-change/v1".len()) as i64
        );
        assert_eq!(charge(Some(1))?, charge(None)?);
        assert_eq!(charge(Some(0))?, 0);
        conn.execute("INSERT INTO thread_runtime_item_stream_state (thread_id,item_id,stream,next_seq,tail_chars,elided_chars) VALUES ('t1','f1','text',0,0,10)",[]).map_err(|e|e.to_string())?;
        assert_eq!(charge(None)?, 0);
        assert_eq!(
            read()?["payload"]["diffSummary"],
            json!({"added":0,"removed":5})
        );
        let original: String = conn
            .query_row(
                "SELECT payload FROM thread_runtime_items WHERE item_id='f1'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        assert_eq!(original, raw);
        Ok(())
    }

    #[test]
    fn runtime_reads_preserve_unknown_origins_and_rehydrate_verified_images() -> Result<(), String>
    {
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
        assert_eq!(origins["payload"], json!({}));
        assert_eq!(
            read_op(
                &conn,
                "read_thread_runtime_items",
                json!({"threadId": "t1"})
            )?,
            json!([origins])
        );

        // Replacing the item clears its origins. Only a verified path may expand.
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
        assert_eq!(
            images["payload"]["images"][0]["$poracodeInlineImageBlob"], 1,
            "a malformed stored path cannot authorize expansion"
        );
        conn.execute(
            r#"UPDATE thread_runtime_item_image_refs SET path_json = '["images",0]' WHERE item_id = 'f1'"#,
            [],
        ).map_err(|e| e.to_string())?;
        let read = |options: Value| {
            read_op(
                &conn,
                "read_thread_runtime_item",
                json!({"threadId": "t1", "itemId": "f1", "options": options}),
            )
        };
        assert_eq!(read(json!({}))?["payload"]["images"][0], "AA==");
        assert_eq!(
            read(json!({"preserveExternalizedImageStubs": true}))?["$poracodeVerifiedImages"][0]["path"],
            json!(["images", 0])
        );
        let mut payload: Value = serde_json::from_str(stub).map_err(|e| e.to_string())?;
        assert!(
            super::inline_images::rehydrate(&conn, "t1", "f1", &mut payload, &mut 3)
                .map_err(|e| e.message)?
                .is_none()
        );
        payload["images"][0]["hash"] = json!("b".repeat(64));
        assert!(
            super::inline_images::rehydrate(&conn, "t1", "f1", &mut payload, &mut 4)
                .map_err(|e| e.message)?
                == Some(0)
        );
        assert!(
            payload["images"][0].is_object(),
            "the hash must match the item reference"
        );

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
    fn runtime_summaries_count_all_items_and_keep_first_at_highest_position() -> Result<(), String>
    {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.execute_batch(
            "CREATE TABLE thread_runtime_items (thread_id TEXT, item_id TEXT, position INTEGER, type TEXT, state TEXT, PRIMARY KEY(thread_id,item_id));
             CREATE INDEX idx_runtime_items_thread_pos ON thread_runtime_items(thread_id,position);
             CREATE TABLE thread_context_usage (thread_id TEXT, usage TEXT);
             INSERT INTO thread_runtime_items VALUES
               ('a','old',0,'user_message','completed'), ('a','new',2,'assistant_message','completed'),
               ('a','tie',2,'tool_call','completed'), ('b','only',1,'user_message','completed');"
        ).map_err(|e| e.to_string())?;
        let actual =
            runtime_summaries(&conn, &["a".into(), "b".into(), "empty".into(), "a".into()])
                .map_err(|e| e.message)?;
        assert_eq!(
            actual["a"],
            json!({"itemCount":3,"latestItemId":"new",
            "latestItemType":"assistant_message","latestItemState":"completed"})
        );
        assert_eq!(
            actual["b"],
            json!({"itemCount":1,"latestItemId":"only",
            "latestItemType":"user_message","latestItemState":"completed"})
        );
        assert_eq!(actual["empty"], json!({"itemCount":0}));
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
                    "cursor": encode_thread_page_cursor(SortKey::Integer(0), "t1")
                }
            }),
        )?;
        assert_eq!(scoped["threads"][0]["id"], "t2");
        assert_eq!(scoped["summaries"], json!({}));
        assert!(read_op(&conn, "read_legacy_thread_catalog", json!({})).is_err());
        Ok(())
    }

    fn insert_completed_item(
        conn: &Connection,
        thread_id: &str,
        item_id: &str,
        position: i64,
        item_type: &str,
        content: (Option<&str>, &str),
        parent_item_id: Option<&str>,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO thread_runtime_items \
               (thread_id, item_id, position, type, state, payload, streams, parent_item_id) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                item_id,
                position,
                item_type,
                "completed",
                content.0,
                content.1,
                parent_item_id
            ],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn tagged_entries(value: &Value) -> Result<Vec<(Value, Value)>, String> {
        let pairs = value["$map"].as_array().ok_or("$map marker missing")?;
        pairs
            .iter()
            .map(|pair| {
                let pair = pair.as_array().ok_or("map entry must be a pair")?;
                if pair.len() != 2 {
                    return Err("map entry must hold two values".to_string());
                }
                Ok((pair[0].clone(), pair[1].clone()))
            })
            .collect()
    }

    #[test]
    fn runtime_page_pages_groups_and_projects_crossagent_routes() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let user = Some(r#"{"content":[{"kind":"text","text":"hi"}]}"#);
        insert_completed_item(&conn, "t1", "u1", 0, "user_message", (user, "{}"), None)?;
        insert_completed_item(
            &conn,
            "t1",
            "a1",
            1,
            "assistant_message",
            (None, "{}"),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "tool1",
            2,
            "tool_call",
            (Some(r#"{"name":"Bash"}"#), "{}"),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "tool2",
            3,
            "tool_call",
            (Some(r#"{"name":"Read"}"#), "{}"),
            None,
        )?;
        insert_completed_item(&conn, "t1", "plan1", 4, "plan", (None, "{}"), None)?;
        insert_completed_item(&conn, "t1", "u2", 5, "user_message", (user, "{}"), None)?;
        insert_completed_item(
            &conn,
            "t1",
            "sub:1",
            6,
            "tool_call",
            (
                Some(r#"{"name":"Task — Codex · gpt-5 · gpt-5 · high","isCrossagent":true}"#),
                "{}",
            ),
            None,
        )?;

        let page = read_op(
            &conn,
            "read_thread_runtime_page",
            json!({"threadId": "t1", "limit": 3}),
        )?;
        let ids: Vec<&str> = page["items"]
            .as_array()
            .ok_or("items missing")?
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert_eq!(ids, vec!["tool1", "tool2", "plan1", "u2", "sub:1"]);
        assert_eq!(page["nextCursor"], json!(2));
        assert_eq!(
            page["items"][4]["payload"]["name"],
            json!("Task — Codex · gpt-5 · high"),
            "the saved Crossagent route drops the duplicated group/model label"
        );

        let older = read_op(
            &conn,
            "read_thread_runtime_page",
            json!({"threadId": "t1", "beforePosition": 3, "limit": 100}),
        )?;
        let older_ids: Vec<&str> = older["items"]
            .as_array()
            .ok_or("items missing")?
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert_eq!(older_ids, vec!["u1", "a1", "tool1"]);
        assert_eq!(older["nextCursor"], Value::Null);

        let targeted = read_op(
            &conn,
            "read_thread_runtime_page",
            json!({"threadId": "t1", "limit": 10, "targetTimelineEntryCount": 3}),
        )?;
        let targeted_ids: Vec<&str> = targeted["items"]
            .as_array()
            .ok_or("items missing")?
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert_eq!(
            targeted_ids,
            vec!["tool1", "tool2", "plan1", "u2", "sub:1"],
            "a target reached inside a group run keeps scanning that run"
        );
        assert_eq!(targeted["nextCursor"], json!(2));

        conn.execute(
            "INSERT INTO thread_runtime_item_payload_origins \
               (thread_id, item_id, format_owner_key, origin_format_version) \
             VALUES ('t1', 'tool2', 'example.owner', 1)",
            [],
        )
        .map_err(|error| error.to_string())?;
        let unproved = read_op(
            &conn,
            "read_thread_runtime_page",
            json!({"threadId": "t1", "limit": 100}),
        )?;
        assert_eq!(
            unproved["items"].as_array().ok_or("expected items")?.len(),
            7
        );
        Ok(())
    }

    #[test]
    fn committed_runtime_snapshot_bundles_the_legacy_history() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let user = Some(r#"{"content":[{"kind":"text","text":"hi"}]}"#);
        insert_completed_item(&conn, "t1", "u1", 0, "user_message", (user, "{}"), None)?;
        insert_completed_item(
            &conn,
            "t1",
            "a1",
            1,
            "assistant_message",
            (None, "{}"),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "goal1",
            2,
            "goal",
            (Some(r#"{"text":"ship it"}"#), "{}"),
            None,
        )?;
        conn.execute(
            "INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id) \
             VALUES ('t1', 0, 'start', 'end', NULL)",
            [],
        )
        .map_err(|error| error.to_string())?;
        conn.execute(
            "INSERT INTO thread_context_usage (thread_id, usage) \
             VALUES ('t1', '{\"usedTokens\":5,\"maxTokens\":10}')",
            [],
        )
        .map_err(|error| error.to_string())?;
        conn.execute(
            "INSERT INTO thread_terminal_scrollback \
               (thread_id, transcript, output_length, chunked, stored_chars, next_seq) \
             VALUES ('t1', '', 14, 1, 14, 2)",
            [],
        )
        .map_err(|error| error.to_string())?;
        for (seq, text) in [(0, "hello "), (1, "terminal")] {
            let data: Vec<u8> = text
                .encode_utf16()
                .flat_map(|unit| unit.to_le_bytes())
                .collect();
            conn.execute(
                "INSERT INTO thread_terminal_scrollback_chunks (thread_id, seq, chars, data) \
                 VALUES ('t1', ?, ?, ?)",
                params![seq, i64::try_from(text.len()).unwrap_or(0), data],
            )
            .map_err(|error| error.to_string())?;
        }
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) \
             VALUES ('t2', 'p1', 'T2', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|error| error.to_string())?;
        conn.execute(
            "INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length) \
             VALUES ('t2', 'plain tail', 10)",
            [],
        )
        .map_err(|error| error.to_string())?;

        let snapshot = read_op(
            &conn,
            "read_committed_runtime_snapshot",
            json!({
                "threadId": "t1",
                "options": {
                    "runtimePage": true,
                    "targetTimelineEntryCount": 40,
                    "terminalScrollback": true
                }
            }),
        )?;
        assert_eq!(
            snapshot["runtimePage"]["items"].as_array().map(Vec::len),
            Some(3)
        );
        assert_eq!(snapshot["runtimeItems"], snapshot["runtimePage"]["items"]);
        assert_eq!(snapshot["latestGoal"]["id"], json!("goal1"));
        assert_eq!(
            snapshot["completedTurns"],
            json!([{"startedAt": "start", "endedAt": "end", "anchorItemId": null}])
        );
        assert_eq!(
            snapshot["contextUsage"],
            json!({"usedTokens": 5, "maxTokens": 10})
        );
        assert_eq!(snapshot["terminalScrollback"], json!("hello terminal"));

        let unbounded = read_op(
            &conn,
            "read_committed_runtime_snapshot",
            json!({"threadId": "t1", "options": {}}),
        )?;
        assert_eq!(unbounded["runtimePage"], Value::Null);
        let unbounded_ids: Vec<&str> = unbounded["runtimeItems"]
            .as_array()
            .ok_or("items missing")?
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert_eq!(unbounded_ids, vec!["u1", "a1", "goal1"]);
        assert_eq!(unbounded["latestGoal"], Value::Null);
        assert_eq!(unbounded["terminalScrollback"], json!(""));

        let plain = read_op(
            &conn,
            "read_committed_runtime_snapshot",
            json!({"threadId": "t2", "options": {"terminalScrollback": true}}),
        )?;
        assert_eq!(plain["runtimeItems"], json!([]));
        assert_eq!(plain["terminalScrollback"], json!("plain tail"));
        Ok(())
    }

    #[test]
    fn conversation_search_batch_extracts_index_text() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_completed_item(
            &conn,
            "t1",
            "u1",
            0,
            "user_message",
            (
                Some(
                    r#"{"content":[{"kind":"text","text":"first line"},{"kind":"image","text":"ignored"},{"kind":"text","text":"second line"}]}"#,
                ),
                "{}",
            ),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "a1",
            1,
            "assistant_message",
            (
                Some(r#"{"content":[{"kind":"text","text":"payload text"}]}"#),
                r#"{"assistant_text":"streamed answer"}"#,
            ),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "a2",
            2,
            "assistant_message",
            (
                Some(
                    r#"{"content":[{"kind":"text","text":"Q1\n- A"}],"replyForm":{"questions":[{"id":"q1","question":"Q1","options":[{"optionId":"a","label":"A"}]}]}}"#,
                ),
                "{}",
            ),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "a3",
            3,
            "assistant_message",
            (
                Some(r#"{"content":[{"kind":"text","text":""}],"displayAuthoritative":true}"#),
                "{}",
            ),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "a4",
            4,
            "assistant_message",
            (
                None,
                r#"{"assistant_text":"before\n```poracode-html-v1 Chart title\n<html>\n```\nafter"}"#,
            ),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "a5",
            5,
            "assistant_message",
            (
                None,
                r#"{"assistant_text":"kept[... poracode elided 100 characters of earlier output ...]"}"#,
            ),
            None,
        )?;
        insert_completed_item(
            &conn,
            "t1",
            "a6",
            6,
            "assistant_message",
            (None, r#"{"assistant_text":"elided"}"#),
            None,
        )?;
        conn.execute(
            "INSERT INTO thread_runtime_item_stream_state \
               (thread_id, item_id, stream, next_seq, tail_chars, elided_chars) \
             VALUES ('t1', 'a6', 'assistant_text', 0, 0, 10)",
            [],
        )
        .map_err(|error| error.to_string())?;
        // Child rows and non-completed rows never produce index text.
        insert_completed_item(
            &conn,
            "t1",
            "u2",
            7,
            "user_message",
            (
                Some(r#"{"content":[{"kind":"text","text":"child text"}]}"#),
                "{}",
            ),
            Some("a1"),
        )?;

        let documents = pending_search_documents(&conn).map_err(|e| e.message)?;
        let texts: std::collections::HashMap<String, String> = documents
            .iter()
            .map(|doc| (doc.item_id.clone(), doc.text.clone()))
            .collect();
        assert_eq!(
            texts.get("u1").map(String::as_str),
            Some("first line\nsecond line")
        );
        assert_eq!(texts.get("a1").map(String::as_str), Some("streamed answer"));
        assert_eq!(
            texts.get("a2").map(String::as_str),
            Some(""),
            "a form's textual fallback is not indexed as an assistant reply"
        );
        assert_eq!(texts.get("a3").map(String::as_str), Some(""));
        assert_eq!(
            texts.get("a4").map(String::as_str),
            Some("before\n\nChart title\nafter")
        );
        assert_eq!(texts.get("a5").map(String::as_str), Some("kept"));
        assert_eq!(
            texts.get("a6").map(String::as_str),
            Some("elided\n"),
            "the assembled elision notice truncates the indexed text"
        );
        assert!(
            !texts.contains_key("u2"),
            "child rows are never pending search documents"
        );
        assert_eq!(texts.len(), 7);

        conn.execute(
            "INSERT INTO thread_runtime_item_payload_origins \
               (thread_id, item_id, format_owner_key, origin_format_version) \
             VALUES ('t1', 'u1', 'example.owner', 1)",
            [],
        )
        .map_err(|error| error.to_string())?;
        let unproved = pending_search_documents(&conn).map_err(|e| e.message)?;
        assert_eq!(unproved, documents);
        Ok(())
    }

    #[test]
    fn conversation_search_pages_fts_results_and_validates_cursors() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        for with_project in [false, true] {
            let sql = conversation_search_sql(with_project, false, 51);
            let mut plan = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                .map_err(|e| e.to_string())?;
            let steps = plan
                .query_map(
                    rusqlite::params_from_iter(
                        &["\"a\"*", "9", "p1"][..2 + usize::from(with_project)],
                    ),
                    |row| row.get::<_, String>(3),
                )
                .and_then(Iterator::collect::<Result<Vec<_>, _>>)
                .map_err(|e| e.to_string())?;
            assert!(
                steps[0].contains("conversation_search_fts")
                    && !steps.iter().any(|step| step.contains("ORDER BY")),
                "a common word must not sort every match: {steps:?}"
            );
            // The filters are columns of the thread, so it comes before the item.
            let step = |name: &str| steps.iter().position(|step| step.contains(name));
            assert!(step("SEARCH thread ") < step("SEARCH item "), "{steps:?}");
        }
        seed_thread(&conn)?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, archived, created_at, updated_at) \
             VALUES ('t2', 'p1', 'Archived', 'claude', '{}', 'inactive', 'none', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|error| error.to_string())?;
        let user = Some(r#"{"content":[{"kind":"text","text":"hello world"}]}"#);
        insert_completed_item(&conn, "t1", "u1", 0, "user_message", (user, "{}"), None)?;
        insert_completed_item(
            &conn,
            "t1",
            "a1",
            1,
            "assistant_message",
            (None, "{}"),
            None,
        )?;
        insert_completed_item(&conn, "t2", "u2", 0, "user_message", (user, "{}"), None)?;
        conn.execute("DELETE FROM conversation_search_pending", [])
            .map_err(|error| error.to_string())?;
        conn.execute(
            "INSERT INTO conversation_search_documents (id, thread_id, item_id, text) VALUES \
             (10, 't1', 'u1', 'hello world early'), \
             (11, 't1', 'a1', 'hello world reply'), \
             (12, 't2', 'u2', 'hello archived note')",
            [],
        )
        .map_err(|error| error.to_string())?;

        let page = read_op(
            &conn,
            "read_conversation_search",
            json!({"query": {"query": "hello"}}),
        )?;
        assert_eq!(page["version"], json!(1));
        assert_eq!(page["indexing"], json!(false));
        assert_eq!(page["entries"].as_array().map(Vec::len), Some(3));
        assert_eq!(page["entries"][0]["itemId"], json!("u2"));
        assert_eq!(page["entries"][0]["archived"], json!(true));
        assert_eq!(page["entries"][1]["role"], json!("assistant"));
        assert_eq!(page["entries"][1]["projectName"], json!("P"));
        assert_eq!(page["nextCursor"], Value::Null);

        let active = read_op(
            &conn,
            "read_conversation_search",
            json!({"query": {"query": "hello", "includeArchived": "false"}}),
        )?;
        assert_eq!(active["entries"].as_array().map(Vec::len), Some(2));

        let first = read_op(
            &conn,
            "read_conversation_search",
            json!({"query": {"query": "hello", "limit": 2}}),
        )?;
        assert_eq!(first["entries"].as_array().map(Vec::len), Some(2));
        let cursor = first["nextCursor"]
            .as_str()
            .ok_or("nextCursor missing")?
            .to_string();
        assert!(cursor.starts_with("cs1."));
        let second = read_op(
            &conn,
            "read_conversation_search",
            json!({"query": {"query": "hello", "limit": 2, "cursor": cursor}}),
        )?;
        assert_eq!(second["entries"].as_array().map(Vec::len), Some(1));
        assert_eq!(second["entries"][0]["itemId"], json!("u1"));
        assert_eq!(second["nextCursor"], Value::Null);

        let mismatched = read_op(
            &conn,
            "read_conversation_search",
            json!({"query": {"query": "hello", "limit": 2, "cursor": cursor}}),
        )?;
        assert_eq!(mismatched["entries"].as_array().map(Vec::len), Some(1));
        let wrong_query = read_op(
            &conn,
            "read_conversation_search",
            json!({"query": {"query": "world", "limit": 2, "cursor": cursor}}),
        )?;
        assert_eq!(
            wrong_query["$poracodeCursorError"],
            json!("The search cursor does not match this query or index version.")
        );

        let empty = read_op(
            &conn,
            "read_conversation_search",
            json!({"query": {"query": "   "}}),
        )?;
        assert_eq!(empty["entries"].as_array().map(Vec::len), Some(0));
        Ok(())
    }

    #[test]
    fn profile_core_rollup_folds_usage_events_into_buckets() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let ts: i64 = 1_792_152_000_000;
        #[allow(clippy::type_complexity)]
        let rows: Vec<(
            &str,
            Option<&str>,
            Option<&str>,
            Option<&str>,
            i64,
            Option<&str>,
            Option<&str>,
            i64,
        )> = vec![
            (
                "thread_started",
                Some("claude"),
                None,
                Some("chat"),
                0,
                None,
                None,
                1,
            ),
            (
                "turn",
                Some("claude"),
                Some("sonnet"),
                None,
                1,
                Some("high"),
                None,
                1200,
            ),
            ("message", Some("claude"), None, None, 0, None, None, 1),
            ("goal", Some("claude"), None, None, 0, None, None, 1),
            (
                "skill",
                Some("claude"),
                None,
                None,
                0,
                None,
                Some("Review"),
                1,
            ),
            (
                "skill",
                Some("claude"),
                None,
                None,
                0,
                None,
                Some("skill"),
                1,
            ),
            ("workflow", Some("claude"), None, None, 0, None, None, 1),
            (
                "subagent",
                Some("claude"),
                None,
                None,
                0,
                None,
                Some("workflow"),
                1,
            ),
            (
                "subagent",
                Some("claude"),
                None,
                None,
                0,
                None,
                Some("explore"),
                1,
            ),
            (
                "mcp",
                Some("claude"),
                None,
                None,
                0,
                None,
                Some("codex_apps"),
                1,
            ),
            ("mcp", Some("claude"), None, None, 0, None, Some("mcp"), 1),
            (
                "mcp",
                Some("claude"),
                None,
                None,
                0,
                None,
                Some("github"),
                1,
            ),
            (
                "ai_commit",
                Some("claude"),
                Some("sonnet"),
                None,
                0,
                None,
                None,
                1,
            ),
            (
                "tokens",
                Some("claude"),
                Some("sonnet"),
                None,
                0,
                None,
                None,
                100,
            ),
            ("message", None, None, None, 0, None, None, 1),
        ];
        for (kind, provider, model, mode, fast, effort, name, value) in rows {
            conn.execute(
                "INSERT INTO usage_events (ts, kind, provider, model, mode, fast, effort, name, value) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![ts, kind, provider, model, mode, fast, effort, name, value],
            )
            .map_err(|error| error.to_string())?;
        }

        let snapshot = read_op(&conn, "read_profile_core_rollup", json!({"offset": 0}))?;
        assert_eq!(snapshot["offset"], json!(0));
        assert_eq!(snapshot["firstRowId"], json!(1));
        assert_eq!(snapshot["lastRowId"], json!(15));
        let accounts = snapshot["accountStats"]
            .as_array()
            .ok_or("accounts missing")?;
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0][0], json!("claude"));
        assert_eq!(accounts[0][1]["count"], json!(14));
        assert_eq!(accounts[0][1]["firstId"], json!(1));

        let buckets = snapshot["buckets"].as_array().ok_or("buckets missing")?;
        assert_eq!(buckets.len(), 2);
        let day_index = local_day_index(ts, 0);
        let bucket = &buckets[0];
        assert_eq!(bucket["dayIndex"], json!(day_index));
        assert_eq!(bucket["provider"], json!("claude"));
        assert_eq!(bucket["totalThreads"], json!(1));
        assert_eq!(
            tagged_entries(&bucket["modeCounts"])?,
            vec![(json!("chat"), json!(1))]
        );
        assert_eq!(bucket["messagesSent"], json!(1));
        assert_eq!(bucket["goalsSet"], json!(1));
        assert_eq!(bucket["totalTurns"], json!(1));
        assert_eq!(bucket["longestTaskMs"], json!(1200));
        assert_eq!(bucket["totalTurnMs"], json!(1200));
        assert_eq!(
            tagged_entries(&bucket["hourCounts"])?,
            vec![(json!(local_hour(ts, 0)), json!(1))]
        );
        assert_eq!(
            tagged_entries(&bucket["modelCounts"])?,
            vec![(json!("claude\u{1f}sonnet"), json!(1))]
        );
        assert_eq!(bucket["fastTurns"], json!(1));
        assert_eq!(bucket["effortTurns"], json!(1));
        assert_eq!(
            tagged_entries(&bucket["effortCounts"])?,
            vec![(json!("high"), json!(1))]
        );
        assert_eq!(
            tagged_entries(&bucket["skillCounts"])?,
            vec![(json!("Review"), json!(1))]
        );
        assert_eq!(bucket["totalSkillsUsed"], json!(1));
        assert_eq!(bucket["workflowRuns"], json!(2));
        assert_eq!(bucket["subagentRuns"], json!(1));
        assert_eq!(bucket["mcpToolCalls"], json!(2));
        assert_eq!(
            tagged_entries(&bucket["mcpCounts"])?,
            vec![(json!("github"), json!(1))]
        );
        let ai_actions = tagged_entries(&bucket["aiActions"])?;
        assert_eq!(ai_actions.len(), 1);
        assert_eq!(ai_actions[0].0, json!("commit"));
        assert_eq!(ai_actions[0].1["count"], json!(1));
        assert_eq!(
            tagged_entries(&ai_actions[0].1["providers"])?,
            vec![(json!("claude"), json!(1))]
        );
        assert_eq!(
            tagged_entries(&ai_actions[0].1["models"])?,
            vec![(json!("sonnet"), json!(1))]
        );
        assert_eq!(buckets[1]["provider"], Value::Null);
        assert_eq!(buckets[1]["messagesSent"], json!(1));

        let empty = read_op(&conn, "read_profile_core_rollup", json!({"offset": 60}))?;
        let day_index = local_day_index(ts, 60);
        assert_eq!(empty["buckets"][0]["dayIndex"], json!(day_index));
        Ok(())
    }

    #[test]
    fn profile_token_rollup_scans_rows_and_prices_legacy_samples() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let today_ts: i64 = 1_796_000_000_000;
        let today_index = local_day_index(today_ts, 0);
        let old_ts: i64 = 1_793_491_200_000;
        let old_index = local_day_index(old_ts, 0);
        assert!(old_index + 5 < today_index);
        let stored_estimate = json!({
            "version": 1,
            "tokens": {"input": 10, "output": 20, "cacheRead": 5, "cacheWrite": 5},
            "estimate": {
                "amount": 0.5,
                "pricing": {
                    "id": "sonnet-rate",
                    "model": "sonnet",
                    "source": "https://example.test/pricing",
                    "reviewedAt": "2026-01-01",
                    "effectiveFrom": "2026-01-01",
                    "input": 3,
                    "output": 15,
                    "cacheRead": 0.3,
                    "cacheWrite": 3.75,
                    "cacheWrite1h": 6
                }
            }
        });
        let insert = |ts: i64,
                      kind: &str,
                      provider: Option<&str>,
                      model: Option<&str>,
                      value: i64,
                      cost: Option<&Value>| {
            conn.execute(
                "INSERT INTO usage_events (ts, kind, provider, model, value, cost_details) \
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    ts,
                    kind,
                    provider,
                    model,
                    value,
                    cost.map(|value| value.to_string())
                ],
            )
        };
        insert(
            today_ts,
            "tokens_v2",
            Some("claude:work"),
            Some("sonnet"),
            100,
            Some(&stored_estimate),
        )
        .map_err(|error| error.to_string())?;
        insert(
            old_ts,
            "tokens",
            Some("codex"),
            Some("claude-sonnet-4-6"),
            500,
            Some(&json!({
                "version": 1,
                "tokens": {"input": 100, "output": 200, "cacheRead": 100, "cacheWrite": 0}
            })),
        )
        .map_err(|error| error.to_string())?;
        insert(old_ts, "tokens", None, None, 0, None).map_err(|error| error.to_string())?;
        insert(old_ts, "thread_started", Some("codex"), None, 1, None)
            .map_err(|error| error.to_string())?;
        insert(today_ts, "tokens", Some("codex"), None, 7, None)
            .map_err(|error| error.to_string())?;

        let snapshot = read_op(
            &conn,
            "read_profile_token_rollup",
            json!({"offset": 0, "todayIndex": today_index}),
        )?;
        assert_eq!(snapshot["firstRowId"], json!(1));
        assert_eq!(snapshot["lastRowId"], json!(5));
        assert_eq!(snapshot["scanTodayIndex"], json!(today_index));
        assert_eq!(snapshot["firstExactTs"], json!(today_ts));
        assert_eq!(snapshot["exactTokenProviders"], json!(["claude"]));
        assert_eq!(snapshot["activityFirstTs"], json!([["codex", old_ts]]));

        let buckets = snapshot["historicalBuckets"]
            .as_array()
            .ok_or("historicalBuckets missing")?;
        assert_eq!(buckets.len(), 1);
        let bucket = &buckets[0];
        assert_eq!(bucket["dayIndex"], json!(old_index));
        assert_eq!(bucket["provider"], json!("codex"));
        assert_eq!(
            bucket["tokenModelKey"],
            json!("codex\u{1f}claude-sonnet-4-6")
        );
        assert_eq!(
            bucket["costModelKey"],
            json!("codex\u{1f}claude-sonnet-4-6")
        );
        assert_eq!(bucket["totals"]["tokens"], json!(500));
        assert_eq!(bucket["totals"]["categories"]["input"], json!(100));
        assert_eq!(bucket["totals"]["categories"]["output"], json!(200));
        let buckets_pricing = bucket["pricing"].as_array().ok_or("pricing missing")?;
        assert_eq!(
            buckets_pricing.len(),
            1,
            "the dated estimate supplies its rate"
        );
        assert!(
            bucket["totals"]["estimatedUsd"]
                .as_f64()
                .ok_or("estimatedUsd missing")?
                > 0.0
        );
        assert!(bucket["totals"]["categoryCostUsd"].is_object());
        assert!(
            bucket["totals"]["cacheSavingsUsd"]
                .as_f64()
                .ok_or("cacheSavingsUsd missing")?
                > 0.0
        );

        let samples = snapshot["recentSamples"]
            .as_array()
            .ok_or("recentSamples missing")?;
        assert_eq!(samples.len(), 2);
        assert_eq!(samples[0]["dayIndex"], json!(today_index));
        assert_eq!(
            samples[0]["tokenModelKey"],
            json!("claude:work\u{1f}sonnet")
        );
        assert_eq!(samples[0]["costDetails"]["estimate"]["amount"], json!(0.5));
        assert_eq!(samples[1]["value"], json!(7));
        assert!(samples[1].get("costDetails").is_none());
        Ok(())
    }

    #[test]
    fn profile_token_rollup_omits_first_exact_timestamp_without_exact_rows() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO usage_events (ts, kind, provider, model, value) \
             VALUES (1000, 'turn', 'claude', NULL, 0)",
            [],
        )
        .map_err(|error| error.to_string())?;
        let snapshot = read_op(
            &conn,
            "read_profile_token_rollup",
            json!({"offset": 0, "todayIndex": 1}),
        )?;
        assert!(snapshot.get("firstExactTs").is_none());
        assert_eq!(snapshot["exactTokenProviders"], json!([]));
        assert_eq!(snapshot["activityFirstTs"], json!([["claude", 1000]]));
        Ok(())
    }

    #[test]
    fn stored_halves_of_surrogate_pairs_do_not_close_a_thread() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "a",
            0,
            "assistant_message",
            Some(r#"{"content":[{"kind":"text","text":"p \ud83d"}]}"#),
            r#"{"assistant_text":"cut \ud83d"}"#,
        )?;
        let items = read_op(
            &conn,
            "read_thread_runtime_items",
            json!({"threadId": "t1"}),
        )?;
        assert_eq!(items[0]["streams"]["assistant_text"], "cut \u{fffd}");
        assert_eq!(items[0]["payload"]["content"][0]["text"], "p \u{fffd}");
        assert_eq!(
            read_op(
                &conn,
                "read_handoff_transcript",
                json!({"threadId": "t1", "maxChars": 1000})
            )?,
            "Assistant:\ncut \u{fffd}"
        );
        read_op(
            &conn,
            "read_bounded_history_items",
            json!({"input": {"threadId": "t1", "limit": 5}, "caps": caps_value()}),
        )?;
        Ok(())
    }

    fn caps_value() -> Value {
        json!({
            "maxWireBytes": 32_i64 * 1024 * 1024,
            "maxDecodeBytes": 64_i64 * 1024 * 1024,
            "softPackWireBytes": 512_i64 * 1024,
        })
    }

    fn execute(conn: &Connection, name: &str, params: Value) -> Result<Value, String> {
        crate::writer::execute_op(conn, name, &params).map_err(|error| error.message)
    }

    fn parse_body(value: &Value) -> Result<Value, String> {
        let body = value.as_str().ok_or("expected a serialized page body")?;
        serde_json::from_str(body.trim_end()).map_err(|error| error.to_string())
    }

    #[test]
    fn cut_catalog_page_continues_after_its_last_row() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        seed_thread_with_order(&conn, "t2", 1)?;
        seed_thread_with_order(&conn, "t3", 2)?;
        conn.execute_batch(
            "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at)
             VALUES ('p2', 'P', 'posix', '/tmp/p2', 1, '2026-01-01T00:00:00.000Z'),
                    ('p3', 'P', 'posix', '/tmp/p3', 2, '2026-01-01T00:00:00.000Z')",
        )
        .map_err(|e| e.to_string())?;
        for (op, rows, next) in [
            ("read_catalog_thread_page", "threads", "nextCursor"),
            (
                "read_catalog_project_page",
                "projects",
                "projectsNextCursor",
            ),
        ] {
            let read = |cursor: &Value, wire: i64| -> Result<Value, String> {
                parse_body(&execute(
                    &conn,
                    op,
                    json!({
                        "projection": {}, "cursor": cursor,
                        "negotiation": {"mode": "page", "order": "manual", "limit": 10,
                            "projectLimit": 10, "summaries": false, "caps": {"maxWireBytes": wire,
                            "maxDecodeBytes": 512 * 1024, "softPackWireBytes": 512 * 1024}},
                    }),
                )?)
            };
            let ids = |page: &Value| -> Vec<String> {
                page[rows].as_array().map_or_else(Vec::new, |rows| {
                    rows.iter()
                        .filter_map(|row| row["id"].as_str().map(str::to_owned))
                        .collect()
                })
            };
            let whole = read(&Value::Null, 512 * 1024)?;
            let size = crate::js_json::json_string(&whole).len() as i64;
            let mut seen = Vec::new();
            let mut cursor = Value::Null;
            for _ in 0..10 {
                let page = read(&cursor, size - 100)?;
                seen.extend(ids(&page));
                cursor = page[next].clone();
                if cursor.is_null() {
                    break;
                }
            }
            assert_eq!(ids(&whole).len(), 3, "{op}");
            assert_eq!(seen, ids(&whole), "{op}");
        }
        Ok(())
    }

    fn seed_thread_with_order(conn: &Connection, id: &str, sort_order: i64) -> Result<(), String> {
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
             sort_order, created_at, updated_at) \
             VALUES (?, 'p1', ?, 'claude', '{}', 'inactive', 'none', ?, \
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            params![id, id, sort_order],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn insert_completed_turn(
        conn: &Connection,
        idx: i64,
        started_at: &str,
        ended_at: &str,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id) \
             VALUES ('t1', ?, ?, ?, NULL)",
            params![idx, started_at, ended_at],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    }

    #[test]
    fn sha1_matches_reference_digest() {
        assert_eq!(sha1_base64url(b"abc"), "qZk-NkcGgWq6PiVxeFDCbJzQ2J0");
    }

    #[test]
    fn legacy_shell_catalog_pages_threads_with_summaries() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        seed_thread_with_order(&conn, "t2", 1)?;
        seed_thread_with_order(&conn, "t3", 2)?;
        insert_item(&conn, "u1", 0, "user_message", Some("{}"), "{}")?;

        let page = execute(
            &conn,
            "read_legacy_shell_catalog",
            json!({"query": {"threadListLimit": 2}}),
        )?;
        assert_eq!(page["projects"].as_array().map(Vec::len), Some(1));
        assert_eq!(page["threads"].as_array().map(Vec::len), Some(2));
        assert!(
            page["nextCursor"]
                .as_str()
                .is_some_and(|cursor| cursor.starts_with("tp1."))
        );
        assert_eq!(page["summaries"]["t1"]["itemCount"], json!(1));
        assert!(page["summaries"].get("t2").is_some());

        let complete = execute(&conn, "read_legacy_shell_catalog", json!({"query": {}}))?;
        assert_eq!(complete["threads"].as_array().map(Vec::len), Some(3));
        assert_eq!(complete["nextCursor"], Value::Null);
        Ok(())
    }

    #[test]
    fn catalog_thread_page_requests_git_only_for_packed_threads() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        seed_thread_with_order(&conn, "t2", 1)?;
        seed_thread_with_order(&conn, "t3", 2)?;
        let params = json!({
            "projection": {"seq": 3, "gitSummaries": {"t1": {"branch": "main"}, "t2": {"branch": "dev"}, "t3": {"branch": "other"}}},
            "negotiation": {"mode": "page", "order": "manual", "limit": 2, "summaries": false, "caps": caps_value()}
        });
        let expected = read_catalog_thread_page_with_git(
            &conn,
            &params,
            Some(&|ids| {
                assert_eq!(ids, &["t1", "t2"]);
                json!({"t1": {"branch": "main"}, "t2": {"branch": "dev"}})
            }),
        )
        .map_err(|error| error.message)?;
        let actual = op_read_catalog_thread_page(&conn, &params).map_err(|error| error.message)?;
        assert_eq!(parse_body(&expected)?, parse_body(&actual)?);
        Ok(())
    }

    #[test]
    fn catalog_thread_page_pages_paint_and_inventory_walks() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        seed_thread_with_order(&conn, "t2", 1)?;
        seed_thread_with_order(&conn, "t3", 2)?;
        let negotiation = json!({
            "declared": true,
            "mode": "page",
            "order": "manual",
            "limit": 2,
            "projectLimit": 1,
            "summaries": true,
            "caps": caps_value(),
        });
        let projection = json!({"seq": 3, "gitSummaries": {}});
        let page_value = execute(
            &conn,
            "read_catalog_thread_page",
            json!({"projection": projection, "negotiation": negotiation}),
        )?;
        let page = parse_body(&page_value)?;
        assert_eq!(page["reads"], json!("bounded-v1"));
        assert_eq!(page["threads"].as_array().map(Vec::len), Some(2));
        assert_eq!(
            page["runtimeSummariesByThread"]["t1"]["itemCount"],
            json!(0)
        );
        assert_eq!(page["gitSummariesByThread"], json!({}));
        let cursor = page["nextCursor"]
            .as_str()
            .ok_or("thread page cursor missing")?
            .to_string();

        let continuation = parse_body(&execute(
            &conn,
            "read_catalog_thread_page",
            json!({
                "projection": {"seq": 3, "gitSummaries": {}},
                "negotiation": negotiation,
                "cursor": cursor,
            }),
        )?)?;
        assert_eq!(continuation["threads"].as_array().map(Vec::len), Some(1));
        assert_eq!(continuation["nextCursor"], Value::Null);

        let inventory = json!({
            "declared": true,
            "mode": "inventory",
            "order": "manual",
            "limit": 2,
            "projectLimit": 1,
            "summaries": false,
            "caps": caps_value(),
        });
        let inventory_page = parse_body(&execute(
            &conn,
            "read_catalog_thread_page",
            json!({"projection": {"seq": 3, "gitSummaries": {}}, "negotiation": inventory}),
        )?)?;
        assert_eq!(inventory_page["inventoryFrontier"], json!("t3"));
        assert!(
            inventory_page["nextCursor"]
                .as_str()
                .is_some_and(|cursor| cursor.starts_with("ti1."))
        );

        let wrong_cursor = execute(
            &conn,
            "read_catalog_thread_page",
            json!({
                "projection": {"seq": 3, "gitSummaries": {}},
                "negotiation": inventory,
                "cursor": "pj1.abcd",
            }),
        )?;
        assert_eq!(
            wrong_cursor["$poracodeReadFailure"]["kind"],
            "catalog-cursor"
        );

        let overlay = execute(
            &conn,
            "read_catalog_thread_page",
            json!({
                "projection": {"seq": 3, "gitSummaries": {}, "pendingRemovalIds": ["t2"]},
                "negotiation": inventory,
            }),
        )?;
        let page = parse_body(&overlay)?;
        let rows = page["threads"].as_array().ok_or("no rows")?;
        let removed = rows.iter().find(|t| t["id"] == "t2").ok_or("no t2")?;
        assert_eq!(removed["archived"], true);
        assert_eq!(removed["archivedAt"], removed["updatedAt"]);
        Ok(())
    }

    /// Orders that `catalog_intents.rs` preserves: integers beyond 2^53,
    /// fractions between and beside them, and ties.
    const MIXED_ORDERS: &str = "(9007199254740993,'a'),(2.5,'b'),(2,'c'),(2.5,'d'),(3,'e'),
        (0.30000000000000004,'f'),(-1.5,'g'),(-9007199254740995,'h'),(2,'i'),(1e300,'j'),(5e-324,'k'),(0,'l')";

    fn seed_mixed_orders(conn: &Connection) -> Result<Vec<String>, String> {
        conn.execute_batch(&format!(
            "CREATE TEMP TABLE mixed(sort_order,id);INSERT INTO mixed VALUES {MIXED_ORDERS};
             INSERT INTO projects(id,name,location_kind,location_path,sort_order,created_at)
               SELECT id,id,'posix','/'||id,sort_order,'2026' FROM mixed;
             INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,sort_order,created_at,updated_at)
               SELECT id,'a',id,'claude','{{}}','inactive','none',sort_order,'2026','2026' FROM mixed;"
        ))
        .map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id FROM threads ORDER BY sort_order,id")
            .map_err(|e| e.to_string())?;
        stmt.query_map([], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())
    }

    /// Follow the cursors of one walk and return the ids in reply order.
    fn walk_ids(
        rows: &str,
        next: &str,
        mut read: impl FnMut(&Value) -> Result<Value, String>,
    ) -> Result<Vec<String>, String> {
        let (mut ids, mut cursor) = (Vec::new(), Value::Null);
        for _ in 0..50 {
            let page = read(&cursor)?;
            let list = page[rows].as_array().ok_or("rows missing")?;
            ids.extend(
                list.iter()
                    .filter_map(|row| row["id"].as_str().map(str::to_owned)),
            );
            cursor = page[next].clone();
            if cursor.is_null() {
                return Ok(ids);
            }
            // Released clients refuse a paint cursor whose `s` is not a safe integer.
            if let Some(text) = cursor
                .as_str()
                .filter(|c| c.starts_with("tp1.") || c.starts_with("pj1."))
            {
                let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(&text[4..])
                    .map_err(|e| e.to_string())?;
                let payload: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                assert!(
                    payload["s"].as_i64().is_some_and(|s| s.abs() < 1 << 53),
                    "{payload}"
                );
            }
        }
        Err("the walk does not end".into())
    }

    #[test]
    fn thread_pages_walk_mixed_integer_and_fractional_orders() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let expected = seed_mixed_orders(&conn)?;
        for op in ["read_threads_page", "read_legacy_thread_catalog"] {
            for limit in [1, 2, 5] {
                let ids = walk_ids("threads", "nextCursor", |cursor| {
                    execute(&conn, op, json!({"query":{"limit":limit,"cursor":cursor}}))
                })?;
                assert_eq!(ids, expected, "{op} {limit}");
            }
        }
        Ok(())
    }

    #[test]
    fn catalog_pages_walk_mixed_integer_and_fractional_orders() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let expected = seed_mixed_orders(&conn)?;
        let mut by_id = expected.clone();
        by_id.sort();
        for (mode, expected) in [("page", &expected), ("inventory", &by_id)] {
            for limit in [1, 2, 5] {
                let negotiation = json!({"mode":mode,"order":"manual","limit":limit,"projectLimit":limit,
                    "summaries":false,"caps":caps_value()});
                for (op, rows, next) in [
                    ("read_catalog_thread_page", "threads", "nextCursor"),
                    (
                        "read_catalog_project_page",
                        "projects",
                        "projectsNextCursor",
                    ),
                ] {
                    let ids = walk_ids(rows, next, |cursor| {
                        parse_body(&execute(
                            &conn,
                            op,
                            json!({"negotiation":negotiation,"projection":{},"cursor":cursor}),
                        )?)
                    })?;
                    assert_eq!(&ids, expected, "{op} {mode} {limit}");
                }
            }
        }
        Ok(())
    }

    #[test]
    fn catalog_shell_continues_after_fractional_orders() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let expected = seed_mixed_orders(&conn)?;
        let negotiation = json!({"mode":"page","order":"manual","limit":5,"projectLimit":5,
            "summaries":false,"caps":caps_value()});
        let shell = execute(
            &conn,
            "read_catalog_shell",
            json!({"negotiation":negotiation,"projection":{"seq":1,"gitSummaries":{}}}),
        )?;
        let shell: Value = serde_json::from_str(&format!(
            "{}}}",
            shell["jsonPrefix"].as_str().ok_or("prefix")?
        ))
        .map_err(|e| e.to_string())?;
        for (op, rows, shell_next, next) in [
            (
                "read_catalog_thread_page",
                "threads",
                "threadsNextCursor",
                "nextCursor",
            ),
            (
                "read_catalog_project_page",
                "projects",
                "projectsNextCursor",
                "projectsNextCursor",
            ),
        ] {
            let mut first = Some(json!({rows:shell[rows],next:shell[shell_next]}));
            let ids = walk_ids(rows, next, |cursor| match first.take() {
                Some(page) => Ok(page),
                None => parse_body(&execute(
                    &conn,
                    op,
                    json!({"negotiation":negotiation,"projection":{},"cursor":cursor}),
                )?),
            })?;
            assert_eq!(ids, expected, "{op}");
        }
        Ok(())
    }

    #[test]
    fn integer_orders_keep_the_released_cursor() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        seed_thread_with_order(&conn, "t2", 7)?;
        seed_thread_with_order(&conn, "t3", 8)?;
        let released = "tp1.eyJzIjo3LCJpIjoidDIifQ"; // {"s":7,"i":"t2"}
        let page = execute(&conn, "read_threads_page", json!({"query":{"limit":2}}))?;
        assert_eq!(page["nextCursor"], released);
        let rest = execute(
            &conn,
            "read_threads_page",
            json!({"query":{"limit":2,"cursor":released}}),
        )?;
        assert_eq!(rest["threads"][0]["id"], "t3");
        for (payload, valid) in [
            (r#"{"s":7,"i":"t2","k":"7.5"}"#, true),
            (r#"{"s":7,"i":"t2","k":"nan"}"#, false),
            (r#"{"s":7,"i":"t2","k":7.5}"#, false),
            (r#"{"s":7.5,"i":"t2"}"#, false),
        ] {
            let cursor = format!(
                "tp1.{}",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload)
            );
            let read = execute(
                &conn,
                "read_threads_page",
                json!({"query":{"limit":2,"cursor":cursor}}),
            );
            assert_eq!(read.is_ok(), valid, "{payload}");
        }
        Ok(())
    }

    #[test]
    fn catalog_project_page_pages_paint_cursor() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) \
             VALUES ('p2', 'P2', 'posix', '/tmp/p2', 1, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|error| error.to_string())?;
        let negotiation = json!({
            "declared": true,
            "mode": "page",
            "order": "manual",
            "limit": 1,
            "projectLimit": 1,
            "summaries": false,
            "caps": caps_value(),
        });
        let page = parse_body(&execute(
            &conn,
            "read_catalog_project_page",
            json!({"negotiation": negotiation}),
        )?)?;
        assert_eq!(page["projects"].as_array().map(Vec::len), Some(1));
        assert_eq!(page["reads"], json!("bounded-v1"));
        assert!(
            page["projectsNextCursor"]
                .as_str()
                .is_some_and(|cursor| cursor.starts_with("pj1."))
        );
        Ok(())
    }

    #[test]
    fn legacy_reservation_excludes_unselected_stream_tails() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for (id, pos) in [("old", 1), ("new", 2)] {
            insert_runtime_item(
                &conn,
                id,
                pos,
                "assistant_message",
                "completed",
                None,
                "{}",
                None,
            )?;
        }
        let measure = |limit: Option<i64>| {
            super::legacy_history_reservation(&conn, "t1", limit.is_some(), limit, false)
                .map_err(|e| e.message)
        };
        let base = measure(None)?;
        conn.execute("INSERT INTO thread_runtime_item_stream_chunks(thread_id,item_id,stream,seq,chars,text) VALUES ('t1','old','text',0,3,'abc'), ('t1','new','text',0,2,'é!')",[]).map_err(|e|e.to_string())?;
        assert_eq!(measure(Some(0))?, base);
        assert_eq!(measure(Some(1))?, base + 10);
        assert_eq!(measure(None)?, base + 20);
        Ok(())
    }

    #[test]
    fn catalog_shell_scoped_git_preserves_prefix_and_hash() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        seed_thread_with_order(&conn, "t2", 1)?;
        seed_thread_with_order(&conn, "t3", 2)?;
        let git: Map<String, Value> = serde_json::from_str(
            r#"{"t3":{"branch":"other"},"t2":{"branch":"dev"},"t1":{"branch":"main"}}"#,
        )
        .map_err(|error| error.to_string())?;
        let negotiation = json!({
            "mode": "page", "order": "manual", "limit": 2, "projectLimit": 10,
            "summaries": true, "caps": caps_value()
        });
        let params = json!({"projection": {"seq": 3, "snapshotEpoch": "epoch", "gitSummaries": git},
            "negotiation": negotiation});
        let expected = op_read_catalog_shell(&conn, &params).map_err(|error| error.message)?;
        let scoped = read_catalog_shell_with_git(
            &conn,
            &params,
            Some(&|ids| {
                assert_eq!(ids, &["t1", "t2"]);
                let mut selected = Map::new();
                for (id, value) in &git {
                    if ids.contains(&id.as_str()) {
                        selected.insert(id.clone(), value.clone());
                    }
                }
                Value::Object(selected)
            }),
        )
        .map_err(|error| error.message)?;
        assert_eq!(scoped, expected);
        assert!(
            scoped["jsonPrefix"]
                .as_str()
                .is_some_and(|s| s.contains(r#""t2":{"branch":"dev"},"t1":"#))
        );
        Ok(())
    }

    #[test]
    fn catalog_shell_page_returns_prefix_hash_and_rejects_malformed_overlay() -> Result<(), String>
    {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let negotiation = json!({
            "declared": true,
            "mode": "page",
            "order": "manual",
            "limit": 10,
            "projectLimit": 10,
            "summaries": true,
            "caps": caps_value(),
        });
        let projection = json!({"seq": 9, "snapshotEpoch": "epoch-1", "gitSummaries": {},
            "sessionConfigEntries":{"t1":{"agentKind":"claude","options":[]}},
            "pendingInterruptedTurns":{"t1":{"agentKind":"codex","interruptedTurn":{"stale":true}}},
            "pendingThreadActivities":{"t1":{"status":"running","attention":"none","updatedAt":"2026-02-01T00:00:00.000Z"}},
            "pendingRemovalIds":["t1"],
        });
        let body = execute(
            &conn,
            "read_catalog_shell",
            json!({"projection": projection, "negotiation": negotiation}),
        )?;
        let prefix = body["jsonPrefix"].as_str().ok_or("jsonPrefix missing")?;
        assert!(
            body["contentHash"]
                .as_str()
                .is_some_and(|hash| !hash.is_empty())
        );
        let stamped = format!("{prefix},\"updatedAt\":\"1970-01-01T00:00:00.000Z\"}}\n");
        let snapshot: Value =
            serde_json::from_str(stamped.trim_end()).map_err(|e| e.to_string())?;
        let thread = &snapshot["threads"][0];
        assert_eq!(thread["status"], "running");
        assert_eq!(thread["updatedAt"], "2026-02-01T00:00:00.000Z");
        assert_eq!(thread["archivedAt"], "2026-01-01T00:00:00.000Z");
        assert_eq!(thread["sessionConfigOptions"], json!([]));
        assert!(thread.get("interruptedTurn").is_none());
        assert_eq!(snapshot["snapshotSeq"], json!(9));
        assert_eq!(snapshot["snapshotEpoch"], json!("epoch-1"));
        assert_eq!(snapshot["reads"], json!("bounded-v1"));
        assert_eq!(snapshot["threads"].as_array().map(Vec::len), Some(1));
        assert_eq!(snapshot["threadsNextCursor"], Value::Null);
        assert_eq!(snapshot["projectsNextCursor"], Value::Null);

        let overlay = execute(
            &conn,
            "read_catalog_shell",
            json!({
                "projection": {
                    "seq": 9,
                    "gitSummaries": {},
                    "pendingThreadActivities": {"t1": {"kind": "thinking"}},
                },
                "negotiation": negotiation,
            }),
        );
        assert!(overlay.is_err());
        Ok(())
    }

    #[test]
    fn project_icon_cache_attaches_data_urls_across_all_project_reads_and_respects_exclusions()
    -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let svg_url = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
        let png_url = "data:image/png;base64,iVBORw0KGgo=";
        let wsl_unc_url = "data:image/png;base64,AAAA";
        let wsl_drvfs_url = "data:image/webp;base64,UklGRg==";

        let insert_posix = |id: &str, path: &str, icon: Option<&str>, order: i64| {
            conn.execute(
                "INSERT INTO projects (id, name, icon, location_kind, location_path, sort_order, created_at) \
                 VALUES (?, ?, ?, 'posix', ?, ?, '2026-01-01T00:00:00.000Z')",
                params![id, id, icon, path, order],
            )
            .map_err(|e| e.to_string())
        };
        insert_posix("p_auto", "/repo/auto", None, 0)?;
        conn.execute(
            "INSERT INTO projects (id, name, icon, location_kind, location_path, sort_order, created_at) \
             VALUES ('p_file', 'p_file', 'file:assets/icon.png', 'windows', 'C:\\repo\\win', 1, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO projects (id, name, icon, location_kind, location_distro, location_linux_path, location_unc_path, sort_order, created_at) \
             VALUES ('p_wsl_unc', 'p_wsl_unc', 'auto', 'wsl', 'Ubuntu', '/home/u/repo', '\\\\wsl.localhost\\Ubuntu\\home\\u\\repo', 2, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO projects (id, name, icon, location_kind, location_distro, location_linux_path, location_unc_path, sort_order, created_at) \
             VALUES ('p_wsl_drvfs', 'p_wsl_drvfs', NULL, 'wsl', 'Ubuntu', '/mnt/c/Users/me/repo', '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\me\\repo', 3, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        insert_posix("p_none", "/repo/none", Some("none"), 4)?;
        insert_posix("p_lucide", "/repo/lucide", Some("lucide:rocket:blue"), 5)?;
        insert_posix("p_stale", "/repo/new", None, 6)?;
        insert_posix("__lightcode_home__", "/home/u", None, 7)?;
        insert_posix("p_unsafe", "/repo/unsafe", None, 8)?;
        insert_posix("p_null", "/repo/null", None, 9)?;

        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
             sort_order, created_at, updated_at) \
             VALUES ('t_auto', 'p_auto', 'T', 'claude', '{}', 'idle', 'none', 0, \
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let cache = json!({
            "version": 1,
            "entries": {
                "p_auto": { "key": "/repo/auto|auto", "dataUrl": svg_url, "discoveryVersion": 1 },
                "p_file": { "key": "C:\\repo\\win|file:assets/icon.png", "dataUrl": png_url, "discoveryVersion": 1 },
                "p_wsl_unc": { "key": "\\\\wsl.localhost\\Ubuntu\\home\\u\\repo|auto", "dataUrl": wsl_unc_url, "discoveryVersion": 1 },
                "p_wsl_drvfs": { "key": "C:\\Users\\me\\repo|auto", "dataUrl": wsl_drvfs_url, "discoveryVersion": 1 },
                "p_none": { "key": "/repo/none|auto", "dataUrl": svg_url, "discoveryVersion": 1 },
                "p_lucide": { "key": "/repo/lucide|auto", "dataUrl": svg_url, "discoveryVersion": 1 },
                "p_stale": { "key": "/repo/old|auto", "dataUrl": svg_url, "discoveryVersion": 1 },
                "__lightcode_home__": { "key": "/home/u|auto", "dataUrl": svg_url, "discoveryVersion": 1 },
                "p_unsafe": { "key": "/repo/unsafe|auto", "dataUrl": "javascript:alert(1)", "discoveryVersion": 1 },
                "p_null": { "key": "/repo/null|auto", "dataUrl": Value::Null, "discoveryVersion": 1 },
            }
        });
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES (?, ?)",
            params![PROJECT_ICON_CACHE_KEY, cache.to_string()],
        )
        .map_err(|e| e.to_string())?;

        let assert_projects = |projects: &[Value]| -> Result<(), String> {
            let by_id: HashMap<&str, &Value> = projects
                .iter()
                .filter_map(|p| Some((p.get("id")?.as_str()?, p)))
                .collect();
            assert_eq!(by_id["p_auto"]["iconDataUrl"], json!(svg_url));
            assert_eq!(
                object_keys(by_id["p_auto"])?,
                vec!["id", "name", "iconDataUrl", "location", "createdAt"]
            );
            assert_eq!(by_id["p_file"]["iconDataUrl"], json!(png_url));
            assert_eq!(
                object_keys(by_id["p_file"])?,
                vec!["id", "name", "icon", "iconDataUrl", "location", "createdAt"]
            );
            assert_eq!(by_id["p_wsl_unc"]["iconDataUrl"], json!(wsl_unc_url));
            assert_eq!(by_id["p_wsl_drvfs"]["iconDataUrl"], json!(wsl_drvfs_url));
            for omitted in [
                "p_none",
                "p_lucide",
                "p_stale",
                "__lightcode_home__",
                "p_unsafe",
                "p_null",
            ] {
                assert!(
                    by_id[omitted].get("iconDataUrl").is_none(),
                    "expected {omitted} to omit iconDataUrl"
                );
            }
            Ok(())
        };

        let direct = read_op(&conn, "read_projects", json!({}))?;
        assert_projects(direct.as_array().ok_or("projects array missing")?)?;

        let legacy = read_op(
            &conn,
            "read_legacy_shell_catalog",
            json!({"query": {"threadListLimit": 10}}),
        )?;
        assert_projects(
            legacy["projects"]
                .as_array()
                .ok_or("legacy projects missing")?,
        )?;

        for mode in ["page", "inventory"] {
            let project_page = parse_body(&execute(
                &conn,
                "read_catalog_project_page",
                json!({"negotiation": {
                    "declared": true,
                    "mode": mode,
                    "order": "manual",
                    "limit": 20,
                    "projectLimit": 20,
                    "summaries": false,
                    "caps": caps_value(),
                }}),
            )?)?;
            assert_projects(
                project_page["projects"]
                    .as_array()
                    .ok_or("catalog project page missing projects")?,
            )?;
        }

        let shell = execute(
            &conn,
            "read_catalog_shell",
            json!({
                "projection": {"seq": 1, "snapshotEpoch": "e1", "gitSummaries": {}},
                "negotiation": {
                    "declared": true,
                    "mode": "page",
                    "order": "manual",
                    "limit": 20,
                    "projectLimit": 20,
                    "summaries": true,
                    "caps": caps_value(),
                },
            }),
        )?;
        let prefix = shell["jsonPrefix"].as_str().ok_or("jsonPrefix missing")?;
        let stamped: Value = serde_json::from_str(&format!(
            "{prefix},\"updatedAt\":\"1970-01-01T00:00:00.000Z\"}}"
        ))
        .map_err(|e| e.to_string())?;
        assert_projects(
            stamped["projects"]
                .as_array()
                .ok_or("shell projects missing")?,
        )?;
        Ok(())
    }

    #[test]
    fn project_icon_cache_ignores_unknown_version_malformed_and_oversized_entries()
    -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) \
             VALUES ('p1', 'P1', 'posix', '/repo/p1', 0, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let future_cache = json!({
            "version": 2,
            "entries": {
                "p1": { "key": "/repo/p1|auto", "dataUrl": "data:image/png;base64,iVBORw0KGgo=", "discoveryVersion": 2 }
            }
        });
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES (?, ?)",
            params![PROJECT_ICON_CACHE_KEY, future_cache.to_string()],
        )
        .map_err(|e| e.to_string())?;
        let projects = read_op(&conn, "read_projects", json!({}))?;
        assert!(projects[0].get("iconDataUrl").is_none());

        conn.execute(
            "UPDATE app_state SET value = 'not-json' WHERE key = ?",
            params![PROJECT_ICON_CACHE_KEY],
        )
        .map_err(|e| e.to_string())?;
        let projects = read_op(&conn, "read_projects", json!({}))?;
        assert!(projects[0].get("iconDataUrl").is_none());

        let oversized_url = format!(
            "data:image/png;base64,{}",
            "A".repeat(MAX_PROJECT_ICON_DATA_URL_BYTES)
        );
        let oversized_cache = json!({
            "version": 1,
            "entries": {
                "p1": { "key": "/repo/p1|auto", "dataUrl": oversized_url, "discoveryVersion": 1 }
            }
        });
        conn.execute(
            "UPDATE app_state SET value = ? WHERE key = ?",
            params![oversized_cache.to_string(), PROJECT_ICON_CACHE_KEY],
        )
        .map_err(|e| e.to_string())?;
        let projects = read_op(&conn, "read_projects", json!({}))?;
        assert!(projects[0].get("iconDataUrl").is_none());
        Ok(())
    }

    #[test]
    fn catalog_project_phase1_counts_cached_icon_bytes_for_packing() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        for (id, order) in [("p1", 0), ("p2", 1)] {
            conn.execute(
                "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) \
                 VALUES (?, ?, 'posix', ?, ?, '2026-01-01T00:00:00.000Z')",
                params![id, id, format!("/repo/{id}"), order],
            )
            .map_err(|e| e.to_string())?;
        }
        let icon_url = format!("data:image/png;base64,{}", "A".repeat(20_000));
        let cache = json!({
            "version": 1,
            "entries": {
                "p1": { "key": "/repo/p1|auto", "dataUrl": icon_url, "discoveryVersion": 1 },
                "p2": { "key": "/repo/p2|auto", "dataUrl": icon_url, "discoveryVersion": 1 },
            }
        });
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES (?, ?)",
            params![PROJECT_ICON_CACHE_KEY, cache.to_string()],
        )
        .map_err(|e| e.to_string())?;

        let page = parse_body(&execute(
            &conn,
            "read_catalog_project_page",
            json!({"negotiation": {
                "declared": true,
                "mode": "page",
                "order": "manual",
                "limit": 10,
                "projectLimit": 10,
                "summaries": false,
                "caps": {
                    "maxWireBytes": 1_000_000,
                    "maxDecodeBytes": 2_000_000,
                    "softPackWireBytes": 25_000,
                },
            }}),
        )?)?;
        let projects = page["projects"].as_array().ok_or("projects missing")?;
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0]["id"], json!("p1"));
        assert!(
            page["projectsNextCursor"]
                .as_str()
                .is_some_and(|cursor| cursor.starts_with("pj1."))
        );
        Ok(())
    }

    #[test]
    fn catalog_thread_phase1_ignores_colliding_project_icon_cache_entries() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) \
             VALUES ('p1', 'P1', 'posix', '/repo/p1', 0, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        for (id, order) in [("shared-id", 0), ("t2", 1)] {
            conn.execute(
                "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
                 sort_order, created_at, updated_at) \
                 VALUES (?, 'p1', ?, 'claude', '{}', 'idle', 'none', ?, \
                 '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                params![id, id, order],
            )
            .map_err(|e| e.to_string())?;
        }
        let icon_url = format!("data:image/png;base64,{}", "A".repeat(20_000));
        let cache = json!({
            "version": 1,
            "entries": {
                "shared-id": { "key": "/repo/shared|auto", "dataUrl": icon_url, "discoveryVersion": 1 },
            }
        });
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES (?, ?)",
            params![PROJECT_ICON_CACHE_KEY, cache.to_string()],
        )
        .map_err(|e| e.to_string())?;

        let page = parse_body(&execute(
            &conn,
            "read_catalog_thread_page",
            json!({
                "projection": {"seq": 2, "gitSummaries": {}},
                "negotiation": {
                    "declared": true,
                    "mode": "page",
                    "order": "manual",
                    "limit": 10,
                    "projectLimit": 10,
                    "summaries": false,
                    "caps": {
                        "maxWireBytes": 1_000_000,
                        "maxDecodeBytes": 2_000_000,
                        "softPackWireBytes": 20_000,
                    },
                },
            }),
        )?)?;
        let threads = page["threads"].as_array().ok_or("threads missing")?;
        assert_eq!(threads.len(), 2);
        assert!(page["nextCursor"].is_null());
        Ok(())
    }

    #[test]
    fn completed_turn_page_paginates_with_exact_cursor() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        for idx in 0..5 {
            insert_completed_turn(&conn, idx, &format!("s{idx}"), &format!("e{idx}"))?;
        }
        let caps = caps_value();
        let first = parse_body(&execute(
            &conn,
            "read_completed_turn_page",
            json!({"input": {"threadId": "t1", "limit": 2, "caps": caps}}),
        )?)?;
        assert_eq!(first["reads"], json!("bounded-v1"));
        let turns = first["turns"].as_array().ok_or("turns missing")?;
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0]["startedAt"], json!("s3"));
        assert_eq!(turns[1]["startedAt"], json!("s4"));
        let cursor = first["completedTurnsNextCursor"]
            .as_str()
            .ok_or("turn cursor missing")?;
        assert!(cursor.starts_with("ct1."));

        let second = parse_body(&execute(
            &conn,
            "read_completed_turn_page",
            json!({"input": {
                "threadId": "t1",
                "cursorIdx": 3,
                "limit": 2,
                "caps": caps,
            }}),
        )?)?;
        assert_eq!(second["turns"].as_array().map(Vec::len), Some(2));
        let third = parse_body(&execute(
            &conn,
            "read_completed_turn_page",
            json!({"input": {
                "threadId": "t1",
                "cursorIdx": 1,
                "limit": 2,
                "caps": caps,
            }}),
        )?)?;
        assert_eq!(third["turns"].as_array().map(Vec::len), Some(1));
        assert_eq!(third["completedTurnsNextCursor"], Value::Null);

        let missing = execute(
            &conn,
            "read_completed_turn_page",
            json!({"input": {"threadId": "missing", "limit": 2, "caps": caps}}),
        )?;
        assert_eq!(missing["$poracodeReadFailure"]["code"], "thread_not_found");
        Ok(())
    }

    #[test]
    fn bounded_snapshot_empty_thread_returns_control_plane() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_completed_turn(&conn, 0, "s0", "e0")?;
        conn.execute(
            "INSERT INTO thread_context_usage (thread_id, usage) VALUES ('t1', '{\"usedTokens\":12}')",
            [],
        )
        .map_err(|error| error.to_string())?;
        let snapshot = execute(
            &conn,
            "read_bounded_snapshot",
            json!({"threadId": "t1", "input": {
                "compactDetails": false,
                "includeTerminalScrollback": true,
                "completedTurnsLimit": 10,
                "targetTimelineEntryCount": 40,
                "caps": caps_value(),
            }}),
        )?;
        assert_eq!(snapshot["keptMeta"], json!([]));
        assert_eq!(snapshot["projectedDesc"], json!([]));
        assert_eq!(snapshot["itemsOmitted"], json!(false));
        assert_eq!(snapshot["turnsMeta"].as_array().map(Vec::len), Some(1));
        assert_eq!(snapshot["turnsMeta"][0]["idx"], json!(0));
        assert_eq!(snapshot["turnsOmitted"], json!(false));
        assert_eq!(snapshot["goal"], Value::Null);
        assert_eq!(snapshot["contextUsage"]["usedTokens"], json!(12));
        assert_eq!(snapshot["terminalScrollback"], json!(""));

        insert_item(&conn, "u1", 1, "user_message", Some("{}"), "{}")?;
        let scrollback = "terminal output ".repeat(12_000);
        conn.execute(
            "INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length) VALUES ('t1', ?, ?)",
            params![scrollback, scrollback.len() as i64],
        )
        .map_err(|error| error.to_string())?;
        let with_items = execute(
            &conn,
            "read_bounded_snapshot",
            json!({"threadId": "t1", "input": {
                "compactDetails": false,
                "includeTerminalScrollback": true,
                "completedTurnsLimit": 10,
                "targetTimelineEntryCount": 40,
                "caps": caps_value(),
            }}),
        )?;
        assert_eq!(with_items["projectedDesc"][0]["id"], "u1");
        assert_eq!(with_items["keptMeta"][0]["position"], 1);
        assert_eq!(with_items["newestCandidatePosition"], 1);
        assert_eq!(with_items["itemsOmitted"], false);
        assert_eq!(
            with_items["terminalScrollback"].as_str(),
            Some(scrollback.as_str())
        );
        Ok(())
    }

    #[test]
    fn bounded_history_classifies_parents_outside_the_selected_window() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        insert_item(
            &conn,
            "group",
            0,
            "tool_call",
            Some(r#"{"name":"tool"}"#),
            "{}",
        )?;
        insert_item(
            &conn,
            "parent",
            1,
            "tool_call",
            Some(r#"{"name":"tool"}"#),
            "{}",
        )?;
        insert_item(&conn, "child", 2, "assistant_message", None, "{}")?;
        conn.execute_batch(
            "UPDATE thread_runtime_items SET parent_item_id='parent' WHERE item_id='child';
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
             INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,parent_item_id)
             SELECT 't1','other-'||i,10+i,'assistant_message','completed','unrelated-'||i FROM n;",
        )
        .map_err(|e| e.to_string())?;
        let read = || {
            execute(
                &conn,
                "read_bounded_history_items",
                json!({
                    "input": {"threadId": "t1", "limit": 1, "beforePosition": 2},
                    "caps": caps_value(),
                }),
            )
            .and_then(|body| parse_body(&body))
        };
        let page = read()?;
        assert_eq!(page["items"].as_array().map(Vec::len), Some(1));
        assert_eq!(page["items"][0]["id"], "parent");
        assert_eq!(page["nextCursor"], 1);
        conn.execute(
            "UPDATE thread_runtime_items SET parent_item_id=NULL WHERE item_id='child'",
            [],
        )
        .map_err(|e| e.to_string())?;
        let page = read()?;
        assert_eq!(page["items"].as_array().map(Vec::len), Some(2));
        assert!(page["nextCursor"].is_null());
        Ok(())
    }

    #[test]
    fn bounded_history_items_empty_window_builds_page() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        seed_thread(&conn)?;
        let body = execute(
            &conn,
            "read_bounded_history_items",
            json!({
                "input": {"threadId": "t1", "limit": 20},
                "caps": caps_value(),
                "compactDetails": true,
                "runtimeNotice": {"kind": "compacting"},
            }),
        )?;
        let page = parse_body(&body)?;
        assert_eq!(page["reads"], json!("bounded-v1"));
        assert_eq!(page["historyProjection"], json!("details-v1"));
        assert_eq!(page["items"], json!([]));
        assert_eq!(page["nextCursor"], Value::Null);
        assert_eq!(page["runtimeNotice"]["kind"], json!("compacting"));

        insert_item(&conn, "u1", 0, "user_message", Some("{}"), "{}")?;
        let with_items = execute(
            &conn,
            "read_bounded_history_items",
            json!({
                "input": {"threadId": "t1", "limit": 20},
                "caps": caps_value(),
                "compactDetails": true,
            }),
        )?;
        let nonempty = parse_body(&with_items)?;
        assert_eq!(nonempty["items"][0]["id"], "u1");
        assert_eq!(nonempty["items"][0]["streams"], json!({}));
        assert!(nonempty["nextCursor"].is_null());

        let missing = execute(
            &conn,
            "read_bounded_history_items",
            json!({
                "input": {"threadId": "missing", "limit": 20},
                "caps": caps_value(),
                "compactDetails": false,
            }),
        )?;
        assert_eq!(missing["$poracodeReadFailure"]["code"], "thread_not_found");
        Ok(())
    }

    #[test]
    fn catalog_project_phase1_and_summaries_preserve_bounds_and_ignore_private_json()
    -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let empty = execute(
            &conn,
            "read_catalog_project_phase1",
            json!({"query": {"mode": "inventory", "limit": 10}}),
        )?;
        assert_eq!(empty, json!({"rows": [], "moreBeyondWindow": false}));

        for (id, sort_order) in [("p2", 2), ("p1", 1)] {
            conn.execute(
                "INSERT INTO projects (id, name, location_kind, location_path, sort_order, \
                 disabled, created_at, mcp_servers, scripts, last_draft_config, gh_account) \
                 VALUES (?1, ?2, 'posix', ?3, ?4, ?5, '2026-01-01T00:00:00.000Z', \
                 'invalid-json', 'invalid-scripts', 'invalid-draft', 'invalid-gh')",
                params![
                    id,
                    format!("Project {id}"),
                    format!("/tmp/{id}"),
                    sort_order,
                    i64::from(id == "p1")
                ],
            )
            .map_err(|error| error.to_string())?;
        }

        let page = execute(
            &conn,
            "read_catalog_project_phase1",
            json!({"query": {"mode": "page", "limit": 1}}),
        )?;
        assert_eq!(page["moreBeyondWindow"], true);
        assert_eq!(page["rows"][0]["id"], "p1");
        assert!(page.get("frontier").is_none());

        let inventory = execute(
            &conn,
            "read_catalog_project_phase1",
            json!({"query": {"mode": "inventory", "limit": 1}}),
        )?;
        assert_eq!(inventory["moreBeyondWindow"], true);
        assert_eq!(inventory["rows"][0]["id"], "p1");
        assert_eq!(inventory["frontier"], "p2");

        let bad_cursor = execute(
            &conn,
            "read_catalog_project_phase1",
            json!({"query": {"mode": "inventory", "limit": 1, "cursor": "bad"}}),
        )?;
        assert_eq!(bad_cursor["$poracodeReadFailure"]["kind"], "catalog-cursor");
        assert_eq!(bad_cursor["$poracodeReadFailure"]["resource"], "project");

        let summaries = execute(
            &conn,
            "read_catalog_project_summaries",
            json!({"ids": ["p2", "missing", "p1", "p2"]}),
        )?;
        assert_eq!(
            summaries,
            json!([
                {
                    "id": "p2",
                    "name": "Project p2",
                    "location": {"kind": "posix", "path": "/tmp/p2"},
                    "disabled": false,
                    "createdAt": "2026-01-01T00:00:00.000Z"
                },
                {
                    "id": "p1",
                    "name": "Project p1",
                    "location": {"kind": "posix", "path": "/tmp/p1"},
                    "disabled": true,
                    "createdAt": "2026-01-01T00:00:00.000Z"
                },
                {
                    "id": "p2",
                    "name": "Project p2",
                    "location": {"kind": "posix", "path": "/tmp/p2"},
                    "disabled": false,
                    "createdAt": "2026-01-01T00:00:00.000Z"
                }
            ])
        );
        assert_eq!(
            execute(&conn, "read_catalog_project_summaries", json!({"ids": []}))?,
            json!([])
        );
        Ok(())
    }

    #[test]
    fn project_icon_cache_hydrates_reads_and_catalog_wire_bounds() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, sort_order, created_at) \
             VALUES ('p1', 'Auto', 'posix', '/tmp/p1', 1, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO projects (id, name, icon, location_kind, location_path, sort_order, created_at) \
             VALUES ('p2', 'None', 'none', 'posix', '/tmp/p2', 2, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO projects (id, name, icon, location_kind, location_linux_path, location_unc_path, sort_order, created_at) \
             VALUES ('p3', 'DrvFs', 'file:assets/icon.png', 'wsl', '/mnt/c/Users/me/repo', '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\me\\repo', 3, '2026-01-01T00:00:00.000Z')",
            [],
        )
        .map_err(|e| e.to_string())?;

        let before_phase1 = execute(
            &conn,
            "read_catalog_project_phase1",
            json!({"query": {"mode": "page", "limit": 10}}),
        )?;

        let png_url = "data:image/png;base64,iVBORw0KGgo=";
        let svg_url = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
        conn.execute(
            "INSERT INTO app_state (key, value) VALUES (?1, ?2)",
            params![
                PROJECT_ICON_CACHE_KEY,
                json!({
                    "version": 1,
                    "entries": {
                        "p1": { "key": "/tmp/p1|auto", "dataUrl": png_url, "discoveryVersion": 1 },
                        "p2": { "key": "/tmp/p2|auto", "dataUrl": png_url, "discoveryVersion": 1 },
                        "p3": { "key": "C:\\Users\\me\\repo|file:assets/icon.png", "dataUrl": svg_url, "discoveryVersion": 1 }
                    }
                })
                .to_string()
            ],
        )
        .map_err(|e| e.to_string())?;

        let after_phase1 = execute(
            &conn,
            "read_catalog_project_phase1",
            json!({"query": {"mode": "page", "limit": 10}}),
        )?;
        assert_eq!(
            after_phase1["rows"][0]["boundWireBytes"]
                .as_i64()
                .ok_or("missing after p1 boundWireBytes")?,
            before_phase1["rows"][0]["boundWireBytes"]
                .as_i64()
                .ok_or("missing before p1 boundWireBytes")?
                + (png_url.len() + 24) as i64
        );
        // `p2` has explicit `icon = "none"`, so its cached entry is ignored.
        assert_eq!(
            after_phase1["rows"][1]["boundWireBytes"],
            before_phase1["rows"][1]["boundWireBytes"]
        );
        assert_eq!(
            after_phase1["rows"][2]["boundWireBytes"]
                .as_i64()
                .ok_or("missing after p3 boundWireBytes")?,
            before_phase1["rows"][2]["boundWireBytes"]
                .as_i64()
                .ok_or("missing before p3 boundWireBytes")?
                + (svg_url.len() + 24) as i64
        );

        let projects = execute(&conn, "read_projects", json!({}))?;
        assert_eq!(projects[0]["iconDataUrl"], png_url);
        assert!(projects[1].get("iconDataUrl").is_none());
        assert_eq!(projects[2]["iconDataUrl"], svg_url);

        let single_p1 = execute(&conn, "read_project", json!({"id": "p1"}))?;
        assert_eq!(single_p1["iconDataUrl"], png_url);
        let single_p2 = execute(&conn, "read_project", json!({"id": "p2"}))?;
        assert!(single_p2.get("iconDataUrl").is_none());
        let single_p3 = execute(&conn, "read_project", json!({"id": "p3"}))?;
        assert_eq!(single_p3["iconDataUrl"], svg_url);

        let page = parse_body(&execute(
            &conn,
            "read_catalog_project_page",
            json!({
                "negotiation": {
                    "declared": true,
                    "mode": "page",
                    "order": "manual",
                    "limit": 10,
                    "projectLimit": 10,
                    "summaries": false,
                    "caps": caps_value(),
                }
            }),
        )?)?;
        assert_eq!(page["projects"][0]["iconDataUrl"], png_url);
        assert!(page["projects"][1].get("iconDataUrl").is_none());
        assert_eq!(page["projects"][2]["iconDataUrl"], svg_url);

        let shell_body = execute(
            &conn,
            "read_catalog_shell",
            json!({
                "projection": { "seq": 1, "gitSummaries": {} },
                "negotiation": {
                    "declared": true,
                    "mode": "page",
                    "order": "manual",
                    "limit": 10,
                    "projectLimit": 10,
                    "summaries": false,
                    "caps": caps_value(),
                }
            }),
        )?;
        let prefix = shell_body["jsonPrefix"]
            .as_str()
            .ok_or("jsonPrefix missing")?;
        let shell_json: Value = serde_json::from_str(&format!(
            "{prefix},\"updatedAt\":\"1970-01-01T00:00:00.000Z\"}}\n"
        ))
        .map_err(|e| e.to_string())?;
        assert_eq!(shell_json["projects"][0]["iconDataUrl"], png_url);
        assert!(shell_json["projects"][1].get("iconDataUrl").is_none());
        assert_eq!(shell_json["projects"][2]["iconDataUrl"], svg_url);

        let legacy = execute(&conn, "read_legacy_shell_catalog", json!({}))?;
        assert_eq!(legacy["projects"][0]["iconDataUrl"], png_url);
        assert!(legacy["projects"][1].get("iconDataUrl").is_none());
        assert_eq!(legacy["projects"][2]["iconDataUrl"], svg_url);

        // Strict HostProjectSummary omits iconDataUrl.
        let summaries = execute(
            &conn,
            "read_catalog_project_summaries",
            json!({"ids": ["p1", "p3"]}),
        )?;
        assert!(summaries[0].get("iconDataUrl").is_none());
        assert!(summaries[1].get("iconDataUrl").is_none());
        Ok(())
    }

    #[test]
    fn legacy_config_mode_is_omitted_without_touching_approval_policy() -> Result<(), String> {
        let conn = migrated_memory_db()?;
        let legacy_project_draft = r#"{"agentKind":"antigravity","model":"gemini-3.5-pro","mode":"auto","approvalPolicy":"auto"}"#;
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, last_draft_config, sort_order, created_at) \
             VALUES ('p1', 'Proj', 'posix', '/tmp/p1', ?, 0, '2026-01-01T00:00:00.000Z')",
            [legacy_project_draft],
        )
        .map_err(|e| e.to_string())?;
        let legacy_thread_cfg =
            r#"{"model":"gemini-3.5-pro","mode":"auto","approvalPolicy":"auto"}"#;
        let normal_thread_cfg = r#"{"model":"sonnet","mode":"plan","approvalPolicy":"default"}"#;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
             archived, done, starred, presentation_mode, sort_order, created_at, updated_at) \
             VALUES ('t-legacy', 'p1', 'Legacy AGY', 'antigravity', ?, 'idle', 'none', \
             0, 0, 0, 'gui', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [legacy_thread_cfg],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, \
             archived, done, starred, presentation_mode, sort_order, created_at, updated_at) \
             VALUES ('t-normal', 'p1', 'Normal', 'claude', ?, 'idle', 'none', \
             0, 0, 0, 'gui', 1, '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z')",
            [normal_thread_cfg],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO scheduled_tasks (id, name, prompt, agent_kind, config, recurrence, \
             enabled, iteration_count, created_at, updated_at) \
             VALUES ('s1', 'Sched', 'run', 'antigravity', ?, \
             '{\"kind\":\"interval\",\"interval\":1,\"unit\":\"hours\"}', 1, 0, \
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [legacy_thread_cfg],
        )
        .map_err(|e| e.to_string())?;

        let check_threads = |threads: &[Value]| -> Result<(), String> {
            assert_eq!(threads.len(), 2);
            let legacy = threads
                .iter()
                .find(|t| t["id"] == "t-legacy")
                .ok_or("missing t-legacy")?;
            assert!(legacy["config"].get("mode").is_none());
            assert_eq!(legacy["config"]["approvalPolicy"], json!("auto"));
            assert_eq!(legacy["config"]["model"], json!("gemini-3.5-pro"));
            let normal = threads
                .iter()
                .find(|t| t["id"] == "t-normal")
                .ok_or("missing t-normal")?;
            assert_eq!(normal["config"]["mode"], json!("plan"));
            assert_eq!(normal["config"]["approvalPolicy"], json!("default"));
            Ok(())
        };

        let page = parse_body(&execute(
            &conn,
            "read_catalog_thread_page",
            json!({
                "projection": {},
                "negotiation": {
                    "declared": true,
                    "mode": "page",
                    "order": "manual",
                    "limit": 10,
                    "summaries": false,
                    "caps": caps_value(),
                }
            }),
        )?)?;
        check_threads(page["threads"].as_array().ok_or("threads array")?)?;

        let shell_body = execute(
            &conn,
            "read_catalog_shell",
            json!({
                "projection": { "seq": 1, "gitSummaries": {} },
                "negotiation": {
                    "declared": true,
                    "mode": "page",
                    "order": "manual",
                    "limit": 10,
                    "projectLimit": 10,
                    "summaries": false,
                    "caps": caps_value(),
                }
            }),
        )?;
        let prefix = shell_body["jsonPrefix"]
            .as_str()
            .ok_or("jsonPrefix missing")?;
        let shell_json: Value = serde_json::from_str(&format!(
            "{prefix},\"updatedAt\":\"1970-01-01T00:00:00.000Z\"}}\n"
        ))
        .map_err(|e| e.to_string())?;
        check_threads(shell_json["threads"].as_array().ok_or("shell threads")?)?;
        assert!(
            shell_json["projects"][0]["lastDraftConfig"]
                .get("mode")
                .is_none()
        );
        assert_eq!(
            shell_json["projects"][0]["lastDraftConfig"]["approvalPolicy"],
            json!("auto")
        );

        let legacy_catalog = execute(
            &conn,
            "read_legacy_thread_catalog",
            json!({"query": {"limit": 10}}),
        )?;
        check_threads(
            legacy_catalog["threads"]
                .as_array()
                .ok_or("legacy threads")?,
        )?;

        let single = execute(&conn, "read_thread", json!({"id": "t-legacy"}))?;
        assert!(single["config"].get("mode").is_none());
        assert_eq!(single["config"]["approvalPolicy"], json!("auto"));

        let schedules = execute(&conn, "read_schedules", json!({}))?;
        assert!(schedules[0]["config"].get("mode").is_none());
        assert_eq!(schedules[0]["config"]["approvalPolicy"], json!("auto"));
        Ok(())
    }
}
