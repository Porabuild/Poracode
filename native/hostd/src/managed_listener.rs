//! The managed host owns the public sockets. A private authenticated stream
//! carries each connection to the remaining HTTP handlers. Peer identity is
//! authenticated before parsing any user-controlled HTTP bytes.
use aws_lc_rs::hmac;
mod compression;
pub(crate) mod file_media;
mod handshake;
mod http1;
mod ingress;
mod local_fin;
mod loopback;
mod probe;
mod resume;
mod sockets;
mod websocket;
pub(crate) mod ws;
use ingress::Ingress;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::Arc,
    thread,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpSocket, TcpStream},
    sync::oneshot,
    task::JoinSet,
    time::{sleep, timeout},
};
use tokio_rustls::TlsAcceptor;

#[derive(Default)]
pub struct Listeners(HashMap<String, Listener>);

struct Listener {
    resume: resume::Cursors,
    ingress: Option<Ingress>,
    sockets: sockets::Budget,
    ws: ws::Sessions,
    stop: Option<oneshot::Sender<()>>,
    finish: Option<oneshot::Sender<()>>,
    worker: Option<thread::JoinHandle<()>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LocalOwner {
    Control,
    Adoption,
}
impl LocalOwner {
    fn parse(value: Option<&Value>) -> Result<Option<Self>, String> {
        match value {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(value)) if value == "control" => Ok(Some(Self::Control)),
            Some(Value::String(value)) if value == "adoption" => Ok(Some(Self::Adoption)),
            _ => Err("Invalid local listener owner".into()),
        }
    }

    fn connection_limit(self) -> usize {
        match self {
            Self::Control => 8,
            Self::Adoption => 2,
        }
    }
}

fn validate_local_listener(
    owner: Option<LocalOwner>,
    host: &str,
    port: u16,
    tls: Option<&Value>,
    web_root: Option<&Value>,
    ingress: Option<&Value>,
) -> Result<(), String> {
    if owner.is_some()
        && (host != "127.0.0.1"
            || port != 0
            || tls.is_some_and(|value| !value.is_null())
            || web_root.is_some_and(|value| !value.is_null())
            || ingress.is_some_and(|value| !value.is_null()))
    {
        return Err("Invalid local listener configuration".into());
    }
    Ok(())
}
impl Drop for Listener {
    fn drop(&mut self) {
        self.stop.take();
        self.finish.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bind {
    application_protocol: u8,
    host: String,
    port: u16,
    pipe: String,
    secret: [u8; 32],
    tls: Option<Value>,
    plaintext_lan_acknowledged: bool,
    socket_limits: Option<sockets::Limits>,
}

impl Listeners {
    pub fn dispatch(&mut self, op: &str, params: &Value) -> Result<Value, String> {
        if op == "host.listener.probePort" {
            return probe::probe_port(params);
        }
        let id = params["id"]
            .as_str()
            .ok_or("Missing listener ID")?
            .to_owned();
        match op {
            "host.listener.bind" => {
                if self.0.contains_key(&id) {
                    return Err("Listener already bound".into());
                }
                let bind: Bind = serde_json::from_value(params.clone())
                    .map_err(|_| "Invalid native listener parameters")?;
                if bind.application_protocol != 1 {
                    return Err("Incompatible listener application protocol".into());
                }
                let local_owner = LocalOwner::parse(params.get("localOwner"))?;
                validate_local_listener(
                    local_owner,
                    &bind.host,
                    bind.port,
                    bind.tls.as_ref(),
                    params.get("webRoot"),
                    params.get("ingress"),
                )?;
                let socket_limits = bind
                    .socket_limits
                    .map(sockets::Limits::validate)
                    .transpose()?;
                let tls = bind
                    .tls
                    .as_ref()
                    .map(crate::managed_tls::acceptor)
                    .transpose()?;
                let host = bind
                    .host
                    .trim()
                    .trim_start_matches('[')
                    .trim_end_matches(']');
                let address = (host, bind.port)
                    .to_socket_addrs()
                    .map_err(|e| e.to_string())?
                    .next()
                    .ok_or("No listen address")?;
                let ip = address.ip().to_canonical();
                let tailnet =
                    matches!(ip, IpAddr::V4(v) if matches!(v.octets(), [100, 64..=127, _, _]));
                if tls.is_none()
                    && !bind.plaintext_lan_acknowledged
                    && !ip.is_loopback()
                    && !tailnet
                {
                    return Err("Refusing plaintext LAN exposure without acknowledgement".into());
                }
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .max_blocking_threads(4)
                    .enable_all()
                    .build()
                    .map_err(|e| e.to_string())?;
                let entered = runtime.enter();
                let socket = match listen(address) {
                    Ok(socket) => socket,
                    Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                        return Ok(json!({"code":"EADDRINUSE"}));
                    }
                    Err(e) => return Err(format!("Cannot bind {address}: {e}")),
                };
                let port = socket.local_addr().map_err(|e| e.to_string())?.port();
                // On Darwin an overlapping loopback bind can otherwise shadow a wildcard.
                let guard = if address.ip().is_unspecified() {
                    let local = if address.is_ipv4() {
                        IpAddr::from([127, 0, 0, 1])
                    } else {
                        IpAddr::from(std::net::Ipv6Addr::LOCALHOST)
                    };
                    listen(SocketAddr::new(local, port)).ok()
                } else {
                    None
                };
                drop(entered);
                let ingress = Ingress::open(&params["ingress"], port)?;
                let resume = resume::Cursors::new();
                let pairing_artifacts = params["webRoot"]
                    .as_str()
                    .map(|root| {
                        crate::managed_static::available_pairing_paths(std::path::Path::new(root))
                    })
                    .unwrap_or_default();
                let receipt = json!({
                    "applicationProtocol": 1,
                    "port": port,
                    "token": ingress.as_ref().map(Ingress::token),
                    "eventEpoch": resume.epoch,
                    "pairingArtifacts": pairing_artifacts,
                    "localOwner": local_owner.map(|owner| match owner { LocalOwner::Control => "control", LocalOwner::Adoption => "adoption" })
                });
                let bridge = Arc::new(Bridge {
                    pipe: bind.pipe,
                    key: hmac::Key::new(hmac::HMAC_SHA256, &bind.secret),
                    tls,
                    allow_half_close: params["cancelOnDisconnect"] != true,
                    web_root: params["webRoot"].as_str().map(str::to_owned),
                    asset_permits: Arc::new(tokio::sync::Semaphore::new(128)),
                    local_owner,
                });
                let (stop, stopped) = oneshot::channel();
                let (finish, finished) = oneshot::channel();
                let worker = thread::Builder::new()
                    .name("remote-listener".into())
                    .spawn(move || {
                        runtime.block_on(run(socket, guard, bridge, stopped, finished));
                    })
                    .map_err(|e| e.to_string())?;
                self.0.insert(
                    id,
                    Listener {
                        resume,
                        ingress,
                        sockets: sockets::Budget::new(socket_limits),
                        ws: ws::Sessions::default(),
                        stop: Some(stop),
                        finish: Some(finish),
                        worker: Some(worker),
                    },
                );
                Ok(receipt)
            }
            "host.listener.resume" => self
                .0
                .get_mut(&id)
                .filter(|listener| listener.stop.is_some() && listener.ingress.is_none())
                .ok_or("Event listener unavailable")?
                .resume
                .accept(params),
            "host.listener.admit" => self
                .0
                .get_mut(&id)
                .filter(|listener| listener.stop.is_some())
                .and_then(|listener| listener.ingress.as_mut())
                .ok_or("Listener is unavailable")?
                .admit(params),
            _ if op.starts_with("host.listener.ws.") => {
                let listener = self.0.get_mut(&id).ok_or("Listener is unavailable")?;
                if op == "host.listener.ws.open" {
                    let lease = params["leaseId"]
                        .as_str()
                        .ok_or("Missing lease")?
                        .parse::<uuid::Uuid>()
                        .map_err(|_| "Invalid lease")?;
                    let principal = params["principalId"].as_str().ok_or("Missing principal")?;
                    if listener.stop.is_none() || !listener.sockets.verifies(lease, principal) {
                        return Err("WebSocket admission is no longer valid".into());
                    }
                }
                listener.ws.dispatch(op, params)
            }
            "host.listener.reserveSocket" => {
                let principal = params["principalId"]
                    .as_str()
                    .ok_or("Missing socket principal")?;
                let lease = params["leaseId"]
                    .as_str()
                    .ok_or("Missing socket lease ID")?
                    .parse::<uuid::Uuid>()
                    .map_err(|_| "Invalid socket lease ID")?;
                self.0
                    .get_mut(&id)
                    .filter(|listener| listener.stop.is_some())
                    .ok_or("Listener is unavailable")?
                    .sockets
                    .reserve(principal, lease)
            }
            "host.listener.releaseSocket" => {
                let lease = params["leaseId"]
                    .as_str()
                    .ok_or("Missing socket lease ID")?
                    .parse::<uuid::Uuid>()
                    .map_err(|_| "Invalid socket lease ID")?;
                if let Some(listener) = self.0.get_mut(&id) {
                    listener.ws.release(lease);
                    listener.sockets.release(lease);
                }
                Ok(json!({"ok":true}))
            }
            "host.listener.stop" => {
                if let Some(listener) = self.0.get_mut(&id) {
                    listener.stop.take();
                }
                Ok(Value::Null)
            }
            "host.listener.close" => {
                self.0.remove(&id);
                Ok(Value::Null)
            }
            _ => Err("Unknown listener operation".into()),
        }
    }
}

fn listen(addr: SocketAddr) -> io::Result<TcpListener> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    #[cfg(unix)]
    socket.set_reuseaddr(true)?;
    socket.bind(addr)?;
    socket.listen(511)
}

struct Bridge {
    pipe: String,
    key: hmac::Key,
    tls: Option<TlsAcceptor>,
    web_root: Option<String>,
    allow_half_close: bool,
    asset_permits: Arc<tokio::sync::Semaphore>,
    local_owner: Option<LocalOwner>,
}

async fn run(
    primary: TcpListener,
    guard: Option<TcpListener>,
    bridge: Arc<Bridge>,
    mut stopped: oneshot::Receiver<()>,
    finished: oneshot::Receiver<()>,
) {
    let mut connections = JoinSet::new();
    loop {
        let connection_limit = bridge
            .local_owner
            .map_or(1024, LocalOwner::connection_limit);
        let can_accept = connections.len() < connection_limit;
        let accepted = tokio::select! {
            _ = &mut stopped => break,
            _ = connections.join_next(), if !connections.is_empty() => continue,
            result = primary.accept(), if can_accept || bridge.local_owner.is_some() => result,
            result = async {
                match &guard {
                    Some(socket) => socket.accept().await,
                    None => std::future::pending().await,
                }
            }, if can_accept || bridge.local_owner.is_some() => result,
        };
        let Ok((stream, peer)) = accepted else {
            sleep(Duration::from_millis(50)).await;
            continue;
        };
        if connections.len() >= connection_limit {
            drop(stream);
            continue;
        }
        let bridge = bridge.clone();
        connections.spawn(async move { bridge.serve(stream, peer).await });
    }
    drop(primary);
    drop(guard);
    // The handler side drains HTTP and WebSocket close frames before finish.
    // Flush any bytes still buffered in the local pipe, without letting a slow
    // reader or incomplete TLS handshake hold the profile lease indefinitely.
    let _ = finished.await;
    let _ = timeout(Duration::from_millis(100), async {
        while connections.join_next().await.is_some() {}
    })
    .await;
}

#[cfg(unix)]
async fn connect(path: &str) -> io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(path).await
}
#[cfg(windows)]
async fn connect(path: &str) -> io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    loop {
        match ClientOptions::new().open(path) {
            Err(e) if e.raw_os_error() == Some(231) => sleep(Duration::from_millis(10)).await,
            result => return result,
        }
    }
}

impl Bridge {
    async fn channel(&self, metadata: Value) -> io::Result<http1::Pipe> {
        timeout(Duration::from_secs(5), async {
            let mut pipe = connect(&self.pipe).await?;
            // Domain-separated proofs bind fresh nonces from both endpoints and
            // fixed-size, zero-padded metadata. Neither side transmits the key.
            let mut transcript = [0u8; 192];
            pipe.read_exact(&mut transcript[..32]).await?;
            getrandom::fill(&mut transcript[32..64])
                .map_err(|_| io::Error::other("nonce generation failed"))?;
            serde_json::to_writer(&mut &mut transcript[64..], &metadata)?;
            let mut proof = hmac::Context::with_key(&self.key);
            proof.update(b"peer");
            proof.update(&transcript);
            pipe.write_all(&transcript[32..]).await?;
            pipe.write_all(proof.sign().as_ref()).await?;
            let mut reply = [0; 32];
            pipe.read_exact(&mut reply).await?;
            hmac::verify(
                &self.key,
                &[b"bridge".as_slice(), &transcript].concat(),
                &reply,
            )
            .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, "Invalid bridge proof"))?;
            Ok::<_, io::Error>(pipe)
        })
        .await?
    }

    async fn serve(&self, stream: TcpStream, peer: SocketAddr) -> io::Result<()> {
        stream.set_nodelay(true)?;
        let local = stream.local_addr()?;
        if self.local_owner.is_some() {
            http1::validate_local_header(&stream).await?;
            return self
                .relay(local_fin::LocalStream::new(stream), peer, local)
                .await;
        }
        if let Some(tls) = &self.tls {
            let encrypted = timeout(Duration::from_secs(15), tls.accept(stream)).await??;
            self.relay(encrypted, peer, local).await
        } else {
            self.relay(stream, peer, local).await
        }
    }

    async fn relay(
        &self,
        stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
        peer: SocketAddr,
        local: SocketAddr,
    ) -> io::Result<()> {
        http1::serve(self, stream, peer, local).await
    }
}

/// Desktop browser and device ingress belongs to the Electron shell. Its
/// listeners must survive independent backend/profile restarts. The private
/// parent pipe is the lifetime lease. This mode never opens a profile.
pub fn serve_shell() -> io::Result<()> {
    use std::io::{BufRead, Read, Write};
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut listeners = Listeners::default();
    let mut proxy = loopback::Broker::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        if input.by_ref().take(16384).read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if line.last() != Some(&b'\n') {
            return Err(io::Error::other("invalid listener frame"));
        }
        let mut request: Value = serde_json::from_slice(&line)?;
        let id = request["id"]
            .as_u64()
            .ok_or_else(|| io::Error::other("invalid listener request"))?;
        let mut params = request
            .get_mut("params")
            .map(Value::take)
            .unwrap_or_default();
        let op = request["op"].as_str().unwrap_or_default();
        // Local service handlers use response cancellation to stop upstream
        // SSE streams and keepalive timers even when there is no next write.
        if op == "host.listener.bind" && params.is_object() && params["ingress"].is_null() {
            params["cancelOnDisconnect"] = Value::Bool(true);
        }
        let result = if op == "host.listener.bind"
            && (listeners.0.len() >= 8
                || !params["tls"].is_null()
                || !(params["host"] == "127.0.0.1"
                    || (params["host"] == "0.0.0.0" && params["port"] == 0)))
        {
            Err("Invalid shell listener".to_owned())
        } else if op.starts_with("host.loopback.") {
            proxy.dispatch(op, params)
        } else {
            listeners.dispatch(op, &params)
        };
        let response = match result {
            Ok(result) => json!({"id":id,"ok":true,"result":result}),
            Err(error) => json!({"id":id,"ok":false,"error":error}),
        };
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

#[cfg(test)]
mod local_owner_tests {
    use super::{LocalOwner, validate_local_listener};
    use serde_json::json;

    #[test]
    fn local_owner_limits_and_binding_constraints_are_exact() {
        assert_eq!(LocalOwner::Control.connection_limit(), 8);
        assert_eq!(LocalOwner::Adoption.connection_limit(), 2);
        assert!(
            validate_local_listener(Some(LocalOwner::Control), "127.0.0.1", 0, None, None, None)
                .is_ok()
        );
        assert!(
            validate_local_listener(
                Some(LocalOwner::Adoption),
                "127.0.0.1",
                0,
                Some(&json!(null)),
                Some(&json!(null)),
                Some(&json!(null))
            )
            .is_ok()
        );
        assert!(
            validate_local_listener(Some(LocalOwner::Control), "localhost", 0, None, None, None)
                .is_err()
        );
        assert!(
            validate_local_listener(
                Some(LocalOwner::Control),
                "127.0.0.1",
                1234,
                None,
                None,
                None
            )
            .is_err()
        );
        assert!(
            validate_local_listener(
                Some(LocalOwner::Control),
                "127.0.0.1",
                0,
                Some(&json!({})),
                None,
                None
            )
            .is_err()
        );
        assert!(
            validate_local_listener(
                Some(LocalOwner::Control),
                "127.0.0.1",
                0,
                None,
                Some(&json!("/web")),
                None
            )
            .is_err()
        );
        assert!(
            validate_local_listener(
                Some(LocalOwner::Control),
                "127.0.0.1",
                0,
                None,
                None,
                Some(&json!({}))
            )
            .is_err()
        );
        assert!(
            validate_local_listener(None, "0.0.0.0", 8888, None, Some(&json!("/web")), None)
                .is_ok()
        );
    }

    #[test]
    fn unknown_local_owner_is_rejected() {
        assert!(LocalOwner::parse(Some(&json!("other"))).is_err());
        assert!(LocalOwner::parse(None).is_ok_and(|owner| owner.is_none()));
    }
}
