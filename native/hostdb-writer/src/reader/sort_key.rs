//! The manual catalog order as SQLite stores it. INTEGER affinity permits
//! fractional REAL keys, and the reorder writers preserve them, so a page must
//! read them and continue after them exactly.
use rusqlite::types::{Value as SqlValue, ValueRef};
use serde_json::{Map, Value, json};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum SortKey {
    Integer(i64),
    Real(f64),
}

impl SortKey {
    pub fn read(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Self> {
        match row.get_ref(index)? {
            ValueRef::Real(key) => Ok(Self::Real(key)),
            _ => row.get(index).map(Self::Integer),
        }
    }

    pub fn bind(self) -> SqlValue {
        match self {
            Self::Integer(key) => SqlValue::Integer(key),
            Self::Real(key) => SqlValue::Real(key),
        }
    }

    pub fn to_json(self) -> Value {
        match self {
            Self::Integer(key) => json!(key),
            Self::Real(key) => json!(key),
        }
    }

    /// `{s,i}`. Released clients refuse a cursor whose `s` is not a safe
    /// integer, so any other key travels as exact text in `k`, and `s` is only
    /// near it. JSON numbers would not do: serde_json parses long fractions
    /// one unit off, which skips or repeats rows.
    pub fn cursor(self, id: &str) -> Value {
        let (near, exact) = match self {
            Self::Integer(key) => (key, key.to_string()),
            Self::Real(key) => (key as i64, key.to_string()),
        };
        let safe = near.clamp(-MAX_SAFE_INTEGER, MAX_SAFE_INTEGER);
        let mut payload = json!({"s": safe, "i": id});
        if self != Self::Integer(safe) {
            payload["k"] = json!(exact);
        }
        payload
    }

    pub fn from_cursor(record: &Map<String, Value>) -> Option<Self> {
        let safe = record
            .get("s")
            .and_then(Value::as_i64)
            .filter(|key| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(key))?;
        let Some(exact) = record.get("k") else {
            return Some(Self::Integer(safe));
        };
        let exact = exact.as_str()?;
        if let Ok(key) = exact.parse() {
            return Some(Self::Integer(key));
        }
        let key = exact.parse::<f64>().ok().filter(|key| !key.is_nan())?;
        Some(Self::Real(key))
    }
}
