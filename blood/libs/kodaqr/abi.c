/* Verify both static and dynamic native kodaqr ABIs against the same QR inputs as Wasm. */
#ifdef STATIC_LINK
#include "kodaqr-static.h"
#else
#include "kodaqr.h"
#endif
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint8_t *rasterize_symbol(uint32_t side, const uint8_t *grid, uint32_t scale, uint32_t *edge_out) {
    const uint32_t edge = (side + 8u) * scale;
    const size_t bytes = (size_t)edge * (size_t)edge * 4u;
    uint8_t *rgba = (uint8_t *)malloc(bytes);
    assert(rgba != NULL);
    memset(rgba, 255, bytes);
    for (uint32_t y = 0; y < edge; ++y) {
        const int32_t row = (int32_t)(y / scale) - 4;
        for (uint32_t x = 0; x < edge; ++x) {
            const int32_t col = (int32_t)(x / scale) - 4;
            const int dark = row >= 0 && col >= 0 && row < (int32_t)side && col < (int32_t)side &&
                             grid[(size_t)row * (size_t)side + (size_t)col] != 0;
            if (dark) {
                const size_t off = ((size_t)y * (size_t)edge + (size_t)x) * 4u;
                rgba[off] = 0;
                rgba[off + 1] = 0;
                rgba[off + 2] = 0;
            }
        }
    }
    *edge_out = edge;
    return rgba;
}

int main(void) {
    (void)blood_thread_enter();
    assert(kodaqr_abi_version() == 1);
    const unsigned char message[] = "Grit \xe2\x80\x94 \xe2\x98\x80";
    const size_t msg_len = sizeof(message) - 1;
    uint8_t grid[31329];
    uint8_t text[128];
    assert(kodaqr_encode(message, msg_len, 4, grid, sizeof(grid)) == 0);
    assert(kodaqr_scan(grid, 0, 0, 0, text, sizeof(text)) == UINT32_MAX);
    for (uint32_t level = 0; level < 4; ++level) {
        memset(grid, 0x7f, sizeof(grid));
        const uint32_t side = kodaqr_encode(message, msg_len, level, grid, 1);
        assert(side >= 21 && side <= 177 && grid[0] == 0x7f);
        assert(kodaqr_encode(message, msg_len, level, grid, sizeof(grid)) == side);
        assert(blood_last_trap_code() == 0);
        memset(text, 0x7f, sizeof(text));
        assert(kodaqr_decode(side, grid, (size_t)side * (size_t)side, text, 1) == msg_len);
        assert(text[0] == 0x7f);
        assert(kodaqr_decode(side, grid, (size_t)side * (size_t)side, text, sizeof(text)) == msg_len);
        assert(!memcmp(message, text, msg_len) && text[msg_len] == 0x7f);
        assert(kodaqr_decode(side, grid, (size_t)side * (size_t)side - 1, text, sizeof(text)) == UINT32_MAX);
        uint32_t edge = 0;
        uint8_t *rgba = rasterize_symbol(side, grid, 5, &edge);
        const size_t rgba_len = (size_t)edge * (size_t)edge * 4u;
        memset(text, 0x7f, sizeof(text));
        assert(kodaqr_scan(rgba, rgba_len, edge, edge, text, 1) == msg_len);
        assert(text[0] == 0x7f);
        assert(kodaqr_scan(rgba, rgba_len, edge, edge, text, sizeof(text)) == msg_len);
        assert(!memcmp(message, text, msg_len) && text[msg_len] == 0x7f);
        assert(blood_last_trap_code() == 0);
        free(rgba);
    }
    assert(fwrite(message, 1, msg_len, stdout) == msg_len);
    blood_thread_leave();
    return 0;
}
