/* Build against either generated header. Output the same viewport as abi.mjs. */
#ifdef STATIC_LINK
#include "poradiff-static.h"
#else
#include "poradiff.h"
#endif
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    static const uint8_t before[] = "line\ncafé 🌱\ntail\n";
    static const uint8_t after[] = "line\ncafé 🍃\ntail\n";
    static const uint8_t patch[] = "@@ -1 +1,2 @@\n-old\n+one\n+two\n";
    static const uint8_t invalid[] = {0xff};
    const size_t a = sizeof(before) - 1, b = sizeof(after) - 1;
    (void)blood_thread_enter();
    assert(poradiff_abi_version() == 1);
    assert(poradiff_stat(before, a, after, b) == UINT64_C(0x100000001));
    assert(poradiff_patch_rows(patch, sizeof(patch) - 1) == UINT64_C(0x100000002));
    uint8_t sentinel = 0x7f;
    assert(!poradiff_rows(invalid, 1, after, b, 0, 1, 0, &sentinel, 1));
    assert(!poradiff_rows(before, a, after, b, 0, 0, 0, &sentinel, 1));
    uint32_t needed = poradiff_rows(before, a, after, b, 1, 1, 5, &sentinel, 1);
    assert(needed > 1 && sentinel == 0x7f);
    uint8_t *out = malloc((size_t)needed + 1);
    assert(out != NULL);
    memset(out, 0x7f, (size_t)needed + 1);
    assert(poradiff_rows(before, a, after, b, 1, 1, 5, out, needed - 1) == needed);
    for (size_t i = 0; i <= needed; ++i) assert(out[i] == 0x7f);
    assert(poradiff_rows(before, a, after, b, 1, 1, 5, out, needed) == needed);
    assert(out[needed] == 0x7f && blood_last_trap_code() == 0);
    assert(fwrite(out, 1, needed, stdout) == needed);
    free(out);
    blood_thread_leave();
    return 0;
}
