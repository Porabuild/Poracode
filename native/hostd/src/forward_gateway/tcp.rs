//! Authenticated raw TCP forwarding for remote port forwards.
//!
//! The first LF-terminated line is a one-use ticket or bearer credential. No
//! target connection is made until the coordinator approves it; bytes read
//! after the LF are replayed only after approval and before either copy loop.

use std::{
    future::Future,
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, copy},
    net::{TcpListener, TcpStream, lookup_host},
    sync::{Semaphore, watch},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use uuid::Uuid;

const MAX_AUTH_LINE_BYTES: usize = 512;
const DEFAULT_MAX_CONNECTIONS: usize = 128;

pub(crate) type Authorization = Arc<
    dyn Fn(String, String) -> Pin<Box<dyn Future<Output = bool> + Send + 'static>> + Send + Sync,
>;

/// One listening TCP forward. Dropping the handle also signals shutdown; the
/// coordinator should call [`TcpForward::stop`] to wait for all sockets/tasks.
pub(crate) struct TcpForward {
    pub(crate) listen_port: u16,
    /// Loopback family shadowed by a successful mirrored bind; `None` for an
    /// ephemeral fallback or a bind host that does not shadow loopback.
    pub(crate) shadowed_loopback: Option<&'static str>,
    shutdown: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl TcpForward {
    pub(crate) async fn stop(mut self) {
        let _ = self.shutdown.send(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for TcpForward {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

/// Bind a listener that mirrors `target_port` where possible, then falls back
/// to an ephemeral port. Only loopback is ever dialed on the target side.
/// The callback receives `(nonce, credential)`; its nonce lets the stdio
/// coordinator pair an approval with exactly one pending connection.
pub(crate) async fn start_forward(
    bind_host: &str,
    target_port: u16,
    max_connections: usize,
    auth_timeout: Duration,
    authorize: Authorization,
) -> io::Result<TcpForward> {
    let mirrored_addr = resolve_bind_address(bind_host, target_port).await?;
    let mirrored_shadow = shadowed_loopback(mirrored_addr.ip());
    let (listener, shadowed_loopback) = match TcpListener::bind(mirrored_addr).await {
        Ok(listener) => (listener, mirrored_shadow),
        Err(_) => {
            let fallback = resolve_bind_address(bind_host, 0).await?;
            (TcpListener::bind(fallback).await?, None)
        }
    };
    let listen_port = listener.local_addr()?.port();
    let (shutdown, shutdown_rx) = watch::channel(false);
    let connection_cap = max_connections.clamp(1, DEFAULT_MAX_CONNECTIONS);
    let task = tokio::spawn(serve(
        listener,
        shutdown_rx,
        target_port,
        shadowed_loopback,
        connection_cap,
        auth_timeout,
        authorize,
    ));
    Ok(TcpForward {
        listen_port,
        shadowed_loopback: shadowed_loopback.map(loopback_name),
        shutdown,
        task: Some(task),
    })
}

async fn resolve_bind_address(host: &str, port: u16) -> io::Result<SocketAddr> {
    lookup_host((host, port))
        .await?
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::AddrNotAvailable, "bind host did not resolve"))
}

async fn serve(
    listener: TcpListener,
    mut shutdown: watch::Receiver<bool>,
    target_port: u16,
    shadowed_loopback: Option<IpAddr>,
    max_connections: usize,
    auth_timeout: Duration,
    authorize: Authorization,
) {
    let permits = Arc::new(Semaphore::new(max_connections));
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() { break; }
            }
            accepted = listener.accept() => {
                let Ok((inbound, _peer)) = accepted else { continue; };
                let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                    drop(inbound);
                    continue;
                };
                let connection_shutdown = shutdown.clone();
                let authorize = Arc::clone(&authorize);
                connections.spawn(async move {
                    let _permit = permit;
                    let _ = serve_connection(
                        inbound,
                        connection_shutdown,
                        target_port,
                        shadowed_loopback,
                        auth_timeout,
                        authorize,
                    ).await;
                });
            }
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
        }
    }
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

async fn serve_connection(
    mut inbound: TcpStream,
    mut shutdown: watch::Receiver<bool>,
    target_port: u16,
    shadowed_loopback: Option<IpAddr>,
    auth_timeout: Duration,
    authorize: Authorization,
) -> io::Result<()> {
    let (credential, early_data) = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown) => return Ok(()),
        result = timeout(auth_timeout, read_auth_line(&mut inbound)) => match result {
            Ok(result) => result?,
            Err(_) => return Ok(()),
        },
    };

    let nonce = Uuid::new_v4().to_string();
    let approved = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown) => return Ok(()),
        result = timeout(auth_timeout, authorize(nonce, credential)) => result.unwrap_or(false),
    };
    if !approved {
        return Ok(());
    }

    let mut outbound = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown) => return Ok(()),
        result = connect_loopback(target_port, shadowed_loopback) => result?,
    };
    // Send bytes already received after the approval line first, preserving
    // the client's original stream order before either direction is relayed.
    if !early_data.is_empty() {
        tokio::select! {
            _ = wait_for_shutdown(&mut shutdown) => return Ok(()),
            result = outbound.write_all(&early_data) => result?,
        }
    }
    relay_until_either_leg_closes(inbound, outbound, shutdown).await;
    Ok(())
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() || shutdown.changed().await.is_err() {
            return;
        }
    }
}

async fn read_auth_line(stream: &mut TcpStream) -> io::Result<(String, Vec<u8>)> {
    let mut buffered = Vec::with_capacity(MAX_AUTH_LINE_BYTES + 256);
    let mut chunk = [0_u8; 1024];
    loop {
        let count = stream.read(&mut chunk).await?;
        if count == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "missing auth line",
            ));
        }
        if let Some(newline) = chunk[..count].iter().position(|byte| *byte == b'\n') {
            if buffered.len() + newline > MAX_AUTH_LINE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "auth line too long",
                ));
            }
            buffered.extend_from_slice(&chunk[..newline]);
            let line = std::str::from_utf8(&buffered)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "auth line is not UTF-8"))?
                .trim();
            let credential = match line.get(..6) {
                Some(prefix) if prefix.eq_ignore_ascii_case("Bearer") => {
                    let remainder = &line[6..];
                    if remainder.chars().next().is_some_and(char::is_whitespace) {
                        remainder.trim_start()
                    } else {
                        line
                    }
                }
                _ => line,
            }
            .trim();
            if credential.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "empty auth line",
                ));
            }
            return Ok((credential.to_owned(), chunk[newline + 1..count].to_vec()));
        }
        buffered.extend_from_slice(&chunk[..count]);
        if buffered.len() > MAX_AUTH_LINE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "auth line too long",
            ));
        }
    }
}

async fn connect_loopback(target_port: u16, exclude: Option<IpAddr>) -> io::Result<TcpStream> {
    let candidates = [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ];
    let mut last_error = None;
    for host in candidates {
        if Some(host) == exclude {
            continue;
        }
        match TcpStream::connect(SocketAddr::new(host, target_port)).await {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error.unwrap_or_else(|| {
        io::Error::new(
            io::ErrorKind::AddrNotAvailable,
            "all loopback targets excluded",
        )
    }))
}

async fn relay_until_either_leg_closes(
    mut inbound: TcpStream,
    mut outbound: TcpStream,
    mut shutdown: watch::Receiver<bool>,
) {
    let (mut inbound_read, mut inbound_write) = inbound.split();
    let (mut outbound_read, mut outbound_write) = outbound.split();
    let inbound_to_outbound = copy(&mut inbound_read, &mut outbound_write);
    tokio::pin!(inbound_to_outbound);
    let outbound_to_inbound = copy(&mut outbound_read, &mut inbound_write);
    tokio::pin!(outbound_to_inbound);
    tokio::select! {
        _ = wait_for_shutdown(&mut shutdown) => {}
        _ = &mut inbound_to_outbound => {}
        _ = &mut outbound_to_inbound => {}
    }
}

fn shadowed_loopback(bind_ip: IpAddr) -> Option<IpAddr> {
    match bind_ip {
        IpAddr::V4(ip) if ip == Ipv4Addr::LOCALHOST || ip.is_unspecified() => {
            Some(IpAddr::V4(Ipv4Addr::LOCALHOST))
        }
        IpAddr::V6(ip) if ip == Ipv6Addr::LOCALHOST || ip.is_unspecified() => {
            Some(IpAddr::V6(Ipv6Addr::LOCALHOST))
        }
        _ => None,
    }
}

fn loopback_name(ip: IpAddr) -> &'static str {
    match ip {
        IpAddr::V4(_) => "127.0.0.1",
        IpAddr::V6(_) => "::1",
    }
}

#[cfg(test)]
// Tests use `expect` for setup failures so they report the failing fixture step.
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::sleep,
    };

    fn approved(expected: &'static str) -> Authorization {
        Arc::new(move |_nonce, credential| Box::pin(async move { credential == expected }))
    }

    async fn start(
        bind_host: &str,
        target_port: u16,
        auth_timeout: Duration,
        authorize: Authorization,
    ) -> TcpForward {
        start_forward(bind_host, target_port, 8, auth_timeout, authorize)
            .await
            .expect("start forward")
    }

    #[tokio::test]
    async fn approved_connection_replays_early_payload_and_relays_both_ways() {
        let target = TcpListener::bind("127.0.0.1:0").await.expect("target bind");
        let target_port = target.local_addr().unwrap().port();
        let target_task = tokio::spawn(async move {
            let (mut socket, _) = target.accept().await.expect("target accept");
            let mut received = [0_u8; 4];
            socket
                .read_exact(&mut received)
                .await
                .expect("read payload");
            assert_eq!(&received, b"ping");
            socket.write_all(b"pong").await.expect("write response");
            sleep(Duration::from_millis(30)).await;
        });
        let forward = start(
            "127.0.0.1",
            target_port,
            Duration::from_secs(1),
            approved("ticket"),
        )
        .await;
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, forward.listen_port))
            .await
            .expect("connect forward");
        client
            .write_all(b"ticket\nping")
            .await
            .expect("send auth and early bytes");
        let mut response = [0_u8; 4];
        client
            .read_exact(&mut response)
            .await
            .expect("read response");
        assert_eq!(&response, b"pong");
        forward.stop().await;
        target_task.await.expect("target task");
    }

    #[tokio::test]
    async fn denied_auth_never_connects_to_target() {
        let target = TcpListener::bind("127.0.0.1:0").await.expect("target bind");
        let target_port = target.local_addr().unwrap().port();
        let forward = start(
            "127.0.0.1",
            target_port,
            Duration::from_secs(1),
            approved("different-ticket"),
        )
        .await;
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, forward.listen_port))
            .await
            .expect("connect forward");
        client
            .write_all(b"bad-ticket\n")
            .await
            .expect("send credential");
        let mut byte = [0_u8; 1];
        assert_eq!(client.read(&mut byte).await.expect("closed client"), 0);
        assert!(
            timeout(Duration::from_millis(40), target.accept())
                .await
                .is_err()
        );
        forward.stop().await;
    }

    #[tokio::test]
    async fn concurrent_connections_are_capped() {
        let target = TcpListener::bind("127.0.0.1:0").await.expect("target bind");
        let target_port = target.local_addr().unwrap().port();
        let forward = start_forward(
            "127.0.0.1",
            target_port,
            1,
            Duration::from_secs(2),
            approved("ticket"),
        )
        .await
        .expect("start capped forward");
        let _first = TcpStream::connect((Ipv4Addr::LOCALHOST, forward.listen_port))
            .await
            .expect("connect first client");
        sleep(Duration::from_millis(20)).await;
        let mut second = TcpStream::connect((Ipv4Addr::LOCALHOST, forward.listen_port))
            .await
            .expect("connect second client");
        let mut byte = [0_u8; 1];
        assert_eq!(
            second
                .read(&mut byte)
                .await
                .expect("excess connection closes"),
            0
        );
        forward.stop().await;
    }

    #[tokio::test]
    async fn silent_or_oversized_auth_is_closed_without_target_dial() {
        let target = TcpListener::bind("127.0.0.1:0").await.expect("target bind");
        let target_port = target.local_addr().unwrap().port();
        let forward = start(
            "127.0.0.1",
            target_port,
            Duration::from_millis(50),
            approved("ticket"),
        )
        .await;
        let mut silent = TcpStream::connect((Ipv4Addr::LOCALHOST, forward.listen_port))
            .await
            .expect("connect silent client");
        let mut byte = [0_u8; 1];
        assert_eq!(
            silent.read(&mut byte).await.expect("timeout closes socket"),
            0
        );

        let mut oversized = TcpStream::connect((Ipv4Addr::LOCALHOST, forward.listen_port))
            .await
            .expect("connect oversized client");
        oversized
            .write_all(&vec![b'x'; MAX_AUTH_LINE_BYTES + 1])
            .await
            .expect("send oversized line");
        assert_eq!(
            oversized
                .read(&mut byte)
                .await
                .expect("oversize closes socket"),
            0
        );
        assert!(
            timeout(Duration::from_millis(40), target.accept())
                .await
                .is_err()
        );
        forward.stop().await;
    }

    #[tokio::test]
    async fn occupied_mirrored_port_falls_back_to_ephemeral_without_shadow() {
        let target = TcpListener::bind("127.0.0.1:0").await.expect("target bind");
        let target_port = target.local_addr().unwrap().port();
        assert!(
            connect_loopback(target_port, Some(IpAddr::V4(Ipv4Addr::LOCALHOST)))
                .await
                .is_err()
        );
        let forward = start(
            "127.0.0.1",
            target_port,
            Duration::from_secs(1),
            approved("ticket"),
        )
        .await;
        assert_ne!(forward.listen_port, target_port);
        assert_eq!(forward.shadowed_loopback, None);
        forward.stop().await;
    }

    #[tokio::test]
    async fn bind_host_shadow_rules_match_loopback_and_wildcards_only() {
        assert_eq!(
            shadowed_loopback("127.0.0.1".parse().unwrap()),
            Some(IpAddr::V4(Ipv4Addr::LOCALHOST))
        );
        assert_eq!(
            shadowed_loopback("0.0.0.0".parse().unwrap()),
            Some(IpAddr::V4(Ipv4Addr::LOCALHOST))
        );
        assert_eq!(
            shadowed_loopback("::1".parse().unwrap()),
            Some(IpAddr::V6(Ipv6Addr::LOCALHOST))
        );
        assert_eq!(
            shadowed_loopback("::".parse().unwrap()),
            Some(IpAddr::V6(Ipv6Addr::LOCALHOST))
        );
        assert_eq!(shadowed_loopback("192.168.1.5".parse().unwrap()), None);
    }
}
