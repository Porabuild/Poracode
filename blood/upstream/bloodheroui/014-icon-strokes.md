# Honor the authored Lucide stroke width

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/icon-strokes)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

The four vector entry points in [icon.blood](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/display/icon.blood#L63) use `2 * size / 24` for every symbol. The reference renderer uses explicit widths on the QR code, down arrows, checks, plus glyphs, link and crown.

## Minimal repro

At 24pt draw the Plus glyph at 1.5, 1.75, 2, 2.5, 3 and 4 units. Repeat at 12pt after rotating 90 degrees. Read each stroke's `end_w[2]` in the committed scene. Stock uses the same half-width for every glyph at a given size.

## Proposed fix

[014](014-icon-strokes.patch) appends an optional `stroke_width` to `hero_icon`, `hero_icon_rotated`, `paint_icon` and `paint_icon_rotated`. The default is 2. Invalid or nonpositive widths produce no stroke. Width is applied before rotation in the authored 24-unit coordinate space. Existing call sites retain their signatures.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/icon_controls.blood`](../../packages/ui_app/icon_controls.blood) — draw_lucide accepts the renderer stroke scale on native and Wasm.

<!-- /sites -->

## Cleanup and verification

Apply 014 then 015 to the pinned source. Copy [icon-repro.blood](icon-repro.blood) to `packages/components/icon_repro_tests.blood` and run `blood test --guard -k "icon proposal" -k Lucide`. Replace the built-in width branch in `draw_lucide` with the public overload. Keep only the supplemental icon decoder. Verify `kit-chrome/icons` at both backing scales.
