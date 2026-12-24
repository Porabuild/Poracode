//! Bounded thread history reads.

use super::*;
use crate::http_v3::stable_updated_at;

pub(super) const HISTORY_RESUME_REPLAY_MAX_WIRE_BYTES: usize = 1024 * 1024;

pub(super) fn history_projection(
    req: &V3Request<'_>,
    detail: bool,
) -> Result<(bool, bool), V3Response> {
    let reads = req.query_param("reads");
    let projection = req.query_param("projection");
    let defer = req.query_param("deferBodies");
    if projection.is_some_and(|p| p != "details-v1")
        || (projection.is_some() && !detail && reads != Some(REMOTE_BOUNDED_READS_DECLARATION))
    {
        return Err(V3Response::error(
            400,
            "invalid_history_projection",
            "Compact history requires bounded reads.",
        ));
    }
    if defer.is_some_and(|d| d != "file_change") || (defer.is_some() && projection.is_none()) {
        return Err(V3Response::error(
            400,
            "invalid_history_defer_bodies",
            "Body deferral requires the compact history projection.",
        ));
    }
    Ok((projection.is_some(), defer.is_some()))
}

pub(super) fn history_items_limit(req: &V3Request<'_>, bounded: bool) -> Result<i64, V3Response> {
    let limit = match req.query_param("limit") {
        None if bounded => Some(500),
        Some(raw)
            if !bounded || (!raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit())) =>
        {
            raw.parse::<i64>().ok()
        }
        _ => None,
    };
    limit.filter(|n| (1..=500).contains(n)).ok_or_else(|| {
        V3Response::error(
            400,
            if bounded {
                "invalid_thread_limit"
            } else {
                "invalid_request"
            },
            "limit must be an integer between 1 and 500.",
        )
    })
}

pub(super) fn encode_completed_turn_cursor(idx: i64) -> String {
    let json = format!("{{\"i\":{idx}}}");
    format!(
        "ct1.{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json.as_bytes())
    )
}

pub(crate) fn decode_completed_turn_cursor(raw: &str) -> Option<i64> {
    if raw.len() > 4096 {
        return None;
    }
    let rest = raw.strip_prefix("ct1.")?;
    if let Ok(decoded) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(rest.as_bytes())
        && let Ok(val) = serde_json::from_slice::<Value>(&decoded)
        && let Some(idx) = val.get("i").and_then(Value::as_i64)
        && (0..=9_007_199_254_740_991).contains(&idx)
    {
        return Some(idx);
    }
    None
}

pub(super) fn handle_item_presentations(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if req.query_param("notices") != Some("v1") {
        return V3Response::error(
            400,
            "invalid_notices_capability",
            "Item presentations require notices=v1.",
        );
    }
    if let Err(resp) = check_runtime_notice_gate(db, thread_id, true) {
        return resp;
    }
    let invalid = || V3Response::error(400, "invalid_request", "Invalid presentation request.");
    let Some(version @ 1..=5) = body["version"].as_u64() else {
        return invalid();
    };
    let Some(items) = body["items"]
        .as_array()
        .filter(|items| (1..=32).contains(&items.len()))
    else {
        return invalid();
    };
    let mut ids = Vec::with_capacity(items.len());
    for item in items {
        let Some(id) = item["itemId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 512)
        else {
            return invalid();
        };
        if !item["inputDigest"].as_str().is_some_and(|s| {
            s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        }) {
            return invalid();
        }
        if ids.contains(&id) {
            return V3Response::error(
                400,
                "invalid_presentation_request",
                "Presentation item ids must be distinct.",
            );
        }
        ids.push(id);
    }
    let sources = match db.execute_op(
        "read_presentation_sources",
        &json!({
            "threadId": thread_id, "itemIds": ids, "commands": version == 1
        }),
    ) {
        Ok(Value::Array(rows)) if rows.len() == ids.len() => rows,
        Ok(_) => return V3Response::error(500, "database_error", "Incomplete presentation batch."),
        Err(err) => return V3Response::error(400, &err.code, &err.message),
    };
    let entries: Vec<_> = items
        .iter()
        .zip(&sources)
        .map(|(item, source)| super::super::presentation::project(version, item, source))
        .collect();
    let response = json!({"version":version,"items":entries});
    if !history_fits(&response.to_string(), &resolve_catalog_caps(req)) {
        return V3Response::error(
            413,
            "presentation_too_large",
            "Presentation exceeds the negotiated response budget.",
        );
    }
    V3Response::json(200, response)
}

pub(super) fn handle_history_changes(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if let Err(resp) = history_projection(req, false) {
        return resp;
    }
    if req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) || !notices_declared {
        return V3Response::error(
            400,
            "invalid_reads_request",
            "Invalid history resume query.",
        );
    }
    let Some(cursor) = req
        .query_param("cursor")
        .filter(|c| !c.is_empty() && c.len() <= 4096)
    else {
        return V3Response::error(
            400,
            "invalid_reads_request",
            "Invalid history resume query.",
        );
    };
    let after_seq = match req.query_param("afterSeq") {
        None => 0u64,
        Some(raw) => match raw.parse::<u64>() {
            Ok(v) => v,
            Err(_) => {
                return V3Response::error(
                    400,
                    "invalid_reads_request",
                    "Invalid history resume query.",
                );
            }
        },
    };
    if let Some(target_raw) = req.query_param("targetTimelineEntryCount")
        && !matches!(target_raw.parse::<i64>(), Ok(1..=100))
    {
        return V3Response::error(
            400,
            "invalid_reads_request",
            "Invalid history resume query.",
        );
    }
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };
    let caps = resolve_catalog_caps(req);
    let max_wire = caps
        .get("maxWireBytes")
        .and_then(Value::as_i64)
        .unwrap_or(32 * 1024 * 1024) as usize;
    let max_decode = caps
        .get("maxDecodeBytes")
        .and_then(Value::as_i64)
        .unwrap_or(64 * 1024 * 1024) as usize;
    let turns_limit = req.query_i64("completedTurnsLimit").unwrap_or(200);
    let (_, snapshot_seq) = ctx.events.remote_client_position();
    if runtime_notice.is_none()
        && let Ok(Some(stamp)) = db.thread_history_replay_stamp(thread_id)
        && let Some(replay) = ctx.events.read_thread_history_replay(
            thread_id,
            cursor,
            snapshot_seq,
            after_seq,
            &stamp,
        )
        && let Ok(Some(mut data)) = db.thread_history_resume_data(thread_id, turns_limit)
    {
        let current_notice = check_runtime_notice_gate(db, thread_id, notices_declared);
        if let Ok(Some(current_stamp)) = db.thread_history_replay_stamp(thread_id)
            && current_stamp == stamp
            && ctx
                .events
                .is_thread_history_replay_current(thread_id, &replay.generation)
            && matches!(current_notice, Ok(None))
        {
            if let Some(thread) = data.get_mut("thread") {
                strip_null_keys(thread);
            }
            let more = data.get("more").and_then(Value::as_bool).unwrap_or(false);
            let oldest_idx = data.get("oldestIdx").and_then(Value::as_i64);
            let next_turn_cursor = match (more, oldest_idx) {
                (true, Some(idx)) => Value::String(encode_completed_turn_cursor(idx)),
                _ => Value::Null,
            };
            #[derive(serde::Serialize)]
            struct ReplayPayload {
                #[serde(flatten)]
                metadata: Value,
                batches: Vec<crate::events::ThreadReplayBatch>,
            }
            let mut metadata = json!({
                "kind": "events",
                "snapshotSeq": snapshot_seq,
                "runtimeResumeCursor": replay.cursor,
                "completedTurns": data.get("turns").cloned().unwrap_or_else(|| json!([])),
                "completedTurnsNextCursor": next_turn_cursor,
                "contextUsage": data.get("contextUsage").cloned().unwrap_or(Value::Null),
                "backgroundTasks": ctx.native_supervisor.map(|n| n.thread_sessions().read_thread_background_tasks(thread_id)).unwrap_or_default(),
                "followUpQueue": read_live_follow_up_queue(ctx, thread_id),
            });
            if let Some(fields) = metadata.as_object_mut() {
                fields.extend(history_thread_fields(ctx, thread_id, data["thread"].take()));
            }
            let payload = ReplayPayload {
                metadata,
                batches: replay.batches,
            };
            if let Ok(serialized) = serde_json::to_string(&payload) {
                let wire_bytes = serialized.len();
                let decode_bytes = serialized.encode_utf16().count().saturating_mul(2);
                if wire_bytes <= HISTORY_RESUME_REPLAY_MAX_WIRE_BYTES
                    && wire_bytes <= max_wire
                    && decode_bytes <= max_decode
                {
                    return V3Response::binary(
                        200,
                        "application/json",
                        serialized.into_bytes(),
                        Some("no-store"),
                        Vec::new(),
                    );
                }
            }
        }
    }

    let mut snapshot_resp = handle_thread_history(req, ctx, params);
    if snapshot_resp.status != 200 {
        return snapshot_resp;
    }
    // The history handler already serialized this JSON. Wrap it without
    // materializing and serializing another copy of the transcript.
    const PREFIX: &[u8] = br#"{"kind":"snapshot","snapshot":"#;
    let body = &mut snapshot_resp.body;
    let len = body.len();
    body.resize(len + PREFIX.len() + 1, b'}');
    body.copy_within(..len, PREFIX.len());
    body[..PREFIX.len()].copy_from_slice(PREFIX);
    snapshot_resp
}

pub(super) fn handle_history_item(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let item_id = match V3DispatchContext::path_param(params, "itemId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_runtime_notice_gate(db, thread_id, notices_declared) {
        return resp;
    }
    let caps = resolve_catalog_caps(req);
    match db.execute_op(
        "read_history_detail",
        &json!({
            "threadId": thread_id,
            "itemId": item_id,
            "caps": caps,
        }),
    ) {
        Ok(Value::Null) => {
            if !db.thread_exists(thread_id) {
                V3Response::error(404, "thread_not_found", "Thread not found.")
            } else {
                V3Response::error(404, "runtime_item_not_found", "History item not found.")
            }
        }
        Ok(val) if val.get("$poracodeReadFailure").is_some() => {
            map_catalog_read_result(val, false, None)
        }
        Ok(val) => {
            V3Response::serialized_json(200, poracode_hostdb_writer::js_json::json_string(&val))
        }
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

pub(super) fn handle_history_prompts(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if let Err(resp) = check_runtime_notice_gate(db, thread_id, notices_declared) {
        return resp;
    }
    match db.thread_prompt_index(thread_id) {
        Ok(Some(val)) => V3Response::json(200, val),
        Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

pub(super) fn handle_history_items(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    conversation_only: bool,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    let (compact_details, defer_files) = match history_projection(req, false) {
        Ok(projection) => projection,
        Err(resp) => return resp,
    };
    if conversation_only && req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) {
        return V3Response::error(
            400,
            "invalid_reads_capability",
            "Conversation history requires bounded reads.",
        );
    }
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let limit = match history_items_limit(req, req.query_param("reads").is_some()) {
        Ok(limit) => limit,
        Err(resp) => return resp,
    };
    let before = req
        .query_i64("beforePosition")
        .or_else(|| req.query_i64("beforeSeq"));
    if req.query_param("beforePosition").is_some() && !before.is_some_and(|n| n >= 0)
        || req.query_param("targetTimelineEntryCount").is_some()
            && !req
                .query_i64("targetTimelineEntryCount")
                .is_some_and(|n| (1..=100).contains(&n))
    {
        return V3Response::error(400, "invalid_request", "Invalid history page bounds.");
    }
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };

    if let Some(reads) = req.query_param("reads") {
        if reads != REMOTE_BOUNDED_READS_DECLARATION {
            return V3Response::error(
                400,
                "invalid_reads_capability",
                "reads must be \"bounded-v1\" when present.",
            );
        }
        let mut op_params = json!({
            "input": {
                "threadId": thread_id,
                "limit": limit,
                "beforePosition": before,
                "conversationOnly": conversation_only,
            },
            "caps": resolve_catalog_caps(req),
            "compactDetails": compact_details,
            "deferFileChangeBodies": defer_files,
        });
        if let Some(target) = req.query_i64("targetTimelineEntryCount") {
            op_params["input"]["targetTimelineEntryCount"] = json!(target);
        }
        if let Some(notice) = runtime_notice
            && let Some(obj) = op_params.as_object_mut()
        {
            obj.insert("runtimeNotice".to_owned(), notice);
        }
        return match db.execute_op("read_bounded_history_items", &op_params) {
            Ok(val) => map_catalog_read_result(val, false, None),
            Err(err) => V3Response::error(400, &err.code, &err.message),
        };
    }
    let limit_usize = usize::try_from(limit).unwrap_or(50);
    match db.thread_history_items_page(thread_id, limit_usize, before) {
        Ok(Some(mut val)) => {
            if let Some(items) = val.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(fields) = item.as_object_mut() {
                        fields.retain(|_, v| !v.is_null());
                    }
                }
            }
            if let Some(notice) = runtime_notice
                && let Some(obj) = val.as_object_mut()
            {
                obj.insert("runtimeNotice".to_owned(), notice);
            }
            V3Response::json(200, val)
        }
        Ok(None) => V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

pub(super) fn map_completed_turns(raw: Option<&Value>) -> Vec<Value> {
    let Some(items) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .rev()
        .map(|turn| {
            let mut obj = Map::new();
            if let Some(started_at) = turn.get("startedAt") {
                obj.insert("startedAt".to_owned(), started_at.clone());
            }
            if let Some(ended_at) = turn.get("endedAt") {
                obj.insert("endedAt".to_owned(), ended_at.clone());
            }
            obj.insert(
                "anchorItemId".to_owned(),
                turn.get("anchorItemId").cloned().unwrap_or(Value::Null),
            );
            Value::Object(obj)
        })
        .collect()
}

pub(super) fn history_sizes(body: &str) -> (i64, i64) {
    (
        body.len() as i64,
        (body.encode_utf16().count() as i64).saturating_mul(2),
    )
}

pub(super) fn history_fits(body: &str, caps: &Value) -> bool {
    body.len() as i64 <= caps["maxWireBytes"].as_i64().unwrap_or(0)
        && (body.encode_utf16().count() as i64).saturating_mul(2)
            <= caps["maxDecodeBytes"].as_i64().unwrap_or(0)
}

pub(super) fn history_envelope_error(body: &str, caps: &Value) -> V3Response {
    let (wire, decode) = history_sizes(body);
    V3Response::error(
        503,
        "read_response_too_large",
        &format!(
            "The history response envelope cannot fit the negotiated caps (wire {wire}/{}, decode {decode}/{}).",
            caps["maxWireBytes"], caps["maxDecodeBytes"]
        ),
    )
}

pub(super) fn checked_history_envelope(out: Map<String, Value>, caps: &Value) -> V3Response {
    let mut body = Value::Object(out).to_string();
    body.push('\n');
    if history_fits(&body, caps) {
        V3Response::serialized_json(200, body)
    } else {
        history_envelope_error(&body, caps)
    }
}

pub(super) fn bounded_history_snapshot(
    mut out: Map<String, Value>,
    data: &Value,
    extra_goal: bool,
    caps: &Value,
) -> V3Response {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Page<'a> {
        #[serde(flatten)]
        controls: &'a Map<String, Value>,
        runtime_items: Vec<&'a Value>,
        runtime_next_cursor: Value,
        completed_turns: &'a [Value],
        completed_turns_next_cursor: Value,
    }
    let items = match out.remove("runtimeItems") {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    let turns = match out.remove("completedTurns") {
        Some(Value::Array(turns)) => turns,
        _ => Vec::new(),
    };
    out.remove("runtimeNextCursor");
    out.remove("completedTurnsNextCursor");
    let meta = data["keptMeta"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let turn_meta = data["turnsMeta"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let item_count = items.len().saturating_sub(usize::from(extra_goal));
    let serialize = |count: usize, turn_count: usize| {
        let mut selected = Vec::with_capacity(count + usize::from(extra_goal));
        if extra_goal {
            selected.push(&items[0]);
        }
        selected.extend(&items[items.len() - count..]);
        let next_item = if data["itemsOmitted"] == true || count < item_count {
            if count > 0 {
                meta.get(count - 1)
                    .and_then(|row| row.get("position"))
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                data["newestCandidatePosition"]
                    .as_i64()
                    .map(|pos| json!(pos + 1))
                    .unwrap_or(Value::Null)
            }
        } else {
            Value::Null
        };
        let next_turn = if data["turnsOmitted"] == true || turn_count < turns.len() {
            let idx = if turn_count > 0 {
                turn_meta
                    .get(turn_count - 1)
                    .and_then(|row| row.get("idx"))
                    .and_then(Value::as_i64)
            } else {
                turn_meta
                    .first()
                    .and_then(|row| row.get("idx"))
                    .and_then(Value::as_i64)
                    .map(|idx| idx + 1)
            };
            idx.map(|idx| json!(encode_completed_turn_cursor(idx)))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let page = Page {
            controls: &out,
            runtime_items: selected,
            runtime_next_cursor: next_item,
            completed_turns: &turns[turns.len() - turn_count..],
            completed_turns_next_cursor: next_turn,
        };
        let mut body = serde_json::to_string(&page).unwrap_or_default();
        body.push('\n');
        body
    };
    let full = serialize(item_count, turns.len());
    if history_fits(&full, caps) {
        return V3Response::serialized_json(200, full);
    }
    drop(full);
    let empty = serialize(0, 0);
    if !history_fits(&empty, caps) {
        return history_envelope_error(&empty, caps);
    }
    drop(empty);
    let mut low = 0;
    let mut high = item_count;
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if history_fits(&serialize(mid, 0), caps) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    let mut count = low;
    if count == 0 && item_count > 0 {
        let body = serialize(1, 0);
        let (wire, decode) = history_sizes(&body);
        return V3Response::json(
            422,
            json!({
                "error": { "code": "read_item_too_large", "message": "The history item exceeds the host byte budget for a single page; it is refused explicitly rather than truncated or dropped." },
                "readItem": { "resource": "runtime_item", "id": meta.first().and_then(|row| row.get("itemId")).cloned().unwrap_or(Value::Null),
                    "wireBytes": wire, "decodeBytes": decode, "maxBytes": caps["maxWireBytes"], "maxDecodeBytes": caps["maxDecodeBytes"],
                    "measurement": "serialized-exact", "wireBytesMeaning": "utf8-serialized", "decodeBytesMeaning": "utf16-code-units-x2" }
            }),
        );
    }
    if count > 0
        && count < item_count
        && meta[count - 1]["kind"] == "group"
        && meta[count]["kind"] == "group"
    {
        let mut end = count;
        while end < item_count && meta[end]["kind"] == "group" {
            end += 1;
        }
        if history_fits(&serialize(end, 0), caps) {
            count = end;
        } else {
            let mut start = count - 1;
            while start > 0 && meta[start - 1]["kind"] == "group" {
                start -= 1;
            }
            count = if start == 0 { 1 } else { start };
        }
    }
    let mut low = 0;
    let mut high = turns.len();
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if history_fits(&serialize(count, mid), caps) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    V3Response::serialized_json(200, serialize(count, low))
}

pub(super) fn history_thread_fields(
    ctx: &V3DispatchContext<'_>,
    thread_id: &str,
    mut thread: Value,
) -> Map<String, Value> {
    let mut fields = Map::new();
    if let Some(db) = ctx.db {
        db.removals().overlay(&mut thread);
    }
    if let Some(runtime) = ctx
        .native_supervisor
        .and_then(|n| n.thread_sessions().thread_snapshot(thread_id))
        && runtime["agentKind"] == thread["agentKind"]
        && let Some(row) = thread.as_object_mut()
    {
        for key in [
            "status",
            "attention",
            "errorMessage",
            "sessionConfigOptions",
        ] {
            if let Some(value) = runtime.get(key) {
                row.insert(key.to_owned(), value.clone());
            } else {
                row.remove(key);
            }
        }
        fields.insert("runtimeStateCurrent".to_owned(), json!(true));
        fields.insert(
            "crossHostThreadReadsAvailable".to_owned(),
            runtime["crossHostThreadReadsAvailable"].clone(),
        );
    }
    fields.insert("thread".to_owned(), thread);
    fields
}

pub(super) fn handle_thread_history(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    let (compact_details, defer_files) = match history_projection(req, false) {
        Ok(projection) => projection,
        Err(resp) => return resp,
    };
    let (_, snapshot_seq) = ctx.events.remote_client_position();
    let mut thread = match db.execute_op("read_thread", &json!({ "id": thread_id })) {
        Ok(val) if !val.is_null() => val,
        Ok(_) => return V3Response::error(404, "thread_not_found", "Thread not found."),
        Err(_) => {
            return V3Response::error(500, "database_error", "The host database read failed.");
        }
    };
    strip_null_keys(&mut thread);
    let mut out = history_thread_fields(ctx, thread_id, thread);
    let thread = &out["thread"];
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };
    let presentation = thread
        .get("presentationMode")
        .and_then(Value::as_str)
        .unwrap_or("gui");
    let is_terminal = presentation != "gui";
    let omit_scrollback = req
        .query_param("omitScrollback")
        .is_some_and(|v| v == "1" || v == "true");

    if let Some(reads) = req.query_param("reads") {
        if reads != REMOTE_BOUNDED_READS_DECLARATION {
            return V3Response::error(
                400,
                "invalid_reads_capability",
                "reads must be \"bounded-v1\" when present.",
            );
        }
        let target = req.query_i64("targetTimelineEntryCount").unwrap_or(40);
        let limit = req.query_i64("completedTurnsLimit").unwrap_or(200);
        let turn_active = thread
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| {
                matches!(
                    status,
                    "launching" | "working" | "needs_approval" | "needs_reply"
                )
            });
        let mut caps = resolve_catalog_caps(req);
        if req.path.ends_with("/history/changes") {
            for (key, reserve) in [("maxWireBytes", 64), ("maxDecodeBytes", 128)] {
                let cap = caps[key].as_i64().unwrap_or(1);
                caps[key] = json!((cap - reserve).max(1));
            }
            caps["softPackWireBytes"] = json!(
                caps["softPackWireBytes"]
                    .as_i64()
                    .unwrap_or(1)
                    .min(caps["maxWireBytes"].as_i64().unwrap_or(1))
            );
        }
        let history_cache = req.query_param("historyCache");
        let history_revision = req.query_param("historyRevision");
        if history_cache.is_some_and(|c| c != "v1")
            || history_revision
                .is_some_and(|rev| history_cache != Some("v1") || rev.is_empty() || rev.len() > 160)
        {
            return V3Response::error(
                400,
                "invalid_reads_request",
                "Invalid history cache declaration.",
            );
        }
        let input = json!({
            "compactDetails": compact_details,
            "deferFileChangeBodies": defer_files,
            "deferUnsettledFileChanges": defer_files && !turn_active,
            "includeTerminalScrollback": is_terminal && !omit_scrollback,
            "completedTurnsLimit": limit,
            "targetTimelineEntryCount": target,
            "caps": caps,
        });
        let cache_revision = if history_cache == Some("v1") && !is_terminal {
            db.execute_op("read_history_revision", &json!({ "threadId": thread_id }))
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .map(|rev| {
                    let digest: String = Sha256::digest(input.to_string().as_bytes())
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect();
                    format!("hc2.{rev}.{digest}")
                })
        } else {
            None
        };
        let unchanged = cache_revision.is_some()
            && history_revision.is_some()
            && cache_revision.as_deref() == history_revision;
        out.insert("snapshotSeq".to_owned(), json!(snapshot_seq));
        if let Ok(Some(stamp)) = db.thread_history_replay_stamp(thread_id) {
            out.insert(
                "runtimeResumeCursor".to_owned(),
                json!(
                    ctx.events
                        .thread_history_cursor(thread_id, snapshot_seq, &stamp)
                ),
            );
        }
        if compact_details {
            out.insert("historyProjection".to_owned(), json!("details-v1"));
        }
        out.insert("reads".to_owned(), json!(REMOTE_BOUNDED_READS_DECLARATION));
        out.insert(
            "backgroundTasks".to_owned(),
            json!(
                ctx.native_supervisor
                    .map(|n| n.thread_sessions().read_thread_background_tasks(thread_id))
                    .unwrap_or_default()
            ),
        );
        if is_terminal {
            out.insert("followUpQueue".to_owned(), Value::Null);
        } else if let Some(queue) = read_live_follow_up_queue(ctx, thread_id) {
            out.insert("followUpQueue".to_owned(), queue);
        }
        if let Some(notice) = runtime_notice {
            out.insert("runtimeNotice".to_owned(), notice);
        }
        if let Some(revision) = &cache_revision {
            out.insert(
                "historyCache".to_owned(),
                json!({ "revision": revision, "unchanged": unchanged }),
            );
        }
        if unchanged {
            out.insert("runtimeItems".to_owned(), json!([]));
            out.insert("runtimeNextCursor".to_owned(), Value::Null);
            out.insert("completedTurns".to_owned(), json!([]));
            out.insert("completedTurnsNextCursor".to_owned(), Value::Null);
            out.insert("contextUsage".to_owned(), Value::Null);
            let key = format!("thread-unchanged:{thread_id}");
            stable_updated_at::stamp(key, &mut out, now_iso);
            return checked_history_envelope(out, &caps);
        }

        let mut val = match db.execute_op(
            "read_bounded_snapshot",
            &json!({ "threadId": thread_id, "input": input }),
        ) {
            Ok(v) => v,
            Err(err) => return V3Response::error(400, &err.code, &err.message),
        };
        if val.get("$poracodeReadFailure").is_some() {
            return map_catalog_read_result(val, false, None);
        }
        let projected_desc = val
            .get_mut("projectedDesc")
            .and_then(Value::as_array_mut)
            .map(std::mem::take)
            .unwrap_or_default();
        let mut runtime_items: Vec<Value> = projected_desc.into_iter().rev().collect();
        let mut extra_goal = false;
        if let Some(goal) = val.get("goal").filter(|g| !g.is_null()) {
            let goal_id = goal.get("id").and_then(Value::as_str);
            let already = goal_id.is_some_and(|gid| {
                runtime_items
                    .iter()
                    .any(|item| item.get("id").and_then(Value::as_str) == Some(gid))
            });
            if !already {
                runtime_items.insert(0, goal.clone());
                extra_goal = true;
            }
        }
        let completed_turns = map_completed_turns(val.get("turnsMeta"));
        if let Some(scrollback) = val.get_mut("terminalScrollback")
            && scrollback.as_str().is_some_and(|s| !s.is_empty())
        {
            out.insert("terminalScrollback".to_owned(), scrollback.take());
        }
        out.insert("runtimeItems".to_owned(), Value::Array(runtime_items));
        out.insert("completedTurns".to_owned(), Value::Array(completed_turns));
        out.insert(
            "contextUsage".to_owned(),
            val.get("contextUsage").cloned().unwrap_or(Value::Null),
        );
        let key = format!("thread-bounded:{thread_id}");
        stable_updated_at::stamp(key, &mut out, now_iso);
        return bounded_history_snapshot(out, &val, extra_goal, &caps);
    }

    let runtime_page = req
        .query_param("runtimePage")
        .is_some_and(|v| v == "1" || v == "true");
    let target = req.query_i64("targetTimelineEntryCount");
    let mut snapshot_options = Map::new();
    snapshot_options.insert("runtimePage".to_owned(), json!(runtime_page));
    snapshot_options.insert(
        "terminalScrollback".to_owned(),
        json!(is_terminal && !omit_scrollback),
    );
    snapshot_options.insert("omitScrollback".to_owned(), json!(omit_scrollback));
    if let Some(target_count) = target {
        snapshot_options.insert("targetTimelineEntryCount".to_owned(), json!(target_count));
    }
    let mut val = match db.execute_op(
        "read_committed_runtime_snapshot",
        &json!({
            "threadId": thread_id,
            "options": Value::Object(snapshot_options),
        }),
    ) {
        Ok(v) => v,
        Err(err) => return V3Response::error(500, "database_error", &err.message),
    };
    if val.get("$poracodeReadFailure").is_some() {
        return map_catalog_read_result(val, false, None);
    }
    let mut runtime_items = val
        .get_mut("runtimeItems")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    if runtime_page && let Some(goal) = val.get("latestGoal").filter(|g| !g.is_null()) {
        let goal_id = goal.get("id").and_then(Value::as_str);
        let already = goal_id.is_some_and(|gid| {
            runtime_items
                .iter()
                .any(|item| item.get("id").and_then(Value::as_str) == Some(gid))
        });
        if !already {
            runtime_items.insert(0, goal.clone());
        }
    }
    let completed_turns = val
        .get("completedTurns")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .map(|turn| {
                    let mut obj = Map::new();
                    if let Some(started_at) = turn.get("startedAt") {
                        obj.insert("startedAt".to_owned(), started_at.clone());
                    }
                    if let Some(ended_at) = turn.get("endedAt") {
                        obj.insert("endedAt".to_owned(), ended_at.clone());
                    }
                    obj.insert(
                        "anchorItemId".to_owned(),
                        turn.get("anchorItemId").cloned().unwrap_or(Value::Null),
                    );
                    Value::Object(obj)
                })
                .collect()
        })
        .unwrap_or_default();
    let context_usage = val.get("contextUsage").cloned().unwrap_or(Value::Null);
    out.insert("snapshotSeq".to_owned(), json!(snapshot_seq));
    out.insert("runtimeItems".to_owned(), Value::Array(runtime_items));
    if runtime_page {
        let next_cursor = val
            .get("runtimePage")
            .and_then(|page| page.get("nextCursor"))
            .cloned()
            .unwrap_or(Value::Null);
        out.insert("runtimeNextCursor".to_owned(), next_cursor);
    }
    out.insert("completedTurns".to_owned(), Value::Array(completed_turns));
    out.insert("contextUsage".to_owned(), context_usage);
    out.insert(
        "backgroundTasks".to_owned(),
        json!(
            ctx.native_supervisor
                .map(|n| n.thread_sessions().read_thread_background_tasks(thread_id))
                .unwrap_or_default()
        ),
    );
    if is_terminal {
        out.insert("followUpQueue".to_owned(), Value::Null);
    } else if let Some(queue) = read_live_follow_up_queue(ctx, thread_id) {
        out.insert("followUpQueue".to_owned(), queue);
    }
    if let Some(scrollback) = val
        .get("terminalScrollback")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.insert("terminalScrollback".to_owned(), json!(scrollback));
    }
    if let Some(notice) = runtime_notice {
        out.insert("runtimeNotice".to_owned(), notice);
    }
    stable_updated_at::stamp(format!("thread:{thread_id}"), &mut out, now_iso);
    V3Response::json(200, Value::Object(out))
}

pub(super) fn handle_thread_turns(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if let Some(supervisor) = ctx.native_supervisor {
        supervisor.flush_runtime_events(thread_id);
    }
    let notices_declared = match parse_notices_declaration(req) {
        Ok(flag) => flag,
        Err(resp) => return resp,
    };
    if req.query_param("reads") != Some(REMOTE_BOUNDED_READS_DECLARATION) {
        return V3Response::error(
            400,
            "invalid_reads_capability",
            "GET /api/threads/{threadId}/turns requires reads=bounded-v1.",
        );
    }
    if !db.thread_exists(thread_id) {
        return V3Response::error(404, "thread_not_found", "Thread not found.");
    }
    let runtime_notice = match check_runtime_notice_gate(db, thread_id, notices_declared) {
        Ok(notice) => notice,
        Err(resp) => return resp,
    };
    let limit = if req.query_param("limit").is_some() {
        match history_items_limit(req, true) {
            Ok(limit) => limit,
            Err(_) => {
                return V3Response::error(
                    400,
                    "invalid_completed_turns_limit",
                    "Invalid completed-turn limit.",
                );
            }
        }
    } else {
        req.query_i64("completedTurnsLimit").unwrap_or(200)
    };
    let cursor_idx = match req.query_param("cursor") {
        None => None,
        Some(raw) => match decode_completed_turn_cursor(raw) {
            Some(idx) => Some(idx),
            None => {
                return V3Response::error(
                    400,
                    "invalid_thread_cursor",
                    "Invalid completed-turn cursor.",
                );
            }
        },
    };
    let mut input = Map::new();
    input.insert("threadId".to_owned(), json!(thread_id));
    input.insert("limit".to_owned(), json!(limit));
    input.insert("caps".to_owned(), resolve_catalog_caps(req));
    if let Some(idx) = cursor_idx {
        input.insert("cursorIdx".to_owned(), json!(idx));
    }
    if let Some(notice) = runtime_notice {
        input.insert("runtimeNotice".to_owned(), notice);
    }
    match db.execute_op("read_completed_turn_page", &json!({ "input": input })) {
        Ok(val) => map_catalog_read_result(val, false, None),
        Err(err) if err.message.contains("not found") => {
            V3Response::error(404, "thread_not_found", "Thread not found.")
        }
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}
