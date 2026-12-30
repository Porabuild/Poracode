#ifdef STATIC_LINK
#include "poraintl-static.h"
#else
#include "poraintl.h"
#endif
#include <assert.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void emit_u32(uint32_t v) {
    uint8_t b[4] = {
        (uint8_t)(v & 0xffu),
        (uint8_t)((v >> 8) & 0xffu),
        (uint8_t)((v >> 16) & 0xffu),
        (uint8_t)((v >> 24) & 0xffu),
    };
    assert(fwrite(b, 1, 4, stdout) == 4);
}

static void emit_bytes(const uint8_t *p, size_t n) {
    emit_u32((uint32_t)n);
    if (n > 0) assert(fwrite(p, 1, n, stdout) == n);
}

static void check_sentinel(const uint8_t *buf, size_t len) {
    for (size_t i = 0; i < len; i++) assert(buf[i] == 0x77);
}

int main(void) {
    (void)poraintl_rt_thread_enter();
    assert(poraintl_abi_version() == 1);
    assert(poraintl_arg_bytes() == sizeof(poraintl_FfiArg));
    assert(poraintl_run_bytes() == sizeof(poraintl_RichRun));

    const uint8_t bad_utf8[] = {0xf0, 0x80, 0x80, 0x80};
    const uint8_t bad_cat[] = {0x01, 0x02, 0x03, 0x04, 0x05};
    const uint8_t uk_po[] =
        "msgid \"\"\n"
        "msgstr \"\"\n"
        "\"Language: uk\\n\"\n\n"
        "msgid \"greeting\"\n"
        "msgstr \"Привіт, {name}!\"\n\n"
        "msgctxt \"git\"\n"
        "msgid \"files\"\n"
        "msgstr \"{count, plural, one {# файл} few {# файли} many {# файлів} other {# файлу}}\"\n\n"
        "msgid \"rich_tip\"\n"
        "msgstr \"<1/> Гілка <0>{branch}</0> готова\"\n";
    const uint8_t en_po[] =
        "msgid \"\"\n"
        "msgstr \"\"\n"
        "\"Language: en\\n\"\n\n"
        "msgid \"only_en\"\n"
        "msgstr \"Fallback '{branch}' has {count, plural, one {# item} other {# items}}\"\n";

    uint8_t uk_cat[4096], en_cat[4096], out[1024];
    poraintl_RichRun runs[32];
    memset(uk_cat, 0x77, sizeof uk_cat);
    memset(out, 0x77, sizeof out);
    memset(runs, 0x77, sizeof runs);

    /* Refusals without traps */
    assert(poraintl_compile_po(bad_utf8, sizeof bad_utf8, uk_cat, sizeof uk_cat) == 0);
    assert(poraintl_rt_last_trap_code() == 0);
    assert(poraintl_catalog_count(bad_cat, sizeof bad_cat) == 0);
    assert(poraintl_lookup(bad_cat, sizeof bad_cat, NULL, 0, (const uint8_t *)"a", 1, out, sizeof out) == 0);
    assert(poraintl_plural(bad_utf8, sizeof bad_utf8, 0, 1.0, 0) == 0xFFFFFFFFu);
    assert(poraintl_plural((const uint8_t *)"en", 2, 2, 1.0, 0) == 0xFFFFFFFFu);
    assert(poraintl_plural((const uint8_t *)"en", 2, 0, NAN, 0) == 0xFFFFFFFFu);
    assert(poraintl_plural((const uint8_t *)"en", 2, 0, INFINITY, 0) == 0xFFFFFFFFu);
    assert(poraintl_format((const uint8_t *)"en", 2, (const uint8_t *)"{unclosed", 9, NULL, 0, NULL, 0, out, sizeof out) == 0);
    assert(poraintl_format_rich((const uint8_t *)"en", 2, bad_utf8, sizeof bad_utf8, NULL, 0, NULL, 0, out, sizeof out, runs, 32) == 0);
    assert(poraintl_resolve_format(bad_cat, sizeof bad_cat, NULL, 0, (const uint8_t *)"en", 2, NULL, 0, (const uint8_t *)"x", 1, NULL, 0, NULL, 0, out, sizeof out) == 0);
    assert(poraintl_format_number((const uint8_t *)"en", 2, NAN, 0, 0, 2, out, sizeof out) == 0);
    assert(poraintl_format_number((const uint8_t *)"en", 2, 1.5, 9, 0, 2, out, sizeof out) == 0);
    assert(poraintl_format_number((const uint8_t *)"en", 2, 1.5, 0, 3, 1, out, sizeof out) == 0);
    assert(poraintl_canonical_locale(bad_utf8, sizeof bad_utf8, out, sizeof out) == 0);
    assert(poraintl_rt_last_trap_code() == 0);
    check_sentinel(uk_cat, sizeof uk_cat);
    check_sentinel(out, sizeof out);
    check_sentinel((const uint8_t *)runs, sizeof runs);

    /* Compile .po with short-buffer non-mutation check */
    const uint64_t uk_need = poraintl_compile_po(uk_po, sizeof(uk_po) - 1, NULL, 0);
    assert(uk_need > 32 && uk_need < sizeof uk_cat);
    assert(poraintl_compile_po(uk_po, sizeof(uk_po) - 1, uk_cat, (size_t)(uk_need - 1)) == uk_need);
    check_sentinel(uk_cat, sizeof uk_cat);
    assert(poraintl_compile_po(uk_po, sizeof(uk_po) - 1, uk_cat, (size_t)uk_need) == uk_need);
    assert(uk_cat[uk_need] == 0x77);
    assert(poraintl_catalog_count(uk_cat, (size_t)uk_need) == 3);
    emit_bytes(uk_cat, (size_t)uk_need);

    const uint64_t en_need = poraintl_compile_po(en_po, sizeof(en_po) - 1, en_cat, sizeof en_cat);
    assert(en_need > 32 && en_need < sizeof en_cat);
    assert(poraintl_catalog_count(en_cat, (size_t)en_need) == 1);

    /* Lookup with short-buffer non-mutation check */
    const uint8_t ctx_git[] = "git";
    const uint8_t id_files[] = "files";
    const uint64_t lk_need = poraintl_lookup(uk_cat, (size_t)uk_need, ctx_git, 3, id_files, 5, NULL, 0);
    assert(lk_need > 1);
    const size_t lk_len = (size_t)(lk_need - 1);
    assert(poraintl_lookup(uk_cat, (size_t)uk_need, ctx_git, 3, id_files, 5, out, lk_len - 1) == lk_need);
    check_sentinel(out, sizeof out);
    assert(poraintl_lookup(uk_cat, (size_t)uk_need, ctx_git, 3, id_files, 5, out, lk_len) == lk_need);
    assert(out[lk_len] == 0x77);
    emit_bytes(out, lk_len);

    /* Corrupted PINT value UTF-8 must be cleanly refused without trapping */
    {
        uint8_t corrupt_cat[4096];
        memcpy(corrupt_cat, en_cat, (size_t)en_need);
        corrupt_cat[en_need - 1] = 0xFF;
        assert(poraintl_lookup(corrupt_cat, (size_t)en_need, NULL, 0, (const uint8_t *)"only_en", 7, out, sizeof out) == 0);
        assert(poraintl_rt_last_trap_code() == 0);
    }

    /* Prepare FFI args: name="Poracode", count=23, branch="main" */
    const uint8_t pool[] = "namePoracodecountbranchmain";
    poraintl_FfiArg args[3];
    memset(args, 0, sizeof args);
    args[0].name_off = 0; args[0].name_len = 4; args[0].kind = 0; args[0].str_off = 4; args[0].str_len = 8;
    args[1].name_off = 12; args[1].name_len = 5; args[1].kind = 1; args[1].int_val = 23; args[1].float_val = 23.0;
    args[2].name_off = 17; args[2].name_len = 6; args[2].kind = 0; args[2].str_off = 23; args[2].str_len = 4;

    /* Format plain + short-buffer check */
    memset(out, 0x77, sizeof out);
    const uint8_t uk_loc[] = "uk";
    const uint8_t en_loc[] = "en";
    const uint8_t pat_greet[] = "Привіт, {name}!";
    const uint64_t fmt_need = poraintl_format(uk_loc, 2, pat_greet, sizeof(pat_greet) - 1, args, 3, pool, sizeof(pool) - 1, NULL, 0);
    assert(fmt_need > 1);
    const size_t fmt_len = (size_t)(fmt_need - 1);
    assert(poraintl_format(uk_loc, 2, pat_greet, sizeof(pat_greet) - 1, args, 3, pool, sizeof(pool) - 1, out, fmt_len - 1) == fmt_need);
    check_sentinel(out, sizeof out);
    assert(poraintl_format(uk_loc, 2, pat_greet, sizeof(pat_greet) - 1, args, 3, pool, sizeof(pool) - 1, out, fmt_len) == fmt_need);
    assert(out[fmt_len] == 0x77);
    emit_bytes(out, fmt_len);

    /* Resolve + format across primary (uk) -> fallback (en) -> id */
    const uint8_t id_only_en[] = "only_en";
    memset(out, 0x77, sizeof out);
    const uint64_t rf1 = poraintl_resolve_format(uk_cat, (size_t)uk_need, en_cat, (size_t)en_need, uk_loc, 2, ctx_git, 3, id_files, 5, args, 3, pool, sizeof(pool) - 1, out, sizeof out);
    assert(rf1 > 1);
    emit_bytes(out, (size_t)(rf1 - 1));

    memset(out, 0x77, sizeof out);
    const uint64_t rf2_need = poraintl_resolve_format(uk_cat, (size_t)uk_need, en_cat, (size_t)en_need, en_loc, 2, NULL, 0, id_only_en, 7, args, 3, pool, sizeof(pool) - 1, NULL, 0);
    assert(rf2_need > 1);
    assert(poraintl_resolve_format(uk_cat, (size_t)uk_need, en_cat, (size_t)en_need, en_loc, 2, NULL, 0, id_only_en, 7, args, 3, pool, sizeof(pool) - 1, out, (size_t)(rf2_need - 2)) == rf2_need);
    check_sentinel(out, sizeof out);
    assert(poraintl_resolve_format(uk_cat, (size_t)uk_need, en_cat, (size_t)en_need, en_loc, 2, NULL, 0, id_only_en, 7, args, 3, pool, sizeof(pool) - 1, out, (size_t)(rf2_need - 1)) == rf2_need);
    emit_bytes(out, (size_t)(rf2_need - 1));

    /* Format rich with both short text_out and short runs_out checks */
    const uint8_t pat_rich[] = "<1/> Гілка <0>{branch}</0> готова";
    memset(out, 0x77, sizeof out);
    memset(runs, 0x77, sizeof runs);
    const uint64_t rich_need = poraintl_format_rich(uk_loc, 2, pat_rich, sizeof(pat_rich) - 1, args, 3, pool, sizeof(pool) - 1, NULL, 0, NULL, 0);
    const size_t rich_runs = (size_t)((rich_need >> 32) - 1);
    const size_t rich_text = (size_t)(uint32_t)rich_need;
    assert(rich_need && rich_runs >= 2 && rich_text > 0);
    assert(poraintl_format_rich(uk_loc, 2, pat_rich, sizeof(pat_rich) - 1, args, 3, pool, sizeof(pool) - 1, out, rich_text - 1, runs, rich_runs) == rich_need);
    assert(poraintl_format_rich(uk_loc, 2, pat_rich, sizeof(pat_rich) - 1, args, 3, pool, sizeof(pool) - 1, out, rich_text, runs, rich_runs - 1) == rich_need);
    check_sentinel(out, sizeof out);
    check_sentinel((const uint8_t *)runs, sizeof runs);
    assert(poraintl_format_rich(uk_loc, 2, pat_rich, sizeof(pat_rich) - 1, args, 3, pool, sizeof(pool) - 1, out, rich_text, runs, rich_runs) == rich_need);
    assert(out[rich_text] == 0x77);
    emit_bytes(out, rich_text);
    emit_bytes((const uint8_t *)runs, rich_runs * sizeof(poraintl_RichRun));

    /* Plurals */
    emit_u32(poraintl_plural(en_loc, 2, 0, 1.0, 0));
    emit_u32(poraintl_plural(en_loc, 2, 1, 2.0, 0));
    emit_u32(poraintl_plural(en_loc, 2, 1, 3.0, 0));
    emit_u32(poraintl_plural(uk_loc, 2, 0, 21.0, 0));
    emit_u32(poraintl_plural(uk_loc, 2, 0, 23.0, 0));
    emit_u32(poraintl_plural(uk_loc, 2, 0, 25.0, 0));
    emit_u32(poraintl_plural((const uint8_t *)"ja", 2, 0, 1.0, 0));

    /* Numbers with short-buffer check */
    memset(out, 0x77, sizeof out);
    const uint64_t n1 = poraintl_format_number(en_loc, 2, 12345.67, 0, 2, 2, NULL, 0);
    assert(n1 > 1);
    assert(poraintl_format_number(en_loc, 2, 12345.67, 0, 2, 2, out, (size_t)(n1 - 2)) == n1);
    check_sentinel(out, sizeof out);
    assert(poraintl_format_number(en_loc, 2, 12345.67, 0, 2, 2, out, (size_t)(n1 - 1)) == n1);
    emit_bytes(out, (size_t)(n1 - 1));

    const uint64_t n2 = poraintl_format_number((const uint8_t *)"de", 2, 0.425, 2, 0, 1, out, sizeof out);
    assert(n2 > 1);
    emit_bytes(out, (size_t)(n2 - 1));

    const uint64_t n3 = poraintl_format_number(en_loc, 2, 1500000.0, 3, 0, 1, out, sizeof out);
    assert(n3 > 1);
    emit_bytes(out, (size_t)(n3 - 1));

    /* Canonical locale with short-buffer check */
    const uint8_t raw_loc[] = "zh_hans_cn";
    memset(out, 0x77, sizeof out);
    const uint64_t cl_need = poraintl_canonical_locale(raw_loc, sizeof(raw_loc) - 1, NULL, 0);
    assert(cl_need > 1);
    assert(poraintl_canonical_locale(raw_loc, sizeof(raw_loc) - 1, out, (size_t)(cl_need - 2)) == cl_need);
    check_sentinel(out, sizeof out);
    assert(poraintl_canonical_locale(raw_loc, sizeof(raw_loc) - 1, out, (size_t)(cl_need - 1)) == cl_need);
    emit_bytes(out, (size_t)(cl_need - 1));

    /* Zero-alloc hot path across 256 iterations */
    const uint64_t allocs_before = poraintl_allocs();
    for (int i = 0; i < 256; i++) {
        assert(poraintl_lookup(uk_cat, (size_t)uk_need, ctx_git, 3, id_files, 5, out, sizeof out) == lk_need);
        assert(poraintl_plural(uk_loc, 2, 0, (double)i, 0) <= 5);
        assert(poraintl_format(uk_loc, 2, pat_greet, sizeof(pat_greet) - 1, args, 3, pool, sizeof(pool) - 1, out, sizeof out) == fmt_need);
        assert(poraintl_format_rich(uk_loc, 2, pat_rich, sizeof(pat_rich) - 1, args, 3, pool, sizeof(pool) - 1, out, sizeof out, runs, 32) == rich_need);
        assert(poraintl_resolve_format(uk_cat, (size_t)uk_need, en_cat, (size_t)en_need, uk_loc, 2, ctx_git, 3, id_files, 5, args, 3, pool, sizeof(pool) - 1, out, sizeof out) == rf1);
        assert(poraintl_format_number(en_loc, 2, 12345.67, 0, 2, 2, out, sizeof out) == n1);
        assert(poraintl_canonical_locale(raw_loc, sizeof(raw_loc) - 1, out, sizeof out) == cl_need);
    }
    assert(poraintl_allocs() == allocs_before);
    assert(poraintl_rt_last_trap_code() == 0);

    poraintl_rt_thread_leave();
    return 0;
}
