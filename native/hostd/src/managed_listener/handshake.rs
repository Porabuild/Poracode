//! RFC 6455 HTTP/1.1 WebSocket handshake validation and response headers.

use base64::Engine as _;
use hyper::header::{
    CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY,
    SEC_WEBSOCKET_PROTOCOL, SEC_WEBSOCKET_VERSION, UPGRADE,
};
use hyper::{HeaderMap, Method, header::HeaderValue};

use crate::ws::compute_accept;

const WEBSOCKET_KEY_BYTES: usize = 16;

/// Validate a WebSocket upgrade and construct its `101` response headers.
///
/// Returns whether permessage-deflate was negotiated. Compression is only
/// selected when the offer is compatible with a 15-bit window; both takeover
/// directions are disabled to keep per-connection memory bounded.
pub(super) fn accept(method: &Method, headers: &HeaderMap) -> Option<(HeaderMap, bool)> {
    if method != Method::GET
        || !has_token(headers.get_all(UPGRADE).iter(), "websocket")
        || !headers.get_all(CONNECTION).iter().any(|value| {
            value
                .to_str()
                .is_ok_and(|value| has_comma_token(value, "upgrade"))
        })
        || single_header(headers, SEC_WEBSOCKET_VERSION)? != "13"
    {
        return None;
    }

    let key = single_header(headers, SEC_WEBSOCKET_KEY)?;
    let decoded = base64::engine::general_purpose::STANDARD.decode(key).ok()?;
    if decoded.len() != WEBSOCKET_KEY_BYTES {
        return None;
    }

    let mut response = HeaderMap::new();
    response.insert(UPGRADE, HeaderValue::from_static("websocket"));
    response.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
    response.insert(
        SEC_WEBSOCKET_ACCEPT,
        HeaderValue::from_str(&compute_accept(key)).ok()?,
    );

    if let Some(protocol) = select_protocol(headers)? {
        response.insert(
            SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_str(protocol).ok()?,
        );
    }

    let deflate = negotiate_deflate(headers)?;
    if let Some(extension) = deflate.as_ref() {
        response.insert(
            SEC_WEBSOCKET_EXTENSIONS,
            HeaderValue::from_str(extension).ok()?,
        );
    }
    Some((response, deflate.is_some()))
}

fn single_header(headers: &HeaderMap, name: hyper::header::HeaderName) -> Option<&str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    Some(value.trim())
}

fn has_token<'a>(mut values: impl Iterator<Item = &'a HeaderValue>, expected: &str) -> bool {
    values.any(|value| {
        value
            .to_str()
            .is_ok_and(|value| has_comma_token(value, expected))
    })
}

fn has_comma_token(value: &str, expected: &str) -> bool {
    value
        .split(',')
        .any(|token| token.trim().eq_ignore_ascii_case(expected))
}

fn select_protocol(headers: &HeaderMap) -> Option<Option<&str>> {
    let mut selected = None;
    let mut seen = std::collections::HashSet::new();
    for value in headers.get_all(SEC_WEBSOCKET_PROTOCOL).iter() {
        for protocol in value.to_str().ok()?.split(',').map(str::trim) {
            if !is_token(protocol) || !seen.insert(protocol) {
                return None;
            }
            if selected.is_none() {
                selected = Some(protocol);
            }
        }
    }
    Some(selected)
}

fn is_token(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

fn negotiate_deflate(headers: &HeaderMap) -> Option<Option<String>> {
    for value in headers.get_all(SEC_WEBSOCKET_EXTENSIONS).iter() {
        for offer in value.to_str().ok()?.split(',').map(str::trim) {
            let mut parts = offer.split(';').map(str::trim);
            if !parts.next()?.eq_ignore_ascii_case("permessage-deflate") {
                continue;
            }
            let mut server_bits = false;
            let mut client_bits = false;
            let mut supported = true;
            for parameter in parts {
                let (name, value) = parameter
                    .split_once('=')
                    .map_or((parameter, None), |(name, value)| {
                        (name.trim(), Some(value.trim()))
                    });
                match name.to_ascii_lowercase().as_str() {
                    "server_no_context_takeover" | "client_no_context_takeover"
                        if value.is_none() => {}
                    "server_max_window_bits" => {
                        if parse_window_bits(value?)? < 15 {
                            supported = false;
                        }
                        server_bits = true;
                    }
                    "client_max_window_bits" => {
                        if value.is_some_and(|value| {
                            parse_window_bits(value).is_none_or(|bits| bits < 15)
                        }) {
                            supported = false;
                        }
                        client_bits = true;
                    }
                    _ => supported = false,
                }
            }
            if !supported {
                continue;
            }
            let mut response = String::from(
                "permessage-deflate; server_no_context_takeover; client_no_context_takeover",
            );
            if server_bits {
                response.push_str("; server_max_window_bits=15");
            }
            if client_bits {
                response.push_str("; client_max_window_bits=15");
            }
            return Some(Some(response));
        }
    }
    Some(None)
}

fn parse_window_bits(value: &str) -> Option<u8> {
    let bits = value.parse::<u8>().ok()?;
    (8..=15).contains(&bits).then_some(bits)
}

#[cfg(test)]
mod tests {
    use hyper::header::{
        CONNECTION, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_PROTOCOL,
        SEC_WEBSOCKET_VERSION, UPGRADE,
    };
    use hyper::{HeaderMap, Method, header::HeaderValue};

    use super::accept;

    fn request_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
        headers.insert(CONNECTION, HeaderValue::from_static("keep-alive, Upgrade"));
        headers.insert(
            SEC_WEBSOCKET_KEY,
            HeaderValue::from_static("dGhlIHNhbXBsZSBub25jZQ=="),
        );
        headers.insert(SEC_WEBSOCKET_VERSION, HeaderValue::from_static("13"));
        headers
    }

    #[test]
    fn accepts_valid_upgrade_and_computes_rfc_accept_value() {
        let (response, deflate) = accept(&Method::GET, &request_headers()).unwrap_or_default();
        assert!(!deflate);
        assert_eq!(
            response["sec-websocket-accept"],
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert_eq!(response["upgrade"], "websocket");
        assert_eq!(response["connection"], "Upgrade");
    }

    #[test]
    fn rejects_invalid_method_upgrade_version_and_key() {
        let headers = request_headers();
        assert!(accept(&Method::POST, &headers).is_none());

        let mut headers = request_headers();
        headers.insert(UPGRADE, HeaderValue::from_static("h2c"));
        assert!(accept(&Method::GET, &headers).is_none());

        let mut headers = request_headers();
        headers.insert(SEC_WEBSOCKET_VERSION, HeaderValue::from_static("12"));
        assert!(accept(&Method::GET, &headers).is_none());

        let mut headers = request_headers();
        headers.insert(SEC_WEBSOCKET_KEY, HeaderValue::from_static("not-base64"));
        assert!(accept(&Method::GET, &headers).is_none());
    }

    #[test]
    fn selects_first_offered_protocol() {
        let mut headers = request_headers();
        headers.insert(
            SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("poracode.v2, poracode.v1"),
        );
        let (response, _) = accept(&Method::GET, &headers).unwrap_or_default();
        assert_eq!(response["sec-websocket-protocol"], "poracode.v2");
    }

    #[test]
    fn negotiates_deflate_with_disabled_context_takeover_and_15_bit_windows() {
        let mut headers = request_headers();
        headers.insert(
            SEC_WEBSOCKET_EXTENSIONS,
            HeaderValue::from_static(
                "permessage-deflate; server_max_window_bits=15; client_max_window_bits",
            ),
        );
        let (response, deflate) = accept(&Method::GET, &headers).unwrap_or_default();
        assert!(deflate);
        assert_eq!(
            response["sec-websocket-extensions"],
            "permessage-deflate; server_no_context_takeover; client_no_context_takeover; server_max_window_bits=15; client_max_window_bits=15"
        );
    }

    #[test]
    fn declines_deflate_when_offer_requires_a_smaller_window() {
        let mut headers = request_headers();
        headers.insert(
            SEC_WEBSOCKET_EXTENSIONS,
            HeaderValue::from_static("permessage-deflate; client_max_window_bits=12"),
        );
        let (response, deflate) = accept(&Method::GET, &headers).unwrap_or_default();
        assert!(!deflate);
        assert!(!response.contains_key("sec-websocket-extensions"));
    }
}
