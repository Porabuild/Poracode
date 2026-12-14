use super::super::http1::Pipe;
use super::Request;
use http_body_util::{BodyExt, Empty, combinators::UnsyncBoxBody};
use hyper::client::conn::http1;
use hyper::upgrade::Upgraded;
use hyper::{
    Method, Request as HttpRequest, StatusCode, Version,
    body::{Bytes, Incoming},
    header::{HeaderName, HeaderValue},
};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use std::{collections::HashSet, io, net::SocketAddr};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::{Duration, timeout};

const MAX_REPLY_HEAD: usize = 128 * 1024;
const MAX_BODY_CHUNK: usize = 64 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
type UpgradeBody = UnsyncBoxBody<Bytes, io::Error>;

#[derive(Serialize)]
struct Reply<'a> {
    status: u16,
    headers: Vec<(String, String)>,
    host: &'a str,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn validated_hosts(hosts: &[String], port: u16) -> io::Result<Vec<SocketAddr>> {
    if port == 0 || hosts.is_empty() || hosts.len() > 2 {
        return Err(invalid("Invalid loopback target."));
    }
    let mut seen = HashSet::new();
    let mut addresses = Vec::with_capacity(hosts.len());
    for host in hosts {
        let address = match host.as_str() {
            "127.0.0.1" => SocketAddr::from(([127, 0, 0, 1], port)),
            "::1" => SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)),
            _ => {
                return Err(invalid(
                    "Loopback proxy host must be a literal loopback address.",
                ));
            }
        };
        if !seen.insert(address) {
            return Err(invalid("Duplicate loopback proxy host."));
        }
        addresses.push(address);
    }
    Ok(addresses)
}

fn build_request(request: &Request) -> io::Result<HttpRequest<UpgradeBody>> {
    if request.path.is_empty()
        || request.path.len() > 32 * 1024
        || !request.path.starts_with('/')
        || request
            .path
            .bytes()
            .any(|byte| byte <= 0x20 || byte == 0x7f)
        || request.path.contains('#')
    {
        return Err(invalid("Invalid loopback request path."));
    }
    let method = Method::from_bytes(request.method.as_bytes())
        .map_err(|_| invalid("Invalid loopback request method."))?;
    if request.upgrade
        && (method != Method::GET
            || !request.headers.get("connection").is_some_and(|values| {
                values.iter().any(|value| {
                    value
                        .split(',')
                        .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
                })
            })
            || !request.headers.contains_key("upgrade"))
    {
        return Err(invalid("Invalid loopback upgrade request."));
    }
    let mut builder = HttpRequest::builder()
        .method(method)
        .uri(request.path.as_str())
        .version(Version::HTTP_11);
    let headers = builder
        .headers_mut()
        .ok_or_else(|| invalid("Invalid loopback request headers."))?;
    for (name, values) in &request.headers {
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| invalid("Invalid loopback request header name."))?;
        if values.is_empty() {
            return Err(invalid("Empty loopback request header values."));
        }
        for value in values {
            headers.append(
                name.clone(),
                HeaderValue::from_str(value)
                    .map_err(|_| invalid("Invalid loopback request header value."))?,
            );
        }
    }
    let body: UpgradeBody = Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed_unsync();
    builder
        .body(body)
        .map_err(|_| invalid("Invalid loopback request."))
}

async fn write_reply(
    writer: &mut (impl tokio::io::AsyncWrite + Unpin),
    status: u16,
    headers: Vec<(String, String)>,
    host: &str,
) -> io::Result<()> {
    let reply = serde_json::to_vec(&Reply {
        status,
        headers,
        host,
    })
    .map_err(io::Error::other)?;
    if reply.len() > MAX_REPLY_HEAD {
        return Err(invalid("Loopback response headers exceed the limit."));
    }
    writer.write_u32(reply.len() as u32).await?;
    writer.write_all(&reply).await?;
    writer.flush().await
}

async fn with_deadline<T, E: std::error::Error + Send + Sync + 'static>(
    duration: Duration,
    future: impl std::future::Future<Output = Result<T, E>>,
) -> io::Result<T> {
    timeout(duration, future)
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Loopback operation timed out."))?
        .map_err(io::Error::other)
}

async fn copy_body(
    mut body: Incoming,
    writer: &mut (impl tokio::io::AsyncWrite + Unpin),
) -> io::Result<()> {
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(io::Error::other)?;
        if let Ok(data) = frame.into_data() {
            for chunk in data.chunks(MAX_BODY_CHUNK) {
                writer.write_u32(chunk.len() as u32).await?;
                writer.write_all(chunk).await?;
            }
        }
    }
    writer.write_u32(0).await?;
    writer.flush().await
}

async fn read_cancel<T>(
    reader: &mut (impl tokio::io::AsyncRead + Unpin),
    cancel: &mut oneshot::Receiver<()>,
    future: impl std::future::Future<Output = io::Result<T>>,
) -> io::Result<T> {
    tokio::pin!(future);
    tokio::select! {
        biased;
        result = &mut future => result,
        _ = &mut *cancel => Err(io::Error::new(io::ErrorKind::ConnectionAborted, "Loopback operation cancelled.")),
        read = reader.read_u8() => match read {
            Ok(0) => Err(io::Error::new(io::ErrorKind::UnexpectedEof, "Loopback client disconnected.")),
            Ok(_) => Err(invalid("Loopback client sent data before the upgrade completed.")),
            Err(error) => Err(error),
        },
    }
}

async fn write_raw_duplex(
    mut pipe: Pipe,
    upstream: Upgraded,
    cancel: &mut oneshot::Receiver<()>,
) -> io::Result<()> {
    let mut upstream = TokioIo::new(upstream);
    // Revoke both directions together even if the upstream ignores FIN.
    let (mut from_client, mut to_client) = tokio::io::split(&mut pipe);
    let (mut from_host, mut to_host) = tokio::io::split(&mut upstream);
    tokio::select! {
        biased;
        _ = cancel => {}
        result=tokio::io::copy(&mut from_client,&mut to_host)=> { let _ = result?; }
        result=tokio::io::copy(&mut from_host,&mut to_client)=> { let _ = result?; }
    };
    Ok(())
}

struct AbortOnDrop<T>(Option<tokio::task::JoinHandle<T>>);

impl<T> AbortOnDrop<T> {
    async fn close(mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
            let _ = handle.await;
        }
    }
}

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

pub(super) async fn serve(
    pipe: Pipe,
    request: Request,
    mut cancel: oneshot::Receiver<()>,
) -> io::Result<()> {
    if !request.upgrade {
        return Err(invalid("Loopback upgrade directive was not an upgrade."));
    }
    let hosts = validated_hosts(&request.hosts, request.port)?;
    let http_request = build_request(&request)?;
    let (mut pipe_reader, mut pipe_writer) = tokio::io::split(pipe);

    let (upstream, selected_host) = {
        let mut connected = None;
        for (index, address) in hosts.iter().enumerate() {
            let attempt = with_deadline(CONNECT_TIMEOUT, TcpStream::connect(*address));
            match read_cancel(&mut pipe_reader, &mut cancel, attempt).await {
                Ok(stream) => {
                    connected = Some((stream, request.hosts[index].as_str()));
                    break;
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::UnexpectedEof
                            | io::ErrorKind::InvalidData
                            | io::ErrorKind::ConnectionAborted
                    ) =>
                {
                    return Err(error);
                }
                Err(_) if index + 1 < hosts.len() => continue,
                Err(error) => return Err(error),
            }
        }
        connected.ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotConnected, "Loopback target unavailable.")
        })?
    };

    let (mut sender, connection) = read_cancel(
        &mut pipe_reader,
        &mut cancel,
        with_deadline(
            HANDSHAKE_TIMEOUT,
            http1::handshake::<_, UpgradeBody>(TokioIo::new(upstream)),
        ),
    )
    .await?;
    let connection_task = AbortOnDrop(Some(tokio::spawn(async move {
        connection.with_upgrades().await
    })));
    let result: io::Result<()> = async {
        let mut response = read_cancel(
            &mut pipe_reader,
            &mut cancel,
            with_deadline(HANDSHAKE_TIMEOUT, sender.send_request(http_request)),
        )
        .await?;
        let status = response.status().as_u16();
        let response_headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_owned(),
                    value
                        .as_bytes()
                        .iter()
                        .map(|byte| char::from(*byte))
                        .collect(),
                )
            })
            .collect::<Vec<_>>();
        if status == StatusCode::SWITCHING_PROTOCOLS.as_u16() {
            let upgraded = read_cancel(
                &mut pipe_reader,
                &mut cancel,
                with_deadline(HANDSHAKE_TIMEOUT, hyper::upgrade::on(&mut response)),
            )
            .await?;
            write_reply(&mut pipe_writer, status, response_headers, selected_host).await?;
            let pipe = pipe_reader.unsplit(pipe_writer);
            write_raw_duplex(pipe, upgraded, &mut cancel).await?;
        } else {
            write_reply(&mut pipe_writer, status, response_headers, selected_host).await?;
            let body = response.into_body();
            read_cancel(
                &mut pipe_reader,
                &mut cancel,
                copy_body(body, &mut pipe_writer),
            )
            .await?;
        }
        Ok(())
    }
    .await;
    drop(sender);
    connection_task.close().await;
    result
}
