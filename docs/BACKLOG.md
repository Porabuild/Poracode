# Backlog

Open follow-ups carried over from completed V2–V6 plans (archived in git history, removed 2026-10-13). Move items to GitHub issues as they're picked up.

## Release qualification (needs hardware or self-hosted runners)

- **Full reference capacity matrix** — one clean 30-minute mixed-load cell passed on a local M5 Pro; the remaining client, host-mode and reference-device cells need dedicated reference hardware (local harness: `bun run v2perf:qualify`).
- **Overnight (≥24 h) soak** — exceeds hosted job limits; requires dedicated hardware (`bun run v2perf:qualify soak`).
- **Mirrored-networking Windows 11 + WSL2** — hosted Windows Server cannot run mirrored mode (the hosted NAT + real sshd leg runs weekly in `windows-wsl-qualification.yml`); mirrored mode must be qualified on a Windows 11 client host.
- **Physical iPhone and lower-tier Android journeys** — needs attached physical devices (local harness: `scripts/native-e2e.mjs` and `scripts/ci-android-device.sh`).
- **Physical-device push / background delivery** — not covered by any workflow.
- **Strict real-provider lifecycle on a dedicated runner** — strict Claude and Codex rows pass locally (`bun run test:integration:providers`); requires a dedicated host with authenticated provider CLIs.
- **Published N−1 server upgrade** — runs automatically during stable releases in `release.yml` (local harness: `bun run n1qual:run`).
- **Hardware GPU/VRAM and private/native-memory profiling** — not measurable on current hosts; no workflow.

## Performance and stability

- **Sustained-run renderer crash** — the 30-minute development/instrumented mixed workload (two chat panes, eight PTY producers, four instrumented clients) lost its renderer after ~8.6 minutes (exit code 5, ~4.7 GiB peak working set); the allocation owner is unattributed. Reproduce on a production build and attribute (`bun run v2perf:qualify sustained`).
- **Portrait iOS Safari coverage** — the lifecycle subset passes (pair, history scroll, online/offline reload, background/foreground, host restart). Still unmeasured: rich message rendering in Safari, live composer/keyboard/stream with a resumable provider, navigation timing, an offline JavaScript error check, and long-session retention. No workflow.
- **Startup and hydration metrics** — define privacy-safe measurements and budgets, then add regressions and reporting. Do not add telemetry just because a counter is available.

## Server and transport hardening

- **SQLite integrity at startup** — run `quick_check`/`integrity_check` on open with quarantine and restore-from-backup; today it runs only on import and upgrade backup (`native/hostd/src/import_database.rs`, `upgrade_backup.rs`). Document the accepted unflushed-write loss window of the host's runtime write queue (`native/hostd/src/db.rs`) alongside it.
- **Relay secret at rest** — document the storage and key-rotation posture for the `relay-secret` file (`native/hostd/src/managed_secret.rs`).
- **Port-forward child origins sign-off** — validate wildcard DNS/TLS and proxy behavior for `PORACODE_REMOTE_FORWARD_BASE_URL` / `PORACODE_RELAY_FORWARD_BASE_URL`, add synthetic browser-storage and service-worker isolation probes, and check web/iOS/Android open/copy/reopen against older hosts; the Node two-host probe is gone, so current proof is `native/hostd/tests/integration/forward_browser.rs` and `native/relay-server/tests/relay_loopback.rs`. See `docs/PORT_FORWARD_ORIGIN_ISOLATION.md`.
- **Desktop-owner attach** — `DESKTOP_OWNER_ATTACH_ADMISSION` in `src/main/backend/standaloneAttach.ts` is `"refuse"`; desktop owners must expose the backend-owned client endpoint before it can flip to `"admit"`.
- **Live SSH end-to-end** — the TypeScript integration tests were deleted with the Node host; no test or CI job exercises a real SSH target.

## Native clients

- All previously tracked native-client backlog items (Android orphan TLS pin cleanup, Android LRU pinned-client cache eviction, and local-only MetricKit / ApplicationExitInfo crash diagnostics with Settings › Diagnostics and R8 `mapping.txt` archiving) are implemented.

## Product

- **Durable offline-send outbox** — the follow-up queue is in-memory host scheduling and clears on supervisor restart; it is not offline delivery. Requires durable idempotency, ambiguous-timeout reconciliation, cancellation, ordering, attachment lifetime, auth revocation and stale-thread handling. Reconnect must never duplicate an agent action; no naive retry queue.
- **Draft resilience** — exercise the versioned draft store under reload, offline/online transitions, quota/write failure, host removal and expired attachments. Change storage only for a demonstrated durability or capacity gap, with migration and platform parity.
- **Onboarding** — confirm first-agent friction in the existing flow; use provider-declared install/auth capabilities and measure successful first turns.
- **Accessibility** — extend automated critical-journey checks with tools that fit the current test stacks, and qualify full keyboard, touch-drag and screen-reader behavior; automation supplements device/manual evidence.

## Code health

- **Swallowed errors** — classify bare `catch` blocks by effect and fix ones that swallow actionable failures; avoid blanket logging that could expose secrets or add noise.
