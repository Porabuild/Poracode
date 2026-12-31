/* Test both forms of the generated native ABI with the same input as Wasm. */
#ifdef STATIC_LINK
#include "poraicons-static.h"
#else
#include "poraicons.h"
#endif
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint8_t *read_input(const char *file, size_t *size) {
    FILE *f = fopen(file, "rb");
    assert(f && !fseek(f, 0, SEEK_END));
    const long length = ftell(f);
    assert(length > 0 && length <= 8388608);
    rewind(f);
    *size = (size_t)length;
    uint8_t *bytes = malloc(*size);
    assert(bytes && fread(bytes, 1, *size, f) == *size);
    assert(!fclose(f));
    return bytes;
}

int main(int argc, char **argv) {
    assert(argc == 3);
    size_t n, t;
    uint8_t *pack = read_input(argv[1], &n);
    uint8_t *table = read_input(argv[2], &t);
    static const uint8_t name[] = "src/Дані.TXT";
    static const uint8_t list[] = "Fsrc/Дані.TXT\0Dsrc\0Fexample.bin";
    uint8_t out[49];
    memset(out, 0x7f, sizeof(out));
    (void)blood_thread_enter();
    assert(poraicons_abi_version() == 1);
    assert(poraicons_resolve(table, t, name, sizeof(name)-1, 0, out, 3) == 4);
    assert(out[0] == 0x7f);
    assert(poraicons_resolve(table, t, name, sizeof(name)-1, 0, out, 4) == 4);
    assert(!memcmp(out, "note", 4) && out[4] == 0x7f);
    memset(out, 0x7f, sizeof(out));
    assert(!poraicons_raster(pack, n, list, sizeof(list)-1, 2, out, sizeof(out)));
    assert(poraicons_raster(pack, n, list, sizeof(list), 2, out, 47) == 48);
    for (size_t i = 0; i < sizeof(out); ++i) assert(out[i] == 0x7f);
    assert(poraicons_raster(pack, n, list, sizeof(list), 2, out, 48) == 48);
    assert(out[48] == 0x7f && blood_last_trap_code() == 0);
    assert(fwrite(out, 1, 48, stdout) == 48);
    blood_thread_leave();
    free(table);
    free(pack);
    return 0;
}
