# A wildcard in the middle of a workspace member is literal

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/workspace-pattern)`

Version `0.0.28` · Platforms All build hosts · Status Documented limit ([#13190](https://github.com/anomalyco/blood/issues/13190))

[`compiler/drive_core/workspace/manifest.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/compiler/drive_core/workspace/manifest.blood#L1375) · [`compiler/drive_core/workspace/manifest.blood`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/compiler/drive_core/workspace/manifest.blood#L1410)

## Root cause

`pkg_expand_with_wildcards` expands a terminal `/*` or `/**`. The parent of `libs/*/*` is treated as a literal directory. The earlier discovery probe missed nested packages. The current source also has a recursive form that merits testing.

## Minimal repro

Put `package.blood` in `libs/sample/core/` and `libs/sample/ui/`. Use only `members: ["libs/*/*"]`. Compare the discovered graph with `["libs/sample/*"]` and `["libs/**"]`. Include an unrelated deeper package to distinguish recursive from exact-depth matching.

## Proposed fix

Either expand safe intermediate segments with the same bounded traversal and symlink checks, or diagnose an unsupported intermediate star with a useful alternative. Exact depth matters if an extracted library contains examples.

## Poracode workarounds

<!-- sites -->

- [`scripts/libraries.py`](../../scripts/libraries.py) — Validate that every core and UI package has an explicit member pattern.
- [`workspace.blood`](../../workspace.blood) — Workspace.members repeats each two-level library path for discovery.

<!-- /sites -->

## Cleanup and verification

After validating the complete graph, remove the per-library entries when exact-depth matching is available. If adopting the supported recursive form, first exclude unrelated examples. Run `blood pkg fetch --offline --frozen`, `blood load .` and [the library boundary checks](../../scripts/libraries.py).
