use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use super::{
    HANDSHAKE_TIMEOUT, RelayTransport, Uuid, base64_encode, read_handshake_head, validate_handshake,
};
use crate::forward_registry::{ForwardLifetime, ForwardRegistry, ForwardSocketGuard};

const MAX_COOKIE_BYTES: usize = 16 * 1024;

pub(super) struct Forward {
    lifetime: ForwardLifetime,
    origin: String,
    cookie: Option<String>,
}

fn valid_target(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && path.len() <= super::events::MAX_PATH_BYTES
        && path
            .bytes()
            .all(|byte| (0x21..=0x7e).contains(&byte) && byte != b'#' && byte != b'\\')
}

fn application_cookie(cookie: &str) -> Option<String> {
    let remaining: Vec<_> = cookie
        .split(';')
        .map(str::trim)
        .filter(|crumb| {
            let name = crumb
                .split_once('=')
                .map_or(*crumb, |(name, _)| name)
                .trim();
            !crumb.is_empty()
                && !matches!(name, "__Host-poracode-forward" | "lc_forward" | "lc_relay")
        })
        .collect();
    (!remaining.is_empty()).then(|| remaining.join("; "))
}

pub(super) fn authorize(
    registry: &ForwardRegistry,
    context: &super::RelayForwardContext,
    cookie: &str,
    path: &str,
) -> Option<Forward> {
    if !valid_target(path)
        || cookie.len() > MAX_COOKIE_BYTES
        || !cookie.bytes().all(|byte| (0x20..=0x7e).contains(&byte))
        || registry.origin(&context.forward_id).as_deref() != Some(context.origin.as_str())
        || !registry
            .auth
            .authorize(&context.forward_id, &context.origin, cookie)
    {
        return None;
    }
    let lifetime = registry.lifetime(&context.forward_id)?;
    if lifetime.is_revoked() {
        return None;
    }
    Some(Forward {
        lifetime,
        origin: context.origin.clone(),
        cookie: application_cookie(cookie),
    })
}

fn dial(lifetime: &ForwardLifetime) -> Option<std::net::TcpStream> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    runtime.block_on(async {
        let shadowed = lifetime.shadowed_loopback();
        for address in [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)] {
            if shadowed == Some(address) {
                continue;
            }
            let target = SocketAddr::new(address, lifetime.target_port());
            let connected = tokio::select! {
                _ = lifetime.revoked() => return None,
                result = tokio::time::timeout(HANDSHAKE_TIMEOUT, tokio::net::TcpStream::connect(target)) => result,
            };
            if let Ok(Ok(stream)) = connected {
                let stream = stream.into_std().ok()?;
                stream.set_nonblocking(false).ok()?;
                return Some(stream);
            }
        }
        None
    })
}
pub(super) fn connect(
    forward: Forward,
    path: &str,
    save_socket: impl FnOnce(&std::net::TcpStream) -> Option<()>,
) -> Option<(RelayTransport, ForwardSocketGuard)> {
    if !valid_target(path) {
        return None;
    }
    let socket = dial(&forward.lifetime)?;
    // Registration checks revocation while holding the registry lock.
    let guard = forward.lifetime.register_socket(&socket).ok()?;
    socket.set_nodelay(true).ok()?;
    socket.set_read_timeout(Some(HANDSHAKE_TIMEOUT)).ok()?;
    socket.set_write_timeout(Some(HANDSHAKE_TIMEOUT)).ok()?;
    save_socket(&socket)?;
    let mut stream = RelayTransport::Plain(socket);
    let key = base64_encode(&Uuid::new_v4().into_bytes());
    // Preserve the application target while excluding the browser's forward cookie.
    let mut request = format!(
        "GET {path} HTTP/1.1\r\nHost: localhost:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {}\r\n",
        forward.lifetime.target_port(),
        forward.origin,
    );
    if let Some(cookie) = forward.cookie {
        request.push_str(&format!("Cookie: {cookie}\r\n"));
    }
    request.push_str("\r\n");
    use std::io::Write;
    stream.write_all(request.as_bytes()).ok()?;
    stream.flush().ok()?;
    let head = read_handshake_head(&mut stream).ok()?;
    validate_handshake(&head, &key).ok()?;
    // No extensions or subprotocols were offered to this upstream.
    let text = std::str::from_utf8(&head).ok()?;
    if text
        .split("\r\n")
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .any(|(name, _)| {
            name.eq_ignore_ascii_case("sec-websocket-extensions")
                || name.eq_ignore_ascii_case("sec-websocket-protocol")
        })
        || forward.lifetime.is_revoked()
    {
        return None;
    }
    Some((stream, guard))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn revocation_closes_the_upstream_and_prevents_redial() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let lifetime = ForwardLifetime::for_test(listener.local_addr().unwrap().port());
        let upstream = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                head.push(byte[0]);
            }
            let head = String::from_utf8(head).unwrap();
            assert!(head.starts_with("GET /socket?channel=one HTTP/1.1\r\n"));
            assert!(head.contains("Origin: https://example.test\r\n"));
            assert!(head.contains("Cookie: app=value\r\n"));
            assert!(!head.contains("__Host-poracode-forward"));
            let key = head
                .lines()
                .find_map(|line| line.strip_prefix("Sec-WebSocket-Key: "))
                .unwrap();
            write!(socket, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n", super::super::compute_accept(key)).unwrap();
            let mut byte = [0];
            assert!(matches!(socket.read(&mut byte), Ok(0) | Err(_)));
        });
        let (mut stream, _guard) = connect(
            Forward {
                lifetime: lifetime.clone(),
                origin: "https://example.test".to_owned(),
                cookie: application_cookie("app=value; __Host-poracode-forward=secret"),
            },
            "/socket?channel=one",
            |_| Some(()),
        )
        .unwrap();
        lifetime.revoke_for_test();
        let mut byte = [0];
        assert!(matches!(stream.read(&mut byte), Ok(0) | Err(_)));
        assert!(dial(&lifetime).is_none());
        upstream.join().unwrap();
    }
    #[test]
    fn rejects_unsafe_targets_and_strips_reserved_cookies() {
        assert!(valid_target("/socket?x=1"));
        for path in [
            "",
            "//other",
            "http://other/",
            "/x#fragment",
            "/x\\other",
            "/x\r\nInjected: yes",
            "/x y",
        ] {
            assert!(!valid_target(path));
        }
        assert_eq!(
            application_cookie(
                "a=1; __Host-poracode-forward=secret; lc_forward=x; lc_relay=y; b=2"
            )
            .as_deref(),
            Some("a=1; b=2"),
        );
        assert!(application_cookie("__Host-poracode-forward=x").is_none());
    }

    #[test]
    fn invalid_targets_never_dial() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let lifetime = ForwardLifetime::for_test(listener.local_addr().unwrap().port());
        for path in ["//other", "/x?y=1\r\nInjected: yes", "http://other/"] {
            assert!(
                connect(
                    Forward {
                        lifetime: lifetime.clone(),
                        origin: "https://example.test".to_owned(),
                        cookie: None,
                    },
                    path,
                    |_| Some(()),
                )
                .is_none()
            );
        }
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
}
