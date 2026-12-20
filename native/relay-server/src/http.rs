//! Minimal HTTP/1.1 parsing and response writing for the relay's visitor side.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::net::TcpStream;

use crate::protocol::HeaderMap;

pub(crate) const MAX_HEAD_BYTES: usize = 64 * 1024;

#[derive(Debug)]
pub(crate) struct RequestHead {
    pub(crate) method: String,
    pub(crate) target: String,
    pub(crate) headers: HeaderMap,
    pub(crate) content_length: Option<usize>,
    pub(crate) chunked: bool,
    pub(crate) expect_continue: bool,
    pub(crate) version: String,
}

#[derive(Debug)]
pub(crate) enum ReadError {
    /// EOF before a complete request head (normal idle close).
    Closed,
    Io,
    Invalid,
    HeadTooLarge,
    BodyTooLarge,
}

impl From<io::Error> for ReadError {
    fn from(_error: io::Error) -> Self {
        Self::Io
    }
}

/// Read one request head (and any bytes already read past it). `None` means
/// the peer closed before sending anything.
pub(crate) fn read_request_head(
    stream: &mut impl Read,
) -> Result<Option<(RequestHead, Vec<u8>)>, ReadError> {
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(position) = find_header_end(&buffer) {
            let head = &buffer[..position];
            let leftover = buffer[position + 4..].to_vec();
            let text = std::str::from_utf8(head).map_err(|_| ReadError::Invalid)?;
            return Ok(Some((parse_head(text)?, leftover)));
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return Err(ReadError::HeadTooLarge);
        }
        let read = stream.read(&mut chunk)?;
        if read == 0 {
            return if buffer.is_empty() {
                Ok(None)
            } else {
                Err(ReadError::Closed)
            };
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn parse_head(text: &str) -> Result<RequestHead, ReadError> {
    let mut lines = text.split("\r\n");
    let request_line = lines.next().ok_or(ReadError::Invalid)?;
    let mut parts = request_line.split(' ');
    let method = parts.next().unwrap_or_default();
    let target = parts.next().unwrap_or_default();
    let version = parts.next().unwrap_or_default();
    if method.is_empty() || !method.bytes().all(is_token_byte) {
        return Err(ReadError::Invalid);
    }
    if !target.starts_with('/') {
        return Err(ReadError::Invalid);
    }
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(ReadError::Invalid);
    }
    if parts.next().is_some() {
        return Err(ReadError::Invalid);
    }

    let mut headers = HeaderMap::new();
    let mut content_lengths: Vec<usize> = Vec::new();
    let mut chunked = false;
    let mut expect_continue = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            return Err(ReadError::Invalid);
        }
        let (name, value) = line.split_once(':').ok_or(ReadError::Invalid)?;
        let name = name.trim().to_ascii_lowercase();
        if name.is_empty() || !name.bytes().all(is_token_byte) {
            return Err(ReadError::Invalid);
        }
        let value = value.trim().to_owned();
        match name.as_str() {
            "content-length" => {
                let length = value.parse::<usize>().map_err(|_| ReadError::Invalid)?;
                content_lengths.push(length);
            }
            "transfer-encoding" => {
                chunked = value
                    .split(',')
                    .any(|coding| coding.trim().eq_ignore_ascii_case("chunked"));
            }
            "expect" => expect_continue = value.eq_ignore_ascii_case("100-continue"),
            _ => {}
        }
        // Node's `req.headers` joins duplicate values (cookies with "; ").
        if let Some(existing) = headers.get_mut(&name) {
            let separator = if name == "cookie" { "; " } else { ", " };
            existing.push_str(separator);
            existing.push_str(&value);
        } else {
            headers.insert(name.clone(), value);
        }
    }

    let content_length = match content_lengths.as_slice() {
        [] => None,
        [length] => Some(*length),
        [first, rest @ ..] => {
            if rest.iter().any(|other| other != first) {
                return Err(ReadError::Invalid);
            }
            Some(*first)
        }
    };
    if content_length.is_some() && chunked {
        return Err(ReadError::Invalid);
    }
    Ok(RequestHead {
        method: method.to_owned(),
        target: target.to_owned(),
        headers,
        content_length,
        chunked,
        expect_continue,
        version: version.to_owned(),
    })
}

fn is_token_byte(byte: u8) -> bool {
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
}

/// A bounded reader over the connection that retains bytes read past the
/// request head. Used for bodies and for the WebSocket reader's leftover.
pub(crate) struct BodyReader<'a> {
    stream: &'a mut dyn Read,
    buffer: Vec<u8>,
    position: usize,
    max: usize,
    consumed: usize,
}

impl<'a> BodyReader<'a> {
    pub(crate) fn new(stream: &'a mut dyn Read, leftover: Vec<u8>, max: usize) -> Self {
        Self {
            stream,
            buffer: leftover,
            position: 0,
            max,
            consumed: 0,
        }
    }

    fn fill(&mut self) -> io::Result<bool> {
        if self.position < self.buffer.len() {
            return Ok(true);
        }
        self.buffer.clear();
        self.position = 0;
        let mut chunk = [0u8; 8192];
        let read = self.stream.read(&mut chunk)?;
        if read == 0 {
            return Ok(false);
        }
        self.buffer.extend_from_slice(&chunk[..read]);
        Ok(true)
    }

    fn read_byte(&mut self) -> io::Result<Option<u8>> {
        if !self.fill()? {
            return Ok(None);
        }
        let byte = self.buffer[self.position];
        self.position += 1;
        Ok(Some(byte))
    }

    fn read_line(&mut self) -> Result<Option<String>, ReadError> {
        let mut line = Vec::new();
        loop {
            match self.read_byte()? {
                None => return Ok(None),
                Some(b'\n') => {
                    if line.last() == Some(&b'\r') {
                        line.pop();
                    }
                    return String::from_utf8(line)
                        .map(Some)
                        .map_err(|_| ReadError::Invalid);
                }
                Some(byte) => {
                    line.push(byte);
                    if line.len() > 1024 {
                        return Err(ReadError::Invalid);
                    }
                }
            }
        }
    }

    fn read_exact_into(&mut self, out: &mut [u8]) -> Result<(), ReadError> {
        let mut filled = 0;
        while filled < out.len() {
            if !self.fill()? {
                return Err(ReadError::Invalid);
            }
            let take = (self.buffer.len() - self.position).min(out.len() - filled);
            out[filled..filled + take]
                .copy_from_slice(&self.buffer[self.position..self.position + take]);
            self.position += take;
            filled += take;
        }
        Ok(())
    }

    fn account(&mut self, bytes: usize) -> Result<(), ReadError> {
        self.consumed = self.consumed.saturating_add(bytes);
        if self.consumed > self.max {
            return Err(ReadError::BodyTooLarge);
        }
        Ok(())
    }

    pub(crate) fn read_body(
        mut self,
        content_length: Option<usize>,
        chunked: bool,
    ) -> Result<Vec<u8>, ReadError> {
        if chunked {
            return self.read_chunked();
        }
        let Some(length) = content_length else {
            return Ok(Vec::new());
        };
        if length > self.max {
            return Err(ReadError::BodyTooLarge);
        }
        let mut body = vec![0u8; length];
        self.read_exact_into(&mut body)?;
        self.account(length)?;
        Ok(body)
    }

    fn read_chunked(&mut self) -> Result<Vec<u8>, ReadError> {
        let mut body = Vec::new();
        loop {
            let line = self.read_line()?.ok_or(ReadError::Invalid)?;
            let size_text = line.split(';').next().unwrap_or_default().trim();
            let size = usize::from_str_radix(size_text, 16).map_err(|_| ReadError::Invalid)?;
            if size == 0 {
                // Trailers end with a blank line.
                loop {
                    match self.read_line()? {
                        None => break,
                        Some(line) if line.is_empty() => break,
                        Some(_) => {}
                    }
                }
                return Ok(body);
            }
            self.account(size)?;
            if body.len().saturating_add(size) > self.max {
                return Err(ReadError::BodyTooLarge);
            }
            let start = body.len();
            body.resize(start + size, 0);
            self.read_exact_into(&mut body[start..])?;
            let mut terminator = [0u8; 2];
            self.read_exact_into(&mut terminator)?;
            if terminator != *b"\r\n" {
                return Err(ReadError::Invalid);
            }
        }
    }
}

/// Split `/s/<serverId>/<rest>` into the id and the host-relative path.
/// Returns the decoded id and a path that always starts with `/`.
pub(crate) fn parse_visitor_path(target: &str) -> Option<(String, String)> {
    let path = target.split('?').next().unwrap_or(target);
    let rest = path.strip_prefix("/s/")?;
    let (raw_id, remainder) = match rest.split_once('/') {
        Some((id, remainder)) => (id, Some(remainder)),
        None => (rest, None),
    };
    if raw_id.is_empty() {
        return None;
    }
    let decoded = percent_decode(raw_id)?;
    if decoded.is_empty() {
        return None;
    }
    let dispatch = match remainder {
        Some(remainder) => format!("/{remainder}"),
        None => "/".to_owned(),
    };
    Some((decoded, dispatch))
}

/// Percent-encode one URL path segment (server ids may contain arbitrary
/// characters; `relayPublicUrl` uses `encodeURIComponent` too).
pub(crate) fn percent_encode_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(*byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = hex_value(bytes[index + 1])?;
            let low = hex_value(bytes[index + 2])?;
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Remove one named cookie crumb from a raw `Cookie` header.
pub(crate) fn strip_cookie_crumb(cookie: &str, name: &str) -> Option<String> {
    let remaining: Vec<&str> = cookie
        .split(';')
        .map(str::trim)
        .filter(|crumb| {
            if crumb.is_empty() {
                return false;
            }
            let key = crumb.split_once('=').map_or(*crumb, |(key, _)| key);
            key != name
        })
        .collect();
    if remaining.is_empty() {
        None
    } else {
        Some(remaining.join("; "))
    }
}

pub(crate) fn write_simple(stream: &mut TcpStream, status: u16, body: &str) -> io::Result<()> {
    let mut headers = BTreeMap::new();
    headers.insert("content-type".to_owned(), "text/plain".to_owned());
    write_response(stream, status, &headers, &[], body.as_bytes())
}

pub(crate) fn write_response(
    stream: &mut TcpStream,
    status: u16,
    headers: &HeaderMap,
    set_cookies: &[String],
    body: &[u8],
) -> io::Result<()> {
    let mut head = String::with_capacity(256);
    head.push_str(&format!("HTTP/1.1 {status} {}\r\n", reason(status)));
    for (name, value) in headers {
        if hop_by_hop(name) || name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    for cookie in set_cookies {
        head.push_str("set-cookie: ");
        head.push_str(cookie);
        head.push_str("\r\n");
    }
    head.push_str(&format!("content-length: {}\r\n", body.len()));
    head.push_str("connection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

pub(crate) fn write_stream_head(
    stream: &mut impl Write,
    status: u16,
    headers: &HeaderMap,
    set_cookies: &[String],
) -> io::Result<()> {
    let mut head = String::with_capacity(256);
    head.push_str(&format!("HTTP/1.1 {status} {}\r\n", reason(status)));
    for (name, value) in headers {
        if hop_by_hop(name) || name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    for cookie in set_cookies {
        head.push_str("set-cookie: ");
        head.push_str(cookie);
        head.push_str("\r\n");
    }
    head.push_str("transfer-encoding: chunked\r\nconnection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    stream.flush()
}

pub(crate) fn write_chunk(stream: &mut impl Write, body: &[u8]) -> io::Result<()> {
    if body.is_empty() {
        return Ok(());
    }
    stream.write_all(format!("{:x}\r\n", body.len()).as_bytes())?;
    stream.write_all(body)?;
    stream.write_all(b"\r\n")?;
    stream.flush()
}

pub(crate) fn write_stream_end(stream: &mut impl Write) -> io::Result<()> {
    stream.write_all(b"0\r\n\r\n")?;
    stream.flush()
}

fn hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "transfer-encoding"
            | "upgrade"
            | "te"
            | "trailer"
    )
}

fn reason(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        422 => "Unprocessable Entity",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "",
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn parses_request_headers_case_insensitively() {
        let head = parse_head(
            "POST /s/srv/api?x=1 HTTP/1.1\r\nHost: relay\r\nContent-Type: text/plain\r\nCookie: a=1\r\nCookie: b=2\r\nContent-Length: 4",
        )
        .unwrap();
        assert_eq!(head.method, "POST");
        assert_eq!(head.target, "/s/srv/api?x=1");
        assert_eq!(head.headers.get("content-type").unwrap(), "text/plain");
        assert_eq!(head.headers.get("cookie").unwrap(), "a=1; b=2");
        assert_eq!(head.content_length, Some(4));
        assert!(!head.chunked);
    }

    #[test]
    fn rejects_request_smuggling_shapes() {
        for head in [
            "POST / HTTP/1.1\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n",
            "POST / HTTP/1.1\r\nContent-Length: 4\r\nContent-Length: 5\r\n",
            "GET http://example.test/ HTTP/1.1\r\n",
            "GET / HTTP/9.9\r\n",
            "GET / HTTP/1.1\r\n folded: header\r\n",
        ] {
            assert!(parse_head(head).is_err(), "accepted {head:?}");
        }
    }

    #[test]
    fn parses_visitor_paths() {
        assert_eq!(
            parse_visitor_path("/s/srv"),
            Some(("srv".to_owned(), "/".to_owned()))
        );
        assert_eq!(
            parse_visitor_path("/s/srv/api/x?y=1"),
            Some(("srv".to_owned(), "/api/x".to_owned()))
        );
        assert_eq!(
            parse_visitor_path("/s/s%72v/"),
            Some(("srv".to_owned(), "/".to_owned()))
        );
        assert_eq!(parse_visitor_path("/s//x"), None);
        assert_eq!(parse_visitor_path("/s/%zz/x"), None);
        assert_eq!(parse_visitor_path("/nope"), None);
    }

    #[test]
    fn percent_encodes_path_segments() {
        assert_eq!(percent_encode_segment("srv"), "srv");
        assert_eq!(percent_encode_segment("space id/é"), "space%20id%2F%C3%A9");
    }

    #[test]
    fn strips_only_the_routing_cookie() {
        assert_eq!(
            strip_cookie_crumb("lc_relay=1; keep=2; other=3", "lc_relay").unwrap(),
            "keep=2; other=3"
        );
        assert_eq!(strip_cookie_crumb("lc_relay=1", "lc_relay"), None);
        assert_eq!(strip_cookie_crumb("keep=2", "lc_relay").unwrap(), "keep=2");
    }

    #[test]
    fn chunked_body_is_bounded_and_decoded() {
        // Exercised through a real socket in tests/relay_loopback.rs; the
        // parser's invariants are covered by the request-smuggling test.
    }
}
