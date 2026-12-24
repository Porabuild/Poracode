//! What a workflow's transcript directory says about its agents, for the chats
//! merged into a manifest and for the run shown before a manifest exists.
//! Agents keep the order of the journal, or of the directory, so that rows do
//! not move between polls.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde_json::{Map, Value, json};

/// Agents in a stable order, keyed by id.
pub(super) type Agents = Vec<(String, Value)>;

/// Started and finished agents in the order `journal.jsonl` first names them.
pub(super) fn journal_agents(dir: &Path) -> Agents {
    let mut agents: Agents = Vec::new();
    let Ok(raw) = fs::read_to_string(dir.join("journal.jsonl")) else {
        return agents;
    };
    let mut at = BTreeMap::<String, usize>::new();
    for line in raw.lines() {
        let Ok(record) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let (Some(id), Some(kind)) = (record["agentId"].as_str(), record["type"].as_str()) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let mut agent = json!({ "agentId": id, "label": id });
        match kind {
            "started" if at.contains_key(id) => continue,
            "started" => agent["state"] = json!("running"),
            "result" => {
                agent["state"] = json!("done");
                if let Some(result) = unknown_text(&record["result"]).filter(|s| !s.is_empty()) {
                    agent["resultPreview"] = json!(result);
                }
            }
            "error" | "failed" => agent["state"] = json!("failed"),
            _ => continue,
        }
        if let Some(&index) = at.get(id) {
            agents[index].1 = agent;
        } else {
            at.insert(id.to_owned(), agents.len());
            agents.push((id.to_owned(), agent));
        }
    }
    agents
}

/// The `<id>` of every `agent-<id><suffix>` file, sorted.
fn agent_files(dir: &Path, suffix: &str) -> Vec<(String, std::path::PathBuf)> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let id = name.strip_prefix("agent-")?.strip_suffix(suffix)?;
            (!id.is_empty() && !id.contains('.')).then(|| (id.to_owned(), entry.path()))
        })
        .collect();
    files.sort();
    files
}

pub(super) fn transcript_agents(dir: &Path) -> Agents {
    agent_files(dir, ".jsonl")
        .into_iter()
        .filter_map(|(id, path)| {
            let raw = fs::read_to_string(path).ok()?;
            let agent = transcript_agent(&id, &raw);
            Some((id, agent))
        })
        .collect()
}

/// Agents known only to have started.
pub(super) fn started_agents(dir: &Path) -> Vec<Value> {
    agent_files(dir, ".meta.json")
        .into_iter()
        .map(|(id, _)| json!({ "agentId": id, "label": id, "state": "running" }))
        .collect()
}

fn transcript_agent(agent_id: &str, raw: &str) -> Value {
    let mut chat = Vec::<Value>::new();
    let mut model = None;
    let mut prompt = None;
    let mut result = None;
    let mut last_tool = None;
    let mut started_at = None;
    let mut last_progress_at = None;
    let mut tokens = 0_u64;
    let mut tool_calls = 0_u64;

    for line in raw.lines() {
        let Ok(record) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let timestamp = record["timestamp"].as_str().filter(|s| !s.is_empty());
        if let Some(at) = timestamp.and_then(|s| s.parse::<jiff::Timestamp>().ok()) {
            started_at.get_or_insert(at.as_millisecond());
            last_progress_at = Some(at.as_millisecond());
        }
        let Some(role @ ("user" | "assistant")) = record["type"].as_str() else {
            continue;
        };
        let Some(message) = record["message"].as_object() else {
            continue;
        };
        if role == "assistant" {
            if let Some(name) = message.get("model").and_then(Value::as_str) {
                model = Some(name.to_owned());
            }
            if let Some(usage) = message.get("usage") {
                for key in [
                    "input_tokens",
                    "output_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                ] {
                    tokens += usage[key].as_u64().unwrap_or(0);
                }
            }
        }
        let mut entry = |mut fields: Map<String, Value>| {
            if let Some(at) = timestamp {
                fields.insert("timestamp".to_owned(), json!(at));
            }
            chat.push(Value::Object(fields));
        };
        let mut said = |text: &str, result: &mut Option<String>| {
            if role == "user" {
                prompt.get_or_insert_with(|| text.to_owned());
            } else {
                *result = Some(text.to_owned());
            }
        };
        let Some(content) = message.get("content") else {
            continue;
        };
        if let Some(text) = content.as_str() {
            said(text, &mut result);
            entry(fields(&[("role", Some(role)), ("text", Some(text))]));
            continue;
        }
        for part in content.as_array().into_iter().flatten() {
            match part["type"].as_str() {
                Some("text") => {
                    let Some(text) = part["text"].as_str().filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    said(text, &mut result);
                    entry(fields(&[("role", Some(role)), ("text", Some(text))]));
                }
                Some("tool_use") => {
                    tool_calls += 1;
                    let name = part["name"].as_str().filter(|s| !s.is_empty());
                    let input = unknown_text(&part["input"]);
                    if let Some(name) = name {
                        last_tool = Some(name.to_owned());
                    }
                    // A structured result is the agent's answer.
                    if name == Some("StructuredOutput") && input.is_some() {
                        result.clone_from(&input);
                    }
                    entry(fields(&[
                        ("role", Some("tool")),
                        ("title", name),
                        ("text", input.as_deref()),
                    ]));
                }
                Some("tool_result") => {
                    let text = unknown_text(&part["content"]);
                    entry(fields(&[
                        ("role", Some("tool")),
                        ("title", Some("Tool result")),
                        ("text", text.as_deref()),
                    ]));
                }
                _ => {}
            }
        }
    }

    let (label, phase) = prompt
        .as_deref()
        .and_then(inferred_metadata)
        .map_or((agent_id.to_owned(), None), |(label, phase)| {
            (label, Some(phase))
        });
    let mut agent = json!({ "agentId": agent_id, "label": label, "state": "running" });
    if let Some(phase) = phase {
        agent["phaseTitle"] = json!(phase);
    }
    if let Some(model) = model {
        agent["model"] = json!(model);
    }
    if let Some(at) = started_at {
        agent["startedAt"] = json!(at);
    }
    if let Some(at) = last_progress_at {
        agent["lastProgressAt"] = json!(at);
    }
    if tokens > 0 {
        agent["tokens"] = json!(tokens);
    }
    if tool_calls > 0 {
        agent["toolCalls"] = json!(tool_calls);
    }
    if let Some(tool) = last_tool {
        agent["lastToolName"] = json!(tool);
    }
    if let Some(prompt) = prompt {
        agent["promptPreview"] = json!(preview_text(&prompt));
    }
    if let Some(result) = result {
        agent["resultPreview"] = json!(preview_text(&result));
    }
    if !chat.is_empty() {
        agent["chat"] = Value::Array(chat);
    }
    agent
}

fn fields(pairs: &[(&str, Option<&str>)]) -> Map<String, Value> {
    pairs
        .iter()
        .filter_map(|(key, value)| Some(((*key).to_owned(), json!((*value)?))))
        .collect()
}

fn unknown_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        other => Some(other.to_string()),
    }
}

fn preview_text(text: &str) -> String {
    let trimmed = text.trim();
    match trimmed.char_indices().nth(1000) {
        Some((end, _)) => format!("{}...", &trimmed[..end]),
        None => trimmed.to_owned(),
    }
}

/// The label and phase a review workflow's prompt implies.
fn inferred_metadata(prompt: &str) -> Option<(String, &'static str)> {
    let lower = prompt.to_ascii_lowercase();
    // The text of `prompt` after `marker`, matched without regard to case.
    let after = |marker: &str| {
        lower
            .find(&marker.to_ascii_lowercase())
            .map(|at| &prompt[at + marker.len()..])
    };
    let quoted = |rest: &str| {
        rest.split_once('"')
            .map(|(text, _)| text.to_owned())
            .filter(|text| !text.is_empty())
    };
    let line = |name: &str| {
        prompt.lines().find_map(|line| {
            line.get(..name.len())
                .filter(|head| head.eq_ignore_ascii_case(name))
                .map(|_| line[name.len()..].trim())
                .filter(|value| !value.is_empty())
        })
    };
    let starts = |marker: &str| lower.starts_with(&marker.to_ascii_lowercase());

    if starts("You are the \"")
        && let Some(rest) = after("You are the \"")
        && let Some((name, tail)) = rest.split_once('"')
        && !name.is_empty()
        && tail.to_ascii_lowercase().starts_with(" reviewer")
    {
        return Some((format!("review:{}", slug(name)), "Review"));
    }
    if starts("Adversarially verify") {
        let finding = after("Finding:")
            .and_then(|rest| rest.trim_start().strip_prefix('"'))
            .and_then(quoted)
            .map_or_else(|| "finding".to_owned(), |finding| slug(&finding));
        return Some((format!("verify:{finding}"), "Verify"));
    }
    if lower.contains("a reviewer claims this issue") {
        let title = line("Title:").map_or_else(|| "finding".to_owned(), slug);
        return Some((format!("verify:{title}"), "Verify"));
    }
    if starts("You are reviewing") {
        let key = review_key(&lower, line("Focus:"));
        let label = key.map_or_else(|| "review".to_owned(), |key| format!("review:{key}"));
        return Some((label, "Review"));
    }
    None
}

fn review_key(lower_prompt: &str, focus: Option<&str>) -> Option<String> {
    for (marker, key) in [
        ("focus only on correctness bugs", "correctness"),
        ("focus on react/state issues", "react-state"),
        (
            "focus on data-contract and parsing robustness",
            "parsing-ipc",
        ),
        (
            "assess whether the new/changed tests actually cover",
            "tests",
        ),
    ] {
        if lower_prompt.contains(marker) {
            return Some(key.to_owned());
        }
    }
    let focus = focus?;
    let lower = focus.to_ascii_lowercase();
    for (markers, key) in [
        (
            &[
                "logic bugs",
                "incorrect parsing",
                "off-by-one",
                "async races",
            ][..],
            "correctness",
        ),
        (
            &[
                "shared contract",
                "ipc schema",
                "workflowtranscript",
                "schemas.ts",
            ][..],
            "contracts",
        ),
        (
            &[
                "renderer state",
                "workflowrunstore",
                "useworkflowrun",
                "stale closures",
            ][..],
            "react-state",
        ),
        (
            &["test coverage", "new/changed tests", "untested"][..],
            "tests",
        ),
    ] {
        if markers.iter().any(|marker| lower.contains(marker)) {
            return Some(key.to_owned());
        }
    }
    Some(slug(focus))
}

fn slug(text: &str) -> String {
    text.to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

pub(super) fn merge_into_run(run: &mut Value, transcripts: &Agents) {
    let by_id: BTreeMap<&str, &Value> = transcripts
        .iter()
        .map(|(id, agent)| (id.as_str(), agent))
        .collect();
    if by_id.is_empty() {
        return;
    }
    let merge_all = |agents: &mut Value| {
        for agent in agents.as_array_mut().into_iter().flatten() {
            if let Some(&fallback) = agent["agentId"].as_str().and_then(|id| by_id.get(id)) {
                merge_agent(agent, fallback);
            }
        }
    };
    if let Some(phases) = run.get_mut("phases").and_then(Value::as_array_mut) {
        for phase in phases {
            if let Some(agents) = phase.get_mut("agents") {
                merge_all(agents);
            }
        }
    }
    if let Some(unphased) = run.get_mut("unphasedAgents") {
        merge_all(unphased);
    }
}

/// Fills `primary` from `fallback`, which also supplies the chat and a label
/// better than the agent's id.
fn merge_agent(primary: &mut Value, fallback: &Value) {
    let (Some(map), Some(fallback)) = (primary.as_object_mut(), fallback.as_object()) else {
        return;
    };
    let unnamed = map.get("label") == map.get("agentId");
    let named = fallback.get("label") != fallback.get("agentId");
    for (key, value) in fallback {
        if key == "chat" || (key == "label" && unnamed && named) || !map.contains_key(key) {
            map.insert(key.clone(), value.clone());
        }
    }
}

/// Journal agents first, then those only a transcript knows.
pub(super) fn merge_journal(mut journal: Agents, transcripts: Agents) -> Vec<Value> {
    let at: BTreeMap<String, usize> = journal
        .iter()
        .enumerate()
        .map(|(index, (id, _))| (id.clone(), index))
        .collect();
    for (id, transcript) in transcripts {
        match at.get(&id) {
            Some(&index) => merge_agent(&mut journal[index].1, &transcript),
            None => journal.push((id, transcript)),
        }
    }
    journal.into_iter().map(|(_, agent)| agent).collect()
}

/// The running run of a manifest that is not written yet.
pub(super) fn inflight_run(manifest_path: &str, agents: Vec<Value>) -> Value {
    let run_id = Path::new(manifest_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let agent_count = agents.len();
    let mut phases: Vec<(String, Vec<Value>)> = Vec::new();
    let mut unphased = Vec::new();
    for agent in agents {
        let Some(title) = agent["phaseTitle"].as_str().map(str::to_owned) else {
            unphased.push(agent);
            continue;
        };
        match phases.iter_mut().find(|(name, _)| *name == title) {
            Some((_, members)) => members.push(agent),
            None => phases.push((title, vec![agent])),
        }
    }
    let phases: Vec<Value> = phases
        .into_iter()
        .map(|(title, agents)| json!({ "title": title, "agents": agents }))
        .collect();
    json!({
        "runId": run_id,
        "status": "running",
        "agentCount": agent_count,
        "phases": phases,
        "unphasedAgents": unphased,
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn turn(role: &str, at: &str, content: Value) -> String {
        json!({ "type": role, "timestamp": at, "message": { "content": content } }).to_string()
    }

    #[test]
    fn a_run_without_a_manifest_keeps_journal_order_and_groups_its_agents() {
        let dir = tempfile::tempdir().expect("tempdir");
        let ids = ["zed", "amy", "mid", "bob"];
        let journal: Vec<String> = ids
            .iter()
            .map(|id| json!({ "type": "started", "agentId": id }).to_string())
            .chain([json!({ "type": "result", "agentId": "zed", "result": "ok" }).to_string()])
            .collect();
        fs::write(dir.path().join("journal.jsonl"), journal.join("\n")).expect("journal");
        fs::write(
            dir.path().join("agent-amy.jsonl"),
            [
                turn(
                    "user",
                    "2026-01-02T03:04:05.000Z",
                    json!("You are the \"Type Safety\" reviewer."),
                ),
                turn(
                    "assistant",
                    "2026-01-02T03:04:07.500Z",
                    json!([{ "type": "tool_use", "name": "StructuredOutput",
                             "input": { "findings": 0 } }]),
                ),
            ]
            .join("\n"),
        )
        .expect("transcript");

        let run = inflight_run(
            "/runs/wf_7.json",
            merge_journal(journal_agents(dir.path()), transcript_agents(dir.path())),
        );

        assert_eq!(run["runId"], "wf_7");
        assert_eq!(run["agentCount"], 4);
        let unphased: Vec<&str> = run["unphasedAgents"]
            .as_array()
            .expect("agents")
            .iter()
            .filter_map(|agent| agent["agentId"].as_str())
            .collect();
        assert_eq!(unphased, ["zed", "mid", "bob"]);
        assert_eq!(run["unphasedAgents"][0]["state"], "done");
        assert_eq!(run["phases"][0]["title"], "Review");
        let amy = &run["phases"][0]["agents"][0];
        assert_eq!(amy["label"], "review:type-safety");
        assert_eq!(amy["startedAt"], 1_767_323_045_000_i64);
        assert_eq!(amy["lastProgressAt"], 1_767_323_047_500_i64);
        assert_eq!(amy["resultPreview"], r#"{"findings":0}"#);
    }

    #[test]
    fn review_prompts_name_their_agents() {
        for (prompt, label) in [
            (
                "Adversarially verify this. Finding: \"Off by one\"",
                "verify:off-by-one",
            ),
            (
                "A reviewer claims this issue.\nTitle: Lost write\n",
                "verify:lost-write",
            ),
            (
                "You are reviewing a diff.\nFocus: untested paths",
                "review:tests",
            ),
            ("You are reviewing a diff.", "review"),
        ] {
            assert_eq!(
                inferred_metadata(prompt).map(|(label, _)| label).as_deref(),
                Some(label),
                "{prompt}"
            );
        }
        assert_eq!(inferred_metadata("Fix the bug"), None);
    }
}
