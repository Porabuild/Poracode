# Blood client handover

This is a work in progress. The two clients share the v3 schema, session state and HeroUI views. The desktop starts the managed Rust host by default. Only the authenticated host and its supervisor own runtimes and PTYs. The browser uses its paired host. Keep Electron at every width, the desktop PWA at 768 CSS pixels and above, and the compact PWA below 768 as three separate visual references.

## Contract issue to resolve upstream

The Rust host accepts `--host-mode cli` in `native/hostd/src/main.rs` and reports `"hostMode":"cli"` from its environment endpoint. The v3 `remoteHostModeSchema` in `src/shared/remote/protocol/core.ts` currently admits only `desktop` and `helper` when this optional field is present. A real large-file transfer to a CLI owner exposed this discrepancy during capability refresh.

`protocol.Schema.upload_environment` in `blood/packages/protocol/uploads.blood` omits this single optional field only for the exact CLI value during an upload capability read. The generated validator still rejects the original document. The upload path validates the remaining response, checks the host ID, and copies only upload limits. The active certificate, session, mode and granted scopes remain unchanged. The guarded regression in `blood/packages/state/attachments_tests.blood` also rejects unknown modes and invalid limits.

Align the Rust and TypeScript definitions through the shared contract review before removing this exception. Include a CLI environment fixture, regenerate all targets, and test the three owner modes. No shared wire schema change was made for this issue.

## Ledger checkpoint

| Gate                                   |        Verified | Partial | Planned |
| -------------------------------------- | --------------: | ------: | ------: |
| Feature inventory                      |      183 of 813 |     116 |     514 |
| Reference suites                       |    118 of 1,510 |      70 |   1,322 |
| Individual test declarations           | 1,490 of 14,739 |         |         |
| JSON fixtures present in this checkout |        77 of 77 |       0 |       0 |
| TLS certificate fixtures               |          2 of 2 |       0 |       0 |

The request lists 78 JSON fixtures. This branch contains 77. All 13 renderer catalogs have 5,490 keys. `python3 blood/scripts/check_parity.py` is intentionally strict and exits 1 for incomplete features and suites. Do not mark a surface complete based on a screenshot or reference file count alone.

## Extractable OSS Packages

The names below are approved for future extraction to `Porabuild/<name>`. No package has been published. The inventory distinguishes an application implementation from a standalone library. Each library has a portable `core` with no UI or application imports and an independent `ui` adapter where needed. Keep host authority, product text, file access and side effects in the application. Check the Blood toolchain and BloodHeroUI before adding another primitive.

| Name        | Scope                                                       | Current source or next boundary                                                                                                                                 |
| ----------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `poradiff`  | [Pierre-style code and diff viewer](https://diffs.com/docs) | Candidate in `state/patch`, `ui_app/changes`, `mobile_changes` and `pullreq_changes`. Reuse Blood diff and syntax. Keep staging and review requests in the app. |
| `miramath`  | Math and LaTeX typesetting                                  | Planned portable expression tree and layout, with independent rendering.                                                                                        |
| `poracron`  | Calendar, DST and cron                                      | Candidates in `protocol/schedule`, `zone_rules` and `zones`. Check Blood schedule first. Retain the host schema in protocol.                                    |
| `poraintl`  | Catalogs, plurals and formatting                            | Candidate runtime in `state/locale`. Keep extraction and actual translated messages in the app.                                                                 |
| `strumdown` | Streaming Markdown and chat                                 | Candidates in `state/markdown`, `ui_app/markdown` and `state/timeline`. Build incomplete-input handling and code fences on Blood md and syntax.                 |
| `poradrag`  | Reordering by pointer and keyboard                          | Candidate interactions in sidebar settings. Keep shortcut preferences in the app.                                                                               |
| `koralist`  | Variable-height, bottom-anchored feeds                      | Candidate viewport policy around the timeline. Reuse Blood virtual lists.                                                                                       |
| `poraedit`  | Code editor, documents and tabs                             | Candidates in `ui_app/editor_*`, `state/file_tabs_*` and `protocol/find_index_*`. Keep project ownership, remote reads and saves in state.                      |
| `novatext`  | Rich input, mentions and chips                              | Candidate composer interactions on HeroUI text and Blood document primitives. Keep commands and provider capabilities in the app.                               |
| `taktnum`   | Locale-aware animated numbers                               | Evaluate formatting beyond `ui.kit.rolling_number` before extracting.                                                                                           |
| `vidalens`  | Lightbox, zoom, gestures and annotations                    | Candidates in `state/image_motion_*` and `state/canvas_marks_*`. Gallery attachment IDs and permissions remain local to the app.                                |
| `maskaglob` | Glob matching                                               | Core only. Check Blood regex and path facilities before implementation.                                                                                         |
| `kodaqr`    | QR encoder, decoder and rendering                           | Planned. Pairing URLs, credentials and camera permission stay in the app.                                                                                       |
| `poraicons` | File type icons                                             | Candidate matcher in `ui_app/file_browser`. Reuse licensed glyphs and keep app-specific labels out.                                                             |

Other candidates include pane geometry in `protocol/pane_focus_layout`, keyboard chord matching in `protocol/shortcuts`, contrast logic in `protocol/theme_color` and JSONC or JSON5 support beyond the standard parser. These have no independent package assignment yet. Use a short description until a general capability warrants extraction.

## Verification checkpoints

Each line identifies the scope of the result. A new build needs a fresh platform run.

- `99f2d949198` pins all five HeroUI dependencies to v0.1.5, commit `e4f3a383c13719b5e69359a77885b15ddd275e3d`. The two wrapping and font-width tests and four packaging checks passed. The frame and host adapter hashes were reverified.
- `87e27ec9152` adds independent control-group comparisons. The full-screen native CLI result and trend remain intact. Eight tests passed for the CLI and foreground theme probes, including a full-height difference hiding a missing generator at the bottom of the Git panel.
- `c125c0c2a69` opens files in the center while preserving the previous right panel and its visibility. Passing checks include 185 guarded editor and dependency tests, then 10 guarded placement and responsive tests after the gutter change, and eight Playwright-backed live host checks, including visible text behind a focus-owning drawer. `bun run check:changed` passed including the protocol check, provider audit and 12 affected tests. The editor matrix covered 36 pairs and 10 focused checks. All three reviews are saved with open findings in `tmp/pr-shots/blood/{editor,editor-inline,editor-git}/review.md`. Full-resolution side-by-side pairs are in each scene's `{dark,light}/{1440x900,1280x800,390x844}/`, named `electron-native.png`, `desktop-pwa.png` or `mobile-pwa.png`. The before/after editor sheets are `tmp/pr-shots/blood/editor-inline/editor-inline-{desktop,wasm}-1280x800.png` and `tmp/pr-shots/blood/editor/editor-wasm-390x844.png`.

- On the macOS 0.1.5 build, `cd blood && blood test --guard && blood build live.main -o ../tmp/blood/live` passed 2,023 tests with zero skipped or refused. From the repository root `python3 blood/tests/hero_runtime_test.py`, `node blood/tests/hero-gpu.mjs`, `python3 blood/tests/visual_fixture_test.py`, `python3 blood/tests/parity_test.py`, `python3 blood/tests/managed.py --window` and `python3 blood/tests/shortcuts.py` all passed. The managed checks include startup, automatic connection, restart, duplicate admission refusal and lease loss. `node --test --test-concurrency=1 blood/tests/*.test.mjs` first reported 97 passes and two Memory navigation failures. Both the menu and the full settings page have a Use memory switch. After testing the original node’s removal and the new node’s saved value, all 99 passed with no skips, including TLS, live owner convergence and the 532,480 byte PTY test. Evidence is in `tmp/blood/hero015-full-a.log` and `tmp/blood/hero015-full-client-b.log`.
- The isolated Blood 0.0.23 workspace probe found zero nested packages using just `libs/*/*` or `libs/*`. Each library therefore needs its own `libs/<name>/*` entry for this compiler. The test core built with `--emit cdylib --emit-header`, `--emit staticlib --emit-header` and `--target wasm32-unknown-unknown --emit cdylib`. These probe builds establish the toolchain’s behavior. Package-specific export results are tracked separately.

- At `04181c53959` on macOS, Blood v0.0.23 used all five BloodHeroUI v0.1.4 pins from `c1b16d90e4d90da8e562ec7d0101e5da24b80b73`. The generated web frame adapter shares the release’s event and accessibility projection. Active font measurements switch with the device preferences.
- `cd blood && blood load . && blood check && blood lint && blood test --guard` reported 0 lint findings, 1,001 passes, 0 failures, 0 skipped and 0 refused. `blood build live.main -o ../tmp/blood/live` built the native test probe. From the repository root `python3 blood/scripts/build.py` produced a 16,567,525 byte native executable and 10,608,076 byte Wasm module. `python3 blood/tests/hero_runtime_test.py` passed four packaging checks and `node blood/tests/hero-gpu.mjs` exercised the Metal-backed text atlas and resize.
- `python3 blood/tests/managed.py --window` passed six owner checks including private settings persistence, concurrent ownership refusal, key mismatch, owner loss and restart. `python3 blood/tests/shortcuts.py` passed. `node --test --test-concurrency=1 blood/tests/*.test.mjs` passed 87 of 87 including live multi-client convergence, authentication, TLS pinning, Git, 532,480 PTY bytes, offline, storage and Chromium Canvas. The outputs are in `tmp/blood/hero014-stage-b.log` and `tmp/blood/hero014-full-a.log`.
- The later MCP discovery slice passed 43 guarded tests, 6 live browser workflows and a 4-test capture harness. A long discovery path in the first desktop capture wrapped into a column. The accepted layout restricts that path to one line at both widths. See `tmp/blood/discovery-live-{a,b,c}.log`.
- Through `14358e03eac`, 436 additional targeted guarded cases and 389 reference tests across 17 renderer suites passed. The file tree, tab buffers, callback identities, model choices, paths and sidebar rows are portable engines. Several visual consumers are still pending. The 75 file-tree tests passed again after adding an idle-receipt assertion for sustained watcher events. See `tmp/blood/fronts-main.log`, `tmp/blood/engine-reference.log` and `tmp/blood/tree-guard-b.log`.
- `bun run protocol:remote:v3:check` reported that generated files were up to date. `bun run check:changed` passed formatting, lint, type checking, provider isolation, protocol checks and 12 generator cases in the focused gate. See `tmp/blood/hero014-changed.log`, `tmp/blood/changed-discovery-a.log` and `tmp/blood/changed-fronts-a.log`.
- The first Windows x86-64 guest run passed 51 guarded cases, two managed restarts and loopback HTTP/WS plus Schannel HTTPS/WSS, two sockets and eight pongs per transport. See `tmp/blood/windows-fifth.log` and `tmp/blood/windows-live.log`.
- The first Linux ARM64 guest run passed 51 guarded cases, `xvfb-run -a python3 blood/tests/managed.py --window`, and four cases from `node --test --test-concurrency=1 blood/tests/{transport,pty}.test.mjs`, including 532,480 PTY bytes. See `tmp/blood/linux-final.log` and `tmp/blood/linux-live.log`.
- Capture checks use `python3 blood/scripts/visual_parity.py` under the shared heavy-run gate. Every pair passes the actual control trees, device scale and previous summary to native `ui-diff --fail-on missing`. An exit of 2 is a visual finding. Inspect both the numbered boxes and every crop sheet. The clipping regression in `blood/tests/visual-controls.test.mjs` exercises fixed sheets with transformed and scrolling ancestors.

## Measurements and evidence

At the MCP discovery checkpoint, the macOS measurements below use all 240 forced redraws per view at 1440 × 900 logical pixels, 2× and a 120 Hz clock. They cover CPU plus submission time in `hero.capture`. Synthetic frame time excludes readback. The idle timeline requested zero further frames in 240 ticks. This leaves real OS idle wakeup measurement open.

| Surface      | p50 ms | p95 ms | p99 ms | Maximum allocations per frame | Peak RSS bytes |
| ------------ | -----: | -----: | -----: | ----------------------------: | -------------: |
| Timeline     |  3.303 |  3.472 |  4.465 |                             0 |     86,441,984 |
| Git diff     |  2.005 |  4.056 |  5.160 |                             0 |     85,704,704 |
| MCP settings |  5.413 |  5.601 |  5.870 |                            74 |     87,146,496 |
| Workflow     |  2.260 |  4.252 |  4.677 |                             0 |     86,245,376 |

The trace set and summary are under `tmp/blood/profiles/`. The diagnostic runner was `node tmp/blood/frame-profile.mjs 240` against the shared isolated Electron owner. The first attempt lacked a Git change, so the accepted run added the same isolated project edit as the visual workflow and restored the file afterward. MCP settings still allocate during redraw.

The initial 200 forced redraws on the pairing screen at 1280 × 800 and 1× measured CPU and submission time. Windows D3D12 WARP recorded p50/p95/p99 of 13.362/13.958/14.098 ms. Linux software Vulkan recorded 8.172/9.000/9.355 ms. Both recorded zero per-frame heap allocations. These samples cover the pairing screen only. Active workload timing, native hardware, idle wakeups and resident memory still need final measurement.

- Compact attachment menu, `tmp/pr-shots/blood-add-menu/before-after.png`.
- Compact code block correction in both reference and port, `tmp/pr-shots/blood-code-actions/before-after.png`.
- Compact tool groups and Markdown at 390 × 844 in dark mode, `tmp/pr-shots/blood-media/before-after.png` and `tmp/pr-shots/blood/tools/dark/390x844/mobile-pwa/`.
- Upgrade sheets and all remaining output classifications are in `tmp/pr-shots/blood-upgrade-014/review.md`. The 3× compact comparison is `tmp/pr-shots/blood-upgrade-014/tools-wasm-390x844.png` with `tools-boxes.png` and `tools-crops.png`. The 2× wide comparison is `tmp/pr-shots/blood-upgrade-014/settings-appearance-wasm-1440x900.png`.
- Global settings, project settings and desktop-only scanning have individual audits under `tmp/pr-shots/blood/{settings-mcp,project-mcp,settings-mcp-import}/review.md`. Discovery has a working file picker on paired clients. The native modal exposes both visible and accessibility-only checkbox targets. UI differences in the underlying dimmed page remain open.
- Full comparison sheets and per-pair findings live in `tmp/pr-shots/blood/<scene>/<theme>/<size>/`. Preserve the 3× phone web and 2× desktop captures.

## Resume

Stay on the assigned branch. Inspect the worktree and the latest ledgers first. The local session environment is in `tmp/blood/client-env.sh` while the external build directory exists. Use an external `BLOOD_DB` and package cache. Use disposable profile roots under `tmp/`, with telemetry and tracking off. Run checks sequentially and use the repository heavy-run gate for browser, native and VM verification. Rebuild with `python3 blood/scripts/build.py` and inspect the actual clients before expanding the evidence file. The isolated renderer code block correction is commit `b1bc6c367f8`.
