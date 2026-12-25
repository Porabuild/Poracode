//! A loopback stand-in for the hosts the collectors call.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::{Arc, Mutex};

use super::CollectorContext;

/// Serve `reply` to every request and keep what was asked.
pub(in crate::native_supervisor) fn server(
    reply: impl Fn(&str) -> (u16, &'static str) + Send + 'static,
) -> (String, Arc<Mutex<Vec<String>>>) {
    let socket = TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", socket.local_addr().expect("address"));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    std::thread::spawn(move || {
        for stream in socket.incoming() {
            let Ok(mut stream) = stream else { break };
            let mut request = Vec::new();
            let mut buffer = [0; 2048];
            loop {
                let read = stream.read(&mut buffer).unwrap_or(0);
                request.extend_from_slice(&buffer[..read]);
                let text = String::from_utf8_lossy(&request);
                let complete = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                    let length = head
                        .to_ascii_lowercase()
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:")?.trim().parse().ok())
                        .unwrap_or(0);
                    body.len() >= length
                });
                if read == 0 || complete {
                    break;
                }
            }
            let request = String::from_utf8_lossy(&request).into_owned();
            let (status, body) = reply(&request);
            log.lock().unwrap().push(request);
            let _ = write!(
                stream,
                "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    (base, seen)
}

pub(super) fn context(provider_id: &str, root: &Path) -> CollectorContext {
    CollectorContext {
        provider_id: provider_id.into(),
        secrets: Arc::new(super::super::secrets::UsageSecretStore::new(
            root.to_path_buf(),
        )),
        http: ureq::Agent::config_builder()
            .proxy(None)
            .http_status_as_error(false)
            .build()
            .into(),
        env_overrides: std::collections::BTreeMap::new(),
        now_ms: 1_000_000,
        isolated_home: false,
        home: Some(root.to_path_buf()),
        wsl: None,
        renewed_generation: std::sync::Mutex::new(None),
    }
}
