//! HTTP/1 framing, deadlines, keep-alive and upgrades belong to the public
//! listener. Each application call gets an authenticated private channel.
//! Its first frame describes the already parsed message. Subsequent frames
//! carry bounded body fragments and a zero length ends the body.
use super::{Bridge, file_media::FilePlayback};
use std::sync::Arc;

use futures_util::stream;
use http_body_util::{BodyExt, Empty, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response, StatusCode, Version,
    body::{Bytes, Frame, Incoming},
    header::{CONNECTION, EXPECT, HOST, HeaderName, HeaderValue, TRANSFER_ENCODING, UPGRADE},
    server::conn::http1 as server,
    service::service_fn,
    upgrade::{self, OnUpgrade},
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{io, net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::Mutex,
    time::timeout,
};

/// Hyper's smallest supported read buffer is larger than the local service
/// contract. Peek before handing bytes to Hyper so the bound is exact and no
/// request bytes are consumed or re-framed here.
pub(super) async fn validate_local_header(stream: &tokio::net::TcpStream) -> io::Result<()> {
    timeout(Duration::from_secs(2), async {
        let mut bytes = [0u8; 4097];
        loop {
            let count = stream.peek(&mut bytes).await?;
            if count == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "incomplete HTTP header",
                ));
            }
            match local_header_status(&bytes[..count]) {
                Ok(true) => return Ok(()),
                Ok(false) => {}
                Err(message) => return Err(io::Error::new(io::ErrorKind::InvalidData, message)),
            }
            if count >= 4096 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "HTTP header too large",
                ));
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "HTTP header deadline exceeded"))?
}

fn local_header_status(bytes: &[u8]) -> Result<bool, &'static str> {
    if bytes.starts_with(b"\r\n") || bytes.starts_with(b"\n") {
        return Err("leading blank HTTP line");
    }
    if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
        return if end + 4 <= 4096 {
            Ok(true)
        } else {
            Err("HTTP header too large")
        };
    }
    if bytes.len() >= 4096 {
        return Err("HTTP header too large");
    }
    Ok(false)
}

pub(super) type Body = UnsyncBoxBody<Bytes, io::Error>;
const MAX_HEAD: usize = 256 * 1024;
const MAX_CHUNK: usize = 64 * 1024;
const MAX_BUFFERED_JSON: usize = 32 * 1024 * 1024;
// Keep the reservation attached to the returned Bytes, including while Hyper
// holds unsent slices for a slow client. Excess requests stream unencoded.
static JSON_BUFFERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

struct BufferedJson {
    bytes: Vec<u8>,
    _permit: tokio::sync::SemaphorePermit<'static>,
}
impl AsRef<[u8]> for BufferedJson {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}
const DISCARD_DUPLICATE_HEADERS: &[&str] = &[
    "age",
    "authorization",
    "content-length",
    "content-type",
    "etag",
    "expires",
    "from",
    "host",
    "if-modified-since",
    "if-unmodified-since",
    "last-modified",
    "location",
    "max-forwards",
    "proxy-authorization",
    "referer",
    "retry-after",
    "server",
    "user-agent",
];
#[cfg(unix)]
pub(super) type Pipe = tokio::net::UnixStream;
#[cfg(windows)]
pub(super) type Pipe = tokio::net::windows::named_pipe::NamedPipeClient;
type Tunnel = (OnUpgrade, BufReader<Pipe>, Option<(usize, bool)>);

fn empty() -> Body {
    Empty::new().map_err(|never| match never {}).boxed_unsync()
}
fn refuse(status: StatusCode) -> Response<Body> {
    let mut response = Response::new(empty());
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONNECTION, HeaderValue::from_static("close"));
    response
}

fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid HTTP application frame")
}

/// Match Node's IncomingMessage header projection while retaining the parsed
/// fields for code that forwards or audits their spelling and multiplicity.
/// `HeaderMap` stores names in normalized lowercase form, which is also what
/// Node exposes in `req.headers`.
fn application_headers(headers: &hyper::HeaderMap) -> (Value, Vec<String>) {
    let mut normalized = Map::new();
    let mut raw_headers = Vec::with_capacity(headers.len() * 2);
    for (name, value) in headers.iter() {
        let key = name.as_str();
        let text: String = value
            .as_bytes()
            .iter()
            .map(|byte| char::from(*byte))
            .collect();
        raw_headers.push(key.to_owned());
        raw_headers.push(text.clone());
        if let Some(existing) = normalized.get_mut(key) {
            if key == "set-cookie" {
                if let Value::Array(values) = existing {
                    values.push(Value::String(text));
                }
            } else if key == "cookie" {
                let previous = existing.as_str().unwrap_or_default();
                *existing = Value::String(format!("{previous}; {text}"));
            } else if !DISCARD_DUPLICATE_HEADERS.contains(&key) {
                let previous = existing.as_str().unwrap_or_default();
                *existing = Value::String(format!("{previous}, {text}"));
            }
        } else if key == "set-cookie" {
            normalized.insert(key.to_owned(), json!([text]));
        } else {
            normalized.insert(key.to_owned(), Value::String(text));
        }
    }
    (Value::Object(normalized), raw_headers)
}

async fn upload(mut body: Incoming, mut writer: impl AsyncWrite + Unpin) -> io::Result<()> {
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame.map_err(io::Error::other)?.into_data() {
            for chunk in data.chunks(MAX_CHUNK) {
                writer.write_u32(chunk.len() as u32).await?;
                writer.write_all(chunk).await?;
            }
        }
    }
    writer.write_u32(0).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    status: u16,
    raw_headers: Vec<String>,
    #[serde(default)]
    asset: Option<StaticAsset>,
    #[serde(default)]
    file_playback: Option<FilePlayback>,
    #[serde(default)]
    compress: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StaticAsset {
    relative_path: String,
    method: String,
    range: Option<String>,
    accept_encoding: Option<String>,
}

// Drive uploads only while the matching response is alive. Cancellation
// drops the future and both halves of its pipe, even on an incomplete body.
struct Upload {
    task: std::pin::Pin<Box<dyn Future<Output = io::Result<()>> + Send>>,
    done: bool,
}

impl Upload {
    async fn frame(
        &mut self,
        reader: &mut (impl AsyncRead + Unpin),
        limit: usize,
    ) -> io::Result<Vec<u8>> {
        let read = async {
            let len = reader.read_u32().await? as usize;
            if len > limit {
                return Err(bad());
            }
            let mut data = vec![0; len];
            reader.read_exact(&mut data).await?;
            Ok(data)
        };
        tokio::pin!(read);
        tokio::select! {
            biased;
            result=&mut read=>result,
            sent=&mut self.task=>{
                sent?;
                self.done=true;
                self.task=Box::pin(std::future::pending());
                read.await
            }
        }
    }

    async fn finish(&mut self) -> io::Result<()> {
        if !self.done {
            (&mut self.task).await?;
            self.done = true;
            self.task = Box::pin(std::future::pending());
        }
        Ok(())
    }
}

async fn application(
    pipe: Pipe,
    body: Incoming,
    web_root: Option<&str>,
    asset_permits: Arc<tokio::sync::Semaphore>,
) -> io::Result<Response<Body>> {
    let (mut reader, writer) = tokio::io::split(pipe);
    let mut task = Upload {
        task: Box::pin(
            async move { timeout(Duration::from_secs(300), upload(body, writer)).await? },
        ),
        done: false,
    };
    let reply: Reply = serde_json::from_slice(&task.frame(&mut reader, MAX_HEAD).await?)?;
    if !reply.raw_headers.len().is_multiple_of(2) || !(200..600).contains(&reply.status) {
        return Err(bad());
    }
    if reply.asset.is_some() && reply.file_playback.is_some() {
        return Err(bad());
    }
    if let Some(file_playback) = reply.file_playback {
        if reply.compress.is_some() {
            return Err(bad());
        }
        // File playback is an authenticated private response directive. No
        // public request header or URL can select this path; the TS route has
        // already checked ticket, session, registry, path, range and identity.
        // Retain the private channel as a cancellation witness until the
        // response body completes or TS aborts the grant.
        task.frame(&mut reader, 0).await?;
        task.finish().await?;
        let permit = asset_permits
            .try_acquire_owned()
            .map_err(|_| io::Error::other("Native file stream limit reached"))?;
        return super::file_media::http_response(
            file_playback,
            reply.status,
            reply.raw_headers,
            reader,
            permit,
        )
        .await;
    }
    if let Some(asset) = reply.asset {
        // The directive has no application body. Consume its terminator before
        // retaining the private channel for the public response lifetime.
        task.frame(&mut reader, 0).await?;
        task.finish().await?;
        let root = web_root.ok_or_else(|| io::Error::other("Missing native web root"))?;
        let permit = asset_permits
            .try_acquire_owned()
            .map_err(|_| io::Error::other("Native static asset stream limit reached"))?;
        let request = json!({
            "relativePath":asset.relative_path,
            "method":asset.method,
            "range":asset.range,
            "acceptEncoding":asset.accept_encoding,
        });
        if let Some(response) = crate::managed_static::http_response(
            root.to_owned(),
            request,
            reply.raw_headers.clone(),
            (permit, reader),
        )
        .await?
        {
            return Ok(response);
        }
        // The file may disappear between route admission and secure open.
        // Preserve the admitted CORS/security headers and return a normal 404
        // instead of tearing down the authenticated public connection.
        let mut response = Response::new(empty());
        *response.status_mut() = StatusCode::NOT_FOUND;
        for pair in reply.raw_headers.as_chunks::<2>().0 {
            let name = HeaderName::from_bytes(pair[0].as_bytes()).map_err(|_| bad())?;
            if name == TRANSFER_ENCODING
                || name == UPGRADE
                || name == hyper::header::CONTENT_LENGTH
                || name == hyper::header::CONTENT_TYPE
            {
                continue;
            }
            let value = pair[1]
                .chars()
                .map(|c| u8::try_from(c).map_err(|_| bad()))
                .collect::<Result<Vec<_>, _>>()?;
            response
                .headers_mut()
                .append(name, HeaderValue::from_bytes(&value).map_err(|_| bad())?);
        }
        response.headers_mut().insert(
            hyper::header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        );
        return Ok(response);
    }
    let mut response = Response::new(empty());
    *response.status_mut() = StatusCode::from_u16(reply.status).map_err(|_| bad())?;
    for pair in reply.raw_headers.as_chunks::<2>().0 {
        let name = HeaderName::from_bytes(pair[0].as_bytes()).map_err(|_| bad())?;
        if name == TRANSFER_ENCODING || name == UPGRADE {
            continue;
        }
        let value = pair[1]
            .chars()
            .map(|c| u8::try_from(c).map_err(|_| bad()))
            .collect::<Result<Vec<_>, _>>()?;
        response
            .headers_mut()
            .append(name, HeaderValue::from_bytes(&value).map_err(|_| bad())?);
    }
    if let Some(encoding) = reply.compress {
        use hyper::header::{CONTENT_ENCODING, CONTENT_LENGTH};
        if !matches!(encoding.as_str(), "gzip" | "br")
            || response.headers().contains_key(CONTENT_ENCODING)
        {
            return Err(bad());
        }
        let len = response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()?.parse::<usize>().ok())
            .ok_or_else(bad)?;
        if (1024..=MAX_BUFFERED_JSON).contains(&len)
            && let Ok(permit) = JSON_BUFFERS.try_acquire()
        {
            let mut raw = Vec::with_capacity(len);
            while raw.len() < len {
                let chunk = task
                    .frame(&mut reader, MAX_CHUNK.min(len - raw.len()))
                    .await?;
                if chunk.is_empty() {
                    return Err(bad());
                }
                raw.extend_from_slice(&chunk);
            }
            task.frame(&mut reader, 0).await?;
            let (bytes, encoded) = super::compression::compress(encoding.clone(), raw).await?;
            if encoded {
                response.headers_mut().insert(
                    CONTENT_ENCODING,
                    HeaderValue::from_str(&encoding).map_err(|_| bad())?,
                );
                response
                    .headers_mut()
                    .insert(CONTENT_LENGTH, HeaderValue::from(bytes.len()));
            }
            let data = Bytes::from_owner(BufferedJson {
                bytes,
                _permit: permit,
            });
            *response.body_mut() = http_body_util::Full::new(data)
                .map_err(|never| match never {})
                .boxed_unsync();
            return Ok(response);
        }
    }
    let frames = stream::try_unfold((reader, task), |(mut reader, mut task)| async move {
        let data = task.frame(&mut reader, MAX_CHUNK).await?;
        Ok::<_, io::Error>(
            (!data.is_empty()).then(|| (Frame::data(Bytes::from(data)), (reader, task))),
        )
    });
    *response.body_mut() = StreamBody::new(frames).boxed_unsync();
    Ok(response)
}

async fn upgrade_reply(
    pipe: Pipe,
    req: &mut Request<Incoming>,
    tunnel: &Mutex<Option<Tunnel>>,
) -> io::Result<Response<Body>> {
    // Existing WebSocket handlers write an HTTP status directly to their
    // duplex stream. Retain read-ahead from the first WebSocket frame.
    let mut reader = BufReader::new(pipe);
    let mut head = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Err(bad());
        }
        let count = available
            .iter()
            .position(|b| *b == b'\n')
            .map_or(available.len(), |i| i + 1);
        if head.len() + count > MAX_HEAD {
            return Err(bad());
        }
        head.extend_from_slice(&available[..count]);
        reader.consume(count);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    // Only the authenticated application can select framed mode. Transparent
    // upgrades to forwarded third-party origins still tunnel their own protocol.
    if let Some(options) = head.strip_prefix(b"PORACODE-WS/1 ") {
        let options = std::str::from_utf8(options).map_err(|_| bad())?;
        let (limit, compress) = options.trim_end().split_once(' ').ok_or_else(bad)?;
        let limit = limit
            .parse::<usize>()
            .ok()
            .filter(|v| *v > 0 && *v <= 128 * 1024 * 1024)
            .ok_or_else(bad)?;
        match compress {
            "0" => {
                req.headers_mut()
                    .remove(hyper::header::SEC_WEBSOCKET_EXTENSIONS);
            }
            "1" => {}
            _ => return Err(bad()),
        }
        let Some((headers, deflate)) = super::handshake::accept(req.method(), req.headers()) else {
            return Ok(refuse(StatusCode::BAD_REQUEST));
        };
        let mut response = Response::new(empty());
        *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
        *response.headers_mut() = headers;
        *tunnel.lock().await = Some((upgrade::on(req), reader, Some((limit, deflate))));
        return Ok(response);
    }
    let mut headers = [httparse::EMPTY_HEADER; 128];
    let mut parsed = httparse::Response::new(&mut headers);
    if !parsed.parse(&head).map_err(|_| bad())?.is_complete() {
        return Err(bad());
    }
    let status = StatusCode::from_u16(parsed.code.ok_or_else(bad)?).map_err(|_| bad())?;
    let mut response = Response::new(empty());
    *response.status_mut() = status;
    for header in parsed.headers.iter() {
        let name = HeaderName::from_bytes(header.name.as_bytes()).map_err(|_| bad())?;
        if name != TRANSFER_ENCODING {
            response.headers_mut().append(
                name,
                HeaderValue::from_bytes(header.value).map_err(|_| bad())?,
            );
        }
    }
    if status == StatusCode::SWITCHING_PROTOCOLS {
        if !response.headers().contains_key(UPGRADE) {
            return Err(bad());
        }
        *tunnel.lock().await = Some((upgrade::on(req), reader, None));
    } else {
        response
            .headers_mut()
            .insert(CONNECTION, HeaderValue::from_static("close"));
        let frames = stream::try_unfold(reader, |mut reader| async move {
            let mut bytes = vec![0; 8192];
            let count = reader.read(&mut bytes).await?;
            bytes.truncate(count);
            Ok::<_, io::Error>((count != 0).then(|| (Frame::data(Bytes::from(bytes)), reader)))
        });
        *response.body_mut() = StreamBody::new(frames).boxed_unsync();
    }
    Ok(response)
}

async fn request(
    bridge: &Bridge,
    asset_permits: &Arc<tokio::sync::Semaphore>,
    web_root: Option<&str>,
    peer: SocketAddr,
    local: SocketAddr,
    tunnel: &Mutex<Option<Tunnel>>,
    mut req: Request<Incoming>,
) -> io::Result<Response<Body>> {
    let local_owner = bridge.local_owner.is_some();
    let headers = req.headers();
    if req.method() == Method::CONNECT
        || (local_owner
            && (headers.contains_key(UPGRADE)
                || headers.contains_key(CONNECTION)
                    && headers.get_all(CONNECTION).iter().any(|v| {
                        v.as_bytes()
                            .split(|b| *b == b',')
                            .any(|part| part.trim_ascii().eq_ignore_ascii_case(b"upgrade"))
                    })))
        || req.uri().authority().is_some()
        || headers.get_all(HOST).iter().count() > 1
        || (req.version() == Version::HTTP_11 && !headers.contains_key(HOST))
    {
        return Ok(refuse(StatusCode::BAD_REQUEST));
    }
    if headers
        .get(EXPECT)
        .is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"100-continue"))
    {
        return Ok(refuse(StatusCode::EXPECTATION_FAILED));
    }
    let upgrade = !local_owner
        && headers.contains_key(UPGRADE)
        && headers
            .get_all(CONNECTION)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .any(|v| v.trim().eq_ignore_ascii_case("upgrade"));
    let (normalized_headers, raw_headers) = application_headers(headers);
    let head = serde_json::to_vec(
        &json!({"method":req.method().as_str(),"url":req.uri().to_string(),
        "version":if req.version()==Version::HTTP_10 {"1.0"}else{"1.1"},
        "headers":normalized_headers,"rawHeaders":raw_headers,"upgrade":upgrade}),
    )?;
    if head.len() > MAX_HEAD {
        return Ok(refuse(StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE));
    }
    let mut pipe = bridge
        .channel(json!([peer.ip(), peer.port(), local.ip(), local.port()]))
        .await?;
    pipe.write_u32(head.len() as u32).await?;
    pipe.write_all(&head).await?;
    if upgrade {
        return upgrade_reply(pipe, &mut req, tunnel).await;
    }
    application(pipe, req.into_body(), web_root, asset_permits.clone()).await
}

pub(super) async fn serve(
    bridge: &Bridge,
    public: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    peer: SocketAddr,
    local: SocketAddr,
) -> io::Result<()> {
    let state = Mutex::new(None);
    let asset_permits = bridge.asset_permits.clone();
    let web_root = bridge.web_root.as_deref();
    let local_owner = bridge.local_owner.is_some();
    {
        let service =
            service_fn(|req| request(bridge, &asset_permits, web_root, peer, local, &state, req));
        server::Builder::new()
            .half_close(bridge.allow_half_close)
            .timer(TokioTimer::new())
            .header_read_timeout(if local_owner {
                Duration::from_secs(2)
            } else {
                Duration::from_secs(70)
            })
            .keep_alive(!local_owner)
            .max_buf_size(if local_owner { 8 * 1024 } else { 16 * 1024 })
            .max_headers(1000)
            .serve_connection(TokioIo::new(public), service)
            .with_upgrades()
            .await
            .map_err(io::Error::other)?;
    }
    if let Some((peer, handler, framed)) = state.into_inner() {
        let peer = peer.await.map_err(io::Error::other)?;
        if let Some((limit, deflate)) = framed {
            return super::websocket::serve(TokioIo::new(peer), handler, limit, deflate).await;
        }
        let (mut incoming, mut outgoing) = tokio::io::split(TokioIo::new(peer));
        let (mut response, mut request) = tokio::io::split(handler);
        // Closing the application must release the slot even when a remote
        // peer never acknowledges EOF. Allow a peer to half-close first.
        let send = async {
            tokio::io::copy(&mut response, &mut outgoing).await?;
            outgoing.shutdown().await
        };
        tokio::pin!(send);
        tokio::select! {
            result=&mut send=>result?,
            result=tokio::io::copy(&mut incoming,&mut request)=>{
                result?;
                request.shutdown().await?;
                send.await?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::{application_headers, local_header_status, validate_local_header};
    use hyper::{
        HeaderMap,
        header::{HeaderName, HeaderValue},
    };
    use serde_json::json;
    use tokio::io::AsyncWriteExt;
    use tokio::net::{TcpListener, TcpStream};

    #[test]
    fn incoming_header_projection_matches_node_duplicate_rules() {
        let mut headers = HeaderMap::new();
        headers.append(
            HeaderName::from_static("cookie"),
            HeaderValue::from_static("a=1"),
        );
        headers.append(
            HeaderName::from_static("cookie"),
            HeaderValue::from_static("b=2"),
        );
        headers.append(
            HeaderName::from_static("set-cookie"),
            HeaderValue::from_static("a=1"),
        );
        headers.append(
            HeaderName::from_static("set-cookie"),
            HeaderValue::from_static("b=2"),
        );
        headers.append(
            HeaderName::from_static("authorization"),
            HeaderValue::from_static("first"),
        );
        headers.append(
            HeaderName::from_static("authorization"),
            HeaderValue::from_static("second"),
        );
        headers.append(
            HeaderName::from_static("x-example"),
            HeaderValue::from_static("one"),
        );
        headers.append(
            HeaderName::from_static("x-example"),
            HeaderValue::from_static("two"),
        );

        let (normalized, raw) = application_headers(&headers);
        assert_eq!(normalized["cookie"], json!("a=1; b=2"));
        assert_eq!(normalized["set-cookie"], json!(["a=1", "b=2"]));
        assert_eq!(normalized["authorization"], json!("first"));
        assert_eq!(normalized["x-example"], json!("one, two"));
        assert_eq!(raw.len(), 16);
    }

    #[test]
    fn local_header_preparse_enforces_exact_limit_and_rejects_leading_blank_lines() {
        let mut at_limit = b"GET / HTTP/1.1\r\nX: ".to_vec();
        at_limit.resize(4096 - 4, b'a');
        at_limit.extend_from_slice(b"\r\n\r\n");
        assert!(local_header_status(&at_limit).is_ok_and(|complete| complete));
        let mut too_large = at_limit.clone();
        too_large.insert(0, b' ');
        assert!(local_header_status(&too_large).is_err());
        assert!(local_header_status(b"\r\nGET / HTTP/1.1\r\n").is_err());
        assert!(local_header_status(b"GET / HTTP/1.1\r\n").is_ok_and(|complete| !complete));
    }

    #[tokio::test]
    async fn validate_local_header_accepts_bounded_and_rejects_oversized_or_eof() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        // Valid bounded header succeeds without consuming bytes.
        let (mut client, server) = tokio::join!(
            async { TcpStream::connect(addr).await.expect("connect") },
            async { listener.accept().await.expect("accept").0 }
        );
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .expect("write");
        assert!(validate_local_header(&server).await.is_ok());
        drop((client, server));

        // Oversized header (>= 4096 bytes without terminator) fails.
        let (mut client, server) = tokio::join!(
            async { TcpStream::connect(addr).await.expect("connect") },
            async { listener.accept().await.expect("accept").0 }
        );
        client.write_all(&vec![b'A'; 4096]).await.expect("write");
        assert!(validate_local_header(&server).await.is_err());
        drop((client, server));

        // Immediate EOF fails.
        let (client, server) = tokio::join!(
            async { TcpStream::connect(addr).await.expect("connect") },
            async { listener.accept().await.expect("accept").0 }
        );
        drop(client);
        assert!(validate_local_header(&server).await.is_err());
    }
}
