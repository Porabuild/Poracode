/* Check the generated headers and the caller-owned memory boundary. */
#ifdef STATIC_LINK
#include "poradrag-static.h"
#else
#include "poradrag.h"
#endif
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    (void)blood_thread_enter();
    assert(poradrag_abi_version() == 1);
    assert(poradrag_split(50, 25, 100, 20, 1) == 25);
    assert(poradrag_split(50, 250, 100, 20, 0) == 80);
    assert(poradrag_split(50, NAN, 100, 20, 0) == 50);
    const uint8_t ids[] = "first\0два\0last";
    const uint8_t duplicate[] = "a\0a";
    uint8_t out[sizeof(ids) + 1];
    memset(out, 0x7f, sizeof(out));
    assert(!poradrag_reorder(duplicate, sizeof(duplicate), 0, 1, out, sizeof(out)));
    assert(!poradrag_reorder(ids, sizeof(ids) - 1, 0, 2, out, sizeof(out)));
    assert(!poradrag_reorder(ids, sizeof(ids), 0, 3, out, sizeof(out)));
    assert(poradrag_reorder(ids, sizeof(ids), 1, 0, out, 1) == sizeof(ids));
    for (size_t i = 0; i < sizeof(out); ++i) assert(out[i] == 0x7f);
    assert(poradrag_reorder(ids, sizeof(ids), 1, 0, out, sizeof(out)) == sizeof(ids));
    assert(out[sizeof(ids)] == 0x7f && blood_last_trap_code() == 0);
    assert(fwrite(out, 1, sizeof(ids), stdout) == sizeof(ids));
    blood_thread_leave();
    return 0;
}
