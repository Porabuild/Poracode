# Avoid a heap copy of the accessible button name on every frame

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/button-name)`

Version `0.2.0` · Platforms Blood Desktop and Wasm · Status allocation bug

## Root cause

[`button_with_target`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/buttons/button.blood#L164) infers an owned string when choosing between the label and the fallback. The label already outlives the immediate call to `button_box`. Long names enter `std.rt.str_clone_val_slow` on every redraw, including for icon-only pressables.

## Minimal repro

[The guard](button-name-repro.blood) warms the retained layout with one long localized name, checks the spoken label and invalidates the view under `@budget(max_heap_allocs:0)`. The original v0.2.0 call path tripped this budget in three separate composer redraw tests.

## Proposed fix

[The patch](024-button-name.patch) borrows the label as a `view str` in both the standard button and the close button. Keep the existing fallback and the declaration's text storage lifetime. No extra cache is required.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/button_controls.blood`](../../packages/ui_app/button_controls.blood) — Copy an icon-only accessible label straight into the retained control bytes.

<!-- /sites -->

## Cleanup and verification

Run `python3 blood/upstream/exercise_hero.py`. Once the pinned library passes, remove the icon-only label projection in `app_button`, forward the original name and keep the separate composite-control helper. Run `blood test --guard -k "composer menus on phone" -k "permission pickers" -k "custom-server row"` and verify the composer variant in all three layouts with both names and pointer actions.
