# Rust migration handoff (Phases 5–8 complete)

> Historical record. Paths named below may no longer exist.

## Status summary

Phases 5–8 completed across the stacked branch sequence off `poracode/native-host-default` (`#1651` / `2b8bc12e490`):

- **Phase 5 (`#1687`, `#1689`):** Cut over remaining host orchestration, HTTP/WS server, settings authority, schedules, PR Watch, memory, and MCP ingresses into `native/hostd` (`poracode-hostd`); retired `src/backend/`, `src/host/`, `native/hostdb-shadow/`, `backendHost.cjs`, `better-sqlite3`, and `proper-lockfile`.
- **Phase 6 (`#1691`, `#1693`, `#1695`):** Cut over supervisor core (`native/crates/poracode-supervisor`), `poracode-execd` structured custody, Class 1 ACP, and Class 2 open-protocol providers into `poracode-hostd`; kept Class 3 providers (`cursor`, `claude` per Decision 9) on the on-demand Node sidecar (`sidecarEntry.cjs`); retired `supervisor.cjs` and non-sidecar `src/supervisor/` orchestration.
- **Phase 7 (`#1697`, `#1699`, `#1700`):** Ported remaining non-UI `src/main/` edges (`remoteHttpBridge`, runtime `sharp`, trust transport, thumbnails) to `poracode-hostd`; retired `wslStagingWorker.cjs`, `remoteHttpBridge.cjs`, `sshEnvironmentWorker.cjs`, `sshRuntimeBundle.cjs`, and `relay.cjs`; removed bundled Node from standalone server archives (`STANDALONE_RUNTIME_FORMAT_VERSION = 2`) with a single renderer copy in desktop packaging.
- **Phase 8 (`poracode/rust-migration-phase-8`):** Resolved full-scale S6 and B7 async perf misses, eliminated React DEV large-stream `ConsString` prop flattening (`8b3d5b51073`), passed idle (60s/300s) + 30-minute sustained qualification + full desktop mock smoke + standalone CLI/hostd QA + real-provider smoke, passed `closure:audit` / `rust-closure-audit.mjs --strict` with 0 findings, and synchronized docs.

Leave `@opencode/*` untouched. Remaining JS/TS code strictly matches the closed [Stays JavaScript on purpose](performance-plan.md#stays-javascript-on-purpose) list (Electron main UI shell, preload, renderer UI, on-demand Class 3 sidecar + Cursor/Claude SDK workers, vendor-loaded static JS plugins, Device Hub, Chrome extension, `npx poracode` shim, TUI, build/test scripts, website, plus `@opencode/*`).

## Final macOS verification summary (`poracode/rust-migration-phase-8`)

- **Closure audit:** `bun run closure:audit` and `node scripts/rust-closure-audit.mjs --strict` -> `0 allowlisted, 0 blocking` (`12/12` audit tests pass).
- **Idle baselines (`--renderer-prod --optimized-helpers`):** `appLaunchToReadyMs = 2,556 ms`, `0` Node processes (`nodeProcessCount = 0`), 6 Rust processes (`20.86 MiB` at 60s / `20.89 MiB` at 300s `phys_footprint`), total `phys_footprint` `706.86 MiB` (60s) / `684.89 MiB` (300s).
- **30m sustained qualification (`8b3d5b51073`, `--optimized-helpers`):** `rendererRssMb = 508.69 MiB` (`<= 768`), `rendererHeapGrowthMbPerMin = 0.888 MiB/min` (`<= 4`), `inputToPaint.p95 = 24 ms` (`< 50 ms`), `offscreenBulk = 0 B`, `0` Node hosts (`peakTotalRssMb = 1,218.38 MiB`), `175,844` GUI frames, `715,644` terminal frames, clean structured stop (`pid 22470 exited`), `10/10` `custody.sqlite3` executions `retired` with `exit_proof = 1`.
- **Full-scale `src/perf/` (`PORACODE_PERF_SCALE=full PORACODE_PERF_REPS=5`):** `15/15` files (`20/20` tests) passed in `20.26 s` (including S6 and B7 async writer).
- **Desktop mock smoke (`--scope full --mode mock`):** `9/9` automated checks, `23/23` mock gates passed, `0` errors.
- **Standalone (`poracode-cli` + `poracode-hostd`) & real providers:** `0` Node processes at idle/serve, `PHASE8_SMOKE_OK` across Codex CLI (Class 2 Rust) and Claude Code (Class 3 sidecar).
- **Cross-platform coverage:** macOS ARM64 checks ran locally; Windows x64/arm64, Linux x64/arm64, WSL, and SSH jobs run on CI.
