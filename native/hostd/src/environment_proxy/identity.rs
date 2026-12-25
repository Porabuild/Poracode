use std::io::Read;
use std::time::Duration;

use serde_json::Value;
use url::{Host, Url};

const MAX_DESCRIPTOR_BYTES: u64 = 256 * 1024;
#[derive(Debug, PartialEq, Eq)]
pub(super) enum VerifyError {
    Invalid,
    Unreachable,
    Changed,
}

pub(super) fn verify(endpoint: &str, record: &Value) -> Result<String, VerifyError> {
    let url = Url::parse(endpoint).map_err(|_| VerifyError::Unreachable)?;
    let loopback = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    if url.scheme() != "http"
        || !loopback
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(VerifyError::Unreachable);
    }
    let descriptor_url = url
        .join("/.well-known/poracode/environment")
        .map_err(|_| VerifyError::Unreachable)?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .into();
    let response = agent
        .get(descriptor_url.as_str())
        .call()
        .map_err(|_| VerifyError::Unreachable)?;
    if !(200..300).contains(&response.status().as_u16()) {
        return Err(VerifyError::Unreachable);
    }
    let mut bytes = Vec::new();
    response
        .into_body()
        .as_reader()
        .take(MAX_DESCRIPTOR_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| VerifyError::Unreachable)?;
    if bytes.len() as u64 > MAX_DESCRIPTOR_BYTES {
        return Err(VerifyError::Invalid);
    }
    let descriptor: Value = serde_json::from_slice(&bytes).map_err(|_| VerifyError::Invalid)?;
    let nonempty = |value: &Value| value.as_str().is_some_and(|s| !s.is_empty());
    let string_array = |value: &Value| {
        value
            .as_array()
            .is_some_and(|items| items.iter().all(nonempty))
    };
    let literal_array = |value: &Value, literal: &str| {
        value
            .as_array()
            .is_some_and(|items| items.iter().all(|item| item.as_str() == Some(literal)))
    };
    let valid_endpoint = |value: &Value| value.as_str().is_some_and(|s| Url::parse(s).is_ok());
    if descriptor["protocolVersion"].as_u64() != Some(crate::REMOTE_PROTOCOL_VERSION)
        || descriptor["hostMode"].as_str() != Some("helper")
        || !nonempty(&descriptor["desktopId"])
        || !nonempty(&descriptor["label"])
        || !nonempty(&descriptor["appVersion"])
        || descriptor["platform"]
            .as_str()
            .is_some_and(|p| !matches!(p, "win32" | "darwin" | "linux"))
        || descriptor["auth"]["policy"].as_str() != Some("remote-reachable")
        || !literal_array(&descriptor["auth"]["bootstrapMethods"], "one-time-token")
        || !literal_array(&descriptor["auth"]["sessionMethods"], "bearer-access-token")
        || !string_array(&descriptor["auth"]["scopes"])
        || !valid_endpoint(&descriptor["endpoints"]["httpBaseUrl"])
        || !valid_endpoint(&descriptor["endpoints"]["wsBaseUrl"])
    {
        return Err(VerifyError::Invalid);
    }
    let desktop_id = descriptor["desktopId"]
        .as_str()
        .ok_or(VerifyError::Invalid)?;
    if let Some(recorded) = record.get("childIdentity") {
        let identity = recorded.as_object().ok_or(VerifyError::Invalid)?;
        let recorded_id = identity
            .get("desktopId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or(VerifyError::Invalid)?;
        if identity.len() != 1 || recorded_id != desktop_id {
            return Err(VerifyError::Changed);
        }
    }
    Ok(desktop_id.to_owned())
}

/// Whether a child answers this path with its descriptor, which names the
/// child's own loopback address.
pub(super) fn is_descriptor_path(path: &str) -> bool {
    matches!(
        path.strip_suffix('/').unwrap_or(path),
        "/.well-known/poracode/environment" | "/.well-known/lightcode/environment"
    )
}

/// The descriptor as a client of this host may see it: the verified child's,
/// with this host's proxy route as its address. Anything else is refused.
pub(super) fn relayed_descriptor(
    body: &[u8],
    child_desktop_id: &str,
    proxy_prefix: &str,
    (http_base, ws_base): (&str, &str),
) -> Result<Vec<u8>, VerifyError> {
    if body.len() as u64 > MAX_DESCRIPTOR_BYTES {
        return Err(VerifyError::Invalid);
    }
    let mut descriptor: Value = serde_json::from_slice(body).map_err(|_| VerifyError::Invalid)?;
    let desktop_id = descriptor["desktopId"]
        .as_str()
        .ok_or(VerifyError::Invalid)?;
    if !descriptor["endpoints"]["httpBaseUrl"].is_string()
        || !descriptor["endpoints"]["wsBaseUrl"].is_string()
    {
        return Err(VerifyError::Invalid);
    }
    if desktop_id != child_desktop_id {
        return Err(VerifyError::Changed);
    }
    for (field, base) in [("httpBaseUrl", http_base), ("wsBaseUrl", ws_base)] {
        let url = Url::parse(base)
            .and_then(|url| url.join(proxy_prefix))
            .map_err(|_| VerifyError::Unreachable)?;
        descriptor["endpoints"][field] = Value::String(url.into());
    }
    serde_json::to_vec(&descriptor).map_err(|_| VerifyError::Invalid)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;
    use std::net::TcpListener;
    use std::thread;

    fn fixture(status: &str, body: &str) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );

        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut byte = [0u8; 1];
            while !request.ends_with(b"\r\n\r\n") && request.len() < 8192 {
                if stream.read(&mut byte).unwrap_or(0) == 0 {
                    break;
                }
                request.push(byte[0]);
            }
            stream.write_all(response.as_bytes()).unwrap();
            String::from_utf8_lossy(&request).into_owned()
        });
        (endpoint, worker)
    }

    fn descriptor() -> Value {
        json!({
            "protocolVersion": crate::REMOTE_PROTOCOL_VERSION,
            "hostMode": "helper", "desktopId": "child", "label": "Child", "appVersion": "1.0",
            "auth": {"policy": "remote-reachable", "bootstrapMethods": ["one-time-token"],
                "sessionMethods": ["bearer-access-token"], "scopes": ["session:read"]},
            "endpoints": {"httpBaseUrl": "http://127.0.0.1:1234", "wsBaseUrl": "ws://127.0.0.1:1234/ws"}
        })
    }

    #[test]
    fn verifies_real_loopback_descriptor_and_rejects_identity_change() {
        let body = descriptor().to_string();
        let (endpoint, worker) = fixture("200 OK", &body);
        assert_eq!(verify(&endpoint, &json!({})).unwrap(), "child");
        let request = worker.join().unwrap();
        assert!(request.starts_with("GET /.well-known/poracode/environment "));
        assert!(!request.to_ascii_lowercase().contains("authorization:"));
        let (endpoint, worker) = fixture("200 OK", &body);
        assert_eq!(
            verify(&endpoint, &json!({"childIdentity":{"desktopId":"other"}})),
            Err(VerifyError::Changed)
        );
        worker.join().unwrap();
    }

    #[test]
    fn rejects_invalid_descriptor_redirect_and_non_loopback() {
        let mut wrong = descriptor();
        wrong["hostMode"] = json!("desktop");
        let (endpoint, worker) = fixture("503 Unavailable", "");
        assert_eq!(verify(&endpoint, &json!({})), Err(VerifyError::Unreachable));
        worker.join().unwrap();
        for (status, body) in [
            ("200 OK", wrong.to_string()),
            ("200 OK", "x".repeat(MAX_DESCRIPTOR_BYTES as usize + 1)),
            ("302 Found", String::new()),
        ] {
            let (endpoint, worker) = fixture(status, &body);
            assert!(verify(&endpoint, &json!({})).is_err());
            worker.join().unwrap();
        }
        for endpoint in [
            "http://localhost:1234/",
            "http://example.test/",
            "http://127.0.0.1:1234/path",
            "http://user@127.0.0.1:1234/",
        ] {
            assert!(verify(endpoint, &json!({})).is_err());
        }
    }

    #[test]
    fn a_relayed_descriptor_names_this_host_and_the_verified_child() {
        let parent = ("https://host.example/base", "wss://host.example/base");
        let prefix = "/api/environments/env-1/proxy/";
        let relay = |value: &Value, child: &str| {
            relayed_descriptor(value.to_string().as_bytes(), child, prefix, parent)
        };
        let relayed: Value =
            serde_json::from_slice(&relay(&descriptor(), "child").unwrap()).unwrap();
        let mut expected = descriptor();
        expected["endpoints"] = json!({
            "httpBaseUrl": "https://host.example/api/environments/env-1/proxy/",
            "wsBaseUrl": "wss://host.example/api/environments/env-1/proxy/",
        });
        assert_eq!(relayed, expected);
        assert_eq!(relay(&descriptor(), "other"), Err(VerifyError::Changed));
        let mut bare = descriptor();
        bare.as_object_mut().unwrap().remove("endpoints");
        assert_eq!(relay(&bare, "child"), Err(VerifyError::Invalid));
        assert_eq!(
            relayed_descriptor(b"not json", "child", prefix, parent),
            Err(VerifyError::Invalid)
        );
        assert!(is_descriptor_path("/.well-known/poracode/environment/"));
        assert!(is_descriptor_path("/.well-known/lightcode/environment"));
        assert!(!is_descriptor_path("/api/snapshot"));
    }
}
