//! ECMAScript-compatible `JSON.stringify` for `serde_json::Value`.
//!
//! The Rust writer must persist byte-identical JSON to the TypeScript oracle
//! in `src/host/db`, which formats numbers through `JSON.stringify`. Both
//! `serde_json::to_string` and JS produce shortest round-trip decimals, but
//! they disagree on exponent thresholds and exponent spelling: JS prints
//! `0.000003` where serde prints `3e-6`, and `1e+21` where serde prints
//! `1e21`. Keep serde_json's compact integer, string and preserve_order map
//! encoding, and use ryu-js for the finite floats passed to the formatter.

use std::io::{self, Write};

use serde::Serialize;
use serde_json::{Map, Serializer, Value, ser::Formatter};

struct JsFormatter;

impl Formatter for JsFormatter {
    fn write_f32<W: ?Sized + Write>(&mut self, writer: &mut W, value: f32) -> io::Result<()> {
        writer.write_all(ryu_js::Buffer::new().format_finite(value).as_bytes())
    }

    fn write_f64<W: ?Sized + Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        writer.write_all(ryu_js::Buffer::new().format_finite(value).as_bytes())
    }
}

pub(crate) fn write_json<W: Write, T: ?Sized + Serialize>(writer: W, value: &T) -> io::Result<()> {
    value
        .serialize(&mut Serializer::with_formatter(writer, JsFormatter))
        .map_err(io::Error::from)
}

// serde_json emits complete UTF-8 fragments. Append without copying or
// revalidating the existing prefix when building a history page.
struct StringWriter<'a>(&'a mut String);

impl Write for StringWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0
            .push_str(std::str::from_utf8(bytes).map_err(io::Error::other)?);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn append_json<T: ?Sized + Serialize>(value: &T, out: &mut String) {
    let start = out.len();
    if write_json(StringWriter(out), value).is_err() {
        out.truncate(start);
        out.push_str("null");
    }
}

pub(crate) fn json_string_of<T: ?Sized + Serialize>(value: &T) -> String {
    let mut out = String::new();
    append_json(value, &mut out);
    out
}

pub fn json_string(value: &Value) -> String {
    json_string_of(value)
}

pub(crate) fn write_value(value: &Value, out: &mut String) {
    append_json(value, out);
}

pub(crate) fn write_object(map: &Map<String, Value>, out: &mut String) {
    append_json(map, out);
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use serde_json::{Number, Value, json};

    use super::json_string;

    #[test]
    fn matches_json_stringify_for_usage_cost_values() {
        for (value, expected) in [
            (0.000003_f64, "0.000003"),
            (0.000004, "0.000004"),
            (0.000001, "0.000001"),
            (0.0000001, "1e-7"),
            (0.000000123, "1.23e-7"),
            (100000000000000000000.0, "100000000000000000000"),
            (1e21, "1e+21"),
            (1.5, "1.5"),
            (2.0, "2"),
            (0.1 + 0.2, "0.30000000000000004"),
        ] {
            assert_eq!(json_string(&json!(value)), expected, "float {value}");
        }
    }

    #[test]
    fn negative_zero_serializes_as_zero() {
        assert_eq!(
            super::json_string_of(&[-0.0_f32, f32::NAN, f32::INFINITY]),
            "[0,null,null]"
        );
        assert_eq!(
            super::json_string_of(&[f64::NEG_INFINITY, f64::NAN]),
            "[null,null]"
        );
        let negative_zero = Number::from_f64(-0.0).expect("-0.0 is finite");
        assert_eq!(json_string(&Value::Number(negative_zero)), "0");
        assert_eq!(json_string(&json!({ "amount": -0.0 })), "{\"amount\":0}");
        // Parsed JSON `-0` also carries the negative-zero sign bit.
        let parsed: Value = serde_json::from_str("-0").expect("-0 parses");
        assert_eq!(json_string(&parsed), "0");
    }

    #[test]
    fn integer_numbers_keep_exact_values() {
        assert_eq!(json_string(&json!(42)), "42");
        assert_eq!(json_string(&json!(-7)), "-7");
        assert_eq!(
            json_string(&json!(u64::MAX)),
            u64::MAX.to_string(),
            "unsigned values above i64::MAX stay exact"
        );
    }

    #[test]
    fn strings_and_control_escapes_match_json_stringify() {
        let all: String = (0..=127u8).map(char::from).collect();
        let value = json!({ (format!("😀{all}")): [all, "", "é\u{2028}\u{2029}"] });
        assert_eq!(json_string(&value), serde_json::to_string(&value).unwrap());
        let text = "quote:\" slash:\\ newline:\n tab:\t backspace:\u{8} form:\u{c} cr:\r \
                    ctrl:\u{1} unicode:é →";
        assert_eq!(
            json_string(&Value::String(text.to_string())),
            "\"quote:\\\" slash:\\\\ newline:\\n tab:\\t backspace:\\b form:\\f cr:\\r \
             ctrl:\\u0001 unicode:é →\""
        );
    }

    #[test]
    fn preserves_object_insertion_order_and_arrays() {
        let value = json!({
            "z": [1, {"b": true, "a": null}, "two"],
            "a": {},
            "m": 0.000003
        });
        assert_eq!(
            json_string(&value),
            "{\"z\":[1,{\"b\":true,\"a\":null},\"two\"],\"a\":{},\"m\":0.000003}"
        );
    }
}
