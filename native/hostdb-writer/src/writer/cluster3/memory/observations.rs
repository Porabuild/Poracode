//! Deterministic user preference extraction and model observation parsing.
use super::{
    OpResult, Value, failed, is_ephemeral_code_inventory, is_low_signal_statement,
    is_turn_noise_or_boilerplate, json, skill_slug, statement,
};
use regex::Regex;
use serde_json::Map;
use std::sync::LazyLock;

use super::transcript::{INJECTION, SECRET, sanitize_memory_summary, utf16_prefix};
static USER_LABEL: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r"(?i)^user:\s*(.*)$"));
/// Clean durable-rule patterns for offline/fallback extraction. Deliberately
/// excludes loose mid-sentence `do not` / `don't` / `instead of` chatter that
/// belongs to the capture model instead of verbatim promotion.
static EXPLICIT: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:^\s*(?:always|never|stop\s+using|do\s+not\s+use|don't\s+use|i\s+prefer|i\s+always|i\s+never|we\s+use|we\s+prefer|we\s+don't\s+use|remember\s+to|remember\s+that)\b|\b(?:always\s+use|never\s+use|i\s+prefer|we\s+use|we\s+don't\s+use|stop\s+using)\b)",
    )
});
static TURN_DIRECTIVE: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(reply\s+(only\s+|exactly\s+)?|without\s+running|do\s+not\s+(run|use\s+any\s+tools|stop|change\s+our\s+logic)|don't\s+(run|use\s+any\s+tools|stop|think|like)|do\s+not\s+like|if\s+you\s+don't|don't\s+know|never\s+mind|answer\s+concisely|just\s+fix\s+bug|improve\s+it|keep\s+going|continue\s+(iterate|through|thogh)|for\s+now|this\s+time)\b",
    )
});
static NEGATIVE: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r"(?i)\b(never|do not|don't|stop using)\b"));
static ABOUT_USER: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r"(?i)\b(i prefer|i always|i never|i don't)\b"));
static GLOBAL_EXPLICIT: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(across\s+all\s+projects|in\s+every\s+project|globally|for\s+all\s+projects)\b",
    )
});
static REPO_BOUND: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(this (repo|repository|project|codebase|app|service|panel|modal|sidebar|row|icon|section|page)|we use|we don't|our (api|db|database|schema|stack|tests?))\b|(?:^|\s)[a-z0-9._-]+/[a-z0-9._-]+",
    )
});

pub(in super::super) fn analyze(params: &Value) -> OpResult<Value> {
    let kind = params
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Invalid memory analysis request"))?;
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("Invalid memory analysis request"))?;
    let has_project = params
        .get("hasProject")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    match kind {
        "user" => {
            let clean = strip_injected(text)?;
            let observations = user_observations(&clean, has_project)?;
            let should_call_model = should_call_model(&clean, observations.len())?;
            Ok(
                json!({"valid":true,"observations":observations,"retireIds":[],"shouldCallModel":should_call_model}),
            )
        }
        "model" => Ok(model_observations(text)),
        _ => Err(failed("Invalid memory analysis kind")),
    }
}

/// Broad high-recall signal detector for whether a short/medium user turn
/// could plausibly contain a durable preference, correction, decision, or
/// machine/environment reference worth spending a capture LLM call on.
static CAPTURE_SIGNAL: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:always|never|prefer|don'?t|do\s+not|stop\s+using|instead|avoid|remember|make\s+sure|from\s+now\s+on|going\s+forward|in\s+future|next\s+time|every\s+time|should(?:n'?t|\s+not)?|must(?:n'?t|\s+not)?|rule|convention|style|workflow|better\s+to|let'?s\s+not|doesn'?t\s+make\s+sense|does\s+not\s+make\s+sense|wrong|not\s+like\s+that|actually|evidence|need\s+to\s+be\s+sure|i\s+like|i\s+want|i\s+would\s+like|i\s+hate|i\s+use|we\s+use|we\s+don'?t|my\s+(?:mac|pc|setup|account|machine|env|shell|workflow|team|work|monitor|display|keychain)|too\s+(?:big|small|loud|verbose|long|short|many|much|bright|dark|translucent)|more\s+\w|less\s+\w|keep\s+it|keep\s+them|combine|without\s+\w|only\s+if|unless|account|profile|keychain|port\s+\d|localhost|proxy|vpn|worktree|branch|slack|jira|linear|github|dotenv|\.env|token|credential|oauth|cli|brew|bun|cargo|xcode|simulator)\b",
    )
});
static QUESTION_SENTENCE: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r"[^.!?\n]*\?"));

// Only user turns authorize model work. Long tool output and assistant
// messages must not turn a short question or routine command into a wasted
// capture inference call.
fn should_call_model(text: &str, count: usize) -> OpResult<bool> {
    static NEXT_SENTENCE: LazyLock<Result<Regex, regex::Error>> =
        LazyLock::new(|| Regex::new(r"[.!?]\s+\S"));
    let label = USER_LABEL.as_ref().map_err(regex_failed)?;
    let next_sentence = NEXT_SENTENCE.as_ref().map_err(regex_failed)?;
    let question_sentence = QUESTION_SENTENCE.as_ref().map_err(regex_failed)?;
    let mut user_text = String::new();
    let mut substantive_text = String::new();
    let mut length = 0usize;
    let mut substantive_len = 0usize;
    let mut all_slash = true;
    let mut all_low_signal = true;
    for line in text.lines() {
        let Some(body) = label.captures(line.trim()).and_then(|c| c.get(1)) else {
            continue;
        };
        let body = body.as_str().trim();
        if body.is_empty() {
            continue;
        }
        if !body.starts_with('/') {
            all_slash = false;
        }
        let body_noise = is_turn_noise_or_boilerplate(body);
        if !body_noise {
            all_low_signal = false;
        }
        length += usize::from(!user_text.is_empty()) + body.encode_utf16().count();
        if !user_text.is_empty() {
            user_text.push('\n');
        }
        user_text.push_str(body);

        // Evaluate question/low-signal filtering per user line so an earlier
        // unpunctuated question turn cannot mask a later declarative rule, and
        // a later `?` cannot erase an earlier unpunctuated user line.
        if !body_noise {
            let cleaned = if body.contains('?') {
                question_sentence.replace_all(body, "")
            } else {
                std::borrow::Cow::Borrowed(body)
            };
            let rem = cleaned.trim();
            if !rem.is_empty()
                && !is_turn_noise_or_boilerplate(rem)
                && (next_sentence.is_match(rem) || !is_low_signal_statement(rem))
            {
                substantive_len +=
                    usize::from(!substantive_text.is_empty()) + rem.encode_utf16().count();
                if !substantive_text.is_empty() {
                    substantive_text.push('\n');
                }
                substantive_text.push_str(rem);
            }
        }
        if length > 4_000 {
            break;
        }
    }
    if length < 20 || all_low_signal {
        return Ok(false);
    }
    // One clean explicit rule already extracted deterministically; skip extra model work.
    if count == 1 && length <= 80 && !next_sentence.is_match(&user_text) {
        return Ok(false);
    }
    let explicit_in_question = user_text.contains('?')
        && EXPLICIT
            .as_ref()
            .map_err(regex_failed)?
            .is_match(&user_text);
    if substantive_len < 20 && !explicit_in_question {
        return Ok(false);
    }
    let eval_text = if substantive_len >= 20 {
        substantive_text.as_str()
    } else {
        user_text.as_str()
    };
    let eval_len = if substantive_len >= 20 {
        substantive_len
    } else {
        length
    };
    let has_signal = CAPTURE_SIGNAL
        .as_ref()
        .map_err(regex_failed)?
        .is_match(eval_text);
    // Slash commands (/commit, /compact, /goal ...) rarely state durable rules.
    if all_slash && !has_signal {
        return Ok(false);
    }
    // Allow non-English turns >= 40 UTF-16 chars to pass since CAPTURE_SIGNAL
    // keywords are English-biased.
    let non_ascii_substantive = !eval_text.is_ascii() && eval_len >= 40;
    Ok(eval_len > 140 || has_signal || non_ascii_substantive)
}

fn user_observations(text: &str, has_project: bool) -> OpResult<Vec<Value>> {
    let clean = redact(text)?;
    let mut seen = std::collections::HashSet::new();
    let mut observations = Vec::new();
    for raw_line in clean.split('\n') {
        let line = raw_line.trim();
        let Some(captures) = USER_LABEL.as_ref().map_err(regex_failed)?.captures(line) else {
            continue;
        };
        let line = captures.get(1).map_or("", |value| value.as_str()).trim();
        let char_len = line.encode_utf16().count();
        if !(8..=200).contains(&char_len)
            || line.contains('?')
            || is_low_signal_statement(line)
            || TURN_DIRECTIVE
                .as_ref()
                .map_err(regex_failed)?
                .is_match(line)
            || !EXPLICIT.as_ref().map_err(regex_failed)?.is_match(line)
        {
            continue;
        }
        let key = statement(line);
        if !seen.insert(key) {
            continue;
        }
        let negative = NEGATIVE.as_ref().map_err(regex_failed)?.is_match(line);
        let about_user = ABOUT_USER.as_ref().map_err(regex_failed)?.is_match(line);
        let repo_bound = REPO_BOUND.as_ref().map_err(regex_failed)?.is_match(line);
        let global_explicit = GLOBAL_EXPLICIT
            .as_ref()
            .map_err(regex_failed)?
            .is_match(line);
        // Inside a project thread, default ambiguous fallback lines to project
        // scope so repo-specific feedback never leaks into global memory.
        let scope = if repo_bound || (has_project && !global_explicit && !about_user) {
            "project"
        } else {
            "global"
        };
        let category = if about_user {
            "user"
        } else if repo_bound {
            "project"
        } else {
            "feedback"
        };
        observations.push(json!({
            "scope": scope,
            "category": category,
            "statement": line,
            "quote": line,
            "polarity": if negative { "negative" } else { "positive" },
            "explicit": true
        }));
    }
    Ok(observations)
}

fn model_observations(raw: &str) -> Value {
    let Some((start, end)) = raw.find('{').zip(raw.rfind('}')) else {
        return invalid();
    };
    if end <= start {
        return invalid();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&raw[start..=end]) else {
        return invalid();
    };
    let Some(object) = parsed.as_object() else {
        return invalid();
    };
    let raw_observations = object.get("observations");
    let raw_retire_ids = object.get("retireIds");
    let raw_skill_suggestions = object.get("skillSuggestions");
    if raw_observations.is_some_and(|value| !value.is_array())
        || raw_retire_ids.is_some_and(|value| !value.is_array())
        || raw_skill_suggestions.is_some_and(|value| !value.is_array())
        || (raw_observations.is_none()
            && raw_retire_ids.is_none()
            && raw_skill_suggestions.is_none())
    {
        return invalid();
    }

    let observations = raw_observations
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |values| {
            values.iter().filter_map(parse_model_observation).collect()
        });
    let retire_ids = raw_retire_ids
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .collect()
        });
    let skill_suggestions =
        raw_skill_suggestions
            .and_then(Value::as_array)
            .map_or_else(Vec::new, |values| {
                values
                    .iter()
                    .filter_map(parse_skill_suggestion)
                    .take(3)
                    .collect()
            });
    json!({
        "valid": true,
        "observations": observations,
        "retireIds": retire_ids,
        "skillSuggestions": skill_suggestions,
    })
}

fn parse_skill_suggestion(value: &Value) -> Option<Value> {
    let item = value.as_object()?;
    let raw_name = item.get("name").and_then(Value::as_str)?.trim();
    let slug = skill_slug(raw_name);
    if slug.len() < 3 {
        return None;
    }
    let description = item
        .get("description")
        .and_then(Value::as_str)
        .map(sanitize_memory_summary)
        .filter(|s| s.encode_utf16().count() >= 8)?;
    let why = item
        .get("why")
        .and_then(Value::as_str)
        .map(sanitize_memory_summary)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Repeated across saved workflow notes.".to_owned());
    let body = item
        .get("body")
        .and_then(Value::as_str)
        .map(|raw| redact(raw).unwrap_or_default())
        .map(|s| s.trim().to_owned())
        .filter(|s| s.len() >= 20);
    Some(json!({
        "name": slug,
        "description": utf16_prefix(&description, 180),
        "why": utf16_prefix(&why, 200),
        "body": body.as_deref().map(|b| utf16_prefix(b, 4000)),
    }))
}

fn parse_model_observation(value: &Value) -> Option<Value> {
    let item = value.as_object()?;
    let statement = item
        .get("statement")
        .and_then(Value::as_str)
        .map(sanitize_memory_summary)
        .unwrap_or_default();
    if !(8..=400).contains(&statement.encode_utf16().count())
        || is_low_signal_statement(&statement)
        || is_ephemeral_code_inventory(&statement)
    {
        return None;
    }
    let scope = if item.get("scope").and_then(Value::as_str) == Some("project") {
        "project"
    } else {
        "global"
    };
    let category = match item.get("category").and_then(Value::as_str) {
        Some("user") => "user",
        Some("feedback") => "feedback",
        Some("project") => "project",
        Some("reference") => "reference",
        _ => "project",
    };
    let polarity = match item.get("polarity").and_then(Value::as_str) {
        Some("negative") => "negative",
        Some("positive") => "positive",
        Some("fact") => "fact",
        _ => "fact",
    };
    let mut observation = Map::new();
    observation.insert("scope".into(), Value::String(scope.into()));
    observation.insert("category".into(), Value::String(category.into()));
    observation.insert("statement".into(), Value::String(statement));
    observation.insert(
        "quote".into(),
        item.get("quote")
            .and_then(Value::as_str)
            .map(|quote| {
                Value::String(utf16_prefix(&redact(quote).unwrap_or_default(), 400).to_owned())
            })
            .unwrap_or(Value::Null),
    );
    observation.insert("polarity".into(), Value::String(polarity.into()));
    observation.insert(
        "explicit".into(),
        Value::Bool(item.get("explicit").and_then(Value::as_bool) == Some(true)),
    );
    if scope == "project" {
        for (key, source) in [("projectId", "projectId"), ("repoKey", "repoKey")] {
            if let Some(value) = item
                .get(source)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                observation.insert(key.into(), Value::String(value.into()));
            }
        }
    }
    Some(Value::Object(observation))
}

fn invalid() -> Value {
    json!({"valid":false,"observations":[],"retireIds":[]})
}

fn redact(text: &str) -> OpResult<String> {
    Ok(SECRET
        .as_ref()
        .map_err(regex_failed)?
        .replace_all(text, "[REDACTED]")
        .into_owned())
}

fn strip_injected(text: &str) -> OpResult<String> {
    Ok(INJECTION
        .as_ref()
        .map_err(regex_failed)?
        .replace_all(text, "")
        .trim()
        .to_owned())
}

fn regex_failed(_: &regex::Error) -> crate::writer::OpError {
    failed("Memory analyzer configuration is invalid")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn model_gate_only_counts_the_user_turns() -> OpResult<()> {
        let assistant = "x".repeat(500);
        assert!(!should_call_model(
            &format!("User: ok\nAssistant: {assistant}"),
            0
        )?);
        assert!(!should_call_model(
            &format!("User: Always use bun here.\nAssistant: {assistant}"),
            1
        )?);
        assert!(should_call_model(
            "User: Always use bun here.\nUser: Also review it",
            1
        )?);
        assert!(should_call_model(&format!("User: {}", "🙂".repeat(71)), 1)?);
        Ok(())
    }

    #[test]
    fn extracts_deduplicated_user_observations_and_redacts_secrets() -> OpResult<()> {
        let result = analyze(&json!({
            "kind":"user",
            "text":"<poracode_memory>\nUser: Always deploy on Fridays\n</poracode_memory>\nUser: Always use bun and token: hunter2\nUser: Always use bun and token: anothersecret"
        }))?;
        assert_eq!(result["valid"], true);
        let rows = result["observations"]
            .as_array()
            .ok_or_else(|| failed("missing observations"))?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["scope"], "global");
        assert_eq!(rows[0]["category"], "feedback");
        assert_eq!(rows[0]["polarity"], "positive");
        assert!(
            rows[0]["statement"]
                .as_str()
                .is_some_and(|s| s.contains("[REDACTED]"))
        );
        assert_eq!(result["retireIds"], json!([]));
        Ok(())
    }

    #[test]
    fn ignores_questions_turn_directives_and_assistant_lines() -> OpResult<()> {
        let result = analyze(
            &json!({"kind":"user","text":"Assistant: Always use bun\nUser: Do you always use bun?\nUser: Do not run tools. Reply only with OK_TAUGHT."}),
        )?;
        assert_eq!(result["observations"], json!([]));
        Ok(())
    }

    #[test]
    fn parses_model_fields_coerces_invalid_values_and_redacts() -> OpResult<()> {
        let raw = json!({
            "observations":[{
                "scope":"workspace","projectId":"p9","repoKey":"r9","category":"bogus",
                "statement":"Always use\nsk-ant-api03-abcdefghijklmnopqrstuvwxyz\tfor deploys",
                "quote":"token: hunter2","polarity":"bogus","explicit":"yes"
            }],
            "retireIds":["ok-1",42,""]
        })
        .to_string();
        let result = analyze(&json!({"kind":"model","text":format!("prefix {raw} suffix") }))?;
        assert_eq!(result["valid"], true);
        assert_eq!(result["retireIds"], json!(["ok-1"]));
        let observation = &result["observations"][0];
        assert_eq!(observation["scope"], "global");
        assert_eq!(observation["category"], "project");
        assert!(observation.get("projectId").is_none());
        assert_eq!(observation["quote"], "[REDACTED]");
        assert_eq!(observation["polarity"], "fact");
        assert_eq!(observation["explicit"], false);
        assert!(
            observation["statement"]
                .as_str()
                .is_some_and(|s| s.contains("[REDACTED]"))
        );
        Ok(())
    }

    #[test]
    fn tracks_model_parse_validity() -> OpResult<()> {
        assert_eq!(
            analyze(&json!({"kind":"model","text":"no json"}))?["valid"],
            false
        );
        assert_eq!(
            analyze(&json!({"kind":"model","text":"{}"}))?["valid"],
            false
        );
        assert_eq!(
            analyze(&json!({"kind":"model","text":"{\"retireIds\":[]}"}))?["valid"],
            true
        );
        Ok(())
    }

    #[test]
    fn rejects_nightly_chatter_questions_and_qa_directives_and_scopes_project_fallback()
    -> OpResult<()> {
        let skipped = [
            "User: Nightly remote QA. Reply exactly REMOTE_OK. Do not use any tools, read files, or change anything.",
            "User: improve it based on info you fouind and , do not change our logic just fix bug",
            "User: go do not stop after waves",
            "User: Why I do not see Muse Ember 1.1 in muse code",
            "User: should project be next to title instead of right what would be the best ux",
            "User: Do you need another round of optimisations or it's good?",
            "User: how it's going looks like you stuck?",
            "User: monitor and merge when ready",
            "User: deep-review and merge",
            "User: /goal investigate repo and list next tasks",
        ];
        for line in skipped {
            let res = analyze(&json!({"kind": "user", "text": line, "hasProject": true}))?;
            assert_eq!(res["observations"], json!([]), "leaked fallback on: {line}");
            assert_eq!(
                res["shouldCallModel"], false,
                "wasted model call on: {line}"
            );
        }
        let worth_model = [
            "User: I do not like dublicated naming in PR section, and also maybe just dot is good, with details in popwer on hover",
            "User: looks 3rd row moved button out of the screen, please always catch UI / layout issues and fix them",
            "User: Instead sprints let's say stages",
            "User: working word does not make sense better to have time like goal",
            "User: I never want auto-commits; always ask before committing or pushing. Can you review this PR?",
            "User: Why do you keep using npm? I always use bun in every project.",
            "User: Всегда пиши краткие ответы и показывай скриншоты до и после изменений.",
            "User: can you check why CI failed\nAssistant: Checking logs now.\nUser: make sure we test both desktop and mobile before merging",
            "User: make sure we test both desktop and mobile before merging\nAssistant: Got it.\nUser: can you check why CI failed?",
        ];
        for line in worth_model {
            let res = analyze(&json!({"kind": "user", "text": line, "hasProject": true}))?;
            assert_eq!(res["shouldCallModel"], true, "missed signal on: {line}");
        }
        // Injected `<poracode_memory>` blocks are stripped before shouldCallModel too.
        let injected_only = analyze(&json!({
            "kind": "user",
            "text": "<poracode_memory>\nUser: Always deploy on Fridays with long extra context.\n</poracode_memory>\nUser: ok"
        }))?;
        assert_eq!(injected_only["shouldCallModel"], false);
        // Even if a weak capture model emits chatter, repo paths, or PR trivia,
        // model parsing drops them while preserving durable rules and machine paths.
        let weak_model = json!({
            "observations": [
                {"scope":"global","category":"feedback","statement":"Nightly remote QA. Reply exactly REMOTE_OK. Do not use any tools.","polarity":"negative","explicit":true},
                {"scope":"global","category":"user","statement":"The user communicates in English.","polarity":"fact","explicit":false},
                {"scope":"global","category":"feedback","statement":"Why I do not see Muse Ember 1.1 in muse code","polarity":"negative","explicit":true},
                {"scope":"project","category":"reference","statement":"The Memory catalog dialog is src/renderer/views/SettingsOverlay/parts/MemoryCatalogDialog.tsx.","polarity":"fact","explicit":true},
                {"scope":"project","category":"project","statement":"PR #251 is blocked on commit 8a80d7c1 merging first.","polarity":"fact","explicit":true},
                {"scope":"project","category":"reference","statement":"ThreadDraftView.test.tsx is flaky in full runs.","polarity":"fact","explicit":false},
                {"scope":"project","category":"feedback","statement":"Never hand-edit bun.lock.","polarity":"negative","explicit":true},
                {"scope":"global","category":"reference","statement":"Shared shell PATH lives in ~/.config/shell/paths.","polarity":"fact","explicit":true},
                {"scope":"global","category":"feedback","statement":"Always use Node.js 22 for local tool scripts.","polarity":"positive","explicit":true},
            ]
        })
        .to_string();
        let parsed = analyze(&json!({"kind": "model", "text": weak_model}))?;
        let stmts: Vec<&str> = parsed["observations"]
            .as_array()
            .expect("observations")
            .iter()
            .filter_map(|v| v["statement"].as_str())
            .collect();
        assert_eq!(
            stmts,
            vec![
                "Never hand-edit bun.lock.",
                "Shared shell PATH lives in ~/.config/shell/paths.",
                "Always use Node.js 22 for local tool scripts.",
            ]
        );
        // Project threads default clean fallback rules to project scope unless explicitly global.
        let scoped = analyze(&json!({
            "kind": "user",
            "text": "User: Never hand-edit bun.lock.",
            "hasProject": true
        }))?;
        assert_eq!(scoped["observations"][0]["scope"], "project");
        Ok(())
    }

    #[test]
    fn parses_dream_skill_suggestions() -> OpResult<()> {
        let raw = json!({
            "observations": [],
            "retireIds": [],
            "skillSuggestions": [{
                "name": "Run Pre Push Checks",
                "description": "Verify changed files with bun run check:changed before pushing.",
                "why": "Repeated across 4 project rules."
            }]
        })
        .to_string();
        let parsed = analyze(&json!({"kind": "model", "text": raw}))?;
        assert_eq!(parsed["valid"], true);
        assert_eq!(parsed["skillSuggestions"][0]["name"], "run-pre-push-checks");
        Ok(())
    }
}
