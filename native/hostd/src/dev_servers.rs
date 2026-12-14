//! Narrow local development-server discovery for remote port forwarding.
//!
//! This helper probes only the caller's bounded candidate list, and every
//! connection target is a literal IPv4 or IPv6 loopback address.

use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const MAX_REQUEST_BYTES: usize = 16 * 1024;
const MAX_CANDIDATES: usize = 32;
const MAX_TIMEOUT_MS: u64 = 5_000;
const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;

const CURATED_LABELS: &[(u16, &str)] = &[
    (5173, "Vite"),
    (5174, "Vite"),
    (3000, "Next.js / Node"),
    (3001, "Next.js / Node"),
    (8081, "Expo / Metro"),
    (4200, "Angular"),
    (8000, "Python"),
    (8080, "HTTP"),
    (4321, "Astro"),
    (1420, "Tauri"),
    (6006, "Storybook"),
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    candidate_ports: Vec<u16>,
    timeout_ms: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DetectedPort {
    port: u16,
    protocol: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<&'static str>,
}

/// One-request JSONL transport used by the remote-access port discovery UI.
pub fn serve() -> Result<(), String> {
    let mut request_bytes = Vec::with_capacity(1024);
    io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut request_bytes)
        .map_err(|_| "unable to read local port scan request".to_owned())?;

    let reply = if request_bytes.len() > MAX_REQUEST_BYTES {
        serde_json::json!({"error":"request-too-large"})
    } else {
        match serde_json::from_slice::<Request>(&request_bytes) {
            Ok(request) => match scan(&request) {
                Ok(ports) => serde_json::json!({"ports":ports}),
                Err(code) => serde_json::json!({"error":code}),
            },
            Err(_) => serde_json::json!({"error":"invalid-request"}),
        }
    };
    let mut output = serde_json::to_vec(&reply)
        .map_err(|_| "unable to encode local port scan response".to_owned())?;
    output.push(b'\n');
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    stdout
        .write_all(&output)
        .and_then(|()| stdout.flush())
        .map_err(|_| "unable to write local port scan response".to_owned())
}

fn scan(request: &Request) -> Result<Vec<DetectedPort>, &'static str> {
    if request.candidate_ports.len() > MAX_CANDIDATES
        || request.candidate_ports.contains(&0)
        || !(1..=MAX_TIMEOUT_MS).contains(&request.timeout_ms)
    {
        return Err("invalid-request");
    }

    let timeout = Duration::from_millis(request.timeout_ms);
    let mut results = std::thread::scope(|scope| {
        let workers = request
            .candidate_ports
            .iter()
            .copied()
            .map(|port| scope.spawn(move || probe(port, timeout)))
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .filter_map(|worker| worker.join().ok().flatten())
            .collect::<Vec<_>>()
    });
    results.sort_by_key(|result| result.port);
    Ok(results)
}

fn probe(port: u16, timeout: Duration) -> Option<DetectedPort> {
    for ip in [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ] {
        let address = SocketAddr::new(ip, port);
        let Ok(mut stream) = TcpStream::connect_timeout(&address, timeout) else {
            continue;
        };
        let is_http = probe_http(&mut stream, timeout);
        let label = CURATED_LABELS
            .iter()
            .find_map(|(known_port, name)| (*known_port == port).then_some(*name));
        return Some(DetectedPort {
            port,
            protocol: if is_http { "http" } else { "unknown" },
            label,
        });
    }
    None
}

fn probe_http(stream: &mut TcpStream, timeout: Duration) -> bool {
    if stream.set_read_timeout(Some(timeout)).is_err()
        || stream.set_write_timeout(Some(timeout)).is_err()
        || stream
            .write_all(b"HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .is_err()
    {
        return false;
    }

    let mut response = Vec::with_capacity(256);
    let mut chunk = [0u8; 1024];
    while response.len() < MAX_HTTP_HEADER_BYTES {
        let max_read = (MAX_HTTP_HEADER_BYTES - response.len()).min(chunk.len());
        match stream.read(&mut chunk[..max_read]) {
            Ok(0) => break,
            Ok(count) => {
                response.extend_from_slice(&chunk[..count]);
                if response.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            Err(_) => return false,
        }
    }
    response.starts_with(b"HTTP/") && response.windows(4).any(|window| window == b"\r\n\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_or_out_of_range_probe_settings() {
        assert!(
            scan(&Request {
                candidate_ports: vec![0],
                timeout_ms: 250,
            })
            .is_err()
        );
        assert!(
            scan(&Request {
                candidate_ports: vec![5173],
                timeout_ms: MAX_TIMEOUT_MS + 1,
            })
            .is_err()
        );
        assert!(
            scan(&Request {
                candidate_ports: vec![5173; MAX_CANDIDATES + 1],
                timeout_ms: 250,
            })
            .is_err()
        );
    }

    #[test]
    fn labels_only_the_existing_curated_development_ports() {
        assert_eq!(
            CURATED_LABELS
                .iter()
                .find(|(port, _)| *port == 5173)
                .map(|(_, label)| *label),
            Some("Vite")
        );
        assert_eq!(
            CURATED_LABELS
                .iter()
                .find(|(port, _)| *port == 5432)
                .map(|(_, label)| *label),
            None
        );
    }
}
