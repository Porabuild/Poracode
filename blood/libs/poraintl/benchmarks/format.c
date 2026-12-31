#define _POSIX_C_SOURCE 200809L
#include "poraintl-static.h"
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifdef __APPLE__
#include <mach/mach_time.h>
#endif

enum { MAX_PO = 4 * 1024 * 1024, MAX_OUT = 65536, MAX_RUNS = 256, SAMPLES = 501 };

static uint8_t en_po[MAX_PO], uk_po[MAX_PO];
static uint8_t en_cat[MAX_PO], uk_cat[MAX_PO];
static uint8_t out_buf[MAX_OUT];
static poraintl_RichRun runs_buf[MAX_RUNS];
static double samples[SAMPLES];

static double ns(void) {
#ifdef __APPLE__
    static mach_timebase_info_data_t rate;
    if (!rate.denom) assert(mach_timebase_info(&rate) == 0);
    return (double)mach_absolute_time() * rate.numer / rate.denom;
#else
    struct timespec t;
    assert(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
    return 1e9 * t.tv_sec + t.tv_nsec;
#endif
}

static int compare_double(const void *x, const void *y) {
    double a = *(const double *)x, b = *(const double *)y;
    return (a > b) - (a < b);
}

static size_t read_file(const char *path, uint8_t *dst, size_t cap) {
    FILE *f = fopen(path, "rb");
    assert(f != NULL);
    size_t n = fread(dst, 1, cap, f);
    assert(n > 0 && fgetc(f) == EOF);
    fclose(f);
    return n;
}

static void report(const char *name, size_t count, uint64_t before_allocs, uint64_t check) {
    double allocs = (double)(poraintl_allocs() - before_allocs) / (double)count;
    assert(check > 0 && poraintl_rt_last_trap_code() == 0);
    qsort(samples, count, sizeof(double), compare_double);
    printf("%s %.0f %.0f %.3f %llu\n",
        name,
        samples[count / 2],
        samples[count * 95 / 100],
        allocs,
        (unsigned long long)check);
}

int main(int argc, char **argv) {
    assert(argc == 3);
    const size_t en_len = read_file(argv[1], en_po, MAX_PO);
    const size_t uk_len = read_file(argv[2], uk_po, MAX_PO);

    (void)poraintl_rt_thread_enter();
    assert(poraintl_abi_version() == 1);

    /* 1. Compile en.po */
    uint64_t en_cat_len = 0;
    for (int i = 0; i < 4; i++) en_cat_len = poraintl_compile_po(en_po, en_len, en_cat, MAX_PO);
    assert(en_cat_len > 32 && en_cat_len <= MAX_PO);
    uint64_t before = poraintl_allocs();
    for (int i = 0; i < 31; i++) {
        double t0 = ns();
        en_cat_len = poraintl_compile_po(en_po, en_len, en_cat, MAX_PO);
        samples[i] = ns() - t0;
    }
    report("compile_po_en", 31, before, en_cat_len);

    /* 2. Compile uk.po */
    uint64_t uk_cat_len = 0;
    for (int i = 0; i < 4; i++) uk_cat_len = poraintl_compile_po(uk_po, uk_len, uk_cat, MAX_PO);
    assert(uk_cat_len > 32 && uk_cat_len <= MAX_PO);
    before = poraintl_allocs();
    for (int i = 0; i < 31; i++) {
        double t0 = ns();
        uk_cat_len = poraintl_compile_po(uk_po, uk_len, uk_cat, MAX_PO);
        samples[i] = ns() - t0;
    }
    report("compile_po_uk", 31, before, uk_cat_len);

    /* 3. Catalog lookup (msgctxt + msgid) */
    const uint8_t ctx[] = "modelVisibilityFilter";
    const uint8_t id[] = "All";
    uint64_t last = 0;
    for (int i = 0; i < 32; i++) {
        last = poraintl_lookup(uk_cat, (size_t)uk_cat_len, ctx, sizeof(ctx) - 1, id, sizeof(id) - 1, out_buf, MAX_OUT);
    }
    before = poraintl_allocs();
    for (int i = 0; i < SAMPLES; i++) {
        double t0 = ns();
        last = poraintl_lookup(uk_cat, (size_t)uk_cat_len, ctx, sizeof(ctx) - 1, id, sizeof(id) - 1, out_buf, MAX_OUT);
        samples[i] = ns() - t0;
    }
    report("lookup", SAMPLES, before, last);

    /* 4. Plain ICU interpolation */
    const uint8_t en_loc[] = "en";
    const uint8_t uk_loc[] = "uk";
    const uint8_t plain_pat[] = "Branch {branch} has {count} commits ahead of {base}";
    const uint8_t plain_pool[] = "branchfeat/intlcountbasemain";
    poraintl_FfiArg plain_args[3];
    memset(plain_args, 0, sizeof plain_args);
    plain_args[0].name_off = 0; plain_args[0].name_len = 6; plain_args[0].kind = 0; plain_args[0].str_off = 6; plain_args[0].str_len = 9;
    plain_args[1].name_off = 15; plain_args[1].name_len = 5; plain_args[1].kind = 1; plain_args[1].int_val = 42; plain_args[1].float_val = 42.0;
    plain_args[2].name_off = 20; plain_args[2].name_len = 4; plain_args[2].kind = 0; plain_args[2].str_off = 24; plain_args[2].str_len = 4;
    for (int i = 0; i < 32; i++) {
        last = poraintl_format(en_loc, 2, plain_pat, sizeof(plain_pat) - 1, plain_args, 3, plain_pool, sizeof(plain_pool) - 1, out_buf, MAX_OUT);
    }
    before = poraintl_allocs();
    for (int i = 0; i < SAMPLES; i++) {
        double t0 = ns();
        last = poraintl_format(en_loc, 2, plain_pat, sizeof(plain_pat) - 1, plain_args, 3, plain_pool, sizeof(plain_pool) - 1, out_buf, MAX_OUT);
        samples[i] = ns() - t0;
    }
    report("format_plain", SAMPLES, before, last);

    /* 5. Ukrainian 4-form CLDR plural + # formatting */
    const uint8_t plural_pat[] =
        "{0, plural, one {# змінений файл} few {# змінені файли} many {# змінених файлів} other {# зміненого файлу}}";
    const uint8_t plural_pool[] = "0";
    poraintl_FfiArg plural_arg;
    memset(&plural_arg, 0, sizeof plural_arg);
    plural_arg.name_off = 0; plural_arg.name_len = 1; plural_arg.kind = 1; plural_arg.int_val = 23; plural_arg.float_val = 23.0;
    for (int i = 0; i < 32; i++) {
        last = poraintl_format(uk_loc, 2, plural_pat, sizeof(plural_pat) - 1, &plural_arg, 1, plural_pool, 1, out_buf, MAX_OUT);
    }
    before = poraintl_allocs();
    for (int i = 0; i < SAMPLES; i++) {
        double t0 = ns();
        last = poraintl_format(uk_loc, 2, plural_pat, sizeof(plural_pat) - 1, &plural_arg, 1, plural_pool, 1, out_buf, MAX_OUT);
        samples[i] = ns() - t0;
    }
    report("format_plural_uk", SAMPLES, before, last);

    /* 6. Rich ICU message with inline tags -> text + RichRun[] */
    const uint8_t rich_pat[] = "<1/> Switch to <0>{branch}</0> ({count, plural, one {# file} other {# files}})";
    for (int i = 0; i < 32; i++) {
        last = poraintl_format_rich(en_loc, 2, rich_pat, sizeof(rich_pat) - 1, plain_args, 2, plain_pool, sizeof(plain_pool) - 1, out_buf, MAX_OUT, runs_buf, MAX_RUNS);
    }
    before = poraintl_allocs();
    for (int i = 0; i < SAMPLES; i++) {
        double t0 = ns();
        last = poraintl_format_rich(en_loc, 2, rich_pat, sizeof(rich_pat) - 1, plain_args, 2, plain_pool, sizeof(plain_pool) - 1, out_buf, MAX_OUT, runs_buf, MAX_RUNS);
        samples[i] = ns() - t0;
    }
    report("format_rich", SAMPLES, before, last);

    /* 7. Resolve (uk -> en -> id) + format real plural entry */
    const uint8_t plural_id[] = "{0, plural, one {# changed file} other {# changed files}}";
    for (int i = 0; i < 32; i++) {
        last = poraintl_resolve_format(uk_cat, (size_t)uk_cat_len, en_cat, (size_t)en_cat_len, uk_loc, 2, NULL, 0, plural_id, sizeof(plural_id) - 1, &plural_arg, 1, plural_pool, 1, out_buf, MAX_OUT);
    }
    before = poraintl_allocs();
    for (int i = 0; i < SAMPLES; i++) {
        double t0 = ns();
        last = poraintl_resolve_format(uk_cat, (size_t)uk_cat_len, en_cat, (size_t)en_cat_len, uk_loc, 2, NULL, 0, plural_id, sizeof(plural_id) - 1, &plural_arg, 1, plural_pool, 1, out_buf, MAX_OUT);
        samples[i] = ns() - t0;
    }
    report("resolve_format", SAMPLES, before, last);

    /* 8. Locale-aware number formatting */
    for (int i = 0; i < 32; i++) {
        last = poraintl_format_number(uk_loc, 2, 1234567.89, 0, 2, 2, out_buf, MAX_OUT);
    }
    before = poraintl_allocs();
    for (int i = 0; i < SAMPLES; i++) {
        double t0 = ns();
        last = poraintl_format_number(uk_loc, 2, 1234567.89, 0, 2, 2, out_buf, MAX_OUT);
        samples[i] = ns() - t0;
    }
    report("format_number", SAMPLES, before, last);

    poraintl_rt_thread_leave();
    return 0;
}
