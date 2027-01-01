//! ECMAScript-compatible `JSON.stringify` for `serde_json::Value`.
//!
//! The Rust writer must persist byte-identical JSON to the TypeScript oracle
//! in `src/host/db`, which formats numbers through `JSON.stringify`. Both
//! `serde_json::to_string` and JS produce shortest round-trip decimals, but
//! they disagree on exponent thresholds and exponent spelling: JS prints
//! `0.000003` where serde prints `3e-6`, and `1e+21` where serde prints
//! `1e21`. Rebuilding an already formatted string inside `Value` does not
//! help because `Value` serializes its stored `f64` again, so the value tree
//! is walked here and floats are emitted with `ryu-js` (ECMAScript
//! Number-to-String).
//!
//! Object insertion order comes from `serde_json`'s `preserve_order` map.
//! Strings and keys are escaped directly into the output buffer.

use serde_json::{Map, Number, Value};

/// Serialize `value` the way `JSON.stringify(value)` does.
pub fn json_string(value: &Value) -> String {
    let mut out = String::new();
    write_value(value, &mut out);
    out
}

pub(crate) fn write_value(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => write_number(number, out),
        Value::String(text) => write_string(text, out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => write_object(map, out),
    }
}

pub(crate) fn write_object(map: &Map<String, Value>, out: &mut String) {
    out.push('{');
    for (index, (key, item)) in map.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_string(key, out);
        out.push(':');
        write_value(item, out);
    }
    out.push('}');
}

fn write_string(text: &str, out: &mut String) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.reserve(text.len() + 2);
    out.push('"');
    let mut start = 0;
    for (index, byte) in text.bytes().enumerate() {
        let escape = match byte {
            b'"' => '"',
            b'\\' => '\\',
            b'\n' => 'n',
            b'\r' => 'r',
            b'\t' => 't',
            8 => 'b',
            12 => 'f',
            0..=31 => 'u',
            _ => continue,
        };
        // Only ASCII bytes need escaping, so these are UTF-8 boundaries.
        out.push_str(&text[start..index]);
        out.push('\\');
        out.push(escape);
        if escape == 'u' {
            out.push_str("00");
            out.push(HEX[usize::from(byte >> 4)] as char);
            out.push(HEX[usize::from(byte & 15)] as char);
        }
        start = index + 1;
    }
    out.push_str(&text[start..]);
    out.push('"');
}

fn write_number(number: &Number, out: &mut String) {
    if let Some(value) = number.as_i64() {
        out.push_str(&value.to_string());
    } else if let Some(value) = number.as_u64() {
        out.push_str(&value.to_string());
    } else if let Some(value) = number.as_f64() {
        write_float(value, out);
    } else {
        // serde_json numbers always map to one of the representations above.
        out.push_str("null");
    }
}

fn write_float(value: f64, out: &mut String) {
    if !value.is_finite() {
        // `JSON.stringify(NaN)` and `JSON.stringify(Infinity)` are `null`.
        out.push_str("null");
        return;
    }
    let mut buffer = ryu_js::Buffer::new();
    out.push_str(buffer.format(value));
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
