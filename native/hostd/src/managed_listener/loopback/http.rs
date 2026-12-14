//! Bounded HTTP/1 reverse-proxy transport for authenticated loopback owners.
//! The owner applies routing and header policy; this module owns only the
//! literal-loopback connection and bounded streaming data plane.

use super::{Request, http1::Pipe};
use futures_util::stream;
use http_body_util::{BodyExt, Empty, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Request as HttpRequest,
    body::{Bytes, Frame},
    client::conn::http1,
    header::{HeaderName, HeaderValue},
};
use hyper_util::rt::TokioIo;
use serde_json::json;
use std::{
    collections::HashMap,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    sync::{Mutex, Semaphore, mpsc, oneshot},
    task::JoinHandle,
};

const MAX_HEAD_BYTES: usize = 128 * 1024;
const MAX_CHUNK_BYTES: usize = 64 * 1024;
const UPLOAD_QUEUE_CHUNKS: usize = 2;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

type Body = UnsyncBoxBody<Bytes, io::Error>;
type Sender = http1::SendRequest<Body>;

struct Connection {
    sender: Sender,
    driver: Option<JoinHandle<()>>,
    expiry: Option<JoinHandle<()>>,
}

impl Connection {
    fn driver_finished(&self) -> bool {
        self.driver.as_ref().is_none_or(JoinHandle::is_finished)
    }

    async fn close(mut self) {
        if let Some(expiry) = self.expiry.take() {
            expiry.abort();
        }
        if let Some(driver) = self.driver.take() {
            driver.abort();
            let _ = driver.await;
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if let Some(expiry) = self.expiry.take() {
            expiry.abort();
        }
        if let Some(driver) = self.driver.take() {
            driver.abort();
        }
    }
}

/// One pool belongs to one proxy owner. Active requests are admitted through a
/// bounded semaphore; idle sockets do not hold admission permits.
pub(super) struct Pool {
    idle: Mutex<HashMap<(IpAddr, u16), Vec<Connection>>>,
    active: Arc<Semaphore>,
    max_free_sockets: usize,
    idle_timeout: Duration,
}

impl Pool {
    pub(super) fn new(max_sockets: usize, max_free_sockets: usize, idle: Duration) -> Self {
        let max_sockets = max_sockets.max(1);
        Self {
            idle: Mutex::new(HashMap::new()),
            active: Arc::new(Semaphore::new(max_sockets)),
            max_free_sockets: max_free_sockets.min(max_sockets),
            idle_timeout: idle,
        }
    }

    async fn take(&self, address: (IpAddr, u16)) -> Option<Connection> {
        let mut idle = self.idle.lock().await;
        let connections = idle.get_mut(&address)?;
        while let Some(mut connection) = connections.pop() {
            if let Some(expiry) = connection.expiry.take() {
                expiry.abort();
            }
            if !connection.driver_finished() && connection.sender.is_ready() {
                return Some(connection);
            }
        }
        idle.remove(&address);
        None
    }

    async fn store(&self, address: (IpAddr, u16), mut connection: Connection) {
        if self.max_free_sockets == 0 || connection.driver_finished() {
            return;
        }
        let mut idle = self.idle.lock().await;
        idle.retain(|_, connections| {
            connections.retain(|c| !c.driver_finished());
            !connections.is_empty()
        });
        let total: usize = idle.values().map(Vec::len).sum();
        if total >= self.max_free_sockets {
            return;
        }
        let abort = connection
            .driver
            .as_ref()
            .expect("connection driver missing")
            .abort_handle();
        let idle_timeout = self.idle_timeout;
        if !idle_timeout.is_zero() {
            connection.expiry = Some(tokio::spawn(async move {
                tokio::time::sleep(idle_timeout).await;
                abort.abort();
            }));
        }
        idle.entry(address).or_default().push(connection);
    }

    pub(super) async fn close(&self) {
        let drained: Vec<Connection> = {
            let mut idle = self.idle.lock().await;
            idle.drain().flat_map(|(_, list)| list).collect()
        };
        for connection in drained {
            connection.close().await;
        }
    }

    async fn connect(&self, address: (IpAddr, u16)) -> io::Result<Connection> {
        let socket = tokio::time::timeout(
            CONNECT_TIMEOUT,
            TcpStream::connect(SocketAddr::new(address.0, address.1)),
        )
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "loopback connect timed out"))??;
        let (sender, connection) = http1::handshake::<_, Body>(TokioIo::new(socket))
            .await
            .map_err(io::Error::other)?;
        let driver = tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(Connection {
            sender,
            driver: Some(driver),
            expiry: None,
        })
    }
}

fn empty_body() -> Body {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub(super) async fn serve(
    pipe: Pipe,
    pool: Arc<Pool>,
    request: Request,
    mut cancel: oneshot::Receiver<()>,
) -> io::Result<()> {
    let (mut reader, mut writer) = tokio::io::split(pipe);
    if request.upgrade || !valid_path(&request.path) {
        return Err(invalid("Invalid HTTP target"));
    }
    let first = tokio::select! {
        biased;
        _ = &mut cancel => return Ok(()),
        result = reader.read_u32() => result? as usize,
    };
    if first > MAX_CHUNK_BYTES {
        return Err(invalid("Invalid upload chunk"));
    }
    let (tx, rx) = mpsc::channel(UPLOAD_QUEUE_CHUNKS);
    let body = if first == 0 {
        empty_body()
    } else {
        let source = stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|chunk| (chunk, rx))
        });
        StreamBody::new(source).boxed_unsync()
    };
    // Run the upload, cancellation, and response concurrently so a revoked or
    // disconnected client tears down and awaits the upstream Hyper driver
    // before returning.
    let watch = async {
        if first > 0 {
            let mut bytes = vec![0; first];
            reader.read_exact(&mut bytes).await?;
            tx.send(Ok(Frame::data(Bytes::from(bytes))))
                .await
                .map_err(|_| io::ErrorKind::BrokenPipe)?;
            pump_upload(&mut reader, tx).await?;
        }
        let _ = reader.read_u8().await?;
        Err(invalid("Unexpected trailing request bytes"))
    };
    let mut stop = std::pin::pin!(async {
        tokio::select! {
            biased;
            _ = &mut cancel => Ok(()),
            result = watch => result,
        }
    });
    exchange(&pool, &request, body, first == 0, &mut writer, &mut stop).await
}

async fn exchange<F>(
    pool: &Pool,
    request: &Request,
    body: Body,
    empty: bool,
    writer: &mut (impl AsyncWrite + Unpin),
    stop: &mut std::pin::Pin<&mut F>,
) -> io::Result<()>
where
    F: std::future::Future<Output = io::Result<()>>,
{
    let method: hyper::Method = request
        .method
        .parse()
        .map_err(|_| invalid("Invalid method"))?;
    let outgoing = build_request(request, method.clone(), body)?;
    let retryable = empty
        && matches!(
            method,
            hyper::Method::GET | hyper::Method::HEAD | hyper::Method::OPTIONS
        )
        && !outgoing.headers().contains_key("transfer-encoding")
        && outgoing
            .headers()
            .get_all("content-length")
            .iter()
            .all(|v| v == "0");
    let _permit = tokio::select! {
        biased;
        result = stop.as_mut() => return result,
        permit = pool.active.acquire() => permit.map_err(|_| io::ErrorKind::BrokenPipe)?,
    };
    let targets = ordered_targets(&request.hosts)?;
    let selected = tokio::select! {
        biased;
        result = stop.as_mut() => return result,
        selected = async {
            for host in targets {
                let address = (host, request.port);
                if let Some(connection) = pool.take(address).await {
                    return Some((connection, address, true));
                }
                if let Ok(connection) = pool.connect(address).await {
                    return Some((connection, address, false));
                }
            }
            None
        } => selected,
    };
    let Some((mut connection, address, reused)) = selected else {
        return write_empty_reply(writer).await;
    };
    let result = tokio::select! {
        biased;
        result = stop.as_mut() => Err(result),
        result = send_and_stream(
            &mut connection,
            pool,
            request,
            address,
            reused,
            retryable,
            method,
            outgoing,
            writer,
        ) => Ok(result),
    };
    match result {
        Err(stop_result) => {
            connection.close().await;
            stop_result
        }
        Ok(Ok(true)) => {
            pool.store(address, connection).await;
            writer.write_u32(0).await
        }
        Ok(Ok(false)) => {
            connection.close().await;
            Ok(())
        }
        Ok(Err(error)) => {
            connection.close().await;
            Err(error)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_and_stream(
    connection: &mut Connection,
    pool: &Pool,
    request: &Request,
    address: (IpAddr, u16),
    reused: bool,
    retryable: bool,
    method: hyper::Method,
    outgoing: hyper::Request<Body>,
    writer: &mut (impl AsyncWrite + Unpin),
) -> io::Result<bool> {
    let mut reply = match connection.sender.send_request(outgoing).await {
        Ok(reply) => reply,
        Err(error) if reused && retryable && !error.is_parse() && !error.is_user() => {
            let fresh = pool.connect(address).await?;
            let old = std::mem::replace(connection, fresh);
            old.close().await;
            connection
                .sender
                .send_request(build_request(request, method, empty_body())?)
                .await
                .map_err(io::Error::other)?
        }
        Err(_) => {
            write_empty_reply(writer).await?;
            return Ok(false);
        }
    };
    let headers: Vec<_> = reply
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str(),
                value
                    .as_bytes()
                    .iter()
                    .copied()
                    .map(char::from)
                    .collect::<String>(),
            )
        })
        .collect();
    let head = serde_json::to_vec(
        &json!({"status":reply.status().as_u16(),"host":address.0.to_string(),"headers":headers}),
    )?;
    if head.len() > MAX_HEAD_BYTES {
        write_empty_reply(writer).await?;
        return Ok(false);
    }
    writer.write_u32(head.len() as u32).await?;
    writer.write_all(&head).await?;
    while let Some(frame) = reply.body_mut().frame().await {
        if let Ok(data) = frame.map_err(io::Error::other)?.into_data() {
            for chunk in data.chunks(MAX_CHUNK_BYTES) {
                writer.write_u32(chunk.len() as u32).await?;
                writer.write_all(chunk).await?;
            }
        }
    }
    if pool.max_free_sockets > 0 && connection.sender.is_ready() {
        Ok(true)
    } else {
        write_empty_reply(writer).await?;
        Ok(false)
    }
}

async fn pump_upload(
    reader: &mut (impl AsyncRead + Unpin),
    sender: mpsc::Sender<Result<Frame<Bytes>, io::Error>>,
) -> io::Result<()> {
    loop {
        let length = reader.read_u32().await? as usize;
        if length == 0 {
            return Ok(());
        }
        if length > MAX_CHUNK_BYTES {
            return Err(invalid("proxy body chunk too large"));
        }
        let mut chunk = vec![0; length];
        reader.read_exact(&mut chunk).await?;
        sender
            .send(Ok(Frame::data(Bytes::from(chunk))))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "upstream stopped reading"))?;
    }
}

fn build_request(
    request: &Request,
    method: hyper::Method,
    body: Body,
) -> io::Result<hyper::Request<Body>> {
    let mut builder = HttpRequest::builder()
        .method(method)
        .uri(request.path.as_str());
    let headers = builder
        .headers_mut()
        .ok_or_else(|| invalid("invalid request headers"))?;
    for (name, values) in &request.headers {
        let name =
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| invalid("invalid header name"))?;
        for value in values {
            let value =
                HeaderValue::from_str(value).map_err(|_| invalid("invalid header value"))?;
            headers.append(name.clone(), value);
        }
    }
    builder.body(body).map_err(io::Error::other)
}

fn ordered_targets(hosts: &[String]) -> io::Result<Vec<IpAddr>> {
    let mut targets = Vec::with_capacity(2);
    for host in hosts {
        let address = host
            .parse::<IpAddr>()
            .map_err(|_| invalid("loopback host must be a literal"))?;
        if !matches!(
            address,
            IpAddr::V4(Ipv4Addr::LOCALHOST) | IpAddr::V6(std::net::Ipv6Addr::LOCALHOST)
        ) {
            return Err(invalid("only 127.0.0.1 and ::1 are allowed"));
        }
        if !targets.contains(&address) {
            targets.push(address);
        }
    }
    if targets.is_empty() || targets.len() > 2 {
        return Err(invalid("invalid loopback target list"));
    }
    Ok(targets)
}

fn valid_path(path: &str) -> bool {
    path.starts_with('/') && !path.starts_with("//") && !path.contains(['\r', '\n', '\0'])
}

async fn write_empty_reply(writer: &mut (impl AsyncWrite + Unpin)) -> io::Result<()> {
    writer.write_u32(0).await
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
