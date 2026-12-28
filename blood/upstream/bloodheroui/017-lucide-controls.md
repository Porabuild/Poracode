# Expand the common control catalog

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/lucide-controls)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

The pinned [catalog generator](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/sync_lucide.py) accepts 245 SVGs at a fixed digest. Adding SVGs alone leaves fixed gallery and mask-test capacities. The renderer also imports alternate names for identical Lucide components.

## Minimal repro

Resolve `qr-code`, `git-branch-minus`, `panel-right-open`, `panels-top-left`, `file-diff`, `search-code` and `monitor-smartphone` with `hero.theme.IconName.parse` at the pinned revision. These lookups return None. Compare the default glyphs against the installed 1.94.0 renderer exports.

## Proposed fix

[017](017-lucide-controls.patch) supplies 123 distinct, broadly used control icons. It keeps the 245 existing assets, adds the 1.94.0 supplements with attribution and updates the manifest hash, gallery, pagination and native mask checker. The project-picker-only catalog stays local. Apply [018](018-smooth-quadratic.patch) first, then 017, and regenerate `packages/theme/icons.blood` with `python3 scripts/sync_lucide.py` before building. Use the generated icon names as stable identifiers. Alphabetic indices shift when the inventory grows.

## Poracode workarounds

<!-- sites -->

- [`scripts/icons.py`](../../scripts/icons.py) — Supply missing renderer geometries by their installed identity.

<!-- /sites -->

## Cleanup and verification

Run `python3 scripts/sync_lucide.py --check`, `blood test --guard -k Lucide -k "icon browser pages"` and the native and Web icon coverage jobs. Upgrade the pin, regenerate `python3 blood/scripts/icons.py --write` in this client, migrate callers whose glyphs moved into HeroUI, remove their local copies and run the complete icon strip. Keep the 313 persisted project icon ids stable.
