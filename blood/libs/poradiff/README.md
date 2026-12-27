# poradiff

A code and diff viewer for Blood 0.0.23. The [Pierre Diffs API](https://diffs.com/docs) inspired the layout, annotation and review model. Blood's diff and syntax packages supply line edits, patch parsing and lexing. The core has no UI, storage or network capabilities.

## Using the packages

Add `"libs/poradiff/*"` to the workspace members. Reference `Dep { name: "poradiff" }` from a logic package and `Dep { name: "poradiff.ui" }` from a Blood UI package. The adapter uses BloodHeroUI 0.1.6. Both can run on native platforms and WebAssembly.

```blood
let patch = poradiff.FileDiff.from_files("index.ts", before, after)?
let source = poradiff.FileDiff.code("readme.md", text)?
let viewer = poradiff.CodeView.new([
    poradiff.CodeItem {key:"patch", version:1, file:move patch}
    poradiff.CodeItem {key:"readme", version:1, file:move source, plain:true}
])?
viewer.set_layout(.Split)
```

- `FileDiff.from_patch` reads one unified patch and preserves the exact patch text. A partial patch cannot disclose omitted lines. Call `hydrate` with its revision and the matching sources before expansion. A mismatched result leaves the previous view intact.
- `set_line_diff_type` accepts `.WordAlt`, `.Word`, `.Char` or `.None`. Highlight ranges use half-open UTF-8 byte offsets within the source line. Line numbers start at one. File, row and gap indices start at zero.
- `CodeView` accepts one or many files. Give every item a stable key and increase its version when replacing a file. Scroll positions, selections and annotations use file coordinates across layout changes. `expand_hunk` reveals context from either edge and `expand_unchanged` reveals all context.
- `poradiff.ui.code_view` renders only the visible rows. Supply the available width, height, scroll position, metrics, localized labels, theme, event callback and a slot for `LineAnnotation<T>` or `DiffLineAnnotation<T>` metadata. The caller handles scroll, range selection, expansion and mutations. `ui/viewport_tests.blood` is a runnable example with both themes and custom review notes.
- `UnresolvedFile.parse` identifies conflicts. Use the current generation to resolve the current side, incoming side or both. Inspect the result before saving. `EditStateManager` optionally retains undo, redo, cursor, selection and scroll state per file. Use its bounded inactive cache and per-session stamps to reject stale callbacks.

## Verification and foreign callers

From the workspace root with a private external `BLOOD_DB`, run the following commands.

```sh
blood pkg lock
blood load .
blood check
blood lint
blood test --guard libs/poradiff/core libs/poradiff/ui
blood build poradiff --emit cdylib --emit-header /tmp/poradiff.h -o /tmp/libporadiff.dylib
blood build poradiff --emit staticlib --emit-header /tmp/poradiff-static.h -o /tmp/libporadiff.a
blood build poradiff --target wasm32-unknown-unknown --emit cdylib -o /tmp/poradiff.wasm
node libs/poradiff/abi.mjs /tmp
```

The last command checks a real macOS C caller using each library against the same Wasm viewport, UTF-8 ranges and buffer bounds.

The inline viewport accepts an optional variable-height `InlineSlot`. Pass `before` in viewport-relative source rows and supply a matching-height panel. Set `reveal` while opening the panel to bring it and its source line into view. The window calculations remain constant time. See `core/inline_slot_tests.blood` for scroll boundaries.

The version 1 C ABI takes borrowed pointer and length pairs. `poradiff_stat` and `poradiff_patch_rows` return deletion and addition counts in the upper and lower halves of a 64-bit result. The all-ones value indicates a size rejection. `poradiff_rows` returns the number of bytes required for a UTF-8 JSON viewport. Query with an empty output, then pass a disjoint buffer of at least the returned size. A zero result rejects invalid inputs. Inspect the thread trap record on failure. See `core/rows_api.blood` for option bits and bounds.
