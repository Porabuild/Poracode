# Provider Integration Lessons

Evidence-backed checks distilled from the existing provider implementations. Use this with the [adapter checklist](agent-adapters.md), [provider runtime](provider-runtime.md), [provider notes](provider-notes.md), and [versioning rules](versioning.md), not as a replacement for the target provider's current protocol.

## Scope and Evidence

This static audit covers the 18 built-in agent families of the former TypeScript supervisor (providers now run in the Rust host), generic ACP instances, the five profile kinds, and their renderer registrations. The index below records representative implementation and regression contracts reviewed; it is not a claim that every test, historical release, or live provider version was revalidated. Usage-only integrations are not automatically chat providers.

A linked test documents an intended regression contract, not a new passing test run. Before shipping a new integration or upgrade, verify the actual target version and execute the applicable gates. Record unsupported and blocked/unverified outcomes separately. When a provider or contract changes, refresh the relevant evidence rather than treating this inventory as permanent upstream truth.

## Reusable Checks

### L1 Capability Evidence

- Distinguish advertised, implemented, qualified, unsupported, and unverified features per version, account, execution environment, and presentation. Static defaults, a method's presence, successful initialization, or a settings control do not alone establish end-to-end support.
- Normalize vendor metadata behind provider-owned hooks. A qualified override may correct an under-advertised capability, but needs native evidence and compatibility tests; do not invent a global protocol rule from one provider. Exercise missing/malformed/older metadata and invalidate affected capability caches when the contract changes.

### L2 Launch and Environment

- Validate the real executable, distribution, runtime prerequisites, version/channel, cwd, argv ordering/quoting, and environment in each supported location. Version/help/initialize probes, login, PTY, GUI, one-shots, and child/helper launches are distinct lanes. Prepare cold WSL environments before building commands; do not depend on a warm detection cache or interactive PATH.
- Keep protocol stdout free of trust prompts, update notices, and wrapper noise. Qualify trust/permission setup and updater suppression without silently altering real user state. Preserve explicit artifact-removal opt-outs; a prerequisite or update source is not necessarily the same as the visible provider card.

### L3 Account and Store Custody

- Follow the selected account/profile through auth, catalogs, usage, launch, resume, native stores, and caches. Do not treat config-directory presence as authentication, borrow the host's login for a failing WSL/profile read, resurrect signed-out credentials, or provision account roots during a read-only probe.
- Use only the credential lane the runtime actually supports: an SDK API key is not permission to inject it into CLI/ACP processes. Preserve authoritative homes/config overrides. Do not clone rotating OAuth grants or migrate native databases by copying files. Journal compatibility/revocation when required, fence future formats before writes, and separate volatile catalog/auth invalidation from durable resume identity.

### L4 Model and Control Fidelity

- Preserve native model/route IDs as opaque values in shared code. Parse or translate them only at a provider-owned boundary when its native contract requires it, preserving the complete route and native values. Carry catalog routing metadata when the selected model's route differs from the server default. Bind effort, Fast, context, modes, permissions, and sandbox controls to exact qualified fields/values, not similar names or substrings.
- Confirm configuration before admitting work and preserve explicit intent on failure. A default setter may persist a global native setting; avoid unnecessary writes. Qualify one-shot, extraction, and resume controls separately: map or explicitly refuse each present carrier instead of silently dropping it. Utility generation must not accidentally acquire a general tool loop or escape an authorized read-only workspace through traversal/symlinks.

### L5 Resume and Readiness

- Persist the real session identity and runtime/store discriminator; a changed default must not reinterpret an old reference. Distinguish reserved IDs from materialized sessions and discover late-created IDs using launch-scoped evidence. Do not guess between overlapping candidates, silently replace a missing conversation, or retry an unrelated failure as a fresh session.
- Resume only the Poracode-associated session. Never expose ACP `session/list` as a second thread index; native-history import stays explicitly user-initiated through the existing import service. Gate new prompts on required live status/subscription/recovery, not optional full-history or metadata hydration. Preserve pending approvals and child ownership, reject late results from retired owners, and scope legacy retries to the exact unsupported optional field/error.

### L6 Turns, Steering, and Shutdown

- A prompt queue or hidden context hook is not proof of native user steering. Complete [native steering qualification](../skills/provider-chat-smoke/SKILL.md#native-steering-qualification), including whether a newer release removes a fallback. Keep accepted steer responses attached to the original work and preserve active tools/subagents; independently verify explicit Stop and no late replay.
- Separate foreground completion, detached child completion, autonomous background continuations, and process exit. Use actual protocol boundaries, not prose or silence alone. Reject stale interrupts/queued input after cancellation, settle pending requests once, share concurrent disposal, and do not announce process/session exit before confirmed teardown. Leased/shared hosts must not kill sibling sessions or an attached successor.

### L7 Canonical Stream Identity

- Normalize vendor stream/tool/resource/error envelopes before shared mapping. Correlate by session, owner, native item, and stream; preserve parented content and meaningful command exit status. Derive working/attention from authoritative events/hooks/OSC, with narrowly qualified terminal fallbacks, not arbitrary output words.
- Where the native contract provides authoritative snapshots, replace the same item rather than appending a duplicate. Never deduplicate equal prose heuristically or let a child/sibling replace another owner's stream. Reconnect must reconcile missed final text and requests without replaying completed history, usage, or creating a new turn for a history-only correction.

### L8 Subagent Correlation

- A launch receipt is not child completion. Preserve original native/canonical identities across streamed arguments, foreground/background transitions, sibling work, parent turns, and late reports. Do not use the current foreground tool as a catch-all parent or close detached children when the foreground turn ends.
- If the protocol omits child events, observe only the current owned session's bounded native source through an existing extension/coordinator. Require fresh native session/tool anchors; never attach by position, the newest unrelated file, or stale replayed history. Bound post-turn settling and dispose observers; test cancel, malformed records, late input/reports, concurrent children, and replay.

### L9 Client Services and Requests

- Qualify filesystem, terminals, media, and resources against the actual execution host and selected route, not just a handshake flag. Proxying provider-owned state through client filesystem services can change missing-file/error semantics and break native planning. Do not widen host access to hide that incompatibility; retain native ownership or declare the service unavailable.
- Preserve request/option identity, schema, validation, and exactly-once answer/decline/cancel outcomes through resume, Stop, and disposal. Never send an empty structured answer or silently approve. Test real denied/missing resources, attachment delivery and retained-history route limits; another route advertising images does not prove the selected one accepts them.

### L10 MCP, Skills, and Deployed Helpers

- Prefer session-local launch configuration/overlays/mods; preserve native settings and unrelated servers. Keep secrets out of argv/logs, protect and clean up staged files, preserve tool filtering and provider-owned schema/name normalization, and defer interactive authorization until the authorized connection. Negotiate/qualify each transport; any compatibility retry must be narrow and removable when native support arrives.
- Respect native skill roots, precedence, frontmatter, and invocation forms; a model-only skill must not be forced into a user slash command. Stage hook/mod/helper dependencies and wrappers through the shared resource pipeline for native, WSL, and remote hosts. Verify packaged assets and absolute runtime resolution, not merely source-tree imports or a developer shell's Node. See [hook runtime resolution](provider-runtime.md#hook-runtime-resolution).

### L11 Usage and Context

- Separate cumulative/per-call consumption, context occupancy, quota windows, and credits. Carry native sample identity, scope/epoch, and freshness where needed so repeated steer/reconnect replies do not double-count; genuinely separate samples must remain separate. Never infer context occupancy from consumption when the provider has an authoritative context signal.
- Scope usage credentials/caches to their actual login source and invalidate on logout/replacement without leaking secrets. Read-only usage discovery must not trigger hidden sign-in/refresh dialogs or switch accounts. Missing/unsupported/failed usage is not a measured zero; preserve the native unit and uncertainty.

### L12 Registration and Distribution

- Follow the full supervisor/renderer/install/profile checklist and parity tests. Register only supported controls and actual chat providers, preserve profile base identity/ranks, and honor explicit first-class registry adoption without discarding unrelated generic instances. One integration can have multiple runtime/install prerequisites and update sources.
- Carry changes through status/capability caches, manifests, generated/native protocol copies, helpers, localization, and affected client/desktop/standalone composition. Use existing extension points and components. Audit version/migration/invalidation decisions and no-client/multi-client/reconnect behavior rather than claiming a renderer test or local build proves distributed support.

## Provider Evidence Index

Each entry identifies concrete lessons and a representative code/test pair. Follow the linked files for vendor details instead of copying their flags or wire shapes into shared code.

"Deleted TypeScript adapter" means the lesson was proven there and is history. Confirm it in the Rust code before relying on it: Gemini `[MODE_UPDATE]` normalization, fx Fast binding, Muse child-view polling and Antigravity background-report recovery are not in the Rust host, and Factory and fx mid-turn steers are sent as a second `session/prompt` without the vendor's `_meta` mark.

- **Claude (`claude`, L6/L10):** immediate SDK steering preserves live tool output; user-only and model-only skills have different invocation forms. [Runtime](../../src/supervisor/agents/claude/sdkSession.ts), [Claude integration regressions](../../tests/integration/claude-steer.integration.test.ts), [skill prompt regressions](../../src/supervisor/agents/claude/skillPrompt.test.ts).
- **Copilot (`copilot`, L9/L10):** MCP launch/resume uses a protected `@file` and environment substitutions instead of secret-bearing argv, with staged-file cleanup (deleted TypeScript adapter).
- **Codex (`codex`, L5):** metadata-only resume preserves the same thread; only an explicit rejection of the optional `excludeTurns` field retries without it. Unrelated errors must not start a replacement conversation (`native/crates/poracode-supervisor/src/codex_client.rs`).
- **Gemini (`gemini`, L2/L3/L5/L7/L11):** trust notices must not contaminate ACP stdout; `[MODE_UPDATE]` message chunks normalize out of assistant prose and empty `end_turn` failures classify loudly rather than completing with `""`; `L3` probes real credentials (`FileKeychain`, OAuth, ADC, API keys) instead of directory existence; resume and import cover both `.json` and `v0.68.0` `.jsonl` (`$set`/`$patch`/`$rewindTo`); ACP reports per-call usage rather than context occupancy (deleted TypeScript adapter).
- **Qwen (`qwen`, L6/L8):** background reports and autonomous continuations have native turn boundaries; detached tasks must not collapse into foreground completion (deleted TypeScript adapter).
- **Qoder (`qoder`, L2):** cold WSL preparation is awaited by both ACP auth and session creation; warmed caches must not hide a launch dependency (deleted TypeScript adapter).
- **Grok (`grok`, L2/L5):** a preassigned but unmaterialized session is not a valid resume target; real session identity survives a project move, and WSL/native login paths differ (deleted TypeScript adapter).
- **Kimi (`kimi`, L4/L8/L9/L10):** managed always-thinking and external optional-thinking models need different `off` handling; client-fs errno translation can break native plan files; optional MCP stdio compatibility and streamed/background child ownership need separate qualification (deleted TypeScript adapter).
- **Muse (`muse`, L4/L5/L6/L7/L8/L9/L10):** model catalog routing must reach `session/start`; resume restores requests/config without replay, and disposal must confirm owned-host shutdown. Native child views use the writer, with a typed fallback for older hosts; early native rows still discover a missing child binding from the owned parent log without replacing native status. If that readable child is refused only by `view/subscribe`, poll its anchored snapshots until completion instead of exhausting discovery retries. In 1.4.23, tool images reach the model and durable log but not the MSP tool item; recover only the matching session/turn/call's retained bytes into the existing canonical image channel, including child tools and resumed rows. Never read an image's advertised path to recover its bytes. Monitor output refs can report zero bytes; recover bounded terminal output only within the owning session's real output bucket. Workflow children must not overwrite aggregate status, and subagent queries/control must retain their own results, including native cancellation rejections. Malformed MCP regex constraints must not poison child model requests; normalization is provider-declared and leaves upstream validation intact (deleted TypeScript adapter).
- **Antigravity (`antigravity`, L8/L12):** missing child wire data is reconstructed only from fresh matching native anchors, never replay; late reports require bounded settling. Its terminal and ACP prerequisites remain one adopted provider (built-in `agy acp` >= 1.5.4; retired `antigravity-acp` registry artifact). Requalified on `agy_acp_server` 1.5.2 (wire/transcripts), live-verified on built-in 1.5.18 (turns/steering/MCP), and audited through 1.5.21 (read-only CLI/ACP/usage probes: `--mode auto`, `XHigh`/`Max` efforts, display labels, global `~/.agents/skills`, WSL `.db` discovery) (deleted TypeScript adapter).
- **Command Code (`commandcode`, L1/L2/L9/L10):** qualified newer versions support ACP while older ones stay terminal-only; the harness retains filesystem/terminal ownership, and MCP mods/hooks require staged runtime assets (`src/supervisor/agents/commandcode/mcpMod.ts`; sessions run in the Rust host). See [MCP mod](../../src/supervisor/agents/commandcode/mcpMod.ts).
- **Grok Build SDK (`cursor`, L1–L12):** 1.4.0–1.5.3 source audit. The installed 1.5.3 macOS arm64 worker matched the public SDK account identity and streamed three SDK turns from one goal send. L1/L2/L3/L12 cover the SDK-only status, package/helper discovery, alias precedence and credential isolation. L4/L5 retain model selection and the `sdk:` resume identity; unprefixed Cursor CLI/ACP references cannot resume. L6/L8 retain the local steer acknowledgement guard. Live Stop cancelled a running shell. Live steering retained the same child but timed out before delivery was confirmed. L7/L11 cover call-correlated shell deltas, per-stream snapshot reconciliation, and per-turn usage deduplication. The SDK's 1.5.x gated goal loop has no public goal-state events, so the shared goal item has no SDK projection. L9/L10 client services, requests, MCP and skills lacked live qualification. [Live and source evidence](provider-notes.md#grok-build-sdk), [mapping regressions](../../src/supervisor/agents/cursor/sdkCanonicalMapping.test.ts), [steering unit tests](../../src/supervisor/agents/cursor/sdkSteering.test.ts).
- **OpenCode 2 (`opencode`, L3/L5/L6/L7/L9/L10):** live-tail subscription admission and snapshot recovery restore missed text/requests without replay; native/legacy credential stores must not share rotating OAuth grants; native steering is a prompt the server merges into the open turn, while explicit Stop must settle that turn and its pending requests itself. Requalified on 2.4.1: catalog endpoints stopped waiting for background plugin activation, so the readiness poll stays, and MCP registration moved to the non-deprecated client methods (deleted TypeScript adapter).
- **Pi (`pi`, L6/L11):** rejected native corrections remain errors; cumulative session consumption is distinct from context, and disposal cannot report exit before the RPC process closes (`native/crates/poracode-supervisor/src/pi_client.rs`; MCP extension in `src/supervisor/agents/pi/mcpExtension.ts`).
- **Factory (`factory`, L1/L6/L8/L9):** qualified on Droid 1.30.0. The HTTP MCP override is kept for pre-1.30 builds that under-advertise initialization (1.30.0 advertises `mcpCapabilities: { http: true, sse: true }`); native mid-turn steering is negotiated via `agentCapabilities._meta.factory.promptWhileRunning` and steers marked `_meta.factory.delivery: "steer"` fold into the running turn without cancelling in-flight tools/subagents; `AskUser` form elicitations collapse each `<key>`/`<key>_other` pair into one `allowCustom` field and remap custom answers back to `other` + companion on response; detached siblings remain alive until their native invocation records become terminal (deleted TypeScript adapter).
- **Devin (`devin`, L3/L6/L8/L11):** negotiated mid-turn prompts preserve children; repeated native usage samples deduplicate, while volatile catalog/auth changes must not arbitrarily move resume identity. A parallel background launch can be acknowledged before its native start, so the acknowledgement waits for that start, bounded by the next lead output (deleted TypeScript adapter).
- **DeepSeek Harness (`deepseek`, L2/L4/L9):** launches retain a still-executable detected CLI after the discovery TTL, even when the project's Node version has no installation. ACP tuple model routes remain opaque to shared code; provider-owned headless generation decodes the native route without losing its values, restricts callable tools, and confines workspace reads including symlink/traversal cases ([renderer tests](../../src/renderer/components/providers/deepseek/deepseek.test.ts)).
- **fx (`fx`, L2/L4/L7):** permission/updater behavior belongs in qualified spawn settings, status uses OSC, and Fast binds the exact `fast` select rather than higher-priced `ultrafast` (deleted TypeScript adapter).
- **Generic ACP (`acp-generic`, L1/L3/L12):** native/WSL/distro auth acknowledgments do not cross environments, and provider-owned normalization/behavior extensions stay outside generic protocol rules (deleted TypeScript adapter).

## Profiles and Cross-Provider Proof

- **Claude profiles:** selected config-directory precedence and custom environment/model restrictions are part of the adapter contract, not generic UI branches (deleted TypeScript adapter).
- **Codex profiles:** read/watch only the selected account home and do not restore logged-out credentials from an overlay copy (deleted TypeScript adapter).
- **Grok Build SDK profiles:** use their own key and retain their existing profile kind. [Factory/regressions](../../src/supervisor/agents/cursor/cursor.test.ts).
- **Devin profiles:** account-root ownership/version fences, references, org/config selection, and WSL roots must be checked before provisioning or use (deleted TypeScript adapter).
- **Gemini profiles:** isolate `GEMINI_CLI_HOME`, blank host credential/ADC/base-URL env vars, and scope usage reads strictly to `<homeDir>/.gemini/` without host, Keychain, or WSL fallback (deleted TypeScript adapter).
- **Registration and clients:** the [renderer manifest tests](../../src/renderer/components/providers/providerManifest.test.ts) cover discovery, provider-owned registrations, profile ranks, and exclusion of usage-only services.
- **Deployment and cache compatibility:** [shared status cache registry tests](../../src/shared/agentStatusCacheRegistry.test.ts) cover provider capability caching, while [Claude cache regressions](../../src/shared/agents/claude/statusCache.test.ts) demonstrate provider/profile capability invalidation without dropping unrelated providers. Follow the full versioning and client checks for the boundary actually changed.

## Applying and Maintaining the Audit

For a new provider or upgrade, add a decision for each L1-L12 group to the capability/evidence matrix: the applicable native contract, existing extension point, and planned regression/live proof, or an evidenced unsupported/not-applicable outcome. Unverified remains unverified. Reuse existing tests/helpers; do not copy every vendor workaround or make unrelated changes to satisfy an inventory.

Update the affected evidence entry when adding/removing providers or changing a contract. Put vendor wire details in the provider folder/notes, shared rules here, and procedures in the project skills. Report reviewed-source, executed-test, and live-version evidence separately; this guide is not a substitute for any of them.
