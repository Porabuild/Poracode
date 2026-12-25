//! ACP `authenticate` and `logout` against an agent's own server process.

use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::detection::binary::spawn_interactive_probe;

pub(crate) const CANCELLED: &str = "Provider login cancelled.";
/// An agent without the `logout` capability keeps its sign-in.
pub(crate) const LOGOUT_UNSUPPORTED: &str = "ACP logout is not supported by this agent.";

const AUTHENTICATE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const LOGOUT_TIMEOUT: Duration = Duration::from_secs(2 * 60);

/// Sign in with one of the methods the agent advertises. The agent opens its
/// own browser window; this returns when it answers.
pub(crate) fn authenticate(
    command: Command,
    method_id: &str,
    cancel: &AtomicBool,
) -> Result<(), String> {
    with_agent(command, |peer| {
        authenticate_over(peer, method_id, AUTHENTICATE_TIMEOUT, cancel)
    })
}

pub(crate) fn logout(command: Command) -> Result<(), String> {
    with_agent(command, |peer| logout_over(peer, LOGOUT_TIMEOUT))
}

struct Peer<'a> {
    send: &'a dyn Fn(&str) -> bool,
    received: &'a Receiver<Value>,
}

fn with_agent(
    mut command: Command,
    exchange: impl FnOnce(&Peer<'_>) -> Result<(), String>,
) -> Result<(), String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Dropping the probe stops the whole process tree.
    let agent = spawn_interactive_probe(command, "acp-sign-in-stdout", |line| {
        line.starts_with('{')
            .then(|| serde_json::from_str::<Value>(line).ok())
            .flatten()
    })
    .ok_or_else(|| "The ACP agent failed to start.".to_owned())?;
    exchange(&Peer {
        send: &|frame| agent.send(frame).is_some(),
        received: &agent.rx,
    })
}

fn authenticate_over(
    peer: &Peer<'_>,
    method_id: &str,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let initialized = initialize(peer, deadline, cancel)?;
    if !initialized["authMethods"]
        .as_array()
        .is_some_and(|methods| methods.iter().any(|method| method["id"] == method_id))
    {
        return Err(format!("ACP auth method not found: {method_id}"));
    }
    request(
        peer,
        2,
        "authenticate",
        json!({ "methodId": method_id }),
        deadline,
        cancel,
    )?;
    Ok(())
}

fn logout_over(peer: &Peer<'_>, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let cancel = AtomicBool::new(false);
    let initialized = initialize(peer, deadline, &cancel)?;
    let logout = &initialized["agentCapabilities"]["auth"]["logout"];
    if !logout.is_object() && logout.as_bool() != Some(true) {
        return Err(LOGOUT_UNSUPPORTED.to_owned());
    }
    request(peer, 2, "logout", json!({}), deadline, &cancel)?;
    Ok(())
}

fn initialize(peer: &Peer<'_>, deadline: Instant, cancel: &AtomicBool) -> Result<Value, String> {
    request(
        peer,
        1,
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientInfo": { "name": "poracode-auth", "version": env!("CARGO_PKG_VERSION") },
        }),
        deadline,
        cancel,
    )
}

fn request(
    peer: &Peer<'_>,
    id: u64,
    method: &str,
    params: Value,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    let exited = || format!("The ACP agent stopped before answering {method}.");
    if !(peer.send)(&frame.to_string()) {
        return Err(exited());
    }
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(CANCELLED.to_owned());
        }
        if Instant::now() >= deadline {
            return Err(format!("ACP {method} timed out."));
        }
        let message = match peer.received.recv_timeout(Duration::from_millis(100)) {
            Ok(message) => message,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return Err(exited()),
        };
        if message.get("method").is_some() {
            // Nothing is offered to the agent here; refuse rather than leave it
            // waiting.
            if let Some(request_id) = message.get("id").filter(|id| !id.is_null()) {
                let refusal = json!({
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": { "code": -32601, "message": "Method not found" },
                });
                (peer.send)(&refusal.to_string());
            }
            continue;
        }
        if message["id"].as_u64() != Some(id) {
            continue;
        }
        if let Some(error) = message.get("error").filter(|error| !error.is_null()) {
            let detail: String = error["message"]
                .as_str()
                .unwrap_or("unknown error")
                .chars()
                .take(300)
                .collect();
            return Err(format!("ACP {method} failed: {detail}"));
        }
        return Ok(message["result"].clone());
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::sync::mpsc;

    use super::*;

    /// An agent that answers each request with the next reply. Returns the
    /// requests it was sent.
    fn exchange(
        replies: &[Value],
        run: impl FnOnce(&Peer<'_>) -> Result<(), String>,
    ) -> (Result<(), String>, Vec<Value>) {
        let (answers, received) = mpsc::channel();
        let sent = std::cell::RefCell::new(Vec::<Value>::new());
        let remaining = std::cell::RefCell::new(replies.iter());
        let answers = std::cell::RefCell::new(Some(answers));
        let send = |frame: &str| {
            sent.borrow_mut().push(serde_json::from_str(frame).unwrap());
            match remaining.borrow_mut().next() {
                Some(reply) => {
                    if let Some(answers) = answers.borrow().as_ref() {
                        answers.send(reply.clone()).unwrap();
                    }
                }
                // Out of replies: the agent exits.
                None => drop(answers.borrow_mut().take()),
            }
            true
        };
        let result = run(&Peer {
            send: &send,
            received: &received,
        });
        (result, sent.into_inner())
    }

    fn initialized(result: Value) -> Value {
        json!({ "id": 1, "result": result })
    }

    fn sign_in(replies: &[Value], cancelled: bool) -> (Result<(), String>, Vec<Value>) {
        exchange(replies, |peer| {
            authenticate_over(
                peer,
                "login",
                Duration::from_secs(30),
                &AtomicBool::new(cancelled),
            )
        })
    }

    #[test]
    fn authenticates_with_an_advertised_method_only() {
        let methods = initialized(json!({ "authMethods": [{ "id": "login" }] }));
        let (result, sent) = sign_in(&[methods.clone(), json!({ "id": 2, "result": {} })], false);
        assert_eq!(result, Ok(()));
        assert_eq!(sent[1]["method"], "authenticate");
        assert_eq!(sent[1]["params"], json!({ "methodId": "login" }));

        let (result, sent) = sign_in(&[initialized(json!({ "authMethods": [] }))], false);
        assert_eq!(result.unwrap_err(), "ACP auth method not found: login");
        assert_eq!(sent.len(), 1);
    }

    #[test]
    fn reports_refusal_exit_and_cancellation() {
        let methods = initialized(json!({ "authMethods": [{ "id": "login" }] }));
        let refused = json!({ "id": 2, "error": { "code": 1, "message": "denied" } });
        let (result, _) = sign_in(&[methods.clone(), refused], false);
        assert_eq!(result.unwrap_err(), "ACP authenticate failed: denied");

        let (result, _) = sign_in(&[methods], false);
        assert_eq!(
            result.unwrap_err(),
            "The ACP agent stopped before answering authenticate."
        );

        let (result, _) = sign_in(&[], true);
        assert_eq!(result.unwrap_err(), CANCELLED);
    }

    #[test]
    fn logs_out_only_an_agent_that_advertises_logout() {
        let run = |replies: &[Value]| {
            exchange(replies, |peer| logout_over(peer, Duration::from_secs(30)))
        };
        let capable = initialized(json!({ "agentCapabilities": { "auth": { "logout": {} } } }));
        let (result, sent) = run(&[capable, json!({ "id": 2, "result": {} })]);
        assert_eq!(result, Ok(()));
        assert_eq!(sent[1]["method"], "logout");

        let (result, sent) = run(&[initialized(json!({ "agentCapabilities": {} }))]);
        assert_eq!(result.unwrap_err(), LOGOUT_UNSUPPORTED);
        assert_eq!(sent.len(), 1);
    }

    #[test]
    fn requests_from_the_agent_are_refused_while_waiting() {
        let ask = json!({ "id": 9, "method": "session/request_permission" });
        let (result, sent) = exchange(&[ask], |peer| logout_over(peer, Duration::from_secs(30)));
        assert!(result.is_err());
        assert_eq!(sent[1]["id"], 9);
        assert_eq!(sent[1]["error"]["code"], -32601);
    }
}
