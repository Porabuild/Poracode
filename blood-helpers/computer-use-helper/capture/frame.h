#ifndef PORACODE_COMPUTER_USE_FRAME_H
#define PORACODE_COMPUTER_USE_FRAME_H
#include "../backend/desktop.h"

// Opaque, top-down BGRA. Source and resize storage belong to the lease.
// The system encoder owns its output until release_encoded is called.
typedef struct {
    uint8_t *pixels, *scratch;
    void *surface;
    void (*release_surface)(void *);
    int32_t surface_width, surface_height;
    size_t pixel_bytes, scratch_bytes;
    int32_t width, height;
    const uint8_t *encoded;
    size_t encoded_bytes;
    void *owner;
    void (*release_encoded)(void *);
    char error[1024];
} CuFrame;

enum {
    CU_SCK = 1,
    CU_CG,
    CU_PRINT,
    CU_WGC,
    CU_XCOMPOSITE,
    CU_PORTAL,
    CU_CAPTURE_FAILED = -1,
    CU_CALLBACK_TIMEOUT = -2,
    CU_STALE_WINDOW = -3,
    CU_CAPTURE_DENIED = -4,
    CU_SCK_MISSING = -5
};

#ifdef __cplusplus
extern "C" {
#endif
// Adopt a tightly-packed external image. Non-reusable images are detached
// when the capture lease ends. Reusable DIBs survive at the same dimensions.
void cu_adopt(CuFrame *, int32_t, int32_t, void *, uint8_t *, void (*)(void *), bool);
bool cu_pixels(CuFrame *, int32_t width, int32_t height);
bool cu_uniform(const CuFrame *);
bool cu_black(const CuFrame *);
int32_t cu_grab(CuFrame *, const CuWindow *, int32_t method, uint64_t token);
bool cu_encode(CuFrame *, int32_t width, int32_t height, bool png, int32_t quality);
#ifdef __cplusplus
}
#endif
#endif
