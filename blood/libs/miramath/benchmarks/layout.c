#define _POSIX_C_SOURCE 200809L
#include "miramath-static.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifdef __APPLE__
#include <mach/mach_time.h>
#endif

static double ns(void) {
#ifdef __APPLE__
    // CLOCK_MONOTONIC rounds short samples to whole microseconds on macOS.
    static mach_timebase_info_data_t rate;
    if (!rate.denom) assert(mach_timebase_info(&rate) == 0);
    return (double)mach_absolute_time() * rate.numer / rate.denom;
#else
    struct timespec t;
    assert(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
    return 1e9 * t.tv_sec + t.tv_nsec;
#endif
}

static int compare(const void *x, const void *y) {
    double a = *(const double *)x, b = *(const double *)y;
    return (a > b) - (a < b);
}

enum { MAX_CASES=512, MAX_BYTES=512, RUNS=17 };
static char cases[MAX_CASES][MAX_BYTES];
static double samples[MAX_CASES * RUNS * 2];

int main(int argc, char **argv) {
    assert(argc == 2);
    FILE *f = fopen(argv[1], "rb");
    assert(f);
    size_t sizes[MAX_CASES], count = 0;
    while (count < MAX_CASES && fgets(cases[count], MAX_BYTES, f)) {
        const size_t n = strcspn(cases[count], "\r\n");
        assert(n < MAX_BYTES - 1);
        if (!n || cases[count][0] == '%') continue;
        sizes[count++] = n;
    }
    assert(count >= 200 && feof(f));
    fclose(f);
    (void)miramath_rt_thread_enter();
    const size_t cap = miramath_capacity(MAX_BYTES);
    miramath_Node *scratch = calloc(cap, sizeof(*scratch));
    miramath_Command *out = calloc(cap * 4, sizeof(*out));
    assert(scratch && out);
    size_t sample = 0;
    uint64_t sum = 0;
    for (int pass = -3; pass < RUNS; pass++) {
        const uint64_t before = miramath_allocs();
        for (size_t j = 0; j < count; j++) {
            for (unsigned display = 0; display <= 1; display++) {
                const double start = ns();
                const uint32_t length = miramath_layout(
                    (const uint8_t *)cases[j], sizes[j], display, scratch, cap, out, cap * 4);
                const double elapsed = ns() - start;
                assert(length > 0 && length <= cap * 4 && out[0].code == 0);
                if (pass >= 0) samples[sample++] = elapsed;
                sum += length;
            }
        }
        assert(miramath_rt_last_trap_code() == 0);
        if (pass >= 0) assert(miramath_allocs() == before);
    }
    qsort(samples, sample, sizeof(double), compare);
    printf("%.0f %.0f %llu\n", samples[sample/2], samples[sample*95/100], (unsigned long long)sum);
    free(out);
    free(scratch);
    miramath_rt_thread_leave();
    return 0;
}
