//! The first message the next provider receives.

use std::path::PathBuf;

use serde_json::{Value, json};

use super::super::host::arg;

/// Inline context is sent twice (prompt and segments) and must fit the 1 MiB
/// request limit of remote clients. Counted in UTF-16 units.
const MAX_INLINE_CONTEXT_CHARS: usize = 50_000;
const OMITTED: &str = "\n\n[transferred context omitted]\n\n";

pub(super) struct LaunchInput {
    pub(super) prompt: String,
    pub(super) segments: Option<Vec<Value>>,
}

fn text_segment(content: impl Into<String>) -> Value {
    json!({ "kind": "text", "content": content.into() })
}

/// A segment as it reads in a single-line prompt or title.
fn inline_text(segment: &Value) -> String {
    match arg(segment, "kind") {
        "file" | "attachment" => format!("@{}", arg(segment, "path")),
        "skill" => arg(segment, "invocation").to_owned(),
        "diff_comment" => format!(
            "Review comment on {}:{}{} ({}):\n{}",
            arg(segment, "path"),
            if segment["side"] == "old" { "-" } else { "+" },
            segment["lineNumber"],
            if segment["staged"] == true {
                "staged"
            } else {
                "unstaged"
            },
            arg(segment, "body").trim()
        ),
        "mcp" => format!("@{}", arg(segment, "name")),
        "thread" => {
            let title = arg(segment, "title");
            let label = if title.is_empty() {
                arg(segment, "threadId")
            } else {
                title
            };
            format!("@{label}")
        }
        "text" => arg(segment, "content").to_owned(),
        _ => String::new(),
    }
}

/// The text of the segments without their attachments.
pub(super) fn display_text(segments: &[Value]) -> String {
    segments
        .iter()
        .filter(|segment| segment["kind"] != "attachment")
        .map(inline_text)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn prompt_segments(prompt: &str, segments: Option<&[Value]>) -> Vec<Value> {
    segments.map_or_else(|| vec![text_segment(prompt)], <[Value]>::to_vec)
}

/// A fork that reads its source thread starts with a mention of it.
pub(super) fn mention(source: &Value, prompt: &str, segments: Option<&[Value]>) -> LaunchInput {
    let mut all = vec![
        json!({ "kind": "thread", "threadId": source["id"], "title": source["title"] }),
        text_segment(" "),
    ];
    all.extend(prompt_segments(prompt, segments));
    LaunchInput {
        prompt: display_text(&all),
        segments: Some(all),
    }
}

/// Attaches the context as a file, so a long history does not bloat the prompt.
/// When the file cannot be written it is inlined, because a provider that
/// starts without context defeats the handoff.
pub(super) fn with_context(
    prompt: &str,
    segments: Option<&[Value]>,
    context: Option<&Value>,
    save: impl FnOnce(&str) -> Result<PathBuf, ()>,
) -> LaunchInput {
    let Some(context) = context else {
        return LaunchInput {
            prompt: prompt.to_owned(),
            segments: segments.map(<[Value]>::to_vec),
        };
    };
    let summary = arg(context, "summary");
    let source = arg(context, "sourceProvider");
    let transcript = context["contentKind"] == "transcript";
    match save(summary) {
        Ok(path) => {
            let instruction = if transcript {
                format!(
                    "This task was handed off from a {source} session. The attached file is the chat history of this conversation so far. Read it in full before answering, treat it as the prior turns of this conversation, and continue the user's task from where it left off."
                )
            } else {
                format!(
                    "This task was handed off from a {source} session. Use the attached context file as prior conversation context."
                )
            };
            let mut all = vec![
                text_segment(format!("{instruction}\n\n")),
                json!({
                    "kind": "attachment",
                    "path": path.to_string_lossy(),
                    "mimeType": "text/markdown",
                }),
                text_segment("\n\n"),
            ];
            all.extend(prompt_segments(prompt, segments));
            LaunchInput {
                prompt: format!("{instruction}\n\n{prompt}"),
                segments: Some(all),
            }
        }
        Err(()) => {
            let label = if transcript {
                format!("[Chat history from previous {source} session]")
            } else {
                format!("[Context from previous {source} session]")
            };
            let header = format!("{label}\n\n{}\n\n", inline_summary(summary));
            let mut all = vec![text_segment(header.clone())];
            all.extend(prompt_segments(prompt, segments));
            LaunchInput {
                prompt: format!("{header}{prompt}"),
                segments: Some(all),
            }
        }
    }
}

/// The start and end of a summary too long to inline.
fn inline_summary(summary: &str) -> String {
    let units: Vec<u16> = summary.encode_utf16().collect();
    if units.len() <= MAX_INLINE_CONTEXT_CHARS {
        return summary.to_owned();
    }
    let kept = MAX_INLINE_CONTEXT_CHARS - OMITTED.len();
    let mut head = kept / 2;
    let mut tail = units.len() - (kept - head);
    // Never split a surrogate pair.
    if (0xd800..0xdc00).contains(&units[head - 1]) {
        head -= 1;
    }
    if (0xdc00..0xe000).contains(&units[tail]) {
        tail += 1;
    }
    format!(
        "{}{OMITTED}{}",
        String::from_utf16_lossy(&units[..head]),
        String::from_utf16_lossy(&units[tail..])
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unwritable_context_file_is_inlined_within_the_limit() {
        let summary = format!("start{}end", "x".repeat(MAX_INLINE_CONTEXT_CHARS));
        let context = json!({
            "summary": summary, "sourceProvider": "sample", "contentKind": "transcript",
        });
        let input = with_context("go on", None, Some(&context), |_| Err(()));
        assert!(
            input
                .prompt
                .starts_with("[Chat history from previous sample session]\n\nstart")
        );
        assert!(input.prompt.contains(OMITTED));
        assert!(input.prompt.ends_with("end\n\ngo on"));
        let inlined = inline_summary(&summary);
        assert_eq!(inlined.encode_utf16().count(), MAX_INLINE_CONTEXT_CHARS);
        assert_eq!(input.segments.map(|segments| segments.len()), Some(2));
    }
}
