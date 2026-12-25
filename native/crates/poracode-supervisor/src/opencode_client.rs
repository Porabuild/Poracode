//! OpenCode loopback HTTP/1.1 and SSE client (performance-plan Phase 6.5).
//!
//! OpenCode's local server exposes a small JSON API and an SSE event stream.
//! This client speaks HTTP/1.1 over [`std::net::TcpStream`] directly, so it
//! adds no dependency beyond `serde`, `serde_json`, and `std`. It covers
//! `POST /api/session`, `POST /api/session/{id}/prompt`, and
//! `GET /api/event`.
//!
//! The SSE parser is incremental: it accepts any [`Read`], dispatches an
//! `event:`/`data:` block at each blank line, ignores comments and unknown
//! fields, and joins multi-line `data:` values with `\n`. A chunked response
//! is decoded by [`ChunkedReader`] before the same parser sees it.
//!
//! ## Example
//!
//! ```no_run
//! use std::net::{IpAddr, Ipv4Addr, SocketAddr};
//! use poracode_supervisor::opencode_client::{OpenCodeClient, OpenCodeCreateSession};
//!
//! let client = OpenCodeClient::new(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 4096));
//! let session = client
//!     .create_session(&OpenCodeCreateSession::new().with_title("poracode"))
//!     .expect("create session");
//! client.send_prompt(&session.id, "Hello").expect("prompt");
//! ```

use std::collections::HashSet;
use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// Default connect and read/write timeout.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// Hard cap on an HTTP response body read by this client.
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Hard cap on an HTTP response head read by this client.
const MAX_HEADER_BYTES: usize = 64 * 1024;

/// One `POST /api/session` request.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct OpenCodeCreateSession {
    /// Session title.
    pub title: Option<String>,
    /// Directory the session is scoped to.
    pub directory: Option<String>,
}

impl OpenCodeCreateSession {
    /// Empty session parameters.
    pub fn new() -> Self {
        Self::default()
    }

    /// Set the session title.
    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }

    /// Set the session's directory location.
    pub fn with_directory(mut self, directory: impl Into<String>) -> Self {
        self.directory = Some(directory.into());
        self
    }

    fn to_json(&self) -> Value {
        let mut body = json!({});
        if let Some(title) = &self.title {
            body["title"] = json!(title);
        }
        if let Some(directory) = &self.directory {
            body["location"] = json!({ "directory": directory });
        }
        body
    }
}

/// A created OpenCode session.
#[derive(Clone, Debug, PartialEq)]
pub struct OpenCodeSession {
    /// `ses_...` session id.
    pub id: String,
    /// The raw response object, so callers can reach vendor fields.
    pub raw: Value,
}

/// Why an OpenCode HTTP/SSE call failed.
#[derive(Debug)]
pub enum OpenCodeClientError {
    /// The transport failed.
    Io(io::Error),
    /// The response head was not valid HTTP/1.x.
    MalformedResponse(String),
    /// The server answered with a non-2xx status.
    HttpStatus {
        /// HTTP status code.
        status: u16,
        /// Lossy UTF-8 response body, for diagnostics.
        body: String,
    },
    /// A JSON response body was not valid JSON.
    MalformedJson {
        /// What was being parsed.
        context: &'static str,
        /// Lossy UTF-8 response body.
        body: String,
        /// JSON parser message.
        message: String,
    },
    /// The JSON was valid but not the shape the endpoint requires.
    InvalidMessage(String),
}

impl fmt::Display for OpenCodeClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "OpenCode transport error: {error}"),
            Self::MalformedResponse(message) => {
                write!(f, "malformed OpenCode HTTP response: {message}")
            }
            Self::HttpStatus { status, body } => {
                write!(f, "OpenCode HTTP status {status}: {body}")
            }
            Self::MalformedJson {
                context, message, ..
            } => write!(f, "malformed JSON in {context}: {message}"),
            Self::InvalidMessage(message) => {
                write!(f, "invalid OpenCode response: {message}")
            }
        }
    }
}

impl std::error::Error for OpenCodeClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for OpenCodeClientError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// A blocking OpenCode client for a loopback server address.
#[derive(Clone)]
pub struct OpenCodeClient {
    address: SocketAddr,
    authorization: Option<String>,
    timeout: Duration,
}

impl OpenCodeClient {
    /// Build a client for the server at `address`.
    pub fn new(address: SocketAddr) -> Self {
        Self {
            address,
            authorization: None,
            timeout: DEFAULT_TIMEOUT,
        }
    }

    /// Send a pre-encoded `Authorization` header on every request.
    pub fn with_authorization(mut self, authorization: impl Into<String>) -> Self {
        self.authorization = Some(authorization.into());
        self
    }

    /// Change the connect and read/write timeout.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Create a session and return its id.
    pub fn create_session(
        &self,
        params: &OpenCodeCreateSession,
    ) -> Result<OpenCodeSession, OpenCodeClientError> {
        let body = params.to_json();
        let mut response = self
            .request_json("POST", "/api/session", Some(&body))?
            .ok_or_else(|| invalid("session create response is empty"))?;
        let response = response
            .get_mut("data")
            .map(Value::take)
            .unwrap_or(response);
        let id = response
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| invalid("session create response is missing a string id"))?;
        Ok(OpenCodeSession {
            id: id.to_owned(),
            raw: response,
        })
    }

    /// Fetch an existing session (`GET /api/session/{id}`) for resume verification.
    pub fn get_session(&self, session_id: &str) -> Result<OpenCodeSession, OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        let path = format!("/api/session/{}", encode_path_segment(session_id));
        let mut response = self
            .request_json("GET", &path, None)?
            .ok_or_else(|| invalid("session get response is empty"))?;
        let response = response
            .get_mut("data")
            .map(Value::take)
            .unwrap_or(response);
        let id = response
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| invalid("session get response is missing a string id"))?;
        Ok(OpenCodeSession {
            id: id.to_owned(),
            raw: response,
        })
    }

    /// Interrupt an in-flight session turn (`POST /api/session/{id}/interrupt`).
    pub fn interrupt_session(&self, session_id: &str) -> Result<bool, OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        let path = format!("/api/session/{}/interrupt", encode_path_segment(session_id));
        self.request_json("POST", &path, Some(&json!({})))?
            .and_then(|value| value["interrupted"].as_bool())
            .ok_or_else(|| invalid("interrupt response is missing interrupted"))
    }

    /// Switch the session model and optional reasoning variant.
    pub fn switch_model(
        &self,
        session_id: &str,
        provider_id: &str,
        model_id: &str,
        variant: Option<&str>,
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() || provider_id.is_empty() || model_id.is_empty() {
            return Err(invalid("session and model identifiers must not be empty"));
        }
        let path = format!("/api/session/{}/model", encode_path_segment(session_id));
        let mut model = json!({ "providerID": provider_id, "id": model_id });
        if let Some(variant) = variant.filter(|v| !v.is_empty()) {
            model["variant"] = json!(variant);
        }
        self.request_json("POST", &path, Some(&json!({ "model": model })))?;
        Ok(())
    }

    /// Switch the agent that runs the session's next turn (`plan`, `build`).
    pub fn switch_agent(&self, session_id: &str, agent: &str) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() || agent.is_empty() {
            return Err(invalid("session and agent identifiers must not be empty"));
        }
        let path = format!("/api/session/{}/agent", encode_path_segment(session_id));
        self.request_json("POST", &path, Some(&json!({ "agent": agent })))?;
        Ok(())
    }

    /// Replace the session's permission rules.
    pub fn set_permissions(
        &self,
        session_id: &str,
        rules: &[Value],
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        let path = format!("/api/session/{}", encode_path_segment(session_id));
        self.request_json("PATCH", &path, Some(&json!({ "permissions": rules })))?;
        Ok(())
    }

    /// Whether the server has finished activating its plugins, which it
    /// reports by listing them.
    pub fn plugins_ready(&self, directory: &str) -> Result<bool, OpenCodeClientError> {
        let path = format!(
            "/api/plugin?location%5Bdirectory%5D={}",
            encode_path_segment(directory)
        );
        let response = self.request_json("GET", &path, None)?;
        Ok(response
            .as_ref()
            .and_then(|value| value["data"].as_array())
            .is_some_and(|plugins| !plugins.is_empty()))
    }

    /// Answer one prompt without a tool loop (`POST /api/session/{id}/generate`).
    pub fn generate(&self, session_id: &str, prompt: &str) -> Result<String, OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        let path = format!("/api/session/{}/generate", encode_path_segment(session_id));
        let response = self.request_json("POST", &path, Some(&json!({ "prompt": prompt })))?;
        response
            .as_ref()
            .and_then(|value| value["data"]["text"].as_str())
            .map(str::to_owned)
            .ok_or_else(|| invalid("generate response has no text"))
    }

    /// Remove a session and its history (`DELETE /api/session/{id}`).
    pub fn delete_session(&self, session_id: &str) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        let path = format!("/api/session/{}", encode_path_segment(session_id));
        self.request_json("DELETE", &path, None)?;
        Ok(())
    }

    /// Send one prompt to a session.
    pub fn send_prompt(&self, session_id: &str, text: &str) -> Result<(), OpenCodeClientError> {
        self.post_prompt(session_id, text, &[], &[], false)
    }

    /// Steer the active execution through the V2 prompt endpoint.
    pub fn steer_prompt(&self, session_id: &str, text: &str) -> Result<(), OpenCodeClientError> {
        self.post_prompt(session_id, text, &[], &[], true)
    }

    /// Send or steer a prompt with `files`, `{uri, name}` references the
    /// server reads itself, and `skills`, `{id}` references to its own skills.
    pub fn send_prompt_with_attachments(
        &self,
        session_id: &str,
        text: &str,
        files: &[Value],
        skills: &[Value],
        steer: bool,
    ) -> Result<(), OpenCodeClientError> {
        self.post_prompt(session_id, text, files, skills, steer)
    }

    fn post_prompt(
        &self,
        session_id: &str,
        text: &str,
        files: &[Value],
        skills: &[Value],
        steer: bool,
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        if text.trim().is_empty() {
            return Err(invalid("prompt text must not be empty"));
        }
        let path = format!("/api/session/{}/prompt", encode_path_segment(session_id));
        let body = prompt_body(json!({ "text": text }), files, skills, steer);
        self.request_json("POST", &path, Some(&body))?;
        Ok(())
    }

    /// Summarize the session's history (`POST /api/session/{id}/compact`).
    pub fn compact_session(
        &self,
        session_id: &str,
        steer: bool,
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        let path = format!("/api/session/{}/compact", encode_path_segment(session_id));
        let body = prompt_body(json!({}), &[], &[], steer);
        self.request_json("POST", &path, Some(&body))?;
        Ok(())
    }

    /// List the models the server offers in a project directory.
    pub fn list_models(&self, directory: &str) -> Result<Value, OpenCodeClientError> {
        let path = format!(
            "/api/model?location%5Bdirectory%5D={}",
            encode_path_segment(directory)
        );
        self.request_json("GET", &path, None)?
            .ok_or_else(|| invalid("model catalog is empty"))
    }

    /// List commands registered for the session's project directory.
    pub fn list_commands(&self, directory: &str) -> Result<Value, OpenCodeClientError> {
        let path = format!(
            "/api/command?location%5Bdirectory%5D={}",
            encode_path_segment(directory)
        );
        self.request_json("GET", &path, None)?
            .ok_or_else(|| invalid("command catalog is empty"))
    }

    /// List the skills of a project directory.
    pub fn list_skills(&self, directory: &str) -> Result<Value, OpenCodeClientError> {
        let path = format!(
            "/api/skill?location%5Bdirectory%5D={}",
            encode_path_segment(directory)
        );
        self.request_json("GET", &path, None)?
            .ok_or_else(|| invalid("skill catalog is empty"))
    }

    /// List the agents of a project directory.
    pub fn list_agents(&self, directory: &str) -> Result<Value, OpenCodeClientError> {
        let path = format!(
            "/api/agent?location%5Bdirectory%5D={}",
            encode_path_segment(directory)
        );
        self.request_json("GET", &path, None)?
            .ok_or_else(|| invalid("agent catalog is empty"))
    }

    /// Read configuration documents for the project directory.
    pub fn goal_config(&self, directory: &str) -> Result<Value, OpenCodeClientError> {
        let path = format!(
            "/api/config?location%5Bdirectory%5D={}",
            encode_path_segment(directory)
        );
        self.request_json("GET", &path, None)?
            .ok_or_else(|| invalid("configuration catalog is empty"))
    }

    /// Read the built-in goal for this session, when supported.
    pub fn native_goal(
        &self,
        directory: &str,
        session_id: &str,
    ) -> Result<Option<Value>, OpenCodeClientError> {
        let path = format!(
            "/api/rpc/opencode.goal/get?location%5Bdirectory%5D={}",
            encode_path_segment(directory)
        );
        let result = self.request_json(
            "POST",
            &path,
            Some(&json!({"input": {"sessionID": session_id}})),
        )?;
        Ok(result.and_then(|value| value.get("output").cloned()))
    }

    /// Execute a registered slash command without sending a chat prompt.
    pub fn session_command(
        &self,
        session_id: &str,
        name: &str,
        text: &str,
    ) -> Result<(), OpenCodeClientError> {
        self.session_command_with_attachments(session_id, name, text, &[], &[], false)
    }

    /// [`Self::session_command`] with a prompt's `files`, `skills` and delivery.
    pub fn session_command_with_attachments(
        &self,
        session_id: &str,
        name: &str,
        text: &str,
        files: &[Value],
        skills: &[Value],
        steer: bool,
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() || name.trim().is_empty() {
            return Err(invalid("session id and command name must not be empty"));
        }
        let path = format!("/api/session/{}/command", encode_path_segment(session_id));
        let body = prompt_body(json!({"name": name, "text": text}), files, skills, steer);
        let body = serde_json::to_vec(&body).map_err(|error| invalid(error.to_string()))?;
        let stream = self
            .send_http_request("POST", &path, Some(&body), Some("application/json"))?
            .into_inner();
        let mut reader = BufReader::new(DeadlineReader {
            stream,
            deadline: Instant::now() + self.timeout,
        });
        let head = read_response_head(&mut reader)?;
        let body = read_response_body(&mut reader, &head)?;
        if !(200..300).contains(&head.status) {
            return Err(OpenCodeClientError::HttpStatus {
                status: head.status,
                body: String::from_utf8_lossy(&body).into_owned(),
            });
        }
        Ok(())
    }

    /// Reply to a pending permission request.
    pub fn reply_permission(
        &self,
        session_id: &str,
        permission_id: &str,
        response: &Value,
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() || permission_id.trim().is_empty() {
            return Err(invalid("session id and permission id must not be empty"));
        }
        let path = format!(
            "/api/session/{}/permission/{}/reply",
            encode_path_segment(session_id),
            encode_path_segment(permission_id)
        );
        let decision = match response
            .get("decision")
            .or_else(|| response.get("optionId"))
            .and_then(Value::as_str)
        {
            Some("accept" | "approve" | "allow" | "once") => "once",
            Some("acceptForSession" | "always") => "always",
            _ => "reject",
        };
        self.request_json(
            "POST",
            &path,
            Some(&serde_json::json!({"decision": decision})),
        )?;
        Ok(())
    }

    /// Reply to or cancel a pending session form.
    pub fn reply_form(
        &self,
        session_id: &str,
        form_id: &str,
        response: &Value,
        reject: bool,
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() || form_id.trim().is_empty() {
            return Err(invalid("session and form ids must not be empty"));
        }
        let path = format!(
            "/api/session/{}/form/{}",
            encode_path_segment(session_id),
            encode_path_segment(form_id)
        );
        if reject {
            self.request_json("DELETE", &path, None)?;
        } else {
            let answers = response
                .get("content")
                .or_else(|| response.get("answers"))
                .and_then(Value::as_object)
                .ok_or_else(|| invalid("a form answer is required"))?;
            let answer: serde_json::Map<String, Value> = answers
                .iter()
                .filter(|(_, value)| {
                    value.is_string()
                        || value.is_number()
                        || value.is_boolean()
                        || value
                            .as_array()
                            .is_some_and(|items| items.iter().all(Value::is_string))
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            self.request_json(
                "POST",
                &format!("{path}/reply"),
                Some(&serde_json::json!({"answer": answer})),
            )?;
        }
        Ok(())
    }

    /// Find the requested user message counting backward from the latest prompt.
    pub fn rollback_boundary(
        &self,
        session_id: &str,
        num_turns: u64,
    ) -> Result<Option<String>, OpenCodeClientError> {
        if session_id.trim().is_empty() {
            return Err(invalid("session id must not be empty"));
        }
        if num_turns == 0 {
            return Ok(None);
        }
        let path = format!("/api/session/{}/message", encode_path_segment(session_id));
        let mut cursor: Option<String> = None;
        let mut cursors = HashSet::new();
        let mut remaining = num_turns;
        loop {
            let limit = remaining.min(200);
            let query = match &cursor {
                Some(cursor) => format!(
                    "?cursor={}&type=user&limit={limit}",
                    encode_path_segment(cursor)
                ),
                None => format!("?order=desc&type=user&limit={limit}"),
            };
            let mut raw = self
                .request_json("GET", &format!("{path}{query}"), None)?
                .ok_or_else(|| invalid("session message response is empty"))?;
            let next = raw["cursor"]["next"].as_str().map(str::to_owned);
            let page = match raw.get_mut("data").map(Value::take).unwrap_or(raw) {
                Value::Array(page) => page,
                _ => return Err(invalid("session message response is missing an array")),
            };
            for message in page {
                let role = message["type"]
                    .as_str()
                    .or_else(|| message["role"].as_str())
                    .or_else(|| message["info"]["role"].as_str());
                if role != Some("user") {
                    continue;
                }
                let Some(id) = message["id"]
                    .as_str()
                    .or_else(|| message["info"]["id"].as_str())
                else {
                    continue;
                };
                remaining -= 1;
                if remaining == 0 {
                    return Ok(Some(id.to_owned()));
                }
            }
            let Some(next) = next else {
                return Ok(None);
            };
            if !cursors.insert(next.clone()) {
                return Err(invalid("session message response repeated a cursor"));
            }
            cursor = Some(next);
        }
    }

    /// Revert conversation messages back to `message_id` without changing files.
    pub fn revert_session(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<(), OpenCodeClientError> {
        if session_id.trim().is_empty() || message_id.trim().is_empty() {
            return Err(invalid("session id and message id must not be empty"));
        }
        let path = format!("/api/session/{}/revert", encode_path_segment(session_id));
        self.request_json(
            "POST",
            &format!("{path}/stage"),
            Some(&json!({ "messageID": message_id, "files": false })),
        )?;
        self.request_json("POST", &format!("{path}/commit"), None)?;
        Ok(())
    }

    /// Open the server-wide SSE event stream.
    pub fn subscribe_events(&self) -> Result<OpenCodeEventStream, OpenCodeClientError> {
        let mut reader =
            self.send_http_request("GET", "/api/event", None, Some("text/event-stream"))?;
        let head = read_response_head(&mut reader)?;
        if !(200..300).contains(&head.status) {
            let body = read_response_body(&mut reader, &head)?;
            return Err(OpenCodeClientError::HttpStatus {
                status: head.status,
                body: String::from_utf8_lossy(&body).into_owned(),
            });
        }
        let body = if header_contains_token(&head.headers, "transfer-encoding", "chunked") {
            OpenCodeEventBody::Chunked(ChunkedReader::new(reader))
        } else {
            OpenCodeEventBody::Full(reader)
        };
        Ok(OpenCodeEventStream {
            sse: SseReader::new(body),
        })
    }

    fn request_json(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Option<Value>, OpenCodeClientError> {
        let encoded = body
            .map(serde_json::to_vec)
            .transpose()
            .map_err(|error| invalid(format!("could not encode request body: {error}")))?;
        let mut reader =
            self.send_http_request(method, path, encoded.as_deref(), Some("application/json"))?;
        let head = read_response_head(&mut reader)?;
        let body = read_response_body(&mut reader, &head)?;
        if !(200..300).contains(&head.status) {
            return Err(OpenCodeClientError::HttpStatus {
                status: head.status,
                body: String::from_utf8_lossy(&body).into_owned(),
            });
        }
        if body.is_empty() {
            return Ok(None);
        }
        serde_json::from_slice(&body).map(Some).map_err(|error| {
            OpenCodeClientError::MalformedJson {
                context: "OpenCode HTTP response",
                body: String::from_utf8_lossy(&body).into_owned(),
                message: error.to_string(),
            }
        })
    }

    fn send_http_request(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        accept: Option<&str>,
    ) -> Result<BufReader<TcpStream>, OpenCodeClientError> {
        let mut stream = TcpStream::connect_timeout(&self.address, self.timeout)?;
        stream.set_read_timeout(Some(self.timeout))?;
        stream.set_write_timeout(Some(self.timeout))?;

        let mut head = format!(
            "{method} {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n",
            self.address
        );
        if let Some(accept) = accept {
            head.push_str(&format!("Accept: {accept}\r\n"));
        }
        if let Some(authorization) = &self.authorization {
            head.push_str(&format!("Authorization: {authorization}\r\n"));
        }
        if let Some(body) = body {
            head.push_str("Content-Type: application/json\r\n");
            head.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        head.push_str("\r\n");

        stream.write_all(head.as_bytes())?;
        if let Some(body) = body {
            stream.write_all(body)?;
        }
        stream.flush()?;
        Ok(BufReader::new(stream))
    }
}

struct DeadlineReader {
    stream: TcpStream,
    deadline: Instant,
}

impl Read for DeadlineReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "OpenCode command deadline exceeded",
            ));
        }
        self.stream.set_read_timeout(Some(remaining))?;
        self.stream.read(buffer)
    }
}

/// The body of one SSE response, identity- or chunked-encoded.
enum OpenCodeEventBody {
    /// The response body is delimited by connection close.
    Full(BufReader<TcpStream>),
    /// The response body uses `Transfer-Encoding: chunked`.
    Chunked(ChunkedReader<BufReader<TcpStream>>),
}

impl Read for OpenCodeEventBody {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Full(reader) => reader.read(buffer),
            Self::Chunked(reader) => reader.read(buffer),
        }
    }
}

/// A live OpenCode SSE stream.
pub struct OpenCodeEventStream {
    sse: SseReader<OpenCodeEventBody>,
}

impl OpenCodeEventStream {
    /// Read the next SSE event.
    ///
    /// Returns `None` when the server closes the stream. Comment-only
    /// keepalives are skipped.
    pub fn next_event(&mut self) -> Result<Option<SseEvent>, OpenCodeClientError> {
        self.sse.next_event()
    }
}

/// One Server-Sent Event.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SseEvent {
    /// Value of the `event:` field, when present.
    pub event: Option<String>,
    /// Joined `data:` lines. Empty when the event carried no data.
    pub data: String,
    /// Value of the `id:` field, when present.
    pub id: Option<String>,
    /// Value of the `retry:` field, when present and numeric.
    pub retry: Option<u64>,
}

/// Incremental SSE parser over any [`Read`].
///
/// Lines are read until a blank line dispatches the accumulated event. A final
/// event without a trailing blank line is dispatched at end of stream.
pub struct SseReader<R: Read> {
    reader: BufReader<R>,
}

impl<R: Read> SseReader<R> {
    /// Parse events from `reader`.
    pub fn new(reader: R) -> Self {
        Self {
            reader: BufReader::new(reader),
        }
    }

    /// Read the next event, or `None` at end of stream.
    pub fn next_event(&mut self) -> Result<Option<SseEvent>, OpenCodeClientError> {
        let mut event: Option<String> = None;
        let mut data_lines: Vec<String> = Vec::new();
        let mut id: Option<String> = None;
        let mut retry: Option<u64> = None;
        let mut event_bytes: usize = 0;

        loop {
            let mut line = String::new();
            let read = read_bounded_line(&mut self.reader, &mut line, MAX_BODY_BYTES)?;
            if read == 0 {
                if event.is_none() && data_lines.is_empty() && id.is_none() && retry.is_none() {
                    return Ok(None);
                }
                return Ok(Some(SseEvent {
                    event,
                    data: data_lines.join("\n"),
                    id,
                    retry,
                }));
            }
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                if event.is_none() && data_lines.is_empty() && id.is_none() && retry.is_none() {
                    continue;
                }
                return Ok(Some(SseEvent {
                    event,
                    data: data_lines.join("\n"),
                    id,
                    retry,
                }));
            }
            if line.starts_with(':') {
                continue;
            }
            event_bytes = event_bytes.saturating_add(line.len().saturating_add(1));
            if event_bytes > MAX_BODY_BYTES {
                return Err(invalid("SSE event exceeds the size limit"));
            }
            let (field, value) = match line.split_once(':') {
                Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
                None => (line, ""),
            };
            match field {
                "event" => event = Some(value.to_owned()),
                "data" => data_lines.push(value.to_owned()),
                "id" => id = Some(value.to_owned()),
                "retry" => retry = value.parse().ok(),
                _ => {}
            }
        }
    }
}

/// A `Read` adapter that decodes HTTP/1.1 chunked transfer encoding.
pub struct ChunkedReader<R: BufRead> {
    reader: R,
    remaining: usize,
    finished: bool,
}

impl<R: BufRead> ChunkedReader<R> {
    /// Decode the chunked body read from `reader`.
    pub fn new(reader: R) -> Self {
        Self {
            reader,
            remaining: 0,
            finished: false,
        }
    }

    fn read_chunk_size(&mut self) -> io::Result<Option<usize>> {
        loop {
            let mut line = String::new();
            if read_bounded_line(&mut self.reader, &mut line, MAX_HEADER_BYTES)? == 0 {
                return Ok(None);
            }
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                continue;
            }
            let size = line.split(';').next().unwrap_or("").trim();
            let size = usize::from_str_radix(size, 16).map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid chunk size: {line}"),
                )
            })?;
            if size == 0 {
                let mut trailer_bytes = 0usize;
                loop {
                    let mut trailer = String::new();
                    let read = read_bounded_line(&mut self.reader, &mut trailer, MAX_HEADER_BYTES)?;
                    if read == 0 {
                        break;
                    }
                    trailer_bytes = trailer_bytes.saturating_add(read);
                    if trailer_bytes > MAX_HEADER_BYTES {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "chunked trailers exceed the size limit",
                        ));
                    }
                    if trailer.trim().is_empty() {
                        break;
                    }
                }
                return Ok(Some(0));
            }
            return Ok(Some(size));
        }
    }
}

impl<R: BufRead> Read for ChunkedReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        if self.finished {
            return Ok(0);
        }
        if self.remaining == 0 {
            match self.read_chunk_size()? {
                Some(0) | None => {
                    self.finished = true;
                    return Ok(0);
                }
                Some(size) => self.remaining = size,
            }
        }
        let limit = self.remaining.min(buffer.len());
        let read = self.reader.read(&mut buffer[..limit])?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "chunked body ended mid-chunk",
            ));
        }
        self.remaining -= read;
        if self.remaining == 0 {
            let mut terminator = [0u8; 2];
            self.reader.read_exact(&mut terminator)?;
            if terminator != *b"\r\n" {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "chunked body chunk is not followed by CRLF",
                ));
            }
        }
        Ok(read)
    }
}

#[derive(Debug)]
struct ResponseHead {
    status: u16,
    headers: Vec<(String, String)>,
}

fn read_response_head<R: BufRead>(reader: &mut R) -> Result<ResponseHead, OpenCodeClientError> {
    let mut status_line = String::new();
    let mut total =
        read_bounded_line(reader, &mut status_line, MAX_HEADER_BYTES).map_err(|error| {
            if error.kind() == io::ErrorKind::InvalidData {
                OpenCodeClientError::MalformedResponse(error.to_string())
            } else {
                OpenCodeClientError::Io(error)
            }
        })?;
    if total == 0 {
        return Err(OpenCodeClientError::MalformedResponse(
            "server closed before the status line".to_owned(),
        ));
    }
    let status_line = status_line.trim_end_matches(['\r', '\n']).to_owned();
    let mut parts = status_line.split_whitespace();
    let version = parts.next().unwrap_or("");
    let status = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") {
        return Err(OpenCodeClientError::MalformedResponse(format!(
            "unsupported status line: {status_line}"
        )));
    }
    let status = status.parse::<u16>().map_err(|_| {
        OpenCodeClientError::MalformedResponse(format!("bad status: {status_line}"))
    })?;

    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        let remaining = MAX_HEADER_BYTES.saturating_sub(total);
        let read = read_bounded_line(reader, &mut line, remaining).map_err(|error| {
            if error.kind() == io::ErrorKind::InvalidData {
                OpenCodeClientError::MalformedResponse(
                    "response head exceeds the size limit".to_owned(),
                )
            } else {
                OpenCodeClientError::Io(error)
            }
        })?;
        total = total.saturating_add(read);
        if total > MAX_HEADER_BYTES {
            return Err(OpenCodeClientError::MalformedResponse(
                "response head exceeds the size limit".to_owned(),
            ));
        }
        if read == 0 {
            return Err(OpenCodeClientError::MalformedResponse(
                "server closed before the header terminator".to_owned(),
            ));
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(OpenCodeClientError::MalformedResponse(format!(
                "invalid header line: {line}"
            )));
        };
        headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
    }
    Ok(ResponseHead { status, headers })
}

fn read_response_body<R: BufRead>(
    reader: &mut R,
    head: &ResponseHead,
) -> Result<Vec<u8>, OpenCodeClientError> {
    if head.status == 204 || head.status == 304 {
        return Ok(Vec::new());
    }
    if header_contains_token(&head.headers, "transfer-encoding", "chunked") {
        let mut chunked = ChunkedReader::new(reader);
        return read_limited(&mut chunked);
    }
    if let Some(length) = content_length(&head.headers)? {
        if length > MAX_BODY_BYTES {
            return Err(invalid(format!(
                "HTTP response body length {length} exceeds the size limit"
            )));
        }
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body)?;
        return Ok(body);
    }
    read_limited(reader)
}

fn content_length(headers: &[(String, String)]) -> Result<Option<usize>, OpenCodeClientError> {
    let Some(value) = header_value(headers, "content-length") else {
        return Ok(None);
    };
    value
        .parse::<usize>()
        .map(Some)
        .map_err(|_| invalid(format!("invalid Content-Length header: {value}")))
}

fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    out: &mut String,
    maximum: usize,
) -> io::Result<usize> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(available.len(), |index| index + 1);
        if bytes.len().saturating_add(take) > maximum {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "response line exceeds the size limit",
            ));
        }
        bytes.extend_from_slice(&available[..take]);
        reader.consume(take);
        if newline.is_some() {
            break;
        }
    }
    let count = bytes.len();
    let text = String::from_utf8(bytes)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    out.push_str(&text);
    Ok(count)
}

fn read_limited<R: Read>(reader: &mut R) -> Result<Vec<u8>, OpenCodeClientError> {
    let mut body = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = reader.read(&mut chunk)?;
        if read == 0 {
            return Ok(body);
        }
        if body.len() + read > MAX_BODY_BYTES {
            return Err(invalid("HTTP response body exceeds the size limit"));
        }
        body.extend_from_slice(&chunk[..read]);
    }
}

fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(header_name, _)| header_name == name)
        .map(|(_, value)| value.as_str())
}

fn header_contains_token(headers: &[(String, String)], name: &str, token: &str) -> bool {
    header_value(headers, name).is_some_and(|value| {
        value
            .split(',')
            .any(|candidate| candidate.trim().eq_ignore_ascii_case(token))
    })
}

/// Adds what a prompt may carry to its `body`.
fn prompt_body(mut body: Value, files: &[Value], skills: &[Value], steer: bool) -> Value {
    if !files.is_empty() {
        body["files"] = json!(files);
    }
    if !skills.is_empty() {
        body["skills"] = json!(skills);
    }
    if steer {
        body["delivery"] = json!("steer");
    }
    body
}

fn encode_path_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn invalid(message: impl Into<String>) -> OpenCodeClientError {
    OpenCodeClientError::InvalidMessage(message.into())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    #[test]
    fn permission_and_form_replies_use_v2_routes() {
        let address = serve_once(|mut stream| {
            let (line, _, body) = read_request(&mut stream);
            assert_eq!(
                line,
                "POST /api/session/ses_1/permission/per_1/reply HTTP/1.1"
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&body).expect("body"),
                serde_json::json!({"decision":"always"})
            );
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("response");
        });
        OpenCodeClient::new(address)
            .reply_permission(
                "ses_1",
                "per_1",
                &serde_json::json!({"optionId":"acceptForSession"}),
            )
            .expect("permission");
        let address = serve_once(|mut stream| {
            let (line, _, body) = read_request(&mut stream);
            assert_eq!(line, "POST /api/session/ses_1/form/frm_1/reply HTTP/1.1");
            assert_eq!(
                serde_json::from_slice::<Value>(&body).expect("body"),
                serde_json::json!({"answer":{"name":"Ada","choices":["a"]}})
            );
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("response");
        });
        OpenCodeClient::new(address)
            .reply_form(
                "ses_1",
                "frm_1",
                &serde_json::json!({"answers":{"name":"Ada","choices":["a"],"invalid":null}}),
                false,
            )
            .expect("form");
        let address = serve_once(|mut stream| {
            let (line, _, _) = read_request(&mut stream);
            assert_eq!(line, "DELETE /api/session/ses_1/form/frm_1 HTTP/1.1");
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("response");
        });
        OpenCodeClient::new(address)
            .reply_form(
                "ses_1",
                "frm_1",
                &serde_json::json!({"action":"cancel"}),
                true,
            )
            .expect("cancel");
    }

    use super::*;
    use std::io::Cursor;
    use std::net::{Ipv4Addr, TcpListener};
    use std::thread;

    fn serve_once(handler: impl FnOnce(TcpStream) + Send + 'static) -> SocketAddr {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind loopback");
        let address = listener.local_addr().expect("listener address");
        thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            handler(stream);
        });
        address
    }

    fn read_request(stream: &mut TcpStream) -> (String, Vec<(String, String)>, Vec<u8>) {
        let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
        let mut request_line = String::new();
        reader.read_line(&mut request_line).expect("request line");
        let mut headers = Vec::new();
        loop {
            let mut line = String::new();
            let read = reader.read_line(&mut line).expect("header line");
            assert!(read > 0, "request headers ended unexpectedly");
            if line == "\r\n" || line == "\n" {
                break;
            }
            let (name, value) = line
                .trim_end_matches(['\r', '\n'])
                .split_once(':')
                .expect("header colon");
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
        }
        let length = headers
            .iter()
            .find(|(name, _)| name == "content-length")
            .map(|(_, value)| value.parse::<usize>().expect("content length"))
            .unwrap_or(0);
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body).expect("request body");
        (request_line.trim_end().to_owned(), headers, body)
    }

    fn write_response(
        stream: &mut TcpStream,
        status: &str,
        content_type: Option<&str>,
        body: &[u8],
    ) {
        let mut head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\n", body.len());
        if let Some(content_type) = content_type {
            head.push_str(&format!("Content-Type: {content_type}\r\n"));
        }
        head.push_str("Connection: close\r\n\r\n");
        stream.write_all(head.as_bytes()).expect("response head");
        stream.write_all(body).expect("response body");
        stream.flush().expect("flush response");
    }

    fn write_chunk(stream: &mut TcpStream, payload: &[u8]) {
        stream
            .write_all(format!("{:X}\r\n", payload.len()).as_bytes())
            .expect("chunk size");
        stream.write_all(payload).expect("chunk body");
        stream.write_all(b"\r\n").expect("chunk terminator");
    }

    #[test]
    fn goal_commands_and_discovery_use_scoped_endpoints() {
        let address = serve_once(|mut stream| {
            let (line, _, body) = read_request(&mut stream);
            assert_eq!(line, "POST /api/session/s%2F1/command HTTP/1.1");
            assert_eq!(
                serde_json::from_slice::<Value>(&body).expect("body"),
                json!({"name":"custom-goal","text":"edit Ship"})
            );
            write_response(&mut stream, "204 No Content", None, b"");
        });
        OpenCodeClient::new(address)
            .session_command("s/1", "custom-goal", "edit Ship")
            .expect("command");
        let address = serve_once(|mut stream| {
            let (line, _, body) = read_request(&mut stream);
            assert_eq!(
                line,
                "POST /api/rpc/opencode.goal/get?location%5Bdirectory%5D=%2Frepo%20a HTTP/1.1"
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&body).expect("body"),
                json!({"input":{"sessionID":"s/1"}})
            );
            write_response(
                &mut stream,
                "200 OK",
                Some("application/json"),
                br#"{"output":null}"#,
            );
        });
        assert_eq!(
            OpenCodeClient::new(address)
                .native_goal("/repo a", "s/1")
                .expect("goal"),
            Some(Value::Null)
        );
    }

    #[test]
    fn create_session_posts_the_title_and_location() {
        let address =
            serve_once(|mut stream| {
                let (request_line, headers, body) = read_request(&mut stream);
                assert_eq!(request_line, "POST /api/session HTTP/1.1");
                assert!(headers.iter().any(|(name, value)| {
                    name == "content-type" && value == "application/json"
                }));
                let body: Value = serde_json::from_slice(&body).expect("request JSON");
                assert_eq!(body["title"], "Poracode");
                assert_eq!(body["location"]["directory"], "/repo");
                write_response(
                    &mut stream,
                    "200 OK",
                    Some("application/json"),
                    br#"{"data":{"id":"ses_abc","title":"Poracode"}}"#,
                );
            });
        let client = OpenCodeClient::new(address);
        let params = OpenCodeCreateSession::new()
            .with_title("Poracode")
            .with_directory("/repo");

        let session = client.create_session(&params).expect("create session");

        assert_eq!(session.id, "ses_abc");
        assert_eq!(session.raw["title"], "Poracode");
    }

    #[test]
    fn rollback_boundary_reads_v2_page_data() {
        let address = serve_once(|mut stream| {
            let (line, _, _) = read_request(&mut stream);
            assert_eq!(
                line,
                "GET /api/session/ses_abc/message?order=desc&type=user&limit=1 HTTP/1.1"
            );
            write_response(&mut stream, "200 OK", Some("application/json"),
                br#"{"data":[{"id":"msg_a","type":"user"}],"cursor":{"previous":null,"next":null}}"#);
        });
        let boundary = OpenCodeClient::new(address)
            .rollback_boundary("ses_abc", 1)
            .expect("boundary");
        assert_eq!(boundary.as_deref(), Some("msg_a"));
    }

    #[test]
    fn rollback_boundary_follows_escaped_user_cursors_and_stops_at_requested_turn() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let server = std::thread::spawn(move || {
            for (expected, body) in [
                (
                    "GET /api/session/ses_abc/message?order=desc&type=user&limit=2 HTTP/1.1",
                    br#"{"data":[{"id":"msg_b","type":"user"}],"cursor":{"next":"a/b +?"}}"#.as_slice(),
                ),
                (
                    "GET /api/session/ses_abc/message?cursor=a%2Fb%20%2B%3F&type=user&limit=1 HTTP/1.1",
                    br#"{"data":[{"info":{"id":"msg_a","role":"user"}}],"cursor":{"next":"unused"}}"#.as_slice(),
                ),
            ] {
                let (mut stream, _) = listener.accept().expect("accept");
                let (line, _, _) = read_request(&mut stream);
                assert_eq!(line, expected);
                write_response(&mut stream, "200 OK", Some("application/json"), body);
            }
        });
        let boundary = OpenCodeClient::new(address)
            .rollback_boundary("ses_abc", 2)
            .expect("boundary");
        server.join().expect("server");
        assert_eq!(boundary.as_deref(), Some("msg_a"));
    }

    #[test]
    fn revert_stages_without_files_then_commits() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let server = std::thread::spawn(move || {
            for stage in [true, false] {
                let (mut stream, _) = listener.accept().expect("accept");
                let (line, _, body) = read_request(&mut stream);
                if stage {
                    assert_eq!(line, "POST /api/session/ses_abc/revert/stage HTTP/1.1");
                    assert_eq!(
                        serde_json::from_slice::<Value>(&body).expect("body"),
                        json!({"messageID":"msg_a","files":false})
                    );
                    write_response(
                        &mut stream,
                        "200 OK",
                        Some("application/json"),
                        br#"{"data":{}}"#,
                    );
                } else {
                    assert_eq!(line, "POST /api/session/ses_abc/revert/commit HTTP/1.1");
                    write_response(&mut stream, "204 No Content", None, b"");
                }
            }
        });
        OpenCodeClient::new(address)
            .revert_session("ses_abc", "msg_a")
            .expect("revert");
        server.join().expect("server");
    }

    #[test]
    fn switch_model_posts_provider_id_model_id_and_variant() {
        let address = serve_once(|mut stream| {
            let (request_line, _, body) = read_request(&mut stream);
            assert_eq!(request_line, "POST /api/session/ses_abc/model HTTP/1.1");
            let body: Value = serde_json::from_slice(&body).expect("request JSON");
            assert_eq!(
                body,
                json!({"model":{"providerID":"vendor","id":"family/model","variant":"low"}})
            );
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("204 response");
        });
        OpenCodeClient::new(address)
            .switch_model("ses_abc", "vendor", "family/model", Some("low"))
            .expect("switch model");
    }

    #[test]
    fn send_prompt_posts_text_and_accepts_no_content() {
        let address = serve_once(|mut stream| {
            let (request_line, _, body) = read_request(&mut stream);
            assert_eq!(request_line, "POST /api/session/ses_abc/prompt HTTP/1.1");
            let body: Value = serde_json::from_slice(&body).expect("request JSON");
            assert_eq!(body, json!({ "text": "Hello" }));
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("204 response");
            stream.flush().expect("flush response");
        });
        let client = OpenCodeClient::new(address);

        client.send_prompt("ses_abc", "Hello").expect("send prompt");
    }

    #[test]
    fn a_prompt_carries_its_file_references() {
        let address = serve_once(|mut stream| {
            let (_, _, body) = read_request(&mut stream);
            let body: Value = serde_json::from_slice(&body).expect("request JSON");
            assert_eq!(
                body,
                json!({ "text": "Look", "files": [{"uri":"file:///a.png", "name":"a.png"}] })
            );
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("204 response");
            stream.flush().expect("flush response");
        });
        let files = [json!({"uri":"file:///a.png", "name":"a.png"})];

        OpenCodeClient::new(address)
            .send_prompt_with_attachments("ses_abc", "Look", &files, &[], false)
            .expect("send prompt");
    }

    #[test]
    fn compact_command_and_skills_use_v2_bodies() {
        let expect = |line: &'static str, expected: Value| {
            serve_once(move |mut stream| {
                let (received, _, body) = read_request(&mut stream);
                assert_eq!(received, line);
                assert_eq!(
                    serde_json::from_slice::<Value>(&body).expect("body"),
                    expected
                );
                stream
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .expect("response");
            })
        };
        let address = expect("POST /api/session/s/compact HTTP/1.1", json!({}));
        OpenCodeClient::new(address)
            .compact_session("s", false)
            .expect("compact");
        let address = expect(
            "POST /api/session/s/compact HTTP/1.1",
            json!({"delivery":"steer"}),
        );
        OpenCodeClient::new(address)
            .compact_session("s", true)
            .expect("steered compact");
        let address = expect(
            "POST /api/session/s/command HTTP/1.1",
            json!({"name":"team/review", "text":"", "skills":[{"id":"guide"}], "delivery":"steer"}),
        );
        OpenCodeClient::new(address)
            .session_command_with_attachments(
                "s",
                "team/review",
                "",
                &[],
                &[json!({"id":"guide"})],
                true,
            )
            .expect("command");
        let address = expect(
            "POST /api/session/s/prompt HTTP/1.1",
            json!({"text":"Review", "skills":[{"id":"review"}]}),
        );
        OpenCodeClient::new(address)
            .send_prompt_with_attachments("s", "Review", &[], &[json!({"id":"review"})], false)
            .expect("skill prompt");
    }

    #[test]
    fn steer_prompt_uses_v2_delivery() {
        let address = serve_once(|mut stream| {
            let (line, _, body) = read_request(&mut stream);
            assert_eq!(line, "POST /api/session/ses_abc/prompt HTTP/1.1");
            let body: Value = serde_json::from_slice(&body).expect("request JSON");
            assert_eq!(body, json!({ "text": "Shorter", "delivery": "steer" }));
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .expect("204 response");
        });
        OpenCodeClient::new(address)
            .steer_prompt("ses_abc", "Shorter")
            .expect("steer");
    }

    #[test]
    fn sse_stream_parses_chunked_events_and_skips_keepalives() {
        let address = serve_once(|mut stream| {
            let (request_line, headers, _) = read_request(&mut stream);
            assert_eq!(request_line, "GET /api/event HTTP/1.1");
            assert!(
                headers
                    .iter()
                    .any(|(name, value)| { name == "accept" && value == "text/event-stream" })
            );
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
                )
                .expect("SSE head");
            write_chunk(
                &mut stream,
                b"event: session.text.delta\ndata: {\"delta\":\"Hi\"}\n\n",
            );
            write_chunk(&mut stream, b": keepalive\n\n");
            write_chunk(
                &mut stream,
                b"data: {\"type\":\"session.idle\"}\ndata: second\n\n",
            );
            stream.write_all(b"0\r\n\r\n").expect("chunked terminator");
            stream.flush().expect("flush SSE");
        });
        let client = OpenCodeClient::new(address);
        let mut events = client.subscribe_events().expect("subscribe");

        let first = events.next_event().expect("first event").expect("event");
        assert_eq!(first.event.as_deref(), Some("session.text.delta"));
        assert_eq!(first.data, "{\"delta\":\"Hi\"}");

        let second = events.next_event().expect("second event").expect("event");
        assert_eq!(second.event, None);
        assert_eq!(second.data, "{\"type\":\"session.idle\"}\nsecond");

        assert!(events.next_event().expect("stream end").is_none());
    }

    #[test]
    fn http_errors_surface_the_status_and_body() {
        let address = serve_once(|mut stream| {
            let _ = read_request(&mut stream);
            write_response(
                &mut stream,
                "401 Unauthorized",
                Some("application/json"),
                br#"{"error":"unauthorized"}"#,
            );
        });
        let client = OpenCodeClient::new(address);

        match client.create_session(&OpenCodeCreateSession::new()) {
            Err(OpenCodeClientError::HttpStatus { status, body }) => {
                assert_eq!(status, 401);
                assert!(body.contains("unauthorized"), "{body}");
            }
            other => panic!("expected an HTTP status error, got {other:?}"),
        }
    }

    #[test]
    fn a_session_response_without_an_id_is_invalid() {
        let address = serve_once(|mut stream| {
            let _ = read_request(&mut stream);
            write_response(&mut stream, "200 OK", Some("application/json"), b"{}");
        });
        let client = OpenCodeClient::new(address);

        match client.create_session(&OpenCodeCreateSession::new()) {
            Err(OpenCodeClientError::InvalidMessage(message)) => {
                assert!(message.contains("id"), "{message}");
            }
            other => panic!("expected a missing-id rejection, got {other:?}"),
        }
    }

    #[test]
    fn a_malformed_status_line_is_reported() {
        let address = serve_once(|mut stream| {
            let _ = read_request(&mut stream);
            stream
                .write_all(b"SSE/1.1 200 OK\r\n\r\n")
                .expect("bad response");
            stream.flush().expect("flush response");
        });
        let client = OpenCodeClient::new(address);

        match client.create_session(&OpenCodeCreateSession::new()) {
            Err(OpenCodeClientError::MalformedResponse(message)) => {
                assert!(message.contains("status line"), "{message}");
            }
            other => panic!("expected a malformed-status rejection, got {other:?}"),
        }
    }

    #[test]
    fn chunked_reader_decodes_split_chunks_with_extensions() {
        let encoded = b"4;name=value\r\nWiki\r\n5\r\npedia\r\n0\r\nTrailer: yes\r\n\r\n";
        let mut reader = ChunkedReader::new(Cursor::new(encoded.to_vec()));
        let mut decoded = Vec::new();
        reader.read_to_end(&mut decoded).expect("decode chunks");
        assert_eq!(decoded, b"Wikipedia");
    }

    #[test]
    fn chunked_reader_reports_a_truncated_chunk() {
        let encoded = b"5\r\nWiki";
        let mut reader = ChunkedReader::new(Cursor::new(encoded.to_vec()));
        let mut decoded = Vec::new();
        assert!(reader.read_to_end(&mut decoded).is_err());
    }

    struct OneByteReader {
        cursor: Cursor<Vec<u8>>,
    }

    impl Read for OneByteReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let limit = buffer.len().min(1);
            self.cursor.read(&mut buffer[..limit])
        }
    }

    #[test]
    fn sse_reader_handles_incremental_crlf_and_multiline_data() {
        let input = b"event: session.text.delta\r\ndata: one\r\ndata: two\r\n\r\n: comment\r\n\r\ndata: three\n\n";
        let mut reader = SseReader::new(OneByteReader {
            cursor: Cursor::new(input.to_vec()),
        });

        let first = reader.next_event().expect("first event").expect("event");
        assert_eq!(first.event.as_deref(), Some("session.text.delta"));
        assert_eq!(first.data, "one\ntwo");

        let second = reader.next_event().expect("second event").expect("event");
        assert_eq!(second.event, None);
        assert_eq!(second.data, "three");

        assert!(reader.next_event().expect("stream end").is_none());
    }

    #[test]
    fn sse_reader_dispatches_an_unterminated_final_event() {
        let input = b"event: session.idle\ndata: {}";
        let mut reader = SseReader::new(Cursor::new(input.to_vec()));

        let event = reader.next_event().expect("event").expect("final event");
        assert_eq!(event.event.as_deref(), Some("session.idle"));
        assert_eq!(event.data, "{}");
        assert!(reader.next_event().expect("stream end").is_none());
    }

    #[test]
    fn path_segments_are_percent_encoded() {
        assert_eq!(encode_path_segment("ses_abc-1.2~"), "ses_abc-1.2~");
        assert_eq!(encode_path_segment("a/b c"), "a%2Fb%20c");
    }

    #[test]
    fn get_and_interrupt_session_issue_expected_http_requests() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind loopback");
        let address = listener.local_addr().expect("local addr");

        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for body in [
                br#"{"data":{"id":"ses_resum"}}"#.as_slice(),
                br#"{"interrupted":true}"#.as_slice(),
            ] {
                let (mut socket, _) = listener.accept().expect("accept");
                let (request_line, _, _) = read_request(&mut socket);
                requests.push(request_line);
                write_response(&mut socket, "200 OK", Some("application/json"), body);
            }
            requests
        });

        let client = OpenCodeClient::new(address);
        let session = client.get_session("ses_resum").expect("get_session");
        assert_eq!(session.id, "ses_resum");
        client
            .interrupt_session("ses_resum")
            .expect("interrupt_session");

        let requests = server.join().expect("server thread");
        assert_eq!(requests[0], "GET /api/session/ses_resum HTTP/1.1");
        assert_eq!(
            requests[1],
            "POST /api/session/ses_resum/interrupt HTTP/1.1"
        );
    }

    #[test]
    fn oversized_headers_chunks_and_sse_events_are_rejected() {
        let oversized_status = format!("HTTP/1.1 200 {}\r\n\r\n", "x".repeat(MAX_HEADER_BYTES));
        let mut head_reader = Cursor::new(oversized_status.into_bytes());
        assert!(matches!(
            read_response_head(&mut head_reader),
            Err(OpenCodeClientError::MalformedResponse(_))
        ));

        let oversized_chunk = format!("{};\r\n", "1".repeat(MAX_HEADER_BYTES + 1));
        let mut chunked = ChunkedReader::new(Cursor::new(oversized_chunk.into_bytes()));
        let mut buf = [0u8; 16];
        assert!(chunked.read(&mut buf).is_err());

        let oversized_sse = format!("data: {}\n\n", "a".repeat(MAX_BODY_BYTES + 1));
        let mut sse = SseReader::new(Cursor::new(oversized_sse.into_bytes()));
        assert!(sse.next_event().is_err());
    }
}
