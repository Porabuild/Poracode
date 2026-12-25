//! Display-only recovery for older SDK records. Never evaluate scripts or open paths.
use super::super::{Projection, check_text};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub(crate) fn server_label(server: &str) -> &str {
    let name = server.strip_prefix("claude_ai_").unwrap_or(server);
    name.strip_prefix("plugin_")
        .and_then(|s| s.split_once('_'))
        .filter(|(plugin, _)| !plugin.is_empty())
        .map_or(name, |(_, tail)| tail)
}

pub(crate) fn is_workflow(p: &Value) -> bool {
    p["name"] == "Workflow"
}

pub(crate) fn is_rejection(s: &str) -> bool {
    pattern!(r"(?is)<tool_use_error>.*?</tool_use_error>").is_match(s)
}

fn nonempty(s: &str) -> Option<&str> {
    let s = s.trim();
    (!s.is_empty()).then_some(s)
}

fn valid_fields(obj: &Value, keys: &[&str]) -> bool {
    obj.is_object() && keys.iter().all(|k| obj.get(k).is_none_or(Value::is_string))
}

pub(crate) fn workflow(p: &Value, version: u64) -> Projection {
    let meta = &p["workflow"];
    if (!is_workflow(p) && !meta.is_object())
        || p.get("status")
            .is_some_and(|s| !matches!(s.as_str(), Some("success" | "running" | "error")))
        || !valid_fields(p, &["serverId", "title"])
        || p.get("workflow").is_some_and(|v| {
            !valid_fields(
                v,
                &["runId", "transcriptDir", "summary", "name", "scriptPath"],
            ) || v.get("liveDescriptions").is_some_and(|list| {
                !list
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_string))
            })
        })
        || p.get("progress")
            .is_some_and(|v| !valid_fields(v, &["description", "lastToolName", "summary"]))
    {
        return Err("unsupported");
    }
    let result = p["result"].as_str().unwrap_or_default();
    let line = |re: &regex::Regex| {
        re.captures(result)
            .and_then(|m| m.get(1))
            .and_then(|s| nonempty(s.as_str()))
    };
    let id = meta["runId"]
        .as_str()
        .or_else(|| line(pattern!(r"(?m)^Run ID:\s*(\S+)")));
    let dir = meta["transcriptDir"]
        .as_str()
        .or_else(|| line(pattern!(r"(?m)^Transcript dir:\s*(.+)")));
    let summary = meta["summary"]
        .as_str()
        .and_then(nonempty)
        .or_else(|| p["progress"]["description"].as_str().and_then(nonempty))
        .or_else(|| line(pattern!(r"(?m)^Summary:\s*(.+)")));
    if version == 3 {
        let id = id.ok_or("unsupported")?.trim();
        let dir = dir
            .ok_or("unsupported")?
            .trim()
            .trim_end_matches(['/', '\\']);
        if matches!(id, "" | "." | "..")
            || id.contains(['/', '\\', '\0'])
            || dir.contains('\0')
            || !pattern!(r"^.+[\\/]subagents[\\/]workflows[\\/]([^\\/]+)$")
                .captures(dir)
                .is_some_and(|m| &m[1] == id)
        {
            return Err("unsupported");
        }
        check_text(id, 512)?;
        check_text(dir, 4096)?;
        let mut registration = json!({"runId":id,"transcriptDir":dir});
        if let Some(s) = summary.or_else(|| meta["summary"].as_str()) {
            check_text(s, 4096)?;
            registration["summary"] = json!(s);
        }
        if let Some(name) = meta["name"].as_str() {
            check_text(name, 512)?;
            registration["name"] = json!(name);
        }
        return Ok(json!({"header":{"workflow":registration}}));
    }
    let script = p["args"]["script"].as_str().unwrap_or_default();
    let description = summary
        .or_else(|| literal(script, "description"))
        .or_else(|| p["args"]["description"].as_str().and_then(nonempty));
    let mut view = json!({});
    for (field, s, max) in [
        ("runId", id, 512),
        ("transcriptDir", dir, 4096),
        ("description", description, 4096),
    ] {
        if let Some(s) = s.filter(|s| !s.is_empty()) {
            check_text(s, max)?;
            view[field] = json!(s);
        }
    }
    let mut phases = Vec::new();
    let mut titles = HashMap::new();
    if let Some(block) = pattern!(r"(?s)phases\s*:\s*\[(.*?)\]").captures(script) {
        for object in pattern!(r"(?s)\{(.*?)\}").captures_iter(&block[1]) {
            if let Some(title) = literal(&object[1], "title") {
                if phases.len() >= 256 {
                    return Err("too_large");
                }
                check_text(title, 512)?;
                titles.insert(title.to_lowercase(), title.to_owned());
                let mut phase = json!({"title":title});
                if let Some(detail) = literal(&object[1], "detail") {
                    check_text(detail, 4096)?;
                    phase["detail"] = json!(detail);
                }
                phases.push(phase);
            }
        }
    }
    let planned = planned_agents(script)?;
    let mut live = Vec::new();
    if planned.is_empty() {
        let mut seen = HashSet::new();
        for observation in meta["liveDescriptions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if let Some((prefix, label)) = observation.split_once(':')
                && let Some(title) = titles.get(&prefix.trim().to_lowercase())
                && let Some(label) = nonempty(label)
                && seen.insert(label)
            {
                if live.len() >= 1024 {
                    return Err("too_large");
                }
                check_text(label, 4096)?;
                live.push(json!({"label":label,"phaseTitle":title}));
            }
        }
    }
    view["phases"] = Value::Array(phases);
    view["plannedAgents"] = Value::Array(planned);
    view["liveAgents"] = Value::Array(live);
    Ok(json!({"header":{"workflowView":view}}))
}

fn literal<'a>(script: &'a str, key: &str) -> Option<&'a str> {
    for (offset, _) in script.match_indices(key) {
        let Some(value) = script[offset + key.len()..]
            .trim_start()
            .strip_prefix(':')
            .map(str::trim_start)
        else {
            continue;
        };
        let Some(quote @ ('\'' | '"' | '`')) = value.chars().next() else {
            continue;
        };
        let mut escaped = false;
        for (i, c) in value[1..].char_indices() {
            if !escaped && c == quote {
                return nonempty(&value[1..1 + i]);
            }
            escaped = !escaped && c == '\\';
        }
        return None;
    }
    None
}

fn planned_agents(script: &str) -> Result<Vec<Value>, &'static str> {
    let mut planned = Vec::new();
    let mut arrays = HashMap::new();
    for array in pattern!(r"(?s)const\s+(\w+)\s*=\s*\[(.*?)\]\s*(?:\n|$)").captures_iter(script) {
        let (_, [name, items]) = array.extract();
        arrays.insert(name, items);
    }
    let mut scanned = 0;
    for call in pattern!(
        r"(?s)pipeline\s*\(\s*(\w+)\s*,\s*(\w+)\s*=>\s*agent\(.*?\{\s*(.*?label\s*:.*?)\}\s*\)"
    )
    .captures_iter(script)
    {
        let Some(array) = arrays.get(&call[1]) else {
            continue;
        };
        let options = &call[3];
        let Some(expr) = pattern!(r"label\s*:\s*([^,\n}]+)").captures(options) else {
            continue;
        };
        for object in pattern!(r"(?s)\{(.*?)\}").captures_iter(array) {
            scanned += object[1].len() + options.len() + 1;
            if scanned > 16 * 1024 * 1024 {
                return Err("too_large");
            }
            let fields = ["key", "title", "model"].map(|key| (key, literal(&object[1], key)));
            if fields.iter().all(|(_, v)| v.is_none()) {
                continue;
            }
            let mut label = String::new();
            for part in expr[1].split('+').map(str::trim) {
                if part.len() >= 2
                    && part.starts_with(['\'', '"', '`'])
                    && part.as_bytes().first() == part.as_bytes().last()
                {
                    label.push_str(&part[1..part.len() - 1]);
                } else if let Some((alias, key)) = part.split_once('.')
                    && alias == &call[2]
                    && let Some((_, Some(s))) = fields.iter().find(|(k, _)| *k == key)
                {
                    label.push_str(s);
                }
                if label.len() > 16384 {
                    return Err("too_large");
                }
            }
            let Some(label) = nonempty(&label) else {
                continue;
            };
            if planned.len() >= 1024 {
                return Err("too_large");
            }
            check_text(label, 4096)?;
            let mut agent = json!({"label":label});
            for (key, field) in [("phase", "phaseTitle"), ("model", "model")] {
                if let Some(s) = literal(options, key) {
                    check_text(s, 512)?;
                    agent[field] = json!(s);
                }
            }
            planned.push(agent);
        }
    }
    Ok(planned)
}
