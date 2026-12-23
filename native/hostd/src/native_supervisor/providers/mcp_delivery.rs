//! Which requested MCP servers an agent is given, and saying which it is not.

use super::*;

/// What an agent accepts beyond, or short of, what it advertises.
#[derive(Clone, Copy, Default)]
pub(super) struct McpAssumption {
    /// Connects HTTP servers without advertising that it does.
    pub(super) http: bool,
    /// May refuse to open a session that names a stdio server.
    pub(super) stdio_may_fail: bool,
}

/// The servers an agent with these capabilities takes.
pub(super) fn accepted(
    requested: &[&McpServer],
    http: bool,
    sse: bool,
    stdio: bool,
) -> Vec<McpServer> {
    requested
        .iter()
        .filter(|server| match server {
            McpServer::Http { .. } => http,
            McpServer::Sse { .. } => sse,
            McpServer::Stdio { .. } => stdio,
        })
        .map(|server| (*server).clone())
        .collect()
}

/// Opens a session, falling back to the advertised transports when relying on
/// an assumption fails it. Returns the servers that were sent.
pub(super) fn open_with_servers<T>(
    requested: &[&McpServer],
    http: bool,
    sse: bool,
    assumed: McpAssumption,
    mut open: impl FnMut(&[McpServer]) -> Result<T, String>,
) -> Result<(T, Vec<McpServer>), String> {
    let first = accepted(requested, http || assumed.http, sse, true);
    let fallback = accepted(requested, http, sse, !assumed.stdio_may_fail);
    match open(&first) {
        Ok(opened) => Ok((opened, first)),
        Err(error) if fallback.len() < first.len() => match open(&fallback) {
            Ok(opened) => Ok((opened, fallback)),
            Err(_) => Err(error),
        },
        Err(error) => Err(error),
    }
}

/// Puts a notice in the chat for every requested server the agent did not get.
pub(super) fn warn_undelivered(
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    agent: &str,
    requested: &[&McpServer],
    sent: &[McpServer],
) {
    let missing: Vec<_> = requested
        .iter()
        .filter(|server| !sent.contains(server))
        .map(|server| match server {
            McpServer::Stdio { name, .. }
            | McpServer::Http { name, .. }
            | McpServer::Sse { name, .. } => name.as_str(),
        })
        .collect();
    if missing.is_empty() {
        return;
    }
    sink.on_runtime_event(json!({
        "type": "warning",
        "presentation": "notice",
        "threadId": thread_id,
        "message": format!(
            "{agent} does not accept the transport of these MCP servers, so this chat started without them: {}.",
            missing.join(", ")
        ),
    }));
}

/// Puts a notice in the chat for servers this install of the agent cannot take.
pub(super) fn warn_unsupported(
    sink: &dyn ProviderEventSink,
    thread_id: &str,
    agent: &str,
    servers: &[&str],
) {
    sink.on_runtime_event(json!({
        "type": "warning",
        "presentation": "notice",
        "threadId": thread_id,
        "message": format!(
            "This {agent} version cannot use MCP servers, so this chat started without them: {}.",
            servers.join(", ")
        ),
    }));
}

/// The notice for servers an agent inside a WSL distribution cannot be given.
/// `surface` is what the user started: a chat or a terminal session.
pub(crate) fn unreachable_in_wsl(
    agent: &str,
    surface: &str,
    servers: &[String],
    reason: &str,
) -> String {
    format!(
        "{agent} cannot reach MCP servers from inside WSL, so this {surface} started without them: {}.{}{reason}",
        servers.join(", "),
        if reason.is_empty() { "" } else { " " },
    )
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::panic)]

    use super::*;

    fn servers() -> [McpServer; 2] {
        [
            McpServer::Http {
                name: "web".to_owned(),
                url: "http://127.0.0.1:1".to_owned(),
                headers: Vec::new(),
            },
            McpServer::Stdio {
                name: "local".to_owned(),
                command: "tool".to_owned(),
                args: Vec::new(),
                env: Vec::new(),
            },
        ]
    }

    fn open(assumed: McpAssumption, refuse: usize) -> (Vec<usize>, usize) {
        let servers = servers();
        let requested: Vec<_> = servers.iter().collect();
        let mut attempts = Vec::new();
        let (_, sent) = open_with_servers(&requested, false, false, assumed, |offered| {
            attempts.push(offered.len());
            if offered.len() == refuse {
                Err("internal error".to_owned())
            } else {
                Ok(())
            }
        })
        .unwrap();
        (attempts, sent.len())
    }

    #[test]
    fn assumed_transports_are_offered_and_withdrawn_when_refused() {
        let http = McpAssumption {
            http: true,
            ..McpAssumption::default()
        };
        assert_eq!(open(McpAssumption::default(), 9), (vec![1], 1));
        assert_eq!(open(http, 9), (vec![2], 2));
        assert_eq!(open(http, 2), (vec![2, 1], 1));

        let stdio = McpAssumption {
            stdio_may_fail: true,
            ..McpAssumption::default()
        };
        assert_eq!(open(stdio, 9), (vec![1], 1));
        assert_eq!(open(stdio, 1), (vec![1, 0], 0));
    }
}
