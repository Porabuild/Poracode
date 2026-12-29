#ifdef STATIC_LINK
#include "koralist-static.h"
#else
#include "koralist.h"
#endif
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    (void)koralist_rt_thread_enter();
    assert(koralist_abi_version() == 1);
    assert(koralist_slot_bytes() == sizeof(koralist_Slot));
    const double h[] = {40, 35, 18.5, 58, 60};
    const double bad[] = {20, NAN};
    koralist_Slot slots[8];
    double out[12];
    for (size_t i = 0; i < 12; i++) out[i] = -9;
    memset(slots, 0x7f, sizeof slots);
    unsigned char before[sizeof slots];
    memcpy(before, slots, sizeof slots);
    assert(koralist_init(bad, 2, slots, 8) == 0);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_init(h, 5, NULL, 0) == 7);
    assert(koralist_init(h, 5, slots, 6) == 7);
    assert(memcmp(before, slots, sizeof slots) == 0);
    assert(koralist_init(h, 5, slots, 8) == 7);
    assert(koralist_frame(slots, 6, 10, 70, 5, out, 11) == 0);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_frame(slots, 8, NAN, 70, 5, out, 11) == 0);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_frame(slots, 8, 41, 70, 1, out, 10) == 11);
    for (size_t i = 0; i < 12; i++) assert(out[i] == -9);
    assert(koralist_jump(slots, 8, 1, 1, 0, 70) == 22.5);
    assert(koralist_navigate(slots, 8, 0, 6, 0, 70, out, 2) == 0);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_navigate(slots, 8, 0, 3, 0, 70, out, 1) == 2 && out[0] == -9);
    assert(koralist_navigate(slots, 8, 0, 3, 0, 70, out, 2) == 2);
    assert(out[0] == 4 && out[1] == 141.5);
    assert(koralist_step(slots, 8, 0, 70, 120, 0, out, 2) == 0);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_step(slots, 8, 0, 70, 120, 0.1, out, 1) == 2 && out[0] == 4);
    assert(koralist_step(slots, 8, 0, 70, 120, 0.1, out, 2) == 2);
    assert(fabs(out[0] - 20 * (1 - exp(-0.6))) < 1e-8);
    assert(fabs(out[1] - 120 * exp(-0.6)) < 1e-8);
    assert(koralist_change(slots, 8, 0, 8, 123, 41, 70, 0) == -1);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_change(slots, 8, 0, 0, 0, 41, 70, 0) == -1);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_change(slots, 8, 3, 0, 1, 41, 70, 0) == 41);
    assert(koralist_change(slots, 8, 3, 2, 1, 41, 70, 0) == 41);
    assert(koralist_change(slots, 8, 1, 0, 10, 41, 70, 0) == 51);
    assert(koralist_change(slots, 8, 1, 0, 10, 51, 70, 0) == -1);
    assert(koralist_rt_last_trap_code() == 0);
    assert(koralist_frame(slots, 8, 51, 70, 1, out, 11) == 11);
    assert(out[0] == 2 && out[1] == 5 && out[6] == 221.5);
    assert(out[7] == 1 && out[8] == -6 && out[11] == -9);
    assert(koralist_rt_last_trap_code() == 0);
    assert(fwrite(out, sizeof(double), 11, stdout) == 11);
    const double pages[] = {20, 500, 40};
    assert(koralist_init(pages, 3, slots, 8) == 5);
    assert(koralist_navigate(slots, 8, 1, 5, 10, 80, out, 2) == 2);
    assert(out[0] == 1 && out[1] == 90);
    assert(koralist_navigate(slots, 8, 2, 4, 480, 80, out, 2) == 2);
    assert(out[0] == 1 && out[1] == 440);
    assert(koralist_rt_last_trap_code() == 0);
    assert(fwrite(out, sizeof(double), 2, stdout) == 2);
    const double history[] = {9.5, 6.25, 4.25, 10};
    memcpy(before, slots, sizeof slots);
    assert(koralist_prepend(slots, 8, bad, 2, 440, 80, 0) == -1);
    assert(koralist_prepend(slots, 8, history, 4, 440, 80, 0) == -1);
    assert(memcmp(before, slots, sizeof slots) == 0);
    const uint64_t allocs = koralist_allocs();
    assert(koralist_prepend(slots, 8, history, 3, 440, 80, 0) == 460);
    assert(koralist_frame(slots, 8, 460, 80, 0, out, 11) == 11);
    assert(out[0] == 4 && out[1] == 5 && out[5] == 420 && out[6] == 580);
    assert(koralist_allocs() == allocs && koralist_rt_last_trap_code() == 0);
    assert(fwrite(out, sizeof(double), 11, stdout) == 11);
    koralist_rt_thread_leave();
    return 0;
}
