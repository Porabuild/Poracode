# Host procedure inventory — phase 0

This is a point-in-time ownership and exposure inventory as of 2026-12-07. The
[JSON snapshot](../../tests/fixtures/host-procedure-inventory.json) is the
row-level inventory; this report describes how to interpret it. It is an audit,
not an implementation plan. A Rust UI client is deferred and is not part of
this work.

## Boundary and counts

The positional [IPC procedure map](../../src/shared/ipc/procedureMap.ts) has
**405 unique names** (client/host hop version **19**). The renderer's
[routing table](../../src/renderer/remoteProcedureRoutes.ts) partitions them
into **232 router entries** and **173 non-router entries**. Of the 232, **195**
are generated supervisor passthrough procedures, **33** use the IPC-to-HTTP
adapter, and **4** use special attachment or terminal routing. These are counts
of names, not distinct user capabilities: passthrough is a subset of router
entries, and a single HTTP command can represent several IPC operations.

| Exclusive snapshot category | IPC names | Meaning                                                                                                                 |
| --------------------------- | --------: | ----------------------------------------------------------------------------------------------------------------------- |
| `remote-passthrough`        |       195 | Supervisor allowlist; generated procedure contract and renderer router.                                                 |
| `remote-routed`             |        37 | Renderer router via a domain HTTP adapter or special attachment/terminal handler.                                       |
| `host-domain-local`         |        47 | A host/domain operation whose IPC name is not router-owned; related HTTP capabilities may exist.                        |
| `client-local`              |        30 | This client machine's shell, OS, local files or device preferences.                                                     |
| `electron-only`             |        57 | Electron desktop integration or its browser/window implementation; some browser commands have a separate remote bridge. |
| `internal-legacy`           |        39 | Internal controls, raw persistence, hydration, compatibility or retirement candidates, not a proposed removal list.     |

Separately, the generated remote contract contains **131 HTTP route IDs**; all
are recorded in the snapshot with method, path, authentication and scopes. They
are a different namespace from IPC procedures and include operations without an
IPC counterpart. The [generated inventory](../../protocol/remote/v3/generated/inventory.json)
also records 195 procedures. Registration does not guarantee availability in
every host composition, capability state, client, or authorization scope.

The [preload](../../src/main/preload.ts) exposes a versioned invocation
envelope; [main](../../src/main/ipc/registerHandlers.ts) parses positional args
against the map and dispatches to a main-local handler or supervisor. The
normal [preload transport](../../src/renderer/hostTransport/preloadIpcTransport.ts)
rejects router-owned names so managed loopback uses HTTP. Standalone attach
permits only its explicit [device allowlist](../../src/shared/ipc/attachProcedureAllowlist.ts),
not every name in the positional map. The preload also exposes window controls,
event subscriptions and the remote HTTP bridge outside that map; those are not
included in the 405 count. See [bridge types](../../src/shared/ipc/bridge.ts)
and [preload](../../src/main/preload.ts).

The 195 generated names come from [REMOTE_PROCEDURE_SPECS](../../src/shared/remote/procedures.ts),
which is supervisor-typed and scopes each passthrough; the
[adapter](../../src/shared/remote/ipcAdapter.ts) maps 33 names to domain calls.
The [router](../../src/renderer/remoteProcedureRouter.ts) adds the four special
handlers and resolves the target owner. A router entry is a policy declaration,
not proof that each client invokes it or that every owner strategy resolves a
remote target: for example `browseHostDirectory` declares owner `none`.

## Ownership boundaries and notable gaps

- **Settings.** `getSharedSettings`, `setSharedSettings`, and the two
  revision-aware `settingsTransaction*` IPC names are not router-owned. The
  settings authority is composed for desktop and headless hosts; remote
  clients have settings read/patch and separate MCP settings commands. Those
  routes are not a general replacement for the IPC transaction snapshot and
  mutation contract. Browser write-through applies only its selected settings.
  See [settings procedures](../../src/shared/ipc/procedures/settings.ts),
  [HTTP routes](../../src/shared/remote/contract/routes/session.ts), and
  [browser settings sync](../../src/renderer/browser/remoteSettingsSync.ts).
- **Pairing and remote access.** Host pairing mint/refresh, enablement,
  revocation, advertised URL and Tailscale administration are local control
  surfaces at this IPC boundary. This is a deliberate trust boundary, not a
  blanket claim that pairing has no network protocol: environment pairing and
  token exchange have separate HTTP routes. `setRemoteAccessLanEnabled` is a
  retired compatibility no-op. See the [non-router rationale](../../src/renderer/remoteProcedureRoutes.ts)
  and [environment routes](../../src/shared/remote/contract/routes/environments.ts).
- **Experiments.** All **6** experiment worktree, snapshot, judge, stats and
  cancellation IPC names are non-router supervisor calls. The distinct
  experiment state and command routes expose record authority only in the
  embedded desktop composition; mutations require a direct loopback peer, and
  headless returns 503 for state and 501 for commands. These record intents do
  not establish parity for the six low-level IPC calls. See
  [experiment procedures](../../src/shared/ipc/procedures/experiment.ts) and
  [route constraints](../../src/shared/remote/contract/routes/experiments.ts).
- **Crossagents and memory.** Routing decisions and learned-routing edits,
  including `getCrossagentRouting`, `removeCrossagentRoutingOverride`,
  `removeCrossagentMemoryEntry`, and `updateCrossagentMemoryEntryTags`, are
  outside the procedure router; the browser bridge explicitly rejects the last
  three edits. The separate memory catalog and sync HTTP routes cover a subset
  of `memoryCommand`, while background `generateMemoryText` is an internal
  supervisor operation. These are different stores and controls. See
  [routing](../../src/renderer/remoteProcedureRoutes.ts),
  [browser bridge](../../src/renderer/browser/remoteBridge.ts), and
  [memory contracts](../../src/shared/memory.ts).
- **Provider auth and secrets.** `manageAgentCredentials`, `manageModelProviders`,
  and several ACP/MCP login operations are generated passthroughs; agent
  profile creation/environment and MCP settings have separate HTTP commands.
  In contrast, `setAgentSecretSetting`, local usage-login methods, and the raw
  supervisor auth-control names are not generic remote IPC procedures. Some
  auth control is mediated by MCP settings operations; do not infer identical
  secret or lifecycle semantics from a related route. See
  [passthrough specs](../../src/shared/remote/procedures.ts),
  [HTTP schemas](../../src/shared/remote/contract/routeSchemas.ts), and
  [browser bridge](../../src/renderer/browser/remoteBridge.ts).
- **Ports.** `listLocalPorts` and `closeLocalPort` inspect and stop listeners
  on the local machine and are also exposed as owning-desktop app-controls.
  Remote HTTP port discovery and forwarding use an allowlisted forwarding
  gateway; they are not the same process-identity listing or close operation.
  See [local ports](../../src/host/localPorts.ts), [app-controls](../../src/host/app-controls/mcp/tools/localPorts.ts),
  and [HTTP routes](../../src/shared/remote/contract/routes/workspace.ts).
- **LSP.** `lspStart` is a generated passthrough, but `lspStop` and
  `lspSendMessage` are non-router operations. The renderer refuses to start a
  language server for a project on another machine and its transport consumes
  session events. A remote start entry alone therefore does not prove a usable
  remote LSP session. See [orchestrator](../../src/renderer/lsp/index.ts),
  [transport](../../src/renderer/lsp/ipcTransport.ts), and
  [route table](../../src/renderer/remoteProcedureRoutes.ts).

Raw DB replace/delete operations and host-side transfer/schedule helpers are
classified as internal, even when a higher-level network command has a related
effect. Native dialogs, clipboard, SSH and OS actions belong to the client;
the Electron browser window is Electron-owned, although the browser bridge
also exposes a limited set of remote browser state/commands. Never infer that a
related route has identical authority or payload semantics.

## Snapshot maintenance

Each procedure row names its category, principal current surfaces, owning
layer, IPC group/transport, route handler/owner where applicable, and source
evidence. `relatedHttpRoutes` records related domain APIs, **not** a promise of
method parity. `desktop-ipc` means the managed main handler can dispatch the
non-router name; it does not assert that a renderer actually calls an internal
helper or that attach mode admits it. HTTP rows record the generated route
contract separately. Additional client bridge overrides are recorded when
relevant; absence of a particular client label is not a client-parity claim.

The [freshness test](../../src/shared/remote/procedureInventory.test.ts) imports
the authoritative grouped/flattened IPC maps, router, adapter, passthrough,
attach allowlist and HTTP contracts, and compares names and route metadata with
the generated manifest. It also checks schema, uniqueness, counts, source-file
existence and route associations. It cannot prove the human ownership
classifications, capability/composition availability, UI call sites, semantic
equivalence of related APIs, or the absence of other preload methods; review
those claims when sources change.
