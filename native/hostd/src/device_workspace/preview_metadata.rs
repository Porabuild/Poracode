use std::io::Read;
use std::net::IpAddr;

use serde_json::{Value, json};
use url::Url;

use crate::http_v3::V3Response;

fn unavailable() -> V3Response {
    V3Response::error(
        503,
        "device_preview_unavailable",
        "The device-preview helper is unavailable. Reopen the preview.",
    )
}

fn android_url(origin: &str, serial: &str) -> Option<Url> {
    let digits = serial.strip_prefix("emulator-")?;
    if digits.is_empty() || serial.len() > 256 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut url = Url::parse(origin).ok()?;
    let host = url
        .host_str()?
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
        .ok()?;
    if url.scheme() != "http"
        || !host.is_loopback()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    url.set_path("/vendor/serve-emu/api");
    url.query_pairs_mut().append_pair("device", serial);
    Some(url)
}

fn android_size(value: &Value) -> Option<Value> {
    let dimension = |name| {
        value["size"][name]
            .as_u64()
            .filter(|n| (1..=16384).contains(n))
    };
    Some(json!({
        "size": {"width": dimension("width")?, "height": dimension("height")?},
        "stream": {"transport": "websocket"},
    }))
}

pub(super) fn android(origin: &str, token: &str, serial: &str, devices: bool) -> V3Response {
    let Some(url) = android_url(origin, serial) else {
        return unavailable();
    };
    if token.is_empty() || token.len() > 8192 || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return unavailable();
    }
    if devices {
        return V3Response::json(
            200,
            json!({"devices": [{"serial": serial}], "defaultSerial": serial}),
        );
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(super::PREVIEW_HTTP_TIMEOUT))
        .build()
        .into();
    let Ok(response) = agent
        .get(url.as_str())
        .header("Authorization", &format!("Bearer {token}"))
        .call()
    else {
        return unavailable();
    };
    if !response.status().is_success() {
        return unavailable();
    }
    let mut bytes = Vec::new();
    if response
        .into_body()
        .as_reader()
        .take(128 * 1024 + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > 128 * 1024
    {
        return unavailable();
    }
    let Some(metadata) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|v| android_size(&v))
    else {
        return unavailable();
    };
    V3Response::json(200, metadata)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::socket::PrivateClone as _;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn only_bound_loopback_origins_and_emulator_serials_are_accepted() {
        for origin in [
            "https://127.0.0.1:1234",
            "http://example.test:1234",
            "http://192.0.2.1:1234",
            "http://user@127.0.0.1:1234",
            "http://127.0.0.1:1234/path",
            "http://127.0.0.1:1234/?x=1",
            "http://127.0.0.1:1234/#fragment",
        ] {
            assert!(android_url(origin, "emulator-5554").is_none());
        }
        for serial in ["", "phone", "emulator-", "emulator-5554&device=other"] {
            assert!(android_url("http://127.0.0.1:1234", serial).is_none());
        }
        assert!(android_url("http://[::1]:1234", "emulator-5554").is_some());
    }

    #[test]
    fn returns_only_the_bound_device_without_contacting_the_hub() {
        let response = android("http://127.0.0.1:1", "fixture-token", "emulator-5554", true);
        assert_eq!(response.status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&response.body).unwrap(),
            json!({"devices": [{"serial": "emulator-5554"}], "defaultSerial": "emulator-5554"})
        );
    }

    #[test]
    fn metadata_uses_fixed_path_and_only_returns_validated_size() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone_private().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(
                line.trim(),
                "GET /vendor/serve-emu/api?device=emulator-5554 HTTP/1.1"
            );
            let mut authorized = false;
            loop {
                line.clear();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                authorized |= line
                    .trim()
                    .eq_ignore_ascii_case("authorization: Bearer fixture-token");
            }
            assert!(authorized);
            let body =
                r#"{"size":{"width":1080,"height":1920,"extra":"private"},"token":"private"}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let response = android(&origin, "fixture-token", "emulator-5554", false);
        server.join().unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&response.body).unwrap(),
            json!({"size": {"width": 1080, "height": 1920}, "stream": {"transport": "websocket"}})
        );
        assert!(android_size(&json!({"size": {"width": 0, "height": 10}})).is_none());
        assert!(android_size(&json!({"size": {"width": 16385, "height": 10}})).is_none());
    }
}
