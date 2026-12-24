//! A position-keeping JSON(C) reader and one-member editor. Edits touch only
//! the member named, so comments and formatting elsewhere survive.

use std::collections::HashSet;

use serde_json::{Map, Number, Value};

const MAX_DEPTH: usize = 128;
/// The largest integer a JavaScript number holds exactly.
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

pub(super) struct Node {
    pub(super) start: usize,
    pub(super) end: usize,
    pub(super) kind: NodeKind,
}

pub(super) enum NodeKind {
    Object(Vec<Member>),
    Array(Vec<Node>),
    Scalar(Value),
}

pub(super) struct Member {
    pub(super) key: String,
    pub(super) key_start: usize,
    pub(super) value: Node,
}

impl Node {
    pub(super) fn members(&self) -> Option<&[Member]> {
        match &self.kind {
            NodeKind::Object(members) => Some(members),
            _ => None,
        }
    }

    pub(super) fn member(&self, key: &str) -> Option<&Member> {
        self.members()?.iter().find(|member| member.key == key)
    }

    pub(super) fn to_value(&self) -> Value {
        match &self.kind {
            NodeKind::Object(members) => Value::Object(
                members
                    .iter()
                    .map(|member| (member.key.clone(), member.value.to_value()))
                    .collect::<Map<_, _>>(),
            ),
            NodeKind::Array(items) => Value::Array(items.iter().map(Node::to_value).collect()),
            NodeKind::Scalar(value) => value.clone(),
        }
    }
}

/// Never carries file contents, so it is safe to show and to log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ParseError {
    Invalid,
    DuplicateKey,
    ReservedKey,
}

impl ParseError {
    pub(super) fn message(self) -> &'static str {
        match self {
            Self::Invalid => "Invalid native MCP configuration",
            Self::DuplicateKey => "Duplicate configuration keys",
            Self::ReservedKey => "Unsupported native configuration key",
        }
    }
}

struct Parser<'a> {
    text: &'a str,
    position: usize,
    comments: bool,
}

const BOM: char = '\u{feff}';

fn trivia_end(text: &str, mut position: usize, comments: bool) -> Result<usize, ParseError> {
    let bytes = text.as_bytes();
    loop {
        match bytes.get(position) {
            Some(b' ' | b'\t' | b'\r' | b'\n') => position += 1,
            Some(b'/') if comments => match bytes.get(position + 1) {
                Some(b'/') => {
                    while bytes
                        .get(position)
                        .is_some_and(|b| !matches!(b, b'\n' | b'\r'))
                    {
                        position += 1;
                    }
                }
                Some(b'*') => {
                    let close = text
                        .get(position + 2..)
                        .and_then(|rest| rest.find("*/"))
                        .ok_or(ParseError::Invalid)?;
                    position += close + 4;
                }
                _ => return Ok(position),
            },
            _ => return Ok(position),
        }
    }
}

/// The next byte that is neither blank nor inside a comment, in text that
/// already parsed.
fn significant(text: &str, from: usize) -> Option<(usize, u8)> {
    let position = trivia_end(text, from, true).ok()?;
    text.as_bytes().get(position).map(|byte| (position, *byte))
}

fn comma_after(text: &str, from: usize) -> Option<usize> {
    significant(text, from)
        .filter(|(_, byte)| *byte == b',')
        .map(|(position, _)| position)
}

/// A comment or a trailing comma is accepted only when `comments` is set.
pub(super) fn parse(text: &str, comments: bool) -> Result<Node, ParseError> {
    let mut parser = Parser {
        text,
        position: if text.starts_with(BOM) {
            BOM.len_utf8()
        } else {
            0
        },
        comments,
    };
    parser.skip()?;
    let node = parser.value(0)?;
    parser.skip()?;
    if parser.position != text.len() {
        return Err(ParseError::Invalid);
    }
    Ok(node)
}

impl Parser<'_> {
    fn skip(&mut self) -> Result<(), ParseError> {
        self.position = trivia_end(self.text, self.position, self.comments)?;
        Ok(())
    }

    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.position).copied()
    }

    fn take(&mut self, byte: u8) -> bool {
        let found = self.peek() == Some(byte);
        if found {
            self.position += 1;
        }
        found
    }

    fn value(&mut self, depth: usize) -> Result<Node, ParseError> {
        if depth > MAX_DEPTH {
            return Err(ParseError::Invalid);
        }
        let start = self.position;
        let kind = match self.peek().ok_or(ParseError::Invalid)? {
            b'{' => self.object(depth)?,
            b'[' => self.array(depth)?,
            b'"' => NodeKind::Scalar(Value::String(self.string()?)),
            b't' => self.literal("true", Value::Bool(true))?,
            b'f' => self.literal("false", Value::Bool(false))?,
            b'n' => self.literal("null", Value::Null)?,
            _ => NodeKind::Scalar(self.number()?),
        };
        Ok(Node {
            start,
            end: self.position,
            kind,
        })
    }

    fn literal(&mut self, word: &str, value: Value) -> Result<NodeKind, ParseError> {
        if !self.text[self.position..].starts_with(word) {
            return Err(ParseError::Invalid);
        }
        self.position += word.len();
        Ok(NodeKind::Scalar(value))
    }

    /// After a value: true when another one may follow.
    fn separator(&mut self, close: u8) -> Result<bool, ParseError> {
        self.skip()?;
        if self.take(b',') {
            self.skip()?;
            if self.peek() == Some(close) {
                if !self.comments {
                    return Err(ParseError::Invalid);
                }
                self.position += 1;
                return Ok(false);
            }
            return Ok(true);
        }
        if self.take(close) {
            return Ok(false);
        }
        Err(ParseError::Invalid)
    }

    fn object(&mut self, depth: usize) -> Result<NodeKind, ParseError> {
        self.position += 1;
        self.skip()?;
        let mut members = Vec::new();
        let mut keys = HashSet::new();
        if self.take(b'}') {
            return Ok(NodeKind::Object(members));
        }
        loop {
            let key_start = self.position;
            if self.peek() != Some(b'"') {
                return Err(ParseError::Invalid);
            }
            let key = self.string()?;
            // JavaScript readers drop or reinterpret this key.
            if key == "__proto__" {
                return Err(ParseError::ReservedKey);
            }
            if !keys.insert(key.clone()) {
                return Err(ParseError::DuplicateKey);
            }
            self.skip()?;
            if !self.take(b':') {
                return Err(ParseError::Invalid);
            }
            self.skip()?;
            let value = self.value(depth + 1)?;
            members.push(Member {
                key,
                key_start,
                value,
            });
            if !self.separator(b'}')? {
                return Ok(NodeKind::Object(members));
            }
        }
    }

    fn array(&mut self, depth: usize) -> Result<NodeKind, ParseError> {
        self.position += 1;
        self.skip()?;
        let mut items = Vec::new();
        if self.take(b']') {
            return Ok(NodeKind::Array(items));
        }
        loop {
            items.push(self.value(depth + 1)?);
            if !self.separator(b']')? {
                return Ok(NodeKind::Array(items));
            }
        }
    }

    fn string(&mut self) -> Result<String, ParseError> {
        let start = self.position;
        let bytes = self.text.as_bytes();
        let mut position = start + 1;
        loop {
            match bytes.get(position) {
                None => return Err(ParseError::Invalid),
                Some(b'"') => break,
                Some(b'\\') => position += 2,
                Some(_) => position += 1,
            }
        }
        self.position = position + 1;
        // serde_json refuses bad escapes, lone surrogates and raw controls.
        serde_json::from_str(&self.text[start..self.position]).map_err(|_| ParseError::Invalid)
    }

    fn digits(&mut self) -> usize {
        let start = self.position;
        while self.peek().is_some_and(|b| b.is_ascii_digit()) {
            self.position += 1;
        }
        self.position - start
    }

    fn number(&mut self) -> Result<Value, ParseError> {
        let start = self.position;
        self.take(b'-');
        let leading_zero = self.peek() == Some(b'0');
        let whole = self.digits();
        if whole == 0 || (leading_zero && whole > 1) {
            return Err(ParseError::Invalid);
        }
        if self.take(b'.') && self.digits() == 0 {
            return Err(ParseError::Invalid);
        }
        if self.take(b'e') || self.take(b'E') {
            if !self.take(b'+') {
                self.take(b'-');
            }
            if self.digits() == 0 {
                return Err(ParseError::Invalid);
            }
        }
        let text = &self.text[start..self.position];
        if let Ok(integer) = text.parse::<i64>()
            && integer.unsigned_abs() <= MAX_SAFE_INTEGER.unsigned_abs()
        {
            return Ok(Value::from(integer));
        }
        let number: f64 = text.parse().map_err(|_| ParseError::Invalid)?;
        // An overflow is Infinity to JavaScript, which it writes as null.
        Ok(Number::from_f64(number).map_or(Value::Null, Value::Number))
    }
}

fn line_start(text: &str, position: usize) -> usize {
    text[..position].rfind('\n').map_or(0, |found| found + 1)
}

fn line_indent(text: &str, position: usize) -> &str {
    let line = &text[line_start(text, position)..];
    let width = line.len() - line.trim_start_matches([' ', '\t']).len();
    &line[..width]
}

pub(super) fn line_ending(text: &str) -> &'static str {
    if text.contains("\r\n") { "\r\n" } else { "\n" }
}

/// `value` as it reads when its first line sits at `indent`.
fn render(value: &Value, indent: &str, eol: &str) -> String {
    format!("{value:#}").replace('\n', &format!("{eol}{indent}"))
}

/// Add `key` to `object`, or replace its value.
pub(super) fn set_member(text: &str, object: &Node, key: &str, value: &Value) -> String {
    let Some(members) = object.members() else {
        return text.to_owned();
    };
    let eol = line_ending(text);
    if let Some(member) = object.member(key) {
        let rendered = render(value, line_indent(text, member.key_start), eol);
        return format!(
            "{}{rendered}{}",
            &text[..member.value.start],
            &text[member.value.end..]
        );
    }
    let outer = line_indent(text, object.start);
    let indent = members
        .first()
        .filter(|first| {
            text[line_start(text, first.key_start)..first.key_start]
                .trim()
                .is_empty()
        })
        .map_or_else(
            || format!("{outer}  "),
            |first| line_indent(text, first.key_start).to_owned(),
        );
    let added = format!(
        "{}: {}",
        Value::String(key.to_owned()),
        render(value, &indent, eol)
    );
    let close = object.end - 1;
    // Everything up to here, comments included, stays ahead of the new member.
    let content = object.start + 1 + text[object.start + 1..close].trim_end().len();
    let gap = &text[content..close];
    let closing = if gap.contains('\n') {
        gap.to_owned()
    } else {
        format!("{eol}{outer}")
    };
    let rest = &text[close..];
    match members.last() {
        Some(last) => {
            let trailing = comma_after(text, last.value.end).is_some();
            let (before, after) = if trailing { ("", ",") } else { (",", "") };
            format!(
                "{}{before}{}{eol}{indent}{added}{after}{closing}{rest}",
                &text[..last.value.end],
                &text[last.value.end..content],
            )
        }
        None => format!("{}{eol}{indent}{added}{closing}{rest}", &text[..content]),
    }
}

/// Remove `key` from `object` with its separating comma. Comments stay.
pub(super) fn remove_member(text: &str, object: &Node, key: &str) -> String {
    let Some(members) = object.members() else {
        return text.to_owned();
    };
    let Some(index) = members.iter().position(|member| member.key == key) else {
        return text.to_owned();
    };
    let member = &members[index];
    let mut start = member.key_start;
    let mut end = member.value.end;
    let mut separate = None;
    match comma_after(text, end) {
        Some(comma) if text[end..comma].trim().is_empty() => end = comma + 1,
        Some(comma) => separate = Some(comma),
        // The last member leaves the comma of the one before it behind.
        None => {
            separate = index
                .checked_sub(1)
                .and_then(|previous| comma_after(text, members[previous].value.end));
        }
    }
    let first_of_line = line_start(text, start);
    let own_line = text[first_of_line..start].trim().is_empty();
    let next_line = text[end..]
        .find('\n')
        .map_or(text.len(), |found| end + found + 1);
    if own_line && text[end..next_line].trim().is_empty() {
        start = first_of_line;
        end = next_line;
    } else {
        end += text[end..].len() - text[end..].trim_start_matches([' ', '\t']).len();
        if !own_line && text[end..].starts_with('}') {
            start = text[..start].trim_end_matches([' ', '\t']).len();
        }
    }
    let mut ranges = vec![(start, end)];
    ranges.extend(separate.map(|comma| (comma, comma + 1)));
    ranges.sort_unstable_by_key(|range| std::cmp::Reverse(range.0));
    let mut edited = text.to_owned();
    for (from, to) in ranges {
        edited.replace_range(from..to, "");
    }
    let close = object.end - 1 - (text.len() - edited.len());
    if members.len() == 1 && edited[object.start + 1..close].trim().is_empty() {
        edited.replace_range(object.start + 1..close, "");
    }
    edited
}
