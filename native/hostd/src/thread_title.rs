//! Titles that the host derives from a first prompt.
//! Mirrors `src/shared/threadTitle.ts`, so both sides pick the same title.

use serde_json::Value;

const MAX_TITLE_UTF16: usize = 120;

/// One line of at most 120 UTF-16 units.
pub fn make_thread_title(prompt: &str) -> String {
    let line = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.encode_utf16().count() <= MAX_TITLE_UTF16 {
        return line;
    }
    let mut units = 0;
    let kept = line.chars().take_while(|c| {
        units += c.len_utf16();
        units <= MAX_TITLE_UTF16 - 3
    });
    kept.chain("...".chars()).collect()
}

/// The typed text of a prompt, without the files that were attached to it.
pub fn title_prompt(prompt: &str, segments: &Value) -> String {
    let mut text = String::new();
    for segment in segments.as_array().into_iter().flatten() {
        let field = |key: &str| segment[key].as_str().unwrap_or_default();
        match field("kind") {
            "text" => text.push_str(field("content")),
            "skill" => text.push_str(field("invocation")),
            "file" => text.extend(["@", field("path")]),
            "mcp" => text.extend(["@", field("name")]),
            "thread" => text.extend(["@", field("title")]),
            "diff_comment" => text.push_str(field("body")),
            _ => {}
        }
    }
    let text = text.trim();
    if text.is_empty() { prompt } else { text }.to_owned()
}

pub fn is_slash_command(prompt: &str) -> bool {
    prompt
        .trim()
        .strip_prefix('/')
        .is_some_and(|rest| rest.starts_with(|c: char| !c.is_whitespace()))
}

/// The argument of a title command such as `/goal ship it`, which providers
/// declare in their capabilities. Every other prompt is returned unchanged.
pub fn strip_title_command<'p>(prompt: &'p str, commands: &Value) -> &'p str {
    if !is_slash_command(prompt) {
        return prompt;
    }
    let body = &prompt.trim()[1..];
    let words = |rule: &Value, key: &str| -> Vec<String> {
        let listed = rule[key].as_array().into_iter().flatten();
        listed
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    };
    for rule in commands.as_array().into_iter().flatten() {
        let command = rule["command"].as_str().unwrap_or_default();
        let Some(argument) = after_word(command, body) else {
            continue;
        };
        let content = words(rule, "argumentSubcommands")
            .iter()
            .find_map(|verb| after_word(verb, argument));
        let control = content.is_none()
            && words(rule, "controlArguments")
                .iter()
                .any(|verb| verb.to_lowercase() == argument.to_lowercase());
        let argument = content.unwrap_or(argument);
        return if argument.is_empty() || control {
            prompt
        } else {
            argument
        };
    }
    prompt
}

fn after_word<'t>(word: &str, text: &'t str) -> Option<&'t str> {
    let head = text.get(..word.len())?;
    let rest = &text[word.len()..];
    let whole = rest.is_empty() || rest.starts_with(char::is_whitespace);
    (whole && head.eq_ignore_ascii_case(word)).then(|| rest.trim())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn titles_are_one_line_and_bounded() {
        assert_eq!(make_thread_title("  fix\n the\tbug "), "fix the bug");
        assert_eq!(make_thread_title(&"a".repeat(120)), "a".repeat(120));
        let long = make_thread_title(&"a".repeat(121));
        assert_eq!(long, format!("{}...", "a".repeat(117)));
        assert!(make_thread_title(&"😀".repeat(80)).encode_utf16().count() <= 120);
    }

    #[test]
    fn attachments_do_not_name_a_thread() {
        let segments = json!([
            { "kind": "attachment", "path": "/tmp/shot.png" },
            { "kind": "text", "content": "Explain " },
            { "kind": "file", "path": "src/a.ts" },
        ]);
        assert_eq!(title_prompt("raw", &segments), "Explain @src/a.ts");
        assert_eq!(title_prompt("raw", &json!([segments[0]])), "raw");
        assert_eq!(title_prompt("raw", &Value::Null), "raw");
    }

    #[test]
    fn declared_title_commands_name_a_thread_by_their_argument() {
        let commands = json!([{
            "command": "goal", "argumentSubcommands": ["edit"], "controlArguments": ["pause"],
        }]);
        for (prompt, expected) in [
            ("/goal ship it", "ship it"),
            ("/GOAL edit pause", "pause"),
            ("/goal pause", "/goal pause"),
            ("/goal", "/goal"),
            ("/goals ship it", "/goals ship it"),
            ("/other ship it", "/other ship it"),
            ("goal ship it", "goal ship it"),
        ] {
            assert_eq!(strip_title_command(prompt, &commands), expected);
        }
    }
}
