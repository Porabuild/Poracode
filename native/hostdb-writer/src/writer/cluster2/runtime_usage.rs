//! Derive counts from the admitted transcript itself. A connection-local
//! journal carries partial tool calls across flushes and rolls back with a
//! rejected prefix. No content or arguments are retained in the journal.
use super::{OpResult, sql_failed};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use std::sync::LazyLock;

fn text<'a>(object: &'a Value, fields: &[&str]) -> Option<&'a str> {
    fields
        .iter()
        .filter_map(|field| object.get(field)?.as_str())
        .map(str::trim)
        .find(|s| !s.is_empty())
}

fn path_skill(path: &str) -> Option<&str> {
    static PREFIX: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:view(?:\s+\d+(?::\d+)?)?|read(?:ing)?|open(?:ing)?)[:\s]+")
    });
    let path = PREFIX
        .as_ref()
        .ok()?
        .find(path)
        .map_or(path, |m| &path[m.end()..])
        .trim()
        .trim_matches(['"', '\'', '\x60']);
    let mut parts = path.rsplit(['/', '\\']).filter(|part| !part.is_empty());
    if !parts.next()?.eq_ignore_ascii_case("skill.md") {
        return None;
    }
    let name = parts.next()?;
    (!name.starts_with('.')
        && !name.eq_ignore_ascii_case("skills")
        && parts.any(|part| part.eq_ignore_ascii_case("skills")))
    .then_some(name)
}

type Hit<'a> = (&'static str, Option<&'a str>);
fn generic(kind: &str, name: Option<&str>) -> bool {
    let name = name.unwrap_or_default().trim().to_ascii_lowercase();
    match kind {
        "message" | "goal" => false,
        "subagent" => matches!(name.as_str(), "" | "agent" | "task" | "subagent"),
        _ => name.is_empty() || name == kind,
    }
}

fn classify<'a>(ty: &str, p: &'a Value) -> Option<Hit<'a>> {
    match ty {
        "user_message" => return Some(("message", None)),
        "goal" => return (text(p, &["action"]) == Some("set")).then_some(("goal", None)),
        "tool_call" | "dynamic_tool_call" | "mcp_tool_call" => {}
        _ => return None,
    }
    let name = text(p, &["name"]).unwrap_or_default();
    let title = text(p, &["title"]).unwrap_or_default();
    let args = &p["args"];
    let server = name
        .strip_prefix("mcp__")
        .and_then(|s| s.split_once("__"))
        .map(|(s, _)| s)
        .filter(|s| !s.is_empty())
        .or_else(|| text(p, &["serverId", "server"]))
        .or_else(|| text(args, &["serverId", "server"]));
    if ty == "mcp_tool_call" || server.is_some() {
        return Some(("mcp", Some(server.unwrap_or("mcp"))));
    }
    let skill = text(args, &["skill", "name"])
        .or_else(|| {
            text(
                args,
                &[
                    "file_path",
                    "filePath",
                    "path",
                    "relative_path",
                    "relativePath",
                    "notebook_path",
                    "notebookPath",
                ],
            )
            .and_then(path_skill)
        })
        .or_else(|| path_skill(title))
        .or_else(|| path_skill(name));
    static LOADED: LazyLock<Result<Regex, regex::Error>> =
        LazyLock::new(|| Regex::new(r"(?i)^(loaded|using) skill\b"));
    static TITLE: LazyLock<Result<Regex, regex::Error>> =
        LazyLock::new(|| Regex::new(r"(?i)^(?:(?:loaded|using) skill[:\s]*|skill:\s*|skill$)"));
    let lower = name.to_ascii_lowercase();
    if lower == "skill"
        || LOADED
            .as_ref()
            .is_ok_and(|pattern| pattern.is_match(name) || pattern.is_match(title))
        || skill.is_some()
    {
        let label = skill.unwrap_or_else(|| {
            TITLE
                .as_ref()
                .ok()
                .and_then(|pattern| pattern.find(title))
                .map_or(title, |m| &title[m.end()..])
                .trim()
        });
        return Some((
            "skill",
            Some(if label.is_empty() { "skill" } else { label }),
        ));
    }
    if lower == "workflow" {
        return Some((
            "workflow",
            Some(text(args, &["name", "description"]).unwrap_or("workflow")),
        ));
    }
    let agent = text(args, &["subagent_type", "agent_type", "agentType"]);
    if p["isSubAgent"] == true
        || matches!(
            lower.as_str(),
            "task" | "agent" | "collabagenttoolcall" | "collab agent tool call"
        )
        || agent.is_some()
    {
        return Some((
            "subagent",
            Some(
                agent
                    .or_else(|| text(args, &["description", "prompt"]))
                    .unwrap_or("subagent"),
            ),
        ));
    }
    None
}

fn emit(
    db: &Connection,
    id: &str,
    ts: i64,
    kind: &str,
    name: Option<&str>,
    amount: i64,
) -> OpResult<bool> {
    let written=db.prepare_cached("INSERT INTO usage_events(ts,kind,provider,model,mode,fast,effort,name,value)
    SELECT ?2,?3,agent_kind,json_extract(config,'$.model'),CASE WHEN presentation_mode='gui' THEN 'chat' ELSE 'cli' END,
    CASE WHEN ?3='turn' AND json_type(config,'$.fast')='true' THEN 1 ELSE 0 END,
    CASE WHEN ?3='turn' THEN json_extract(config,'$.effort') END,?4,?5 FROM threads WHERE id=?1").map_err(sql_failed)?
    .execute(params![id,ts,kind,name,amount]).map_err(sql_failed)?;
    Ok(written != 0)
}

fn turn(db: &Connection, id: &str, event: &Value, ts: i64) -> OpResult<bool> {
    let Some(turn) = event["turnId"].as_str() else {
        return Ok(false);
    };
    db.prepare_cached(
        "INSERT OR IGNORE INTO temp.profile_observations(thread_id,lane,key,ts) VALUES (?,0,?,?)",
    )
    .map_err(sql_failed)?
    .execute(params![id, turn, ts])
    .map_err(sql_failed)?;
    if event["type"] == "turn.completed" {
        let start=db.prepare_cached("UPDATE temp.profile_observations SET done=1 WHERE thread_id=? AND lane=0 AND key=? AND done=0 RETURNING ts").map_err(sql_failed)?
        .query_row([id,turn],|row|row.get::<_,i64>(0)).optional().map_err(sql_failed)?;
        if let Some(start) = start
            && event["state"] == "completed"
        {
            return emit(db, id, ts, "turn", None, ts.saturating_sub(start).max(0));
        }
    }
    Ok(false)
}

fn item(db: &Connection, id: &str, event: &Value, ts: i64) -> OpResult<bool> {
    let Some(key) = event["itemId"].as_str() else {
        return Ok(false);
    };
    if let Some(ty) = event["itemType"]
        .as_str()
        .filter(|_| event["type"] == "item.started")
    {
        if !matches!(
            ty,
            "goal" | "user_message" | "tool_call" | "dynamic_tool_call" | "mcp_tool_call"
        ) {
            return Ok(false);
        }
        db.prepare_cached(
            "INSERT OR IGNORE INTO temp.profile_observations(thread_id,lane,key,ty)VALUES(?,1,?,?)",
        )
        .map_err(sql_failed)?
        .execute([id, key, ty])
        .map_err(sql_failed)?;
    }
    let Some((ty,prior))=db.prepare_cached("SELECT ty,kind FROM temp.profile_observations WHERE thread_id=? AND lane=1 AND key=? AND done=0").map_err(sql_failed)?
        .query_row([id,key],|row|Ok((row.get::<_,String>(0)?,row.get::<_,Option<String>>(1)?))).optional().map_err(sql_failed)? else{return Ok(false)};
    let final_event = event["type"] == "item.completed";
    let hit = classify(&ty, &event["payload"]);
    let mut recorded = false;
    if let Some((kind, name)) = hit
        && !generic(kind, name)
    {
        recorded = emit(db, id, ts, kind, name, 1)?;
    } else if final_event {
        if let Some(kind) = prior.as_deref().or(hit.map(|(kind, _)| kind))
            && kind != "mcp"
        {
            recorded = emit(db, id, ts, kind, Some(kind), 1)?;
        }
    } else {
        if let Some((kind, _)) = hit
            && prior.is_none()
        {
            db.prepare_cached("UPDATE temp.profile_observations SET kind=? WHERE thread_id=? AND lane=1 AND key=?").map_err(sql_failed)?
              .execute([kind,id,key]).map_err(sql_failed)?;
        }
        return Ok(false);
    }
    db.prepare_cached(
        "UPDATE temp.profile_observations SET done=1 WHERE thread_id=? AND lane=1 AND key=?",
    )
    .map_err(sql_failed)?
    .execute([id, key])
    .map_err(sql_failed)?;
    Ok(recorded)
}

fn collect(db: &Connection, batches: &[super::ParsedBatch], times: &Value) -> OpResult<bool> {
    db.execute_batch("CREATE TEMP TABLE IF NOT EXISTS profile_observations(
      thread_id TEXT NOT NULL,lane INTEGER NOT NULL,key TEXT NOT NULL,ts INTEGER,ty TEXT,kind TEXT,done INTEGER NOT NULL DEFAULT 0,UNIQUE(thread_id,lane,key))").map_err(sql_failed)?;
    let mut recorded = false;
    for (index, batch) in batches.iter().enumerate() {
        let Some(clock) = times[index].as_array() else {
            continue;
        };
        for (event, stamp) in batch.events.iter().zip(clock) {
            let Some(ts) = stamp.as_i64() else { continue };
            recorded |= match event["type"].as_str() {
                Some("turn.started" | "turn.completed") => turn(db, &batch.thread_id, event, ts)?,
                Some("item.started" | "item.updated" | "item.completed") => {
                    item(db, &batch.thread_id, event, ts)?
                }
                _ => false,
            };
        }
    }
    db.execute("DELETE FROM temp.profile_observations WHERE rowid <= (SELECT max(rowid)-20000 FROM temp.profile_observations)",[]).map_err(sql_failed)?;
    Ok(recorded)
}

/// Keep statistics best-effort without releasing the outer transcript lock.
/// A failed savepoint rollback must propagate to the owner of the transaction.
pub(super) fn capture(
    db: &Connection,
    batches: &[super::ParsedBatch],
    times: &Value,
) -> OpResult<Option<bool>> {
    if !times.is_array() {
        return Ok(Some(false));
    }
    db.execute_batch("SAVEPOINT profile_usage")
        .map_err(sql_failed)?;
    let recorded = collect(db, batches, times).ok();
    if recorded.is_none() {
        db.execute_batch("ROLLBACK TO profile_usage")
            .map_err(sql_failed)?;
    }
    db.execute_batch("RELEASE profile_usage")
        .map_err(sql_failed)?;
    Ok(recorded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn provider_names_and_paths_are_classified_without_content() {
        for (payload, kind, name) in [
            (
                json!({"name":"read","args":{"file_path":r"C:\Tools\Skills\review\SKILL.md"}}),
                "skill",
                "review",
            ),
            (json!({"name":"mcp__desktop__list"}), "mcp", "desktop"),
            (
                json!({"name":"Task","args":{"subagent_type":"audit"}}),
                "subagent",
                "audit",
            ),
            (
                json!({"name":"Workflow","args":{"description":"Run review"}}),
                "workflow",
                "Run review",
            ),
            (json!({"title":"Loaded skill: deploy"}), "skill", "deploy"),
        ] {
            assert_eq!(classify("tool_call", &payload), Some((kind, Some(name))));
        }
    }
}
