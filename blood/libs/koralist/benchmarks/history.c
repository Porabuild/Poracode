#define _POSIX_C_SOURCE 200809L
#include "koralist-static.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

enum { ROWS = 100000, PAGE = 1024, CAPACITY = ROWS + PAGE + 2 };

static double now_ns(void) {
    struct timespec t;
    assert(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
    return 1e9 * t.tv_sec + t.tv_nsec;
}

int main(void) {
    (void)koralist_rt_thread_enter();
    double *h = malloc(sizeof(double) * ROWS);
    koralist_Slot *t = calloc(CAPACITY, sizeof(*t));
    assert(h && t);
    for (unsigned i = 0; i < ROWS; i++) h[i] = 12 + (i * 1777u % 155u) / 4.0;
    for (int batch = -5; batch < 31; batch++) {
        for (int j = 0; j < 2; j++) {
            const int bulk = (batch + 5 + j) % 2;
            assert(koralist_init(h, ROWS, t, CAPACITY) == ROWS + 2);
            const uint64_t before = koralist_allocs();
            double top = 1500234.5;
            const double start = now_ns();
            if (bulk) {
                top = koralist_prepend(t, CAPACITY, h, PAGE, top, 720, 0);
            } else {
                for (int i = PAGE - 1; i >= 0; i--)
                    top = koralist_change(t, CAPACITY, 1, 0, h[i], top, 720, 0);
            }
            const double elapsed = now_ns() - start;
            assert(koralist_allocs() == before && koralist_rt_last_trap_code() == 0);
            assert(top > 1500234.5);
            if (batch >= 0) printf("%d %.0f %.2f\n", bulk, elapsed, top);
        }
    }
    free(t);
    free(h);
    koralist_rt_thread_leave();
    return 0;
}
