use std::io::{Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use poracode_supervisor::acp_client::{HttpHeader, McpServer};
use serde_json::json;

pub(super) struct BrowserAccess {
    pub(super) server: McpServer,
    stream: TcpStream,
}

impl Drop for BrowserAccess {
    fn drop(&mut self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

pub(super) fn acquire(
    name: &str,
    base_url: &str,
    host_token: &str,
    thread_id: &str,
    title: Option<&str>,
    disabled_tools: &[String],
) -> Result<BrowserAccess, String> {
    let invalid = || "Invalid browser MCP configuration.".to_owned();
    if !matches!(name, "browser" | "chrome")
        || host_token.is_empty()
        || host_token.len() > 4096
        || !host_token.bytes().all(|byte| byte.is_ascii_graphic())
        || thread_id.is_empty()
    {
        return Err(invalid());
    }
    let port = base_url
        .strip_prefix("http://127.0.0.1:")
        .filter(|port| !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|port| port.parse::<u16>().ok())
        .filter(|port| *port != 0)
        .ok_or_else(invalid)?;
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|_| "Cannot create browser MCP grant.".to_owned())?;
    let hex = b"0123456789abcdef";
    let token: String = random
        .iter()
        .flat_map(|byte| {
            [
                hex[(byte >> 4) as usize] as char,
                hex[(byte & 15) as usize] as char,
            ]
        })
        .collect();
    let mut payload = json!({"token":token, "threadId":thread_id, "disabledTools":disabled_tools});
    if let Some(title) = title.map(str::trim).filter(|title| !title.is_empty()) {
        let mut units = 0;
        let title: String = title
            .chars()
            .take_while(|ch| {
                units += ch.len_utf16();
                units <= 80
            })
            .collect();
        payload["title"] = json!(title);
    }
    let body = payload.to_string();
    if body.len() > 64 * 1024 {
        return Err(invalid());
    }
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let failure = || "Cannot establish browser MCP grant.".to_owned();
    let timeout = Duration::from_secs(5);
    let deadline = Instant::now() + timeout;
    let mut stream = TcpStream::connect_timeout(&address, timeout).map_err(|_| failure())?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|_| failure())?;
    let request = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {host_token}\r\nX-Poracode-Session-Scope: 1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|_| failure())?;
    let mut header = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        if header.len() >= 16 * 1024 {
            return Err(failure());
        }
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(failure)?;
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|_| failure())?;
        let capacity = chunk.len().min(16 * 1024 - header.len());
        let count = stream.read(&mut chunk[..capacity]).map_err(|_| failure())?;
        if count == 0 {
            return Err(failure());
        }
        let start = header.len().saturating_sub(3);
        header.extend_from_slice(&chunk[..count]);
        if let Some(end) = header[start..]
            .windows(4)
            .position(|bytes| bytes == b"\r\n\r\n")
        {
            header.truncate(start + end + 4);
            break;
        }
    }
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut response = httparse::Response::new(&mut headers);
    if !matches!(response.parse(&header), Ok(httparse::Status::Complete(_)))
        || response.code != Some(200)
        || response
            .headers
            .iter()
            .filter(|header| header.name.eq_ignore_ascii_case("x-poracode-session-grant"))
            .count()
            != 1
        || !response.headers.iter().any(|header| {
            header.name.eq_ignore_ascii_case("x-poracode-session-grant") && header.value == b"1"
        })
    {
        return Err(failure());
    }
    stream.set_read_timeout(None).map_err(|_| failure())?;
    stream.set_write_timeout(None).map_err(|_| failure())?;
    let server = McpServer::Http {
        name: name.to_owned(),
        url: format!("{base_url}/mcp"),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: format!("Bearer {token}"),
        }],
    };
    Ok(BrowserAccess { stream, server })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn rejects_nonlocal_urls_and_header_injection() {
        for url in [
            "https://127.0.0.1:1234",
            "http://localhost:1234",
            "http://127.0.0.1:1234/",
            "http://127.0.0.1:1234/path",
            "http://127.0.0.1:1234?query",
            "http://127.0.0.1:0",
            "http://127.0.0.1:1234\r\nX-Test: 1",
        ] {
            assert!(acquire("browser", url, "host", "thread", None, &[]).is_err());
        }
        assert!(
            acquire(
                "browser",
                "http://127.0.0.1:1234",
                "host\r\nX: 1",
                "thread",
                None,
                &[]
            )
            .is_err()
        );
    }

    #[test]
    fn grant_is_scoped_and_closed_on_drop() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
        let port = listener.local_addr().expect("address").port();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("timeout");
            let mut header = Vec::new();
            while !header.ends_with(b"\r\n\r\n") {
                let mut byte = [0u8; 1];
                stream.read_exact(&mut byte).expect("header");
                header.push(byte[0]);
            }
            let header = String::from_utf8(header).expect("utf8");
            assert!(header.starts_with("POST /mcp HTTP/1.1\r\n"));
            assert!(header.contains("Authorization: Bearer host-fixture\r\n"));
            assert!(header.contains("X-Poracode-Session-Scope: 1\r\n"));
            let length = header
                .lines()
                .find_map(|line| line.strip_prefix("Content-Length: "))
                .expect("length")
                .parse::<usize>()
                .expect("number");
            let mut body = vec![0; length];
            stream.read_exact(&mut body).expect("body");
            let payload: serde_json::Value = serde_json::from_slice(&body).expect("json");
            assert_eq!(payload["threadId"], "thread");
            assert_eq!(payload["title"], "task");
            assert_eq!(payload["disabledTools"], json!(["click"]));
            let token = payload["token"].as_str().expect("token");
            assert_eq!(token.len(), 64);
            assert!(
                token
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            );
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nX-Poracode-Session-Grant: 1\r\nContent-Length: 0\r\n\r\n",
                )
                .expect("grant");
            let mut byte = [0u8; 1];
            assert_eq!(stream.read(&mut byte).expect("closed"), 0);
            token.to_owned()
        });
        let access = acquire(
            "browser",
            &format!("http://127.0.0.1:{port}"),
            "host-fixture",
            "thread",
            Some("task"),
            &["click".to_owned()],
        )
        .expect("grant");
        let server = access.server.clone();
        drop(access);
        let token = worker.join().expect("worker");
        let McpServer::Http { name, url, headers } = server else {
            unreachable!()
        };
        assert_eq!(name, "browser");
        assert_eq!(url, format!("http://127.0.0.1:{port}/mcp"));
        assert_eq!(headers[0].value, format!("Bearer {token}"));
    }

    #[test]
    fn rejects_unconfirmed_grant() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
        let port = listener.local_addr().expect("address").port();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut header = Vec::new();
            while !header.ends_with(b"\r\n\r\n") {
                let mut byte = [0u8; 1];
                stream.read_exact(&mut byte).expect("header");
                header.push(byte[0]);
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .expect("response");
        });
        assert!(
            acquire(
                "chrome",
                &format!("http://127.0.0.1:{port}"),
                "host",
                "thread",
                None,
                &[]
            )
            .is_err()
        );
        worker.join().expect("worker");
    }
}
