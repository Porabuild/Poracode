//! RFC 6455 frame relay for the production managed listener.
//!
//! Public client frames are validated, unmasked, and assembled into complete
//! messages. The authenticated private pipe carries a four-byte big-endian
//! length, then the RFC opcode and payload. Pipe frames are emitted as
//! unmasked server frames. The application side remains responsible for
//! protocol policy, including whether to answer Ping.

use std::io::{self, Cursor, Read, Write};
use std::sync::Arc;
use std::time::Duration;

use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const CONTINUATION: u8 = 0x0;
const TEXT: u8 = 0x1;
const BINARY: u8 = 0x2;
const CLOSE: u8 = 0x8;
const PING: u8 = 0x9;
const PONG: u8 = 0xA;
/// Private acknowledgement that a frame has been written to the public peer.
const WRITE_RECEIPT: u8 = 0x10;
const PROTOCOL_ERROR: u16 = 1002;
const INVALID_PAYLOAD: u16 = 1007;
const MESSAGE_TOO_BIG: u16 = 1009;
const MAX_CONTROL_PAYLOAD: usize = 125;
/// Server events can include device-preview video chunks. This independent
/// outbound cap keeps them bounded without inheriting the smaller client
/// command maxPayload.
const MAX_OUTBOUND_PAYLOAD: usize = 128 * 1024 * 1024;

/// Relay a websocket peer and its authenticated private application pipe.
///
/// Each direction is polled concurrently. EOF or a Close frame ends the
/// relay; malformed framing receives an RFC 6455 close code where possible.
pub(crate) async fn serve(
    peer: impl AsyncRead + AsyncWrite + Unpin,
    pipe: impl AsyncRead + AsyncWrite + Unpin,
    max_payload: usize,
    deflate: bool,
) -> io::Result<()> {
    let (peer_read, peer_write) = tokio::io::split(peer);
    let (pipe_read, pipe_write) = tokio::io::split(pipe);
    let pipe_write = Arc::new(tokio::sync::Mutex::new(pipe_write));
    let client_to_pipe = read_peer(peer_read, Arc::clone(&pipe_write), max_payload, deflate);
    let pipe_to_client = read_pipe(pipe_read, peer_write, Arc::clone(&pipe_write), deflate);
    tokio::pin!(client_to_pipe);
    tokio::pin!(pipe_to_client);
    tokio::select! {
        result = &mut client_to_pipe => match result? {
            true => match tokio::time::timeout(Duration::from_secs(5), &mut pipe_to_client).await {
                Ok(result) => result.map(|_| ()),
                Err(_) => Ok(()),
            },
            false => Ok(()),
        },
        result = &mut pipe_to_client => match result? {
            true => match tokio::time::timeout(Duration::from_secs(5), &mut client_to_pipe).await {
                Ok(result) => result.map(|_| ()),
                Err(_) => Ok(()),
            },
            false => Ok(()),
        },
    }
}

/// Returns true when a close response from the application should be awaited.
async fn read_peer<R, W>(
    mut peer: R,
    pipe: Arc<tokio::sync::Mutex<W>>,
    max_payload: usize,
    deflate: bool,
) -> io::Result<bool>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut fragmented: Option<(u8, bool, Vec<u8>)> = None;
    loop {
        let Some((fin, opcode, compressed, payload)) =
            (match read_client_frame(&mut peer, max_payload, deflate).await {
                Ok(frame) => frame,
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::InvalidData | io::ErrorKind::FileTooLarge
                    ) =>
                {
                    let code = if error.kind() == io::ErrorKind::FileTooLarge {
                        MESSAGE_TOO_BIG
                    } else {
                        PROTOCOL_ERROR
                    };
                    write_close_locked(&pipe, code).await?;
                    return Ok(true);
                }
                Err(error) => return Err(error),
            })
        else {
            return Ok(false);
        };
        let (kind, compressed, message) = match opcode {
            CLOSE => {
                if !valid_close_payload(&payload) {
                    write_close_locked(&pipe, PROTOCOL_ERROR).await?;
                } else {
                    write_pipe_message_locked(&pipe, CLOSE, &payload).await?;
                }
                return Ok(true);
            }
            PING | PONG => {
                write_pipe_message_locked(&pipe, opcode, &payload).await?;
                continue;
            }
            TEXT | BINARY if fragmented.is_none() => (opcode, compressed, payload),
            CONTINUATION => {
                let Some((kind, compressed, mut message)) = fragmented.take() else {
                    write_close_locked(&pipe, PROTOCOL_ERROR).await?;
                    return Ok(true);
                };
                if message.len().saturating_add(payload.len()) > max_payload {
                    write_close_locked(&pipe, MESSAGE_TOO_BIG).await?;
                    return Ok(true);
                }
                message.extend_from_slice(&payload);
                (kind, compressed, message)
            }
            _ => {
                write_close_locked(&pipe, PROTOCOL_ERROR).await?;
                return Ok(true);
            }
        };
        if !fin {
            fragmented = Some((kind, compressed, message));
            continue;
        }
        let message = if compressed {
            match codec_job(move || inflate_message(message, max_payload)).await {
                Ok(bytes) => bytes,
                Err(error) => {
                    let code = if error.kind() == io::ErrorKind::FileTooLarge {
                        MESSAGE_TOO_BIG
                    } else {
                        INVALID_PAYLOAD
                    };
                    write_close_locked(&pipe, code).await?;
                    return Ok(true);
                }
            }
        } else {
            message
        };
        if kind == TEXT && std::str::from_utf8(&message).is_err() {
            write_close_locked(&pipe, INVALID_PAYLOAD).await?;
            return Ok(true);
        }
        write_pipe_message_locked(&pipe, kind, &message).await?;
    }
}

// A single-threaded listener serves many peers. Keep CPU-heavy codecs off
// its reactor, with the permit held through cancellation until work ends.
async fn codec_job<T: Send + 'static>(
    job: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    static CODECS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let permit = CODECS.acquire().await.map_err(io::Error::other)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        job()
    })
    .await
    .map_err(io::Error::other)?
}

async fn read_client_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_payload: usize,
    deflate: bool,
) -> io::Result<Option<(bool, u8, bool, Vec<u8>)>> {
    let mut header = [0u8; 2];
    if reader.read(&mut header[..1]).await? == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut header[1..]).await?;
    let fin = header[0] & 0x80 != 0;
    let opcode = header[0] & 0x0f;
    let masked = header[1] & 0x80 != 0;
    let compressed = header[0] & 0x40 != 0;
    if header[0] & 0x30 != 0 || (!deflate && compressed) || !masked {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid websocket flags",
        ));
    }
    if compressed && !matches!(opcode, TEXT | BINARY) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "compressed control frame",
        ));
    }
    let marker = usize::from(header[1] & 0x7f);
    let len = match marker {
        126 => {
            let mut bytes = [0u8; 2];
            reader.read_exact(&mut bytes).await?;
            let len = usize::from(u16::from_be_bytes(bytes));
            if len < 126 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "noncanonical websocket frame length",
                ));
            }
            len
        }
        127 => {
            let mut bytes = [0u8; 8];
            reader.read_exact(&mut bytes).await?;
            let len = u64::from_be_bytes(bytes);
            if len <= u16::MAX as u64 || len & (1 << 63) != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "noncanonical websocket frame length",
                ));
            }
            usize::try_from(len).map_err(|_| {
                io::Error::new(io::ErrorKind::FileTooLarge, "websocket frame too large")
            })?
        }
        length => length,
    };
    let control = opcode >= 0x8;
    if control && (!fin || len > MAX_CONTROL_PAYLOAD) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid control frame",
        ));
    }
    if !control && len > max_payload {
        return Err(io::Error::new(
            io::ErrorKind::FileTooLarge,
            "websocket frame too large",
        ));
    }
    let mut mask = [0u8; 4];
    reader.read_exact(&mut mask).await?;
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    for (index, byte) in payload.iter_mut().enumerate() {
        *byte ^= mask[index & 3];
    }
    Ok(Some((fin, opcode, compressed, payload)))
}

async fn read_pipe<R, W, P>(
    mut pipe: R,
    mut peer: W,
    receipt_pipe: Arc<tokio::sync::Mutex<P>>,
    deflate: bool,
) -> io::Result<bool>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
    P: AsyncWrite + Unpin,
{
    loop {
        let mut size = [0u8; 4];
        if pipe.read_exact(&mut size).await.is_err() {
            return Ok(false);
        }
        let size = u32::from_be_bytes(size) as usize;
        if !(1..=MAX_OUTBOUND_PAYLOAD.saturating_add(1)).contains(&size) {
            write_close_peer(&mut peer, MESSAGE_TOO_BIG).await?;
            return Ok(true);
        }
        let mut message = vec![0u8; size];
        pipe.read_exact(&mut message).await?;
        let opcode = message[0];
        let payload = &message[1..];
        if payload.len() > MAX_OUTBOUND_PAYLOAD {
            write_close_peer(&mut peer, MESSAGE_TOO_BIG).await?;
            return Ok(true);
        }
        if !matches!(opcode, TEXT | BINARY | CLOSE | PING | PONG) {
            write_close_peer(&mut peer, PROTOCOL_ERROR).await?;
            return Ok(true);
        }
        if opcode >= 0x8 && payload.len() > MAX_CONTROL_PAYLOAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "oversized websocket control frame",
            ));
        }
        if opcode == CLOSE && !valid_close_payload(payload) {
            write_close_peer(&mut peer, PROTOCOL_ERROR).await?;
            return Ok(true);
        }
        if opcode == TEXT && std::str::from_utf8(payload).is_err() {
            write_close_peer(&mut peer, INVALID_PAYLOAD).await?;
            return Ok(true);
        }
        let use_deflate = deflate && matches!(opcode, TEXT | BINARY) && payload.len() >= 1024;
        if use_deflate {
            let (original, compressed) = codec_job(move || {
                let compressed = deflate_message(&message[1..])?;
                Ok((message, compressed))
            })
            .await?;
            if compressed.len() < original.len() - 1 {
                write_server_frame_ext(&mut peer, opcode, &compressed, true).await?;
            } else {
                write_server_frame(&mut peer, opcode, &original[1..]).await?;
            }
        } else {
            write_server_frame(&mut peer, opcode, payload).await?;
        }
        if opcode == CLOSE {
            return Ok(true);
        }
        write_pipe_message_locked(&receipt_pipe, WRITE_RECEIPT, &[]).await?;
    }
}

async fn write_pipe_message<W: AsyncWrite + Unpin>(
    pipe: &mut W,
    opcode: u8,
    payload: &[u8],
) -> io::Result<()> {
    let size = payload
        .len()
        .checked_add(1)
        .filter(|size| *size <= u32::MAX as usize)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "websocket message too large"))?;
    pipe.write_all(&(size as u32).to_be_bytes()).await?;
    pipe.write_all(&[opcode]).await?;
    pipe.write_all(payload).await?;
    pipe.flush().await
}

async fn write_pipe_message_locked<W: AsyncWrite + Unpin>(
    pipe: &Arc<tokio::sync::Mutex<W>>,
    opcode: u8,
    payload: &[u8],
) -> io::Result<()> {
    let mut writer = pipe.lock().await;
    write_pipe_message(&mut *writer, opcode, payload).await
}

async fn write_close_locked<W: AsyncWrite + Unpin>(
    pipe: &Arc<tokio::sync::Mutex<W>>,
    code: u16,
) -> io::Result<()> {
    write_pipe_message_locked(pipe, CLOSE, &code.to_be_bytes()).await
}

async fn write_close_peer<W: AsyncWrite + Unpin>(peer: &mut W, code: u16) -> io::Result<()> {
    write_server_frame(peer, CLOSE, &code.to_be_bytes()).await
}

async fn write_server_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    opcode: u8,
    payload: &[u8],
) -> io::Result<()> {
    write_server_frame_ext(writer, opcode, payload, false).await
}

async fn write_server_frame_ext<W: AsyncWrite + Unpin>(
    writer: &mut W,
    opcode: u8,
    payload: &[u8],
    compressed: bool,
) -> io::Result<()> {
    let mut header = vec![0x80 | opcode | if compressed { 0x40 } else { 0 }];
    match payload.len() {
        len @ 0..=125 => header.push(len as u8),
        len @ 126..=65535 => {
            header.push(126);
            header.extend_from_slice(&(len as u16).to_be_bytes());
        }
        len => {
            header.push(127);
            header.extend_from_slice(&(len as u64).to_be_bytes());
        }
    }
    writer.write_all(&header).await?;
    writer.write_all(payload).await?;
    writer.flush().await
}

fn inflate_message(mut framed: Vec<u8>, max_payload: usize) -> io::Result<Vec<u8>> {
    // permessage-deflate strips the sync-flush marker, leaving an incomplete
    // raw stream. Restore that marker and terminate it with an empty final
    // stored block for the standalone, no-context decoder.
    framed.extend_from_slice(&[0, 0, 0xff, 0xff, 1, 0, 0, 0xff, 0xff]);
    let decoder = DeflateDecoder::new(Cursor::new(framed));
    let mut output = Vec::new();
    decoder
        .take(max_payload.saturating_add(1) as u64)
        .read_to_end(&mut output)?;
    if output.len() > max_payload {
        return Err(io::Error::new(
            io::ErrorKind::FileTooLarge,
            "inflated websocket message too large",
        ));
    }
    Ok(output)
}

fn valid_close_payload(payload: &[u8]) -> bool {
    if payload.len() == 1 {
        return false;
    }
    if payload.len() < 2 {
        return true;
    }
    let code = u16::from_be_bytes([payload[0], payload[1]]);
    let valid_code = matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999);
    valid_code && std::str::from_utf8(&payload[2..]).is_ok()
}

fn deflate_message(payload: &[u8]) -> io::Result<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::new(3));
    encoder.write_all(payload)?;
    encoder.flush()?;
    let output = encoder.get_mut();
    if !output.ends_with(&[0, 0, 0xff, 0xff]) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "deflate sync flush marker missing",
        ));
    }
    output.truncate(output.len() - 4);
    let output = std::mem::take(output);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    async fn write_masked<W: AsyncWrite + Unpin>(
        writer: &mut W,
        opcode: u8,
        fin: bool,
        payload: &[u8],
        mask: [u8; 4],
    ) -> io::Result<()> {
        if payload.len() > 125 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "test frame is oversized",
            ));
        }
        writer
            .write_all(&[
                (if fin { 0x80 } else { 0 }) | opcode,
                0x80 | payload.len() as u8,
            ])
            .await?;
        writer.write_all(&mask).await?;
        let masked: Vec<u8> = payload
            .iter()
            .enumerate()
            .map(|(i, byte)| byte ^ mask[i & 3])
            .collect();
        writer.write_all(&masked).await?;
        Ok(())
    }

    #[tokio::test]
    async fn unmasks_and_assembles_fragmented_client_text() -> Result<(), Box<dyn std::error::Error>>
    {
        let (server_peer, mut client_peer) = duplex(4096);
        let (server_pipe, mut app_pipe) = duplex(4096);
        let serve = tokio::spawn(serve(server_peer, server_pipe, 1024, false));

        write_masked(&mut client_peer, TEXT, false, b"hello ", [1, 2, 3, 4]).await?;
        write_masked(&mut client_peer, CONTINUATION, true, b"world", [5, 6, 7, 8]).await?;
        let mut size = [0; 4];
        app_pipe.read_exact(&mut size).await?;
        assert_eq!(u32::from_be_bytes(size), 12);
        let mut message = [0; 12];
        app_pipe.read_exact(&mut message).await?;
        assert_eq!(&message, b"\x01hello world");

        write_pipe_message(&mut app_pipe, CLOSE, &[0x03, 0xE8]).await?;
        let mut close = [0; 4];
        client_peer.read_exact(&mut close).await?;
        assert_eq!(close, [0x88, 2, 0x03, 0xE8]);
        write_masked(&mut client_peer, CLOSE, true, &[0x03, 0xE8], [2, 4, 6, 8]).await?;
        let mut response_size = [0; 4];
        app_pipe.read_exact(&mut response_size).await?;
        assert_eq!(u32::from_be_bytes(response_size), 3);
        let mut response = [0; 3];
        app_pipe.read_exact(&mut response).await?;
        assert_eq!(response, [CLOSE, 0x03, 0xE8]);
        serve.await??;
        Ok(())
    }

    #[tokio::test]
    async fn forwards_control_ping_to_application_policy() -> Result<(), Box<dyn std::error::Error>>
    {
        let (server_peer, mut client_peer) = duplex(1024);
        let (server_pipe, mut app_pipe) = duplex(1024);
        let serve = tokio::spawn(serve(server_peer, server_pipe, 1024, false));
        write_masked(&mut client_peer, PING, true, b"probe", [9, 8, 7, 6]).await?;
        let mut size = [0; 4];
        app_pipe.read_exact(&mut size).await?;
        assert_eq!(u32::from_be_bytes(size), 6);
        let mut message = [0; 6];
        app_pipe.read_exact(&mut message).await?;
        assert_eq!(&message, b"\x09probe");
        write_pipe_message(&mut app_pipe, PONG, b"probe").await?;
        let mut pong = [0; 7];
        client_peer.read_exact(&mut pong).await?;
        assert_eq!(&pong, b"\x8a\x05probe");
        let mut receipt = [0; 5];
        app_pipe.read_exact(&mut receipt).await?;
        assert_eq!(receipt, [0, 0, 0, 1, WRITE_RECEIPT]);
        write_pipe_message(&mut app_pipe, CLOSE, &[]).await?;
        let mut server_close = [0; 2];
        client_peer.read_exact(&mut server_close).await?;
        assert_eq!(server_close, [0x88, 0]);
        write_masked(&mut client_peer, CLOSE, true, &[], [3, 5, 7, 9]).await?;
        serve.await??;
        Ok(())
    }

    #[tokio::test]
    async fn rejects_compressed_continuations_and_truncated_headers() {
        let mut continuation = &[0xc0, 0x80, 1, 2, 3, 4][..];
        assert!(
            matches!(read_client_frame(&mut continuation, 128, true).await,
            Err(error) if error.kind() == io::ErrorKind::InvalidData)
        );
        let mut partial = &[0x81][..];
        assert!(matches!(read_client_frame(&mut partial, 128, false).await,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof));
    }

    #[test]
    fn no_context_deflate_round_trips_with_bounded_output() -> Result<(), Box<dyn std::error::Error>>
    {
        let message = "heartbeat-state-".repeat(160);
        let compressed = deflate_message(message.as_bytes())?;
        assert!(compressed.len() < message.len());
        assert_eq!(
            inflate_message(compressed.clone(), message.len())?,
            message.as_bytes()
        );
        assert!(inflate_message(compressed, message.len() - 1).is_err());
        Ok(())
    }
}
