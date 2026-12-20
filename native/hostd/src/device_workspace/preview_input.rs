use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use uuid::Uuid;

const INVALID: &str = "Unsupported device-preview input.";

#[derive(Default)]
pub(super) struct PreviewInput {
    touches: BTreeMap<u8, (f64, f64)>,
    keys: BTreeSet<u16>,
}

impl PreviewInput {
    pub(super) fn new() -> Self {
        Self::default()
    }

    pub(super) fn accept(
        &mut self,
        envelope: &Value,
        epoch: Uuid,
        control: bool,
    ) -> Result<String, String> {
        let invalid = || INVALID.to_owned();
        let obj = envelope.as_object().ok_or_else(invalid)?;
        if obj.len() != 4
            || envelope["version"] != 1
            || envelope["epoch"].as_str() != Some(&epoch.to_string())
            || envelope["binary"].as_bool() != Some(false)
        {
            return Err(invalid());
        }
        let data = envelope["data"].as_str().ok_or_else(invalid)?;
        if data.is_empty() || data.encode_utf16().count() > 48 * 1024 {
            return Err(invalid());
        }
        let mut packet: Value = serde_json::from_str(data).map_err(|_| invalid())?;
        let obj = packet.as_object().ok_or_else(invalid)?;
        let kind = packet["type"].as_str().ok_or_else(invalid)?;
        let fields: &[&str] = match kind {
            "reset-video" => &["type", "ack"],
            "touch" => &["type", "action", "x", "y", "pointerId", "ack", "record"],
            "key" => &["type", "keycode", "action", "metaState", "ack", "record"],
            "text" => &["type", "text", "ack", "record"],
            "home" | "back" => &["type", "ack", "record"],
            _ => return Err(invalid()),
        };
        if obj.keys().any(|key| !fields.contains(&key.as_str()))
            || obj.get("ack").is_some_and(|v| !v.is_boolean())
            || obj.get("record").is_some_and(|v| v != false)
        {
            return Err(invalid());
        }
        if kind == "reset-video" {
            return Ok(json!({"type":"reset-video","ack":false}).to_string());
        }
        if !control {
            return Err("This session has view access only.".to_owned());
        }
        match kind {
            "touch" => {
                let phase = packet["action"].as_str().ok_or_else(invalid)?;
                let x = packet["x"]
                    .as_f64()
                    .filter(|v| (0.0..=1.0).contains(v))
                    .ok_or_else(invalid)?;
                let y = packet["y"]
                    .as_f64()
                    .filter(|v| (0.0..=1.0).contains(v))
                    .ok_or_else(invalid)?;
                let id = match obj.get("pointerId") {
                    None => 0,
                    Some(v) => v.as_u64().filter(|v| *v <= 1).ok_or_else(invalid)? as u8,
                };
                match phase {
                    "down" if !self.touches.contains_key(&id) => {
                        self.touches.insert(id, (x, y));
                    }
                    "move" if self.touches.contains_key(&id) => {
                        self.touches.insert(id, (x, y));
                    }
                    "up" if self.touches.contains_key(&id) => {
                        self.touches.remove(&id);
                    }
                    _ => return Err(invalid()),
                }
            }
            "key" => {
                let code = packet["keycode"]
                    .as_u64()
                    .filter(|v| *v <= 1024)
                    .ok_or_else(invalid)? as u16;
                if obj
                    .get("metaState")
                    .is_some_and(|v| !v.as_u64().is_some_and(|v| v <= 0x7fff_ffff))
                {
                    return Err(invalid());
                }
                match obj.get("action").and_then(Value::as_str) {
                    None if !obj.contains_key("action") => {}
                    Some("down") if self.keys.len() < 32 || self.keys.contains(&code) => {
                        self.keys.insert(code);
                    }
                    Some("up") => {
                        self.keys.remove(&code);
                    }
                    _ => return Err(invalid()),
                }
            }
            "text" => {
                let text = packet["text"].as_str().ok_or_else(invalid)?;
                if text.is_empty() || text.encode_utf16().count() > 2000 {
                    return Err(invalid());
                }
            }
            _ => {}
        }
        packet["ack"] = json!(true);
        packet["record"] = json!(false);
        Ok(packet.to_string())
    }

    pub(super) fn release(&mut self) -> Vec<String> {
        let mut packets = Vec::new();
        for (id, (x, y)) in std::mem::take(&mut self.touches) {
            packets.push(json!({"type":"touch","action":"up","pointerId":id,"x":x,"y":y,"ack":true,"record":false}).to_string());
        }
        for code in std::mem::take(&mut self.keys) {
            packets.push(
                json!({"type":"key","action":"up","keycode":code,"ack":true,"record":false})
                    .to_string(),
            );
        }
        packets
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn envelope(epoch: Uuid, data: Value) -> Value {
        json!({"version":1,"epoch":epoch.to_string(),"binary":false,"data":data.to_string()})
    }

    #[test]
    fn rejects_stale_invalid_and_view_only_inputs() {
        let mut state = PreviewInput::new();
        let epoch = Uuid::new_v4();
        let touch = json!({"type":"touch","action":"down","x":0.2,"y":0.4});
        assert!(
            state
                .accept(&envelope(Uuid::new_v4(), touch.clone()), epoch, true)
                .is_err()
        );
        assert!(state.accept(&envelope(epoch, touch), epoch, false).is_err());
        assert!(
            state
                .accept(
                    &envelope(epoch, json!({"type":"shell","command":"x"})),
                    epoch,
                    true
                )
                .is_err()
        );
        assert!(
            state
                .accept(
                    &envelope(epoch, json!({"type":"touch","action":"move","x":0,"y":0})),
                    epoch,
                    true
                )
                .is_err()
        );
        assert!(
            state
                .accept(
                    &envelope(epoch, json!({"type":"reset-video"})),
                    epoch,
                    false
                )
                .is_ok()
        );
        assert!(state.release().is_empty());
    }

    #[test]
    fn releases_only_admitted_presses() {
        let mut state = PreviewInput::new();
        let epoch = Uuid::new_v4();
        let down = envelope(
            epoch,
            json!({"type":"touch","action":"down","x":0.2,"y":0.4,"pointerId":1}),
        );
        let sent: Value =
            serde_json::from_str(&state.accept(&down, epoch, true).expect("down")).expect("json");
        assert_eq!(sent["ack"], true);
        assert_eq!(sent["record"], false);
        assert!(state.accept(&down, epoch, true).is_err());
        state
            .accept(
                &envelope(epoch, json!({"type":"key","action":"down","keycode":42})),
                epoch,
                true,
            )
            .expect("key");
        let releases = state.release();
        assert_eq!(releases.len(), 2);
        assert!(state.release().is_empty());
    }
}
