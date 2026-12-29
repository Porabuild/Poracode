// Test-only synthetic source. Feed the production capture buffer directly,
// matching the Rust fixture's single BGRA allocation before timing begins.
#include "../capture/frame.h"

int32_t pc_cu_gradient(uint64_t handle, int32_t w, int32_t h) {
    CuFrame *f = (CuFrame *)(uintptr_t)handle;
    if (!f || !cu_pixels(f, w, h)) return 0;
    for (int32_t y = 0; y < h; ++y) {
        uint8_t *row = f->pixels + (size_t)y * w * 4;
        for (int32_t x = 0; x < w; ++x) {
            row[4 * x] = (uint8_t)x;
            row[4 * x + 1] = (uint8_t)y;
            row[4 * x + 2] = 128;
            row[4 * x + 3] = 0;
        }
    }
    return 1;
}
