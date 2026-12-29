#ifndef PORACODE_X11_POINTER_H
#define PORACODE_X11_POINTER_H
#include "../../desktop.h"

// Activation and window-manager decorations may change the origin between
// resolution and delivery. A coordinate that no longer fits is never sent.
static inline bool cu_frame_point(CuRect old, CuRect current, CuPoint p, CuPoint *out) {
    int64_t x = (int64_t)p.x - old.x, y = (int64_t)p.y - old.y;
    if (x < 0 || y < 0 || x >= current.width || y >= current.height) return false;
    x += current.x;
    y += current.y;
    if (x < INT16_MIN || x > INT16_MAX || y < INT16_MIN || y > INT16_MAX) return false;
    *out = (CuPoint){(int32_t)x, (int32_t)y};
    return true;
}

static inline unsigned cu_wheel_steps(double delta) { return (unsigned)fmin(100, ceil(fabs(delta) / 120.0)); }
#endif
