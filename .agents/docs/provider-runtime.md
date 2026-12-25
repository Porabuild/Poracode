# Provider Runtime

Shared subsystems that every provider plugs into: ACP sessions, MCP
integration, and hook plugins. Read the relevant section before changing the
ACP client (`native/crates/poracode-supervisor/src/acp_client.rs`,
`native/hostd/src/native_supervisor/providers/acp.rs`), MCP launch or settings
code, or hook installation. The isolation rules in
[Agent Adapter Rules](agent-adapters.md#provider-isolation--hard-rules) apply
to all of it.

## Native ownership boundaries (current)

The supervisor is Rust and runs inside `poracode-hostd`. It owns the ACP
registry (`native_supervisor/acp_registry.rs`), usage collectors
(`native_supervisor/usage/`), runtime downloads, provider processes and the
protocol clients, including Muse MSP (`muse_client.rs`). JavaScript runs only in
the Node sidecar for SDK providers (`src/supervisor/sidecar/`).

## ACP

### Session ownership

Poracode's persisted threads are the only conversation list and source of
truth. Do not call or expose provider-native ACP `session/list`, and do not
import a provider's conversation history automatically, even when the agent
advertises the capability — this is a product boundary, not missing support.
The one sanctioned path is the explicit, user-initiated session import (see
`sessionImport` in [Adapter Contract](agent-adapters.md#adapter-contract)).

ACP `session/resume` and legacy `session/load` are used only with a provider
session ID already associated with a Poracode thread. Advertised resume support
must not turn provider session discovery into a second thread index.

### Composer behavior

- Inline file mentions stay text-first, then serialize to structured segments.
  `MentionInput` and `serializeMentions.ts` (`serializeToSegments` /
  `flattenSegments`) accept raw `@path` tokens, so repo-relative references
  become `{ kind: "file" }` prompt segments on submit without a picker chip.
- GUI ACP follow-ups steer the running turn when the provider's manifest
  declares `supports_steering`. Otherwise the host interrupts the turn and
  drains the queued follow-up once it settles
  (`native_supervisor/sessions/follow_ups.rs`).
- Terminal presentation stays PTY-owned. Do not add queueing or fake
  stop/steering UI to terminal-native threads.
- `providers/acp_content.rs` sends attachments and file mentions as ACP content
  blocks: inline when the agent advertises the capability, up to
  `INLINE_MAX_BYTES` a prompt once encoded, and as resource links otherwise. The
  budget stays under the executor's input limit, which refuses a larger message.

### Client terminals

Terminals that an ACP agent asks the host to run live in
`providers/acp_terminals.rs`.

A tool call that references a client terminal shows that terminal's output.

### Gaps

The Node ACP stack was deleted. The Rust host does not have its stable
text-stream snapshots, shared agent processes, command-status metadata,
matching of unreferenced terminals to command calls, prompt usage reporting, or
SDK 1.x wire-compatibility layer.

## MCP

### Terminal MCP launch integration

Composer `mcpScope.terminal` declares whether the selected MCP set can be
supplied at launch. Providers with per-launch config flags stage private files
and attach cleanup to both launch and resume argv
(`native_supervisor/providers/terminal/attach.rs`, `terminal_mcp.rs`,
`user_mcp.rs`). Native Windows ACLs and
in-distro Linux permissions protect credential-bearing files before they are
written.

### GUI MCP routes and relays

Every launch helper is a separate process per server per agent session, so
relays are the largest per-thread memory cost. The host wraps a user server in
the Rust `poracode-mcp-relay` only when it must: the server has disabled tools,
a stdio `cwd` the client ignores, or SSE for a client that cannot speak it
(`prepare_relays` in `user_mcp.rs`). The relay envelope is versioned and the
relay fails closed on an unknown version. A server already wrapped is never
wrapped again. MCP probing, OAuth and apps live in `native_supervisor/mcp.rs`.

The host serves the sandbox page for app views and authored HTML at
`/mcp-apps/sandbox/v1` (`mcp_app_sandbox.rs`, held to `src/shared/mcpAppSandbox.ts`
by its tests).

A GUI chat reaches each saved and plugin server through its own loopback route
(`mcp/apps/routes.rs`), and so does every thread of an OpenCode server, which
shares one connection per server. Built-in servers are not routed. The route
advertises the apps extension, hides app-only and disabled tools from the
model, attaches the declared `ui://` resource and `com.poracode/mcp-app` to UI
tool results, and registers them in the session, so an inline app's actions run
on the upstream connection that produced it. It reaches stdio, Streamable HTTP
and SSE upstreams; an agent with its own connections gets the route as the
stdio relay. Each route has its own bearer token, held only in the session's
server configuration, and is refused to any other `Host` or `Origin` than this
machine. Routes end when the session that holds them is closed or replaced and
at host shutdown. A delegated child of a routed chat shows its apps in that
chat. The app's latest model context is added to each prompt and steer that
does not invoke a command.

Gap: WSL chats whose lane does not take stdio servers at open (Codex JSON-RPC
and the Node sidecar) are not routed, so their apps do not render.

A proxy in the agent's environment must not catch loopback MCP routes: each
launch adds the loopback hosts to `NO_PROXY` (`bypass_proxy_for_loopback`).

Command Code mods and Pi extensions share the SDK connection implementation;
each provider maps schemas/results and owns its extension lifecycle. Pi closes
connections on reload/quit and keeps them across native session switches. The
standalone helpers and their versioned launch envelopes must ship together.

### Native MCP setup and consent

CLI availability is independent of Poracode MCP integration. A provider without
session-local MCP support stays available in CLI mode and does not advertise
per-thread MCP selection.

Providers listed in `NATIVE_MCP_SETUP_SPECS` (`native_supervisor/mcp.rs`)
expose optional native configuration setup in Provider Settings. The user
explicitly selects saved user MCP servers and clicks Install after reviewing the
destination and provider-wide scope. This copies native definitions, not a
traffic proxy; it never runs on detection or thread launch, and changes are not
synchronized automatically. Removal preserves unrelated servers and user-edited
entries. WSL setup stays unavailable until its paths and permissions are
verified.

The `native-mcp-owned-<kind>.json` record lists the entries the host installed.

### Terminals in WSL

A terminal CLI that runs in a distribution gets the built-in and saved servers
through the same Windows relay as a chat. Each terminal provider declares
`wsl_mcp` (`providers/terminal/<kind>.rs`): `Relayed` keeps plain stdio servers
for the CLI to start in the distribution, `AllRelayed` puts every server in a
private launch file, for a CLI whose configuration goes on its command line.
Secrets travel in launch files or in the environment block, never on the
`wsl.exe` command line. When the relay cannot be prepared, the terminal starts
without the servers and names them in a notice. A CLI in the distribution reads
its staged configuration files through `/mnt`, which has not been verified
against a live distribution.

## Hook Runtime Resolution

Terminal CLIs that accept hooks for one launch (`takes_hooks` in
`providers/terminal/<kind>.rs`) get them attached at launch:
`sessions/hook_launch.rs` runs the packaged `poracode-hook` binary with
`agent-plugins/<provider>/hook-spec.json`, which posts events to the host's
loopback ingress (`app_controls/hooks.rs`). Launches in WSL and launches with a
command override get no hooks. When the binary or the spec is missing, the
launch goes ahead without them. No Node probe, runtime download or Electron
wrapper is needed.

A CLI that reads hooks only from a file in the user's home declares `UserHooks`
in its `providers/terminal/<kind>.rs`. `installAgentHookPlugin` copies the
forwarder, spec and manifest to `agent-plugins/<kind>/` under the data root and
adds one entry per event to that file (`native_supervisor/hook_plugins.rs`).
Everything else in the file keeps its text, the file is replaced atomically, and
a file that is not plain JSON of the expected shape is left alone. A launch gets
the ingress environment only while the file runs the staged forwarder; without
that environment the forwarder posts nothing. The managed entries are recognized
by their `agent-plugins/<kind>/` command path, which also covers installs written
by the Node host, so keep that path shape.

At each start the host also clears, in the background, entries whose forwarder
no longer exists: a CLI may treat a failing hook as a refusal and block every
tool call. An entry goes only when its whole command is one the app writes, the
script path in it is absolute and the file is definitely not there. This covers
the current and legacy files of the `UserHooks` providers and the files earlier
hosts merged into (`providers::hook_files`, which includes Cursor's and Codex's
`hooks.json`). Only a host whose data root is a `.poracode*` folder directly in
the user's home does it, so test and smoke hosts never touch those files. WSL
files are not repaired.

Gaps: Codex (needs a private `CODEX_HOME`) and WSL have no hooks to install.

The Node sidecar uses `PORACODE_NODE_PATH` or `node` on `PATH`. Gap: the host no
longer downloads a pinned Node runtime into a WSL distro.
