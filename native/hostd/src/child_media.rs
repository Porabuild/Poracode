//! Native, bounded verification of an environment child's one-byte media lease.
//!
//! The only destination is IPv4 loopback, and the request path is assembled
//! from a validated opaque media ticket. This client deliberately has no
//! proxy, redirect, cookie, or ambient-auth behavior.

use http_body_util::{BodyExt, Empty};
use hyper::{Request, body::Bytes, client::conn::http1, header, http::HeaderMap};
use hyper_util::rt::TokioIo;
use poracode_hostdb_writer::stdio::HostReply;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use uuid::{Uuid, Variant};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ACTIVE_REQUESTS: usize = 64;
const MAX_TICKET_BYTES: usize = 52;
const RUNTIME_THREAD_STACK_BYTES: usize = 512 * 1024;
const INVALID_MESSAGE: &str = "The child media preview is unavailable.";

static SHARED_RUNTIME: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();

fn shared_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    match SHARED_RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(4)
            .thread_name("hostd-child-media")
            .thread_stack_size(RUNTIME_THREAD_STACK_BYTES)
            .enable_all()
            .build()
            .map_err(|_| "unable to start child media request".to_owned())
    }) {
        Ok(runtime) => Ok(runtime),
        Err(err) => Err(err.clone()),
    }
}

#[derive(Default)]
pub struct ChildMedia {
    active: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadRequest {
    #[serde(rename = "requestId")]
    request_id: String,
    port: u16,
    ticket: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelRequest {
    #[serde(rename = "requestId")]
    request_id: String,
}

struct ActiveRequestGuard {
    active: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    request_id: String,
}

impl Drop for ActiveRequestGuard {
    fn drop(&mut self) {
        self.active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.request_id);
    }
}

struct ConnectionDriver(JoinHandle<()>);

impl Drop for ConnectionDriver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl ChildMedia {
    /// Dispatch the managed one-byte lease read and its matching cancellation.
    pub fn dispatch(&mut self, op: &str, params: &Value) -> Result<HostReply, String> {
        match op {
            "host.childMedia.read" => {
                let request: ReadRequest = serde_json::from_value(params.clone())
                    .map_err(|_| "invalid child media request")?;
                if !valid_request_id(&request.request_id)
                    || request.port == 0
                    || !valid_ticket(&request.ticket)
                {
                    return Err("invalid child media request".into());
                }
                let (cancel, cancelled) = watch::channel(false);
                {
                    let mut active = self
                        .active
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    if active.contains_key(&request.request_id) {
                        return Err("duplicate child media request id".into());
                    }
                    if active.len() >= MAX_ACTIVE_REQUESTS {
                        return Err("too many active child media requests".into());
                    }
                    active.insert(request.request_id.clone(), cancel);
                }
                let guard = ActiveRequestGuard {
                    active: Arc::clone(&self.active),
                    request_id: request.request_id.clone(),
                };
                Ok(HostReply::Read(Box::new(move || {
                    let _guard = guard;
                    let runtime = shared_runtime()?;
                    let result =
                        runtime.block_on(read_lease(request.port, &request.ticket, cancelled));
                    Ok(result.unwrap_or_else(|_| invalid_result()))
                })))
            }
            "host.childMedia.cancel" => {
                let request: CancelRequest = serde_json::from_value(params.clone())
                    .map_err(|_| "invalid child media cancellation")?;
                if !valid_request_id(&request.request_id) {
                    return Err("invalid child media cancellation".into());
                }
                let active = self
                    .active
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                let cancelled = active
                    .get(&request.request_id)
                    .is_some_and(|sender| sender.send(true).is_ok());
                Ok(HostReply::Ready(json!({"cancelled": cancelled})))
            }
            _ => Err("unknown child media operation".into()),
        }
    }
}

impl Drop for ChildMedia {
    fn drop(&mut self) {
        let active = self
            .active
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for sender in active.values() {
            let _ = sender.send(true);
        }
    }
}

fn valid_request_id(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|uuid| {
        uuid.to_string().eq_ignore_ascii_case(value)
            && uuid.get_variant() == Variant::RFC4122
            && uuid.get_version_num() == 4
    })
}

fn valid_ticket(value: &str) -> bool {
    value.len() == MAX_TICKET_BYTES
        && value.starts_with("pc_media_")
        && value[9..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn invalid_result() -> Value {
    json!({
        "ok": false,
        "status": 401,
        "code": "invalid_media_ticket",
        "message": INVALID_MESSAGE,
    })
}

async fn read_lease(
    port: u16,
    ticket: &str,
    mut cancelled: watch::Receiver<bool>,
) -> Result<Value, ()> {
    tokio::select! {
        biased;
        _ = cancellation_requested(&mut cancelled) => Err(()),
        result = timeout(REQUEST_TIMEOUT, perform_read(port, ticket)) => {
            match result {
                Ok(result) => result,
                Err(_) => Err(()),
            }
        }
    }
}

async fn cancellation_requested(cancelled: &mut watch::Receiver<bool>) {
    loop {
        if *cancelled.borrow() {
            return;
        }
        if cancelled.changed().await.is_err() {
            return;
        }
    }
}

async fn perform_read(port: u16, ticket: &str) -> Result<Value, ()> {
    let address = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    let stream = TcpStream::connect(address).await.map_err(|_| ())?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| ())?;
    let _driver = ConnectionDriver(tokio::spawn(async move {
        let _ = connection.await;
    }));

    let target = format!("/api/files/media?ticket={ticket}");
    let request = Request::builder()
        .method("GET")
        .uri(target)
        .header(header::HOST, format!("127.0.0.1:{port}"))
        .header(header::RANGE, "bytes=0-0")
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::CONNECTION, "close")
        .body(Empty::<Bytes>::new())
        .map_err(|_| ())?;
    let response = sender.send_request(request).await.map_err(|_| ())?;
    let status = response.status().as_u16();
    let headers = response.headers().clone();

    // Match the old Node client: reject status/lease failures before reading
    // the body, and accept only one byte or the empty-file 416 form.
    let (empty, expiry, attachment) = validate_head(status, &headers)?;

    let expected_bytes = if empty { 0 } else { 1 };
    let mut bytes = 0_usize;
    let mut body = response.into_body();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| ())?;
        if let Ok(data) = frame.into_data() {
            bytes = bytes.checked_add(data.len()).ok_or(())?;
            if bytes > expected_bytes {
                return Err(());
            }
        }
    }
    if bytes != expected_bytes {
        return Err(());
    }
    Ok(json!({
        "ok": true,
        "expiresAtMs": expiry,
        "attachment": attachment,
    }))
}

fn validate_head(status: u16, headers: &HeaderMap) -> Result<(bool, i64, bool), ()> {
    let range = match headers.contains_key(header::CONTENT_RANGE) {
        true => Some(single_header(headers, header::CONTENT_RANGE.as_str()).ok_or(())?),
        false => None,
    };
    let empty = match (status, range) {
        (416, Some("bytes */0")) => true,
        (206, Some(value)) if value.starts_with("bytes */") => return Err(()),
        (206, _) => false,
        _ => return Err(()),
    };
    let expiry = single_header(headers, "x-poracode-media-expires-at")
        .and_then(parse_iso8601_ms)
        .ok_or(())?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ())?
        .as_millis();
    if u128::try_from(expiry).map_err(|_| ())? <= now {
        return Err(());
    }
    let attachment = if headers.contains_key(header::CONTENT_DISPOSITION) {
        is_attachment(single_header(headers, header::CONTENT_DISPOSITION.as_str()).ok_or(())?)
    } else {
        false
    };
    Ok((empty, expiry, attachment))
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn is_attachment(value: &str) -> bool {
    value
        .split(';')
        .next()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("attachment"))
}

pub(crate) fn parse_iso8601_ms(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() != 24
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
        || bytes[23] != b'Z'
    {
        return None;
    }
    let year = i64::from(digits(bytes, 0, 4)?);
    let month = i64::from(digits(bytes, 5, 2)?);
    let day = i64::from(digits(bytes, 8, 2)?);
    let hour = i64::from(digits(bytes, 11, 2)?);
    let minute = i64::from(digits(bytes, 14, 2)?);
    let second = i64::from(digits(bytes, 17, 2)?);
    let millis = i64::from(digits(bytes, 20, 3)?);
    if !(1970..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let month_days = [
        31_i64,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if day < 1 || day > month_days[(month - 1) as usize] {
        return None;
    }
    let adjusted_year = year - if month <= 2 { 1 } else { 0 };
    let era = adjusted_year / 400;
    let year_of_era = adjusted_year - era * 400;
    let adjusted_month = month + if month > 2 { -3 } else { 9 };
    let day_of_year = (153 * adjusted_month + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days_since_epoch = era * 146_097 + day_of_era - 719_468;
    Some((((days_since_epoch * 24 + hour) * 60 + minute) * 60 + second) * 1_000 + millis)
}

fn digits(bytes: &[u8], start: usize, length: usize) -> Option<u32> {
    let mut value = 0_u32;
    for byte in bytes.get(start..start + length)? {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + u32::from(*byte - b'0');
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_and_request_id_validation_are_exact() {
        assert!(valid_ticket(&format!("pc_media_{}", "a".repeat(43))));
        assert!(!valid_ticket(&format!("pc_media_{}?x=1", "a".repeat(43))));
        assert!(!valid_ticket("pc_media_short"));
        assert!(valid_request_id("4e1ea83a-8f4e-4ba3-9e5d-249057e841f1"));
        assert!(!valid_request_id("not-a-request-id"));
    }

    #[test]
    fn expiry_parser_accepts_only_canonical_utc_and_valid_calendar_dates() {
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(
            parse_iso8601_ms("2000-02-29T12:34:56.789Z"),
            Some(951_827_696_789)
        );
        assert_eq!(parse_iso8601_ms("1900-02-29T00:00:00.000Z"), None);
        assert_eq!(parse_iso8601_ms("2026-13-01T00:00:00.000Z"), None);
        assert_eq!(parse_iso8601_ms("2026-12-01T00:00:00Z"), None);
    }

    #[test]
    fn attachment_disposition_matches_the_existing_prefix_rule() {
        assert!(is_attachment("attachment"));
        assert!(is_attachment("Attachment; filename=clip.mp4"));
        assert!(!is_attachment("attachmentx"));
        assert!(!is_attachment("inline; filename=clip.mp4"));
    }

    #[test]
    fn response_head_accepts_only_live_partial_and_empty_file_shapes() {
        let mut partial = HeaderMap::new();
        partial.insert(
            "x-poracode-media-expires-at",
            hyper::header::HeaderValue::from_static("2099-01-01T00:00:00.000Z"),
        );
        partial.insert(
            header::CONTENT_DISPOSITION,
            hyper::header::HeaderValue::from_static("attachment; filename=clip.mp4"),
        );
        assert_eq!(
            validate_head(206, &partial),
            Ok((false, 4_070_908_800_000, true))
        );
        assert!(validate_head(302, &partial).is_err());
        assert!(validate_head(416, &partial).is_err());

        let mut empty = HeaderMap::new();
        empty.insert(
            "x-poracode-media-expires-at",
            hyper::header::HeaderValue::from_static("2099-01-01T00:00:00.000Z"),
        );
        empty.insert(
            header::CONTENT_RANGE,
            hyper::header::HeaderValue::from_static("bytes */0"),
        );
        assert_eq!(
            validate_head(416, &empty),
            Ok((true, 4_070_908_800_000, false))
        );
        assert!(validate_head(206, &empty).is_err());

        empty.insert(
            "x-poracode-media-expires-at",
            hyper::header::HeaderValue::from_static("2000-01-01T00:00:00.000Z"),
        );
        assert!(validate_head(416, &empty).is_err());
    }

    #[test]
    fn unknown_cancellation_is_harmless_and_read_shape_is_strict() {
        let mut media = ChildMedia::default();
        assert!(
            media
                .dispatch(
                    "host.childMedia.cancel",
                    &json!({"requestId":"4e1ea83a-8f4e-4ba3-9e5d-249057e841f1"})
                )
                .is_ok()
        );
        assert!(media
            .dispatch(
                "host.childMedia.read",
                &json!({"requestId":"4e1ea83a-8f4e-4ba3-9e5d-249057e841f1","port":0,"ticket":"bad","url":"http://example"})
            )
            .is_err());
    }

    #[test]
    fn shared_runtime_reuses_single_instance_and_executes_async_work() {
        let first = shared_runtime();
        assert!(first.is_ok());
        let second = shared_runtime();
        assert!(second.is_ok());
        if let (Ok(first), Ok(second)) = (first, second) {
            assert!(std::ptr::eq(first, second));
            let spawned = first.block_on(async { tokio::spawn(async { 42_u32 }).await });
            assert!(matches!(spawned, Ok(42)));
        }

        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0));
        assert!(listener.is_ok());
        if let Ok(listener) = listener {
            let addr = listener.local_addr();
            assert!(addr.is_ok());
            if let Ok(addr) = addr {
                drop(listener);

                let mut media = ChildMedia::default();
                let ticket = format!("pc_media_{}", "a".repeat(43));
                for request_id in [
                    "4e1ea83a-8f4e-4ba3-9e5d-249057e841f1",
                    "5f2fb94b-9a5f-4cb4-af6e-35a168f95202",
                ] {
                    let reply = media.dispatch(
                        "host.childMedia.read",
                        &json!({
                            "requestId": request_id,
                            "port": addr.port(),
                            "ticket": ticket,
                        }),
                    );
                    assert!(matches!(reply, Ok(HostReply::Read(_))));
                    if let Ok(HostReply::Read(work)) = reply {
                        let outcome = work();
                        assert!(matches!(outcome, Ok(ref val) if val["ok"] == json!(false)));
                    }
                }
            }
        }
    }
}
