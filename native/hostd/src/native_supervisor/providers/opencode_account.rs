//! OpenCode accounts: the upstream providers its server holds credentials for.
//! Signing one out goes through the server, which owns the store.

use std::collections::BTreeMap;

use serde_json::{Map, Value};

use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::detection::providers::opencode::{
    OpenCodeApi, resolve_opencode_binary, start_opencode_server,
};

pub(super) fn manage_credentials(
    target: &AgentTarget,
    remove: Option<&str>,
) -> Result<Vec<Value>, String> {
    if *target != AgentTarget::Native {
        return Err(
            "Managing OpenCode accounts inside WSL is not supported yet. Run `opencode auth logout` in the distro."
                .to_owned(),
        );
    }
    let (binary, _) =
        resolve_opencode_binary(None).ok_or_else(|| "OpenCode is not installed.".to_owned())?;
    let server = start_opencode_server(&binary, &BTreeMap::new())
        .ok_or_else(|| "OpenCode did not start.".to_owned())?;
    server.api.await_activation();
    manage(&server.api, remove)
}

fn manage(api: &OpenCodeApi, remove: Option<&str>) -> Result<Vec<Value>, String> {
    if let Some(id) = remove {
        // The id becomes a path segment of the request.
        if !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err("Unknown OpenCode credential.".to_owned());
        }
        api.delete(&format!("/api/credential/{id}"))?;
    }
    let integrations = api.get("/api/integration")?;
    let integrations = integrations["data"]
        .as_array()
        .ok_or_else(|| "OpenCode sent an unreadable account list.".to_owned())?;
    Ok(credential_rows(integrations))
}

/// One row per stored credential: a provider can hold several, each removed by
/// its own id. Environment keys are not stored credentials.
fn credential_rows(integrations: &[Value]) -> Vec<Value> {
    let mut rows = Vec::new();
    for integration in integrations {
        let name = integration["name"].as_str().unwrap_or_default().trim();
        let label = if name.is_empty() {
            integration["id"].as_str().unwrap_or_default()
        } else {
            name
        };
        for connection in integration["connections"].as_array().into_iter().flatten() {
            if connection["type"] != "credential" {
                continue;
            }
            let Some(id) = connection["id"].as_str() else {
                continue;
            };
            let mut row = Map::from_iter([
                ("id".to_owned(), Value::from(id)),
                ("label".to_owned(), Value::from(label)),
            ]);
            let detail = connection["label"].as_str().unwrap_or_default().trim();
            if !detail.is_empty() && detail != name {
                row.insert("detail".to_owned(), Value::from(detail));
            }
            rows.push(Value::Object(row));
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    use serde_json::json;

    use super::*;
    use crate::socket::PrivateClone as _;

    /// Answers one request per response and returns the request lines.
    fn server(responses: Vec<(u16, String)>) -> (OpenCodeApi, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = thread::spawn(move || {
            responses
                .into_iter()
                .map(|(status, body)| {
                    let (mut stream, _) = listener.accept().unwrap();
                    let mut reader = BufReader::new(stream.try_clone_private().unwrap());
                    let mut request = String::new();
                    reader.read_line(&mut request).unwrap();
                    let mut header = String::new();
                    while reader.read_line(&mut header).unwrap() > 2 {
                        header.clear();
                    }
                    write!(
                        stream,
                        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                    request.trim().to_owned()
                })
                .collect()
        });
        (OpenCodeApi::new(&base, "password").unwrap(), handle)
    }

    fn integrations() -> String {
        json!({ "data": [
            { "id": "anthropic", "name": "Anthropic", "connections": [
                { "type": "credential", "id": "cred_1", "label": "Work" },
                { "type": "env", "name": "ANTHROPIC_API_KEY" },
            ] },
            { "id": "openai", "name": "OpenAI", "connections": [
                { "type": "env", "name": "OPENAI_API_KEY" },
            ] },
        ] })
        .to_string()
    }

    #[test]
    fn removes_one_credential_and_lists_stored_ones() {
        let (api, requests) = server(vec![(204, String::new()), (200, integrations())]);
        let rows = manage(&api, Some("cred_2")).unwrap();
        assert_eq!(
            rows,
            [json!({ "id": "cred_1", "label": "Anthropic", "detail": "Work" })]
        );
        let requests = requests.join().unwrap();
        assert_eq!(requests[0], "DELETE /api/credential/cred_2 HTTP/1.1");
        assert!(requests[1].starts_with("GET /api/integration?location"));
    }

    #[test]
    fn a_refused_removal_is_an_error() {
        let (api, requests) = server(vec![(401, String::new())]);
        assert_eq!(
            manage(&api, Some("cred_1")).unwrap_err(),
            "OpenCode answered with status 401."
        );
        requests.join().unwrap();
        assert!(manage(&api, Some("../integration")).is_err());
    }

    #[test]
    fn only_loopback_servers_receive_the_password() {
        assert!(OpenCodeApi::new("http://example.com:80", "password").is_none());
    }
}
