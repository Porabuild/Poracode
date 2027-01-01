# OpenCode TUI vendor

- Repository: https://github.com/anomalyco/opencode
- Tag: `v2.3.2`
- Commit: `c0ad18b402eb2827fc1ee71c171b1177b3fc02d1` (2026-11-18)
- Vendored: 2026-11-21
- License: MIT; `LICENSE` is the upstream root license verbatim.

## Packages

Full upstream source:

- `client`
- `latex`
- `merman`
- `protocol`
- `schema`
- `theme`
- `tui`

Sliced to the TUI import graph:

- `core`: `src/util/slug.ts`, with a trimmed project config that satisfies the TUI's upstream TypeScript reference.
- `plugin`: TUI context/definitions and the host, runtime, source, and Promise entrypoints reachable from TUI plugin support; `@opencode/ai` and `@ai-sdk/provider` are not needed by those paths.
- `simulation`: `src/protocol/index.ts`
- `ui`: the five audio files imported by the TUI
- `util`: TUI-used activity calendar, duration, execute-output, flock/hash, global paths, QR, runtime module loading, no-timeout fetch, open, retry, session-mention/title/turn, teardown, and text-boundary utilities

Package manifests are reduced to the required exports and runtime dependencies so installing the nested project does not install unrelated OpenCode server, CLI, or UI dependencies. The TUI uses the catalog version of `@solid-primitives/event-bus`, pins `strip-ansi` to 7.2.0 and uses `string-width` 8 directly for Node terminal column counts. Upstream `v2.3.2` adopted `scroll.anchor` for disclosure scroll anchoring on OpenTUI 0.8.4. The catalog retains the upstream TypeScript 7.0.2 pin and matches Poracode's root Zod version for the shared contracts.

## Local patches

- The command and model pickers use Fuzzysort 4 snapshots and include every matching row in keyboard navigation. The prompt autocomplete keeps its ten-result cap and its file-line-range handling.
- `packages/tui/src/app.tsx`: optional adapter `fetch` is used by initial and reconnect clients; `plugins.local: false` skips project-local plugin discovery, and `plugins.server: false` disables host-reported plugin loading while leaving built-in system feature plugins intact. Startup uses the short initial theme probe and single-frame resize debounce in `util/terminal-timing.ts`. Each patch is marked `// poracode:`.
- `packages/tui/src/plugin/context.tsx`: gate host-reported plugin discovery and loading for embedded clients. This additional isolation patch was required because the live-server smoke exposed server-reported plugin paths into the user's `~/.config/opencode/plugins` directory.
- `packages/tui/tsconfig.json`: scope the package project to `src` plus `../../../src/dev/simulation-frontend.d.ts`, excluding upstream tests that require sliced server/simulation sources.
- `tui/src/dev/build-smoke.ts`: inject the upstream runtime-module loader map at build time so the standalone executable embeds Effect and plugin modules rather than looking for `node_modules` at runtime.
- `packages/core/tsconfig.json`: retain the upstream project-reference emit settings but include only the sliced `src/util/slug.ts`.
- `packages/util/src/global-roots.ts`: `PORACODE_TUI_HOME` maps the OpenCode data, cache, config, state, and temp roots directly under that directory without changing XDG variables. Marked `// poracode:`.
- `packages/util/src/global.ts`: ignore `OPENCODE_CONFIG_DIR` while `PORACODE_TUI_HOME` is set so the explicit OpenCode-only override cannot bypass isolation. Marked `// poracode:`.
- `packages/{client,core,latex,merman,plugin,protocol,schema,simulation,theme,ui,util}/package.json`: trimmed to the export maps and dependency edges required by the vendored TUI graph. The plugin manifest retains the upstream root and TUI/runtime entrypoints used for TUI plugins but omits unrelated AI/provider dependencies.

The dev harness clears `OPENCODE_DRIVE`, and the compile smoke externalizes `@opencode/simulation/frontend`. That development-only drive mode is not part of the required simulation protocol slice.

- `tui/src/dev/simulation-frontend.d.ts`: compile-time signature for the omitted, optional simulation frontend; it has no runtime implementation.
- `packages/tui/src/brand.ts`, `packages/tui/src/logo.ts`, and `packages/tui/src/component/logo.tsx`: central Poracode identity, desktop-derived palette anchors, legacy theme display labels, and the lowercase `pora.code` block-art wordmark (full, stacked and `P.` mark variants via `wordmarkRows`, with the baseline Pora dot in the `text.brand` colour).
- `packages/tui/src/theme/poracode.ts`, `packages/tui/src/theme/v1.ts`, `packages/tui/src/theme/index.ts`, `packages/tui/src/context/theme.tsx`, `packages/tui/src/config/index.tsx`, `packages/tui/src/component/dialog-config.tsx`, `packages/tui/src/component/dialog-theme-list.tsx`, `packages/tui/src/component/theme-error-toast.tsx`, and `packages/tui/src/mini/theme.ts`: register the built-in `poracode` theme, use it for new and missing selections, preserve explicit user themes, and fall back to Poracode for invalid custom themes.
- `packages/theme/src/tui/schema.ts`, `packages/theme/src/tui/types.ts`, `packages/theme/src/tui/resolve.ts`, and `packages/theme/src/tui/v1-migrate.ts`: add the semantic `text.brand` token; legacy themes inherit a compatible accent when the optional token is absent.
- `packages/tui/src/app.tsx`, `packages/tui/src/attention.ts`, `packages/tui/src/ui/dialog-help.tsx`, `packages/tui/src/component/dialog-status.tsx`, `packages/tui/src/component/dialog-debug.tsx`, `packages/tui/src/component/error-component.tsx`, `packages/tui/src/component/terminal-pane.tsx`, `packages/tui/src/util/error.ts`, `packages/tui/src/util/error-details.ts`, `packages/tui/src/routes/session/permission.tsx`, `packages/tui/src/mini/footer.permission.tsx`, `packages/tui/src/mini/footer.prompt.tsx`, `packages/tui/src/mini/runtime.lifecycle.ts`, and `packages/tui/src/feature-plugins/system/stats.tsx`: rebrand user-facing identity, use the Poracode help URL, and replace the upstream crash-issue link with a local diagnostic report.
- `packages/tui/src/feature-plugins/sidebar/footer.tsx`, `packages/tui/src/component/prompt/index.tsx`, `packages/tui/src/component/dialog-model.tsx`, `packages/tui/src/config/keybind.ts`, `packages/tui/src/config/v1/keybind.ts`, `packages/tui/src/app.tsx`, and `packages/tui/src/context/local.tsx`: disable provider connection onboarding and OpenCode Console `usage.show` while retaining stored command and keybind identifiers; the empty selection label reads "No model selected / Choose a configured model".
- `packages/tui/src/feature-plugins/system/storybook/highlights.tsx`: replace product identity in the opt-in story fixture.
- `packages/tui/src/logo.ts` (block-art exports), `packages/tui/src/util/presentation.ts`, `packages/tui/src/routes/session/index.tsx`, `packages/tui/src/mini/splash.ts`, `packages/tui/src/mini/demo.ts`, `packages/tui/src/util/tool-display.ts`, `packages/tui/src/component/dialog-update.tsx`, `packages/tui/src/component/dialog-pair.tsx`, `packages/tui/src/component/devtools-bar.tsx`, `packages/tui/src/context/keymap.tsx`, and `packages/tui/src/feature-plugins/system/storybook/{session-tabs,session-location-missing,link-clicks,merman-layouts,one-cell-spinner}.tsx`: shared `pora.code` block art and `P.` brand mark, width-aware epilogue wordmark with truecolor brand/shadow from the theme, `poracode tui --session` resume command, `poracode` direct-mode label, first-party provider label, dormant update-dialog copy, remote-serve instruction, debug-snapshot filename, and neutral story/demo fixtures.
- `packages/tui/src/context/theme.tsx`: the selection memo only rewrites the active theme on a load failure; a merely missing selection keeps its name so late-registered themes still resolve (upstream semantics with the Poracode fallback).
- `packages/plugin/src/tui/context.ts` and `packages/tui/src/plugin/api.tsx`: plugin API additions — `ui.model.set` (programmatic model selection for crew picks), `syntax` (the active theme's syntax style for plugin code and diff renderables), the `session.transcript.row` slot with its `TranscriptEntry` / `TranscriptRow` / `TranscriptRowInput` types, the `session.transcript.top` slot (pinned prompt header while its rows scroll out of view), the `prompt.metadata` slot (the composer agent/model metadata row), and the `dialog.status` slot (rows after the MCP servers in `packages/tui/src/component/dialog-status.tsx`). Dialogs render above the plugin provider, so `packages/tui/src/plugin/context.tsx` exports `PluginValueProvider` and `packages/tui/src/app.tsx` wraps the status dialog in it; `packages/tui/test/dialog-status-slot.test.tsx` and its fixture cover the slot.
- `packages/tui/src/routes/session/transcript-slot.tsx` (local-only file), `packages/tui/src/routes/session/index.tsx`, `packages/tui/src/routes/session/sticky-prompt.ts` (local-only file), `packages/tui/src/routes/session/render-context.tsx`, `packages/tui/test/sticky-prompt.test.ts`, and `packages/tui/src/component/prompt/index.tsx`: every transcript row publishes the `session.transcript.row` slot. Its input carries the row's public shape (groups flattened to their entries), whether it is the live tail, host renderers for the row and for single entries, the user-message actions (`useMessageActions`, shared with the host bubble), per-session disclosure through the host store with viewport anchoring (`savedDisclosure` / `setDisclosure`, which `setGroupExpanded` now uses), `hide` to drop the spacing of a row the claim presents as nothing, `images` — the host's user-message image strip, honoring the Transcript images setting, via the `userMessageImages` derivation and `SessionImages` component exported from `index.tsx` — and `markdown` — the host's markdown mode plus other plugins' code-block renderers — so a claim can render assistant text itself. Without a claim the host rows render unchanged. The session route also publishes `session.transcript.top` — an absolute overlay naming the prompt whose rows have scrolled out of view (`stickyPromptID` in the local-only `sticky-prompt.ts`, recomputed after layout on scroll, content resize, and message changes) — and wraps `PromptMetadataRow` in the `prompt.metadata` slot so plugins can replace the composer metadata row. Poracode's bundled plugin (`tui/src/plugin`) claims both.
- `packages/tui/src/feature-plugins/system/storybook/link-clicks.tsx`: the story's render context supplies the new disclosure fields.
- `packages/tui/test/feature-plugins/sidebar-footer.test.tsx`, `packages/tui/test/poracode-branding.test.tsx`, `packages/tui/test/logo.test.ts`, and `packages/theme/test/theme.test.ts`: cover hidden provider onboarding, rendered home branding, the `wordmarkRows` variants and art strings, built-in light/dark defaults, and compatibility for older theme documents.

## Re-sync

The vendored tree is reproduced from the pinned tag plus the executable patch series in `patches/`. `bun scripts/regenerate-tui-patches.mjs` fetches the tag, diffs it against the vendored tree, rewrites `patches/NNNN-*.patch` (one per changed file), and verifies that re-applying the series onto a fresh extract reproduces `tui/opencode` byte-for-byte. Regenerate after every intentional vendored edit.

`bun scripts/sync-tui-upstream.mjs --tag vX.Y.Z` performs a dry-run sync: fetch the tag, rebuild the vendored subset from upstream paths that still exist, apply `patches/*`, and report upstream-removed paths, patch conflicts (`*.rej` written into the staged tree), and upstream-added files inside the sliced packages (reported, not adopted). With `--apply` and zero conflicts it writes the refreshed tree (local-only files carry over); then update this file with the new tag/commit/package slices, run `bun install` from `tui/`, `bun run --cwd tui typecheck`, `bun run --cwd tui test`, the vendored TUI package typecheck, and both source and compiled PTY smokes before accepting the refresh.
