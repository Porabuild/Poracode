# Poraintl

Zero-dependency internationalization (i18n) for Blood 0.0.30, C11, and
import-free WebAssembly. Apache-2.0. The portable `poraintl` core has
`caps: []` and zero external package dependencies. It compiles GNU gettext /
Lingui `.po` files into a flat binary catalog (`PINT` v1), canonicalizes
BCP-47 locale tags, evaluates CLDR cardinal and ordinal plural rules,
formats ICU MessageFormat patterns (plain and rich inline-tag mode), and
formats locale-aware numbers with zero heap allocations on every hot path.
Blood UI rich-message rendering lives in the optional `poraintl.ui` package.

## Blood

Include the core as `Dep { name: "poraintl" }` in the same workspace, or
reference the core path by Git tag. A Blood UI consumer can include
`Dep { name: "poraintl.ui" }` as well.

```blood
let .Some(blob) = poraintl.compile_po(po_bytes) else { return }
let pattern = poraintl.resolve_message(blob.view_of(), b"", b"git", b"files")
let args = [poraintl.Arg { name: "count", value: .Int(23) }]
let out = Vec.filled(256, 0u8)
let .Some(n) = poraintl.format_icu_into("uk", pattern, args, mut out) else { return }
let text = std.text.from_utf8_slice(out[0..n]) catch { std.Malformed { .. } => return }
```

### Core capabilities

- **`.po` parser & PINT v1 binary catalog:** Parses UTF-8 gettext/Lingui `.po`
  catalogs (with BOM stripping, CRLF/LF normalization, `msgctxt`, `msgid`,
  `msgstr`, `msgid_plural` / `msgstr[N]`, multiline string continuations,
  C escape sequences, and header metadata). Compiles entries into a flat,
  sorted, little-endian binary blob (`PINT` v1):
  - 32-byte header (`magic = 0x50494E54`, `version = 1`, `flags`,
    `entry_count`, `locale_off`, `locale_len`, `index_off`, `pool_off`)
  - Sorted 32-byte entry slots (`hash` FNV-1a 64-bit of `ctx + 0x1F + id`,
    `ctx_off`, `ctx_len`, `id_off`, `id_len`, `val_off`, `val_len`)
  - Contiguous UTF-8 string pool
  - `catalog_lookup` and `resolve_message` perform O(log N) binary search
    with **zero heap allocations**.
- **BCP-47 locale engine & CLDR plurals:** Canonicalizes raw tags (`zh_hans_cn`
  -> `zh-Hans-CN`, `pt_br` -> `pt-BR`), builds BCP-47 fallback chains, and
  evaluates CLDR cardinal and ordinal rules across all 13 Poracode locales
  (`de`, `en`, `es`, `fr`, `ja`, `ko`, `pl`, `pt-BR`, `ru`, `tr`, `uk`, `vi`,
  `zh-CN`) plus `zh-TW` and major CLDR families (`ar`, `cs`, `sk`, `lt`, `lv`,
  `sl`, `ro`, `he`, `cy`, `ga`, `it`, `nl`, `sv`, `da`, `nb`, `fi`, `hu`,
  `id`, `th`).
- **ICU MessageFormat & rich inline tags:** Supports `DOUBLE_OPTIONAL`
  apostrophe quoting (`'{branch}'`, `''`, contractions like `can't`),
  simple `{arg}` interpolation, `{n, plural, [offset:N] ...}`,
  `{n, selectordinal, [offset:N] ...}`, `{k, select, ...}`, inline
  `{n, number[, decimal|integer|percent|compact|compact-short]}`, `#`
  substitution inside plurals, and nesting up to `MAX_ICU_DEPTH` (16).
  - **Plain mode** (`format_icu_into`) preserves `<0>...</0>` literally.
  - **Rich mode** (`format_icu_rich_into`) strips matched inline tag
    delimiters (`<0>...</0>`, `<1/>`, `<bold>...</bold>`) while keeping
    unmatched literal angle brackets (`a < b`, `<objective>`) intact, and
    emits flat UTF-8 text plus structured `RichRun` spans.
- **Locale-aware numbers:** Formats decimal, integer, percent, and compact
  short numbers directly into caller-owned buffers with locale-specific
  grouping (`min_group_digits = 2` for `es`/`pl`, NBSP/NNBSP separators,
  locale percent affix/spacing) and zero heap allocations.

### Safety limits

| Budget              |  Limit |
| ------------------- | -----: |
| `.po` input         | 16 MiB |
| ICU message pattern | 64 KiB |
| ICU nesting depth   |     16 |
| Arguments per call  |     64 |
| Rich runs per call  |    256 |

Malformed UTF-8, invalid catalogs, unbalanced braces, missing `other`
branches, out-of-range enum arguments, and non-finite numbers (`NaN`,
`Infinity`) return clean refusals without trapping. Short caller output
buffers never mutate caller memory and still report the exact required size.

## Blood UI (`poraintl.ui`)

Prepare localized strings once with `poraintl.ui.prepare_plain(text, theme)`
or `poraintl.ui.prepare_rich(locale, pattern, args, theme, tag_style)` (or
reuse scratch memory via `poraintl.ui.RichBuffer`). Render into any Blood
0.0.30 `ui.View<Msg>` with `poraintl.ui.message(mut v, key, msg, on_link, on_slot)`:

- Maps inline tags via `TagStyle` (`Plain`, `Bold`, `Italic`, `Code`,
  `Link(u64)`, `Custom(u32)`).
- Renders `.Code` spans as styled rounded pills, `.Link(id)` spans with
  pointer click and keyboard `Enter` handlers, and self-closing tags
  (`<0/>`) or `.Custom(id)` tags via the `on_slot` callback (falling back to
  plain text when `on_slot` returns `false` on a non-empty `.Custom` span).
- Guarded by `@budget(max_heap_allocs: 0)` repeated-frame replay tests in
  [ui/view_tests.blood](ui/view_tests.blood).

## Native and Wasm ABI v1

Check `poraintl_abi_version() == 1`. Register each native calling thread
with `poraintl_rt_thread_enter` and leave it with `poraintl_rt_thread_leave`.
Inspect `poraintl_rt_last_trap_code()` immediately after refusals (always `0`
for clean refusals). In WebAssembly, instantiate `poraintl.wasm` with zero
imports, call `__wasm_call_ctors()` once if exported, and allocate 16-byte
aligned buffers with `blood_alloc(n, 16)` / `blood_free(ptr, n)`.

| Symbol                                                                             | Return convention                                            |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `poraintl_abi_version()`                                                           | `u32` (`1`)                                                  |
| `poraintl_allocs()`                                                                | `u64` cumulative Blood heap allocation counter               |
| `poraintl_arg_bytes()`                                                             | `u32` (`sizeof(poraintl_FfiArg)` = 40)                       |
| `poraintl_run_bytes()`                                                             | `u32` (`sizeof(poraintl_RichRun)` = 32)                      |
| `poraintl_compile_po(po, out)`                                                     | `0` on error, else required bytes (no write on short `out`)  |
| `poraintl_catalog_count(catalog)`                                                  | `u32` entry count (`0` on invalid catalog)                   |
| `poraintl_lookup(catalog, ctx, id, out)`                                           | `0` if missing/invalid, else `required_bytes + 1`            |
| `poraintl_plural(locale, ordinal, n, frac_digits)`                                 | `0..=5` (`zero..other`), or `0xFFFFFFFF` on refusal          |
| `poraintl_format(locale, pattern, args, arg_pool, out)`                            | `0` on refusal, else `required_bytes + 1`                    |
| `poraintl_format_rich(locale, pattern, args, arg_pool, text_out, runs_out)`        | `0` on refusal, else `((run_count + 1) << 32) \| text_bytes` |
| `poraintl_resolve_format(primary, fallback, locale, ctx, id, args, arg_pool, out)` | `0` on refusal, else `required_bytes + 1`                    |
| `poraintl_format_number(locale, value, style, min_frac, max_frac, out)`            | `0` on refusal, else `required_bytes + 1`                    |
| `poraintl_canonical_locale(raw, out)`                                              | `0` on refusal, else `required_bytes + 1`                    |

ABI parameter bounds and struct layouts (`@repr(C)`):

- `poraintl_plural`: `ordinal` is `0` (cardinal) or `1` (ordinal); `frac_digits`
  is `0..=18`; `n` must be finite.
- `poraintl_format_number`: `style` is `0` (decimal), `1` (integer), `2`
  (percent), or `3` (compact short); `0 <= min_frac <= max_frac <= 15`.
- `poraintl_FfiArg` (40 bytes): `{ name_off: u32, name_len: u32, kind: u32, flags: u32, str_off: u32, str_len: u32, int_val: i64, float_val: f64 }`
  where `kind` is `0` (string), `1` (int), or `2` (float).
- `poraintl_RichRun` (32 bytes): `{ kind: u32, tag_id: u32, tag_off: u32, tag_len: u32, start: u32, end: u32, depth: u32, parent: u32 }`
  where `kind` is `0` (text), `1` (tag span), or `2` (self-closing) and
  `NO_TAG_ID = 0xFFFFFFFF`.

See [abi.c](abi.c) for both generated C11 headers (`poraintl.h` and
`poraintl-static.h`) and [abi.mjs](abi.mjs) for the import-free Wasm harness
and byte-for-byte Static C / Dynamic C / Wasm parity verification.

## Benchmarks

Recorded on Apple Silicon (macOS, Blood `0.0.28`, Node 26, real 5,509-entry
Poracode `en`/`uk` `.po` catalogs vs `@lingui/format-po` + precompiled
`@lingui/core` + `Intl.NumberFormat`):

| Workload                        | Native C median | Wasm median | JS median | Blood hot allocs |
| ------------------------------- | --------------: | ----------: | --------: | ---------------: |
| `compile_po_en` (5,509 entries) |         1.79 ms |     2.56 ms |  15.32 ms |           10,266 |
| `compile_po_uk` (5,509 entries) |         2.31 ms |     2.69 ms |  15.88 ms |           12,372 |
| `lookup` (`msgctxt`+`msgid`)    |           83 ns |      291 ns |     42 ns |                0 |
| `format_plain`                  |          375 ns |    1,167 ns |    666 ns |                0 |
| `format_plural_uk`              |        1,167 ns |    2,458 ns |  1,500 ns |                0 |
| `format_rich`                   |          583 ns |    1,625 ns |  1,333 ns |                0 |
| `resolve_format` (`uk->en`)     |        1,250 ns |    2,291 ns |  1,375 ns |                0 |
| `format_number` (`uk`)          |           42 ns |      125 ns |    292 ns |                0 |

## Reproduce

Requires Blood 0.0.30, a C11 compiler (`cc`), `wasm-ld`, and Node 26+. The
Blood packages and ABI test have zero JS dependencies; `differential.mjs`
and `benchmarks/run.mjs` optionally compare against `@lingui/format-po`,
`@lingui/core`, and `@lingui/message-utils` when present in the repository
(otherwise running standalone `Intl.PluralRules` / `Intl.NumberFormat` and
Native/Wasm checks).

```sh
out=$(mktemp -d)
export PATH="$HOME/.blood/toolchains/v0.0.30:$PATH"
export BLOOD_DB="$out/store" BLOOD_CACHE_DIR="$out/cache" BLOOD_PKG_CACHE="$out/pkg"
sh build.sh "$out"
blood check
blood lint
blood test --guard
blood test --fuzz 256 -k 'tape-driven ICU'
node abi.mjs "$out"
node differential.mjs "$out"
node benchmarks/run.mjs "$out"
```
