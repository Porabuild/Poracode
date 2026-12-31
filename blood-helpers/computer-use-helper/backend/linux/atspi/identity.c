#include "bus.h"
#include <string.h>

// Rust's DefaultHasher window identifiers for two Hash::hash(str) inputs.
// This is a fixed, public, non-secret compatibility value used only to label
// a window. Every operation must still check the live bus, process and path.
static uint64_t rotate(uint64_t a, int bits) {
    return (a << bits) | (a >> (64 - bits));
}
static void mix(uint64_t *v) {
    v[0] += v[1];
    v[1] = rotate(v[1], 13) ^ v[0];
    v[0] = rotate(v[0], 32);
    v[2] += v[3];
    v[3] = rotate(v[3], 16) ^ v[2];
    v[0] += v[3];
    v[3] = rotate(v[3], 21) ^ v[0];
    v[2] += v[1];
    v[1] = rotate(v[1], 17) ^ v[2];
    v[2] = rotate(v[2], 32);
}

int64_t cu_accessible_id(const char *bus, const char *path) {
    uint64_t v[] = {UINT64_C(0x736f6d6570736575), UINT64_C(0x646f72616e646f6d), UINT64_C(0x6c7967656e657261),
                    UINT64_C(0x7465646279746573)};
    const char *parts[] = {bus, path};
    uint64_t tail = 0, count = 0;
    for (unsigned j = 0; j < 2; j++) {
        size_t n = strlen(parts[j]);
        for (size_t i = 0; i <= n; i++) {
            uint8_t c = i == n ? 255 : (uint8_t)parts[j][i];
            tail |= (uint64_t)c << (8 * (count % 8));
            if (++count % 8 == 0) {
                v[3] ^= tail;
                mix(v);
                v[0] ^= tail;
                tail = 0;
            }
        }
    }
    tail |= count << 56;
    v[3] ^= tail;
    mix(v);
    v[0] ^= tail;
    v[2] ^= 255;
    mix(v);
    mix(v);
    mix(v);
    int64_t number = (int64_t)((v[0] ^ v[1] ^ v[2] ^ v[3]) & INT64_MAX);
    return number ? -number : -1;
}
