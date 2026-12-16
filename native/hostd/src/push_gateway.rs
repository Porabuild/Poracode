//! Bounded one-shot transport for the hosted push gateway.
//!
//! The endpoint is fixed to `/api/push`; redirects are never followed and
//! diagnostics never include request content or transport details.

use std::io::{self, Read, Write};
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use url::Url;

const MAX_REQUEST_BYTES: usize = 1024 * 1024;
const MAX_PUSH_BODY_BYTES: usize = 512 * 1024;
const MAX_CONFIG_RESPONSE_BYTES: usize = 16 * 1024;
const MAX_REPLY_BYTES: usize = 32 * 1024;
const MAX_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    url: String,
    method: String,
    #[serde(default)]
    body: Option<String>,
    timeout_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
}

/// Serve one bounded push gateway request from stdin.
pub fn serve() -> Result<(), String> {
    let mut input = Vec::with_capacity(4096);
    io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|_| "unable to read push gateway request".to_owned())?;
    let reply = if input.len() > MAX_REQUEST_BYTES {
        error("invalid-request")
    } else {
        match serde_json::from_slice::<Request>(&input) {
            Ok(request) => perform(&request),
            Err(_) => error("invalid-request"),
        }
    };
    let mut output = serde_json::to_vec(&reply).map_err(|_| "unable to encode push response")?;
    if output.len() > MAX_REPLY_BYTES {
        output = serde_json::to_vec(&error("response-too-large"))
            .map_err(|_| "unable to encode push response")?;
    }
    output.push(b'\n');
    io::stdout()
        .write_all(&output)
        .and_then(|()| io::stdout().flush())
        .map_err(|_| "unable to write push gateway response".to_owned())
}

fn error(code: &'static str) -> Reply {
    Reply {
        ok: false,
        status: None,
        body_base64: None,
        error: Some(code),
    }
}

fn endpoint_url(value: &str) -> Result<Url, &'static str> {
    if value.len() > 4096 {
        return Err("invalid-request");
    }
    let url = Url::parse(value).map_err(|_| "invalid-request")?;
    if url.path() != "/api/push"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("invalid-request");
    }
    match url.scheme() {
        "https" if url.host_str().is_some() => Ok(url),
        "http" if url.host().is_some_and(is_loopback_host) => Ok(url),
        _ => Err("invalid-request"),
    }
}

fn is_loopback_host(host: url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(address) => address.is_loopback(),
        url::Host::Ipv6(address) => address.is_loopback(),
        url::Host::Domain(_) => false,
    }
}

fn validate_request(request: &Request) -> Result<(Url, Duration), &'static str> {
    let url = endpoint_url(&request.url)?;
    if !matches!(request.method.as_str(), "GET" | "POST")
        || request.timeout_ms == 0
        || request.timeout_ms > MAX_TIMEOUT_MS
    {
        return Err("invalid-request");
    }
    match (request.method.as_str(), request.body.as_deref()) {
        ("GET", None) => {}
        ("POST", Some(body)) if body.len() <= MAX_PUSH_BODY_BYTES => {}
        _ => return Err("invalid-request"),
    }
    Ok((url, Duration::from_millis(request.timeout_ms)))
}

fn perform(request: &Request) -> Reply {
    let Ok((url, timeout)) = validate_request(request) else {
        return error("invalid-request");
    };
    let tls = match poracode_forge_http::tls_config() {
        Ok(tls) => tls,
        Err(_) => return error("request-failed"),
    };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_idle_connections(0)
        .user_agent("")
        .accept("*/*")
        .tls_config(tls)
        .timeout_global(Some(timeout))
        .build()
        .into();

    let mut builder = ureq::http::Request::builder()
        .method(request.method.as_str())
        .uri(url.as_str());
    if request.method == "POST" {
        builder = builder.header("content-type", "application/json");
    }
    let response = match request.body.as_deref() {
        Some(body) => {
            let Ok(message) = builder.body(body.as_bytes().to_vec()) else {
                return error("invalid-request");
            };
            agent.run(message)
        }
        None => {
            let Ok(message) = builder.body(()) else {
                return error("invalid-request");
            };
            agent.run(message)
        }
    };
    let Ok(response) = response else {
        return error("request-failed");
    };
    let status = response.status().as_u16();
    if request.method == "POST" || !(200..300).contains(&status) {
        return Reply {
            ok: true,
            status: Some(status),
            body_base64: None,
            error: None,
        };
    }

    let mut body = Vec::with_capacity(1024);
    let mut response_body = response.into_body();
    if response_body
        .as_reader()
        .take((MAX_CONFIG_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut body)
        .is_err()
    {
        return error("request-failed");
    }
    if body.len() > MAX_CONFIG_RESPONSE_BYTES {
        return error("response-too-large");
    }
    Reply {
        ok: true,
        status: Some(status),
        body_base64: Some(base64::engine::general_purpose::STANDARD.encode(body)),
        error: None,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    fn fixture(status: u16, headers: &str, body: &[u8]) -> String {
        format!(
            "{}/api/push",
            crate::http_fixture::fixture(status, headers, body)
        )
    }

    #[test]
    fn restricts_endpoint_to_https_or_literal_loopback_http() {
        assert!(endpoint_url("https://push.example/api/push").is_ok());
        assert!(endpoint_url("http://127.0.0.1:8123/api/push").is_ok());
        assert!(endpoint_url("http://[::1]:8123/api/push").is_ok());
        for value in [
            "http://push.example/api/push",
            "http://localhost/api/push",
            "https://push.example/other",
            "https://user:secret@push.example/api/push",
            "https://push.example/api/push?token=secret",
            "https://push.example/api/push#fragment",
        ] {
            assert!(endpoint_url(value).is_err());
        }
    }

    #[test]
    fn synthetic_get_fixture_returns_bounded_config_body() {
        let url = fixture(
            200,
            "Content-Type: application/json\r\n",
            br#"{"publicKey":"fixture"}"#,
        );
        let reply = perform(&Request {
            url,
            method: "GET".into(),
            body: None,
            timeout_ms: 1_000,
        });
        assert!(reply.ok);
        assert_eq!(reply.status, Some(200));
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(reply.body_base64.unwrap())
                .unwrap(),
            br#"{"publicKey":"fixture"}"#
        );
    }

    #[test]
    fn synthetic_post_fixture_returns_status_without_response_body() {
        let url = fixture(
            410,
            "Content-Type: text/plain\r\n",
            b"provider response detail",
        );
        let reply = perform(&Request {
            url,
            method: "POST".into(),
            body: Some("{\"token\":\"fixture\"}".into()),
            timeout_ms: 1_000,
        });
        assert!(reply.ok);
        assert_eq!(reply.status, Some(410));
        assert!(reply.body_base64.is_none());
    }

    #[test]
    fn redirect_status_is_returned_without_following_location() {
        let url = fixture(
            302,
            "Location: https://redirect.invalid/api/push\r\n",
            b"redirect body",
        );
        let reply = perform(&Request {
            url,
            method: "GET".into(),
            body: None,
            timeout_ms: 1_000,
        });
        assert!(reply.ok);
        assert_eq!(reply.status, Some(302));
        assert!(reply.body_base64.is_none());
    }
}
