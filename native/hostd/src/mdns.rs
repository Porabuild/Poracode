//! Bounded mDNS / DNS-SD advertiser for remote pairing discovery.
//!
//! Both host compositions start this through [`MdnsAdvertiser::advertise`],
//! which holds the TLS and beyond-loopback policy. The worker owns its UDP
//! socket and is always joined by `stop`/`Drop`.

use serde::Deserialize;
use serde_json::{Value, json};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const MDNS_PORT: u16 = 5353;
const MDNS_GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
const SERVICE_TYPE: &str = "_poracode._tcp.local";
const SERVICE_TTL: u32 = 4_500;
const ADDRESS_TTL: u32 = 120;
const REPEAT_DELAY: Duration = Duration::from_secs(1);
const REFRESH_INTERVAL: Duration = Duration::from_secs(5 * 60);
const MAX_PACKET_BYTES: usize = 65_535;
const MAX_INSTANCE_LABEL_BYTES: usize = 63;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Advertisement {
    #[serde(rename = "desktopId")]
    desktop_id: String,
    label: String,
    host: String,
    port: u16,
    #[serde(rename = "tlsFingerprint")]
    tls_fingerprint: String,
}

#[derive(Default)]
pub struct MdnsAdvertiser {
    active: Option<ActiveAdvertisement>,
}

struct ActiveAdvertisement {
    stop: oneshot::Sender<()>,
    worker: JoinHandle<()>,
}

/// Whether a listener with a certificate announces itself. A plaintext one never
/// does, because it has no fingerprint to pin. `PORACODE_REMOTE_MDNS` wins in
/// both directions; without it a loopback listener stays quiet.
fn should_advertise(loopback: bool, override_value: Option<&str>) -> bool {
    match override_value.map(|value| value.trim().to_ascii_lowercase()) {
        Some(value) if value == "0" || value == "false" => false,
        Some(value) if value == "1" || value == "true" => true,
        _ => !loopback,
    }
}

impl MdnsAdvertiser {
    /// Announce a TLS listener to nearby pairing screens when policy permits.
    /// Discovery is a convenience, so a failure is only logged.
    pub fn advertise(
        &mut self,
        (desktop_id, label): (&str, &str),
        host: Option<String>,
        addr: SocketAddr,
        tls_fingerprint: &str,
    ) {
        let override_value = std::env::var("PORACODE_REMOTE_MDNS").ok();
        if !should_advertise(addr.ip().is_loopback(), override_value.as_deref()) {
            return;
        }
        let started = self.dispatch(
            "host.mdns.start",
            &json!({
                "desktopId": desktop_id,
                "label": label,
                "host": host.unwrap_or_else(|| "127.0.0.1".to_owned()),
                "port": addr.port(),
                "tlsFingerprint": tls_fingerprint,
            }),
        );
        if let Err(error) = started {
            eprintln!("poracode-hostd: nearby discovery is off: {error}");
        }
    }

    /// Dispatch `host.mdns.start` and `host.mdns.stop` from managed host IPC.
    ///
    /// The TypeScript caller remains the single policy gate for TLS and
    /// loopback/LAN mode. The worker is best-effort: multicast socket failures
    /// never take down the host server.
    pub fn dispatch(&mut self, op: &str, params: &Value) -> Result<Value, String> {
        match op {
            "host.mdns.start" => {
                let advertisement: Advertisement = serde_json::from_value(params.clone())
                    .map_err(|_| "invalid mDNS advertisement")?;
                let packet =
                    build_announcement(&advertisement).map_err(|_| "invalid mDNS advertisement")?;
                self.stop();
                let (stop, worker_stop) = oneshot::channel();
                let worker = thread::Builder::new()
                    .name("hostd-mdns".into())
                    .spawn(move || run_advertiser(packet, worker_stop))
                    .map_err(|_| "unable to start mDNS advertiser")?;
                self.active = Some(ActiveAdvertisement { stop, worker });
                Ok(json!({"started": true}))
            }
            "host.mdns.stop" => {
                if params.as_object().is_none_or(|object| !object.is_empty()) {
                    return Err("invalid mDNS stop request".into());
                }
                self.stop();
                Ok(json!({"stopped": true}))
            }
            _ => Err("unknown mDNS operation".into()),
        }
    }

    pub fn stop(&mut self) {
        if let Some(active) = self.active.take() {
            let _ = active.stop.send(());
            let _ = active.worker.join();
        }
    }
}

impl Drop for MdnsAdvertiser {
    fn drop(&mut self) {
        self.stop();
    }
}

fn run_advertiser(packet: Vec<u8>, stop: oneshot::Receiver<()>) {
    let Ok(socket) = bind_socket() else {
        return;
    };
    if socket.set_nonblocking(true).is_err() {
        return;
    }
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    runtime.block_on(async move {
        let Ok(socket) = tokio::net::UdpSocket::from_std(socket) else {
            return;
        };
        advertise(
            socket,
            packet,
            SocketAddrV4::new(MDNS_GROUP, MDNS_PORT).into(),
            stop,
        )
        .await;
    });
}

async fn send_or_stop(
    socket: &tokio::net::UdpSocket,
    packet: &[u8],
    target: SocketAddr,
    stop: &mut oneshot::Receiver<()>,
) -> bool {
    tokio::select! {
        biased;
        _ = stop => false,
        _ = socket.send_to(packet, target) => true,
    }
}

async fn advertise(
    socket: tokio::net::UdpSocket,
    packet: Vec<u8>,
    multicast: SocketAddr,
    mut stop: oneshot::Receiver<()>,
) {
    if !send_or_stop(&socket, &packet, multicast, &mut stop).await {
        return;
    }
    let started = Instant::now();
    let mut next_repeat = Some(started + REPEAT_DELAY);
    let mut next_refresh = started + REFRESH_INTERVAL;
    let mut buffer = vec![0; MAX_PACKET_BYTES];

    loop {
        let deadline = next_repeat.unwrap_or(next_refresh).min(next_refresh);
        tokio::select! {
            biased;
            _ = &mut stop => break,
            _ = tokio::time::sleep_until(deadline.into()) => {
                let now = Instant::now();
                if next_repeat.is_some_and(|deadline| now >= deadline) {
                    if !send_or_stop(&socket, &packet, multicast, &mut stop).await {
                        break;
                    }
                    next_repeat = None;
                }
                if now >= next_refresh {
                    if !send_or_stop(&socket, &packet, multicast, &mut stop).await {
                        break;
                    }
                    next_repeat = Some(now + REPEAT_DELAY);
                    next_refresh = now + REFRESH_INTERVAL;
                }
            }
            received = socket.recv_from(&mut buffer) => {
                match received {
                    Ok((length, remote)) => {
                        if parse_service_query(&buffer[..length])
                            && !send_or_stop(&socket, &packet, remote, &mut stop).await
                        {
                            break;
                        }
                    }
                    Err(error) if transient_receive_error(&error) => {}
                    Err(_) => break,
                }
            }
        }
    }
}

fn transient_receive_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::Interrupted
            | io::ErrorKind::TimedOut
            | io::ErrorKind::WouldBlock
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionRefused
    )
}

/// Let the socket share port 5353 with the system responder. macOS also needs
/// `SO_REUSEPORT` for that; `socket2` only exposes it behind a feature.
fn share_port(socket: &Socket) -> io::Result<()> {
    socket.set_reuse_address(true)?;
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        let enabled: libc::c_int = 1;
        // SAFETY: the descriptor is owned by `socket` for the whole call, and
        // the option value is a `c_int` whose size is passed alongside it.
        let result = unsafe {
            libc::setsockopt(
                socket.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_REUSEPORT,
                std::ptr::from_ref(&enabled).cast(),
                size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn bind_socket() -> io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    share_port(&socket)?;
    socket.bind(&SockAddr::from(SocketAddrV4::new(
        Ipv4Addr::UNSPECIFIED,
        MDNS_PORT,
    )))?;
    socket.join_multicast_v4(&MDNS_GROUP, &Ipv4Addr::UNSPECIFIED)?;
    socket.set_multicast_loop_v4(false)?;
    socket.set_multicast_ttl_v4(255)?;
    socket.set_broadcast(true)?;
    Ok(socket.into())
}

fn build_announcement(advertisement: &Advertisement) -> io::Result<Vec<u8>> {
    let service_name = encode_name(&["_poracode", "_tcp", "local"])?;
    let instance_label = mdns_instance_label(&advertisement.desktop_id, &advertisement.label);
    let instance_name = encode_name(&[instance_label.as_str(), "_poracode", "_tcp", "local"])?;
    let service_target = service_target(&advertisement.desktop_id);
    let target_labels =
        if advertisement.host.parse::<Ipv4Addr>().is_ok() || advertisement.host.contains(':') {
            vec![
                service_target.trim_end_matches(".local").to_owned(),
                "local".to_owned(),
            ]
        } else {
            advertisement
                .host
                .split('.')
                .filter(|label| !label.is_empty())
                .map(str::to_owned)
                .collect()
        };
    let target_name = encode_name_owned(&target_labels)?;

    let mut answers = Vec::with_capacity(4);
    let mut ptr_data = Vec::new();
    ptr_data.extend_from_slice(&instance_name);
    answers.push(encode_record(
        &service_name,
        12,
        0x0001,
        SERVICE_TTL,
        &ptr_data,
    )?);

    let mut srv_data = Vec::with_capacity(6 + target_name.len());
    srv_data.extend_from_slice(&[0, 0, 0, 0]);
    srv_data.extend_from_slice(&advertisement.port.to_be_bytes());
    srv_data.extend_from_slice(&target_name);
    answers.push(encode_record(
        &instance_name,
        33,
        0x8001,
        SERVICE_TTL,
        &srv_data,
    )?);

    let txt_data = txt_rdata(advertisement)?;
    answers.push(encode_record(
        &instance_name,
        16,
        0x8001,
        SERVICE_TTL,
        &txt_data,
    )?);

    if let Ok(address) = advertisement.host.parse::<Ipv4Addr>() {
        answers.push(encode_record(
            &target_name,
            1,
            0x8001,
            ADDRESS_TTL,
            &address.octets(),
        )?);
    }

    let mut packet = Vec::with_capacity(12 + answers.iter().map(Vec::len).sum::<usize>());
    packet.extend_from_slice(&[0, 0, 0x84, 0, 0, 0]);
    packet.extend_from_slice(&(answers.len() as u16).to_be_bytes());
    packet.extend_from_slice(&[0, 0, 0, 0]);
    for answer in answers {
        packet.extend_from_slice(&answer);
    }
    Ok(packet)
}

fn encode_label(label: &str, output: &mut Vec<u8>) -> io::Result<()> {
    let mut bytes = label.as_bytes();
    if bytes.len() > MAX_INSTANCE_LABEL_BYTES {
        let mut end = MAX_INSTANCE_LABEL_BYTES;
        while !label.is_char_boundary(end) {
            end -= 1;
        }
        bytes = &label.as_bytes()[..end];
    }
    output.push(u8::try_from(bytes.len()).map_err(|_| invalid_packet())?);
    output.extend_from_slice(bytes);
    Ok(())
}

fn encode_name(labels: &[&str]) -> io::Result<Vec<u8>> {
    let mut output = Vec::new();
    for label in labels {
        encode_label(label, &mut output)?;
    }
    output.push(0);
    Ok(output)
}

fn encode_name_owned(labels: &[String]) -> io::Result<Vec<u8>> {
    let mut output = Vec::new();
    for label in labels {
        encode_label(label, &mut output)?;
    }
    output.push(0);
    Ok(output)
}

fn encode_record(
    name: &[u8],
    record_type: u16,
    class_field: u16,
    ttl: u32,
    rdata: &[u8],
) -> io::Result<Vec<u8>> {
    let length = u16::try_from(rdata.len()).map_err(|_| invalid_packet())?;
    let mut output = Vec::with_capacity(name.len() + 10 + rdata.len());
    output.extend_from_slice(name);
    output.extend_from_slice(&record_type.to_be_bytes());
    output.extend_from_slice(&class_field.to_be_bytes());
    output.extend_from_slice(&ttl.to_be_bytes());
    output.extend_from_slice(&length.to_be_bytes());
    output.extend_from_slice(rdata);
    Ok(output)
}

fn mdns_instance_label(desktop_id: &str, label: &str) -> String {
    let short_id: String = desktop_id
        .to_ascii_lowercase()
        .bytes()
        .filter(u8::is_ascii_alphanumeric)
        .take(8)
        .map(char::from)
        .collect();
    let short_id = if short_id.is_empty() {
        "host"
    } else {
        &short_id
    };
    let sanitized: String = format!("{} {short_id}", label.trim())
        .chars()
        .filter(|character| *character != '.' && *character != '\\' && (*character as u32) >= 32)
        .collect();
    let candidate = if sanitized.is_empty() {
        "Poracode"
    } else {
        &sanitized
    };
    let mut output = String::new();
    for character in candidate.chars() {
        if output.len() + character.len_utf8() > MAX_INSTANCE_LABEL_BYTES {
            break;
        }
        output.push(character);
    }
    let output = output.trim_end();
    if output.is_empty() {
        "Poracode".into()
    } else {
        output.into()
    }
}

fn service_target(desktop_id: &str) -> String {
    let suffix: String = desktop_id
        .to_ascii_lowercase()
        .bytes()
        .filter(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        .take(40)
        .map(char::from)
        .collect();
    format!("poracode-{suffix}.local")
}

fn txt_rdata(advertisement: &Advertisement) -> io::Result<Vec<u8>> {
    let values = [
        format!("id={}", advertisement.desktop_id),
        format!("fp=sha256:{}", advertisement.tls_fingerprint),
    ];
    let mut output = Vec::new();
    for value in values {
        let bytes = value.as_bytes();
        output.push(u8::try_from(bytes.len()).map_err(|_| invalid_packet())?);
        output.extend_from_slice(bytes);
    }
    Ok(output)
}

fn invalid_packet() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid DNS-SD packet")
}

fn parse_service_query(packet: &[u8]) -> bool {
    if packet.len() < 12 {
        return false;
    }
    let flags = u16::from_be_bytes([packet[2], packet[3]]);
    if flags & 0x8000 != 0 {
        return false;
    }
    let question_count = usize::from(u16::from_be_bytes([packet[4], packet[5]])).min(4);
    if question_count == 0 {
        return false;
    }
    let mut offset = 12;
    for _ in 0..question_count {
        let mut labels = Vec::new();
        let mut terminated = false;
        while offset < packet.len() {
            let length = usize::from(packet[offset]);
            offset += 1;
            if length == 0 {
                terminated = true;
                break;
            }
            let Some(end) = offset.checked_add(length) else {
                return false;
            };
            let Some(bytes) = packet.get(offset..end) else {
                return false;
            };
            labels.push(String::from_utf8_lossy(bytes).into_owned());
            offset = end;
        }
        if !terminated || offset + 4 > packet.len() {
            return false;
        }
        let record_type = u16::from_be_bytes([packet[offset], packet[offset + 1]]);
        offset += 4;
        let name = labels.join(".");
        if name == SERVICE_TYPE && (record_type == 12 || record_type == 255) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use base64::Engine;

    /// A second responder, as `mDNSResponder` is on macOS, can hold the port.
    #[test]
    fn two_sockets_can_share_one_multicast_port() {
        let open = || {
            let socket =
                Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)).expect("socket");
            share_port(&socket).expect("share");
            socket
        };
        let loopback = std::net::SocketAddr::from(([127, 0, 0, 1], 0));
        let first = open();
        first.bind(&SockAddr::from(loopback)).expect("first bind");
        let bound = first.local_addr().expect("address");
        open().bind(&bound).expect("second bind");
    }

    #[test]
    fn the_environment_switch_overrides_the_default_policy() {
        for (loopback, value, expected) in [
            (false, None, true),
            (true, None, false),
            (false, Some("0"), false),
            (false, Some(" FALSE "), false),
            (true, Some("1"), true),
            (true, Some("true"), true),
            (false, Some("other"), true),
            (true, Some(""), false),
        ] {
            assert_eq!(should_advertise(loopback, value), expected, "{value:?}");
        }
    }

    fn advertisement(host: &str) -> Advertisement {
        Advertisement {
            desktop_id: "desktop-1234".into(),
            label: "Work Desk".into(),
            host: host.into(),
            port: 49_152,
            tls_fingerprint: "a".repeat(64),
        }
    }

    // Captured from the original TypeScript ADVERTISEMENT builder. These
    // fixtures pin record order and payload bytes for both an IPv4 target and
    // a hostname target.
    #[test]
    fn announcement_packet_matches_captured_ipv4_and_hostname_bytes()
    -> Result<(), Box<dyn std::error::Error>> {
        let ipv4_golden = "AACEAAAAAAQAAAAACV9wb3JhY29kZQRfdGNwBWxvY2FsAAAMAAEAABGUACkSV29yayBEZXNrIGRlc2t0b3AxCV9wb3JhY29kZQRfdGNwBWxvY2FsABJXb3JrIERlc2sgZGVza3RvcDEJX3BvcmFjb2RlBF90Y3AFbG9jYWwAACGAAQAAEZQAIwAAAADAABVwb3JhY29kZS1kZXNrdG9wLTEyMzQFbG9jYWwAEldvcmsgRGVzayBkZXNrdG9wMQlfcG9yYWNvZGUEX3RjcAVsb2NhbAAAEIABAAARlABbD2lkPWRlc2t0b3AtMTIzNEpmcD1zaGEyNTY6YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYRVwb3JhY29kZS1kZXNrdG9wLTEyMzQFbG9jYWwAAAGAAQAAAHgABMCoARQ=";
        let hostname_golden = "AACEAAAAAAMAAAAACV9wb3JhY29kZQRfdGNwBWxvY2FsAAAMAAEAABGUACkSV29yayBEZXNrIGRlc2t0b3AxCV9wb3JhY29kZQRfdGNwBWxvY2FsABJXb3JrIERlc2sgZGVza3RvcDEJX3BvcmFjb2RlBF90Y3AFbG9jYWwAACGAAQAAEZQAFAAAAADAAARob3N0B2V4YW1wbGUAEldvcmsgRGVzayBkZXNrdG9wMQlfcG9yYWNvZGUEX3RjcAVsb2NhbAAAEIABAAARlABbD2lkPWRlc2t0b3AtMTIzNEpmcD1zaGEyNTY6YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYQ==";
        let ipv4 = base64::engine::general_purpose::STANDARD.decode(ipv4_golden)?;
        let hostname = base64::engine::general_purpose::STANDARD.decode(hostname_golden)?;
        let ipv4_packet = build_announcement(&advertisement("192.168.1.20"))?;
        let hostname_packet = build_announcement(&advertisement("host.example"))?;
        assert_eq!(ipv4_packet, ipv4);
        assert_eq!(hostname_packet, hostname);
        Ok(())
    }

    fn query(label: &str, record_type: u16, flags: u16, question_count: u16) -> Vec<u8> {
        let mut packet = vec![0x12, 0x34];
        packet.extend_from_slice(&flags.to_be_bytes());
        packet.extend_from_slice(&question_count.to_be_bytes());
        packet.extend_from_slice(&[0; 6]);
        for part in label.split('.') {
            packet.push(part.len() as u8);
            packet.extend_from_slice(part.as_bytes());
        }
        packet.push(0);
        packet.extend_from_slice(&record_type.to_be_bytes());
        packet.extend_from_slice(&1_u16.to_be_bytes());
        packet
    }

    #[test]
    fn bounded_parser_accepts_ptr_any_after_foreign_and_rejects_other_packets() {
        assert!(parse_service_query(&query(SERVICE_TYPE, 12, 0, 1)));
        assert!(parse_service_query(&query(SERVICE_TYPE, 255, 0, 1)));
        let mut later = query("_other._tcp.local", 12, 0, 2);
        later.extend_from_slice(&query(SERVICE_TYPE, 12, 0, 1)[12..]);
        assert!(parse_service_query(&later));

        assert!(!parse_service_query(&query(SERVICE_TYPE, 12, 0x8000, 1)));
        assert!(!parse_service_query(&query(SERVICE_TYPE, 12, 0, 0)));
        assert!(!parse_service_query(&query("_other._tcp.local", 12, 0, 1)));
        assert!(!parse_service_query(&[0; 11]));
        assert!(!parse_service_query(&[
            0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 63, 1
        ]));
    }

    #[test]
    fn udp_receive_retries_transient_errors_only() {
        for kind in [
            io::ErrorKind::Interrupted,
            io::ErrorKind::TimedOut,
            io::ErrorKind::WouldBlock,
            io::ErrorKind::ConnectionReset,
            io::ErrorKind::ConnectionRefused,
        ] {
            assert!(transient_receive_error(&io::Error::from(kind)));
        }
        assert!(!transient_receive_error(&io::Error::from(
            io::ErrorKind::PermissionDenied
        )));
        assert!(!transient_receive_error(&io::Error::from(
            io::ErrorKind::NotConnected
        )));
    }

    #[test]
    fn advertiser_answers_queries_and_stops_without_a_poll_timeout()
    -> Result<(), Box<dyn std::error::Error>> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        runtime.block_on(async {
            let socket = tokio::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let address = socket.local_addr()?;
            let peer = tokio::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let announcements = tokio::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let (stop, stopped) = oneshot::channel();
            let packet = vec![1, 2, 3];
            let worker = tokio::spawn(advertise(
                socket,
                packet.clone(),
                announcements.local_addr()?,
                stopped,
            ));
            let mut buffer = [0; 128];
            let (length, _) =
                tokio::time::timeout(Duration::from_secs(2), announcements.recv_from(&mut buffer))
                    .await??;
            assert_eq!(&buffer[..length], &packet);
            peer.send_to(&query(SERVICE_TYPE, 12, 0, 1), address)
                .await?;
            let (length, _) =
                tokio::time::timeout(Duration::from_secs(2), peer.recv_from(&mut buffer)).await??;
            assert_eq!(&buffer[..length], &packet);
            stop.send(()).map_err(|_| "advertiser already stopped")?;
            tokio::time::timeout(Duration::from_secs(2), worker).await??;
            Ok::<_, Box<dyn std::error::Error>>(())
        })
    }

    #[test]
    fn instance_and_service_target_labels_are_stable_and_bounded() {
        assert_eq!(
            mdns_instance_label("desktop-1234", "Work Desk"),
            "Work Desk desktop1"
        );
        assert_eq!(service_target("Desktop_1234"), "poracode-desktop1234.local");
        assert!(mdns_instance_label("x", &"長".repeat(60)).len() <= MAX_INSTANCE_LABEL_BYTES);
    }
}
