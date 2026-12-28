# Ship a reusable Wasm runtime without Gallery entry points

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/gallery-runtime)`

Version `0.2.0` · Platforms Wasm and browser build tools · Status API gap

[`scripts/build_wasm.py`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/build_wasm.py#L41) · [`scripts/build_wasm.py`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/scripts/build_wasm.py#L172) · [`gallery/web.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/gallery/web.blood)

## Root cause

The compositor and event adapters come from a gallery build script outside the locked component packages. `adapt_window` and `adapt_host` introduce studio configuration, tile capture, an extra model and a fixed Command-K handler. An ordinary application must review and remove those lifecycle hooks.

## Minimal repro

Apply the release adapters to the stock `pkg/ui/web/js/{window,host}.js` files. Search the output for `bloodhero_configure`, `paintTile`, `teardown.studio` and `e.key.toLowerCase() === 'k'`. A minimal application with only the surface exports cannot supply the gallery endpoints.

## Proposed fix

Publish a versioned, independently importable web runtime plus an opt-in gallery plugin. Package its frame, atlas, frost and triangle assets together. Provide an edit/teardown extension point and configurable font default. Default behavior must create one model and install zero gallery shortcuts.

## Poracode workarounds

<!-- sites -->

- [`scripts/build.py`](../../scripts/build.py) — runtime wires the application port and teardown into the adapted web host.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — adapter verifies the Python gallery sources outside the component package hashes.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — host strips the tile runner, example mutations and gallery key binding.
- [`scripts/hero_runtime.py`](../../scripts/hero_runtime.py) — window removes the studio-only Wasm endpoints.

<!-- /sites -->

## Cleanup and verification

Remove the gallery-specific extraction and string surgery. Retain the package integrity check and notices. Run [adapter tests](../../tests/hero_runtime_test.py), [frame isolation](../../tests/hero-frames.test.mjs), [GPU checks](../../tests/hero-gpu.mjs) and [shortcut tests](../../tests/shortcuts.test.mjs).
