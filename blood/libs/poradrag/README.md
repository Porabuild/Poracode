# poradrag

A portable Blood library for sortable lists, drop targets and resizable panes. Build the capability-free `poradrag` engine on its own or add `poradrag.ui` for an interactive Blood UI and HeroUI separator.

## Data flow

Give each item and group a stable, unique ID. Evaluate pointer distance, touch hold or keyboard activation before starting a `DragSession`. Pass the current generation to preview, confirm and cancel. A generation mismatch leaves the session unchanged. Reconcile with the owner before starting a new gesture.

`resolve_target` checks candidate clips and allowed source kinds. Containment wins, followed by intersection and nearest visible edge. Pass `Proximity.Center` for a nearest-center fallback on anchor-based lists. Within a stage, explicit priority wins. Ties use overlap where applicable, distance, clipped area and input order. Disabled sources and destinations are excluded. `keyboard_displace` follows the configured axis and skips locked items.

```blood
let board:Vec<poradrag.SortableGroup>=[
    poradrag.SortableGroup.from_ids("queue",["one","two","three"])
]
let drag=poradrag.DragSession.new(1,"one",board)
let intent=poradrag.MoveIntent.item("two",.After)
let proposed=drag.preview(1,intent,poradrag.ReorderRules {})
let result=drag.confirm(1,intent,poradrag.ReorderRules {})
```

For a flat list of unique IDs, `reorder_ids(mut ids, source, target, side)` moves in place and returns whether the order changed. `relative_index(count, source, target, side)` returns a final zero-based index for custom row types. Missing or adjacent no-op placements leave the input untouched. Neither path allocates.

An explicit index describes the final position after removal. A valid hovered item takes precedence over fallback indices. `apply_move` checks duplicate IDs and returns a fresh order. Retain the mounted view order independently of temporary previews.

For release-based lists, attach `poradrag.ui.on_sortable` to a row or button. Record the first move as an activation and keep that flag until release or cancellation. On release, test the saved activation or `poradrag.ui.crossed` to distinguish a quick click from an out-and-back drag. Use the core pointer sample API directly for touch holds.

## Split panes

Keep one `Split` per group. `Split.new` accepts a policy and an optional stored percentage. Pass a signed pixel delta from the original press, plus the current group extent, to `Split.apply`. Preview changes update `percent`. Save only a returned `Some`. The owner chooses persistence and lifetime.

```blood
let split=poradrag.Split.new(poradrag.SplitPolicy {axis:.Vertical,minimum:20.0})
let _=split.apply(.Start)
let _=split.apply(.Drag {delta:40.0,extent:400.0})
let stored=split.apply(.Finish)
assert stored==.Some(60.0)
```

`poradrag.ui.splitter` renders one range owner. Give it a localized label, spoken value, full movement span and a callback that wraps `SplitEvent` in your application message. Arrow keys move along the configured axis. Home and End reach the limits. Escape cancels a preview. `Grip.commit_on_cancel` selects whether a platform pointer cancellation should persist its last value.

Run `blood test --guard poradrag` and `blood test --guard poradrag.ui` from a workspace containing `core` and `ui`. The tests own their data, including the interaction harness and large reorder examples.

## ABI

Version 1 exposes `poradrag_abi_version`, `poradrag_split` and `poradrag_reorder`. The split preview accepts start percent, signed delta, extent, minimum and an inversion flag (0 or 1). The reorder operation takes distinct UTF-8 IDs separated and terminated by NUL, zero-based source and final indices and a disjoint caller-owned output buffer. It accepts up to 4096 items of 1–4096 bytes each and 65536 bytes in total. Invalid input returns zero. A short buffer is untouched and the required byte count is returned.

Run the example on macOS with Blood 0.0.25, a C compiler and Node. Use a `.so` suffix for the shared object on Linux.

```sh
out="$(mktemp -d)"
blood build poradrag --emit cdylib --emit-header "$out/poradrag.h" -o "$out/libporadrag.dylib"
blood build poradrag --emit staticlib --emit-header "$out/poradrag-static.h" -o "$out/libporadrag.a"
blood build poradrag --target wasm32-unknown-unknown --emit cdylib -o "$out/poradrag.wasm"
node libs/poradrag/abi.mjs "$out"
```
