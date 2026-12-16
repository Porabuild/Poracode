//! Generation-scoped IPC. Ordinary frames stream unchanged. The private
//! request frame kind is accepted only from the authenticated supervisor.

use aws_lc_rs::{
    constant_time::verify_slices_are_equal,
    digest::{SHA256, digest},
};
use poracode_framing::{FRAME_HEADER_BYTES, FRAME_KIND_JSON, FrameLimit, encode_json_frame};
use serde_json::{Value, json};
use std::io;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore, mpsc};
use tokio::task::JoinSet;

const NATIVE_REQUEST: u8 = 0x53;
const REQUEST_CONCURRENCY: usize = 4;
type Request = (Vec<u8>, OwnedSemaphorePermit);

const PROTOCOL_VERSION: u32 = 1;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const FRAME_LIMIT: FrameLimit = FrameLimit::new(MAX_FRAME_BYTES);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MIN_TOKEN_BYTES: usize = 32;

pub(super) async fn run(
    mut host: impl AsyncRead + AsyncWrite + Unpin,
    mut supervisor: impl AsyncRead + AsyncWrite + Unpin,
    host_token: &str,
    supervisor_token: &str,
) -> io::Result<()> {
    validate_tokens(host_token, supervisor_token)?;
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        tokio::try_join!(
            handshake_peer(&mut host, "host", "supervisor", host_token),
            handshake_peer(&mut supervisor, "supervisor", "host", supervisor_token),
        )?;
        Ok::<(), io::Error>(())
    })
    .await
    .map_err(|_| {
        io::Error::new(
            io::ErrorKind::TimedOut,
            "managed supervisor handshake timed out",
        )
    })??;

    // A writer is locked for a complete frame, never while waiting for the
    // next header. This prevents interleaving host traffic and private replies.
    let (host_reader, host_writer) = tokio::io::split(host);
    let (supervisor_reader, supervisor_writer) = tokio::io::split(supervisor);
    let supervisor_writer = Mutex::new(supervisor_writer);
    let host_writer = Mutex::new(host_writer);
    let (tx, rx) = mpsc::channel(REQUEST_CONCURRENCY);
    tokio::select! {
        result = relay_frames(supervisor_reader, &host_writer, Some(tx)) => result,
        result = relay_frames(host_reader, &supervisor_writer, None) => result,
        result = serve_requests(rx, &supervisor_writer) => result,
    }
}

// Read-only operations run off the relay thread. Both the queue and the reply
// writers belong exclusively to this handshake. A late result can never be
// delivered to a replacement supervisor after either peer closes.
async fn serve_requests<W: AsyncWrite + Unpin>(
    mut requests: mpsc::Receiver<Request>,
    writer: &Mutex<W>,
) -> io::Result<()> {
    // Dropping a JoinSet cannot interrupt running blocking jobs. Closing
    // this sender also cancels network I/O when the relay generation ends.
    // Keep the sender alive for exactly this relay generation. Blocking jobs
    // hold receivers and can reject late admission or cancel cancellable I/O
    // when either authenticated peer closes and this future is dropped.
    let (lifetime, _) = tokio::sync::watch::channel(());
    let mut jobs = JoinSet::<io::Result<Vec<u8>>>::new();
    loop {
        tokio::select! {
            Some((bytes, budget)) = requests.recv(), if jobs.len() < REQUEST_CONCURRENCY => {
                let closed = lifetime.subscribe();
                jobs.spawn_blocking(move || {
                    let reply = super::requests::execute_in_generation(&bytes,closed)?;
                    drop(bytes);
                    drop(budget);
                    encode_json_frame(FRAME_LIMIT,&serde_json::to_vec(&reply).map_err(invalid_data)?)
                        .map_err(invalid_data)
                });
            }
            Some(result) = jobs.join_next(), if !jobs.is_empty() => {
                let frame = result.map_err(io::Error::other)??;
                let mut out = writer.lock().await;
                out.write_all(&frame).await?;
                out.flush().await?;
            }
            else => return Ok(()),
        }
    }
}

fn validate_tokens(host: &str, supervisor: &str) -> io::Result<()> {
    if host.len() < MIN_TOKEN_BYTES || supervisor.len() < MIN_TOKEN_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "managed supervisor tokens must contain at least 32 bytes",
        ));
    }
    if token_matches(host, supervisor) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "managed supervisor tokens must be unique",
        ));
    }
    Ok(())
}

fn token_matches(expected: &str, presented: &str) -> bool {
    let expected = digest(&SHA256, expected.as_bytes());
    let presented = digest(&SHA256, presented.as_bytes());
    verify_slices_are_equal(expected.as_ref(), presented.as_ref()).is_ok()
}

async fn handshake_peer<S>(
    mut stream: S,
    peer_role: &'static str,
    relay_role: &'static str,
    expected_token: &str,
) -> io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let hello = encode_json_frame(
        FRAME_LIMIT,
        &serde_json::to_vec(&json!({
            "kind": "hello",
            "protocolVersion": PROTOCOL_VERSION,
            "role": relay_role,
        }))
        .map_err(invalid_data)?,
    )
    .map_err(invalid_data)?;
    stream.write_all(&hello).await?;

    let Some(frame) = read_frame(&mut stream).await? else {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "peer closed before framed IPC hello",
        ));
    };
    let hello: Value = serde_json::from_slice(&frame).map_err(invalid_data)?;
    if hello.get("kind").and_then(Value::as_str) != Some("hello")
        || hello.get("protocolVersion").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION))
        || hello.get("role").and_then(Value::as_str) != Some(peer_role)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "managed supervisor hello was refused",
        ));
    }
    let presented = hello.get("token").and_then(Value::as_str).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "managed supervisor token is missing",
        )
    })?;
    if presented.len() < MIN_TOKEN_BYTES || !token_matches(expected_token, presented) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "managed supervisor token was refused",
        ));
    }
    Ok(())
}

async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let Some((_, length)) = read_header(reader, false).await? else {
        return Ok(None);
    };
    let length = length as usize;
    if length > 4096 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "oversized supervisor hello",
        ));
    }
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body).await?;
    Ok(Some(body))
}

async fn read_header<R: AsyncRead + Unpin>(
    reader: &mut R,
    allow_native: bool,
) -> io::Result<Option<([u8; FRAME_HEADER_BYTES], u32)>> {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    let mut filled = 0;
    while filled < header.len() {
        match reader.read(&mut header[filled..]).await? {
            0 if filled == 0 => return Ok(None),
            0 => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated managed supervisor frame header",
                ));
            }
            count => filled += count,
        }
    }
    let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    FRAME_LIMIT
        .validate(length as usize)
        .map_err(invalid_data)?;
    if header[4] != FRAME_KIND_JSON && !(allow_native && header[4] == NATIVE_REQUEST) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "managed supervisor frame kind is unsupported",
        ));
    }
    Ok(Some((header, length)))
}

async fn relay_frames<R, W>(
    mut reader: R,
    writer: &Mutex<W>,
    requests: Option<mpsc::Sender<Request>>,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let budget = Arc::new(Semaphore::new(MAX_FRAME_BYTES));
    loop {
        let Some((header, length)) = read_header(&mut reader, requests.is_some()).await? else {
            return Ok(());
        };
        if header[4] == NATIVE_REQUEST {
            let sender = requests
                .as_ref()
                .ok_or_else(|| invalid_data("invalid request direction"))?;
            let permit = budget
                .clone()
                .acquire_many_owned(length)
                .await
                .map_err(io::Error::other)?;
            let mut bytes = vec![0; length as usize];
            reader.read_exact(&mut bytes).await?;
            sender
                .send((bytes, permit))
                .await
                .map_err(|_| io::Error::other("request channel closed"))?;
            continue;
        }
        let mut writer = writer.lock().await;
        writer.write_all(&header).await?;
        let mut body = (&mut reader).take(u64::from(length));
        let copied = tokio::io::copy(&mut body, &mut *writer).await?;
        if copied != u64::from(length) {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated managed supervisor frame body",
            ));
        }
        writer.flush().await?;
    }
}

fn invalid_data(error: impl std::fmt::Display) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{DuplexStream, duplex};

    const HOST_TOKEN: &str = "host-token-0123456789abcdefghijklmnop";
    const SUPERVISOR_TOKEN: &str = "supervisor-token-0123456789abcdefgh";

    async fn write_frame(stream: &mut DuplexStream, value: &Value) -> io::Result<()> {
        let frame = encode_json_frame(
            FRAME_LIMIT,
            &serde_json::to_vec(value).map_err(invalid_data)?,
        )
        .map_err(invalid_data)?;
        stream.write_all(&frame).await
    }

    async fn write_raw_frame(stream: &mut DuplexStream, payload: &[u8]) -> io::Result<()> {
        let frame = encode_json_frame(FRAME_LIMIT, payload).map_err(invalid_data)?;
        stream.write_all(&frame).await
    }

    async fn read_frame_value(stream: &mut DuplexStream) -> io::Result<Value> {
        let frame = read_frame(stream)
            .await?
            .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))?;
        serde_json::from_slice(&frame).map_err(invalid_data)
    }

    async fn native_request(
        stream: &mut DuplexStream,
        id: &str,
        operation: &str,
        payload: Value,
    ) -> io::Result<Value> {
        let mut frame = encode_json_frame(
            FRAME_LIMIT,
            &serde_json::to_vec(&json!({
                "kind":"supervisor-native-host-request",
                "version":1,
                "id":id,
                "operation":operation,
                "payload":payload,
            }))
            .map_err(invalid_data)?,
        )
        .map_err(invalid_data)?;
        frame[4] = NATIVE_REQUEST;
        stream.write_all(&frame).await?;
        tokio::time::timeout(Duration::from_secs(3), read_frame_value(stream))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "native request timed out"))?
    }

    async fn handshake_clients(
        host_peer: &mut DuplexStream,
        supervisor_peer: &mut DuplexStream,
        host_token: &str,
        supervisor_token: &str,
    ) -> io::Result<()> {
        write_frame(
            host_peer,
            &json!({"kind":"hello","protocolVersion":1,"role":"host","token":host_token}),
        )
        .await?;
        write_frame(supervisor_peer, &json!({"kind":"hello","protocolVersion":1,"role":"supervisor","token":supervisor_token})).await?;
        let host_hello = read_frame_value(host_peer).await?;
        let supervisor_hello = read_frame_value(supervisor_peer).await?;
        if host_hello.get("role").and_then(Value::as_str) != Some("supervisor")
            || supervisor_hello.get("role").and_then(Value::as_str) != Some("host")
            || host_hello.get("token").is_some()
            || supervisor_hello.get("token").is_some()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "relay hello roles are incorrect",
            ));
        }
        Ok(())
    }

    #[tokio::test]
    async fn native_requests_are_private_and_only_accepted_from_the_supervisor() -> io::Result<()> {
        let (a, mut host) = duplex(4096);
        let (b, mut supervisor) = duplex(4096);
        let relay = tokio::spawn(run(a, b, HOST_TOKEN, SUPERVISOR_TOKEN));
        handshake_clients(&mut host, &mut supervisor, HOST_TOKEN, SUPERVISOR_TOKEN).await?;
        let id = "17ee2ae0-b6b1-4fc3-b250-a98b25d6f14f";
        let mut frame = encode_json_frame(FRAME_LIMIT,&serde_json::to_vec(&json!({
            "kind":"supervisor-native-host-request","id":id,"version":1,
            "operation":"workflow.validate","payload":{"stages":[{"id":"build","depends_on":[],"write_scope":[]}],"retryModes":["startup"]}
        }))?).map_err(invalid_data)?;
        frame[4] = NATIVE_REQUEST;
        supervisor.write_all(&frame).await?;
        write_frame(&mut supervisor, &json!({"type":"ping"})).await?;
        assert_eq!(read_frame_value(&mut host).await?, json!({"type":"ping"}));
        let reply = tokio::time::timeout(Duration::from_secs(3), read_frame_value(&mut supervisor))
            .await??;
        assert_eq!(
            reply,
            json!({"kind":"supervisor-native-host-reply","version":1,"id":id,"ok":true,"data":{"valid":true}})
        );
        host.write_all(&frame).await?;
        let result = tokio::time::timeout(Duration::from_secs(3), relay)
            .await?
            .map_err(io::Error::other)?;
        assert_eq!(
            result.err().map(|e| e.kind()),
            Some(io::ErrorKind::InvalidData)
        );
        Ok(())
    }

    #[tokio::test]
    async fn private_relay_serves_pi_sessions_and_acp_text_reads() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("pi-sessions");
        let group = root.join("project");
        std::fs::create_dir_all(&group)?;
        let repo_cwd = temp.path().join("repo").to_string_lossy().into_owned();
        let session_path = group.join("session.jsonl");
        std::fs::write(
            &session_path,
            format!(
                "{}\n",
                json!({"type": "session", "id": "pi-session-1", "cwd": repo_cwd})
            ),
        )?;
        let text_path = temp.path().join("notes.txt");
        std::fs::write(&text_path, "alpha\nbeta\ngamma\n")?;

        let root = root.to_string_lossy().into_owned();
        let text_path_string = text_path.to_string_lossy().into_owned();
        let session_path_string = session_path.to_string_lossy().into_owned();

        let (host_rust, mut host_peer) = duplex(64 * 1024);
        let (supervisor_rust, mut supervisor_peer) = duplex(64 * 1024);
        let relay = tokio::spawn(run(
            host_rust,
            supervisor_rust,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        ));
        handshake_clients(
            &mut host_peer,
            &mut supervisor_peer,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        )
        .await?;

        // A rejected hook is an application reply. The same authenticated
        // generation must remain usable for subsequent events and other RPCs.
        let event = json!({
            "protocolVersion":1, "agentKind":"claude", "pluginVersion":"1.0",
            "threadId":"hook-thread", "intent":"session.turn_started","ts":1,
            "unknown":"ignored",
        });
        for (id, body, status) in [
            ("529c414e-9ed1-4f24-be24-e408a0843d7b", "{".to_owned(), 400),
            (
                "6de12672-4241-4562-88f7-65e42ef716fd",
                event.to_string(),
                202,
            ),
        ] {
            let response = native_request(
                &mut supervisor_peer,
                id,
                "hook.accept",
                json!({"body":body}),
            )
            .await?;
            assert_eq!(response["ok"], true);
            let data = &response["data"];
            assert_eq!(data["status"], status);
            if status == 202 {
                assert_eq!(data["envelope"]["threadId"], "hook-thread");
                assert!(data["envelope"].get("unknown").is_none());
            } else {
                assert!(data.get("envelope").is_none());
            }
        }
        let sessions = native_request(
            &mut supervisor_peer,
            "e920e6a1-8fce-4337-9946-622c65898075",
            "pi.listSessions",
            json!({"root":root,"cwd":repo_cwd}),
        )
        .await?;
        assert_eq!(sessions["ok"], true);
        assert_eq!(
            sessions["data"]["sessions"].as_array().map(Vec::len),
            Some(1)
        );
        assert_eq!(sessions["data"]["sessions"][0]["id"], "pi-session-1");
        assert_eq!(sessions["data"]["sessions"][0]["path"], session_path_string);
        assert!(
            sessions["data"]["sessions"][0]["mtimeMs"]
                .as_f64()
                .is_some()
        );

        let ranged = native_request(
            &mut supervisor_peer,
            "ed62f7bc-91d9-481b-9c3a-3108d65ce91a",
            "acp.readTextFile",
            json!({"path":text_path_string,"line":2,"limit":1}),
        )
        .await?;
        assert_eq!(ranged["ok"], true);
        assert_eq!(ranged["data"], json!({"content":"beta"}));

        let missing = native_request(
            &mut supervisor_peer,
            "0ca5a409-8245-4666-8fab-195ee41d1be2",
            "acp.readTextFile",
            json!({"path":temp.path().join("missing.txt").to_string_lossy().into_owned(),"line":null,"limit":null}),
        )
        .await?;
        assert_eq!(missing["ok"], true);
        assert_eq!(missing["data"], json!({"code":"ENOENT"}));

        drop(host_peer);
        tokio::time::timeout(Duration::from_secs(3), relay)
            .await?
            .map_err(io::Error::other)??;
        Ok(())
    }

    #[tokio::test]
    async fn handshakes_both_roles_and_relays_json_frames_opaquely() -> io::Result<()> {
        let (host_rust, mut host_peer) = duplex(64 * 1024);
        let (supervisor_rust, mut supervisor_peer) = duplex(64 * 1024);
        let relay = tokio::spawn(run(
            host_rust,
            supervisor_rust,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        ));
        handshake_clients(
            &mut host_peer,
            &mut supervisor_peer,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        )
        .await?;
        let request = json!({"id":"req-1","type":"opaque","payload":{"unicode":"λ","n":3}});
        write_frame(&mut host_peer, &request).await?;
        assert_eq!(read_frame_value(&mut supervisor_peer).await?, request);
        let opaque = b"{not-parsed-by-the-relay";
        write_raw_frame(&mut host_peer, opaque).await?;
        assert_eq!(
            read_frame(&mut supervisor_peer).await?.as_deref(),
            Some(opaque.as_slice())
        );
        let response = json!({"replyTo":"req-1","ok":true,"data":[1,2,3]});
        write_frame(&mut supervisor_peer, &response).await?;
        assert_eq!(read_frame_value(&mut host_peer).await?, response);
        drop(supervisor_peer);
        tokio::time::timeout(Duration::from_secs(1), relay)
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "relay failed to drain supervisor EOF",
                )
            })?
            .map_err(|error| io::Error::other(error.to_string()))??;
        Ok(())
    }

    #[tokio::test]
    async fn supervisor_eof_flushes_last_response_to_host() -> io::Result<()> {
        let (host_rust, mut host_peer) = duplex(64 * 1024);
        let (supervisor_rust, mut supervisor_peer) = duplex(64 * 1024);
        let relay = tokio::spawn(run(
            host_rust,
            supervisor_rust,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        ));
        handshake_clients(
            &mut host_peer,
            &mut supervisor_peer,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        )
        .await?;
        let last = json!({"replyTo":"last","ok":true});
        write_frame(&mut supervisor_peer, &last).await?;
        drop(supervisor_peer);
        assert_eq!(read_frame_value(&mut host_peer).await?, last);
        tokio::time::timeout(Duration::from_secs(1), relay)
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "relay did not finish supervisor drain",
                )
            })?
            .map_err(|error| io::Error::other(error.to_string()))??;
        Ok(())
    }

    #[tokio::test]
    async fn refuses_wrong_tokens_and_oversized_or_non_json_frames() -> io::Result<()> {
        let (host_rust, mut host_peer) = duplex(64 * 1024);
        let (supervisor_rust, mut supervisor_peer) = duplex(64 * 1024);
        let relay = tokio::spawn(run(
            host_rust,
            supervisor_rust,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        ));
        // A rejected hello cancels the other handshake before either reply is guaranteed.
        write_frame(&mut host_peer, &json!({"kind":"hello","protocolVersion":1,"role":"host","token":"wrong-host-token-0123456789abcdef"})).await?;
        write_frame(&mut supervisor_peer, &json!({"kind":"hello","protocolVersion":1,"role":"supervisor","token":SUPERVISOR_TOKEN})).await?;
        let result = tokio::time::timeout(Duration::from_secs(1), relay)
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "relay did not reject token"))?
            .map_err(|error| io::Error::other(error.to_string()))?;
        assert_eq!(
            result.err().map(|error| error.kind()),
            Some(io::ErrorKind::PermissionDenied)
        );

        let (host_rust, mut host_peer) = duplex(64 * 1024);
        let (supervisor_rust, mut supervisor_peer) = duplex(64 * 1024);
        let relay = tokio::spawn(run(
            host_rust,
            supervisor_rust,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        ));
        handshake_clients(
            &mut host_peer,
            &mut supervisor_peer,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        )
        .await?;
        let mut bad = (MAX_FRAME_BYTES as u32 + 1).to_be_bytes().to_vec();
        bad.push(FRAME_KIND_JSON);
        host_peer.write_all(&bad).await?;
        let result = tokio::time::timeout(Duration::from_secs(1), relay)
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "relay did not reject oversized frame",
                )
            })?
            .map_err(|error| io::Error::other(error.to_string()))?;
        assert_eq!(
            result.err().map(|error| error.kind()),
            Some(io::ErrorKind::InvalidData)
        );

        let (host_rust, mut host_peer) = duplex(64 * 1024);
        let (supervisor_rust, mut supervisor_peer) = duplex(64 * 1024);
        let relay = tokio::spawn(run(
            host_rust,
            supervisor_rust,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        ));
        handshake_clients(
            &mut host_peer,
            &mut supervisor_peer,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        )
        .await?;
        host_peer.write_all(&[0, 0, 0, 0, 0x02]).await?;
        let result = tokio::time::timeout(Duration::from_secs(1), relay)
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "relay did not reject PTY frame"))?
            .map_err(|error| io::Error::other(error.to_string()))?;
        assert_eq!(
            result.err().map(|error| error.kind()),
            Some(io::ErrorKind::InvalidData)
        );
        Ok(())
    }

    #[tokio::test]
    async fn host_eof_ends_without_waiting_for_supervisor() -> io::Result<()> {
        let (host_rust, mut host_peer) = duplex(64 * 1024);
        let (supervisor_rust, mut supervisor_peer) = duplex(64 * 1024);
        let relay = tokio::spawn(run(
            host_rust,
            supervisor_rust,
            HOST_TOKEN,
            SUPERVISOR_TOKEN,
        ));
        write_frame(
            &mut host_peer,
            &json!({"kind":"hello","protocolVersion":1,"role":"host","token":HOST_TOKEN}),
        )
        .await?;
        write_frame(&mut supervisor_peer, &json!({"kind":"hello","protocolVersion":1,"role":"supervisor","token":SUPERVISOR_TOKEN})).await?;
        let _ = read_frame_value(&mut host_peer).await?;
        let _ = read_frame_value(&mut supervisor_peer).await?;
        drop(host_peer);
        tokio::time::timeout(Duration::from_secs(1), relay)
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "relay waited for supervisor after host EOF",
                )
            })?
            .map_err(|error| io::Error::other(error.to_string()))??;
        Ok(())
    }
}
