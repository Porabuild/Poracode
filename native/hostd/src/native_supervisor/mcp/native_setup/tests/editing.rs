//! The one-member JSON(C) editor and the server table rules.

use serde_json::{Value, json};

use super::super::json_config::{read, write};
use super::super::jsonc::{self, ParseError};
use super::*;

const COMMENTED: JsonFormat = JsonFormat {
    comments: true,
    tables: &["mcpServers"],
    defaults: &[],
};
const PLAIN_JSON: JsonFormat = JsonFormat {
    comments: false,
    tables: &["mcpServers"],
    defaults: &[],
};
const TWO_TABLES: JsonFormat = JsonFormat {
    comments: false,
    tables: &["mcpServers", "mcp"],
    defaults: &[],
};

fn set(text: &str, name: &str, entry: Value) -> String {
    write(text, name, Some(&entry), &COMMENTED).expect("set")
}

fn remove(text: &str, name: &str) -> String {
    write(text, name, None, &COMMENTED).expect("remove")
}

#[test]
fn creates_the_table_in_an_empty_file_and_object() {
    let created =
        "{\n  \"mcpServers\": {\n    \"proof\": {\n      \"command\": \"node\"\n    }\n  }\n}";
    for text in ["", "  \n", "{}", "\u{feff}"] {
        let written = set(text, "proof", json!({"command": "node"}));
        assert_eq!(written.trim_start_matches('\u{feff}'), created, "{text:?}");
    }
}

#[test]
fn inserts_into_an_existing_table_without_touching_the_rest() {
    let text = "{\n  // top\n  \"a\": \"{ not } a \\\" brace\", /* block { */\n  \"mcpServers\": {\n    \"first\": { \"command\": \"x\" } // about first\n  }\n}\n";
    let written = set(text, "proof", json!({"command": "node"}));
    assert_eq!(
        written,
        "{\n  // top\n  \"a\": \"{ not } a \\\" brace\", /* block { */\n  \"mcpServers\": {\n    \"first\": { \"command\": \"x\" }, // about first\n    \"proof\": {\n      \"command\": \"node\"\n    }\n  }\n}\n"
    );
}

#[test]
fn keeps_a_trailing_comma_and_crlf() {
    let text = "{\r\n  \"mcpServers\": {\r\n    \"a\": {},\r\n  },\r\n}\r\n";
    let written = set(text, "b", json!({}));
    assert_eq!(
        written,
        "{\r\n  \"mcpServers\": {\r\n    \"a\": {},\r\n    \"b\": {},\r\n  },\r\n}\r\n"
    );
    assert_eq!(remove(&written, "b"), text);
}

#[test]
fn replaces_only_the_value() {
    let text =
        "{\n  \"mcpServers\": {\n    /* keep */ \"a\": {\"v\": 1}, // after\n    \"b\": {}\n  }\n}";
    assert_eq!(
        set(text, "a", json!({"v": 2})),
        "{\n  \"mcpServers\": {\n    /* keep */ \"a\": {\n      \"v\": 2\n    }, // after\n    \"b\": {}\n  }\n}"
    );
}

#[test]
fn removes_the_first_middle_last_and_only_member() {
    let text = "{\n  \"mcpServers\": {\n    \"a\": 1,\n    \"b\": {\n      \"x\": \"}\"\n    },\n    \"c\": 3\n  }\n}\n";
    assert_eq!(
        remove(text, "a"),
        "{\n  \"mcpServers\": {\n    \"b\": {\n      \"x\": \"}\"\n    },\n    \"c\": 3\n  }\n}\n"
    );
    assert_eq!(
        remove(text, "b"),
        "{\n  \"mcpServers\": {\n    \"a\": 1,\n    \"c\": 3\n  }\n}\n"
    );
    assert_eq!(
        remove(text, "c"),
        "{\n  \"mcpServers\": {\n    \"a\": 1,\n    \"b\": {\n      \"x\": \"}\"\n    }\n  }\n}\n"
    );
    let only = "{\n  \"mcpServers\": {\n    \"a\": 1\n  }\n}\n";
    assert_eq!(remove(only, "a"), "{\n  \"mcpServers\": {}\n}\n");
    assert_eq!(remove(only, "missing"), only);
}

#[test]
fn removes_from_one_line_tables() {
    let text = r#"{"mcpServers":{"a":1,"b":2,"c":3}}"#;
    assert_eq!(remove(text, "a"), r#"{"mcpServers":{"b":2,"c":3}}"#);
    assert_eq!(remove(text, "b"), r#"{"mcpServers":{"a":1,"c":3}}"#);
    assert_eq!(remove(text, "c"), r#"{"mcpServers":{"a":1,"b":2}}"#);
}

#[test]
fn keeps_comments_around_a_removed_member() {
    let text = "{\n  \"mcpServers\": {\n    \"a\": 1, // about a\n    // about b\n    \"b\": 2 // trailing\n  }\n}";
    assert_eq!(
        remove(text, "b"),
        "{\n  \"mcpServers\": {\n    \"a\": 1 // about a\n    // about b\n    // trailing\n  }\n}"
    );
    assert_eq!(
        remove(text, "a"),
        "{\n  \"mcpServers\": {\n    // about a\n    // about b\n    \"b\": 2 // trailing\n  }\n}"
    );
}

#[test]
fn adds_to_an_empty_object_that_holds_a_comment() {
    let written = set(
        "{\n  \"mcpServers\": {\n    // none yet\n  }\n}",
        "a",
        json!(1),
    );
    assert_eq!(
        written,
        "{\n  \"mcpServers\": {\n    // none yet\n    \"a\": 1\n  }\n}"
    );
    let written = set(r#"{"mcpServers": {/* x */}}"#, "a", json!(1));
    assert_eq!(read(&written, &COMMENTED).expect("read")["a"], 1);
    assert!(written.contains("/* x */"));
}

#[test]
fn escapes_names_and_reads_escaped_keys() {
    let written = set("{}", "a\"b\\c", json!("v\n"));
    assert_eq!(read(&written, &COMMENTED).expect("read")["a\"b\\c"], "v\n");
    let duplicate = r#"{"mcpServers":{"a":1,"\u0061":2}}"#;
    assert_eq!(
        jsonc::parse(duplicate, false).err(),
        Some(ParseError::DuplicateKey)
    );
}

#[test]
fn refuses_what_the_agent_would_not_read() {
    for text in [
        "{} {}",
        "{\"a\":1,}",
        "{// c\n}",
        "[]",
        "{\"a\":01}",
        "{\"a\":1.}",
        "{\"a\":\"\u{1}\"}",
        "{\"a\":\"\\x\"}",
        "{\"a\"}",
        "{",
        r#"{"mcpServers":null}"#,
        r#"{"mcpServers":[]}"#,
        r#"{"nested":{"__proto__":1}}"#,
    ] {
        assert!(read(text, &PLAIN_JSON).is_err(), "{text}");
    }
    assert!(read("{/* open", &COMMENTED).is_err());
    assert!(read("// only a comment\n", &COMMENTED).is_err());
    assert!(read(&"[".repeat(100_000), &COMMENTED).is_err());
}

#[test]
fn selects_the_declared_table() {
    let other = json!({"mcp": {"ignored": {}}}).to_string();
    assert!(read(&other, &PLAIN_JSON).expect("read").is_empty());
    let entry = json!({"command": "node"});
    let text = json!({"unrelated": true, "mcp": {"existing": {}}}).to_string();
    let written = write(&text, "proof", Some(&entry), &TWO_TABLES).expect("write");
    assert_eq!(
        serde_json::from_str::<Value>(&written).expect("json"),
        json!({"unrelated": true, "mcp": {"existing": {}, "proof": entry}})
    );
    let written = write("", "proof", Some(&entry), &TWO_TABLES).expect("write");
    assert_eq!(
        serde_json::from_str::<Value>(&written).expect("json"),
        json!({"mcpServers": {"proof": entry}})
    );
    let ambiguous = json!({"mcp": {}, "mcpServers": {}}).to_string();
    for result in [
        read(&ambiguous, &TWO_TABLES).map(|_| ()),
        write(&ambiguous, "proof", Some(&entry), &TWO_TABLES).map(|_| ()),
    ] {
        assert_eq!(result, Err("Ambiguous native MCP server tables".to_owned()));
    }
}

#[test]
fn starts_a_new_file_with_the_declared_settings() {
    let format = JsonFormat {
        comments: false,
        tables: &["mcpServers"],
        defaults: &[("schema_version", 1)],
    };
    let written = write("", "proof", Some(&json!({})), &format).expect("write");
    assert_eq!(
        written,
        "{\n  \"schema_version\": 1,\n  \"mcpServers\": {\n    \"proof\": {}\n  }\n}"
    );
}
