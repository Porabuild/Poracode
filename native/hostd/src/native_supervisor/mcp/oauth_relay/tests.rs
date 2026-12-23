use std::io::{BufRead, BufReader, Write};
use std::sync::mpsc;

use super::*;
use crate::db::EmbeddedDb;
use crate::events::EventBus;

/// Answers every request and reports the `Authorization` it arrived with.
fn upstream() -> (String, mpsc::Receiver<String>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let (seen, received) = mpsc::channel();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let stream = stream.unwrap();
            let mut reader = BufReader::new(&stream);
            let mut authorization = String::new();
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap() > 0 && line != "\r\n" {
                if let Some((name, value)) = line.split_once(':')
                    && name.eq_ignore_ascii_case("authorization")
                {
                    authorization = value.trim().to_owned();
                }
                line.clear();
            }
            let _ = seen.send(authorization);
            let _ = (&stream).write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nSet-Cookie: a=b\r\n\
                  Connection: close\r\n\r\nok",
            );
        }
    });
    (url, received)
}

fn sign_in(service: &McpService, url: &str, token: &str) {
    let store = json!({"version":1,"servers":{url:{
        "accessToken":token,"tokenEndpoint":format!("{url}/token"),"savedAtMs":1
    }}});
    std::fs::write(service.base_dir.join("mcp-oauth.json"), store.to_string()).unwrap();
}

fn get(url: &str, bearer: &str) -> u16 {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let response = agent
        .get(url)
        .header("Authorization", bearer)
        .call()
        .unwrap();
    assert!(response.headers().get("set-cookie").is_none());
    response.status().as_u16()
}

#[test]
fn an_agent_keeps_one_address_while_the_token_behind_it_changes() {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.db")).unwrap());
    let service = Arc::new(McpService::new(
        dir.path().to_path_buf(),
        db,
        Arc::new(EventBus::new()),
    ));
    let (url, seen) = upstream();
    sign_in(&service, &url, "first");
    let server = |headers: BTreeMap<String, String>| UserMcpServer {
        id: "docs".to_owned(),
        name: "docs".to_owned(),
        timeout_ms: 30_000,
        disabled_tools: Vec::new(),
        approval_mode: None,
        transport: UserMcpTransport::Http {
            url: url.clone(),
            headers,
        },
    };
    let relayed = || {
        let mut servers = [server(BTreeMap::new())];
        service.relay_authorization(&mut servers, None);
        let UserMcpTransport::Http { url, headers } = servers[0].transport.clone() else {
            unreachable!()
        };
        (url, headers["Authorization"].clone())
    };

    let (address, bearer) = relayed();
    assert!(address.starts_with("http://127.0.0.1:"), "{address}");
    assert_ne!(address, url);
    assert!(!bearer.contains("first"));
    assert_eq!(relayed(), (address.clone(), bearer.clone()));

    assert_eq!(get(&address, &bearer), 200);
    assert_eq!(seen.recv().unwrap(), "Bearer first");
    sign_in(&service, &url, "second");
    assert_eq!(get(&address, &bearer), 200);
    assert_eq!(seen.recv().unwrap(), "Bearer second");

    assert_eq!(get(&address, "Bearer guessed"), 401);
    service.clear_credential(&url).unwrap();
    assert_eq!(get(&address, &bearer), 401);
    assert!(seen.try_recv().is_err());

    // A server with its own credential, or none saved here, is left alone.
    let mut untouched = [server(BTreeMap::from([(
        "authorization".to_owned(),
        "explicit".to_owned(),
    )]))];
    sign_in(&service, &url, "third");
    service.relay_authorization(&mut untouched, None);
    assert!(
        matches!(&untouched[0].transport, UserMcpTransport::Http { url: kept, .. } if *kept == url)
    );
}

#[test]
fn only_the_endpoint_event_is_rewritten() {
    let mut parser = SseEndpoint::default();
    let mut asked = Vec::new();
    let mut rewrite = |endpoint: &str| {
        asked.push(endpoint.to_owned());
        Ok("/route/id".to_owned())
    };
    let mut output = Vec::new();
    for chunk in [
        "\u{feff}: hello\r\n\r\nevent: endpo",
        "int\r\ndata: /messages?s=1\r\n\r",
        "\ndata: {\"keep\":\"/messages\"}\n\n",
    ] {
        output.extend(parser.push(chunk.as_bytes(), &mut rewrite).unwrap());
    }
    assert_eq!(asked, ["/messages?s=1"]);
    let output = String::from_utf8(output).unwrap();
    assert!(output.starts_with("\u{feff}: hello\r\n\r\nevent: endpoint\ndata: /route/id\n\n"));
    assert!(
        output.ends_with("data: {\"keep\":\"/messages\"}\n\n"),
        "{output}"
    );

    let mut endless = SseEndpoint::default();
    assert!(
        endless
            .push(&vec![b'a'; MAX_SSE_ENDPOINT_BYTES + 1], &mut |_| Err(()))
            .is_err()
    );
}
