#define _POSIX_C_SOURCE 200809L
#include "koralist-static.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static double now_ns(void) {
    struct timespec t;
    assert(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
    return 1e9 * t.tv_sec + t.tv_nsec;
}

static int compare(const void *x, const void *y) {
    double a = *(const double *)x, b = *(const double *)y;
    return (a > b) - (a < b);
}

static void bench(unsigned n) {
    double *h = malloc(n * sizeof(*h));
    koralist_Slot *t = calloc(n + 2, sizeof(*t));
    assert(h && t);
    for (unsigned i = 0; i < n; i++) h[i] = 12 + (i * 1777u % 155u) / 4.0;
    assert(koralist_init(h, n, t, n + 2) == n + 2);
    double out[11], times[31], check = 0;
    for (int batch = -5; batch < 31; batch++) {
        const uint64_t before = koralist_allocs();
        const double start = now_ns();
        for (unsigned i = 0; i < 2048; i++) {
            double top = i * 81281u % (n * 30u);
            assert(koralist_frame(t, n + 2, top, 720, 5, out, 11) == 11);
            check += out[2] + out[3];
        }
        const double elapsed = now_ns() - start;
        assert(koralist_allocs() == before && koralist_rt_last_trap_code() == 0);
        if (batch >= 0) times[batch] = elapsed / 2048.0;
    }
    qsort(times, 31, sizeof(double), compare);
    printf("%u %.1f %.1f %.0f\n", n, times[15], times[29], check);
    free(t);
    free(h);
}

int main(void) {
    (void)koralist_rt_thread_enter();
    bench(10000);
    bench(100000);
    koralist_rt_thread_leave();
    return 0;
}
