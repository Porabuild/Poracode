//! Relay control-protocol parsing and frame construction.
//!
//! Mirrors the zod schemas in `src/shared/remote/relayProtocol.ts`. Unknown or
//! invalid frames are dropped silently, exactly like `safeParse`; the protocol
//! version is exact (currently 3) so mixed-version pairing fails instead of
//! silently corrupting binary WebSocket payloads.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::forward::{self, ForwardContext};
use crate::limits::{BINARY_FRAME_HEADER_BYTES, BINARY_FRAME_MAX_CHANNEL_ID_BYTES};

pub const PROTOCOL_VERSION: u32 = 3;
/// Existing ws-close reason used to signal a per-channel 1009 rejection.
pub const RELAY_WS_PAYLOAD_TOO_LARGE_REASON: &str = "payload too large";
const BINARY_WEBSOCKET_KIND: u8 = 1;

pub(crate) type HeaderMap = BTreeMap<String, String>;

#[derive(Debug)]
pub(crate) struct RegisterFrame {
    pub(crate) server_id: String,
    pub(crate) secret: String,
    pub(crate) label: Option<String>,
    pub(crate) origin_secret: Option<String>,
}

#[derive(Debug)]
pub(crate) struct ResponseHead {
    pub(crate) status: u16,
    pub(crate) headers: HeaderMap,
    pub(crate) set_cookies: Vec<String>,
}

#[derive(Debug)]
pub(crate) enum HostFrame {
    Response {
        id: String,
        head: ResponseHead,
        body: String,
    },
    RequestError {
        id: String,
        message: String,
    },
    Open {
        id: String,
        head: ResponseHead,
    },
    Chunk {
        id: String,
        body: String,
    },
    End {
        id: String,
        error: Option<String>,
    },
    WsData {
        id: String,
        data: String,
    },
    WsClose {
        id: String,
        reason: Option<String>,
    },
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn optional_string(value: Option<&Value>) -> Option<Option<String>> {
    match value {
        None => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        Some(_) => None,
    }
}

fn parse_headers(value: Option<&Value>) -> Option<HeaderMap> {
    let object = value?.as_object()?;
    let mut headers = HeaderMap::new();
    for (key, value) in object {
        headers.insert(key.clone(), value.as_str()?.to_owned());
    }
    Some(headers)
}

fn parse_set_cookies(value: Option<&Value>) -> Option<Vec<String>> {
    match value {
        None => Some(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned))
            .collect(),
        Some(_) => None,
    }
}

fn parse_status(value: Option<&Value>) -> Option<u16> {
    let number = value?.as_i64()?;
    u16::try_from(number)
        .ok()
        .filter(|status| (100..=599).contains(status))
}

fn parse_response_head(value: &Value) -> Option<ResponseHead> {
    let object = value.as_object()?;
    Some(ResponseHead {
        status: parse_status(object.get("status"))?,
        headers: parse_headers(object.get("headers"))?,
        set_cookies: parse_set_cookies(object.get("setCookies"))?,
    })
}

pub(crate) fn parse_register(value: &Value) -> Option<RegisterFrame> {
    let object = value.as_object()?;
    if object.get("t").and_then(Value::as_str) != Some("register") {
        return None;
    }
    if object.get("protocolVersion").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION)) {
        return None;
    }
    let origin_secret = optional_string(object.get("originSecret"))?;
    if let Some(secret) = &origin_secret
        && !forward::is_origin_secret(secret)
    {
        return None;
    }
    Some(RegisterFrame {
        server_id: non_empty_string(object.get("serverId"))?,
        secret: non_empty_string(object.get("secret"))?,
        label: optional_string(object.get("label"))?,
        origin_secret,
    })
}

pub(crate) fn parse_host_frame(value: &Value) -> Option<HostFrame> {
    let object = value.as_object()?;
    let id = non_empty_string(object.get("id"));
    match object.get("t").and_then(Value::as_str)? {
        "res" => Some(HostFrame::Response {
            id: id?,
            head: parse_response_head(value)?,
            body: object.get("body")?.as_str()?.to_owned(),
        }),
        "req-error" => Some(HostFrame::RequestError {
            id: id?,
            message: object.get("message")?.as_str()?.to_owned(),
        }),
        "res-open" => Some(HostFrame::Open {
            id: id?,
            head: parse_response_head(value)?,
        }),
        "res-chunk" => Some(HostFrame::Chunk {
            id: id?,
            body: object.get("body")?.as_str()?.to_owned(),
        }),
        "res-end" => Some(HostFrame::End {
            id: id?,
            error: optional_string(object.get("error"))?,
        }),
        "ws-data" => Some(HostFrame::WsData {
            id: id?,
            data: object.get("data")?.as_str()?.to_owned(),
        }),
        "ws-close" => Some(HostFrame::WsClose {
            id: id?,
            reason: optional_string(object.get("reason"))?,
        }),
        _ => None,
    }
}

/// Decode one protocol-3 binary control message: kind byte, big-endian id
/// length, UTF-8 id, then the untouched WebSocket payload.
pub(crate) fn decode_binary_envelope(frame: &[u8]) -> Option<(String, Vec<u8>)> {
    if frame.len() < BINARY_FRAME_HEADER_BYTES || frame[0] != BINARY_WEBSOCKET_KIND {
        return None;
    }
    let id_length = (usize::from(frame[1]) << 8) | usize::from(frame[2]);
    if id_length == 0
        || id_length > BINARY_FRAME_MAX_CHANNEL_ID_BYTES
        || BINARY_FRAME_HEADER_BYTES + id_length > frame.len()
    {
        return None;
    }
    let id = std::str::from_utf8(
        &frame[BINARY_FRAME_HEADER_BYTES..BINARY_FRAME_HEADER_BYTES + id_length],
    )
    .ok()?
    .to_owned();
    let payload = frame[BINARY_FRAME_HEADER_BYTES + id_length..].to_vec();
    Some((id, payload))
}

pub(crate) fn encode_binary_envelope(id: &str, payload: &[u8]) -> Option<Vec<u8>> {
    let id_bytes = id.as_bytes();
    if id_bytes.is_empty() || id_bytes.len() > BINARY_FRAME_MAX_CHANNEL_ID_BYTES {
        return None;
    }
    let mut frame = Vec::with_capacity(BINARY_FRAME_HEADER_BYTES + id_bytes.len() + payload.len());
    frame.push(BINARY_WEBSOCKET_KIND);
    let length = u16::try_from(id_bytes.len()).ok()?;
    frame.extend_from_slice(&length.to_be_bytes());
    frame.extend_from_slice(id_bytes);
    frame.extend_from_slice(payload);
    Some(frame)
}

pub(crate) fn registered_frame(
    server_id: &str,
    public_url: &str,
    forward_origin: Option<(&str, &str)>,
) -> Value {
    let mut frame = json!({
        "t": "registered",
        "serverId": server_id,
        "publicUrl": public_url,
        // Additive v3 capability: res-open/res-chunk/res-end are accepted.
        "httpStreaming": true,
    });
    if let Some((base_url, owner_id)) = forward_origin {
        frame["forwardOrigin"] = json!({"baseUrl": base_url, "ownerId": owner_id});
    }
    frame
}

pub(crate) fn request_frame(
    id: &str,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    client_id: &str,
    body: &[u8],
    forward: Option<&ForwardContext>,
) -> Value {
    let mut object = Map::new();
    object.insert("t".to_owned(), json!("req"));
    object.insert("id".to_owned(), json!(id));
    object.insert("method".to_owned(), json!(method));
    object.insert("path".to_owned(), json!(path));
    object.insert("headers".to_owned(), json!(headers));
    object.insert("clientId".to_owned(), json!(client_id));
    if let Some(forward) = forward {
        object.insert("forward".to_owned(), forward_value(forward));
    }
    if !body.is_empty() {
        object.insert("body".to_owned(), json!(crate::base64::encode(body)));
    }
    Value::Object(object)
}

fn forward_value(forward: &ForwardContext) -> Value {
    json!({"forwardId": forward.forward_id, "origin": forward.origin})
}

pub(crate) fn ws_open_frame(
    id: &str,
    path: &str,
    client_id: &str,
    forward: Option<&ForwardContext>,
    cookie: Option<&str>,
) -> Value {
    let mut object = Map::new();
    object.insert("t".to_owned(), json!("ws-open"));
    object.insert("id".to_owned(), json!(id));
    object.insert("path".to_owned(), json!(path));
    object.insert("clientId".to_owned(), json!(client_id));
    if let Some(forward) = forward {
        object.insert("forward".to_owned(), forward_value(forward));
    }
    if let Some(cookie) = cookie {
        object.insert("cookie".to_owned(), json!(cookie));
    }
    Value::Object(object)
}

pub(crate) fn req_cancel_frame(id: &str) -> Value {
    json!({"t": "req-cancel", "id": id})
}

pub(crate) fn ws_close_frame(id: &str, reason: Option<&str>) -> Value {
    let mut object = Map::new();
    object.insert("t".to_owned(), json!("ws-close"));
    object.insert("id".to_owned(), json!(id));
    if let Some(reason) = reason {
        object.insert("reason".to_owned(), json!(reason));
    }
    Value::Object(object)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn response(status: i64) -> Value {
        json!({
            "t": "res",
            "id": "r1",
            "status": status,
            "headers": {"content-type": "text/plain"},
            "body": "aGk=",
        })
    }

    #[test]
    fn accepts_register_at_the_exact_protocol_version() {
        let value = json!({
            "t": "register",
            "protocolVersion": 3,
            "serverId": "srv",
            "secret": "top-secret",
        });
        let register = parse_register(&value).unwrap();
        assert_eq!(register.server_id, "srv");
        assert_eq!(register.secret, "top-secret");
        assert!(register.label.is_none());

        let mut mismatched = value.clone();
        mismatched["protocolVersion"] = json!(2);
        assert!(parse_register(&mismatched).is_none());
        let mut empty_secret = value;
        empty_secret["secret"] = json!("");
        assert!(parse_register(&empty_secret).is_none());
    }

    #[test]
    fn response_status_is_bounded() {
        assert!(matches!(
            parse_host_frame(&response(201)),
            Some(HostFrame::Response { head, .. }) if head.status == 201
        ));
        assert!(parse_host_frame(&response(99)).is_none());
        assert!(parse_host_frame(&response(600)).is_none());
        assert!(parse_host_frame(&response(-1)).is_none());
    }

    #[test]
    fn parses_streaming_and_channel_frames() {
        let open = json!({
            "t": "res-open", "id": "r1", "status": 200,
            "headers": {"x": "y"}, "setCookies": ["a=1", "b=2"],
        });
        assert!(matches!(
            parse_host_frame(&open),
            Some(HostFrame::Open { head, .. }) if head.set_cookies.len() == 2
        ));
        assert!(matches!(
            parse_host_frame(&json!({"t":"res-chunk","id":"r1","body":"aGk="})),
            Some(HostFrame::Chunk { .. })
        ));
        assert!(matches!(
            parse_host_frame(&json!({"t":"res-end","id":"r1"})),
            Some(HostFrame::End { error: None, .. })
        ));
        assert!(matches!(
            parse_host_frame(&json!({"t":"ws-close","id":"c1","reason":"payload too large"})),
            Some(HostFrame::WsClose { reason: Some(reason), .. }) if reason == RELAY_WS_PAYLOAD_TOO_LARGE_REASON
        ));
    }

    #[test]
    fn rejects_unknown_frames_and_bad_field_types() {
        assert!(parse_host_frame(&json!({"t": "unknown", "id": "x"})).is_none());
        assert!(parse_host_frame(&json!({"t": "ws-data", "id": "x", "data": 1})).is_none());
        assert!(
            parse_host_frame(&json!({"t": "res", "id": "x", "status": 200, "body": ""})).is_none()
        );
    }

    #[test]
    fn binary_envelope_round_trips_binary_payloads() {
        let payload = [0u8, 159, 146, 150, 255];
        let frame = encode_binary_envelope("channel-1", &payload).unwrap();
        let (id, decoded) = decode_binary_envelope(&frame).unwrap();
        assert_eq!(id, "channel-1");
        assert_eq!(decoded, payload);
    }

    #[test]
    fn binary_envelope_rejects_malformed_frames() {
        assert!(decode_binary_envelope(&[]).is_none());
        assert!(decode_binary_envelope(&[9, 0, 1, b'a']).is_none());
        assert!(decode_binary_envelope(&[1, 0, 0]).is_none());
        assert!(decode_binary_envelope(&[1, 0, 2, b'a']).is_none());
        assert!(decode_binary_envelope(&[1, 0, 1, 0xff]).is_none());
    }

    #[test]
    fn builds_frames_with_the_documented_fields() {
        let mut headers = HeaderMap::new();
        headers.insert("accept".to_owned(), "*/*".to_owned());
        let frame = request_frame(
            "id-1", "GET", "/api?x=1", &headers, "client-1", b"body", None,
        );
        assert_eq!(frame["t"], "req");
        assert_eq!(frame["id"], "id-1");
        assert_eq!(frame["clientId"], "client-1");
        assert_eq!(frame["body"], crate::base64::encode(b"body"));
        let empty = request_frame("id-2", "GET", "/", &headers, "client-1", b"", None);
        assert!(empty.get("body").is_none());
        let forward = ForwardContext {
            forward_id: "01234567-89ab-4cde-8f01-23456789abcd".to_owned(),
            origin: "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.test"
                .to_owned(),
        };
        let forwarded = request_frame(
            "id-3",
            "GET",
            "/api",
            &headers,
            "client-1",
            b"",
            Some(&forward),
        );
        assert_eq!(
            forwarded["forward"],
            json!({
                "forwardId": "01234567-89ab-4cde-8f01-23456789abcd",
                "origin": "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.test",
            })
        );
        assert_eq!(
            registered_frame("srv", "http://127.0.0.1:1/s/srv/", None),
            json!({
                "t": "registered",
                "serverId": "srv",
                "publicUrl": "http://127.0.0.1:1/s/srv/",
                "httpStreaming": true,
            })
        );
        assert_eq!(
            registered_frame(
                "srv",
                "http://127.0.0.1:1/s/srv/",
                Some(("https://apps.test", "0123456789abcdef01234567"))
            )["forwardOrigin"],
            json!({"baseUrl": "https://apps.test", "ownerId": "0123456789abcdef01234567"})
        );
        assert_eq!(
            ws_open_frame("c1", "/ws?ticket=1", "client", None, Some("a=1")),
            json!({"t":"ws-open","id":"c1","path":"/ws?ticket=1","clientId":"client","cookie":"a=1"})
        );
        assert_eq!(
            ws_open_frame("c2", "/ws", "client", Some(&forward), None)["forward"],
            json!({
                "forwardId": "01234567-89ab-4cde-8f01-23456789abcd",
                "origin": "https://f-0123456789abcdef01234567-0123456789ab4cde8f0123456789abcd.apps.test",
            })
        );
    }

    #[test]
    fn register_origin_secret_must_be_canonical() {
        let base = json!({
            "t": "register",
            "protocolVersion": 3,
            "serverId": "srv",
            "secret": "top-secret",
            "originSecret": "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
        });
        assert_eq!(
            parse_register(&base).unwrap().origin_secret.as_deref(),
            Some("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE")
        );
        let mut malformed = base;
        malformed["originSecret"] = json!("not-a-secret");
        assert!(parse_register(&malformed).is_none());
    }
}
