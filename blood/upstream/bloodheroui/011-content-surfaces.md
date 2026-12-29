# Compact inline feedback and framed empty content

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/content-surfaces)`

Version `0.2.0` · Platforms Desktop and Wasm · Status API gap

## Root cause

[`packages/components/display/status.blood`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/display/status.blood) always reserves a 24pt indicator, elevated surface and trailing action slot in `alert_with_action`. An empty placeholder with an icon gets a square 40pt background. `empty_state` reserves an actions row even when the callback is empty. The caller cannot supply separate horizontal and vertical padding, a bare icon, a dashed frame or an explicit text pitch.

## Minimal repro

Render `hero.alert` with a single line, no icon or dismiss action. Inspect `indicator` and the height. Then call `hero.empty_state` with a folder icon, title, description and empty action. Inspect `visual`, `actions` and the final vertical gap. A compact, iconless alert with one 20pt line and 6pt vertical padding should measure 32pt. A 24pt folder without a backplate should occupy exactly 24pt and end after the last visible text line plus its inset.

## Proposed fix

[The patch](011-content-surfaces.patch) adds opt-in inline feedback and an empty layout with a background slot. Both borrow translated strings during drawing. The original APIs keep their default presentation. Allow a semantic alert or status role on the outer node when the toolkit exposes both live-region policies.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/empty_states.blood`](../../packages/ui_app/empty_states.blood) — empty_state preserves measured line heights, icon spacing and the optional dashed frame.
- [`packages/ui_app/inline_alerts.blood`](../../packages/ui_app/inline_alerts.blood) — alert_content keeps the four authored status tones and puts optional actions below the message.

<!-- /sites -->

## Cleanup and verification

In a disposable checkout of the pinned revision apply the patch, copy [content-repro.blood](content-repro.blood) to `packages/components/content_repro_tests.blood` and run `blood load . && blood check && blood lint && blood test --guard -k "content proposal"`. Switch the two layout bodies to the upstream slots while keeping the generated CSS roles. Remove the local layout logic after `python3 blood/scripts/visual_parity.py --scene kit-surfaces --guard-kit`, the wide-frame stroke test and the allocation guard for the Crews page pass.
