#include "frame.h"
#include <stdlib.h>
#include <string.h>
#include <stdatomic.h>

// Two concurrent lanes reuse separate leases. Extra leases (during a timed
// out OS call) are short-lived. Do not retain oversized allocations on idle.
typedef struct {
    atomic_bool busy;
    CuFrame frame;
} Slot;
static Slot pool[2];
static const size_t retain_bytes = 40u * 1024 * 1024;

static bool reserve(uint8_t **data, size_t *capacity, size_t n) {
    if (*capacity >= n) return true;
    uint8_t *next = realloc(*data, n);
    if (!next) return false;
    *data = next;
    *capacity = n;
    return true;
}

static bool dimensions(int32_t w, int32_t h) {
    return w > 0 && h > 0 && w <= 32768 && h <= 32768 && (uint64_t)w * h <= 64u * 1024 * 1024;
}

static void release_pixels(CuFrame *f) {
    if (f->surface)
        f->release_surface(f->surface);
    else
        free(f->pixels);
    f->surface = NULL;
    f->pixels = NULL;
    f->pixel_bytes = 0;
}

void cu_adopt(CuFrame *f, int32_t w, int32_t h, void *owner, uint8_t *bytes,
              void (*release)(void *), bool reusable) {
    release_pixels(f);
    f->pixels = bytes;
    f->pixel_bytes = (size_t)w * h * 4;
    f->surface = owner;
    f->release_surface = release;
    f->surface_width = reusable ? w : 0;
    f->surface_height = reusable ? h : 0;
    f->width = w;
    f->height = h;
}

bool cu_pixels(CuFrame *f, int32_t w, int32_t h) {
    if (f->surface && (f->surface_width != w || f->surface_height != h)) release_pixels(f);
    if (!dimensions(w, h) || !reserve(&f->pixels, &f->pixel_bytes, (size_t)w * h * 4)) return false;
    f->width = w;
    f->height = h;
    return true;
}

static void clear_output(CuFrame *f) {
    if (f->release_encoded) f->release_encoded(f->owner);
    f->release_encoded = NULL;
    f->owner = NULL;
    f->encoded = NULL;
    f->encoded_bytes = 0;
}

uint64_t pc_cu_frame(void) {
    for (size_t i = 0; i < 2; i++) {
        if (!atomic_exchange(&pool[i].busy, true)) return (uintptr_t)&pool[i].frame;
    }
    return (uintptr_t)calloc(1, sizeof(CuFrame));
}

void pc_cu_frame_drop(uint64_t handle) {
    CuFrame *f = (CuFrame *)(uintptr_t)handle;
    if (!f) return;
    clear_output(f);
    if (f->surface && !f->surface_width) release_pixels(f);
    f->width = f->height = 0;
    f->error[0] = 0;
    for (size_t i = 0; i < 2; i++) {
        if (&pool[i].frame != f) continue;
        if (f->pixel_bytes + f->scratch_bytes > retain_bytes) {
            release_pixels(f);
            free(f->scratch);
            *f = (CuFrame){0};
        }
        atomic_store(&pool[i].busy, false);
        return;
    }
    release_pixels(f);
    free(f->scratch);
    free(f);
}

int32_t pc_cu_grab(uint64_t handle, const CuWindow *w, int32_t method, uint64_t token, CuRect *out) {
    CuFrame *f = (CuFrame *)(uintptr_t)handle;
    if (!f || !dimensions(w->frame.width, w->frame.height) || pc_cu_cancelled(token))
        return CU_CAPTURE_FAILED;
    f->error[0] = 0;
    int32_t rc = cu_grab(f, w, method, token);
    if (rc > 0) *out = (CuRect){0, 0, f->width, f->height};
    return rc;
}

int32_t pc_cu_load_pixels(uint64_t handle, int32_t w, int32_t h, const uint8_t *bytes, size_t n) {
    CuFrame *f = (CuFrame *)(uintptr_t)handle;
    if (!f || !dimensions(w, h) || n != (size_t)w * h * 4 || !cu_pixels(f, w, h)) return 0;
    memcpy(f->pixels, bytes, n);
    return 1;
}

uint64_t pc_cu_frame_error(uint64_t handle, uint8_t *dest, size_t cap) {
    const CuFrame *f = (CuFrame *)(uintptr_t)handle;
    size_t n = strlen(f->error);
    if (n > cap) n = cap;
    memcpy(dest, f->error, n);
    return n;
}

bool cu_uniform(const CuFrame *f) {
    int dx = f->width < 16 ? 1 : f->width / 16;
    int dy = f->height < 16 ? 1 : f->height / 16;
    for (int y = 0; y < f->height; y += dy)
        for (int x = 0; x < f->width; x += dx)
            if (memcmp(f->pixels, f->pixels + 4 * (y * f->width + x), 3)) return false;
    return true;
}

bool cu_black(const CuFrame *f) {
    return f->pixels && !f->pixels[0] && !f->pixels[1] && !f->pixels[2] && cu_uniform(f);
}

int32_t pc_cu_uniform(uint64_t handle) {
    const CuFrame *f = (CuFrame *)(uintptr_t)handle;
    return !f || !f->pixels ? -1 : cu_black(f) ? 2 : cu_uniform(f) ? 1 : 0;
}

// FNV-1a pixel comparison from the reference, intentionally ignoring alpha.
// Sample the crop in place rather than allocating a second frame.
uint64_t pc_cu_region(uint64_t handle, const CuRect *r) {
    const CuFrame *f = (CuFrame *)(uintptr_t)handle;
    if (!f || !dimensions(r->width, r->height) || r->x < 0 || r->y < 0 || r->x > f->width - r->width ||
        r->y > f->height - r->height)
        return 0;
    uint64_t hash = UINT64_C(0xcbf29ce484222325);
    for (int y = 0; y < r->height; ++y) {
        const uint8_t *p = f->pixels + 4 * ((y + r->y) * f->width + r->x);
        for (int x = 0; x < r->width; x++, p += 4) {
            for (int c = 0; c < 3; c++) hash = (hash ^ p[c]) * UINT64_C(0x100000001b3);
        }
    }
    return hash;
}

uint64_t pc_cu_encode(uint64_t handle, int32_t width, int32_t height, int32_t png, int32_t quality) {
    CuFrame *f = (CuFrame *)(uintptr_t)handle;
    if (!f || !f->pixels || !dimensions(width, height) || width > f->width || height > f->height) return 0;
    clear_output(f);
    if ((width != f->width || height != f->height) &&
        !reserve(&f->scratch, &f->scratch_bytes, (size_t)width * height * 4))
        return 0;
    if (!cu_encode(f, width, height, png != 0, quality) || !f->encoded) return 0;
    return f->encoded_bytes;
}

int32_t pc_cu_encoded(uint64_t handle, uint8_t *dest, size_t cap) {
    const CuFrame *f = (CuFrame *)(uintptr_t)handle;
    if (!f || !f->encoded || !cap || cap != f->encoded_bytes) return 0;
    memcpy(dest, f->encoded, cap);
    return 1;
}
