//! Bounded history reads in the caller's SQLite snapshot. Select the same
//! timeline units as the legacy page reader, then apply the client's envelope.
use super::{
    CATALOG_HOST_WIRE_MAX_BYTES, CATALOG_READS_CAPABILITY, CatalogCaps, NAMED_TOOL_TIMELINE_TYPES,
    RUNTIME_ITEM_COLUMNS, RuntimeItemRow, RuntimePageSelection, TOP_LEVEL_CONVERSATION_PREDICATE,
    TimelineKind, catalog_body_fits, classify_runtime_row, project_saved_crossagent_route,
    read_runtime_item_row, runtime_item_value, select_page, thread_has_inline_image_refs,
};
use crate::export_session::projections;
use crate::js_json::{json_string, write_value};
use crate::writer::{OpResult, failed, sql_failed};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::HashMap;

const SOFT_WIRE: i64 = 2 * 1024 * 1024;
const LATEST_TURN_WIRE: i64 = 8 * 1024 * 1024;
const ENVELOPE: i64 = 4096;
const PACKING_ENVELOPE: i64 = 512;
const EXPANSION: i64 = 6;

pub(super) struct Request<'a> {
    pub thread_id: &'a str,
    pub before: Option<i64>,
    pub limit: i64,
    pub target: Option<i64>,
    pub conversation: bool,
    pub compact: bool,
    pub defer_files: bool,
    pub defer_unsettled: bool,
    pub caps: &'a CatalogCaps,
}

pub(super) struct Window {
    pub meta: Vec<Value>,
    pub items: Vec<Value>,
    pub omitted: bool,
}

impl Window {
    pub(super) fn body(&self, count: usize, compact: bool, notice: Option<&Value>) -> String {
        let mut body = String::from("{\"items\":[");
        for (index, item) in self.items[..count].iter().rev().enumerate() {
            if index > 0 {
                body.push(',');
            }
            write_value(item, &mut body);
        }
        body.push(']');
        if compact {
            body.push_str(",\"historyProjection\":\"details-v1\"");
        }
        body.push_str(",\"nextCursor\":");
        if count > 0 && (self.omitted || count < self.meta.len()) {
            write_value(&self.meta[count - 1]["position"], &mut body);
        } else {
            body.push_str("null");
        }
        body.push_str(",\"reads\":");
        write_value(&json!(CATALOG_READS_CAPABILITY), &mut body);
        if let Some(value) = notice.filter(|value| value.is_object()) {
            body.push_str(",\"runtimeNotice\":");
            write_value(value, &mut body);
        }
        body.push_str("}\n");
        body
    }

    /// Fit the actual UTF-8 body and decoded UTF-16 length. Avoid splitting a
    /// group unless the leading group cannot fit even on a page of its own.
    pub fn page(
        &self,
        compact: bool,
        notice: Option<&Value>,
        caps: &CatalogCaps,
    ) -> Option<String> {
        let fits = |count| {
            let body = self.body(count, compact, notice);
            catalog_body_fits(&body, caps).then_some(body)
        };
        let n = self.meta.len();
        if let Some(body) = fits(n) {
            return Some(body);
        }
        let (mut low, mut high) = (0, n);
        while low + 1 < high {
            let mid = (low + high) / 2;
            if fits(mid).is_some() {
                low = mid;
            } else {
                high = mid;
            }
        }
        if low == 0 {
            return None;
        }
        let grouped = |index: usize| self.meta[index]["kind"] == "group";
        if grouped(low - 1) && grouped(low) {
            let mut end = low;
            while end < n && grouped(end) {
                end += 1;
            }
            if let Some(body) = fits(end) {
                return Some(body);
            }
            while low > 1 && grouped(low - 1) {
                low -= 1;
            }
        }
        fits(low)
    }
}

impl Request<'_> {
    /// Only load the two columns that classification may need. In particular,
    /// a completed command's output is never loaded for a compact preview.
    fn candidates(
        &self,
        conn: &Connection,
        cursor: Option<i64>,
        limit: i64,
    ) -> OpResult<Vec<RuntimeItemRow>> {
        let predicate = if self.conversation {
            TOP_LEVEL_CONVERSATION_PREDICATE
        } else {
            "1"
        };
        let position = if cursor.is_some() {
            "AND position < ?3"
        } else {
            ""
        };
        let children = if self.conversation {
            "0"
        } else {
            "EXISTS(SELECT 1 FROM thread_runtime_items child
                WHERE child.thread_id=i.thread_id AND child.parent_item_id=i.item_id)"
        };
        let sql = format!("SELECT item_id,position,type,state,NULL,NULL,parent_item_id,{children}
            FROM thread_runtime_items i WHERE thread_id=?1 {position} AND {predicate} ORDER BY position DESC LIMIT ?2");
        let mut stmt = conn.prepare_cached(&sql).map_err(sql_failed)?;
        let mut rows = match cursor {
            Some(before) => stmt.query(params![self.thread_id, limit, before]),
            None => stmt.query(params![self.thread_id, limit]),
        }
        .map_err(sql_failed)?;
        let mut selected = Vec::new();
        while let Some(row) = rows.next().map_err(sql_failed)? {
            let mut item = read_runtime_item_row(row).map_err(sql_failed)?;
            item.has_children = row.get(7).map_err(sql_failed)?;
            selected.push(item);
        }
        Ok(selected)
    }

    pub fn read(
        &self,
        conn: &Connection,
        previews: &mut super::inline_images::Previews,
    ) -> OpResult<Result<Window, Value>> {
        let has_images = thread_has_inline_image_refs(conn, self.thread_id)?;
        // Cache just the classification and the packing delta. Keeping the
        // probed payloads alive would retain every image in a long tool group.
        let probes = std::cell::RefCell::new(HashMap::new());
        let classify = |row: &RuntimeItemRow| -> OpResult<TimelineKind> {
            if let Some(&(kind, _)) = probes.borrow().get(&row.item_id) {
                return Ok(kind);
            }
            let mut candidate = row.clone();
            let named = NAMED_TOOL_TIMELINE_TYPES.contains(&row.item_type.as_str());
            if named || (row.item_type == "reasoning" && row.state == "completed") {
                let mut stmt=conn.prepare_cached("SELECT CASE WHEN ?3 THEN payload ELSE streams END FROM thread_runtime_items WHERE thread_id=?1 AND item_id=?2").map_err(sql_failed)?;
                let raw = stmt
                    .query_row(params![self.thread_id, row.item_id, named], |r| r.get(0))
                    .map_err(sql_failed)?;
                if named {
                    candidate.payload = raw;
                } else {
                    candidate.streams = raw;
                }
            }
            let kind = classify_runtime_row(
                conn,
                self.thread_id,
                &candidate,
                candidate.has_children,
                has_images,
            )?;
            let delta = super::inline_images::packing_delta(candidate.payload.as_deref());
            probes
                .borrow_mut()
                .insert(row.item_id.clone(), (kind, delta));
            Ok(kind)
        };
        let read = |cursor, limit| self.candidates(conn, cursor, limit);
        let selection = if self.conversation {
            let mut rows = read(self.before, self.limit + 1)?;
            let has_more = rows.len() > self.limit as usize;
            rows.truncate(self.limit as usize);
            RuntimePageSelection { rows, has_more }
        } else {
            select_page(self.before, self.limit, self.target, read, classify)?
        };
        let rows = selection.rows;
        let latest = rows
            .iter()
            .position(|r| r.item_type == "user_message" && r.parent_item_id.is_none())
            .map_or(0, |i| i + 1);
        let soft = SOFT_WIRE.min(self.caps.max_wire);
        let protected =
            soft.max((self.caps.max_wire.min(self.caps.max_decode / 2) / 2).min(LATEST_TURN_WIRE));
        let mut window = Window {
            meta: Vec::new(),
            items: Vec::new(),
            omitted: selection.has_more,
        };
        let mut wire = 2;
        let mut used = Charges::default();
        let mut index = 0;
        let budget_at = |i: usize| {
            if !self.conversation && self.before.is_none() && i < latest {
                protected
            } else {
                soft
            }
        };
        while index < rows.len() {
            let budget = budget_at(index);
            let kind = classify(&rows[index])?;
            let mut end = index + 1;
            if kind == TimelineKind::Group {
                while end < rows.len() && classify(&rows[end])? == TimelineKind::Group {
                    end += 1;
                }
            }
            let mut candidates = Vec::new();
            let mut charge = used;
            let mut estimate = wire;
            let mut cut = index;
            for (offset, row) in rows[index..end].iter().enumerate() {
                let defer = self.compact
                    && self.defer_files
                    && row.item_type == "file_change"
                    && (row.state == "completed"
                        || self.defer_unsettled
                        || (latest > 0 && index + offset >= latest));
                let compact = self.compact
                    && row.item_type == "command_execution"
                    && row.state == "completed";
                let delta = probes.borrow().get(&row.item_id).map_or(0, |(_, d)| *d);
                let meta = metadata(conn, self.thread_id, row, kind, compact, defer, delta)?;
                if index + offset == 0
                    && let Some(error) = first_row_refusal(conn, self.thread_id, &meta, self.caps)?
                {
                    return Ok(Err(error));
                }
                charge.add(&meta, defer);
                estimate += meta["packingWireBytes"].as_i64().unwrap_or_default();
                if index + offset == 0
                    || (cut == index + offset
                        && charge.fits()
                        && estimate <= budget_at(index + offset))
                {
                    cut = index + offset + 1;
                }
                candidates.push((meta, compact, defer));
                if !charge.fits() {
                    break;
                }
            }
            // Match the metadata admission pass before fetching a later
            // unit. Only a leading group may exceed the packing estimate.
            if index > 0 && estimate > budget {
                break;
            }
            let capped = !charge.fits();
            if capped {
                if index > 0 {
                    break;
                }
                end = cut;
                candidates.truncate(end - index);
            }
            used = charge;
            let mut trim_first = false;
            let mut group_bytes = 0;
            let mut unit = Vec::new();
            for (row, (meta, compact, defer)) in rows[index..end].iter().zip(candidates) {
                let Some(item) = materialize(conn, self.thread_id, row, compact, defer, previews)?
                else {
                    return Err(failed("Invalid history item identity or stream map."));
                };
                trim_first |=
                    defer && item.get("detailsDeferred").and_then(Value::as_bool) != Some(true);
                let bytes = json_string(&item).len() as i64 + 1;
                group_bytes += bytes;
                unit.push((meta, item, bytes));
            }
            if index > 0 && wire + group_bytes > budget {
                break;
            }
            if index == 0 && trim_first && wire + group_bytes > budget {
                for (offset, (meta, item, bytes)) in unit.into_iter().enumerate() {
                    if offset > 0 && wire + bytes > budget_at(offset) {
                        break;
                    }
                    window.meta.push(meta);
                    window.items.push(item);
                    wire += bytes;
                }
                index = window.meta.len();
                break;
            }
            wire += group_bytes;
            for (meta, item, _) in unit {
                window.meta.push(meta);
                window.items.push(item);
            }
            index = end;
            if capped || wire >= budget_at(index) {
                break;
            }
        }
        window.omitted |= index < rows.len();
        Ok(Ok(window))
    }
}

#[derive(Default, Clone, Copy)]
struct Charges {
    normal: i64,
    deferred: i64,
}

impl Charges {
    fn add(&mut self, meta: &Value, defer: bool) {
        let bound = meta["boundWireBytes"]
            .as_i64()
            .unwrap_or(CATALOG_HOST_WIRE_MAX_BYTES);
        if defer {
            self.deferred += (bound + EXPANSION - 1) / EXPANSION;
        } else {
            self.normal += bound;
        }
    }

    fn fits(self) -> bool {
        self.normal <= CATALOG_HOST_WIRE_MAX_BYTES
            && self.deferred <= super::CATALOG_HOST_DECODE_MAX_BYTES
    }
}

fn first_row_refusal(
    conn: &Connection,
    thread: &str,
    meta: &Value,
    caps: &CatalogCaps,
) -> OpResult<Option<Value>> {
    let upper = meta["boundWireBytes"].as_i64().unwrap_or_default();
    if upper <= CATALOG_HOST_WIRE_MAX_BYTES {
        return Ok(None);
    }
    let id = meta["itemId"].as_str().unwrap_or_default();
    let mut wire = meta["lowerBoundWireBytes"].as_i64().unwrap_or_default();
    let mut decode = meta["lowerBoundDecodeBytes"].as_i64().unwrap_or_default();
    let fits = |w, d| w <= CATALOG_HOST_WIRE_MAX_BYTES && d <= super::CATALOG_HOST_DECODE_MAX_BYTES;
    if meta["streamsElided"] == false && fits(wire, decode) {
        let indexed: (i64, i64, i64) = conn
            .query_row(
                "SELECT count(*),coalesce(sum(head_wire_bytes),0),coalesce(sum(head_json_units),0)
             FROM thread_runtime_item_stream_heads WHERE thread_id=? AND item_id=?",
                params![thread, id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(sql_failed)?;
        if indexed.0 > 0 {
            wire += indexed.1;
            decode += indexed.2 * 2;
        } else {
            let (size,points):(i64,i64)=conn.query_row("SELECT coalesce(sum(octet_length(json_quote(j.value))-2),0),coalesce(sum(length(json_quote(j.value))-2),0)
                FROM thread_runtime_items i JOIN json_each(CASE WHEN json_valid(i.streams) THEN i.streams ELSE '{}' END) j
                WHERE i.thread_id=? AND i.item_id=? AND j.type='text'",params![thread,id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql_failed)?;
            wire += size;
            decode += 2 * points.max((size + 2) / 3);
        }
    }
    Ok((!fits(wire, decode)).then(|| {
        super::refusal::too_large(
            "runtime_item",
            id,
            caps,
            (upper, upper * 2),
            Some((wire, decode)),
        )
    }))
}

fn metadata(
    conn: &Connection,
    thread: &str,
    row: &RuntimeItemRow,
    kind: TimelineKind,
    compact: bool,
    defer: bool,
    packing_delta: i64,
) -> OpResult<Value> {
    let (payload_bytes,seed_bytes,elided):(i64,i64,bool)=conn.prepare_cached(
        "SELECT COALESCE(octet_length(payload),0),COALESCE(octet_length(streams),0),
          EXISTS(SELECT 1 FROM thread_runtime_item_stream_state WHERE thread_id=?1 AND item_id=?2 AND elided_chars>0)
         FROM thread_runtime_items WHERE thread_id=?1 AND item_id=?2"
    ).map_err(sql_failed)?.query_row(params![thread,row.item_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql_failed)?;
    let (head, tail, escaped, cps): (i64, i64, i64, i64) = if compact {
        (0, 0, 0, 0)
    } else {
        conn.prepare_cached(
            "SELECT (SELECT COALESCE(SUM(octet_length(h.thread_id)+octet_length(h.item_id)+octet_length(h.stream_key)+
             (SELECT COALESCE(SUM(length(b.data)),0) FROM thread_runtime_item_stream_head_blocks b WHERE b.head_id=h.head_id)),0)
             FROM thread_runtime_item_stream_heads h WHERE thread_id=?1 AND item_id=?2),
             COALESCE(SUM(octet_length(text)),0), COALESCE(SUM(octet_length(json_quote(text))-2),0),
             COALESCE(SUM(length(json_quote(text))-2),0)
             FROM thread_runtime_item_stream_chunks WHERE thread_id=?1 AND item_id=?2"
        ).map_err(sql_failed)?.query_row(params![thread,row.item_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(sql_failed)?
    };
    let base = json_string(&json!(row.item_id)) + &json_string(&json!(row.item_type));
    let lower = base.len() as i64 + if elided { 0 } else { escaped };
    let points = base.chars().count() as i64 + if elided { 0 } else { cps };
    let lower_decode = 2 * points.max((lower + 2) / 3);
    let stream = if compact { 0 } else { seed_bytes + head + tail };
    let expansion = projections::expansion(conn, thread, &row.item_id, &row.item_type)
        .map_err(|e| failed(e.message))?;
    let (count,bytes):(i64,i64)=conn.prepare_cached("SELECT count(*),coalesce(sum(b.inline_utf8_bytes),0)
        FROM thread_runtime_item_image_refs r JOIN runtime_inline_image_blobs b ON b.blob_hash=r.blob_hash
        WHERE r.thread_id=? AND r.item_id=?").map_err(sql_failed)?
        .query_row(params![thread,row.item_id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql_failed)?;
    let bound = ENVELOPE + expansion + EXPANSION * (payload_bytes + stream + bytes) + 2048 * count;
    let payload_estimate = payload_bytes + 512 * count + packing_delta;
    let packing = PACKING_ENVELOPE + expansion + payload_estimate.max(0) + stream;
    let kind = match kind {
        TimelineKind::Hidden => "hidden",
        TimelineKind::Item => "item",
        TimelineKind::Group => "group",
    };
    Ok(json!({
        "itemId":row.item_id,"position":row.position,"type":row.item_type,"state":row.state,"parentItemId":row.parent_item_id,"kind":kind,
        "boundWireBytes":bound, "packingWireBytes":if defer {packing.min(4096)}else{packing},
        "boundStreamWireBytes":if compact {0}else{ENVELOPE+EXPANSION*stream},
        "lowerBoundWireBytes":if compact {0}else{lower},"lowerBoundDecodeBytes":if compact {0}else{lower_decode},
        "streamsElided":compact||elided
    }))
}

fn json_fits(value: &Value, limit: usize) -> bool {
    fn consume_lower_bound(value: &Value, remaining: &mut usize) -> bool {
        let bytes = match value {
            Value::String(text) => text.len() + 2,
            Value::Array(items) => 2 + items.len().saturating_sub(1),
            Value::Object(map) => 2 + map.len().saturating_sub(1),
            _ => 0,
        };
        let Some(left) = remaining.checked_sub(bytes) else {
            return false;
        };
        *remaining = left;
        match value {
            Value::Array(items) => items
                .iter()
                .all(|item| consume_lower_bound(item, remaining)),
            Value::Object(map) => map.iter().all(|(key, item)| {
                let Some(left) = remaining.checked_sub(key.len() + 3) else {
                    return false;
                };
                *remaining = left;
                consume_lower_bound(item, remaining)
            }),
            _ => true,
        }
    }

    // Escaping can only increase the byte count. Serialize only when the
    // unescaped lower bound could fit, preserving the exact JSON size check.
    let mut remaining = limit;
    consume_lower_bound(value, &mut remaining) && json_string(value).len() <= limit
}

fn materialize(
    conn: &Connection,
    thread: &str,
    meta: &RuntimeItemRow,
    compact: bool,
    defer: bool,
    previews: &mut super::inline_images::Previews,
) -> OpResult<Option<Value>> {
    let columns = if compact {
        "item_id,position,type,state,payload,NULL,parent_item_id"
    } else {
        RUNTIME_ITEM_COLUMNS
    };
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {columns} FROM thread_runtime_items WHERE thread_id=? AND item_id=?"
        ))
        .map_err(sql_failed)?;
    let row = stmt
        .query_row(params![thread, meta.item_id], read_runtime_item_row)
        .map_err(sql_failed)?;
    let mut item = runtime_item_value(conn, thread, &row, !compact, true)?;
    if row.item_id.is_empty()
        || row.item_type.is_empty()
        || !item["streams"]
            .as_object()
            .is_some_and(|m| m.values().all(Value::is_string))
    {
        return Ok(None);
    }
    if let (Some(raw), Some(payload)) = (row.payload.as_deref(), item.get_mut("payload")) {
        super::inline_images::project_history(
            conn,
            thread,
            &row.item_id,
            payload,
            raw,
            &row.item_type,
            previews,
        )?;
    }
    project_saved_crossagent_route(&mut item);
    if compact {
        let deferred:bool=conn.prepare_cached(
            "SELECT COALESCE(streams,'{}') NOT IN ('{}','null') OR
              EXISTS(SELECT 1 FROM thread_runtime_item_stream_heads WHERE thread_id=?1 AND item_id=?2 AND head_chars>0) OR
              EXISTS(SELECT 1 FROM thread_runtime_item_stream_chunks WHERE thread_id=?1 AND item_id=?2 AND chars>0)
             FROM thread_runtime_items WHERE thread_id=?1 AND item_id=?2"
        ).map_err(sql_failed)?.query_row(params![thread,row.item_id],|r|r.get(0)).map_err(sql_failed)?;
        if deferred {
            item["detailsDeferred"] = Value::Bool(true);
        }
    }
    if defer
        && item["payload"]["diffSummary"]["added"].is_number()
        && item["payload"]["diffSummary"]["removed"].is_number()
    {
        let mut deferred = false;
        if let Some(payload) = item["payload"].as_object_mut() {
            payload.retain(|key, value| {
                let limit = match key.as_str() {
                    "path" | "changeKind" | "status" | "errorMessage" | "diffSummary" | "name"
                    | "title" | "kind" => 16 * 1024,
                    _ => 2048,
                };
                let keep = json_fits(value, limit);
                deferred |= !keep;
                keep
            });
        }
        if let Some(streams) = item["streams"].as_object_mut() {
            streams.retain(|_, value| {
                let keep = value.as_str().is_some_and(|text| text.len() <= 2048);
                deferred |= !keep;
                keep
            });
        }
        if deferred {
            item["detailsDeferred"] = Value::Bool(true);
        }
    }
    Ok(Some(item))
}

/// The wire error mirrors DatabaseReadFailure. The client validates it and
/// reconstructs the same typed refusal as other transports without a re-read.
pub(super) fn missing_thread() -> Value {
    json!({"$poracodeReadFailure":{"kind":"http","code":"thread_not_found","message":"Thread not found.","status":404}})
}

pub(super) fn turn_bound(turn: &super::CompletedTurnMeta, caps: &CatalogCaps) -> Value {
    super::refusal::too_large(
        "turn",
        &turn.idx.to_string(),
        caps,
        (turn.bound_wire_bytes, turn.bound_wire_bytes * 2),
        Some((turn.lower_bound_wire_bytes, turn.lower_bound_decode_bytes)),
    )
}

pub(super) fn target(input: &serde_json::Map<String, Value>) -> OpResult<Option<i64>> {
    input
        .get("targetTimelineEntryCount")
        .map(|v| {
            v.as_i64().filter(|n| (1..=100).contains(n)).ok_or_else(|| {
                super::failed("targetTimelineEntryCount must be an integer between 1 and 100.")
            })
        })
        .transpose()
}

/// Use the same size preflight and stream/image reconstruction as paged history,
/// but address a single item directly, regardless of its timeline grouping.
pub(crate) fn detail(conn: &Connection, params: &Value) -> OpResult<Value> {
    use rusqlite::OptionalExtension;
    let thread = crate::writer::req_str(params, "threadId")?;
    let id = crate::writer::req_str(params, "itemId")?;
    let caps =
        super::catalog_caps(params.get("caps")).ok_or_else(|| failed("Invalid history caps."))?;
    let tx = conn.unchecked_transaction().map_err(sql_failed)?;
    let Some(row)=tx.query_row(
        "SELECT item_id,position,type,state,NULL,NULL,parent_item_id FROM thread_runtime_items WHERE thread_id=? AND item_id=?",
        params![thread,id], read_runtime_item_row
    ).optional().map_err(sql_failed)? else {return Ok(Value::Null)};
    let meta = metadata(&tx, &thread, &row, TimelineKind::Item, false, false, 0)?;
    if let Some(error) = first_row_refusal(&tx, &thread, &meta, &caps)? {
        return Ok(error);
    }
    let mut previews = super::inline_images::Previews::new(params);
    let item = materialize(&tx, &thread, &row, false, false, &mut previews)?
        .ok_or_else(|| failed("Invalid history item identity or stream map."))?;
    let body = Value::Object(serde_json::Map::from_iter([
        ("item".to_owned(), item),
        ("position".to_owned(), json!(row.position)),
    ]));
    let sizes = super::catalog_measure(&json_string(&body));
    if sizes.0 > caps.max_wire || sizes.1 > caps.max_decode {
        return Ok(super::refusal::too_large(
            "runtime_item",
            &id,
            &caps,
            sizes,
            None,
        ));
    }
    tx.commit().map_err(sql_failed)?;
    Ok(previews.finish(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detail_enforces_negotiated_wire_and_decode_caps() -> Result<(), String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| e.to_string())?;
        conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
            .map_err(|e| e.to_string())?;
        crate::migrations::run_database_migrations(&conn, 0)?;
        conn.execute_batch(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at)
             VALUES ('p1', 'P', 'posix', '/tmp/p1', '2026-01-01T00:00:00.000Z');
             INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
             VALUES ('t1', 'p1', 'T', 'claude', '{}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
             INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams)
             VALUES ('t1', 'u1', 0, 'user_message', 'completed', '{}', '{\"text\":\"é🙂\"}');",
        )
        .map_err(|e| e.to_string())?;
        let read = |wire, decode| {
            detail(
                &conn,
                &json!({"threadId":"t1", "itemId":"u1", "caps":{
                    "maxWireBytes":wire, "maxDecodeBytes":decode, "softPackWireBytes":wire
                }}),
            )
            .map_err(|e| e.message)
        };
        let body = read(100_000, 100_000)?;
        let (wire, decode) = super::super::catalog_measure(&json_string(&body));
        assert_eq!(read(wire, decode)?, body);
        for (wire, decode) in [(wire - 1, decode), (wire, decode - 1)] {
            let refusal = read(wire, decode)?;
            let item = &refusal["$poracodeReadFailure"]["body"]["readItem"];
            assert_eq!(item["resource"], "runtime_item");
            assert_eq!(item["id"], "u1");
            assert_eq!(item["measurement"], "serialized-exact");
        }
        Ok(())
    }

    #[test]
    fn json_size_check_matches_serialized_bytes() {
        for value in [
            json!(""),
            json!("é🙂\n\"\\\u{1}"),
            json!({"é\n": [null, true, 0.000003, {"diff": "x".repeat(4096)}]}),
            json!([{}, [], "\\", 1e21]),
        ] {
            let size = json_string(&value).len();
            for limit in [0, size.saturating_sub(1), size, size + 1] {
                assert_eq!(json_fits(&value, limit), size <= limit);
            }
        }
    }

    #[test]
    fn borrowed_body_matches_page_serialization() {
        let notice = json!({"message": "é\n\"notice\"", "cost": 0.000003});
        for omitted in [false, true] {
            let window = Window {
                meta: vec![json!({"position": 9}), json!({"position": 4})],
                items: vec![json!({"text": "first\n\""}), json!({"text": "世界"})],
                omitted,
            };
            for count in 0..=window.items.len() {
                for compact in [false, true] {
                    for notice in [None, Some(&notice)] {
                        let mut page = serde_json::Map::new();
                        page.insert(
                            "items".into(),
                            Value::Array(window.items[..count].iter().rev().cloned().collect()),
                        );
                        if compact {
                            page.insert("historyProjection".into(), json!("details-v1"));
                        }
                        let cursor = if count > 0 && (omitted || count < window.meta.len()) {
                            window.meta[count - 1]["position"].clone()
                        } else {
                            Value::Null
                        };
                        page.insert("nextCursor".into(), cursor);
                        page.insert("reads".into(), json!(CATALOG_READS_CAPABILITY));
                        if let Some(value) = notice {
                            page.insert("runtimeNotice".into(), value.clone());
                        }
                        assert_eq!(
                            window.body(count, compact, notice),
                            json_string(&Value::Object(page)) + "\n"
                        );
                    }
                }
            }
        }
    }
}
