//! Grok quota through the grok.com browser session: a gRPC-web call whose
//! protobuf answer has no published schema, so only the stable-looking numbers
//! are read.

use std::sync::LazyLock;

use base64::Engine as _;
use base64::engine::DecodePaddingMode;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use regex::Regex;

use super::{HttpReply, http_request};

pub(super) const ENDPOINT: &str =
    "https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig";
/// The empty request frame as `grpc-web-text`; the edge refuses the binary form.
const EMPTY_FRAME: &str = "AAAAAAA=";

pub(super) struct Quota {
    pub(super) used_percent: f64,
    pub(super) resets_at: Option<u64>,
    pub(super) period_start: Option<u64>,
}

pub(super) enum Failure {
    SignedOut,
    /// A transient or unreadable answer; the session may still be good.
    Unavailable(String),
}

pub(super) fn fetch(
    http: &ureq::Agent,
    endpoint: &str,
    cookie: &str,
    now_ms: u64,
) -> Result<Quota, Failure> {
    let headers = [
        ("Cookie", cookie),
        ("Origin", "https://grok.com"),
        ("Referer", "https://grok.com/?_s=usage"),
        ("Accept", "*/*"),
        ("Content-Type", "application/grpc-web-text"),
        ("x-grpc-web", "1"),
        ("x-user-agent", "connect-es/2.1.1"),
        ("User-Agent", "Poracode"),
    ];
    let reply = http_request(http, "POST", endpoint, &headers, Some(EMPTY_FRAME))
        .map_err(|_| Failure::Unavailable("network error".to_owned()))?;
    match reply.status {
        401 | 403 => Err(Failure::SignedOut),
        200..=299 => read(&reply, now_ms),
        status => Err(Failure::Unavailable(format!("HTTP {status}"))),
    }
}

fn read(reply: &HttpReply, now_ms: u64) -> Result<Quota, Failure> {
    let header = |name: &str| reply.headers.get(name).map(String::as_str);
    if let Some(failure) = status_failure(header("grpc-status"), header("grpc-message")) {
        return Err(failure);
    }
    let decoded = decode_text(&reply.body);
    let mut candidates = [Some(reply.bytes.as_slice()), decoded.as_deref()];
    if header("content-type").is_some_and(|kind| kind.contains("grpc-web-text")) {
        candidates.reverse();
    }
    let mut trailer = None;
    for bytes in candidates.into_iter().flatten() {
        let mut fields = Fields::default();
        let mut framed = false;
        for (flags, payload) in frames(bytes) {
            if flags & 0x80 == 0 {
                framed = true;
                scan(payload, 0, &mut Vec::new(), &mut fields);
            } else {
                trailer = trailer.or_else(|| trailer_failure(payload));
            }
        }
        if framed && let Some(quota) = quota(&fields, now_ms) {
            return Ok(quota);
        }
    }
    Err(trailer.unwrap_or_else(|| {
        Failure::Unavailable(format!("unreadable response ({} bytes)", reply.bytes.len()))
    }))
}

fn status_failure(status: Option<&str>, message: Option<&str>) -> Option<Failure> {
    let status: u32 = status?.trim().parse().ok()?;
    match status {
        0 => None,
        16 => Some(Failure::SignedOut),
        _ => {
            let message: String = message.unwrap_or_default().chars().take(120).collect();
            Some(Failure::Unavailable(format!("grpc {status} {message}")))
        }
    }
}

fn trailer_failure(payload: &[u8]) -> Option<Failure> {
    let text = String::from_utf8_lossy(payload);
    let field = |name: &str| {
        text.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
        })
    };
    status_failure(field("grpc-status"), field("grpc-message"))
}

/// Proxies encode the stream whole or frame by frame, which leaves padding in
/// the middle, so each padded segment decodes on its own.
fn decode_text(body: &str) -> Option<Vec<u8>> {
    static SEGMENT: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new("[A-Za-z0-9+/]+={0,2}").ok());
    let text: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    if !text
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return None;
    }
    let lenient = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let mut bytes = Vec::new();
    for segment in SEGMENT.as_ref()?.find_iter(&text) {
        bytes.extend(lenient.decode(segment.as_str()).ok()?);
    }
    (bytes.len() >= 5).then_some(bytes)
}

/// The flags and payload of each five-byte-prefixed frame.
fn frames(mut bytes: &[u8]) -> impl Iterator<Item = (u8, &[u8])> {
    std::iter::from_fn(move || {
        let (&flags, rest) = bytes.split_first()?;
        let (length, rest) = rest.split_first_chunk::<4>()?;
        let (payload, rest) = rest.split_at_checked(u32::from_be_bytes(*length) as usize)?;
        bytes = rest;
        Some((flags, payload))
    })
}

#[derive(Default)]
struct Fields {
    /// Floats and doubles with their field path, in document order.
    floats: Vec<(Vec<u64>, f64)>,
    varints: Vec<(Vec<u64>, u64)>,
}

fn varint(bytes: &[u8], index: &mut usize) -> Option<u64> {
    let mut value = 0_u64;
    for shift in (0..64).step_by(7) {
        let byte = *bytes.get(*index)?;
        *index += 1;
        value |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

fn scan(bytes: &[u8], depth: u8, path: &mut Vec<u64>, fields: &mut Fields) {
    let mut index = 0;
    while index < bytes.len() {
        let start = index;
        let Some(key) = varint(bytes, &mut index).filter(|key| *key != 0) else {
            index = start + 1;
            continue;
        };
        path.push(key >> 3);
        match key & 0x07 {
            0 => match varint(bytes, &mut index) {
                Some(value) => fields.varints.push((path.clone(), value)),
                None => index = start + 1,
            },
            1 => match bytes[index..].first_chunk::<8>() {
                Some(raw) => {
                    fields.floats.push((path.clone(), f64::from_le_bytes(*raw)));
                    index += 8;
                }
                None => index = bytes.len(),
            },
            2 => {
                let nested = varint(bytes, &mut index)
                    .and_then(|length| usize::try_from(length).ok())
                    .and_then(|length| bytes[index..].get(..length));
                match nested {
                    Some(nested) => {
                        if depth < 4 {
                            scan(nested, depth + 1, path, fields);
                        }
                        index += nested.len();
                    }
                    None => index = start + 1,
                }
            }
            5 => match bytes[index..].first_chunk::<4>() {
                Some(raw) => {
                    let value = f64::from(f32::from_le_bytes(*raw));
                    fields.floats.push((path.clone(), value));
                    index += 4;
                }
                None => index = bytes.len(),
            },
            _ => index = start + 1,
        }
        path.pop();
    }
}

fn quota(fields: &Fields, now_ms: u64) -> Option<Quota> {
    let percent = fields
        .floats
        .iter()
        .filter(|(path, value)| path.last() == Some(&1) && (0.0..=100.0).contains(value))
        // The shallowest wins, then the first.
        .min_by_key(|(path, _)| path.len())
        .map(|(_, value)| *value);
    let now = now_ms / 1000;
    let stamps = || {
        fields
            .varints
            .iter()
            .filter(|(_, value)| (1_700_000_000..=2_100_000_000).contains(value))
    };
    let future = || stamps().filter(|(_, value)| *value > now);
    let resets_at = future()
        .filter(|(path, _)| path[..] == [1, 5, 1])
        .map(|(_, value)| *value)
        .min()
        .or_else(|| future().map(|(_, value)| *value).min());
    let period_start = stamps()
        .filter(|(path, value)| *value <= now && path[..] == [1, 4, 1])
        .map(|(_, value)| *value)
        .max();
    // proto3 omits zeroes: a fresh period reports no percentage at all.
    let unused = fields.floats.is_empty() && (resets_at.is_some() || period_start.is_some());
    Some(Quota {
        used_percent: percent.or_else(|| unused.then_some(0.0))?,
        resets_at: resets_at.map(|secs| secs * 1000),
        period_start: period_start.map(|secs| secs * 1000),
    })
}
