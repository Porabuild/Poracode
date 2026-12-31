#ifndef PORACODE_PORTAL_COORDINATES_H
#define PORACODE_PORTAL_COORDINATES_H
#include "../../desktop.h"
#include <stdlib.h>
#include <string.h>

static inline int cu_portal_digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static inline char *cu_local_path(const char *uri) {
    if (strncmp(uri, "file://", 7)) return NULL;
    const char *p = uri + 7;
    if (!strncmp(p, "localhost/", 10)) p += 9;
    if (*p != '/') return NULL;
    char *result = malloc(strlen(p) + 1);
    if (!result) return NULL;
    size_t i = 0;
    while (*p) {
        if (*p != '%') result[i++] = *p++;
        else {
            int a = cu_portal_digit(p[1]);
            int b = a < 0 ? -1 : cu_portal_digit(p[2]);
            if (a < 0 || b < 0 || !(a | b)) {
                free(result);
                return NULL;
            }
            result[i++] = (char)((a << 4) + b);
            p += 3;
        }
    }
    result[i] = '\0';
    return result;
}

static inline bool cu_stream_point(CuRect monitor, double x, double y, double *dx, double *dy) {
    *dx = x - monitor.x;
    *dy = y - monitor.y;
    return *dx >= 0 && *dy >= 0 && *dx < monitor.width && *dy < monitor.height;
}

// Portal consent and focus can both move or resize the window. All points
// must still fit its new frame before sending even the initial motion.
static inline bool cu_portal_coordinates(CuRect frame, double x, double y, const CuPoint *path,
                                         size_t count) {
    if (!(x >= 0 && y >= 0 && x < frame.width && y < frame.height)) return false;
    for (size_t i = 0; i < count; ++i) {
        if (path[i].x < 0 || path[i].y < 0 || path[i].x >= frame.width || path[i].y >= frame.height)
            return false;
    }
    return true;
}

static inline int32_t cu_evdev(uint32_t index) {
    return index <= 2 ? 0x110 + (int32_t)index : -1;
}

// Like Rust's i32::try_from, keep zero and reject only an unrepresentable KeySym.
static inline bool cu_portal_keysym(uint32_t symbol) { return symbol <= INT32_MAX; }
#endif
