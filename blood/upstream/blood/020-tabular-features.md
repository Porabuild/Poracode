# Honor equal-width numerals on registered desktop faces

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/tabular-features)`

Version `0.0.28` · Platforms macOS Metal (observed), Windows and Linux (audit needed) · Status API gap ([#13193](https://github.com/anomalyco/blood/issues/13193), related: [#2689](https://github.com/anomalyco/blood/issues/2689), [#330](https://github.com/anomalyco/blood/issues/330))

## Root cause

[`ui.Font.feature_bits`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/slab/slab.blood#L861) encodes tabular digits, currently documented for Android. [`measure_key_face`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/mac/metal_mac.m#L1485) masks away the feature bits. The native `with_tabular_digits` path is bound to the special mono face. A registered sans family keeps proportional advances in the measured and painted runs.

## Minimal repro

Register Geist Medium from a static 500 instance in slot `ui.FACE_USER`. Use the same slot with `explicit_face:true, size_pt:10.0, tabular_digits:true` for two right-aligned rows. Render `+6 −1` and `+6 −8`. Compare the first column with the corresponding CSS `font-variant-numeric: tabular-nums` reference. The 1 advance is 4.06 points instead of 6.12. The second file row in `kit-chrome/main` shifts by four device pixels at 2×.

## Proposed fix

Forward the feature bits through the platform text measurement, shape and paint APIs for every text run. On macOS apply the Core Text monospaced number selector to a copy of the requested face at its original size. Use the same descriptor for measured layout and atlas lookup. Key retained run and advance caches by slot, registration revision and features. Test mixed proportional and tabular runs on the same slot, then rebind it to a font without the feature and preserve natural fallback. Check DirectWrite and HarfBuzz against that test.

## Poracode workarounds

<!-- sites -->

- [`packages/shell_desktop/fonts.blood`](../../packages/shell_desktop/fonts.blood) — Register bundled tnum faces only for weights that actually use bundled files.
- [`packages/ui_app/appearance_theme.blood`](../../packages/ui_app/appearance_theme.blood) — Resolve identical registered slots in measurement and declaration binding.
- [`scripts/desktop_fonts.py`](../../scripts/desktop_fonts.py) — Stage the font's own tnum substitutions for native hosts that ignore feature bits.

<!-- /sites -->

## Cleanup and verification

Remove the extra generated font instances, registration offsets and mask bits, including capture registration. Restore direct feature forwarding for all faces. Run `python3 blood/scripts/visual_parity.py --scene kit-chrome --variant main --surface electron --guard-kit`, inspect both file statistics at 2× and compare the width of `111` with `888` at each bundled weight. Recheck a custom UI family, the terminal and font changes across two windows.
