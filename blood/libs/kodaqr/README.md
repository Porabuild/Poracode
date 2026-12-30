# kodaqr

kodaqr reads and writes QR Code Model 2 text symbols. Add `"libs/kodaqr/*"` to the workspace members. Reference `Dep { name: "kodaqr" }` for the portable engine or `Dep { name: "kodaqr.ui" }` for the BloodHeroUI 0.2.0 widget.

```blood
let code = kodaqr.encode("https://example.test/guide", .M)?
let value = kodaqr.decode(code.side, code.cells)?
let shown = kodaqr.ui.symbol(mut v, "code", "Open guide", code, kodaqr.ui.Size {side:224.0})
```

The core requires no capabilities. Encoding uses a UTF-8 byte segment and ECI 26 for non-ASCII text. Decoding also supports numeric and alphanumeric segments, rotated and mirrored grids, and correctable damage. Unsupported modes and invalid text fail explicitly. The grid contains one byte per module in row-major order, with 1 for dark and 0 for light. The widget adds a [four-module quiet zone](https://www.qrcode.com/en/howto/code.html) and returns false if the symbol cannot fit at an integral scale. Give it a descriptive accessible label.

Use `detect` for up to four sampled matrices, or `scan` to decode the first valid text in an opaque RGBA8 frame. Supply tightly packed top-down rows. The scanner accepts up to 16,777,216 pixels, with at most 16,384 on either axis. Composite transparent pixels over a light background before scanning. The caller owns camera authorization, resizing, file decoding and the interpretation of returned text.

## Native and WebAssembly

Run from the workspace with Blood 0.0.25.

```sh
blood test --guard libs/kodaqr/core/*_tests.blood libs/kodaqr/ui/*_tests.blood
blood build kodaqr --emit cdylib --emit-header /tmp/kodaqr.h -o /tmp/libkodaqr.dylib
blood build kodaqr --emit staticlib --emit-header /tmp/kodaqr-static.h -o /tmp/libkodaqr.a
blood build kodaqr --target wasm32-unknown-unknown --emit cdylib -o /tmp/kodaqr.wasm
node libs/kodaqr/abi.mjs /tmp
```

ABI version 1 uses caller-owned, non-overlapping byte buffers. `kodaqr_encode` returns the side in modules, or zero on failure. Levels 0 through 3 select L, M, Q and H. Allocate side squared bytes. `kodaqr_decode` and `kodaqr_scan` return a UTF-8 byte count or `UINT32_MAX` on failure. A short destination is untouched, so it can be used to query the size. No call retains a buffer or appends a terminator.

`abi.mjs` checks zero-import WebAssembly parity and compiles `abi.c` against both the static and dynamic libraries (`kodaqr_encode`, `kodaqr_decode`, and `kodaqr_scan` at every error correction level). The minimal C smoke test in `tests/interop.c` remains available for standalone static builds.
