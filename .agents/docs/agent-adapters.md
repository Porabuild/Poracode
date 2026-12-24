# Agent Adapter Rules

How providers plug into Poracode: the isolation rules for shared code, the
adapter contract, and the checklists for adding a provider or a profile.
Per-provider behavior is in [Provider Notes](provider-notes.md); the shared ACP,
MCP, and hook-runtime subsystems are in [Provider Runtime](provider-runtime.md).

## Provider Isolation — Hard Rules

Shared code is code that is not inside one provider's own module
(`native/hostd/src/native_supervisor/providers/<kind>.rs` and its `<kind>_*.rs`
siblings, `providers/terminal/<kind>.rs`, `providers/one_shot/<kind>.rs`,
`native/hostd/src/agent_profiles/<kind>.rs`,
`native/crates/poracode-supervisor/src/<kind>_client.rs`,
`src/supervisor/agents/<kind>/` or `src/renderer/components/providers/<kind>/`).
It belongs to every provider equally, so a change made there for one agent is a
change made to all of them.

### The test for a violation

Ask: _would this line exist if that one provider did not?_ If not, it does not
belong in shared code. None of these may land in a shared file:

- A provider name in an identifier, string literal, or type — `antigravityBuffer`,
  `if (kind === "codex")`, `isGeminiShell`.
- A constant tuned for one agent's timing or output — an idle timeout, a retry
  count, a truncation width that only one CLI needs.
- A regex or parser for one vendor's payload format.
- A field on a shared state object that only one provider ever reads or writes.
- A conditional whose only purpose is to skip a step for one agent.

A provider name in a _comment_ is fine and often required — it documents the
real-world case that motivated an otherwise unexplainable generic behavior. The
rule is about control flow and data shape.

### The three escape hatches — use one, do not invent a fourth

1. **Declared capability.** The provider states a fact about itself in its
   `AgentDetectionSpec` (`native_supervisor/detection_usage.rs`), its ACP
   manifest (`AcpProviderManifest`), or its renderer registration. Shared code
   reads the flag.
2. **Behavior profile.** Lifecycle differences the transport must honor go in a
   named options object. Each field is documented by the _condition_ it
   addresses, never the provider that hit it, and defaults must be safe for a
   provider that declares nothing.
3. **Supplied hook.** Parsing or event synthesis for a vendor format lives in the
   provider's module and plugs in through `ProviderSessionHandle` or
   `ProviderEventSink` (`native_supervisor/providers.rs`), which give shared code
   a safe default.

Existing extension points built on the same pattern:

- Message payloads declare `turnIndependent: true` when a conversation stream
  publishes messages outside an agent turn. The renderer persists and renders
  them without reopening the agent's work timer. Providers own this
  classification.
- `registerModelDescriptionFormatter` (renderer) lets a provider parse its own
  catalog text into a numeric hint plus a localized explanation; the shared
  picker never parses vendor pricing formats.

Terminal launches compose a `TerminalProvider` per provider
(`providers/terminal/<kind>.rs`). ACP mode mapping (`ModeProfile`), MCP quirks
(`McpAssumption`), the native select behind the fast toggle (`fast_binding`),
non-standard sign-in errors (`sign_in_check`) and tool calls in a shape of the
agent's own (`tool_call_normalizer`, read by both transcript rows and approval
cards) are registered in `providers/acp_profiles.rs`. A hook reports a goal
change by setting `_meta.poracodeGoal` on the update; `goal_commands` marks
agents whose goal is only visible in the `/goal` prompts. `update_shape` and
`permission_normalizer` rewrite a whole session update or permission request
before the shared code reads it, and `prepare_workspace` readies the project
folder before the agent starts. `confirms_selection` marks agents
that can accept a new model but keep the old one, `reply_error` reads failures in
an agent's own wording, and `reports_sub_agent_work` marks adapters that show
their sub-agents' work themselves. `config_options` rewrites every list of config
options the agent reports, on session open, in setter replies and in updates,
before anything picks controls from it. An `update_shape` hook nests a sub-agent's own updates under the
call that runs it by setting `_meta.poracodeParentCall`. It keeps a call whose
work reports after the turn open with `_meta.poracodeBackground`, and ends it
from any later update with `_meta.poracodeFinishCall`, which also carries other
news of a row already shown. `_meta.poracodeSubAgent` adds `progress` and
`subAgentStatus` to a sub-agent's row. `followed` is for work an agent reports
only in files beside its session: a `session_follow::Watch` reads them on a
thread that runs only while there is work, with bounded reads confined to the
provider's folder, and its `session/update`s reach the worker during and between
prompts. `bypass_launch_args`
declares launch flags that make the agent approve every tool request itself: a
session started with them gets no answer from the host, and a turn that crosses
the full-bypass line starts the process again and resumes the conversation
(`providers/bypass_relaunch.rs`). `ProviderSessionHandle::needs_relaunch` tells
the sessions layer not to steer such a turn into the running process.
`stop_ends_process` marks an agent whose cancel reaches only a prompt in flight:
stopping work it started itself ends the process, and the next turn resumes the
conversation in a new one.
`dropped_session` recognizes an agent that lost a live session it can still
reopen: the worker reopens it and sends the prompt once more, or ends the
session when it cannot (`providers/acp_recovery.rs`). `reply_watch` (with
`reply_poll`) tells the ACP client that a reply is over although its prompt is
still open: the turn ends, running commands stay open as detached rows, and the
late answer is dropped.

Gap: the Node ACP hooks (`AcpSessionBehavior`, `AcpTextStreamExtension`, the
`acp*` transforms, turn-context and steer-context delivery, prompt-steering
profiles) were deleted with the Node supervisor, and
the Rust host has no general form of them beyond the ones above. Check the
provider module before relying on a behavior one of them used to provide.

If none of the three fits, add a new hook with a capability-shaped name and
document it here — not a branch.

### Extensions own their state

A hook must not add fields to a shared state object. Provider state stays in the
provider's session handle or module. Shared code never learns its shape.

### Tests follow the code

A test named after a provider, or one that feeds a vendor-specific payload,
belongs in that provider's suite. Shared suites assert the generic contract with
neutral fixtures — a shared test that only passes because one provider's parser
is attached is a coupling the type system will not catch.

### Enforcement

`scripts/provider-isolation-audit.mjs` runs in `bun run architecture:check`. It
counts string literals that are exactly a provider id in shared TypeScript and
Rust code, and fails when a file gains one. Provider folders, Rust files named
after a provider and tests are exempt. `provider-isolation-baseline.json` holds
the uses that existed when the check was added. Lower it with `--update` when
you remove some; never raise it to make a change pass. The audit sees only
string literals, so review covers identifiers, types, regexes and parsers.

### Worked example

Antigravity holds `session/prompt` unresolved while background tasks run, so the
stop reason arrives only when every task exits — never, for a dev server. Such a
boundary belongs in the provider folder, exposed to the ACP client as a
capability ("this agent reports end-of-reply out of band":
`acp_profiles::reply_watch`), never as a silence timeout that could complete a
turn silently.

The block-shape primitives in `src/shared/taskNotificationText.ts` predate this
rule and are shared with the renderer's transcript rendering; they are a known
exception, not a license to add vendor formats there.

## Adapter Contract

A provider is implemented in the Rust host. There is no `AgentAdapter` object at
run time; the TypeScript type in `src/supervisor/agents/base/types.ts` remains
for the Node sidecar code. A provider consists of these parts:

- **Detection facts** — `AgentDetectionSpec` in
  `native_supervisor/detection_usage.rs`: `kind`, `label`, binaries, version
  args, auth env vars and files, login command, update and installer commands,
  `base_spawn_env`, presentation modes, and default models, efforts, approval
  policies and sandbox modes. `mcp_max_blocking_call_ms` is the longest a
  blocking host tool call may stay open before the agent's client gives up.
- **Runtime lane** — `native/crates/poracode-supervisor/src/dispatcher.rs`: its
  own protocol (`CLASS2_PROVIDERS`), the Node sidecar (`CLASS3_PROVIDERS`), or an
  ACP manifest (`default_class1_acp_manifests()` in
  `native_supervisor/providers.rs`).
- **Protocol client** — `native/crates/poracode-supervisor/src/<kind>_client.rs`
  for providers that do not use the shared `acp_client.rs`.
- **Session mapping** — `ProviderSessionHandle` and `ProviderEventSink`; events
  must match `src/shared/contracts/runtimeEvent.ts`.
- **Terminal presentation** — a `TerminalProvider` in
  `native_supervisor/providers/terminal/<kind>.rs`, listed in
  `terminal_provider` (`providers/terminal.rs`): argv and environment, session
  ids, MCP and hook attachment, output status rules and OSC parsing, and the
  launch prompt. `heeded_when_hooked` names the screen readings that still count
  while hooks report status, for a CLI whose hooks do not tell the whole turn. `sessions/launch.rs` composes it.
- **Utility runs** — a `OneShotProvider` in
  `native_supervisor/providers/one_shot/<kind>.rs` (titles, commit messages,
  judging, review guides). Set `read_only_workspace` only when the command holds
  the agent to reading its working directory whatever the files there say: it
  reports `supportsReadOnlyOneShotWorkspace`, and the agent may then be run on
  a pull request's checkout, which is untrusted.
- **Session import** — a provider declares `SessionImportSupport` (account
  directory, store, filename filter, summary and transcript readers) in
  `providers/<kind>_import.rs` and registers it in `providers/session_import.rs`.
  `native_supervisor/session_import.rs` owns bounds, paging and replay, includes
  each saved profile's home, reads only inside those stores and writes nothing
  to provider homes. Remote clients import with the host's `import-session` thread
  command (capability `sessionImport` v1); `importSessionTranscript` stays
  desktop-local.

`base_spawn_env` applies to every Poracode-made spawn of the CLI. Declare it once
on the detection spec; never repeat it per command builder.

### Provider folder layout

Rust provider code is split by role, not by folder: protocol clients in
`native/crates/poracode-supervisor/src/`, session mapping in
`native_supervisor/providers/`. `src/supervisor/agents/<kind>/` now holds only
the SDK code of the sidecar providers (`claude`, `cursor`) and each provider's
`plugin/` hook assets.

## Plugin Architecture

Each provider is a self-contained plugin; no provider-specific `if/else` lands in
shared runtime, UI, or layout code.

- **Supervisor:** provider logic (commands, detection, parsing) lives in the
  provider's Rust modules.
- **Renderer:** each provider has `src/renderer/components/providers/<kind>/`
  with a lightweight `manifest.ts` (localized label, ordering) and an
  `index.tsx` that registers its UI: `registerProviderIcon`,
  `registerComposerControls`, `registerCommitGenDefaults` /
  `registerTitleGenDefaults` / `registerConflictResolverDefaults`.
  `providerManifest.ts` eagerly discovers manifests; `bootstrap.ts` separately
  discovers the UI modules and is loaded explicitly by the renderer entry. The
  providers barrel does not bootstrap, which keeps utility imports and Node
  tests free of provider TSX side effects. Do not add provider barrel exports or
  shared model/utility ordering arrays.
- **Shared renderer provider modules** (import these leaf modules directly; they
  stay side-effect-free until a provider registers): `ProviderIcon.tsx` (icon
  registry + lookup), `StatusIcon.tsx`, `statusTone.ts`, `providerComposer.ts`
  (composer controls and config normalizers), `providerSlashCommands.ts` (GUI
  slash commands), `utilityTask.ts` (utility-task ranking and registry), and the
  feature-owned `commitGen.ts`, `titleGen.ts`, `conflictResolver.ts`.
- **Native install metadata** stays an explicit renderer registry
  (`agentRegistryNative.ts`).

## Capability-Based UI

The UI shows only controls the agent's `capabilities` declare. Do not render
controls for features a CLI cannot support (no effort selector where the
provider has no efforts, no sandbox modes where it has none).

## WSL Routing

- WSL projects are detected via `ProjectLocation.kind === "wsl"`.
- Agent commands are wrapped:
  `wsl.exe -d <distro> --cd <linuxPath> --exec <command>`.
- `batchWslCommandsAsync()` combines commands into one `wsl.exe` invocation;
  each spawn costs roughly a second.
- `resolveWslShellPath` is cached per distro and falls back to `/bin/bash`
  (not `/bin/sh`) so rc files — nvm/fnm/asdf — are still sourced.
- Install detection runs per environment (Windows and each active WSL distro
  independently).

## Adding a New Provider — Full Checklist

A provider spans a Rust host implementation and a renderer plugin. Renderer
metadata is discovered automatically; the host tables are explicit. Items marked
**often missed** are the ones that silently break a feature.

Before selecting a reference implementation, apply the [cross-provider integration lessons](provider-integration-lessons.md). The evidence index covers the existing provider families and profiles; qualify relevant patterns against the target version instead of copying historical assumptions.

### 1. Supervisor adapter — `native/`

- Add the `AgentDetectionSpec` (see [Adapter Contract](#adapter-contract)).
  - **Often missed — update:** set `built_in_update` for a CLI self-updater
    (`x update`) and `npm_package` when the CLI ships on npm. Without a package
    there is no latest-version detection.
  - **Often missed — auth:** `login_command` alone is not proof of a session.
    Point `auth_files` at the credential the login writes, not at a config
    directory, which usually appears on first run.
  - **Often missed — `base_spawn_env`:** if the CLI runs a background
    self-updater (or another opt-out-able side effect) on spawn, declare the
    opt-out env here.
- Build launch and resume argv in `providers/terminal/<kind>.rs`: pass a
  trust/skip-prompt flag so the PTY never blocks.
- Add the protocol client and session mapping for a structured (GUI) session,
  with Rust tests beside them.

### 2. Supervisor registry

- Register the runtime lane: a `CLASS2_PROVIDERS` / `CLASS3_PROVIDERS` entry in
  `dispatcher.rs`, or an ACP manifest in `default_class1_acp_manifests()`.

### 3. Renderer provider — `src/renderer/components/providers/<kind>/`

- `<Kind>Icon.tsx` — `createProviderIcon({ cssPrefix, path, viewBox })`.
- `manifest.ts` — a `RendererProviderManifest` with the canonical `kind`,
  localized `label`, discovery/model-picker `order`, and optional
  `utilityOrder`.
- `index.tsx` — use the manifest's `kind` for `registerProviderIcon`,
  `registerComposerControls` (plan/work toggle + approval control), and the
  commit/title/conflict-resolver defaults if the provider should appear in
  "auto" utility-task selection.
- A new or changed manifest label needs `bun run i18n:extract` and translations in
  every catalog ([i18n](i18n.md)).

### 4. Renderer native install registration

- **Often missed:** add a `NATIVE_AGENT_REGISTRY_ENTRIES` entry in
  `src/renderer/views/SettingsOverlay/parts/agentRegistryNative.ts`
  (per-platform install command, `docsUrl`, any ACP registry aliases). Without
  it there is no in-app install. Browser-MCP scope belongs in the supervisor
  `DetectionSpec`, not a renderer map.

### 5. Tests and verification

- Provider additions and version/capability updates must complete [native steering qualification](../skills/provider-chat-smoke/SKILL.md#native-steering-qualification), including newer-version support checks before retaining cancel-and-resend.
- Test the client and session mapping with `cargo test`; follow the
  [rust-development skill](../skills/rust-development/SKILL.md).
- Run `bun run typecheck`, `bun run lint`, targeted `bun run vitest run`, and
  `bun fmt --no-script --check <changed paths>`.

### Capability-specific

- ACP/structured GUI session → an ACP manifest or protocol client, plus
  `presentation_modes` on the detection spec.
- Status hooks for terminal launches → a `plugin/` dir under
  `src/supervisor/agents/<kind>/` with `plugin.json` and a declarative
  hook-spec.json, and `takes_hooks` plus `attach` on the `TerminalProvider`. See
  [Provider Runtime](provider-runtime.md#hook-runtime-resolution).

For launch hooks, see `providers/terminal/qoder.rs`. Use detected presentation capabilities rather than assuming a provider is terminal-only.

## Giving a Provider Multiple Profiles

A profile is a second account or configuration of an existing built-in provider
(a second Claude account, a Cursor key for another org). Each profile is an
`AgentInstanceConfig` whose `driver` is the provider id; it surfaces as the
instance-scoped kind `<driver>:<instanceId>` with its own adapter, sidebar
entry, model-picker group, and settings page.

Generic code already handles profiles (sealing settings writer,
`createProfile` / `setProfileEnvironment` IPC, sidebar nesting, instance badge,
profile list UI, `removeAgentInstance` cleanup). The host probes each instance
with its driver's detection spec and applies its environment, binary, args and
home at launch (`native_supervisor/sessions/launch_profile.rs`). Adding profiles
is four declarations:

- **Host driver** — a `ProfileDriver` in
  `native/hostd/src/agent_profiles/<kind>.rs`, listed in `PROFILE_DRIVERS`. It
  mirrors the shared contract and validates the profile's config and
  credential variable.
- **Register the driver** — add `{ driver: "<id>" }` (plus `credentialEnvVar`
  when the provider authenticates with a single secret) to
  `AGENT_PROFILE_DRIVERS` in `src/shared/contracts/agentProfiles.ts`.
- **Profile descriptor** — set `profiles: <provider>ProfileSupport` on the
  provider's `NATIVE_AGENT_REGISTRY_ENTRIES` entry. It supplies only what
  differs: the extra add-form field, row subtitle component, removal-consequence
  copy, and `createPayload`. Optional `onCreated` pins provider settings that
  must exist before the first detection pass. A per-profile unique default (a
  config/home directory) comes from the allocated id passed to
  `field.placeholderFor(name, id)`, never from the name — distinct names can
  slugify alike, and a shared home shares credentials.
- **Profile page** — the provider's `settingsPanel` already receives
  instance-scoped kinds; branch on your own
  `extract<Provider>ProfileInstanceId(agentKind)` to render the per-profile
  editor.

Do not add per-provider profile branches to `mergeManagedSharedSettings`,
`ProviderIcon`, `SettingsSidebar`, `SingleAgentSettings`, or the IPC surface.
Reference implementations: `cursor` (single sealed credential), `claude`
(free-form environment plus an opaque per-profile `config`), `codex` (per-profile
`CODEX_HOME`).
