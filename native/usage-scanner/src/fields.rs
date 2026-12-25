//! Provider-supplied field specification and record normalization.
//!
//! The scanner itself knows nothing about any provider. The caller describes
//! where a JSONL record keeps its timestamp, dedup key, model, usage object,
//! and token counts, and this module turns one parsed line into a
//! [`ParsedRecord`].

use memchr::memmem;
use poracode_json_fields::JsonFields;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Declarative description of a provider's JSONL usage records.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FieldSpec {
    /// Dotted path to the record timestamp. Records without a timestamp are
    /// always counted, matching the TypeScript aggregator.
    #[serde(default)]
    pub timestamp_field: Option<String>,
    /// Dotted paths combined with `:` to form the first-wins dedup key. When
    /// every path is missing or empty, the record is not deduplicated.
    #[serde(default)]
    pub dedup_key_fields: Vec<String>,
    /// Dotted path to the model id. Missing or non-string values become
    /// `"unknown"`.
    pub model_field: String,
    /// Dotted paths to the four token counters.
    pub token_fields: TokenFieldPaths,
    /// Dotted path that must resolve to an object for the line to be a usage
    /// record. When absent, at least one token path must resolve.
    #[serde(default)]
    pub usage_field: Option<String>,
    /// Optional record-type filter, for example `{ field: "type", value:
    /// "assistant" }`.
    #[serde(default)]
    pub record_type: Option<RecordTypeFilter>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordTypeFilter {
    pub field: String,
    pub value: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TokenFieldPaths {
    pub input: String,
    pub output: String,
    pub cache_read: String,
    pub cache_write: String,
}

/// Sanitized token counters. Counts are non-negative integers; malformed or
/// negative values are treated as zero.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenTotals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl TokenTotals {
    /// Add another record's sanitized counts without overflowing.
    pub fn add(&mut self, other: &Self) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
    }

    /// Sum of all four counters.
    #[must_use]
    pub fn total(&self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    /// Subtract another record's counts without underflowing. Used when a
    /// later file's keyed record loses first-wins dedup to an earlier file.
    pub fn subtract(&mut self, other: &Self) {
        self.input = self.input.saturating_sub(other.input);
        self.output = self.output.saturating_sub(other.output);
        self.cache_read = self.cache_read.saturating_sub(other.cache_read);
        self.cache_write = self.cache_write.saturating_sub(other.cache_write);
    }
}

/// One accepted usage record, already normalized to provider-neutral fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRecord {
    pub tokens: TokenTotals,
    pub model: String,
    pub dedup_key: Option<String>,
    pub timestamp_ms: Option<i64>,
}

/// Resolve a dotted object path. Array indices are intentionally unsupported:
/// provider usage records keep counters in named objects.
#[must_use]
pub fn json_path<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    if path.is_empty() {
        return Some(value);
    }
    let mut current = value;
    for segment in path.split('.') {
        current = current.as_object()?.get(segment)?;
    }
    Some(current)
}

/// Parse one JSONL line value. Returns `None` for non-records (wrong type,
/// missing usage object) so the caller skips them without touching totals.
#[must_use]
pub fn parse_record(value: &Value, spec: &FieldSpec) -> Option<ParsedRecord> {
    if !value.is_object() {
        return None;
    }
    if let Some(filter) = &spec.record_type
        && json_path(value, &filter.field) != Some(&filter.value)
    {
        return None;
    }
    if let Some(path) = &spec.usage_field {
        if !json_path(value, path).is_some_and(Value::is_object) {
            return None;
        }
    } else if !token_paths(spec)
        .iter()
        .any(|path| json_path(value, path).is_some())
    {
        return None;
    }

    let model = json_path(value, &spec.model_field)
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let tokens = TokenTotals {
        input: token_value(json_path(value, &spec.token_fields.input)),
        output: token_value(json_path(value, &spec.token_fields.output)),
        cache_read: token_value(json_path(value, &spec.token_fields.cache_read)),
        cache_write: token_value(json_path(value, &spec.token_fields.cache_write)),
    };
    let dedup_key = dedup_key(value, &spec.dedup_key_fields);
    let timestamp_ms = spec.timestamp_field.as_deref().and_then(|path| {
        let raw = json_path(value, path)?;
        match raw {
            Value::String(text) => parse_rfc3339_ms(text),
            Value::Number(number) => number.as_i64(),
            _ => None,
        }
    });

    Some(ParsedRecord {
        tokens,
        model,
        dedup_key,
        timestamp_ms,
    })
}

fn token_paths(spec: &FieldSpec) -> [&str; 4] {
    [
        spec.token_fields.input.as_str(),
        spec.token_fields.output.as_str(),
        spec.token_fields.cache_read.as_str(),
        spec.token_fields.cache_write.as_str(),
    ]
}

fn token_value(value: Option<&Value>) -> u64 {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number > 0.0)
        .map(|number| number.min(u64::MAX as f64) as u64)
        .unwrap_or(0)
}

fn dedup_key(value: &Value, fields: &[String]) -> Option<String> {
    if fields.is_empty() {
        return None;
    }
    let mut key = String::new();
    let mut any = false;
    for (index, field) in fields.iter().enumerate() {
        if index != 0 {
            key.push(':');
        }
        let start = key.len();
        match json_path(value, field) {
            Some(Value::String(text)) => key.push_str(text),
            Some(Value::Number(number)) => key.push_str(&number.to_string()),
            Some(Value::Bool(boolean)) => key.push_str(if *boolean { "true" } else { "false" }),
            _ => {}
        }
        any |= key.len() > start;
    }
    any.then_some(key)
}

/// Reads records for one [`FieldSpec`], keeping only the fields
/// [`parse_record`] needs. Build it once and reuse it for every line.
pub struct RecordParser<'a> {
    spec: &'a FieldSpec,
    fields: JsonFields,
    /// The quoted usage key. A line without it cannot be a usage record.
    usage_key: Option<memmem::Finder<'static>>,
    unicode_escape: memmem::Finder<'static>,
}

impl<'a> RecordParser<'a> {
    #[must_use]
    pub fn new(spec: &'a FieldSpec) -> Self {
        let mut fields = JsonFields::new(
            token_paths(spec)
                .into_iter()
                .chain([spec.model_field.as_str()])
                .chain(spec.dedup_key_fields.iter().map(String::as_str))
                .chain(spec.timestamp_field.as_deref())
                .chain(spec.usage_field.as_deref()),
        );
        if let Some(filter) = &spec.record_type {
            fields = fields.with_subtree(&filter.field);
        }
        // `\uXXXX` is the only other JSON spelling of these characters, so a
        // key made of them is either in the line verbatim or escaped that way.
        let usage_key = spec
            .usage_field
            .as_deref()
            .and_then(|path| path.rsplit('.').next())
            .filter(|key| {
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            })
            .map(|key| memmem::Finder::new(&format!("\"{key}\"")).into_owned());
        Self {
            spec,
            fields,
            usage_key,
            unicode_escape: memmem::Finder::new(b"\\u"),
        }
    }

    /// Parse one complete JSONL line. Malformed lines and non-records are `None`.
    #[must_use]
    pub fn parse_line(&self, line: &[u8]) -> Option<ParsedRecord> {
        if let Some(key) = &self.usage_key
            && key.find(line).is_none()
            && self.unicode_escape.find(line).is_none()
        {
            return None;
        }
        let text = std::str::from_utf8(line).ok()?.trim();
        if !text.starts_with('{') {
            return None;
        }
        parse_record(&self.fields.parse_str(text).ok()?, self.spec)
    }

    /// Parse one record from a line too large to hold in memory.
    pub fn parse_stream<R: std::io::Read>(
        &self,
        reader: R,
    ) -> Result<Option<ParsedRecord>, serde_json::Error> {
        Ok(parse_record(&self.fields.parse_reader(reader)?, self.spec))
    }
}

/// Parse an RFC 3339 timestamp into Unix epoch milliseconds.
///
/// Accepts `YYYY-MM-DDTHH:MM:SS`, an optional fractional second, and a `Z` or
/// `±HH:MM` offset. Returns `None` for malformed input.
#[must_use]
pub fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    let bytes = text.trim().as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let year = parse_digits(bytes.get(0..4)?)? as i64;
    if bytes.get(4) != Some(&b'-') {
        return None;
    }
    let month = parse_digits(bytes.get(5..7)?)?;
    if bytes.get(7) != Some(&b'-') {
        return None;
    }
    let day = parse_digits(bytes.get(8..10)?)?;
    if !matches!(bytes.get(10), Some(b'T' | b't' | b' ')) {
        return None;
    }
    let hour = parse_digits(bytes.get(11..13)?)?;
    if bytes.get(13) != Some(&b':') {
        return None;
    }
    let minute = parse_digits(bytes.get(14..16)?)?;
    if bytes.get(16) != Some(&b':') {
        return None;
    }
    let second = parse_digits(bytes.get(17..19)?)?;
    if month == 0 || month > 12 || day == 0 || day > 31 || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let mut index = 19;
    let mut fraction_ms = 0_i64;
    if matches!(bytes.get(index), Some(b'.' | b',')) {
        index += 1;
        let start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        if index == start {
            return None;
        }
        let digits = bytes.get(start..index)?;
        for position in 0..3 {
            let digit = digits
                .get(position)
                .map_or(0, |value| u64::from(*value - b'0'));
            fraction_ms = fraction_ms * 10 + digit as i64;
        }
    }

    let offset_minutes = match bytes.get(index) {
        Some(b'Z' | b'z') => {
            index += 1;
            0
        }
        Some(sign @ (b'+' | b'-')) => {
            let sign = if *sign == b'-' { -1 } else { 1 };
            if bytes.get(index + 3) != Some(&b':') {
                return None;
            }
            let offset_hour = parse_digits(bytes.get(index + 1..index + 3)?)?;
            let offset_minute = parse_digits(bytes.get(index + 4..index + 6)?)?;
            if offset_hour > 23 || offset_minute > 59 {
                return None;
            }
            index += 6;
            sign * (offset_hour as i64 * 60 + offset_minute as i64)
        }
        _ => return None,
    };
    if index != bytes.len() {
        return None;
    }

    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour as i64 * 3_600 + minute as i64 * 60 + second as i64
        - offset_minutes * 60;
    Some(seconds * 1_000 + fraction_ms)
}

fn parse_digits(bytes: &[u8]) -> Option<u32> {
    let mut value = 0_u32;
    for byte in bytes {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + u32::from(*byte - b'0');
    }
    Some(value)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's
/// `days_from_civil`).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime as i64 + 2) / 5 + day as i64 - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;
    use serde_json::json;

    fn spec() -> FieldSpec {
        FieldSpec {
            timestamp_field: Some("timestamp".into()),
            dedup_key_fields: vec!["message.id".into(), "requestId".into()],
            model_field: "message.model".into(),
            token_fields: TokenFieldPaths {
                input: "message.usage.input_tokens".into(),
                output: "message.usage.output_tokens".into(),
                cache_read: "message.usage.cache_read_input_tokens".into(),
                cache_write: "message.usage.cache_creation_input_tokens".into(),
            },
            usage_field: Some("message.usage".into()),
            record_type: Some(RecordTypeFilter {
                field: "type".into(),
                value: json!("assistant"),
            }),
        }
    }

    #[test]
    fn streaming_projection_matches_full_record_and_propagates_read_errors() {
        let value = json!({
            "type": "assistant", "timestamp": "2026-12-11T01:05:00Z",
            "requestId": "r1", "message": {
                "id": "m1", "model": "model-a", "content": ["ignored"],
                "usage": {"input_tokens": 10, "output_tokens": 3, "other": {"nested": true}}
            }
        });
        let bytes = serde_json::to_vec(&value).expect("encode");
        assert_eq!(
            RecordParser::new(&spec())
                .parse_stream(bytes.as_slice())
                .expect("stream"),
            parse_record(&value, &spec())
        );
        struct FailedRead;
        impl std::io::Read for FailedRead {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("read failed"))
            }
        }
        let error = RecordParser::new(&spec())
            .parse_stream(FailedRead)
            .expect_err("read error");
        assert!(error.is_io());
    }

    #[test]
    fn line_parser_matches_a_full_parse() {
        let usage = r#""message":{"id":"m","model":"a","usage":{"input_tokens":3}}"#;
        let lines = [
            format!(r#"{{"type":"assistant",{usage}}}"#),
            format!("  {{\"type\":\"assistant\",{usage}}}\r\n"),
            // Last duplicate wins, at the top level and nested.
            format!(r#"{{"type":"user","type":"assistant",{usage}}}"#),
            r#"{"type":"assistant","message":{"usage":{"input_tokens":1},"usage":{"input_tokens":7}}}"#.into(),
            r#"{"type":"assistant","message":{"usage":{"input_tokens":1},"usage":null}}"#.into(),
            // Escaped spellings of the keys the line filter and projection use.
            r#"{"type":"assistant","message":{"\u0075sage":{"input_tokens":5}}}"#.into(),
            r#"{"t\u0079pe":"assistant","message":{"usage":{"input_tokens":5}}}"#.into(),
            // The key only appears as text, or the usage has the wrong type.
            r#"{"type":"assistant","message":{"content":"\"usage\""}}"#.into(),
            r#"{"type":"assistant","message":{"content":"usage"}}"#.into(),
            r#"{"type":"assistant","message":{"usage":[1]}}"#.into(),
            r#"{"type":"assistant","message":[{"usage":{}}]}"#.into(),
            format!(r#"{{"type":"assistant",{usage}"#),
            format!(r#"{{"type":"assistant",{usage}}} x"#),
            format!(r#"[{{"type":"assistant",{usage}}}]"#),
            String::new(),
        ];
        let without_usage_field = FieldSpec {
            usage_field: None,
            ..spec()
        };
        for spec in [spec(), without_usage_field] {
            let parser = RecordParser::new(&spec);
            for line in &lines {
                let full = serde_json::from_str::<Value>(line.trim())
                    .ok()
                    .and_then(|value| parse_record(&value, &spec));
                assert_eq!(parser.parse_line(line.as_bytes()), full, "{line}");
            }
        }
        assert!(
            RecordParser::new(&spec())
                .parse_line(b"{\"x\":\"\xff\",\"message\":{\"usage\":{}},\"type\":\"assistant\"}")
                .is_none()
        );
    }

    #[test]
    fn odd_values_in_skipped_fields_do_not_discard_the_record() {
        for skipped in [
            r#""cut \ud83d""#,
            "1e999",
            &format!("{}{}", "[".repeat(200), "]".repeat(200)),
        ] {
            let line = format!(
                r#"{{"type":"assistant","content":{skipped},"message":{{"usage":{{"input_tokens":3}}}}}}"#
            );
            let spec = spec();
            let record = RecordParser::new(&spec).parse_line(line.as_bytes());
            assert_eq!(record.map(|record| record.tokens.input), Some(3), "{line}");
        }
    }

    #[test]
    fn parses_rfc3339_variants() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_ms("2026-12-11T01:05:00.123Z"),
            Some(1_796_951_100_123)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-11T03:05:00+02:00"),
            Some(1_796_951_100_000)
        );
        assert_eq!(parse_rfc3339_ms("not a timestamp"), None);
        assert_eq!(parse_rfc3339_ms("2026-13-11T01:05:00Z"), None);
    }

    #[test]
    fn normalizes_tokens_and_ignores_negative_or_non_numeric_values() {
        let record = json!({
            "type": "assistant",
            "timestamp": "2026-12-11T01:05:00Z",
            "requestId": "r1",
            "message": {
                "id": "m1",
                "model": "model-a",
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": -5,
                    "cache_read_input_tokens": "many",
                    "cache_creation_input_tokens": 2.9
                }
            }
        });
        let parsed = parse_record(&record, &spec()).expect("record");
        assert_eq!(
            parsed.tokens,
            TokenTotals {
                input: 10,
                output: 0,
                cache_read: 0,
                cache_write: 2,
            }
        );
        assert_eq!(parsed.model, "model-a");
        assert_eq!(parsed.dedup_key.as_deref(), Some("m1:r1"));
    }

    #[test]
    fn rejects_other_record_types_and_missing_usage() {
        let wrong_type = json!({ "type": "user", "message": { "usage": {} } });
        assert!(parse_record(&wrong_type, &spec()).is_none());
        let no_usage = json!({
            "type": "assistant",
            "message": { "id": "m", "model": "model-a" }
        });
        assert!(parse_record(&no_usage, &spec()).is_none());
    }

    #[test]
    fn counts_an_empty_usage_object_as_a_zero_record() {
        let empty = json!({
            "type": "assistant",
            "message": { "id": "m", "model": "model-a", "usage": {} }
        });
        let parsed = parse_record(&empty, &spec()).expect("record");
        assert_eq!(parsed.tokens.total(), 0);
    }
}
