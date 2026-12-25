# Provider Notes

Per-provider behavior that the code alone does not explain. Read the section for
a provider before changing its adapter or renderer plugin. Rules that apply to
every provider are in [Agent Adapter Rules](agent-adapters.md).

These notes were written against the TypeScript adapters, which were deleted with
the Node supervisor. Provider code is now in the Rust host
(`native/hostd/src/native_supervisor/`,
`native/crates/poracode-supervisor/src/<kind>_client.rs`). A TypeScript file
named below that no longer exists is history, and the behavior described with it
may not exist in Rust. Confirm in the code.

## Finding provider facts

- **Built-in providers:** `AGENT_DETECTION_SPECS` in
  `native/hostd/src/native_supervisor/detection_usage.rs`.
- **Models, efforts, modes:** the defaults on the detection spec, then the
  provider's probe under `native_supervisor/detection/`. Read the probe rather
  than trusting a static default.
- **GUI (structured) presentation:** `presentation_modes` on the spec together
  with version gates and resume/runtime restrictions. A declared mode alone does
  not qualify every version or saved session.
- **Cross-provider lessons:** [integration lessons](provider-integration-lessons.md) records the audited provider/profile inventory and reusable source/test-backed checks.

## Antigravity

One built-in agent whose two presentations both come from the `agy` CLI:
Terminal is the CLI itself, and Chat is the built-in `agy acp` server,
requiring agy 1.5.4 or newer (older CLIs must upgrade; there is no fallback).
The separate `antigravity-acp` registry artifact is retired: installation is
refused, the artifact never appears in registry listings, stale instances never
instantiate a generic provider, and the settings migration drops its install
record, registration, and opt-out entries while rewriting every legacy
`acp-generic:antigravity-acp` kind key to first-class `antigravity`. Existing
conversations survive the retirement untouched because Chat launches
`agy acp --app-data-dir antigravity-acp`, intentionally keeping the shared
conversation/brain root instead of polluting interactive CLI history; registry
1.5.2 and built-in 1.5.x read each other's sessions in both directions. Usage
quota comes only from the CLI (the built-in server has no `/usage` slash
command): Windows and Linux run `agy -p /usage`, reusing the CLI auth token
silently, and macOS runs `agy usage --json` when `agy --help` lists it.
A refresh the user asks for also reads a running WSL distribution when Windows
itself has no answer.

Antigravity's background-task text and held-prompt handling are the worked
example in [Provider Isolation](agent-adapters.md#worked-example). The harness
behavior below was first qualified against the retired registry artifact
(`agy_acp_server` 1.5.2, recorded wire and transcripts 2026-11-25); the built-in
`agy acp` server shares the same harness family and was re-verified live on
1.5.18 for sessions, modes, steering, cancel, images, questions, and MCP. On
2026-12-01, `agy` 1.5.21 was audited across the 1.5.0–1.5.21 changelog and
live-probed read-only (`models`, `--help`, `acp --help`, `-p /usage --output-format json`,
and `agy acp` `initialize`/`session/new` handshake): Poracode supports `--mode auto`
in CLI argv/capabilities/status-line sync, `XHigh`/`Max` efforts and official
two-column model display labels (`Orchestrator (Neon/Carbon/Argon)`), user-global
`~/.agents/skills` (added in 1.5.16, lower precedence than `~/.gemini/config/skills`),
and WSL `.db` conversation discovery. Live multi-turn prompts and steering were
not re-run on 1.5.21 (last live-verified on 1.5.18). On 2026-12-16, `agy` 1.5.32
was live-probed across held background commands (`WaitMsBeforeAsync`),
`IsDaemon: true`, `schedule` timers, `invoke_subagent`, background-completion
wakeups, concurrent text and `resource_link` steering, mid-hold
`session/set_config_option`, and `session/cancel`: `IsDaemon: true` resolves
immediately (`end_turn`), while non-daemon background commands, `schedule`
timers, and `invoke_subagent` keep `session/prompt` open until background
work exits. Issuing a new `session/prompt` (text or `resource_link`) or
`session/cancel` while a prompt is held immediately resolves the prior held
prompt (`end_turn` or `cancelled`) and runs the new turn right away, and
`session/set_config_option` succeeds while held. `ANTIGRAVITY_ACP_PROMPT_STEERING`
therefore declares `supersedesHeldPrompt: true` and `supportsNonTextPrompt: true`,
while `AntigravityTurnHoldDetector` carries active background tool tracking and a
monotonic `lastHeldStepIndex` across held-prompt supersession so subsequent
turns can still detect background-wait holds without re-triggering on older
transcript steps. The runtime is never pinned:
it is whatever `agy` version the user has installed.

**Turn hold.** `agy_acp_server` keeps `session/prompt` open until every
background task exits. From 1.4.1 its only stderr boundary
(`RAW WS MSG: {"trajectoryStateUpdate":{..."STATE_WAITING_FOR_TASKS"}...}`) is
debug-level and absent at the default verbosity, so
`providers/antigravity_turn_hold.rs` reads the waiting state from the parent
transcript: the latest step is a finished, text-only `PLANNER_RESPONSE` while
an earlier step is still `RUNNING`, sustained for 1.5 s with a tool call open
on the wire. It reaches the ACP client through the `reply_watch` capability.
The turn ends, command rows stay running until the agent reports them, and the
prompt's late answer is dropped. Do not launch the server with `--debug` to get
the stderr line: debug output logs request headers including an API key, and
about 380 KB per process start.

**Rows and goals.** `providers/antigravity_acp_shape.rs` rewrites `agy`'s tool
calls (`/E:/` paths, PascalCase arguments, command output and exit code,
`search_web`, MCP tool names, `Run <tool>` titles, the phase-handoff tools).
`providers/antigravity_reader.rs` maps `/goal <objective>`, `/goal
cancel|stop|status|clear` and the hidden `<!-- GOAL_COMPLETE -->` /
`<!-- GOAL_CANCELLED -->` markers to the goal card, and settles `read` rows at
the next reply text or thought, because `agy` reports them completed only at the
end of the reply.

**Subagents.** The protocol's stable subagent sessions (`subagent_update`, ACP
v1, 2026-11-20) are not implemented by `agy_acp_server` through 1.5.18, and the
shared client does not advertise `clientCapabilities.subagents`. The wire carries
a launch (`invoke_subagent`, titled `Run invoke_subagent` with a `Subagents`
array or a flat `{ Prompt, Role, TypeName }` spec from 1.5.18, empty `rawInput`
before), closes it within milliseconds with a receipt, and forwards the child's
tool calls on the parent session under `<conversationId>:<stepIndex>` ids. The
child's text and report never appear there, so `providers/antigravity_subagents.rs`
tails the transcripts under
`~/.gemini/antigravity-acp/brain/<conversationId>/.system_generated/logs/`
(`antigravity_transcript.rs`: only the folder of an id that names one folder,
links out of it refused, bounded reads, half lines wait).

- Each launched sub-agent has its own row. The parent transcript names its
  conversation (the `GENERIC`/`INVOKE_SUBAGENT` receipt, or the
  `manage_subagents` list by role) and carries its report (`SYSTEM_MESSAGE`).
  `antigravity_child_rows.rs` shows the child's thoughts, tool calls and results
  under the row. A child's wire calls are dropped once its conversation is known.
- A child command awaiting approval arrives without a conversation. It stands
  for the row of the one running child that planned exactly that command;
  otherwise it stays a top-level row and the transcript row is not repeated.
- Rows outlive a completed turn and fail after five quiet minutes. A stopped or
  failed turn and a closed session end them.
- A launch that needs approval keeps its own row; the sub-agent rows appear
  beside it once approved. Where `agy` keeps no conversation folder, the launch
  row stays the only row (`antigravity_reader.rs` nests under it the calls of
  another conversation while it is the only open launch).
- Replayed `session/load` history is not intercepted. WSL sessions read the
  distribution's home over `\\wsl.localhost`.
- Not ported: the generic-title launch interception for `agy` before 1.4.1
  (chat needs 1.5.4) and the `logAbsoluteUri` transcript fallback, which would
  read a path outside the conversation folder.

**Background-task reports and dock.** 1.5.2 reports a finished task to the
planner as a `<SYSTEM_MESSAGE>` beginning `Task id "<id>/task-N" finished with
result:`. `providers/antigravity_task_reports.rs` reads that form and the older
`<task_notification>`, `<received_message>`, `# Background Task Update` and
`**Background task ...**` forms out of reply text, across chunk boundaries.
`providers/antigravity_background.rs` keeps a command row open after a launch
receipt and ends it from the report; a report for a task with no row (a
restarted host, whose rows are gone) gets a row of its own. Reports still count
after a Stop. `providers/antigravity_dock.rs` lists in the background-task dock
daemons, flash-to-background commands, `WaitMsBeforeAsync` commands the model
went on past, and `schedule` timers and crons until their report. `agy` offers
no per-task stop. Sub-agents are not dock entries; their running rows show them.

**Settings.** Over ACP the server exposes exactly three session config options
(`model`, `thought_level`, `mode`), which the composer renders dynamically. It
also accepts a per-session built-in tool filter and system prompt under
`_meta.antigravity` (`enabledTools`, `disabledTools`, `eagerMcpServers`,
`systemPrompt`); Poracode sends none of them. The engine's `run_workflow`
built-in is never referenced by the server, and no swarm mode exists in it.

**Turbo.** `agy acp` has no Turbo session mode (`turbo`/`bypass` mode ids are
rejected; 1.5.29 offers `default`, `accept-edits`, `auto`, `plan`). Its Turbo
equivalent is the launch flag `--dangerously-skip-permissions`, which the
terminal lane also uses. Chat's Bypass Permissions (`never`) therefore launches
`agy acp` with that flag (`bypass_launch_args` in `providers/acp_profiles.rs`);
Poracode never answers a permission request on such a session, and moving into
or out of Bypass restarts and resumes the thread's process before the next
prompt.

**Orchestrator effort.** Orchestrator rows (`Orchestrator (Neon|Carbon|Argon)`)
have no `--effort` and, over ACP, no `thought_level` (1.5.29 rejects every
level). Their effort belongs to the planner role:
`settings.orchestrator.planner = "<Model> (<Effort>)"`, where `<Model>` is the
catalog model named after the row's family (`Gemini 4 Neon`). The terminal lane
passes it per session with `agy --settings` (never saved) and offers the
planner's efforts in the composer; a family with no catalog model (Argon) has
none. `agy acp` does not accept `--settings`, so Chat keeps Orchestrator
effort-less rather than writing the shared `antigravity-acp/settings.json`.

## Claude

`steerContext` (mid-turn crew reminders) rides on a programmatic `PostToolBatch`
hook, registered only on sessions launched with `mayReceiveContextSteers`: each
registered hook costs a control round-trip per tool batch. The text goes out as
the hook's `additionalContext` at the main agent's next batch (sub-agent batches
carry `agent_id` and are skipped). The steer resolves with the main-thread reply
from a later response, and rejects at turn end, Stop, restart or close, because
Claude Code drops hook context when a tool result ends the turn. The attachment
stays off the SDK stream and out of the session import.

The GUI session hands Poracode's MCP servers to the CLI at spawn, so even the
first request after a `--resume` respawn lists them. POSIX and Windows launches
pass a private `--mcp-config` file (staged by `stageLaunchFiles`: owner-only
mode or ACL) through `extraArgs`, deleted once `initializationResult()`
settles; WSL keeps the inline `mcpServers` option, since the file's host path
would need translating. A restarted query (rollback, context resize) spawns
with the set the last turn resolved, not the launch snapshot. When ToolSearch is
usable, `CLAUDE_CODE_MCP_STARTUP_WAIT_MS=0` keeps the first turn from waiting
for them to connect (an explicit user value wins); CLIs before 2.1.274 ignore it
and wait for the servers on the first turn instead. `setMcpServers` cannot
remove or replace a spawned server until a same-name entry takes it over; an
identical entry takes it over without reconnecting. The first change therefore
sends the spawned servers together with the desired set, then the desired set
alone to drop the rest. Never call `toggleMcpServer` for Poracode's servers: the
CLI persists it to `disabledMcpServers` in the user's `~/.claude.json` project
entry, which switches the server off for every Claude session in that directory
and outlives the session.

Claude often edits files through Bash instead of Edit/Write, notably in auto mode.
The CLI reports those edits in the Bash result's `bashEditDiff` (untyped in the
SDK), which `bashEditDiff.ts` maps to `file_change` rows after the command. By
default the CLI sends it at most in auto and bypassPermissions modes, so
`enableBashEditDiff` turns on `bashEditDiffEnabled` for each GUI query unless a
settings layer already sets it. Backgrounded commands carry none. The CLI sends
hunks for the first 5 files only, and the mapper adds at most 50 rows per command.
Changed lines may be shown only when `screened` is false and `tool_result_meta`
has neither `screened_by_plugin` nor `rewritten_by_plugin`; otherwise rows carry
file names only. `shared` means another process may have made some of the changes.

Claude background tasks (backgrounded Bash, monitors, sub-agent workflows) are
owned by the CLI process. Poracode deliberately keeps no warm Claude CLI after
an explicit user Stop: `requiresSessionCloseForInterrupt("user-stop")` retires
the live (or still-starting) query immediately, even when no background roster
has arrived yet. The saved provider session id is reused on the next submit, so
history and an active goal resume from the provider (`active_goal` re-creates
the dock without opening a turn). Before closing the query, Poracode sends the
SDK's `stop_task` for every known task id and keeps the query input open until
both the native stop ACK and a terminal `task_notification` or authoritative
roster removal settle, under one absolute bounded deadline. That deadline also
covers the foreground interrupt/queue-cancellation ACK; while it is unsettled
the stream keeps accepting late task starts, and a still-pending or rejected
foreground control is reported as unconfirmed. A late task (including one
without a run id) is stopped too; an initially empty roster keeps only a short
receptive window. If a native control fails or work remains unconfirmed at the
deadline, the existing background-task-stop error is surfaced while process
cleanup still runs. Poracode then lets the owner CLI shut down through its own
bounded transport wait before force-killing anything left. A task the CLI
itself daemonized outside its process tree cannot be reached without broad PID
discovery, which Poracode does not do; the CLI's terminal task signal is the
supported ownership boundary. Internal steer interrupts and natural turn
completion reuse the process, queued goal steers survive a steer, and the
supervisor clears the staged replacement once before an explicit Stop so it
cannot open the next turn. A Stop on a settled non-Claude session no longer
arms a foreground interrupt or watchdog.

## Grok Build

Grok Build exposes terminal, ACP, and SDK lanes under one provider. Its SDK
lane runs Structured Chat through the user-installed `@cursor/sdk` local
runtime. Fresh installs use `@cursor/sdk@^1.5.3`. Existing packages remain
supported from `1.0.38` through stable 1.x. Stored `sdk:` references select the
SDK lane. Unprefixed Grok Build chat references select ACP. Retired Cursor
CLI/ACP references cannot resume and their saved history remains available.
Native discovery asks the sidecar's `cursorSdkWorker.mjs` for the SDK, its
catalog and its sign-in, on the host and in each WSL distribution
(`providers/cursor_sdk.rs`). No worker starts without a key, a recorded
install, or `@cursor/sdk` in one of the folders the worker searches. A machine
with a custom location and none of the first two reads as not installed until a
key is saved.

A new Chat session that names no runtime runs on the SDK when it is signed in
and no CLI was found. The launch does not say where it runs, so a CLI in any
probed environment keeps ACP; choose SDK in the composer for an SDK-only
environment beside it. A cancelled discovery discards a running probe's result;
the worker ends with its own deadlines (15 s to start, 30 s in WSL, then 20 s).

- **Grok Build ACP 1.0.116.** The stable Windows x64 CLI (build
  `d45bc0d81417`) accepts protocol 1. Live Rust host checks covered an
  attached text file, recall after reopening the same session, cancellation
  during streaming, and child grouping after resume. Send empty MCP arrays
  explicitly. Select Fast only when
  the model list includes its sibling. The CLI reports per-prompt consumption
  in `_meta.usage` and sends subagent lifecycle events through
  `_x.ai/session_notification`. Concurrent prompts during a live subagent
  run produced separate turns. Keep interrupt-and-drain for steering until
  same-turn delivery is verified. This qualification excludes macOS and WSL.
- **Earlier unified CLI qualification.** The stable installer selected unified CLI
  `2.0.9` (build `a43f92cc35ed`, reported public version `1.0.100`). The
  macOS arm64 artifact matched the published SHA-256. Native macOS and Windows
  x64 probes confirmed the unified version and ACP protocol 1 initialization via
  `grok --no-auto-update agent stdio`. The ACP handshake advertises auth method
  `grok.com`. It can still carry legacy branding in its display payload.
- **Profile authentication.** Two isolated profile homes on macOS each reported
  signed out from `grok whoami` with exit code 0, advertised device login, and
  accepted logout. Their ACP handshakes initialized independently. The signed-out
  ACP probe rejected session creation with authentication required. These
  checks covered profile routing and the signed-out state. No interactive
  account sign-in or authenticated ACP prompt was performed with those homes.
  [Official Grok Build downloads and documentation](https://grok.com/product/build).
- **Release evidence.** The previous inspected release was 1.4.0. The official
  notes cover 1.4.1 (MCP diagnostics and child inheritance) and 1.5.0 (streaming,
  usage, model validation, shell cwd, MCP, and store changes). For 1.4.2 and
  1.5.1–1.5.3, the qualification inspected published declarations and relevant
  bundled JavaScript. No patch-specific notes were available in the reviewed
  changelogs. [TypeScript API](https://docs.grok.com/build/agents-window/sdk/typescript),
  [SDK release notes](https://prod.cursor.com/docs/release-notes/sdk).
- **Local goals.** The 1.4.2 SDK can receive a goal prompt, but its local run
  did not continue an active goal when the first turn ended. From 1.5.0
  through 1.5.3, the SDK owns continuation behind the
  `agent_goal_continuation` account gate. Its local code stops on cancellation,
  missing or inactive goal state, or an unchanged continuation count after a
  continuation. The 1.5.3 local converter discards `createGoalToolCall` and
  `updateGoalToolCall`. Neither public stream provides an authoritative goal
  update. Poracode passes prompts through and adds no goal dock, controls,
  checkpoint-dependent projection, or retry loop.
  [Upstream reproduction and fix confirmation](https://forum.cursor.com/t/cursor-sdk-local-runtime-goal-creates-an-active-goal-but-the-run-ends-instead-of-continuing-cli-continues/178961).
- **Live qualification.** On macOS arm64 with Node 26.14.0, installed
  `@cursor/sdk` 1.5.3 ran through the Poracode worker using the configured
  Nightly base provider credential. The public `Cursor.me()` identity
  matched the worker catalog probe. One `composer-2.5` goal send emitted
  three SDK turn ends, with further tool activity after the first two.
  No public goal lifecycle event appeared. The 55-second run limit
  cancelled the still-open run, so final checkpoint status, exact
  continuation count, and goal completion remain unverified.
- **SDK custody.** Explicit profile/Poracode keys take precedence. SDK
  1.5.1 added `GROK_BUILD_API_KEY` ahead of `CURSOR_API_KEY` in ambient
  resolution. Poracode resolves either alias to the same explicit credential
  for probe and launch, including supported older SDKs, redacts both aliases
  in diagnostics, and keeps scoped keys off WSL argv. The Windows worker
  launcher removes both aliases from the child environment and WSLENV, so
  an unscoped host credential cannot override the target login shell. SDK readiness, model
  catalog and authentication come from the SDK worker alone. The worker
  calls `Cursor.me()` on the class namespace with its static receiver and
  uses the catalog probe's credential.
- **Tools, steps and usage.** The 1.5.0 public `shell-tool-call-delta`
  includes a call ID and stream. Poracode routes it to the matching command
  and reconciles stdout and stderr separately against the final snapshot.
  Legacy shell deltas still route only when a call can be identified.
  `step-started`/`step-completed` delimit model output. Raw and normalized
  per-turn usage are deduplicated, including repeated identical samples from
  distinct turns. `model-call-completed` stays informational. With no per-turn
  sample, the mapper can use 1.5.0's partial terminal usage on cancellation or
  error. SDK 1.1.0+ counts cache reads/writes inside `inputTokens`; older
  supported releases count uncached inputs separately. Context occupancy
  comes from the SDK SQLite checkpoint.
- **Local steering and Stop.** The public local `Run.steer` outcomes remain
  `complete_delivered` and `revert_to_followup` through 1.5.3. The worker
  rejects the cloud-only queued object to prevent duplicate delivery.
  In the live 1.5.3 run, a steer sent during the child's tool call left the
  same child emitting updates for 49 seconds. The acknowledgement
  `revert_to_followup` arrived during timeout cancellation, so native steer
  delivery remains unverified. In a separate live run, explicit Stop sent
  on the first stdout chunk returned `cancelled: true` in 22 ms and the run
  returned `cancelled` in 24 ms, before the shell's final output.
- **Platform and internal surfaces.** The SDK package still selects the
  native helper using the installed package tree and platform, and the worker
  retains its existing Windows long-path handling. This pass did not qualify
  Linux, Windows, WSL, cloud execution, reconnect callbacks, or live MCP,
  skills, approvals, and client-service requests. Poracode leaves
  `hostMcpBridgeUrls` to the SDK's own hosts.

## Devin

`providers/devin_acp_shape.rs` reads the `cognition.ai` goal and sub-agent
fields and normalizes the tool rows described below. Devin sends sub-agent
metadata and streaming message ids only to a client that advertises
`cognition.ai/subagentSupport`, `partialContent` and `messageGrouping`, so
`DevinClient::initialize` does. A bound background launch keeps its row past the
turn, and the worker also reads between prompts (`providers/devin_view.rs`), so
a later report fills that row; lead text that arrives then opens a turn of its
own. Pausing a goal interrupts the turn in `sessions/input.rs`.

The Rust host answers `_cognition.ai/request_diagnostics` from the language
servers it runs for the session's project (`providers/devin_diagnostics.rs`,
`lsp/diagnostics.rs`). With no diagnostics source it declines the method, so the
agent is not told that the project has no findings.

- Exec input streams after the call opens, and commands run in Poracode-hosted
  terminals without content references; the adapter declares
  `attribute-on-create` correlation and annotates its `Exited with code N`
  completion status.
- Tool-call normalization turns read line summaries into lazy file reads,
  supplies image paths, suppresses the question-call duplicate, and appends
  web-search URLs from metadata.
- Background `run_subagent` input streams after the call opens, and the call is
  re-sent with its full input before it runs. Devin rebuilds the call title from
  the partial input, so the card uses the subagent's own `title` argument
  instead; otherwise every streamed key adds a status line to the card. In a
  parallel batch, a launch can be acknowledged before its
  `cognition.ai/subagent_started` (3000.12.28). A session source holds that
  acknowledgement until the start binds the call; the next lead output or the
  turn end releases it unchanged. Child completions omit the shared
  detached-reply marker, since Devin sends no parent reply, so they do not split
  the lead's live message or reasoning.
- Fusion sidekick activity arrives without a handoff tool call: its tool calls
  carry `cognition.ai/sidekick: true`, and its unmarked todo `plan` update renders
  inline in the lead transcript and replaces the lead's plan.
- Devin's native goals map snapshot metadata to the shared goal item and split
  continuation messages. Resume and clear use prompts; pause interrupts the
  active turn via `goalPauseInterruptsTurn`. Goal state is process-local;
  no-goal replies clear a stale dock. The 50-turn auto-pause was not captured
  live; a paused snapshot would display as Paused.
- Both Terminal and structured Chat default to Bypass permissions (`Plan` still
  selects the ACP plan mode). Signed-in ACP also advertises Smart and Ask;
  Bypass remains the default policy. `devin_mode` (`providers/devin.rs`) does
  this mapping; shared ACP code has no provider-specific mode rules.
- ACP runs only for GUI threads, because `session/new` alone does not persist a
  native session. Terminal launches use native SQLite ID discovery without
  reading transcript content; overlapping discoveries in the same cwd stay
  unresolved on purpose.
- Devin advertises HTTP and SSE MCP since 3000.12. Its disk overlay remote
  shape (`{url, transport:"http", headers?: map}`) is turn-proven on
  3000.12.28 (2026-11-08): Poracode-hosted endpoints therefore connect over
  HTTP directly in both the overlay and `session/new` — the host applies
  their tool policy, so no relay process spawns and `disabledTools`
  filtering still holds. Non-hosted remote servers and filtered stdio
  servers keep the stdio relays, and cloud launches still omit stdio
  servers entirely. Devin routed a loopback MCP endpoint through an
  unreachable `HTTP_PROXY` until `NO_PROXY` listed the host; the shared ACP
  launch extends `NO_PROXY`/`no_proxy` for direct MCP endpoints whenever a
  proxy variable reaches the agent (exported inside WSL via `command.env`).
  The overlay preserves existing config and durable session storage.
- Local native GUI threads share one pooled `devin acp` process per launch
  identity (qualified on 3000.12.28: concurrent sessions keep isolated
  cwd/config, per-session `session/cancel`/`close`, and `session/load`
  replay routed to the addressed id only). The process spawns in a private
  empty directory, so its stdio MCP servers start there rather than in any
  project root. A process serves at most 8 sessions; unaddressed
  diagnostics pulls are answered while exactly one session has agent work
  in flight — or while several working sessions share the same project
  (equal route keys answer identically). A member whose close fails after
  its turn settled is quarantined instead of killing the process, and an
  idle session closes quietly when the process dies. Agent shell
  commands inherit the process env, so the pool keys on the normalized
  project env: per-project exports (for example direnv's `GH_*`) never
  cross projects, and only per-shell bookkeeping noise is ignored.
- Terminal MCP injection is not supported: the CLI has no verified per-thread
  MCP override, and shared user/project config is left untouched.
- Usage comes from the private CLI quota endpoint. Accounts without quota
  windows report unsupported; overage shows as a remaining credit balance.
  Account metadata is not parsed from undocumented CLI output.

## Gemini

Targets `@google/gemini-cli` `v0.68.0` across Terminal, ACP Chat, Crossagents
delegation, session import, usage, and isolated `gemini:<id>` profiles (protocol
and adapter contracts are unit-tested; live CLI/ACP verification requires a
host with `gemini` installed).

- **ACP stream & silent failures (`acpTransform.ts`, `acpErrors.ts`):**
  Gemini CLI's ACP handler emits `agent_message_chunk` messages starting with
  `[MODE_UPDATE]` when acknowledging `session/set_mode` (such as switching into
  `yolo` mode on turn start), and can catch model/auth/safety stream errors
  while still resolving `session/prompt` with `stopReason: "end_turn"` and no
  assistant prose. `createGeminiAcpSessionTransform` normalizes `[MODE_UPDATE]`
  chunks to `session_info_update` before shared activity tracking runs, so
  `resolveGeminiEmptyResponseError` (`acpEmptyResponseErrorResolver`) fails
  loudly instead of completing with `output: ""`. It also normalizes Gemini's
  `LocalSubagentInvocation` / `DelegateInvocation` calls to canonical `task`
  subagents, `enter_plan_mode` / `exit_plan_mode` to `EnterPlanMode` /
  `ExitPlanMode`, and `write_todos` calls with `rawInput.todos` to `todo_write`.
  `resolveGeminiPromptErrorReason`
  (`promptErrorReason`) maps HTTP 401/403 and rejected API-key/OAuth RPC errors
  to `"auth_required"`. Non-WSL Crossagents launches also prime the project's
  POSIX shell environment (`primeProjectShellEnv`) so login-shell API keys reach
  delegated child processes.
- **Files (`acp_profiles.rs` `client_services`):** Gemini reads and writes files
  itself. Its ACP mode turns a missing-file answer from the client into
  `[object Object]`, so creating a file would fail.
- **Usage metrics & model catalog (`detection.ts`, `index.ts`):** ACP prompt
  responses carry per-call token counters rather than cumulative totals or
  context occupancy (`promptUsageCounterKind: "per-call"`,
  `promptUsageReportsContext: false`). Because ACP model discovery omits context
  window sizes, `GEMINI_MODEL_CONTEXT_TOKENS` maps documented Gemini (`1M` /
  1.5 Pro `2M`) and Gemma 4 (`256K`) models explicitly without inventing sizes for
  unknown aliases. `capabilitiesProbe` forwards ACP `modelEfforts`,
  `modelDefaultEfforts`, `fastModels`, `subProviders`, and `modelSubProvider`,
  and honors `ctx.probeEnv`.
- **Auth & config custody (`detection.ts`, `session.ts`, `sessionImport.ts`):**
  `evaluateGeminiAuthEvidence` requires real credential evidence (API key env var,
  service account, Vertex ADC/project, `oauth_creds.json`, `FileKeychain`
  `gemini-credentials.json`, macOS Keychain `gemini-cli-oauth` /
  `gemini-cli-api-key`, or Windows Credential Manager target
  `gemini-cli-api-key/default-api-key`), never `.gemini` directory existence or
  `settings.json` `selectedType` alone. The Windows target counts only when
  `selectedType` is `gemini-api-key`, because logout clears that selection and
  leaves the stored key in place. Config resolves in precedence `GEMINI_CLI_HOME`
  (`<dir>/.gemini`) → legacy `GEMINI_HOME` → `~/.gemini`. Conversation files
  live under `<configDir>/tmp/<projectDir>/chats/session-*-<shortId>.{json,jsonl}`
  (both `.json` and `v0.68.0` `.jsonl` incremental logs with `$set`/`$patch`/`$rewindTo`);
  `waitForGeminiResumeArtifact` checks both extensions across native and WSL
  hosts, and `createGeminiSessionImport` skips `kind === "subagent"` transcripts
  and falls back to `.project_root` for `cwd`.
- **Profiles, install/update, and provider usage (`profiles.ts`, `geminiUsageProfiles.ts`, `geminiCredentials.ts`):**
  Profiles (`gemini:<id>`) isolate `GEMINI_CLI_HOME` with
  `GEMINI_BLANKED_HOST_CREDENTIALS` blanking host API-key, ADC, and custom
  base-URL vars plus `GEMINI_FORCE_FILE_STORAGE=true` (so `KeychainService`
  uses per-home `gemini-credentials.json` instead of the shared OS Keychain)
  across detection, launch, resume, terminal login (`authMethods`), auth,
  one-shots (`--skip-trust`, `gemini-3.8-flash`), extraction, and usage
  (`skipWsl: true`, `skipKeychain: true`). Hook/MCP staging
  (`plugin/install.ts`) writes to Poracode-owned directories and injects per
  launch via `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, so plugins stay isolated across
  profiles too. Install prefers `npm install -g @google/gemini-cli` with
  `brew install gemini-cli` fallback on macOS and
  `npm install -g @google/gemini-cli` on POSIX/WSL/Windows; updates check both
  `npm` (`@google/gemini-cli`) and `brew` (`gemini-cli`). Usage tracking reads
  `oauth_creds.json`, AES-256-GCM + `scryptSync` `FileKeychain`
  (`gemini-credentials.json`), macOS Keychain, and WSL `$GEMINI_CLI_HOME/.gemini`,
  extracts the unbundled `v0.68.0` `oauth2.js` client credentials at runtime for
  401/403 token refresh+retry, and parses `paidTier` + `availableCredits`.

## Kimi Code

Kimi Code 2.5.3 is qualified on native Windows with an isolated
OpenAI-compatible provider and no managed Kimi login: ACP initialization,
external model discovery, a streaming prompt, close/resume, another prompt, and
explicit `session/cancel` all passed. The model catalog is dynamic (including
K2.8 and K3.1); do not pin its display names, context sizes, or default efforts.
External models with optional thinking keep the real `off` / `on` choice.
`kimi-code/kimi-for-coding` (K2.8 Preview on 2.5.3) keeps its `low` / `high` /
`max` ladder. Only the highspeed aliases still collapse to `on`.

The 2.5.3 ACP adapter is unchanged from 2.5.2 and advertises no native steering
capability. Its same-turn steering improvements are on the TUI/web/server path,
not ACP, so GUI follow-ups keep interrupt-and-drain rather than guessing an RPC.
The client-filesystem capability also stays disabled: the 2.5.3 client-read path
still forwards non-ENOENT errors to native plan-file handling. The stdio MCP
relay remains provider-declared and retries only the exact legacy rejection;
2.5.3's Windows stdio-script fix does not change that compatibility contract.

A detached `Agent` task ends without any ACP update. From its launch receipt,
`providers/kimi_background.rs` polls
`$KIMI_CODE_HOME/sessions/<key>/<sessionId>/agents/main/` for the task record
and output, then reads `wire.jsonl` for the model's follow-up reply, which
Kimi's ACP server does not forward (waiting at most 15 minutes for one). The
follower (`providers/session_follow.rs`) runs only while a task is open and
reads nothing outside the session's folder. In WSL it reads through the
`\\wsl.localhost` share: a `KIMI_CODE_HOME` set only in the distro's shell profile
is not seen.

## Factory Droid sub-agents

ACP reports only the launch and end of a `Task` call.
`providers/factory_transcripts.rs` finds the child session in
`~/.factory/state/task-invocations.json` (or the older file beside it) and
follows `~/.factory/sessions/<group>/<child>.jsonl` into the task's row,
including a child's own sub-agents. A background task also ends only in that
registry. A background task launched by a sub-agent ends with its parent's row.

## Qwen Code

Qwen reports the end of a background sub-agent or shell outside `session/update`.
`providers/qwen_acp_tasks.rs` asks for its `activeWorkHeartbeat`, reads
`_qwencode/end_turn` and `qwen/notify/channel/active-work`, and then asks
`qwen/status/session/tasks` which tasks ended; `providers/qwen_acp_shape.rs`
takes the report text from the reply. The task list also gives each agent's
progress, and ending the last background task shows the goal paused. Gap:
nesting the report under its row is not ported.

## DeepSeek Harness

The harness forwards each tool call as its bare name with `kind: "other"`, and
its goal only in the goal tools' results. `providers/deepseek_acp_shape.rs` adds
the kind, title and file location and drives the goal card.

## Shared ACP agent processes

Gap: the Rust host does not pool ACP processes. What follows records what the
deleted adapters did and what was qualified live.

GUI threads of these providers share one pooled ACP process per launch
identity (each adapter scopes the pool to its own kind and keeps WSL on
the dedicated per-thread path). Qualified live with two concurrent sessions
in different project directories — isolated cwd/config/MCP, per-session
cancel/close, `session/load` replay to the addressed id only:

- Factory Droid 1.30.0 (`droid exec --output-format acp`; 1.30.0 advertises
  `mcpCapabilities: { http: true, sse: true }`, native mid-turn steering via
  `agentCapabilities._meta.factory.promptWhileRunning` with steers marked
  `_meta.factory.delivery: "steer"`, and `AskUser` form elicitations whose
  `<key>`/`<key>_other` pairs are collapsed into a single `allowCustom` field)
- Kimi Code 2.5.2 (`kimi acp`; qualified with the fs capability off, matching
  Poracode's launch)
- GitHub Copilot 1.0.107 (`copilot --acp --stdio`)
- Grok 1.0.77 (`grok --no-auto-update agent stdio`)
- DeepSeek Harness 0.2.2-rc.1 (`dsh acp --patch …`; reopens with
  `session/resume`, which replays nothing)

DeepSeek's Poracode permission policy is per session: native threads share
one private policy directory, each thread writes `session-<id>.json` for its
own session before every turn, and the plugin fails a step closed when that
file is missing.

Cursor is deliberately not pooled: it loads project rules and skills from
the agent process's cwd and its model configuration is process-global, so
pooled threads would lose their project rules and skills, and one thread's
model change would switch every other thread on the process. Antigravity
1.4.1 is not pooled because it does not advertise `session/close` and an
unadvertised close leaves the session's helper process running. Command
Code 1.88.5 is not pooled because one `cmd acp` process serves a single
folder. Qoder and Qwen remain unqualified — the test account could not run
any model; Qwen additionally does not advertise
`sessionCapabilities.close`.

## OpenCode 2 (`opencode`)

The OpenCode provider runs the OpenCode 2 CLI, qualified against 2.4.1. It
installs `@opencode/cli` with npm `--prefix "$HOME/.opencode2"` (Windows:
`$env:USERPROFILE/.opencode2`) so a V1 executable stays in place; the legacy
1.x `opencode-ai` package is recognized only to be refused as unsupported. The
real binary is `bin/opencode.exe`. Upgrading an older install can leave
`opencode2.cjs` behind as a migration notice, which the resolver unwraps before
validating the version. The minimum CLI is
`OPENCODE_MIN_VERSION`
(`native/hostd/src/native_supervisor/detection/providers/opencode.rs`), kept in
step with the `@opencode/client` version in `package.json` and the install
commands in `src/renderer/components/providers/opencode/installCommands.ts`.

Detection, chat, terminal and utility runs start the same executable
(`launch_command` in `detection/providers/mod.rs`): the managed install, else
`opencode`, else `opencode2`. An older CLI is still reported, so it can be
updated, but is refused at launch. In WSL the managed path under the
distribution's home wins over `PATH`.

- **Native accounts and sessions:** uses the CLI's normal database selection,
  including a user-supplied `OPENCODE_DB`. OpenCode stores credentials in
  SQLite alongside sessions, so forcing a separate database hides native
  accounts and splits the login command and runtime across stores. Poracode
  never copies, renames, or migrates OpenCode databases; OpenCode owns its
  schema migrations. Threads of older Poracode releases saved in
  `opencode-v2.db` stay resumable: only a `SessionNotFoundError` for the saved
  id selects that database, in chat and in the terminal, and it is never
  written to by looking there (`detection/providers/opencode/legacy.rs`).
  API keys saved there are copied to the CLI's database through the credential
  API, tracked in the versioned journal. Sign-out records the revocation before
  removing that one credential from both databases; a removal that fails is
  reported, retried later and never undone, and a thread does not open on the
  earlier database while one is pending there. OAuth grants are not copied, so
  independently running servers cannot spend the same rotating refresh token.
  Settings lists them so they can be removed, says they need a new sign-in for
  new threads, and they do not count as signed in. None of this reaches a
  WSL distribution's files, and keys added now are not copied back into the
  earlier database.
- **Server:** each chat or terminal thread runs its own
  `serve --hostname=127.0.0.1 --port=0 --print-logs`, reads its URL and
  generated Basic-auth password, and redacts readiness credentials from
  diagnostics. Catalog reads wait for the first published plugin inventory:
  since 2.4.0 the server no longer holds model and provider reads for plugin
  activation, so that poll is what makes them complete. Dynamic MCP servers
  are registered through `/api/experimental/mcp`. The client is
  `native/crates/poracode-supervisor/src/opencode_client.rs`.
- **Events:** `/api/event` is live-tail only. A stream that ends or goes silent
  past its keepalives is opened again while the server runs, and message
  snapshots, outstanding forms and permissions, and active-session state are
  read back (`providers/opencode_stream.rs`). Text already delivered is not
  repeated. Child sessions attach through native subagent tool metadata and do
  not change the parent turn's lifecycle. The stream reports token counts but
  never the window they fill, so the session resolves `limit.context` from the
  V2 catalog (falling back to the thread's configured context size when the
  catalog is unavailable or omits the model) and stamps it on every
  `context.updated`; otherwise the dock inherits whatever window a previous
  provider reported on a handed-off thread. The read is display-only and never
  holds a prompt.
- **Background subagents:** the native `subagent` call returns as soon as the
  child session is started (`session.tool.success` carries `metadata: {
  sessionID, status: "running" }`); only the child's own
  `session.execution.succeeded|failed|interrupted` events say when its run
  ends (audited in the 2.4.1 CLI; its terminal UI derives status the same way).
  `OpenCodeSubagents` therefore holds the launch row open, publishing it as
  running with `subAgentBackground: true` and no result, until the child's run
  ends, and then completes it with the child's last step as the result. The
  marker tells clients the host settles the row itself, so a copy read back
  from storage is not treated as an orphan of a dead session
  (`staleSubAgents.ts`); for the same reason every teardown settles held rows
  before the session is fenced. A call that already waited for its child — a
  child whose run ended while it was linked to that call, or before any call
  was linked to it; `metadata.status: "completed"` is kept as a defensive
  guard the 2.4.1 tool never sends — completes at once with the report. A
  call that continues a child whose earlier run ended under another call is
  held for the new run. On reconnect the server's active-session list and
  recorded outcome settle a child whose terminal event was missed.
  Interrupting the parent also interrupts the held children (verified against
  2.4.1: the server interrupts only the session it is given, and its terminal
  client's Stop leaves background subagents running behind a separate
  per-subagent interrupt), while a failed parent leaves them running and
  tracked. Reverting turns closes the rows those turns still hold as
  cancelled and stops tracking their agents; it does not interrupt them.
- **Background tasks:** `providers/opencode_jobs.rs` maps OpenCode jobs
  (`experimental.job.updated` live, and `/api/experimental/job` for the
  session's running descendants on open and reconnect) onto Poracode's shared
  `background_tasks.changed` contract, keeping action tokens for jobs that are
  still live. `kind: "subagent"` jobs stay excluded (they have subagent rows);
  `shell` maps to `command`, and `codemode`, `image`, and `video` map to
  `tool`, with a Code Mode job titled from the `execute` call's `input.code`.
  Per-task Stop runs through `/api/experimental/job/{id}/cancel`
  (`background-task.stop.v1`), and `shell` jobs expose a bounded tail of their
  live output (`background-task.output.v1`). Interrupting a turn leaves
  background jobs running because each is stopped on its own.
- **Tool rows:** a wire name that is an identifier gets a readable title at
  the provider boundary. A Code Mode `execute` call is titled `Execute`, and
  once it finishes the title adds the tool paths its script invoked, read from
  the finished call's `metadata.toolCalls`; the title stays fixed while the row
  runs, because a shimmering row must not change its text. A model-invoked
  `skill` call becomes the canonical skill row (`name: "Skill"`, `args.skill`).
  The goal plugin's tools (`GOAL_TOOL_TITLES` in `goals.ts`, which also decides
  whose result may carry a goal), `todowrite`, `generate_image`, and
  `generate_video` get plain titles. `question` is titled `Question` and stays
  visible: this adapter emits no `question_answer` row, so the tool row's
  arguments and result are the only record of the exchange. Compaction emits the
  shared `ContextCompaction` row; one that does not finish stays a visible
  failed `Compaction failed` row. History is never rewritten: rows persisted by
  earlier releases keep the names they were stored with. Not titled: MCP tools
  called directly (`<server>_<tool>`, which happens when `execute` is denied)
  and dotted Code Mode paths a model calls at the top level.
- **GUI controls:** model and variant selection, built-in Plan mode, primary
  agent commands, native commands and skills, attachment URI references,
  structured forms and permissions, Stop and native steering, compaction,
  rollback, and resume all use the V2 API. Permission policy is applied per
  session before a turn, without separate server processes per policy.
- **Terminal:** model, variant, agent, permissions and MCP servers are set
  through the API before attaching the real PTY with `--session` and
  `--server`. The thread's server lives as long as its terminal and the TUI
  receives its password through `OPENCODE_PASSWORD`, so the native background
  service cannot replace its MCP set. The default TUI command has no
  model/agent flags. Status follows the server's events for the session
  (execution, permission and form events), which are believed over the screen
  once the first arrives; screen heuristics cover the rest, and alone when the
  developer switch `disableCliHookPlugin` is on (no V2 hook plugin).
  GUI cross-agent MCP calls use trusted provider-session routing.
- **MCP and generation:** provider settings manage the directory-scoped MCP set.
  Utility generation uses `session.generate` without a tool loop, then removes
  its temporary session. Both one-shot capability flags are supported.
- **Compatibility:** provider discovery changes invalidate both the supervisor
  status cache and the renderer's persisted capability cache. Runtime
  `content.delta.replace` carries authoritative stream snapshots, and the remote
  protocol version gate stops older peers from appending them as deltas. Wire
  compatibility is enforced at detection and server acquisition: an
  installation older than the pinned client is refused with the
  unsupported-version message, which points to provider settings.

## Muse

Chat runs `muse serve` (Muse Session Protocol); terminal runs the `muse` TUI.

A `subagent_spawn` or `subagent_send_message` row stays open while its child
runs, and workflow agents get rows of their own. The child reports into its own
session, not the parent's turn, so a monitor thread per chat
(`providers/muse_subagent_monitor.rs`) reads each running child with
`session/read` and writes its items under the parent row
(`{parentRow}/{childSession}/{itemId}`). Child ids come from the parent's
items and, when Muse reports `session.path`, from the `subagent.control.*`
records in that log. When the session host answers `sessionNotFound`, a second
read-only `muse serve` does the reading.

Polling is bounded: 1 s backing off to 8 s, at most 64 children, 16 launches
per child and 512 items per child. A silent child is given up after 30 minutes
(30 seconds after Stop), and closing the session stops the reads and fails the
rows still open. The host polls snapshots; it does not subscribe to live child
deltas (`view/subscribe`), so child text arrives in steps.

## Command Code

Command Code loads Poracode's MCP tools through a session-local `--mod` using
its v1 ModApi. The adapter passes a versioned environment envelope; the bundled
`commandcode-mcp-mod.mjs` (source: `src/supervisor/agents/commandcode/mcpMod.ts`)
connects the enabled stdio, HTTP, or SSE servers and registers their tools.
Native MCP settings remain owned by Command Code. The mod stays alive across
native session switches. Tool names and JSON schemas are normalized at this
provider boundary for the CLI's model/input validation. The helper is bundled
with its MCP SDK dependencies and ships through the shared helpers resource
pipeline, including WSL and SSH deployments. It shares the SDK connection
implementation with Pi extensions (see
[Provider Runtime](provider-runtime.md#terminal-mcp-launch-integration)).

Qualified newer Command Code versions also support structured Chat through `command-code acp`; older installations remain terminal-only. Detection qualifies these presentation capabilities separately. The ACP harness retains its own filesystem/terminal ownership, and native usage updates, not prompt consumption, report context occupancy. See `detection.acp.test.ts` and `acp.test.ts` in the provider folder for the compatibility contracts. Native `subagent_progress` carries only `toolName(displayInput)` lines on the parent `agent` call, with no child tool calls or child session; `SubAgentSteps` in `providers/commandcode_acp.rs` turns each line into a completed child tool row under the subagent and keeps it as progress metadata, so the subagent transcript and step count fill in.

## fx

Vercel's native coding agent (macOS and Linux; Windows through WSL). Terminal
runs the `fx` TUI and Chat runs `fx acp`. Detection reads `fx status --json`
(default model, signed-in state) and `fx models --json`, which lists the
catalog of the active fx provider (Vercel AI Gateway, Codex, or Grok). Users
switch that provider with `fx provider`; Poracode never does.

fx has no permission flag, so every lane sets `FX_PERMISSION_MODE`
(`auto`/`ask`/`full-access`). Chat sets it at spawn too: the agent's
`currentModeId` then already matches and Poracode skips `set_mode` at open,
because fx persists `set_mode` into `~/.fx/settings.json`. A mode change in a
running Chat session still updates that saved default, as it does in fx's own
TUI. One-shots always run with `ask`. Every spawn carries `FX_AUTO_UPGRADE=0`;
updates go through `fx upgrade`. fx 0.0.15 does not forward a sub-agent's
approval requests over ACP, so in `ask` a sub-agent that needs one (a shell
command, for example) waits until the user presses Stop, which settles the turn.

Terminal status comes from OSC 7501 Program Status reports, not screen text;
`error` maps to idle because the TUI waits for the next prompt. There is no
prompt positional, so the first prompt is typed once the TUI is ready
(bracketed paste for multi-line text). fx writes a session only when its first
prompt starts: fresh launches snapshot `fx sessions --json` for the workspace,
and a watcher on `~/.fx/sessions/v2` re-runs discovery when the first prompt is
sent later. Terminal and Chat share sessions (`fx --resume <id>` and ACP
`session/load`); `fx: saved session not found.` marks a stale ref. fx accepts
`--resume <id>` only as the last arguments, so launch flags go before it.
Inside WSL the listing runs in the distribution, in the project directory, and
terminal launches carry `FX_NO_OPEN_BROWSER=1`. Other agents' WSL terminals get
`BROWSER=/bin/true` for the same reason: a sign-in prints its address instead
of opening a browser there (`TerminalProvider::wsl_defaults`).

fx's ACP inventory puts a `provider` select ahead of `model`, both in the
`model` category. fx's `config_options` hook (`providers/fx_acp.rs`) drops
`provider`, on session open and on every later report, so the shared reduction
binds the model control to `model`. It also removes model names that only
repeat the id and groups `vendor/model` values by vendor to match the detected
`subProviders`. The composer's Fast toggle is
bound to the exact `fast` select (`acp_profiles::fast_binding`), so it can
never claim the higher-priced `ultrafast` select, which fx lists only for AI
Gateway models that support it. fx's default effort `auto` is offered as the
last level. Known gap: after a mid-thread model switch, and before a thread's
first turn, the effort and Fast controls are not shown until the next turn.

`subagent` tool calls with `action: "run"` map to `_toolName: "task"`, and both
the title and the description drop fx's `Subagent · ` prefix (the agent row
labels with the title); `action: "message"` stays a plain tool call. fx returns tool output as JSON envelopes (sub-agent
`{ok, result, error_code}`, fx's own tool errors
`{error: {type, tool_name, message}}`, MCP `{server, tool, result}`), which the
fx update shape (`providers/fx_acp_shape.rs`) unwraps to the text the tool
produced. Its update reader starts a new
assistant item whenever an `agent_message_chunk` carries a new `messageId`, so
separate fx messages in one turn do not merge. "[context]" diagnostics arrive
as agent_message_chunks under their own messageId (at every session start or
resume when Poracode's injected MCP tools exceed fx's
`mcp_selected_schema_bytes` budget, and after capability_search truncates a
schema); the reader emits each as
a hidden `warning` event instead of transcript text. fx caps tool output text
in ACP updates at about 200 characters with no rawOutput; a cut MCP wrapper is
decoded to its first text item's visible prefix plus "…", other tools show the
cut text.
fx titles every file approval `file_mutation`; its permission hook
retitles it with fx's tool and the path (`edit_file src/app.ts`), the way fx
titles shell approvals (`shell.run <command>`).

Chat steering is native and does not interrupt. fx advertises
`agentCapabilities._meta.fx.steering`, and `providers/fx_acp.rs` declares
`STEERING`: a mid-turn message is sent as a `session/prompt`
marked `_meta.fx.steer`, fx folds it into the running turn at its next safe
boundary, and answers it when that turn ends. Attachments, or a steer fx
rejects because the turn closed first, go out as the next prompt of the same
turn. fx's reply to a steer has a message id of its own, so
`replies_in_new_message` keeps the in-flight message whole above the steer row.

Ultrafast is fx's own saved setting (`ultrafast_mode`), toggled with
`/ultrafast` in a Terminal thread and applied by fx in both lanes on supported
Gateway models. Poracode passes no Ultrafast flag or environment variable, and
its composer has no Ultrafast switch: a per-thread speed tier beyond Fast would
be a new shared thread-config field across every client.

MCP: Chat threads get Poracode's servers through `session/new`. fx has no
per-launch MCP option for Terminal, so Provider Settings offers the shared
native setup instead (`fx/nativeMcp.ts`): the user picks saved servers and
installs them into `~/.fx/mcp.json`, in whichever table the file already uses
(`mcpServers` or `mcp`). Entries fx would refuse (SSE, `cwd`, tool
restrictions, literal `Authorization` or reserved headers, plain-HTTP
non-loopback URLs) are shown as ineligible rather than written. WSL has no
native setup.

Provider Settings lists the fx backends signed in on this machine — AI Gateway,
Codex, and Grok — from `fx status --json`. Add provider runs
`fx login <backend>` in the terminal overlay and Logout runs
`fx logout <backend>` (`fx/credentials.ts`). fx reports `connected_providers`
only while a non-Gateway backend is selected, so that read-only status call
pins `FX_PROVIDER=codex` with a placeholder `FX_MODEL`.

Provider Usage runs `fx usage --json` (schema 2) supervisor-side
(`fx/usage.ts`). The report follows the backend fx is signed in to: an AI
Gateway budget and spend, ChatGPT plan limits and credits, or a Grok allowance.
