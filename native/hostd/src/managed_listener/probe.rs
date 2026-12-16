//! Bind and shadow checks used while selecting the managed listener port.
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io,
    net::{TcpListener, TcpStream, ToSocketAddrs},
    time::Duration,
};

const REACHABILITY_TIMEOUT: Duration = Duration::from_millis(250);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProbePort {
    host: String,
    port: u16,
}

/// Returns whether the address is available for the public listener.
///
/// A successful bind is not sufficient on platforms that allow a specific
/// address beside an existing wildcard listener. For non-wildcard hosts, close
/// the trial socket and attempt a bounded connection to detect that case.
pub(super) fn probe_port(params: &Value) -> Result<Value, String> {
    let request: ProbePort =
        serde_json::from_value(params.clone()).map_err(|_| "Invalid listener port probe")?;
    let host = request
        .host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    if host.is_empty() {
        return Err("Invalid listener port probe".to_owned());
    }
    let address = (host, request.port)
        .to_socket_addrs()
        .map_err(|error| error.to_string())?
        .next()
        .ok_or("No listener probe address")?;
    let listener = match TcpListener::bind(address) {
        Ok(listener) => listener,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
            ) =>
        {
            return Ok(json!({ "available": false }));
        }
        Err(error) => return Err(error.to_string()),
    };
    drop(listener);

    if address.ip().is_unspecified() {
        return Ok(json!({ "available": true }));
    }
    let available = match TcpStream::connect_timeout(&address, REACHABILITY_TIMEOUT) {
        Ok(stream) => {
            drop(stream);
            false
        }
        Err(_) => true,
    };
    Ok(json!({ "available": available }))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reports_a_free_loopback_port_as_available() {
        let socket = TcpListener::bind("127.0.0.1:0").expect("allocate test port");
        let port = socket.local_addr().expect("read test port").port();
        drop(socket);
        assert_eq!(
            probe_port(&json!({ "host": "127.0.0.1", "port": port })).expect("probe free port"),
            json!({ "available": true })
        );
    }

    #[test]
    fn reports_a_busy_loopback_port_as_unavailable() {
        let socket = TcpListener::bind("127.0.0.1:0").expect("allocate test port");
        let port = socket.local_addr().expect("read test port").port();
        assert_eq!(
            probe_port(&json!({ "host": "127.0.0.1", "port": port })).expect("probe busy port"),
            json!({ "available": false })
        );
    }

    #[test]
    fn detects_a_wildcard_listener_shadowing_loopback() {
        let socket = TcpListener::bind("0.0.0.0:0").expect("allocate wildcard test port");
        let port = socket.local_addr().expect("read wildcard test port").port();
        assert_eq!(
            probe_port(&json!({ "host": "127.0.0.1", "port": port }))
                .expect("probe shadowed loopback"),
            json!({ "available": false })
        );
    }

    #[test]
    fn rejects_invalid_probe_parameters() {
        assert!(probe_port(&json!({ "host": "", "port": 50000 })).is_err());
        assert!(
            probe_port(&json!({
                "host": "127.0.0.1",
                "port": 50000,
                "id": "extra"
            }))
            .is_err()
        );
    }
}
