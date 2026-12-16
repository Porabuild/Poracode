# Provider Runtime

Shared subsystems that every provider plugs into: ACP sessions, MCP
integration, and the Node runtime for hook plugins. Read the relevant section
before changing `src/supervisor/agents/acp/`, MCP launch or settings code, or
hook installation. The isolation rules in
[Agent Adapter Rules](agent-adapters.md#provider-isolation--hard-rules) apply
to all of it.

## Native ownership boundaries (current)

This is a partial cutover; native transport does not mean all provider policy
has moved to Rust. The current production boundaries are:

- **ACP registry and public version feeds:** `hostd --provider-registry-stdio`
  owns bounded HTTPS requests to compiled source/host allowlists. TypeScript
  (`publicRegistryTransport.ts`, `acpRegistry.ts`, `updateAgent.ts`) selects
  the source, validates/maps returned data, and owns install/update policy.
  The Rust source list does not include a Muse registry; Muse MSP is a runtime
  protocol, described below.
- **Usage HTTP:** `hostd --usage-http-stdio` owns HTTP/TLS, redirects, bounded
  bodies, native deadlines/retry policy, and opted-in proxy handling.
  `usageHttpClient.ts` is the required transport adapter; provider-specific
  usage parsing, credential refresh, and service policy remain TypeScript.
  There is no production Node-fetch transport fallback.
- **Runtime downloads:** `hostd --runtime-download-stdio` streams and bounds
  downloads, computes and verifies SHA-256, and atomically publishes from a
  temporary sibling file. `runtime/download.ts` owns the helper lifecycle and
  progress/abort callbacks; callers still choose URLs, destinations and
  expected digests, then own extraction and installation state. There is no
  Node HTTP fallback for this path.
- **Synchronous subprocess callers:** `runNativeCommandSync.ts` uses
  `spawnSync` only to submit a framed request to hostd. The native one-shot
  transport starts, times out, and reaps the requested command; TypeScript
  retains the synchronous caller API and decodes its result. Async subprocess
  call sites use the separate hostd-backed async adapter.
- **Muse MSP:** the Rust provider transport owns the `muse serve` child and
  classifies/validates structured MSP messages. The TypeScript MSP client
  maps native request handles to application promises and retains Muse session
  policy, server-request handlers, and canonical UI mapping.

These boundaries describe the implementation; provider policy and mapping
remain in TypeScript where stated above.

## ACP

### Session ownership

Poracode's persisted threads are the only conversation list and source of
truth. Do not call or expose provider-native ACP `session/list`, and do not
import a provider's conversation history automatically, even when the agent
advertises the capability — this is a product boundary, not missing support.
The one sanctioned path is the explicit, user-initiated session import (see
`sessionImport` in [Adapter Contract](agent-adapters.md#optional)).

ACP `session/resume` and legacy `session/load` are used only with a provider
session ID already associated with a Poracode thread. Advertised resume support
must not turn provider session discovery into a second thread index.

### Composer behavior

- Inline file mentions stay text-first, then serialize to structured segments.
  `MentionInput` and `serializeMentions.ts` (`serializeToSegments` /
  `flattenSegments`) accept raw `@path` tokens, so repo-relative references
  become `{ kind: "file" }` prompt segments on submit without a picker chip.
- ACP resource paths resolve from the active project root. Relative mentions
  and attachments are normalized before ACP conversion so Windows, WSL, spaces,
  and `file://` URIs stay valid.
- GUI ACP follow-ups use the negotiated native steering path below when available. Otherwise, interrupt-and-drain interrupts the active turn, queues the follow-up as structured `{ prompt, segments, config }`, and drains it through the existing turn coordinator once the active turn settles.
- An adapter can declare `promptSteering` (`acp/promptSteering.ts`) for an
  agent that accepts a marked second `session/prompt` during a turn. The
  session then exposes `steerTurn` once `initialize` advertises support: a
  text steer (or any content when `supportsNonTextPrompt` is true) joins the
  running turn without a cancel, and the turn closes only after the agent
  answers every steer. A rejected steer, or one with unsupported non-text
  content, is sent as an ordinary prompt within the same turn. When
  `supersedesHeldPrompt` is true, steers and idle follow-ups sent while an
  earlier prompt is held open for background work bypass the held-prompt queue
  and transfer turn ownership immediately. An agent whose reply always starts
  a new assistant item sets `repliesInNewAssistantItem` so the steer row is
  painted without closing the in-flight message.
- Terminal presentation stays PTY-owned. Do not add queueing or fake
  stop/steering UI to terminal-native threads.

### Text streams

Providers whose ACP text messages have stable identities and authoritative
snapshots normalize them into `poracodeTextStream` metadata through
`acp/canonicalMapping/textStreamSnapshots.ts`. The declaration carries only an
opaque message `id` and `mode: "append" | "replace"`; native event types and
overwrite flags stay inside the provider. The shared mapper correlates by
session, owner, and text stream, and uses `content.delta.replace` to update the
same canonical item even after a tool or another stream closed it. Annotated
chunks are explicitly plain assistant or reasoning text. Do not infer snapshots
from repeated prose, suppress equal deltas, or reuse one owner's identity for
another. Unannotated messages keep the ordinary mapping path.

Known child correlations stay addressable after their parent finishes via the
neutral parent-tool declaration. An unknown or evicted declared owner must never
replace a root or sibling stream with the same native id.

A late replacement of an existing canonical item is a history correction, not a
new autonomous turn: a nonempty batch of only replacing text deltas must neither
reopen work nor extend an orphan turn's idle window. New items, appends, and
other lifecycle events keep the ordinary activity rules.

### Shared agent processes

An adapter may opt GUI threads into pooled ACP processes through
`createSharedAcpStructuredSession` (`acp/sharedProcess.ts`). Threads join one
child process — one `initialize`, one ACP session per thread — when scope,
command, normalized env, initialize request, and `prepare.key` all match;
`command.cwd` is excluded because the process always spawns in a private
empty directory (agents may derive per-process state such as stdio MCP
servers from it). Env is normalized for the key only (`normalizePoolKeyEnv`
in `sharedProcess.ts`): per-shell-instance bookkeeping (`PWD`, `OLDPWD`,
`SHLVL`, `_`, `DIRENV_*`, `STARSHIP_SESSION_KEY`, `FNM_MULTISHELL_PATH`) is
dropped and PATH entries are canonicalized through `realpathSync`, while
every exported variable stays keyed — unknown per-instance noise merely
prevents sharing, and project-specific env can never cross projects.
`AcpSharedProcessOptions.prepare` materializes process-scoped state once per
process, and `maxSessionsPerProcess` caps leased members per process (default
`DEFAULT_MAX_SESSIONS_PER_PROCESS` = 8; identical specs simply span additional
entries). `unaddressedRequests` attributes agent→client requests that carry no
sessionId: `"single-active-session"` routes to the only member with agent work
in flight, or — when several members work — to the first when they all report
the same defined `unaddressedRouteKey` (members with equal keys answer
identically); methodNotFound otherwise. Member release sends `session/cancel`
then `session/close` for its own ids. A failed close quarantines the member
when its turn already settled — its session ids are abandoned (notifications
drop, requests get an immediate refusal), the entry drains so nothing new
joins, and surviving members keep working; it escalates to process
termination only while the member still has agent work. When the process
dies, idle members close without an error (their session ref survives for
`session/load`) while working members get the unexpected-exit report. Crash,
failed initialize, or missing `sessionCapabilities.close` evicts the entry.
`shutdownSharedAcpProcesses(scope)` retires a scope's pool — adapters wire it
to `AgentAdapter.shutdown`. Cloud relays and WSL commands keep the dedicated
per-thread path.

### Command tool calls and client terminals

Command execution tools may stream `rawInput.command` and `rawInput.cwd` after
the call opens; the shared mapper refreshes those fields as they arrive.
`AcpSessionBehavior.unreferencedTerminalCorrelation` controls client-hosted
terminals that are not referenced from tool content: the default `lookup`
matches output by command text, while `attribute-on-create` binds a newly
created terminal to the oldest open command call with the exact normalized
command. Providers may declare `poracodeCommandStatus` metadata when a command
tool's text content is a completion status line rather than command output.
The provider parses its own status format; the shared mapper composes the
terminal output with that line and applies a declared `exitCode`.
Search calls that report matches as resource links use decoded file targets or
their URI/name when no text result exists. Windows client-terminal wrappers
propagate native exit codes because PowerShell otherwise reports `1` for any
failing native command.

### Prompt usage and notifications

Prompt usage semantics are declared through `AcpSessionBehavior`.
`promptUsageCounterKind` defaults to `cumulative`; `per-call` counts each
accepted prompt with its own stable `acp-prompt-v1` sample ID, including equal
or decreasing totals. Set `promptUsageReportsContext: false` when the payload
measures consumption rather than context-window occupancy. Standard
`usage_update` notifications report context independently; do not count a
vendor notification again when it echoes the standard prompt reply. Qualify the
declared semantics against multiple turns and each runtime target.

`usage.spent.model` comes from the response's own `usage.model` / `modelId` /
`model_id` when present; otherwise the shared session falls back to the
ACP-negotiated `currentConfig.model`, so bridges whose `PromptResponse.usage`
omits a model still get list-rate estimates. The fallback describes the
session's selected lead model — a provider whose reply can be served by a
different model must report the actual model in the usage payload.

An extension notification handler receives the current native `sessionId` and
the canonical foreground `turnId`, when present. Providers validate their
payload's owner before emitting events. Replayed, disposed, and closed
transports do not deliver extension notifications. A vendor stop notification
must not complete the foreground turn a second time; the standard prompt result
owns completion.

### Client connection

Every ACP transport, dedicated or shared, talks to the agent through
`acp/clientConnection.ts` (`connectAcpClient`), built on
`@agentclientprotocol/sdk/unstable`: the full ACP v1 surface, which Poracode
needs for `configOptions` on session setup and `usage` on prompt responses. The
default entrypoint is stable-only and does not type those. The connection
module owns JSON-RPC envelopes and pending request lifecycle; its dispatch
callbacks and SDK codec validation live in `acp/clientHandlers.ts`.

The module is the SDK 1.x `ClientSideConnection` behaviour rebuilt on the 2.x
app API, kept identical because it is what every agent, old or current, talks
to. Known client methods are validated against the SDK schema before our
handlers run, with unknown fields stripped. A known method without an
implementation answers `{}` or an empty result and never reaches the extension
handlers. Anything else goes to `extMethod` / `extNotification`, or is answered
"method not found" or ignored. Responses come back as sent. Three rules keep
that true on 2.x, each documented at its definition:

- `DELIVERED_SESSION_UPDATE_KINDS` drops the six update kinds 2.x accepts and
  1.x rejected (`notice`, `cursor_update`, `prompt_suggestions_update`,
  `session_message`, `session_message_chunk`, `subagent_update`), some of which
  arrive outside a prompt turn. Delivering one is a product decision: add it
  here together with its mapping.
- `relaxLegacyClientRequest` restores the tolerance 1.x had for seven optional
  params on `fs/read_text_file` and `terminal/create` that 2.x rejects.
- `-32002` on `session/close` / `session/delete` now resolves instead of
  rejecting. The SDK applies it and offers no opt-out.

Pending requests are rejected when the connection closes, as before. A caller
that starts a request without awaiting it still gets no unhandled rejection:
the module keeps the guard the 1.x SDK put on every outbound promise, which
2.x applies only to its own response promise. A promise a caller derives itself
(for example from an `async` wrapper) is not covered and must be caught there.

`clientWireCompat.test.ts` replays a scripted agent against a recording made
with the 1.x SDK (`fixtures/wire-compat.golden.json`) and fails on any
difference beyond the one above. Re-record it only for a reviewed behaviour
change, never to make an SDK upgrade pass.

## MCP

### Terminal MCP launch integration

Composer `mcpScope.terminal` declares whether the selected MCP set can be
supplied at launch. Providers with per-launch config flags stage private files
and attach cleanup to both launch and resume argv. Native Windows ACLs and
in-distro Linux permissions protect credential-bearing files before they are
written.

Providers that ignore a stdio server's `cwd` declare
`mcpRequiresStdioCwdProxy`. The launch pipeline then uses the standalone stdio
launcher, which applies cwd/env and preserves raw MCP traffic, including
resources and prompts. Servers with disabled tools still use the filtering
proxy.

### GUI MCP routes and relays

Every launch helper is a separate process per server per agent session,
so relays are the largest per-thread memory cost. GUI user servers run through
supervisor-owned `McpAppsService` routes, and built-in servers through their
own ingresses. Both apply the server's tool policy themselves, so they are
marked with `ResolvedMcpServer.directTransport`. An ACP agent that negotiates
HTTP MCP connects to that endpoint directly and spawns no relay. Other clients
get a stdio-to-HTTP relay that keeps the endpoint's session and enforces
disabled tools and per-request timeouts. Two interchangeable relays share the
versioned `PORACODE_MCP_HTTP_RELAY_CONFIG` envelope: `poracode-mcp-relay`, a
staged Rust binary selected for plain-`http:` endpoints on supported host
targets (darwin-universal, win32-x64/arm64, linux-x64), and `mcp-relay.mjs`,
the SDK-free JavaScript fallback used for HTTPS endpoints, WSL locations, and
hosts without a staged binary. Both fail closed on an unknown config version.
Failure isolation and schema normalization keep the SDK filtering proxy; a
server already wrapped by a helper is never wrapped again.

Direct HTTP endpoints bypass relays entirely, so the agent's own HTTP
client owns the connection — including proxy handling. When the env that
reaches the agent carries `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, the ACP
session factory (`createAcpStructuredSession`, the one seam every location
shares) extends `NO_PROXY`/`no_proxy` with the `directTransport` endpoints'
hostnames — Poracode-served routes only, so a remote user server that needs
the corporate proxy is never bypassed. Existing entries are merged
case-insensitively, duplicates dropped, other-cased variants blanked, `*`
left alone; with no proxy variable the env is untouched. For WSL the bypass
merges into `command.env` so `injectWslEnv` exports it inside the distro —
vars on the `wsl.exe` process never cross — while native spawns inherit it
through `command.env` as well. Linux-side proxy variables set outside
`command.env` (shell rc files) are invisible to this check. This is
provider-agnostic: Devin 3000.12.28 was observed failing a loopback MCP
connect through an unreachable proxy until the bypass listed the host.

Command Code mods and Pi extensions share the SDK connection implementation;
each provider maps schemas/results and owns its extension lifecycle. Pi closes
connections on reload/quit and keeps them across native session switches. The
standalone helpers and their versioned launch envelopes must ship together.

### Native MCP setup and consent

CLI availability is independent of Poracode MCP integration. A provider without
session-local MCP support stays available in CLI mode and does not advertise
per-thread MCP selection.

Providers with `nativeMcpConfig(ctx)` expose optional native configuration
setup in Provider Settings. The user explicitly selects saved user MCP servers
and clicks Install after reviewing the destination and provider-wide scope. This
copies native definitions, not a traffic proxy; it never runs on detection or
thread launch, and changes are not synchronized automatically. Removal preserves
unrelated servers and user-edited entries. Unsupported native options are shown
as unavailable rather than silently dropped. Native host environments are
supported; WSL setup stays unavailable until its paths and permissions are
verified.

The `native-mcp-config/<config-path-hash>.json` ownership journal (version 1)
stores hashes, not credentials. It records old and proposed entry hashes before
atomic configuration writes, so interrupted updates can be retried. The settings
revision covers both native configuration and saved server definitions.

## Hook Runtime Resolution

The seven command-based provider plugins use the Rust poracode-hook binary
on native hosts and in WSL. Staging copies the executable, plugin.json and
hook-spec.json. An installation missing the target binary or spec must be
restaged. A missing binary fails installation before rewriting provider commands.
No Node probe, runtime download or Electron wrapper is needed for these hooks.

Other WSL tools that require Node use the pinned runtime below.

**WSL** (`src/supervisor/wsl/runtime/index.ts`): probe `command -v node` through
the login shell first; otherwise download the pinned tarball, verify it against
`NODE_TARBALL_CHECKSUMS`, and extract inside the distro. glibc only —
Alpine/musl users must provide their own node.

**Bumping pinned Node:** edit `PORACODE_PINNED_NODE_VERSION` in `pinnedNode.ts`,
then run `node scripts/refresh-node-checksums.mjs`, which refreshes every
target's SHA256 from the official `SHASUMS256.txt`.
