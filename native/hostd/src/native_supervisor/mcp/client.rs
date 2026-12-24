//! A short-lived MCP client over a server's stdin and stdout.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::native_supervisor::binary_exec::{hidden_command, wait_child_with_timeout};
use crate::native_supervisor::user_mcp::UserMcpTransport;

const MAX_LINE_BYTES: u64 = 4 * 1024 * 1024;
const CANCEL_POLL: Duration = Duration::from_millis(50);

pub(in crate::native_supervisor) struct McpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    messages: mpsc::Receiver<Value>,
    last_id: u64,
}

impl McpClient {
    /// Only a stdio transport can be started; others sit behind the relay.
    pub(in crate::native_supervisor) fn start(transport: &UserMcpTransport) -> Option<Self> {
        let UserMcpTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } = transport
        else {
            return None;
        };
        let mut process = hidden_command(command);
        process
            .args(args)
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(cwd) = cwd {
            process.current_dir(cwd);
        }
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut process, 0);
        let mut child = process.spawn().ok()?;
        let stdin = child.stdin.take();
        let (sender, messages) = mpsc::sync_channel(16);
        if let Some(stdout) = child.stdout.take() {
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = Vec::new();
                while (&mut reader)
                    .take(MAX_LINE_BYTES)
                    .read_until(b'\n', &mut line)
                    .is_ok_and(|read| read > 0)
                    && line.ends_with(b"\n")
                {
                    if let Ok(message) = serde_json::from_slice(&line)
                        && sender.send(message).is_err()
                    {
                        break;
                    }
                    line.clear();
                }
            });
        }
        Some(Self {
            child,
            stdin,
            messages,
            last_id: 0,
        })
    }

    pub(in crate::native_supervisor) fn initialize(
        &mut self,
        name: &str,
        capabilities: &Value,
        deadline: Instant,
    ) -> Option<()> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": capabilities,
                "clientInfo": { "name": name, "version": "1.0.0" },
            }),
            deadline,
        )?;
        self.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
    }

    pub(in crate::native_supervisor) fn request(
        &mut self,
        method: &str,
        params: Value,
        deadline: Instant,
    ) -> Option<Value> {
        self.request_unless(method, params, deadline, &AtomicBool::new(false))
    }

    /// The reply's result, or nothing on an error, a timeout or a cancellation.
    pub(in crate::native_supervisor) fn request_unless(
        &mut self,
        method: &str,
        params: Value,
        deadline: Instant,
        cancelled: &AtomicBool,
    ) -> Option<Value> {
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        self.last_id += 1;
        let id = self.last_id;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        loop {
            if cancelled.load(Ordering::Acquire) {
                self.send(&json!({
                    "jsonrpc": "2.0",
                    "method": "notifications/cancelled",
                    "params": { "requestId": id },
                }));
                return None;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            match self.messages.recv_timeout(left.min(CANCEL_POLL)) {
                Ok(mut message) if message["id"] == id && message.get("method").is_none() => {
                    return message.get_mut("result").map(Value::take);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return None,
                _ if left.is_zero() => return None,
                _ => {}
            }
        }
    }

    fn send(&mut self, message: &Value) -> Option<()> {
        let stdin = self.stdin.as_mut()?;
        writeln!(stdin, "{message}").ok()?;
        stdin.flush().ok()
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        // End of input lets the relay stop the server it started.
        drop(self.stdin.take());
        let _ = wait_child_with_timeout(&mut self.child, Duration::from_secs(1), true);
    }
}
