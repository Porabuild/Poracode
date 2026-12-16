//! Private outbound HTTP and upgrade streams. The shell control pipe only
//! carries short lifetime operations. Each exchange uses an authenticated
//! duplex pipe so a slow upload or SSE stream never stalls control traffic.
use super::{connect, http1};
use aws_lc_rs::hmac;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, io, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    runtime::{Builder, Runtime},
    sync::oneshot,
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

mod http;
mod upgrade;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    method: String,
    path: String,
    headers: HashMap<String, Vec<String>>,
    hosts: Vec<String>,
    port: u16,
    upgrade: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Open {
    id: String,
    channel: String,
    secret: String,
    pipe: String,
    max_sockets: usize,
    max_free_sockets: usize,
    timeout: u64,
}

struct StreamEntry {
    cancel: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

struct Owner {
    pool: Arc<http::Pool>,
    streams: HashMap<Uuid, StreamEntry>,
}
impl Drop for Owner {
    fn drop(&mut self) {
        for (_, mut entry) in self.streams.drain() {
            if let Some(cancel) = entry.cancel.take() {
                let _ = cancel.send(());
            }
            entry.task.abort();
        }
    }
}

#[derive(Default)]
pub(super) struct Broker {
    owners: HashMap<Uuid, Owner>,
    runtime: Option<Runtime>,
}

fn uuid(value: &Value) -> Result<Uuid, String> {
    value
        .as_str()
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| "Invalid loopback identifier".to_owned())
}

impl Broker {
    pub(super) fn dispatch(&mut self, op: &str, params: Value) -> Result<Value, String> {
        let id = uuid(&params["id"])?;
        match op {
            "host.loopback.close" => {
                if let Some(mut owner) = self.owners.remove(&id) {
                    let entries: Vec<_> = owner.streams.drain().map(|(_, entry)| entry).collect();
                    let pool = owner.pool.clone();
                    if let Some(runtime) = &self.runtime {
                        runtime.block_on(async move {
                            for mut entry in entries {
                                if let Some(cancel) = entry.cancel.take() {
                                    let _ = cancel.send(());
                                }
                                let _ = entry.task.await;
                            }
                            pool.close().await;
                        });
                    }
                }
                Ok(json!({"closed":true}))
            }
            "host.loopback.cancel" => {
                let channel = uuid(&params["channel"])?;
                if let Some(mut entry) = self
                    .owners
                    .get_mut(&id)
                    .and_then(|o| o.streams.remove(&channel))
                {
                    // Signal graceful stream cancellation and wait until the
                    // stream task has awaited upstream driver teardown before
                    // acknowledging cancellation.
                    if let Some(cancel) = entry.cancel.take() {
                        let _ = cancel.send(());
                    }
                    if let Some(runtime) = &self.runtime {
                        let _ = runtime.block_on(entry.task);
                    }
                }
                Ok(json!({"cancelled":true}))
            }
            "host.loopback.open" => {
                let channel = uuid(&params["channel"])?;
                let open: Open =
                    serde_json::from_value(params).map_err(|_| "Invalid loopback parameters")?;
                if open.id != id.to_string()
                    || open.channel != channel.to_string()
                    || open.pipe.is_empty()
                    || open.pipe.len() > 1024
                    || !(1..=1024).contains(&open.max_sockets)
                    || open.max_free_sockets > 256
                    || open.timeout > 60_000
                {
                    return Err("Invalid loopback limits".into());
                }
                let secret = URL_SAFE_NO_PAD
                    .decode(&open.secret)
                    .ok()
                    .filter(|s| s.len() == 32)
                    .ok_or("Invalid channel key")?;
                if self.owners.len() >= 1024 && !self.owners.contains_key(&id) {
                    return Err("Too many loopback owners".into());
                }
                if self.runtime.is_none() {
                    self.runtime = Some(
                        Builder::new_multi_thread()
                            .worker_threads(1)
                            .enable_all()
                            .build()
                            .map_err(|_| "Cannot start loopback runtime")?,
                    );
                }
                let runtime = self.runtime.as_ref().ok_or("Missing loopback runtime")?;
                let _guard = runtime.enter();
                let owner = self.owners.entry(id).or_insert_with(|| Owner {
                    pool: Arc::new(http::Pool::new(
                        open.max_sockets,
                        open.max_free_sockets,
                        Duration::from_millis(open.timeout),
                    )),
                    streams: HashMap::new(),
                });
                owner.streams.retain(|_, entry| !entry.task.is_finished());
                if owner.streams.len() >= 1024 || owner.streams.contains_key(&channel) {
                    return Err("Loopback stream capacity exceeded".into());
                }
                let pool = owner.pool.clone();
                let (cancel_tx, mut cancel_rx) = oneshot::channel();
                owner.streams.insert(
                    channel,
                    StreamEntry {
                        cancel: Some(cancel_tx),
                        task: runtime.spawn(async move {
                            let auth = tokio::select! {
                                biased;
                                _ = &mut cancel_rx => return,
                                result = timeout(Duration::from_secs(10), authenticate(open, &secret)) => result,
                            };
                            let Ok(Ok((pipe, request))) = auth else {
                                return;
                            };
                            if request.upgrade {
                                let _ = upgrade::serve(pipe, request, cancel_rx).await;
                            } else {
                                let _ = http::serve(pipe, pool, request, cancel_rx).await;
                            }
                        }),
                    },
                );
                Ok(json!({"accepted":true}))
            }
            _ => Err("Unknown loopback operation".into()),
        }
    }
}

async fn authenticate(open: Open, secret: &[u8]) -> io::Result<(http1::Pipe, Request)> {
    let mut pipe = connect(&open.pipe).await?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    pipe.write_all(hmac::sign(&key, open.channel.as_bytes()).as_ref())
        .await?;
    let mut proof = [0; 32];
    pipe.read_exact(&mut proof).await?;
    hmac::verify(&key, format!("accept:{}", open.channel).as_bytes(), &proof)
        .map_err(|_| io::ErrorKind::PermissionDenied)?;
    let length = pipe.read_u32().await? as usize;
    if !(1..=128 * 1024).contains(&length) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut head = vec![0; length];
    pipe.read_exact(&mut head).await?;
    Ok((pipe, parse_request(&head)?))
}

fn parse_request(head: &[u8]) -> io::Result<Request> {
    let request: Request = serde_json::from_slice(head)?;
    if request.port == 0
        || !(1..=2).contains(&request.hosts.len())
        || request
            .hosts
            .iter()
            .any(|h| !matches!(h.as_str(), "127.0.0.1" | "::1"))
        || !request.path.starts_with('/')
        || request.path.contains('#')
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_literal_loopback_targets_and_origin_form_are_allowed() -> serde_json::Result<()> {
        let mut request = json!({"method":"GET","path":"/?q=x","headers":{},"hosts":["::1","127.0.0.1"],"port":1234,"upgrade":false});
        assert!(parse_request(&serde_json::to_vec(&request)?).is_ok());
        for (name, value) in [
            ("hosts", json!([])),
            ("hosts", json!(["localhost"])),
            ("hosts", json!(["127.0.0.1", "192.0.2.1"])),
            ("path", json!("http://example.invalid/")),
            ("path", json!("/#foo")),
            ("port", json!(0)),
            ("port", json!(65536)),
        ] {
            let old = request[name].take();
            request[name] = value;
            assert!(parse_request(&serde_json::to_vec(&request)?).is_err());
            request[name] = old;
        }
        Ok(())
    }

    #[test]
    fn invalid_limits_cannot_start_a_worker() {
        let mut proxy = Broker::default();
        let params = json!({"id":Uuid::new_v4().to_string(),"channel":Uuid::new_v4().to_string(),"pipe":"unused","secret":URL_SAFE_NO_PAD.encode([0u8;32]),"maxSockets":1025,"maxFreeSockets":1,"timeout":5000});
        assert!(proxy.dispatch("host.loopback.open", params).is_err());
        assert!(proxy.runtime.is_none() && proxy.owners.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn private_channel_requires_reverse_proof_and_obeys_owner_close()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::{
            io::{Read, Write},
            os::unix::net::UnixListener,
        };
        let mut proxy = Broker::default();
        let root = tempfile::tempdir_in("/tmp")?;
        let path = root.path().join("sock");
        let listener = UnixListener::bind(&path)?;
        listener.set_nonblocking(true)?;
        let id = Uuid::new_v4().to_string();
        let key = hmac::Key::new(hmac::HMAC_SHA256, &[9u8; 32]);
        for refuse in [true, false] {
            let channel = Uuid::new_v4().to_string();
            proxy.dispatch("host.loopback.open",json!({"id":id,"channel":channel,"pipe":path,"secret":URL_SAFE_NO_PAD.encode([9u8;32]),"maxSockets":1,"maxFreeSockets":1,"timeout":5000}))?;
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            let (mut socket, _) = loop {
                match listener.accept() {
                    Ok(pair) => break pair,
                    Err(e)
                        if e.kind() == io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(2))
                    }
                    Err(e) => return Err(e.into()),
                }
            };
            socket.set_nonblocking(false)?;
            socket.set_read_timeout(Some(Duration::from_secs(2)))?;
            let mut proof = [0; 32];
            socket.read_exact(&mut proof)?;
            assert!(hmac::verify(&key, channel.as_bytes(), &proof).is_ok());
            if refuse {
                socket.write_all(&proof)?;
            } else {
                socket
                    .write_all(hmac::sign(&key, format!("accept:{channel}").as_bytes()).as_ref())?;
                proxy.dispatch("host.loopback.close", json!({"id":id}))?;
            }
            match socket.read(&mut proof) {
                Ok(0) => {}
                Err(e) if e.kind() == io::ErrorKind::ConnectionReset => {}
                result => return Err(format!("channel not retired: {result:?}").into()),
            }
        }
        assert!(proxy.owners.is_empty());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn cancel_joins_active_upstream_driver_before_acknowledging()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            os::unix::net::UnixListener,
        };
        let mut proxy = Broker::default();
        let root = tempfile::tempdir_in("/tmp")?;
        let pipe_path = root.path().join("sock");
        let pipe_listener = UnixListener::bind(&pipe_path)?;
        pipe_listener.set_nonblocking(true)?;
        let upstream_listener = TcpListener::bind("127.0.0.1:0")?;
        let upstream_port = upstream_listener.local_addr()?.port();
        let id = Uuid::new_v4().to_string();
        let channel = Uuid::new_v4().to_string();
        let secret = [7u8; 32];
        let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);

        proxy.dispatch(
            "host.loopback.open",
            json!({
                "id": id,
                "channel": channel,
                "pipe": pipe_path,
                "secret": URL_SAFE_NO_PAD.encode(secret),
                "maxSockets": 4,
                "maxFreeSockets": 0,
                "timeout": 5000
            }),
        )?;

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let (mut pipe, _) = loop {
            match pipe_listener.accept() {
                Ok(pair) => break pair,
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        && std::time::Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Err(e) => return Err(e.into()),
            }
        };
        pipe.set_nonblocking(false)?;
        pipe.set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut proof = [0; 32];
        pipe.read_exact(&mut proof)?;
        assert!(hmac::verify(&key, channel.as_bytes(), &proof).is_ok());
        pipe.write_all(hmac::sign(&key, format!("accept:{channel}").as_bytes()).as_ref())?;
        let req = serde_json::to_vec(&json!({
            "method": "GET",
            "path": "/held",
            "headers": {"host": [format!("127.0.0.1:{upstream_port}")]},
            "hosts": ["127.0.0.1"],
            "port": upstream_port,
            "upgrade": false
        }))?;
        pipe.write_all(&(req.len() as u32).to_be_bytes())?;
        pipe.write_all(&req)?;
        pipe.write_all(&0u32.to_be_bytes())?;
        pipe.flush()?;

        let (mut upstream_stream, _) = upstream_listener.accept()?;
        upstream_stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut req_buf = [0u8; 256];
        let _ = upstream_stream.read(&mut req_buf)?;
        upstream_stream
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nheld\r\n")?;
        upstream_stream.flush()?;

        // Read the response head and first chunk so the Hyper driver is live.
        let mut len_buf = [0u8; 4];
        pipe.read_exact(&mut len_buf)?;
        let head_len = u32::from_be_bytes(len_buf) as usize;
        pipe.read_exact(&mut vec![0u8; head_len])?;
        pipe.read_exact(&mut len_buf)?;
        let chunk_len = u32::from_be_bytes(len_buf) as usize;
        pipe.read_exact(&mut vec![0u8; chunk_len])?;

        proxy.dispatch(
            "host.loopback.cancel",
            json!({"id": id, "channel": channel}),
        )?;

        // By the time cancel acknowledges, the upstream TcpStream has received EOF.
        let mut eof_buf = [0u8; 16];
        match upstream_stream.read(&mut eof_buf) {
            Ok(0) => {}
            Err(e) if e.kind() == io::ErrorKind::ConnectionReset => {}
            other => {
                return Err(
                    format!("upstream socket remained open after cancel: {other:?}").into(),
                );
            }
        }
        proxy.dispatch("host.loopback.close", json!({"id": id}))?;
        Ok(())
    }
}
