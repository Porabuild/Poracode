//! The same display and privacy rules apply to background capture and to
//! atomic deletion. Only redacted text may leave this module.
use super::reads::message;
use crate::writer::{OpResult, sql_failed};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};
use std::sync::LazyLock;

pub(super) static SECRET: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(sk-[A-Za-z0-9_-]{10,}|github_pat_[A-Za-z0-9_]{10,}|ghp_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9\-._~+/]+=*|(?:password|passwd|token|secret|api[_-]?key|aws_secret_access_key)\s*[:=]\s*\S+|-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----)",
    )
});
pub(super) static INJECTION: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r"(?is)<poracode_memory>.*?</poracode_memory>"));
static MEMORY_TAG: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r"(?i)</?poracode_memory>"));

/// Mirrors `sanitizeMemorySummary`: secrets and memory tags are removed
/// before whitespace is collapsed or text is measured for the prompt budget.
pub(super) fn sanitize_memory_summary(text: &str) -> String {
    let (Ok(secret), Ok(tag)) = (&*SECRET, &*MEMORY_TAG) else {
        return String::new();
    };
    let redacted = secret.replace_all(text, "[REDACTED]");
    let without_tags = tag.replace_all(&redacted, "");
    without_tags
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn collect<'a>(value: &'a Value, out: &mut Vec<&'a str>) {
    match value {
        Value::String(text) => out.push(text),
        Value::Array(items) => {
            for item in items {
                collect(item, out);
            }
        }
        Value::Object(obj) => {
            if let Some(text) = obj.get("text").and_then(Value::as_str) {
                out.push(text);
                return;
            }
            for key in ["content", "parts", "delta", "message"] {
                if let Some(child) = obj.get(key) {
                    collect(child, out);
                }
            }
        }
        _ => {}
    }
}

#[derive(Default)]
pub(super) struct Transcript(String);

impl Transcript {
    pub(super) fn push(&mut self, kind: &str, payload: Option<&str>, stream: Option<&str>) {
        let raw = payload.unwrap_or_default();
        let parsed = serde_json::from_str::<Value>(raw).ok();
        let mut parts = vec![];
        if let Some(value) = &parsed {
            collect(value, &mut parts);
        } else {
            parts.push(raw);
        }
        let body = parts.join(" ");
        let text = if body.trim().is_empty() {
            stream.unwrap_or_default()
        } else {
            &body
        };
        let mut words = text.split_whitespace();
        let Some(first) = words.next() else {
            return;
        };
        if !self.0.is_empty() {
            self.0.push('\n');
        }
        self.0.push_str(if kind == "user_message" {
            "User: "
        } else {
            "Assistant: "
        });
        self.0.push_str(first);
        for word in words {
            self.0.push(' ');
            self.0.push_str(word);
        }
    }

    pub(super) fn finish(self) -> String {
        if self.0.is_empty() {
            return self.0;
        }
        // Truncate only after sanitizing. Cutting through a credential can
        // leave a fragment that no longer matches the redaction pattern.
        // Never expose an unfiltered transcript if either filter cannot initialize.
        let (Ok(secret), Ok(injection)) = (&*SECRET, &*INJECTION) else {
            return String::new();
        };
        let redacted = secret.replace_all(&self.0, "[REDACTED]");
        let clean = injection.replace_all(&redacted, "");
        let text = clean.trim();
        let mut remaining = 16_000;
        for (index, ch) in text.char_indices().rev() {
            if ch.len_utf16() > remaining {
                return text[index + ch.len_utf8()..].to_owned();
            }
            remaining -= ch.len_utf16();
        }
        text.to_owned()
    }
}

pub(in super::super) fn spool_deletions(
    db: &Connection,
    input: &Value,
    deleted: &[String],
) -> OpResult<()> {
    let Some(at) = input["memorySpoolAt"].as_str() else {
        return Ok(());
    };
    if deleted.is_empty() {
        return Ok(());
    }
    let mut eligible = db
        .prepare_cached(
            "SELECT t.project_id,COALESCE(s.last_item_position,-1)
      FROM threads t LEFT JOIN memory_thread_state s ON s.thread_id=t.id WHERE t.id=?1
      AND t.parent_thread_id IS NULL AND COALESCE(s.mode,'learn')='learn'
      AND NOT COALESCE(unixepoch(COALESCE(t.last_turn_ended_at,t.updated_at),'subsec') <
        (SELECT unixepoch(value,'subsec') FROM memory_meta WHERE key='captureCutoffAt'),0)",
        )
        .map_err(sql_failed)?;
    let mut messages=db.prepare_cached("SELECT position,item_id,type,state,payload,CASE WHEN type='assistant_message' THEN streams END
      FROM thread_runtime_items WHERE thread_id=?1 AND position>?2 AND parent_item_id IS NULL
      AND type IN ('user_message','assistant_message') ORDER BY position").map_err(sql_failed)?;
    for id in deleted {
        let Some((project, cursor)) = eligible
            .query_row([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .optional()
            .map_err(sql_failed)?
        else {
            continue;
        };
        let mut transcript = Transcript::default();
        let mut rows = messages.query((id, cursor)).map_err(sql_failed)?;
        while let Some(row) = rows.next().map_err(sql_failed)? {
            let (kind, payload, stream) = message(db, id, row)?;
            transcript.push(&kind, payload.as_deref(), stream.as_deref());
        }
        let text = transcript.finish();
        if text.encode_utf16().take(8).count() >= 8 {
            super::super::op_spool_capture(
                db,
                &json!({"threadId":id,"projectId":project,"text":text,"createdAt":at}),
            )?;
        }
    }
    Ok(())
}

#[test]
fn protects_secrets_and_tags_before_trimming_and_keeps_display_text() {
    let mut t = Transcript::default();
    t.push("user_message",Some(r#"{"content":[{"text":"a  b token=secret <poracode_memory>private</poracode_memory>"},{"text":"sk-Abcdef123456"}]}"#),None);
    t.push("assistant_message", None, Some("ok"));
    assert_eq!(
        t.finish(),
        "User: a b [REDACTED]  [REDACTED]\nAssistant: ok"
    );
    let mut big = Transcript::default();
    big.push(
        "user_message",
        Some(&format!("Bearer {} safe", "a".repeat(20000))),
        None,
    );
    assert_eq!(big.finish(), "User: [REDACTED] safe");
}
