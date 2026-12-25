//! Read a few fields from large JSON records without building the whole tree.
//!
//! Use this for logs and transcripts. Small documents can stay `Value`.

use std::collections::BTreeMap;
use std::fmt;
use std::io::Read;

use serde::Deserialize;
use serde::de::{DeserializeSeed, Deserializer, Error, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};

/// Dotted object paths to keep. Build it once and reuse it for every record.
///
/// The result has the same shape as a full parse, reduced to the known paths.
/// A path that holds an object with no known children becomes `{}`, and one
/// that holds an array becomes `null`. The last duplicate key wins.
///
/// Skipped fields are checked for JSON structure only. A lone surrogate escape
/// or an out-of-range number inside one does not reject the record, which
/// matches `JSON.parse`.
#[derive(Debug, Default)]
pub struct JsonFields(Node);

#[derive(Debug, Default)]
struct Node {
    children: BTreeMap<String, Node>,
    subtree: bool,
}

impl JsonFields {
    pub fn new<'a>(paths: impl IntoIterator<Item = &'a str>) -> Self {
        let mut fields = Self::default();
        for path in paths {
            fields.node(path);
        }
        fields
    }

    /// Also keep everything below `path`.
    #[must_use]
    pub fn with_subtree(mut self, path: &str) -> Self {
        self.node(path).subtree = true;
        self
    }

    fn node(&mut self, path: &str) -> &mut Node {
        let mut node = &mut self.0;
        for part in path.split('.').filter(|_| !path.is_empty()) {
            node = node.children.entry(part.to_owned()).or_default();
        }
        node
    }

    pub fn parse_str(&self, text: &str) -> serde_json::Result<Value> {
        self.parse(serde_json::Deserializer::from_str(text))
    }

    pub fn parse_reader(&self, reader: impl Read) -> serde_json::Result<Value> {
        self.parse(serde_json::Deserializer::from_reader(reader))
    }

    fn parse<'de, R: serde_json::de::Read<'de>>(
        &self,
        mut deserializer: serde_json::Deserializer<R>,
    ) -> serde_json::Result<Value> {
        let value = NodeSeed(&self.0).deserialize(&mut deserializer)?;
        deserializer.end()?;
        Ok(value)
    }
}

/// Look a key up without allocating a string for each skipped field.
struct KeySeed<'a>(&'a BTreeMap<String, Node>);

impl<'de, 'a> DeserializeSeed<'de> for KeySeed<'a> {
    type Value = Option<(&'a str, &'a Node)>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl<'a> Visitor<'_> for KeySeed<'a> {
    type Value = Option<(&'a str, &'a Node)>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("an object key")
    }

    fn visit_str<E: Error>(self, key: &str) -> Result<Self::Value, E> {
        Ok(self
            .0
            .get_key_value(key)
            .map(|(key, child)| (key.as_str(), child)))
    }
}

struct NodeSeed<'a>(&'a Node);

impl<'de> DeserializeSeed<'de> for NodeSeed<'_> {
    type Value = Value;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        if self.0.subtree {
            return Value::deserialize(deserializer);
        }
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for NodeSeed<'_> {
    type Value = Value;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Value, M::Error> {
        let mut object = Map::new();
        while let Some(known) = map.next_key_seed(KeySeed(&self.0.children))? {
            if let Some((key, child)) = known {
                object.insert(key.to_owned(), map.next_value_seed(NodeSeed(child))?);
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        Ok(Value::Object(object))
    }

    fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> Result<Value, S::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Value::Null)
    }

    fn visit_bool<E: Error>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E: Error>(self, value: i64) -> Result<Value, E> {
        Ok(Value::from(value))
    }

    fn visit_u64<E: Error>(self, value: u64) -> Result<Value, E> {
        Ok(Value::from(value))
    }

    fn visit_f64<E: Error>(self, value: f64) -> Result<Value, E> {
        Ok(Value::from(value))
    }

    fn visit_str<E: Error>(self, value: &str) -> Result<Value, E> {
        Ok(Value::from(value))
    }

    fn visit_unit<E: Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_known_paths_and_drops_the_rest() {
        let fields =
            JsonFields::new(["id", "message.role", "message.usage", "list"]).with_subtree("kind");
        let text = r#"{"id":7,"skip":{"a":[1,{"b":2}]},"list":[1,2],"kind":{"x":[true]},
            "message":{"r\u006fle":"user","usage":{"input":3},"content":"dropped"}}"#;
        let expected = json!({
            "id": 7, "list": null, "kind": {"x": [true]},
            "message": {"role": "user", "usage": {}}
        });
        assert_eq!(fields.parse_str(text).expect("text"), expected);
        assert_eq!(
            fields.parse_reader(text.as_bytes()).expect("reader"),
            expected
        );
    }

    #[test]
    fn follows_full_parse_rules_for_kept_fields() {
        let fields = JsonFields::new(["a.b"]);
        for text in [
            r#"{"a":{"b":1},"a":{"b":2}}"#,
            r#"{"a":{"b":1},"a":null}"#,
            r#"{"a":"text"}"#,
            r#"{"a":{"b":-1.5}}"#,
            "null",
            r#""text""#,
        ] {
            let full: Value = serde_json::from_str(text).expect("full parse");
            assert_eq!(fields.parse_str(text).expect("fields"), full, "{text}");
        }
        for text in [
            "",
            "{",
            r#"{"a":{}} x"#,
            r#"{"a":{"b":"\ud800"}}"#,
            r#"{"z":[1,}"#,
        ] {
            assert!(fields.parse_str(text).is_err(), "{text}");
        }
    }

    #[test]
    fn odd_values_in_skipped_fields_are_not_errors() {
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        for skipped in [r#""cut \ud83d""#, "1e999", deep.as_str()] {
            let text = format!(r#"{{"skip":{skipped},"id":1}}"#);
            let value = JsonFields::new(["id"]).parse_str(&text).expect("record");
            assert_eq!(value, json!({"id": 1}));
        }
    }
}
