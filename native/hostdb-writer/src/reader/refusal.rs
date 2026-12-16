use super::CatalogCaps;
use serde_json::{Value, json};
pub(super) fn exact_refusal(
    resource: &str,
    id: Option<&str>,
    body: &str,
    caps: &CatalogCaps,
) -> Value {
    let (wire, decode) = super::catalog_measure(body);
    if let Some(id) = id {
        too_large(resource, id, caps, (wire, decode), None)
    } else {
        let kind = if matches!(resource, "thread" | "project") {
            "catalog"
        } else {
            "history"
        };
        let message = format!(
            "The {kind} response envelope cannot fit the negotiated caps (wire {wire}/{}, decode {decode}/{}).",
            caps.max_wire, caps.max_decode
        );
        json!({"$poracodeReadFailure":{"kind":"http","code":"read_response_too_large","message":message,"status":503}})
    }
}

pub(super) fn too_large(
    resource: &str,
    id: &str,
    caps: &CatalogCaps,
    sizes: (i64, i64),
    lower: Option<(i64, i64)>,
) -> Value {
    let mut read_item = json!({"resource":resource,"id":id,"wireBytes":sizes.0,"decodeBytes":sizes.1,
        "maxBytes":caps.max_wire,"maxDecodeBytes":caps.max_decode,
        "measurement":"serialized-exact","wireBytesMeaning":"utf8-serialized","decodeBytesMeaning":"utf16-code-units-x2"});
    if let Some((wire, decode)) = lower {
        read_item["measurement"] = json!("serialized-upper-bound");
        read_item["lowerBoundWireBytes"] = json!(wire);
        read_item["lowerBoundDecodeBytes"] = json!(decode);
    }
    let (kind, message) = if matches!(resource, "thread" | "project") {
        (
            "catalog-too-large",
            "The item exceeds the host byte budget for a single catalog page; it is refused explicitly rather than truncated or dropped.",
        )
    } else {
        (
            "history-too-large",
            "The history item exceeds the host byte budget for a single page; it is refused explicitly rather than truncated or dropped.",
        )
    };
    json!({"$poracodeReadFailure":{"kind":kind,"body":{
        "error":{"code":"read_item_too_large","message":message},
        "readItem":read_item
    }}})
}

pub(super) fn legacy(resource: &str, reservation: i64) -> Value {
    let max = super::LEGACY_READ_RESERVATION_MAX_BYTES;
    let label = if resource == "catalog" {
        "catalog"
    } else {
        "thread history"
    };
    let message = format!(
        "This {label} needs more storage than the {max}-byte legacy read reservation; use a bounded reads=bounded-v1 request or export instead."
    );
    json!({"$poracodeReadFailure":{"kind":"legacy-too-large","body":{
        "error":{"code":"legacy_read_too_large","message":message},
        "legacyRead":{"resource":resource,"charge":"stored-bytes","reservationBytes":reservation,"maxBytes":max,
            "meaning":"conservative-stored-byte-reservation-not-serialized-size"}
    }}})
}
