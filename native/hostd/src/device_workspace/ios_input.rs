//! Input for a simulator's live preview: the hub's tagged JSON packets,
//! admitted one kind at a time.

use std::collections::BTreeSet;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use uuid::Uuid;

const TOUCH: u8 = 0x03;
const BUTTON: u8 = 0x04;
const TWO_FINGERS: u8 = 0x05;
const KEY: u8 = 0x06;
const SCROLL: u8 = 0x0b;
const KEYBOARD_CAPTURE: u8 = 0x0e;

/// The presses one socket holds, so they can be let go when it closes.
#[derive(Default)]
pub(super) struct IosInput {
    touch: Option<Value>,
    two_fingers: Option<Value>,
    keys: BTreeSet<u64>,
}

fn unit(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n))
}

/// Whether a drag may move from its current state through `phase`.
fn follows(phase: Option<&str>, held: bool) -> bool {
    match phase {
        Some("begin") => !held,
        Some("move" | "end") => held,
        _ => false,
    }
}

fn packet(tag: u8, value: &Value) -> Vec<u8> {
    let mut bytes = vec![tag];
    bytes.extend_from_slice(value.to_string().as_bytes());
    bytes
}

fn ended(mut value: Value) -> Value {
    value["type"] = json!("end");
    if let Some(fields) = value.as_object_mut() {
        fields.remove("edge");
    }
    value
}

impl IosInput {
    /// The packet for the hub, or None if the envelope is stale or carries
    /// anything but a known input.
    pub(super) fn accept(&mut self, envelope: &Value, epoch: Uuid) -> Option<Vec<u8>> {
        if envelope.as_object()?.len() != 4
            || envelope["version"] != 1
            || envelope["epoch"].as_str() != Some(&epoch.to_string())
            || envelope["binary"] != true
        {
            return None;
        }
        let data = envelope["data"].as_str().filter(|s| s.len() <= 48 * 1024)?;
        let bytes = STANDARD.decode(data).ok()?;
        let (&tag, body) = bytes.split_first()?;
        let value: Value = serde_json::from_slice(body).ok()?;
        self.admit(tag, &value)?;
        Some(packet(tag, &value))
    }

    fn admit(&mut self, tag: u8, value: &Value) -> Option<()> {
        let fields = value.as_object()?;
        let only = |names: &[&str]| fields.keys().all(|key| names.contains(&key.as_str()));
        let phase = value["type"].as_str();
        let valid = match tag {
            TOUCH => {
                only(&["type", "x", "y", "edge"])
                    && unit(&value["x"])
                    && unit(&value["y"])
                    && fields
                        .get("edge")
                        .is_none_or(|edge| edge.as_u64().is_some_and(|edge| edge <= 15))
                    && follows(phase, self.touch.is_some())
            }
            TWO_FINGERS => {
                only(&["type", "x1", "y1", "x2", "y2"])
                    && ["x1", "y1", "x2", "y2"].iter().all(|key| unit(&value[key]))
                    && follows(phase, self.two_fingers.is_some())
            }
            BUTTON => only(&["button"]) && value["button"] == "home",
            KEYBOARD_CAPTURE => only(&["enabled"]) && value["enabled"] == false,
            KEY => {
                only(&["type", "usage"])
                    && value["usage"].as_u64().is_some_and(|usage| {
                        usage <= 255
                            && match phase {
                                Some("up") => true,
                                Some("down") => self.keys.len() < 32 || self.keys.contains(&usage),
                                _ => false,
                            }
                    })
            }
            SCROLL => {
                only(&["x", "y", "dx", "dy"])
                    && unit(&value["x"])
                    && unit(&value["y"])
                    && ["dx", "dy"]
                        .iter()
                        .all(|key| value[key].as_f64().is_some_and(|n| n.abs() <= 50_000.0))
            }
            _ => false,
        };
        if !valid {
            return None;
        }
        let held = (phase != Some("end")).then(|| value.clone());
        match tag {
            TOUCH => self.touch = held,
            TWO_FINGERS => self.two_fingers = held,
            KEY => {
                let usage = value["usage"].as_u64()?;
                if phase == Some("down") {
                    self.keys.insert(usage);
                } else {
                    self.keys.remove(&usage);
                }
            }
            _ => {}
        }
        Some(())
    }

    /// The packets that let go of everything still pressed.
    pub(super) fn release(&mut self) -> Vec<Vec<u8>> {
        let mut packets = Vec::new();
        if let Some(touch) = self.touch.take() {
            packets.push(packet(TOUCH, &ended(touch)));
        }
        if let Some(fingers) = self.two_fingers.take() {
            packets.push(packet(TWO_FINGERS, &ended(fingers)));
        }
        for usage in std::mem::take(&mut self.keys) {
            packets.push(packet(KEY, &json!({"type":"up","usage":usage})));
        }
        packets
    }
}

/// The public fields of a helper config. Before its first frame a helper
/// reports a 0x0 screen.
pub(super) fn screen_config(bytes: &[u8]) -> Option<Value> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let mut out = json!({});
    for key in ["width", "height"] {
        out[key] = json!(value[key].as_u64().filter(|size| *size <= 16_384)?);
    }
    type Check = fn(&Value) -> bool;
    let optional: [(&str, Check); 5] = [
        ("orientation", |v| {
            matches!(
                v.as_str(),
                Some("portrait" | "landscape_left" | "portrait_upside_down" | "landscape_right")
            )
        }),
        ("inputUnavailable", Value::is_boolean),
        ("screenId", |v| v.as_u64().is_some_and(|id| id <= 64)),
        ("supportsHingeAngle", Value::is_boolean),
        ("hingeAngle", |v| {
            v.as_f64().is_some_and(|a| (0.0..=180.0).contains(&a))
        }),
    ];
    for (key, valid) in optional {
        if let Some(field) = value.get(key) {
            if !valid(field) {
                return None;
            }
            out[key] = field.clone();
        }
    }
    Some(out)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn send(input: &mut IosInput, tag: u8, value: Value) -> Option<Vec<u8>> {
        let epoch = Uuid::nil();
        let data = STANDARD.encode(packet(tag, &value));
        input.accept(
            &json!({"version":1,"epoch":epoch.to_string(),"binary":true,"data":data}),
            epoch,
        )
    }

    #[test]
    fn known_input_passes_and_everything_else_is_refused() {
        let mut input = IosInput::default();
        for (tag, value) in [
            (TOUCH, json!({"type":"begin","x":0.5,"y":1,"edge":3})),
            (TOUCH, json!({"type":"move","x":0.5,"y":0})),
            (TOUCH, json!({"type":"end","x":0.5,"y":0})),
            (BUTTON, json!({"button":"home"})),
            (SCROLL, json!({"x":0,"y":0,"dx":-5.5,"dy":50000})),
            (KEYBOARD_CAPTURE, json!({"enabled":false})),
        ] {
            assert_eq!(
                send(&mut input, tag, value.clone()),
                Some(packet(tag, &value)),
                "{value}"
            );
        }
        for (tag, value) in [
            (TOUCH, json!({"type":"move","x":0,"y":0})),
            (TOUCH, json!({"type":"begin","x":1.1,"y":0})),
            (TOUCH, json!({"type":"begin","x":0,"y":0,"more":1})),
            (BUTTON, json!({"button":"lock"})),
            (KEY, json!({"type":"down","usage":256})),
            (SCROLL, json!({"x":0,"y":0,"dx":50001,"dy":0})),
            (KEYBOARD_CAPTURE, json!({"enabled":true})),
            // The hinge has its own checked route.
            (0x0f, json!({"angle":90})),
        ] {
            assert_eq!(send(&mut input, tag, value.clone()), None, "{tag} {value}");
        }
    }

    #[test]
    fn stale_or_text_envelopes_are_refused() {
        let data = STANDARD.encode(packet(BUTTON, &json!({"button":"home"})));
        let good = json!({"version":1,"epoch":Uuid::nil().to_string(),"binary":true,"data":data});
        let mut input = IosInput::default();
        assert!(input.accept(&good, Uuid::nil()).is_some());
        assert!(input.accept(&good, Uuid::new_v4()).is_none());
        for (key, value) in [
            ("binary", json!(false)),
            ("version", json!(2)),
            ("data", json!("!")),
            ("extra", json!(1)),
        ] {
            let mut bad = good.clone();
            bad[key] = value;
            assert!(input.accept(&bad, Uuid::nil()).is_none(), "{key}");
        }
    }

    #[test]
    fn closing_releases_exactly_what_is_pressed() {
        let mut input = IosInput::default();
        send(
            &mut input,
            TOUCH,
            json!({"type":"begin","x":0.25,"y":0.5,"edge":1}),
        )
        .unwrap();
        for usage in [4, 5] {
            send(&mut input, KEY, json!({"type":"down","usage":usage})).unwrap();
        }
        send(&mut input, KEY, json!({"type":"up","usage":4})).unwrap();
        assert_eq!(
            input.release(),
            [
                packet(TOUCH, &json!({"type":"end","x":0.25,"y":0.5})),
                packet(KEY, &json!({"type":"up","usage":5})),
            ]
        );
        assert!(input.release().is_empty());
    }

    #[test]
    fn screen_config_keeps_only_valid_public_fields() {
        let config = json!({
            "width": 1398, "height": 2034, "orientation": "portrait", "screenId": 1,
            "supportsHingeAngle": true, "hingeAngle": 90.5, "observedDeviceState": {"x": 1},
        });
        assert_eq!(
            screen_config(config.to_string().as_bytes()).unwrap(),
            json!({
                "width": 1398, "height": 2034, "orientation": "portrait", "screenId": 1,
                "supportsHingeAngle": true, "hingeAngle": 90.5,
            })
        );
        assert!(screen_config(br#"{"width":0,"height":0}"#).is_some());
        for (key, value) in [
            ("width", json!(-1)),
            ("height", json!(20_000)),
            ("orientation", json!("sideways")),
            ("hingeAngle", json!(181)),
        ] {
            let mut bad = config.clone();
            bad[key] = value;
            assert!(screen_config(bad.to_string().as_bytes()).is_none(), "{key}");
        }
    }
}
