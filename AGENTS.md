# Poracode

Universal AI agent orchestrator with Electron, web/PWA, and independent native iOS and Android clients. A Rust host (`poracode-hostd`) runs under the desktop app or via the standalone `poracode` CLI (`poracode-cli`); its embedded Rust supervisor (`poracode-supervisor`) runs providers through `poracode-execd` for real PTYs (terminal presentation) and open-protocol structured runtimes (native chat presentation), with an on-demand Node sidecar (`sidecarEntry.cjs`) for Class 3 JS SDK providers.

`CLAUDE.md` is a symlink to this file. Keep one copy of each rule; put procedures in skills (`.agents/skills/`) and subsystem detail in `.agents/docs/`.

## Commands

- Package manager: `Bun` (version pinned in `package.json#packageManager`); Node >= 26.13.0. On Windows, use `node scripts/setup-bun.mjs --run run <script>` for the `bun run <script>` commands below.
- Installed CLI: bare interactive `poracode` opens the TUI; use `poracode -p "PROMPT" --directory PATH` for one-shot runs and `poracode serve --open` for the web app.

- Develop the full Electron app: `bun run dev`. Launch Electron against an existing renderer server: `bun run dev:electron`. Watch and rebuild host bundles without launching Electron: `bun run dev:runtime`.
- Get quick feedback while editing or before pushing: **`bun run check:changed`** (the [verify skill's focused gate](.agents/skills/verify/SKILL.md#focused-gate-default)). It runs changed-file format + lint on the fast lane, cached `bun run typecheck` only when TS/JS/config changed, direct + sibling Vitest and Node tests, conditional fast structural checks, and host-OS-only Cargo checks for touched `native/` crates — finishing in seconds without blocking parallel worktrees. Carry its results through Finalize, commit, and PR creation; use `bun run check:changed --reuse-passed` to validate a prior pass on unchanged inputs. Fix lint or formatting with `bun run lint --fix`, `bun run fmt`, or `bun run check:changed --format`.
- **Local vs. CI boundary (parallel worktree rule):** Do NOT run `bun run verify`, `bun run test:all`, `bun run test:browser`, `bun run verify:foundation`, `cargo test --workspace`, or any local WSL2 / Linux VM / cross-platform CI (`bun run ci:local`, `wsl.exe` test or build loops) unless the user explicitly asks for it — even when editing `native/`, shared contracts, or WSL code. GitHub CI and the All-Green Merge Queue on `master` own the 6-shard Vitest suite, cross-OS Rust matrices, Chromium browser layout, native foundation, and real WSL2 qualification.
- **One check command at a time per worktree:** Run checks sequentially inside a worktree (never launch `cargo clippy`, `cargo test`, and `vitest` in parallel within the same checkout).
- Build and package the desktop app: `bun run build`, then `bun run dist`. Local `--host-only` native helper builds default to `ci-release` (`lto = false`) for speed; CI, `dist*` packaging, and explicit `PORACODE_NATIVE_CARGO_PROFILE=release` retain ThinLTO `release`.

- Local renderer builds skip hidden source maps; set `PORACODE_SOURCEMAPS=1` to generate them. Release CI generates them on the Sentry upload job.
- Individual checks: `bun run typecheck` (Bun, all available cores), `bun run lint`, `bun run fmt:check`; `bun run typecheck:tsc` is only for comparison with TypeScript 7. `bun run test` unions staged and unstaged changes plus untracked files and runs the affected unit tests and selected Node/TUI suites against the worktree (ordinary Vitest options are forwarded; explicit paths, selection flags, shards, and CI run the full runner); `bun run test --since <ref>` compares against a merge base, and `bun run test:all` runs the full Vitest suite.
- Checks and the desktop renderer cache automatically through Turbo. Use `--force` on those commands when fresh execution is needed (for example, `bun run checks --force` or `bun run build --force`); `verify` already forces its checks. CI always runs fresh. Electron/native preparation and full tests remain uncached. Web/extension targets and forwarded task arguments bypass Turbo caching. The launcher fingerprints OS, architecture, actual Node, and Bun revision. Local Turbo cache expires after 7 days and is capped at 1 GB.
- TUI: `bun run tui:install`, `bun run tui:typecheck`, `bun run tui:test`, `bun run tui:dev`; validation harness and compile smoke: `bun run --cwd tui dev:opencode-server` and `bun run --cwd tui build:smoke`.
- Targeted tests: `bun run vitest run <paths>`. Jest-only flags such as `--runInBand` do not exist here.
- Heavy local runs (Vitest suites, Cargo/native helper builds, smoke builds, browser tests, native foundation, and opt-in local CI) share `scripts/heavy-run-gate.mjs` across worktrees and opt-in WSL2 guests (default `1` heavy slot via `PORACODE_HEAVY_GATE_SLOTS`), automatically capping `CARGO_BUILD_JOBS` and local Vitest `maxWorkers` so parallel coding agents stay responsive. Fast static checks (`fmt:check`, `lint`, `typecheck`, changed-file `rustfmt`) run on a separate `fast` lane (`PORACODE_FAST_GATE_SLOTS`, default `1`) so they never stall behind multi-minute builds or tests while avoiding overlapping multi-core `bun check` spikes. Hosted CI runs unthrottled on isolated runners. Reserve `bun run test:all` and `bun run verify` for explicit opt-in requests.
- The pre-commit hook runs lint-staged (Bun lint `--type-aware --fix --deny-warnings` and format) and then `bun run typecheck`.

## Invariants

These protect process ownership, the provider plugin model, and users' persisted data. Breaking one is a bug even if tests pass.

- **Presentation decides the process.** A terminal-presentation thread is backed by a real PTY process; a GUI-presentation thread is backed by the provider's structured runtime process. The active presentation surface is the source of truth.
- **Only the supervisor runtime spawns agent processes.** The renderer never does, because it can be remote, reloaded, or attached to a different host.
- **One authoritative owner per host data root.** Desktop and standalone hosts use the same ownership and persistence services. Clients command that owner and project its state; reconnect or attach must not create a second writer or promote cached client state to authority. Separate paired hosts retain separate state.
- **Shared code is provider-agnostic.** Providers are self-contained plugins (supervisor adapter + renderer UI). Shared runtime, UI, and layout code contains no provider name, no `kind === "<provider>"` branch, and no constant, regex, parser, or state field that exists for one agent. When a provider needs different behavior, add a named, documented capability option to the shared module and declare its value in the provider folder; vendor payloads are parsed behind a provider-supplied hook. Explicit registration follows the provider checklist; provider-specific behavior stays in provider folders. Before touching a shared file for one provider, read [Provider Isolation — Hard Rules](.agents/docs/agent-adapters.md#provider-isolation--hard-rules).
- **Every compatibility boundary is versioned on purpose.** Persisted state, caches and derived indexes, serialized manifests, wire/IPC protocols, and deployed helpers/plugins can meet artifacts written by an older or newer app. When you change one, audit its version and every mirrored copy, decide whether existing artifacts remain valid, and add a pre-upgrade regression test. Bump, migrate, or invalidate only as compatibility requires. Checklist and inventory: [versioning.md](.agents/docs/versioning.md).
- **User-facing renderer strings are localized in the same change.** Wrap them in a Lingui macro, run `bun run i18n:extract`, and fill the new `msgstr` in all 12 non-English catalogs; an empty translation ships a half-English UI. Full procedure: [i18n.md](.agents/docs/i18n.md).
- **Telemetry is opt-in, allowlisted, and documented.** Product analytics and crash reports send nothing until the user opts in (`privacy` in shared settings; pre-consent files migrate to off), environment hard-off switches (`PORACODE_TELEMETRY_ENABLED=0`, `DO_NOT_TRACK=1`, CI) always win, and agents cannot change consent (the key is write-protected in the app-controls MCP). New events or properties go through the `posthogPrivacy` allowlist, [docs/TELEMETRY.md](docs/TELEMETRY.md), and a changelog entry in the same change. Never add token counts, private model names, or identifiers read from other tools' configuration to a telemetry payload.
- **Windows projects use a native Windows cwd.** WSL agent commands run through `wsl.exe -d <distro> --cd <linuxPath> --exec <agent command>`.
- **Keep the assigned worktree.** Use a thread's assigned checkout for task changes and checks, and update its base in place. Create or switch task checkouts only when the user explicitly requests a different one; disposable test fixtures are separate.
- **Coordinate overlapping edits.** Check open PRs and run `bun run ci:local overlaps <repo-relative paths>` before changing shared contracts, dependency manifests, catalogs or generated files. Omit paths to check your current diff. Matches are advisory. Coordinate one owner for each overlapping change. Resolve source conflicts first, preserve both sets of translations, then rerun the relevant extractor or generator and its validation. Never take one side of a generated file wholesale.

## Conventions

- **Placement:** before implementing a feature, consider state ownership, lifetime, affected clients, and platform dependencies, then choose the appropriate layer. Shared host behavior must work under both desktop and the independent CLI server; presentation and platform behavior can stay client-owned. Use the [architecture placement guide](.agents/docs/architecture.md#choosing-where-a-change-belongs), and trace existing callers before introducing a new service or transport.
- **React:** React Compiler handles memoization; add `useMemo`, `useCallback`, or `React.memo` only to escape it. Keep `babel-plugin-react-compiler` pinned to an exact version. Store subscription and render rules: [editing-rules.md](.agents/docs/editing-rules.md).
- **React UI:** HeroUI v3 for non-terminal renderer UI; use the `heroui-react` skill when working with its components. Before adding or styling a control, check for an existing shared component or variant and reuse it when it fits. Inspect nearby elements and match their component, size, icon scale, spacing, colors, borders, and hover/focus states; use a different treatment only when its role calls for it. Follow existing app patterns before raw library defaults, and keep visual scope to what was asked. For an absolutely positioned tooltip, put the positioning on an out-of-flow wrapper around a normally positioned `Tooltip.Trigger`; the trigger is `inline-block` and otherwise anchors to the wrong box. On the compact (phone-width) layout every `Modal` and `AlertDialog` fills the viewport through the shared rule in `src/renderer/components/common/mobileModals.css`: add no per-dialog compact sizing or radius classes, and check compact behavior in a web client, since Electron never enters that layout ([Dialogs](.agents/docs/ui-patterns.md#dialogs)).
- **Consent and choice dialogs:** the primary button states the affirmative outcome plainly (full consent is `Accept all`), a secondary button saves customized choices when the dialog has toggles, and the decline action is a ghost button. Keep each description to one short, plain sentence.
- **Content surfaces:** Use the shared 8px Soft hairline component for in-flow cards, standalone rows, and grouped lists. Follow [Content surfaces](.agents/docs/ui-patterns.md#content-surfaces) for sizing, dividers, and semantic elements.
- **Popovers and micro-copy:** Do not add small-text interaction hints ("Click to…", "Tap to…", "Hover to…") to popovers, tooltips, or cards; affordance belongs on the control itself (and its accessible label), not in footer hint lines. Share the unified popover surface in [Popovers & hover cards](.agents/docs/ui-patterns.md#popovers--hover-cards).
- **Client coverage:** Before implementing a client-side feature or fix, assess Electron desktop, desktop browser, mobile browser/PWA, native iOS, and native Android. Use the `mobile-apps` skill to inspect counterparts and implement applicable behavior in the same change. Respect explicit platform scope and genuine platform differences; a platform-specific fix does not require changes to unaffected clients.
- **Remote-connected clients:** Make host-owned features work when an applicable client connects to a remote host. Route reads and actions to the selected host's authoritative service through the shared remote contract. Verify against both desktop and standalone owners, and document any platform-specific exception.
- **Providers:** normalize provider-native payloads at the provider boundary, and look for an existing extension point before editing a shared module. When changing a provider's behavior, check its current payloads or protocol, and cross-provider parity where it applies.
- **App-controls parity:** when adding or changing a host-owned app action, check the corresponding Poracode MCP tool. Reuse the action's public parameter schema, defaults, and host command. Generate the MCP schema from the validator and test both paths. Record client-only behavior and any remaining gaps in the [app-controls parity skill](.agents/skills/app-controls-parity/SKILL.md).
- **Debugging:** for runtime and chat bugs (timers, notifications, resume, launch), trace thread runtime state before changing the display layer. For performance complaints, look for render invalidation, measurement loops, and sync I/O before cosmetic fixes.
- **Rust for native code and performance:** All agents must read and follow the [rust-development skill](.agents/skills/rust-development/SKILL.md) before Rust work, TypeScript-to-Rust ports, or changes to native boundaries, resource use, packaging or verification. The host, supervisor core, open-protocol and ACP runtimes, standalone server/CLI, relay, SSH/WSL runtimes and helpers live under `native/`. Keep the [intentional JavaScript exceptions](.agents/docs/performance-plan.md#stays-javascript-on-purpose). Measure before and after on every port or optimization.
- **File size:** split a file into focused modules once it grows past one responsibility rather than extending it; large mixed files are where regressions hide.
- **TypeScript:** with `exactOptionalPropertyTypes`, use a conditional spread instead of passing `undefined` to an optional prop.
- **New features:** a new Settings section, sidebar shortcut, or built-in MCP server needs a feature discovery entry or a `NOT_PROMOTED` reason (`featureCatalog.test.ts` enforces it); procedure in the `news-line` skill.
- **Scratch output.** Keep investigation dumps, screenshots and temporary files in `tmp/` or `.tmp/` (gitignored). Redirect verbose checks to logs there and report short excerpts. Use file commands scoped to the run to archive or remove large logs. A patch can include all deleted contents in one runtime event and exceed the size limit.
- **Test cleanup:** when a run finishes, fails, or you abandon it, delete the disposable trees it created. A managed smoke session under `~/.poracode-smoke` is a frozen app of about 2.6 GB: stop it, copy any report or screenshot you will cite into `tmp/`, then delete that session directory. Do the same for other large generated trees this run no longer needs (native-e2e run directories, derived data). Honor `PORACODE_NATIVE_E2E_KEEP=1`. Leave small evidence the open task still cites, including `tmp/pr-shots/`. Never delete another live session, the real Poracode profile, or the smoke parent itself. Procedure: [interactive-testing](.agents/skills/interactive-testing/SKILL.md#safety-and-teardown).

## Done means

- The requested change works, with no unrequested features, refactors, or docs. Tests that prove the change, and any regression test a rule above requires, are part of the change.
- Checks ran for real. Follow the [verify skill](.agents/skills/verify/SKILL.md) for one applicable gate and conditional checks. Reuse passing evidence only for unchanged inputs, commands, environment and toolchain.
- **Fix flaky tests.** A pass on retry still counts as a failure. Capture the first failure, reproduce it with retries disabled, fix the cause, then repeat the affected test and run its full job. Never skip, quarantine or delete the test, weaken assertions, or increase retries or timeouts to hide a failure. When several PRs hit the same baseline failure, coordinate one repair and link its evidence. Keep affected merges blocked until the repair is verified.
- For shared behavior, check desktop and standalone composition paths and the affected client contracts. Verify relevant no-client, multi-client, and reconnect behavior; a renderer test alone does not prove host behavior or native-client parity. Platform-only work needs only its affected surfaces.
- The report names what was verified and what was not. For client-side work, also name the assessed clients, which changed or inherit shared behavior, and why any need no change or remain deferred.
- Disposable test output this run created is gone, unless the user asked to keep that session. Cited smoke reports and screenshots live in `tmp/`; the session directory under `~/.poracode-smoke` does not.

## Commits and pull requests

Commit or open a PR only when asked. The `commit`, `pull-request`, and `address-pr-feedback` skills hold the procedure; the essentials:

- Subject and PR title: `type(scope): subject`, imperative, lowercase after the colon, no trailing period, ≤ 72 characters.
- Work tied to a GitHub issue puts the issue number first: `#123 fix(sidebar): show worktree identity while pending`, branch `123-short-slug`, PR body starting with `Closes #123`. Never invent an issue number.
- Commit bodies explain why. Stage explicit paths. Never bypass hooks with `--no-verify`.
- PRs target `master`, open as drafts unless the user says ready, and follow `.github/PULL_REQUEST_TEMPLATE.md`: Summary, Why, Benefits, How verified, Before / After (screenshots only when they help review a visible change), Risk & rollback.
- **Integrate once.** Fetch the base at task start and review from the merge base. Keep the assigned branch stable through QA, Finalize and queue entry. Another worktree fetching or merging, a newer base or a `BEHIND` status alone requires no pull, fast-forward, merge, retest or push. Let the queue test the combined tree. Integrate locally only for actual conflicts, a needed integration fix, an explicit request or a direct merge blocked by strict rules without a queue. Never rebase or force-push published commits unless asked.
- **Verify fast locally; let CI run the matrix.** Pass `bun run check:changed` on the host OS before pushing; let GitHub CI and the All-Green Merge Queue run the full 6-shard unit suite and cross-OS matrices (including Linux/WSL2 and macOS). Do not push speculative retries on red CI: inspect all failing job logs first, reproduce only the specific failing host-OS test file or crate locally (diagnose Linux/WSL2/macOS failures from GitHub Actions logs without launching local WSL2 or VM suites unless the user explicitly asks), verify the targeted fix locally, and push one consolidated repair. Avoid duplicate fixes by parallel agents.

## Skills

Procedures live in `.agents/skills/` (`.claude/skills` is a symlink to it):

- `finalize` — review, manual QA, fix, verify, commit, push, PR, and merge after checks pass when the user says "Finalize".
- `rust-development` — required for native Rust development, migrations, reviews and verification.
- `commit`, `pull-request`, `verify`, `address-pr-feedback` — the individual change workflows.
- `interactive-testing` — drive the real Electron app over CDP, including screenshots; `provider-chat-smoke` extends it for provider chat and ACP sessions.
- `add-provider`, `supported-version-update` - end-to-end provider integration and supported-release qualification, including native steering.
- `mobile-apps` — mobile web/PWA, iOS, and Android work.
- `app-controls-parity` — keep MCP tools aligned with GUI actions and host contracts.
- `release-notes` — changelog entries for a release.
- `news-line` — new-thread news line content: feature discovery entries, remote announcements in `news.json`, tips, and promotions.
- `heroui-react` — vendored HeroUI v3 reference (tracked in `skills-lock.json`; update from upstream, don't edit).

## Docs

Read the doc for the area you are changing:

- [architecture.md](.agents/docs/architecture.md) — feature placement, ownership, dependency boundaries, transports, stores, build, database, git.
- [agent-adapters.md](.agents/docs/agent-adapters.md) — provider isolation rules, adapter contract, plugin architecture, new-provider checklist.
- [provider-integration-lessons.md](.agents/docs/provider-integration-lessons.md) - source/test-backed cross-provider checks and audited provider/profile evidence index.
- [provider-notes.md](.agents/docs/provider-notes.md) — per-provider behavior; read before changing one provider.
- [provider-runtime.md](.agents/docs/provider-runtime.md) — shared ACP, MCP launch, and hook runtime subsystems.
- [editing-rules.md](.agents/docs/editing-rules.md) — React Compiler, store subscriptions, render isolation, cleanup.
- [ui-patterns.md](.agents/docs/ui-patterns.md) — component reuse, dialogs, theme, layout, module loading.
- [i18n.md](.agents/docs/i18n.md) — localization workflow, macros, terminology.
- [news-line.md](.agents/docs/news-line.md) — new-thread news line sources, feature discovery, and the remote `news.json` feed.
- [versioning.md](.agents/docs/versioning.md) — compatibility-boundary checklist and inventory. Past rationale is archived in `docs/versioning-history.md`; don't load it by default.
- [computer-use.md](.agents/docs/computer-use.md) — the `computer_use` MCP server and native helper; only when changing that subsystem.
- [native-helpers.md](.agents/docs/native-helpers.md) — when to write Rust, and how to add, ship, and test a Rust helper; read before writing a new process or optimizing a module.
- [docs/MOBILE_DEV.md](docs/MOBILE_DEV.md) — `bun run dev:ios`, simulator pairing, deep linking.
