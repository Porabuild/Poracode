#ifdef STATIC_LINK
#include "miramath-static.h"
#else
#include "miramath.h"
#endif
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void dashed_rules(void) {
    const uint8_t src[] =
        "\\begin{array}{::::::::::::::::c}"
        "x\\\\x\\\\x\\\\x\\\\x\\\\x\\\\x\\\\x\\\\x\\\\x\\end{array}";
    const size_t n = sizeof(src) - 1, cap = miramath_capacity(n);
    miramath_Node *scratch = calloc(4 * cap, sizeof(*scratch));
    assert(scratch);
    const uint32_t count = miramath_layout(src, n, 0, scratch, cap, NULL, 0);
    assert(count > 600 && count <= 4 * cap);
    miramath_Command *out = calloc(2 * count, sizeof(*out));
    assert(out);
    assert(miramath_layout(src, n, 0, scratch, cap, out, count) == count);
    assert(miramath_layout(src, n, 0, scratch, 4 * cap, out + count, count) == count);
    assert(miramath_rt_last_trap_code() == 0);
    assert(out[0].code == 0 && !memcmp(out, out + count, count * sizeof(*out)));
    for (size_t i = 1; i < count; i++) {
        if (out[i].kind == 2) assert(out[i].h > 0 && out[i].h <= 0.16f);
    }
    assert(fwrite(out, sizeof(*out), count, stdout) == count);
    free(out);
    free(scratch);
}

int main(void) {
    (void)miramath_rt_thread_enter();
    assert(miramath_abi_version() == 1);
    assert(miramath_node_bytes() == sizeof(miramath_Node));
    assert(miramath_command_bytes() == sizeof(miramath_Command));
    assert(!miramath_capacity(16385));
    assert(miramath_rt_last_trap_code() == 0);
    const uint8_t src[] = "\\frac{α_1+\\sqrt{x}}{\\sum_{k=1}^n k}";
    const uint8_t bad[] = {0xc0, 0x80};
    const uint8_t malformed[] = "\\frac{x}{";
    const size_t n = sizeof(src) - 1, cap = miramath_capacity(n);
    miramath_Node *scratch = calloc(cap, sizeof(*scratch));
    assert(scratch);
    const uint32_t size = miramath_layout(src, n, 1, scratch, cap, NULL, 0);
    assert(size > 12);
    const size_t bytes = (size + 1) * sizeof(miramath_Command);
    miramath_Command *out = malloc(bytes);
    assert(out);
    memset(out, 0xa5, bytes);
    assert(miramath_layout(src, n, 1, scratch, cap, out, size - 1) == size);
    assert(!miramath_layout(src, n, 1, scratch, cap - 1, out, size));
    assert(miramath_rt_last_trap_code() == 0);
    assert(!miramath_layout(bad, 2, 1, scratch, cap, out, size));
    assert(miramath_rt_last_trap_code() == 0);
    assert(!miramath_layout(src, n, 2, scratch, cap, out, size));
    assert(miramath_rt_last_trap_code() == 0);
    for (size_t i = 0; i < bytes; i++) assert(((uint8_t *)out)[i] == 0xa5);
    assert(miramath_layout(malformed, sizeof(malformed) - 1, 0, scratch, cap, out, size) > 1);
    assert(out[0].code == 1 && out[1].rgba == 0xcc0000ffu);
    assert(miramath_layout(src, n, 1, scratch, cap, out, size) == size);
    assert(out[0].code == 0 && out[0].w > 0 && out[0].h > 0 && out[0].u > 0);
    assert(scratch[out[0].face].kind == 5);
    assert(((uint8_t *)out)[bytes - 1] == 0xa5);
    for (size_t i = 1; i < size; i++) {
        assert(out[i].kind >= 1 && out[i].kind <= 4);
        assert(isfinite(out[i].x) && isfinite(out[i].y));
    }
    assert(miramath_rt_last_trap_code() == 0);
    assert(fwrite(out, sizeof(*out), size, stdout) == size);
    free(out);
    free(scratch);
    dashed_rules();
    miramath_rt_thread_leave();
    return 0;
}
