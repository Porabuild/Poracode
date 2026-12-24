//! OpenCode accounts: the upstream providers its server holds credentials for.
//! Signing one out goes through the server, which owns the store, for the
//! database in use and for the one earlier releases kept.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::detection::providers::opencode::{
    OpenCodeApi, account_rows, legacy, resolve_opencode_binary, start_opencode_server,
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
    let env = BTreeMap::new();
    let server =
        start_opencode_server(&binary, &env).ok_or_else(|| "OpenCode did not start.".to_owned())?;
    server.api.await_activation();
    if let Some(id) = remove {
        legacy::sign_out(&binary, &env, id, &server.api)?;
    }
    let earlier = legacy::sync(&binary, &env, &server.api);
    list(&server.api, &earlier)
}

fn list(api: &OpenCodeApi, earlier: &[legacy::EarlierAccount]) -> Result<Vec<Value>, String> {
    let integrations = api.get("/api/integration")?;
    let integrations = integrations["data"]
        .as_array()
        .ok_or_else(|| "OpenCode sent an unreadable account list.".to_owned())?;
    Ok(account_rows(integrations, earlier))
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
    fn lists_one_row_per_stored_credential() {
        let (api, requests) = server(vec![(200, integrations())]);
        let rows = list(&api, &[]).unwrap();
        assert_eq!(
            rows,
            [json!({ "id": "cred_1", "label": "Anthropic", "detail": "Work" })]
        );
        let requests = requests.join().unwrap();
        assert!(requests[0].starts_with("GET /api/integration?location"));
    }

    #[test]
    fn a_refused_listing_is_an_error() {
        let (api, requests) = server(vec![(401, String::new())]);
        assert_eq!(
            list(&api, &[]).unwrap_err(),
            "OpenCode answered with status 401."
        );
        requests.join().unwrap();
    }

    #[test]
    fn only_loopback_servers_receive_the_password() {
        assert!(OpenCodeApi::new("http://example.com:80", "password").is_none());
    }
}
