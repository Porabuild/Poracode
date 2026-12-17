//! Host-side counterpart of shared/handoffTranscript.ts. Keep one snapshot
//! from the original request through the newest turn, even during live writes.
use super::{assemble_streams, assistant_display_text_owned, parsed_payload};
use crate::writer::{OpResult, failed, req_str, sql_failed};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

const EARLIER: &str = "[earlier turns omitted]";
const GAP: &str = "[turns omitted]";
const SEP: &str = "\n\n";

fn utf16_len(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    }
}

/// The clients measure string lengths in UTF-16 units. Never split a scalar
/// when a limit lands in the middle of an astral character.
fn clip(text: &str, limit: usize, tail: bool) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    if tail {
        let start = text.len() - limit;
        if text.is_char_boundary(start) && text.as_bytes()[start..].is_ascii() {
            return format!("[message truncated]\n{}", &text[start..]);
        }
        let mut left = limit;
        for (i, c) in text.char_indices().rev() {
            if c.len_utf16() > left {
                return format!("[message truncated]\n{}", &text[i + c.len_utf8()..]);
            }
            left -= c.len_utf16();
        }
    } else {
        if text.is_char_boundary(limit) && text.as_bytes()[..limit].is_ascii() {
            return format!("{}\n[message truncated]", &text[..limit]);
        }
        let mut left = limit;
        for (i, c) in text.char_indices() {
            if c.len_utf16() > left {
                return format!("{}\n[message truncated]", &text[..i]);
            }
            left -= c.len_utf16();
        }
    }
    text.to_owned()
}

fn content(payload: &Value, assistant: Option<String>) -> String {
    let blocks_slice = payload["content"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if blocks_slice.is_empty() {
        return assistant.unwrap_or_default();
    }
    let include_text = assistant.is_none();
    let blocks = blocks_slice.iter();
    assistant
        .into_iter()
        .chain(blocks.filter_map(|block| {
            let field = |key: &str| block[key].as_str();
            match field("kind")? {
                "text" if include_text => Some(field("text")?.to_owned()),
                "file" => Some(format!("@{}", field("path")?)),
                "mcp" => Some(format!("@{}", field("name")?)),
                "thread" => {
                    let (id, title) = (field("threadId")?, field("title")?);
                    Some(format!("@{}", if title.is_empty() { id } else { title }))
                }
                "image" => Some(if let Some(path) = field("path") {
                    format!("@{path}")
                } else if let Some(name) = field("name") {
                    format!("[image: {name}]")
                } else {
                    "[image]".to_owned()
                }),
                _ => None,
            }
        }))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn render(kind: &str, payload: &Value, assistant: Option<String>, limit: usize) -> Option<String> {
    let text = |key: &str| payload[key].as_str().filter(|v| !v.is_empty());
    match kind {
        "user_message" | "assistant_message" => {
            let message = content(payload, assistant);
            if message.is_empty() {
                return None;
            }
            if kind == "user_message" {
                Some(format!("User:\n{}", clip(&message, limit, false)))
            } else {
                Some(format!("Assistant:\n{}", clip(&message, limit, true)))
            }
        }
        "plan" => {
            let lines = payload["steps"]
                .as_array()?
                .iter()
                .filter_map(|step| {
                    let status = step["status"].as_str().unwrap_or("pending");
                    Some(format!("- [{status}] {}", step["step"].as_str()?))
                })
                .collect::<Vec<_>>();
            (!lines.is_empty()).then(|| format!("Plan:\n{}", clip(&lines.join("\n"), limit, true)))
        }
        "goal" => {
            let status = payload["status"]
                .as_str()
                .map(|s| format!(" ({s})"))
                .unwrap_or_default();
            Some(format!(
                "Goal{status}:\n{}",
                clip(text("objective")?, limit, false)
            ))
        }
        "error" => Some(format!("Error:\n{}", clip(text("message")?, limit, false))),
        "provider_handoff" => Some(format!(
            "[Thread switched provider: {} → {}]",
            text("fromAgentKind")?,
            text("toAgentKind")?
        )),
        "model_switch" => Some(format!(
            "[Thread switched model: {} → {}]",
            text("fromModel")?,
            text("toModel")?
        )),
        "command_execution" => Some(clip(&format!("Command: {}", text("command")?), 500, false)),
        "file_change" => Some(clip(
            &format!(
                "File {}: {}",
                payload["changeKind"].as_str().unwrap_or("change"),
                text("path")?
            ),
            500,
            false,
        )),
        _ => None,
    }
}

fn first_request(db: &Connection, id: &str, limit: usize) -> OpResult<Option<(i64, String)>> {
    let mut stmt = db
        .prepare_cached(
            "SELECT rowid,payload FROM thread_runtime_items
        WHERE thread_id=? AND parent_item_id IS NULL AND type='user_message'
        ORDER BY position",
        )
        .map_err(sql_failed)?;
    let mut rows = stmt.query([id]).map_err(sql_failed)?;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let payload: Option<String> = row.get(1).map_err(sql_failed)?;
        if let Some(payload) = parsed_payload(payload.as_deref())
            && let Some(text) = render("user_message", &payload, None, limit)
        {
            return Ok(Some((row.get(0).map_err(sql_failed)?, text)));
        }
    }
    Ok(None)
}

enum Segment {
    Conversation(String),
    Activity(String),
    Gap,
}

fn take(remaining: &mut usize, text: &str) -> bool {
    let cost = utf16_len(text) + 2 * SEP.len() + EARLIER.len();
    if cost > *remaining {
        return false;
    }
    *remaining -= cost;
    true
}

fn join(mut newest: Vec<Segment>, mut remaining: usize) -> Option<String> {
    // Activity rows were collected before we knew the final conversation cost.
    // Keep only their newest contiguous suffix, preserving visible row gaps.
    for row in &mut newest {
        if let Segment::Activity(text) = row
            && !take(&mut remaining, text)
        {
            remaining = 0;
            *row = Segment::Gap;
        }
    }
    let mut result = String::new();
    let mut gap = false;
    for part in newest.into_iter().rev() {
        let text = match part {
            Segment::Gap => {
                gap = true;
                continue;
            }
            Segment::Activity(s) | Segment::Conversation(s) => s,
        };
        let first = result.is_empty();
        if !first {
            result.push_str(SEP);
        }
        if gap {
            result.push_str(if first { EARLIER } else { GAP });
            result.push_str(SEP);
            gap = false;
        }
        result.push_str(&text);
    }
    (!result.is_empty()).then_some(result)
}

fn thread_has_stream_heads(db: &Connection, id: &str) -> OpResult<bool> {
    let mut stmt = db
        .prepare_cached("SELECT 1 FROM thread_runtime_item_stream_heads WHERE thread_id=? LIMIT 1")
        .map_err(sql_failed)?;
    Ok(stmt
        .query_row([id], |row| row.get::<_, i64>(0))
        .optional()
        .map_err(sql_failed)?
        .is_some())
}

pub(crate) fn read(conn: &Connection, params: &Value) -> OpResult<Value> {
    let id = req_str(params, "threadId")?;
    let budget = params["maxChars"]
        .as_u64()
        .filter(|n| *n <= 4_000_000)
        .ok_or_else(|| failed("Invalid handoff transcript budget"))? as usize;
    if budget == 0 {
        return Ok(Value::Null);
    }
    let limit = budget.saturating_sub(100).min(6000);
    let db = conn.unchecked_transaction().map_err(sql_failed)?;
    let has_stream_heads = thread_has_stream_heads(&db, &id)?;
    let mut conversation = budget;
    let mut original =
        first_request(&db, &id, limit)?.filter(|(_, text)| take(&mut conversation, text));
    let mut activity = conversation;
    let mut newest = Vec::new();
    // Walk lightweight metadata. Do not select command output, image bytes
    // from the asset store, or older payloads in an already omitted range.
    let mut scan = db
        .prepare_cached(
            "SELECT rowid,type FROM thread_runtime_items
        WHERE thread_id=? AND parent_item_id IS NULL AND type IN (
          'user_message','assistant_message','plan','goal','error','provider_handoff',
          'model_switch','command_execution','file_change')
        ORDER BY position DESC",
        )
        .map_err(sql_failed)?;
    let mut hydrate = db
        .prepare_cached(if has_stream_heads {
            "SELECT item_id,state,payload,
        CASE WHEN type='assistant_message' THEN streams END
        FROM thread_runtime_items WHERE rowid=?"
        } else {
            "SELECT item_id,state,payload,
        CASE WHEN type='assistant_message'
              AND json_valid(streams)
              AND json_type(streams, '$.assistant_text') = 'text'
          THEN json_extract(streams, '$.assistant_text')
        END
        FROM thread_runtime_items WHERE rowid=?"
        })
        .map_err(sql_failed)?;
    let mut rows = scan.query([&id]).map_err(sql_failed)?;
    let mut conversation_full = false;
    let mut activity_full = false;
    while let Some(row) = rows.next().map_err(sql_failed)? {
        let key: i64 = row.get(0).map_err(sql_failed)?;
        if original.as_ref().is_some_and(|(first, _)| *first == key)
            && let Some((_, text)) = original.take()
        {
            newest.push(Segment::Conversation(text));
            continue;
        }
        let kind: String = row.get(1).map_err(sql_failed)?;
        let is_activity = matches!(kind.as_str(), "command_execution" | "file_change");
        let (left, full) = if is_activity {
            (&mut activity, &mut activity_full)
        } else {
            (&mut conversation, &mut conversation_full)
        };
        if *full && matches!(newest.last(), Some(Segment::Gap)) {
            continue;
        }
        let (item_id, completed, payload, seed) = hydrate
            .query_row([key], |item| {
                Ok((
                    item.get::<_, String>(0)?,
                    item.get::<_, String>(1)? == "completed",
                    item.get::<_, Option<String>>(2)?,
                    item.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(sql_failed)?;
        let payload = parsed_payload(payload.as_deref()).unwrap_or(Value::Null);
        let assistant = if kind == "assistant_message" {
            let stream = if has_stream_heads {
                let mut streams = assemble_streams(&db, &id, &item_id, seed.as_deref())?;
                streams
                    .remove("assistant_text")
                    .and_then(|value| match value {
                        Value::String(text) => Some(text),
                        _ => None,
                    })
            } else {
                seed
            };
            Some(assistant_display_text_owned(
                Some(&payload),
                stream,
                completed,
            ))
        } else {
            None
        };
        let Some(text) = render(&kind, &payload, assistant, limit) else {
            continue;
        };
        if *full || !take(left, &text) {
            *full = true;
            if !matches!(newest.last(), Some(Segment::Gap)) {
                newest.push(Segment::Gap);
            }
            if original.is_none() && activity_full && conversation_full {
                break;
            }
        } else if is_activity {
            newest.push(Segment::Activity(text));
        } else {
            newest.push(Segment::Conversation(text));
        }
    }
    Ok(join(newest, conversation).map_or(Value::Null, Value::String))
}
