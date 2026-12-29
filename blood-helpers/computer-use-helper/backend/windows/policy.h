#ifndef PORACODE_WIN_POLICY_H
#define PORACODE_WIN_POLICY_H
#include "../input.h"
#include "../../elements/tree.h"

static inline bool cu_wgc_offset(CuRect frame, CuRect visible, int width, int height, CuPoint *offset) {
    int64_t x = (int64_t)visible.x - frame.x, y = (int64_t)visible.y - frame.y;
    if (width <= 0 || height <= 0 || width != visible.width || height != visible.height ||
        x < 0 || y < 0 || x + width > frame.width || y + height > frame.height) return false;
    offset->x = (int32_t)x;
    offset->y = (int32_t)y;
    return true;
}

static inline uint16_t cu_ascii_virtual(uint32_t key, uint32_t *flags) {
    if (key >= 'a' && key <= 'z') return (uint16_t)(key - 32);
    if (key >= 'A' && key <= 'Z') {
        *flags |= CU_SHIFT;
        return (uint16_t)key;
    }
    return key >= '0' && key <= '9' ? (uint16_t)key : 0;
}

static inline uint32_t cu_uia_actions(uint32_t mask, CuRect bounds) {
    if (bounds.width > 0 && bounds.height > 0) mask |= CU_CLICK;
    return mask;
}
#endif
