use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::task::JoinHandle;

use super::Process;

const START_TIMEOUT: Duration = Duration::from_secs(5);

fn address(socket: Option<&str>, host: Option<&str>, port: Option<&str>) -> Option<SocketAddrV4> {
    let port = if let Some(socket) = socket {
        let spec = socket.strip_prefix("tcp:")?;
        if let Some((host, port)) = spec.split_once(':') {
            if !matches!(host, "localhost" | "127.0.0.1") {
                return None;
            }
            port
        } else {
            spec
        }
    } else {
        if host.is_some_and(|host| !matches!(host, "localhost" | "127.0.0.1")) {
            return None;
        }
        port.filter(|port| !port.is_empty()).unwrap_or("5037")
    };
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = port.parse::<u16>().ok().filter(|port| *port != 0)?;
    Some(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

fn server_address() -> Option<SocketAddrV4> {
    let value = |key| match std::env::var(key) {
        Ok(value) => Some(Some(value)),
        Err(std::env::VarError::NotPresent) => Some(None),
        Err(std::env::VarError::NotUnicode(_)) => None,
    };
    let socket = value("ADB_SERVER_SOCKET")?;
    let host = value("ANDROID_ADB_SERVER_ADDRESS")?;
    let port = value("ANDROID_ADB_SERVER_PORT")?;
    address(socket.as_deref(), host.as_deref(), port.as_deref())
}

fn contains_target(list: &[u8], transport: &str, serial: &str) -> bool {
    let Ok(list) = std::str::from_utf8(list) else {
        return false;
    };
    let id = format!("transport_id:{transport}");
    let mut matched = false;
    for line in list.lines() {
        let mut fields = line.split_whitespace();
        let Some(name) = fields.next() else { continue };
        let state = fields.next();
        let found_id = fields.next_back();
        if name == serial || found_id == Some(id.as_str()) {
            if matched || name != serial || state != Some("device") || found_id != Some(id.as_str())
            {
                return false;
            }
            matched = true;
        }
    }
    matched
}

async fn frame(stream: &mut TcpStream) -> Option<Vec<u8>> {
    let mut size = [0; 4];
    stream.read_exact(&mut size).await.ok()?;
    if !size.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    let size = usize::from_str_radix(std::str::from_utf8(&size).ok()?, 16).ok()?;
    let mut bytes = vec![0; size];
    stream.read_exact(&mut bytes).await.ok()?;
    Some(bytes)
}

async fn connect(address: SocketAddrV4, transport: &str, serial: &str) -> Option<TcpStream> {
    let mut stream = TcpStream::connect(address).await.ok()?;
    let request = b"host:track-devices-l";
    stream
        .write_all(format!("{:04x}", request.len()).as_bytes())
        .await
        .ok()?;
    stream.write_all(request).await.ok()?;
    let mut status = [0; 4];
    stream.read_exact(&mut status).await.ok()?;
    if &status != b"OKAY" || !contains_target(&frame(&mut stream).await?, transport, serial) {
        return None;
    }
    Some(stream)
}

pub(super) struct TransportWatch {
    task: JoinHandle<()>,
    relay: Option<JoinHandle<()>>,
    stopped: tokio::sync::watch::Receiver<bool>,
}

impl Drop for TransportWatch {
    fn drop(&mut self) {
        self.task.abort();
        if let Some(relay) = &self.relay {
            relay.abort();
        }
    }
}

fn start_at(
    address: SocketAddrV4,
    transport: &str,
    serial: &str,
) -> Result<TransportWatch, String> {
    let runtime = super::super::device_runtime()?;
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
    let (stopped_tx, stopped) = tokio::sync::watch::channel(false);
    let transport = transport.to_owned();
    let serial = serial.to_owned();
    let task = runtime.spawn(async move {
        let connection = tokio::time::timeout(START_TIMEOUT, connect(address, &transport, &serial))
            .await
            .ok()
            .flatten();
        let Some(mut stream) = connection else {
            let _ = ready_tx.send(false);
            return;
        };
        if ready_tx.send(true).is_err() {
            return;
        }
        while let Some(list) = frame(&mut stream).await {
            if !contains_target(&list, &transport, &serial) {
                break;
            }
        }
        stopped_tx.send_replace(true);
    });
    match ready_rx.recv_timeout(START_TIMEOUT + Duration::from_secs(1)) {
        Ok(true) => Ok(TransportWatch {
            task,
            relay: None,
            stopped,
        }),
        _ => {
            task.abort();
            Err("Cannot verify the Android transport watch.".into())
        }
    }
}

pub(super) fn start(transport: &str, serial: &str) -> Result<TransportWatch, String> {
    if !super::super::valid_transport_id(transport) || !super::super::valid_android_emulator(serial)
    {
        return Err("Invalid Android transport.".into());
    }
    let address = server_address().ok_or("Unsupported Android server socket.")?;
    start_at(address, transport, serial)
}

pub(super) fn watch(hub: &Process, transport: &mut TransportWatch) -> Result<(), String> {
    let runtime = super::super::device_runtime()?;
    let hub_stopped = hub.stopped.clone();
    let mut hub_exit = hub_stopped.subscribe();
    let mut transport_exit = transport.stopped.clone();
    transport.relay = Some(runtime.spawn(async move {
        tokio::select! {
            biased;
            _ = hub_exit.wait_for(|stopped| *stopped) => {}
            _ = transport_exit.wait_for(|stopped| *stopped) => {
                hub_stopped.send_replace(true);
            }
        }
    }));
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn addresses_are_restricted_to_loopback() {
        for socket in ["tcp:5037", "tcp:localhost:5037", "tcp:127.0.0.1:5037"] {
            assert_eq!(
                address(Some(socket), Some("remote"), Some("1")),
                Some(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 5037))
            );
        }
        assert_eq!(
            address(None, Some("localhost"), Some("15038")),
            Some(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 15038))
        );
        assert_eq!(
            address(None, None, None),
            Some(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 5037))
        );
        for socket in [
            "",
            "tcp:remote:5037",
            "localabstract:adb",
            "tcp:0",
            "tcp:65536",
        ] {
            assert!(address(Some(socket), None, None).is_none());
        }
        assert!(address(None, Some("192.0.2.1"), None).is_none());
        assert!(address(None, None, Some("invalid")).is_none());
    }

    fn accept_request(listener: TcpListener) -> std::net::TcpStream {
        let (mut stream, _) = listener.accept().expect("accept");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("timeout");
        let mut size = [0; 4];
        stream.read_exact(&mut size).expect("request size");
        let size =
            usize::from_str_radix(std::str::from_utf8(&size).expect("size"), 16).expect("length");
        let mut request = vec![0; size];
        stream.read_exact(&mut request).expect("request");
        assert_eq!(request, b"host:track-devices-l");
        stream
    }

    fn send_frame(stream: &mut std::net::TcpStream, list: &str) {
        write!(stream, "{:04x}{list}", list.len()).expect("frame");
    }

    #[test]
    fn watch_requires_exact_online_transport_and_revokes_on_change() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen");
        let std::net::SocketAddr::V4(address) = listener.local_addr().expect("address") else {
            return;
        };
        let (change_tx, change_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let mut stream = accept_request(listener);
            stream.write_all(b"OKAY").expect("status");
            send_frame(
                &mut stream,
                "emulator-5554           device product:test transport_id:7\n",
            );
            change_rx.recv().expect("change");
            send_frame(
                &mut stream,
                "emulator-5554           offline transport_id:7\n",
            );
            let mut byte = [0];
            assert_eq!(stream.read(&mut byte).expect("closed"), 0);
        });
        let mut watch = start_at(address, "7", "emulator-5554").expect("watch");
        change_tx.send(()).expect("change");
        super::super::super::device_runtime()
            .expect("runtime")
            .block_on(async {
                tokio::time::timeout(
                    Duration::from_secs(5),
                    watch.stopped.wait_for(|stopped| *stopped),
                )
                .await
                .expect("notification")
                .expect("watch live");
            });
        drop(watch);
        server.join().expect("server");
    }

    #[test]
    fn dropping_watch_closes_connection() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen");
        let std::net::SocketAddr::V4(address) = listener.local_addr().expect("address") else {
            return;
        };
        let server = std::thread::spawn(move || {
            let mut stream = accept_request(listener);
            stream.write_all(b"OKAY").expect("status");
            send_frame(
                &mut stream,
                "emulator-5554           device transport_id:7\n",
            );
            let mut byte = [0];
            assert_eq!(stream.read(&mut byte).expect("closed"), 0);
        });
        let watch = start_at(address, "7", "emulator-5554").expect("watch");
        drop(watch);
        server.join().expect("server");
    }

    #[test]
    fn mismatched_or_malformed_target_is_rejected() {
        for list in [
            "emulator-5554 device transport_id:8\n",
            "emulator-5556 device transport_id:7\n",
            "emulator-5554 offline transport_id:7\n",
            "emulator-5554 device transport_id:7\nemulator-5554 device transport_id:7\n",
            "emulator-5554 device transport_id:7 extra\n",
        ] {
            assert!(!contains_target(list.as_bytes(), "7", "emulator-5554"));
        }
        assert!(!contains_target(&[0xff], "7", "emulator-5554"));
    }
}
