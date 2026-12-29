#ifndef PORACODE_COMPUTER_USE_RESIZE_H
#define PORACODE_COMPUTER_USE_RESIZE_H
#include "frame.h"

// Separable Lanczos3 on the Linux/Windows targets. Keep only the input rows
// needed for one output row. All four components can be accumulated in SIMD,
// but alpha is ignored, never used to weight RGB.
#include <math.h>
#include <stdlib.h>
#include <string.h>
#if defined(_MSC_VER)
#include <immintrin.h>
typedef __m128 Pixel;
static inline Pixel cu_sum(Pixel a, const uint8_t *p, float factor) {
    unsigned word;
    memcpy(&word, p, 4);
    __m128i x = _mm_unpacklo_epi8(_mm_cvtsi32_si128((int)word), _mm_setzero_si128());
    return _mm_add_ps(
        a, _mm_mul_ps(_mm_set1_ps(factor), _mm_cvtepi32_ps(_mm_unpacklo_epi16(x, _mm_setzero_si128()))));
}
static inline Pixel cu_zero(void) {
    return _mm_setzero_ps();
}
static inline void cu_store(uint8_t *p, Pixel value) {
    __m128i shorts = _mm_packs_epi32(_mm_cvtps_epi32(value), _mm_setzero_si128());
    int v = _mm_cvtsi128_si32(_mm_packus_epi16(shorts, _mm_setzero_si128()));
    memcpy(p, &v, 4);
}
#else
typedef float Pixel __attribute__((vector_size(16)));
typedef uint8_t FourBytes __attribute__((vector_size(4)));
static inline Pixel cu_sum(Pixel a, const uint8_t *p, float factor) {
    FourBytes data;
    memcpy(&data, p, 4);
    return a + __builtin_convertvector(data, Pixel) * factor;
}
static inline Pixel cu_zero(void) {
    return (Pixel){0, 0, 0, 0};
}
static inline void cu_store(uint8_t *p, Pixel v) {
    for (unsigned j = 0; j < 4; ++j) {
        float c = v[j] + .5f;
        p[j] = c <= 0.f ? 0 : c >= 255.f ? 255 : (uint8_t)c;
    }
}
#endif

typedef struct {
    int first, count;
    float *coefficients;
} CuTap;

static double cu_lanczos(double x) {
    if (fabs(x) < 1e-10) return 1.;
    if (fabs(x) >= 3.) return 0.;
    x *= 3.14159265358979323846;
    return (3.0 * sin(x) * sin(x / 3.0)) / (x * x);
}

static CuTap *cu_taps(int src, int dst, int *span) {
    double scale = (double)src / dst, stretch = scale > 1 ? scale : 1;
    double radius = 3. * stretch;
    *span = (int)ceil(2. * radius) + 2;
    if (*span > src) *span = src;
    size_t count = (size_t)dst * (*span);
    CuTap *taps = malloc(dst * sizeof(*taps) + count * sizeof(float));
    if (!taps) return NULL;
    float *values = (float *)(taps + dst);
    for (int j = 0; j < dst; ++j) {
        double center = (j + .5) * scale - .5;
        int first = (int)ceil(center - radius);
        int last = (int)floor(center + radius);
        if (first < 0) first = 0;
        if (last >= src) last = src - 1;
        double total = 0;
        for (int k = first; k <= last; ++k) {
            double weight = cu_lanczos((k - center) / stretch);
            values[k - first] = (float)weight;
            total += weight;
        }
        for (int k = first; k <= last; ++k) values[k - first] = (float)(values[k - first] / total);
        taps[j] = (CuTap){first, last - first + 1, values};
        values += *span;
    }
    return taps;
}

static bool cu_resize(const uint8_t *src, int sw, int sh, size_t stride, uint8_t *dst, int w, int h) {
    if (!src || !dst || sw <= 0 || sh <= 0 || w <= 0 || h <= 0 || sw > 32768 || sh > 32768 || w > 32768 ||
        h > 32768 || stride < (size_t)sw * 4)
        return false;
    int xspan, yspan;
    CuTap *xt = cu_taps(sw, w, &xspan), *yt = cu_taps(sh, h, &yspan);
    const size_t row = (size_t)w * 4;
    uint8_t *ring = row * yspan <= 64u * 1024 * 1024 ? malloc(row * yspan) : NULL;
    if (!xt || !yt || !ring) {
        free(xt);
        free(yt);
        free(ring);
        return false;
    }
    int top = 0;
    for (int y = 0; y < h; ++y) {
        CuTap v = yt[y];
        while (top < v.first + v.count) {
            if (top < v.first) top = v.first;
            uint8_t *out = ring + (top % yspan) * row;
            const uint8_t *in = src + top * stride;
            for (int x = 0; x < w; ++x) {
                CuTap u = xt[x];
                Pixel acc = cu_zero();
                for (int j = 0; j < u.count; ++j)
                    acc = cu_sum(acc, in + 4 * (u.first + j), u.coefficients[j]);
                cu_store(out + 4 * x, acc);
            }
            top++;
        }
        for (int x = 0; x < w; ++x) {
            Pixel acc = cu_zero();
            for (int j = 0; j < v.count; ++j)
                acc = cu_sum(acc, ring + ((v.first + j) % yspan) * row + 4 * x, v.coefficients[j]);
            cu_store(dst + y * row + 4 * x, acc);
        }
    }
    free(ring);
    free(xt);
    free(yt);
    return true;
}
#endif
