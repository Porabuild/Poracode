// UPSTREAM(blood/static-msvc-crt): use the archive's CRT declarations.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <io.h>
#include <fcntl.h>
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
// The host database already links this exact static zlib in every staged build.
#include "../../hostdb-writer/vendor/zlib/zlib.h"

int hd_thumb_orientation(const uint8_t *, size_t);

static uint32_t be32(const uint8_t *p) {
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}
static void put32(uint8_t *p, uint32_t n) {
    p[0] = (uint8_t)(n >> 24);
    p[1] = (uint8_t)(n >> 16);
    p[2] = (uint8_t)(n >> 8);
    p[3] = (uint8_t)n;
}
static uint16_t be16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }

typedef struct {
    uint32_t w, h, depth, mode, channels, colors, alpha_count;
    const uint8_t *palette, *alpha;
    uint8_t *pixels;
} Raster;

static int sample(const uint8_t *p, unsigned i, unsigned depth) {
    if (depth == 16) return be16(p + 2 * i);
    if (depth == 8) return p[i];
    unsigned bit = i * depth;
    return (p[bit / 8] >> (8 - depth - bit % 8)) & ((1u << depth) - 1);
}

static int rgba(const Raster *r, const uint8_t *row, unsigned x, uint8_t *out) {
    int value[4] = {0};
    for (unsigned c = 0; c < r->channels; ++c) value[c] = sample(row, x * r->channels + c, r->depth);
    if (r->mode == 3) {
        unsigned idx = (unsigned)value[0];
        if (idx >= r->colors) return 0;
        memcpy(out, r->palette + 3 * idx, 3);
        out[3] = idx < r->alpha_count ? r->alpha[idx] : 255;
        return 1;
    }
    int clear = r->alpha != NULL;
    int max = (1 << r->depth) - 1;
    for (unsigned c = 0; c < r->channels; ++c) {
        if (clear && value[c] != be16(r->alpha + 2 * c)) clear = 0;
        value[c] = (value[c] * 255 + max / 2) / max;
    }
    int gray = r->mode == 0 || r->mode == 4;
    out[0] = (uint8_t)value[0];
    out[1] = (uint8_t)value[gray ? 0 : 1];
    out[2] = (uint8_t)value[gray ? 0 : 2];
    out[3] = clear ? 0 : (r->mode & 4) ? (uint8_t)value[r->channels-1] : 255;
    return 1;
}

static int paeth(int a, int b, int c) {
    int x = abs(b-c), y = abs(a-c), z = abs(a+b-2*c);
    return x <= y && x <= z ? a : y <= z ? b : c;
}

static int unfilter(uint8_t *p, const uint8_t *prev, size_t stride, unsigned step, int mode) {
    if (!mode) return 1;
    if (mode > 4) return 0;
    for (size_t i = 0; i < stride; ++i) {
        int a = i >= step ? p[i-step] : 0;
        int b = prev[i];
        int c = i >= step ? prev[i-step] : 0;
        int add = mode == 1 ? a : mode == 2 ? b : mode == 3 ? (a+b)/2 : paeth(a, b, c);
        p[i] = (uint8_t)(p[i] + add);
    }
    return 1;
}

// A plain image uses the last pass. Adam7 runs seven independent sets of
// scanlines, each with a fresh filter history and a single shared inflater.
static int rows(Raster *r, z_stream *zs, int interlaced) {
    static const unsigned offsets[8][4] = {
        {0,0,8,8}, {4,0,8,8}, {0,4,4,8}, {2,0,4,4},
        {0,2,2,4}, {1,0,2,2}, {0,1,1,2}, {0,0,1,1}
    };
    unsigned bits = r->channels * r->depth;
    int result = Z_OK;
    for (int pass = interlaced ? 0 : 7; pass < (interlaced ? 7 : 8); ++pass) {
        const unsigned *o = offsets[pass];
        if (o[0] >= r->w || o[1] >= r->h) continue;
        unsigned columns = (r->w - o[0] + o[2] - 1) / o[2];
        size_t stride = ((size_t)columns * bits + 7) / 8;
        uint8_t *row = malloc(stride + 1), *prev = calloc(stride + 1, 1);
        int valid = row && prev;
        for (unsigned y = o[1]; valid && y < r->h; y += o[3]) {
            zs->next_out = row;
            zs->avail_out = (uInt)(stride + 1);
            result = inflate(zs, Z_NO_FLUSH);
            if ((result != Z_OK && result != Z_STREAM_END) || zs->avail_out ||
                !unfilter(row+1, prev+1, stride, (bits+7)/8, row[0])) { valid = 0; break; }
            for (unsigned x = 0; x < columns; ++x) {
                size_t index = (size_t)y * r->w + o[0] + x * o[2];
                if (!rgba(r, row+1, x, r->pixels + 4 * index)) { valid = 0; break; }
            }
            uint8_t *tmp = prev;
            prev = row;
            row = tmp;
        }
        free(row);
        free(prev);
        if (!valid) return 0;
    }
    if (result != Z_STREAM_END) {
        uint8_t extra;
        zs->next_out = &extra;
        zs->avail_out = 1;
        if (inflate(zs, Z_FINISH) != Z_STREAM_END || zs->avail_out != 1) return 0;
    }
    return zs->avail_in == 0;
}

static int chunks(Raster *r, const uint8_t *data, size_t n, z_stream *zs, int *orientation) {
    int idat = 0, after = 0;
    for (size_t pos = 8; n-pos >= 12; ) {
        size_t len = be32(data + pos);
        if (len > n-pos-12) return 6;
        const uint8_t *type = data + pos + 4;
        const uint8_t *p = type + 4;
        if (crc32(0, type, (uInt)(len + 4)) != be32(p + len)) return 6;
        if (!memcmp(type, "IDAT", 4)) {
            if (after || (r->mode == 3 && !r->colors)) return 6;
            memcpy(zs->next_in + zs->avail_in, p, len);
            zs->avail_in += (uInt)len;
            idat = 1;
        } else if (!memcmp(type, "IEND", 4)) {
            return len == 0 && zs->avail_in && pos + 12 == n ? 0 : 6;
        } else if (!memcmp(type, "IHDR", 4)) {
            if (pos != 8 || len != 13) return 6;
        } else if (!memcmp(type, "acTL", 4)) return 2;
        else if (!memcmp(type, "PLTE", 4)) {
            if (idat || r->palette || !len || len > 768 || len % 3 || !r->mode || r->mode == 4) return 6;
            r->palette = p;
            r->colors = (uint32_t)len / 3;
            if (r->mode == 3 && r->colors > (1u << r->depth)) return 6;
        } else if (!memcmp(type, "tRNS", 4)) {
            if (idat || r->alpha || !len || (r->mode & 4) ||
                (r->mode == 3 ? len > r->colors : len != 2 * r->channels)) return 6;
            r->alpha = p;
            r->alpha_count = (uint32_t)len;
        } else if (!memcmp(type, "eXIf", 4)) {
            *orientation = hd_thumb_orientation(p, len);
        } else if (!(type[0] & 32)) return 6;
        if (idat && memcmp(type, "IDAT", 4)) after = 1;
        pos += len + 12;
    }
    return 6;
}

int hd_thumb_png(const uint8_t *data, size_t n, uint8_t **out, uint32_t *w, uint32_t *h, int *orientation) {
    if (n < 33 || memcmp(data+12, "IHDR", 4) || be32(data+8) != 13) return 6;
    Raster r = {0};
    r.w = be32(data+16);
    r.h = be32(data+20);
    if (!r.w || !r.h || (uint64_t)r.w * r.h > 67108864) return 3;
    r.depth = data[24];
    r.mode = data[25];
    if (data[26] || data[27] || data[28] > 1 || r.mode > 6 || r.mode == 1 || r.mode == 5) return 6;
    if (r.depth != 8 && !(r.depth == 16 && r.mode != 3) &&
        !((r.depth == 1 || r.depth == 2 || r.depth == 4) && (r.mode == 0 || r.mode == 3))) return 6;
    r.channels = r.mode == 3 ? 1 : (r.mode & 2 ? 3 : 1) + (r.mode & 4 ? 1 : 0);
    uint8_t *compressed = malloc(n);
    if (!compressed) return 6;
    z_stream zs = {0};
    zs.next_in = compressed;
    int rc = chunks(&r, data, n, &zs, orientation);
    if (!rc) {
        rc = 6;
        if (inflateInit(&zs) == Z_OK) {
            r.pixels = malloc((size_t)r.w * r.h * 4);
            if (r.pixels && rows(&r, &zs, data[28])) {
                *w = r.w;
                *h = r.h;
                *out = r.pixels;
                rc = 0;
            } else free(r.pixels);
            inflateEnd(&zs);
        }
    }
    free(compressed);
    return rc;
}

static int write_chunk(const char *type, const uint8_t *data, size_t len) {
    uint8_t header[8], crc[4];
    put32(header, (uint32_t)len);
    memcpy(header+4, type, 4);
    uLong check = crc32(0, header+4, 4);
    if (len) check = crc32(check, data, (uInt)len);
    put32(crc, (uint32_t)check);
    return fwrite(header, 1, 8, stdout) == 8 && (!len || fwrite(data, 1, len, stdout) == len)
        && fwrite(crc, 1, 4, stdout) == 4;
}

static int output_rows(z_stream *zs, const uint8_t *pixels, uint32_t w, uint32_t h, int angle) {
    uint32_t width = angle > 4 ? h : w, height = angle > 4 ? w : h;
    uint8_t header[13] = {0};
    put32(header, width);
    put32(header+4, height);
    header[8] = 8;
    header[9] = 6;
    uint8_t buffer[32768];
    uint8_t *row = malloc((size_t)width * 4 + 1);
    if (!row) return 6;
    int valid = fwrite("\x89PNG\r\n\x1a\n", 1, 8, stdout) == 8 && write_chunk("IHDR", header, 13);
    row[0] = 0;
    for (uint32_t y = 0; valid && y < height; ++y) {
        for (uint32_t x = 0; x < width; ++x) {
            uint32_t sx = angle > 4 ? y : x, sy = angle > 4 ? x : y;
            if (angle == 2 || angle == 3 || angle == 7 || angle == 8) sx = w - 1 - sx;
            if (angle == 3 || angle == 4 || angle == 6 || angle == 7) sy = h - 1 - sy;
            memcpy(row + 1 + x * 4, pixels + ((size_t)sy * w + sx) * 4, 4);
        }
        zs->next_in = row;
        zs->avail_in = width * 4 + 1;
        int last = y == height-1;
        for (;;) {
            zs->next_out = buffer;
            zs->avail_out = sizeof(buffer);
            int status = deflate(zs, last ? Z_FINISH : Z_NO_FLUSH);
            size_t made = sizeof(buffer) - zs->avail_out;
            if ((status != Z_OK && status != Z_STREAM_END) || (made && !write_chunk("IDAT", buffer, made))) {
                valid = 0;
                break;
            }
            if (last ? status == Z_STREAM_END : !zs->avail_in) break;
        }
    }
    free(row);
    return valid && write_chunk("IEND", NULL, 0) && !fflush(stdout) ? 0 : 5;
}

int hd_thumb_write(const uint8_t *pixels, uint32_t w, uint32_t h, int orientation) {
#ifdef _WIN32
    if (_setmode(_fileno(stdout), _O_BINARY) < 0) return 5;
#endif
    z_stream zs = {0};
    if (deflateInit(&zs, 6) != Z_OK) return 6;
    int result = output_rows(&zs, pixels, w, h, orientation);
    deflateEnd(&zs);
    return result;
}
