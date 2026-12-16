//! Authenticated cursor verification belongs to the listener lifetime. Only a
//! successful WebSocket upgrade can establish a baseline for an older client.
use serde_json::{Value, json};
use std::collections::VecDeque;
const LIMIT: usize = 4096;

pub(super) struct Cursors {
    pub(super) epoch: String,
    legacy: VecDeque<String>,
}
impl Cursors {
    pub(super) fn new() -> Self {
        Self {
            epoch: uuid::Uuid::new_v4().to_string(),
            legacy: VecDeque::new(),
        }
    }
    pub(super) fn accept(&mut self, input: &Value) -> Result<Value, String> {
        let session = input["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or("Invalid event session")?;
        let positive = match &input["lastSeenSeq"] {
            Value::Null => false,
            value => {
                value
                    .as_u64()
                    .filter(|n| *n <= 9_007_199_254_740_991)
                    .ok_or("Invalid event cursor")?
                    > 0
            }
        };
        let verified = match &input["epochResume"] {
            Value::Null => {
                let previous = self.legacy.iter().position(|s| s == session);
                if let Some(index) = previous {
                    self.legacy.remove(index);
                } else if self.legacy.len() == LIMIT {
                    self.legacy.pop_front();
                }
                self.legacy.push_back(session.into());
                !positive || previous.is_some()
            }
            Value::Object(_) => !positive || input["epochResume"]["lastSeenEpoch"] == self.epoch,
            _ => return Err("Invalid event epoch".into()),
        };
        Ok(json!({"verified":verified,"epoch":self.epoch}))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verifies_declared_epochs_and_bounds_session_memory() -> Result<(), String> {
        let mut cursors = Cursors::new();
        let mut input =
            json!({"sessionId":"a","lastSeenSeq":7,"epochResume":{"lastSeenEpoch":cursors.epoch}});
        assert_eq!(cursors.accept(&input)?["verified"], true);
        assert_eq!(Cursors::new().accept(&input)?["verified"], false);
        input["epochResume"] = Value::Null;
        assert_eq!(cursors.accept(&input)?["verified"], false);
        assert_eq!(cursors.accept(&input)?["verified"], true);
        for i in 0..LIMIT {
            cursors.accept(&json!({"sessionId":i.to_string(),"lastSeenSeq":0}))?;
        }
        assert_eq!(cursors.legacy.len(), LIMIT);
        assert_eq!(cursors.accept(&input)?["verified"], false);
        Ok(())
    }
}
