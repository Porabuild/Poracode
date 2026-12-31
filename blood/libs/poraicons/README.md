# poraicons

Resolve file and folder names against a theme and draw the selected artwork at the current display scale. Neither package opens files or makes network calls.

## Core

`poraicons.Catalog.parse(text)` builds a bounded lookup index for exact names, compound extensions, final extensions, language fallback and folder names. Keys use simple Unicode lowercase matching. File and folder defaults are distinct. All five lookup sections must be present, even when empty. Use `catalog.entry_icon(name, directory)` with a basename. The returned id borrows the catalog.

`poraicons.Atlas.parse(bytes)` decodes a complete theme pack with Blood's `image` package. `atlas.path(path, directory)` accepts either path separator. `atlas.entry(name, directory)` accepts an entry name. `atlas.find(id)` returns a cell index or `.None`. `atlas.pixel` and `atlas.sample` return straight RGBA8 packed as RRGGBBAA. Sampling filters in premultiplied space and keeps neighboring cells isolated.

Version 1 packs start with four NUL-terminated UTF-8 fields followed by a PNG.

1. The magic string is `PORAICONS/1`.
2. The square cell size is an unsigned decimal between 1 and 256.
3. The catalog uses `key<TAB>value` rows. The `[defaults]` section has `file` and `folder`. The lookup sections are `[file_names]`, `[file_extensions]`, `[folder_names]`, `[language_ids]` and `[ext_languages]`. Only the last one maps to language ids. The others map to icon ids.
4. Newline-separated icon ids identify cells in row-major order. Only the last row may have padding.

The pack limit is 8 MiB, with up to 4,096 named cells, 4,194,304 decoded pixels and 8,192 rows per lookup table. Only the catalog and atlas data are required for use outside a Blood view. Use a platform adapter to transport bytes and retain the decoded atlas.

## Blood UI

Depend on `poraicons.ui` and `poraicons`. The surrounding action owns picking, focus and accessibility. An opaque background is optional. The memoized drawing is invalidated on a new pack, cell, side, scale grid or background.

```blood
let cell=atlas.path("docs/guide.md",false)
let painted=poraicons.ui.icon(mut v,"file",atlas,cell,16.0,scale)
```

Run `blood test --guard poraicons` and `blood test --guard poraicons.ui` in the workspace. The tests construct their own packs from small PNGs. The library includes no theme files.

## C and WebAssembly

The version 1 ABI uses borrowed pointer/length pairs and disjoint, caller-owned output buffers. A zero return signals a rejected request. A nonzero return is the required output byte count. Passing a shorter buffer leaves every byte untouched.

- `poraicons_resolve` accepts a UTF-8 catalog, UTF-8 path and 0 (file) or 1 (directory). It returns the icon id without a terminator.
- `poraicons_raster` accepts a complete binary pack, a batch of paths and an output side of 1–512 pixels. Prefix each UTF-8 path with `F` or `D` and terminate each record with NUL. For example, `Fsrc/example.txt\0Ddocs\0` requests two cells. The output concatenates square top-down RGBA8 cells in request order. Batching decodes the atlas once, retains no pointers and caps a request at 1 MiB, 16,384 entries and 16,777,216 source or destination pixels using the larger cell dimension.

From a Blood workspace on macOS, use a temporary output directory. On Linux change the shared library extension to `.so`.

```sh
out="$(mktemp -d)"
blood build poraicons --emit cdylib --emit-header "$out/poraicons.h" -o "$out/libporaicons.dylib"
blood build poraicons --emit staticlib --emit-header "$out/poraicons-static.h" -o "$out/libporaicons.a"
blood build poraicons --target wasm32-unknown-unknown --emit cdylib -o "$out/poraicons.wasm"
node libs/poraicons/abi.mjs "$out"
```

The example checks both generated C headers and the standalone Wasm exports against an in-memory PNG, Unicode filenames, malformed input, a short buffer and the expected RGBA bytes.
