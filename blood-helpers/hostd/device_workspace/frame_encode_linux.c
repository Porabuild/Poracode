// Pure-C minimal PNG decoder (reusing linked static zlib) + baseline JPEG encoder for Linux.
// Zero third-party .so dependencies; guarded off on macOS and Windows.
#if !defined(__APPLE__) && !defined(_WIN32)
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

#define MAX_LINUX_DIM 8192u
#define MAX_LINUX_ALLOC (128u * 1024u * 1024u)

static uint32_t pl_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint8_t pl_paeth(uint8_t a, uint8_t b, uint8_t c) {
    int p = (int)a + (int)b - (int)c;
    int pa = p > (int)a ? p - (int)a : (int)a - p;
    int pb = p > (int)b ? p - (int)b : (int)b - p;
    int pc = p > (int)c ? p - (int)c : (int)c - p;
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
}

static int pl_decode_png_rgb(const uint8_t *png, size_t len, uint32_t *out_w, uint32_t *out_h, uint8_t **out_rgb) {
    if (!png || len < 33) return 0;
    static const uint8_t sig[8] = {0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
    if (memcmp(png, sig, 8) != 0) return 0;
    uint32_t w = 0, h = 0, bpp = 0;
    uint8_t bit_depth = 0, color_type = 0, interlace = 0;
    uint8_t palette[256 * 3];
    memset(palette, 0, sizeof(palette));
    int has_plte = 0;
    uint8_t *idat = NULL;
    size_t idat_len = 0, idat_cap = 0, pos = 8;
    int seen_ihdr = 0, seen_iend = 0;

    while (pos + 12 <= len) {
        uint32_t clen = pl_be32(png + pos);
        if (clen > len - pos - 12) break;
        const uint8_t *type = png + pos + 4;
        const uint8_t *data = png + pos + 8;
        if (memcmp(type, "IHDR", 4) == 0) {
            if (clen < 13 || seen_ihdr) { free(idat); return 0; }
            w = pl_be32(data);
            h = pl_be32(data + 4);
            bit_depth = data[8];
            color_type = data[9];
            interlace = data[12];
            if (w == 0 || h == 0 || w > MAX_LINUX_DIM || h > MAX_LINUX_DIM ||
                (uint64_t)w * (uint64_t)h * 4u > (uint64_t)MAX_LINUX_ALLOC ||
                bit_depth != 8 || data[10] != 0 || data[11] != 0 || interlace != 0) {
                free(idat);
                return 0;
            }
            if (color_type == 0) bpp = 1;
            else if (color_type == 2) bpp = 3;
            else if (color_type == 3) bpp = 1;
            else if (color_type == 4) bpp = 2;
            else if (color_type == 6) bpp = 4;
            else { free(idat); return 0; }
            seen_ihdr = 1;
        } else if (memcmp(type, "PLTE", 4) == 0) {
            size_t n = clen <= sizeof(palette) ? clen : sizeof(palette);
            memcpy(palette, data, n);
            has_plte = 1;
        } else if (memcmp(type, "IDAT", 4) == 0) {
            if (clen > MAX_LINUX_ALLOC - idat_len) { free(idat); return 0; }
            if (idat_len + clen > idat_cap) {
                size_t next = idat_cap ? idat_cap * 2 : 16384;
                while (next < idat_len + clen) next *= 2;
                uint8_t *g = (uint8_t *)realloc(idat, next);
                if (!g) { free(idat); return 0; }
                idat = g;
                idat_cap = next;
            }
            memcpy(idat + idat_len, data, clen);
            idat_len += clen;
        } else if (memcmp(type, "IEND", 4) == 0) {
            seen_iend = 1;
            break;
        }
        pos += 12 + (size_t)clen;
    }
    if (!seen_ihdr || !seen_iend || !idat || (color_type == 3 && !has_plte)) {
        free(idat);
        return 0;
    }
    size_t stride = (size_t)w * bpp;
    size_t raw_size = (stride + 1) * (size_t)h;
    uint8_t *raw = (uint8_t *)malloc(raw_size);
    if (!raw) { free(idat); return 0; }
    z_stream zs;
    memset(&zs, 0, sizeof(zs));
    zs.next_in = idat;
    zs.avail_in = (uInt)idat_len;
    zs.next_out = raw;
    zs.avail_out = (uInt)raw_size;
    int zok = (inflateInit(&zs) == Z_OK);
    if (zok) {
        int r = inflate(&zs, Z_FINISH);
        zok = (r == Z_STREAM_END) && zs.total_out == raw_size;
        inflateEnd(&zs);
    }
    free(idat);
    if (!zok) { free(raw); return 0; }

    uint8_t *rgb = (uint8_t *)malloc((size_t)w * (size_t)h * 3);
    if (!rgb) { free(raw); return 0; }
    for (uint32_t y = 0; y < h; ++y) {
        uint8_t *row = raw + (size_t)y * (stride + 1);
        uint8_t ftype = row[0];
        uint8_t *cur = row + 1;
        uint8_t *prev = y > 0 ? raw + (size_t)(y - 1) * (stride + 1) + 1 : NULL;
        for (size_t x = 0; x < stride; ++x) {
            uint8_t a = x >= bpp ? cur[x - bpp] : 0;
            uint8_t b = prev ? prev[x] : 0;
            uint8_t c = (prev && x >= bpp) ? prev[x - bpp] : 0;
            if (ftype == 1) cur[x] = (uint8_t)(cur[x] + a);
            else if (ftype == 2) cur[x] = (uint8_t)(cur[x] + b);
            else if (ftype == 3) cur[x] = (uint8_t)(cur[x] + ((a + b) >> 1));
            else if (ftype == 4) cur[x] = (uint8_t)(cur[x] + pl_paeth(a, b, c));
            else if (ftype != 0) { free(raw); free(rgb); return 0; }
        }
        uint8_t *dst = rgb + (size_t)y * w * 3;
        for (uint32_t x = 0; x < w; ++x) {
            const uint8_t *p = cur + (size_t)x * bpp;
            if (color_type == 0 || color_type == 4) {
                dst[x * 3] = dst[x * 3 + 1] = dst[x * 3 + 2] = p[0];
            } else if (color_type == 3) {
                memcpy(dst + x * 3, palette + (size_t)p[0] * 3, 3);
            } else {
                dst[x * 3] = p[0]; dst[x * 3 + 1] = p[1]; dst[x * 3 + 2] = p[2];
            }
        }
    }
    free(raw);
    *out_w = w;
    *out_h = h;
    *out_rgb = rgb;
    return 1;
}

typedef struct {
    uint8_t *buf;
    size_t cap, len;
    uint32_t bits;
    int nbits;
    int overflow;
} JBuf;

static void jb_byte(JBuf *j, uint8_t b) {
    if (j->len >= j->cap) { j->overflow = 1; return; }
    j->buf[j->len++] = b;
}

static void jb_put_bits(JBuf *j, uint32_t val, int n) {
    j->bits = (j->bits << n) | (val & ((1u << n) - 1u));
    j->nbits += n;
    while (j->nbits >= 8) {
        j->nbits -= 8;
        uint8_t b = (uint8_t)((j->bits >> j->nbits) & 0xFFu);
        jb_byte(j, b);
        if (b == 0xFFu) jb_byte(j, 0x00u);
    }
}

static void jb_flush(JBuf *j) {
    if (j->nbits > 0) jb_put_bits(j, 0x7Fu, 8 - j->nbits);
}

static const uint8_t ZIGZAG[64] = {
     0,  1,  8, 16,  9,  2,  3, 10, 17, 24, 32, 25, 18, 11,  4,  5,
    12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13,  6,  7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
};

static const uint8_t STD_Q_Y[64] = {
    16,11,10,16,24,40,51,61, 12,12,14,19,26,58,60,55,
    14,13,16,24,40,57,69,56, 14,17,22,29,51,87,80,62,
    18,22,37,56,68,109,103,77, 24,35,55,64,81,104,113,92,
    49,64,78,87,103,121,120,101, 72,92,95,98,112,100,103,99
};

static const uint8_t STD_Q_C[64] = {
    17,18,24,47,99,99,99,99, 18,21,26,66,99,99,99,99,
    24,26,56,99,99,99,99,99, 47,66,99,99,99,99,99,99,
    99,99,99,99,99,99,99,99, 99,99,99,99,99,99,99,99,
    99,99,99,99,99,99,99,99, 99,99,99,99,99,99,99,99
};

static const uint8_t DC_Y_BITS[16] = {0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0};
static const uint8_t DC_Y_VALS[12] = {0,1,2,3,4,5,6,7,8,9,10,11};
static const uint8_t DC_C_BITS[16] = {0,3,1,1,1,1,1,1,1,1,1,0,0,0,0,0};
static const uint8_t DC_C_VALS[12] = {0,1,2,3,4,5,6,7,8,9,10,11};
static const uint8_t AC_Y_BITS[16] = {0,2,1,3,3,2,4,3,5,5,4,4,0,0,1,0x7d};
static const uint8_t AC_Y_VALS[162] = {
    0x01,0x02,0x03,0x00,0x04,0x11,0x05,0x12,0x21,0x31,0x41,0x06,0x13,0x51,0x61,0x07,
    0x22,0x71,0x14,0x32,0x81,0x91,0xa1,0x08,0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,
    0x24,0x33,0x62,0x72,0x82,0x09,0x0a,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,
    0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,
    0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,
    0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,
    0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,
    0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,
    0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,
    0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
    0xf9,0xfa
};
static const uint8_t AC_C_BITS[16] = {0,2,1,2,4,4,3,4,7,5,4,4,0,1,2,0x77};
static const uint8_t AC_C_VALS[162] = {
    0x00,0x01,0x02,0x03,0x11,0x04,0x05,0x21,0x31,0x06,0x12,0x41,0x51,0x07,0x61,0x71,
    0x13,0x22,0x32,0x81,0x08,0x14,0x42,0x91,0xa1,0xb1,0xc1,0x09,0x23,0x33,0x52,0xf0,
    0x15,0x62,0x72,0xd1,0x0a,0x16,0x24,0x34,0xe1,0x25,0xf1,0x17,0x18,0x19,0x1a,0x26,
    0x27,0x28,0x29,0x2a,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,
    0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,
    0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x82,0x83,0x84,0x85,0x86,0x87,
    0x88,0x89,0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,
    0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,
    0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,
    0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
    0xf9,0xfa
};

typedef struct { uint16_t code; uint8_t len; } Huff;

static void build_huff(const uint8_t bits[16], const uint8_t *vals, Huff tbl[256]) {
    memset(tbl, 0, 256 * sizeof(Huff));
    uint16_t code = 0;
    size_t idx = 0;
    for (int l = 1; l <= 16; ++l) {
        for (int i = 0; i < bits[l - 1]; ++i) {
            uint8_t s = vals[idx++];
            tbl[s].code = code++;
            tbl[s].len = (uint8_t)l;
        }
        code <<= 1;
    }
}

static int j_bits_size(int v) {
    int a = v < 0 ? -v : v;
    int b = 0;
    while (a > 0) { b++; a >>= 1; }
    return b;
}

static const float COS_T[8][8] = {
    { 1.00000000f,  1.00000000f,  1.00000000f,  1.00000000f,  1.00000000f,  1.00000000f,  1.00000000f,  1.00000000f},
    { 0.98078528f,  0.83146961f,  0.55557023f,  0.19509032f, -0.19509032f, -0.55557023f, -0.83146961f, -0.98078528f},
    { 0.92387953f,  0.38268343f, -0.38268343f, -0.92387953f, -0.92387953f, -0.38268343f,  0.38268343f,  0.92387953f},
    { 0.83146961f, -0.19509032f, -0.98078528f, -0.55557023f,  0.55557023f,  0.98078528f,  0.19509032f, -0.83146961f},
    { 0.70710678f, -0.70710678f, -0.70710678f,  0.70710678f,  0.70710678f, -0.70710678f, -0.70710678f,  0.70710678f},
    { 0.55557023f, -0.98078528f,  0.19509032f,  0.83146961f, -0.83146961f, -0.19509032f,  0.98078528f, -0.55557023f},
    { 0.38268343f, -0.92387953f,  0.92387953f, -0.38268343f, -0.38268343f,  0.92387953f, -0.92387953f,  0.38268343f},
    { 0.19509032f, -0.55557023f,  0.83146961f, -0.98078528f,  0.98078528f, -0.83146961f,  0.55557023f, -0.19509032f}
};

static void encode_block(JBuf *j, const float src[64], const uint8_t qt[64], int *prev_dc,
                         const Huff dc_t[256], const Huff ac_t[256]) {
    int zz[64];
    for (int k = 0; k < 64; ++k) {
        int i = ZIGZAG[k];
        int v = i / 8, u = i % 8;
        float sum = 0.0f;
        for (int y = 0; y < 8; ++y)
            for (int x = 0; x < 8; ++x)
                sum += src[y * 8 + x] * COS_T[u][x] * COS_T[v][y];
        float cu = u == 0 ? 0.70710678f : 1.0f;
        float cv = v == 0 ? 0.70710678f : 1.0f;
        float val = 0.25f * cu * cv * sum / (float)qt[k];
        zz[k] = (int)(val >= 0.0f ? val + 0.5f : val - 0.5f);
    }
    int diff = zz[0] - *prev_dc;
    *prev_dc = zz[0];
    int sz = j_bits_size(diff);
    jb_put_bits(j, dc_t[sz].code, dc_t[sz].len);
    if (sz > 0) jb_put_bits(j, (uint32_t)(diff < 0 ? diff + (1 << sz) - 1 : diff), sz);
    int last = 63;
    while (last > 0 && zz[last] == 0) last--;
    int zero = 0;
    for (int k = 1; k <= last; ++k) {
        if (zz[k] == 0) {
            zero++;
            if (zero == 16) { jb_put_bits(j, ac_t[0xF0].code, ac_t[0xF0].len); zero = 0; }
        } else {
            int asz = j_bits_size(zz[k]);
            uint8_t sym = (uint8_t)((zero << 4) | asz);
            jb_put_bits(j, ac_t[sym].code, ac_t[sym].len);
            jb_put_bits(j, (uint32_t)(zz[k] < 0 ? zz[k] + (1 << asz) - 1 : zz[k]), asz);
            zero = 0;
        }
    }
    if (last < 63) jb_put_bits(j, ac_t[0x00].code, ac_t[0x00].len);
}

static int encode_jpeg_quality(const uint8_t *rgb, uint32_t w, uint32_t h, int quality,
                               uint8_t *out_buf, size_t out_cap, size_t *out_len) {
    if (quality < 1) quality = 1;
    if (quality > 100) quality = 100;
    uint8_t qy[64], qc[64];
    int scale = quality < 50 ? 5000 / quality : 200 - quality * 2;
    for (int i = 0; i < 64; ++i) {
        int vy = (STD_Q_Y[ZIGZAG[i]] * scale + 50) / 100;
        int vc = (STD_Q_C[ZIGZAG[i]] * scale + 50) / 100;
        qy[i] = (uint8_t)(vy < 1 ? 1 : (vy > 255 ? 255 : vy));
        qc[i] = (uint8_t)(vc < 1 ? 1 : (vc > 255 ? 255 : vc));
    }
    Huff dc_y[256], dc_c[256], ac_y[256], ac_c[256];
    build_huff(DC_Y_BITS, DC_Y_VALS, dc_y);
    build_huff(DC_C_BITS, DC_C_VALS, dc_c);
    build_huff(AC_Y_BITS, AC_Y_VALS, ac_y);
    build_huff(AC_C_BITS, AC_C_VALS, ac_c);

    JBuf j = {out_buf, out_cap, 0, 0, 0, 0};
    jb_byte(&j, 0xFF); jb_byte(&j, 0xD8);
    static const uint8_t app0[18] = {0xFF,0xE0,0,16,'J','F','I','F',0,1,1,0,0,1,0,1,0,0};
    for (int i = 0; i < 18; ++i) jb_byte(&j, app0[i]);
    jb_byte(&j, 0xFF); jb_byte(&j, 0xDB); jb_byte(&j, 0); jb_byte(&j, 67); jb_byte(&j, 0);
    for (int i = 0; i < 64; ++i) jb_byte(&j, qy[i]);
    jb_byte(&j, 0xFF); jb_byte(&j, 0xDB); jb_byte(&j, 0); jb_byte(&j, 67); jb_byte(&j, 1);
    for (int i = 0; i < 64; ++i) jb_byte(&j, qc[i]);
    jb_byte(&j, 0xFF); jb_byte(&j, 0xC0); jb_byte(&j, 0); jb_byte(&j, 17); jb_byte(&j, 8);
    jb_byte(&j, (uint8_t)(h >> 8)); jb_byte(&j, (uint8_t)h);
    jb_byte(&j, (uint8_t)(w >> 8)); jb_byte(&j, (uint8_t)w);
    jb_byte(&j, 3);
    jb_byte(&j, 1); jb_byte(&j, 0x11); jb_byte(&j, 0);
    jb_byte(&j, 2); jb_byte(&j, 0x11); jb_byte(&j, 1);
    jb_byte(&j, 3); jb_byte(&j, 0x11); jb_byte(&j, 1);
    uint8_t d1[2] = {0x00, 0x01};
    const uint8_t *db[2] = {DC_Y_BITS, DC_C_BITS}, *dv[2] = {DC_Y_VALS, DC_C_VALS};
    for (int i = 0; i < 2; ++i) {
        jb_byte(&j, 0xFF); jb_byte(&j, 0xC4); jb_byte(&j, 0); jb_byte(&j, 31); jb_byte(&j, d1[i]);
        for (int k = 0; k < 16; ++k) jb_byte(&j, db[i][k]);
        for (int k = 0; k < 12; ++k) jb_byte(&j, dv[i][k]);
    }
    uint8_t a1[2] = {0x10, 0x11};
    const uint8_t *ab[2] = {AC_Y_BITS, AC_C_BITS}, *av[2] = {AC_Y_VALS, AC_C_VALS};
    for (int i = 0; i < 2; ++i) {
        jb_byte(&j, 0xFF); jb_byte(&j, 0xC4); jb_byte(&j, 0); jb_byte(&j, 181); jb_byte(&j, a1[i]);
        for (int k = 0; k < 16; ++k) jb_byte(&j, ab[i][k]);
        for (int k = 0; k < 162; ++k) jb_byte(&j, av[i][k]);
    }
    jb_byte(&j, 0xFF); jb_byte(&j, 0xDA); jb_byte(&j, 0); jb_byte(&j, 12); jb_byte(&j, 3);
    jb_byte(&j, 1); jb_byte(&j, 0x00); jb_byte(&j, 2); jb_byte(&j, 0x11); jb_byte(&j, 3); jb_byte(&j, 0x11);
    jb_byte(&j, 0); jb_byte(&j, 63); jb_byte(&j, 0);

    int dc[3] = {0, 0, 0};
    float by[64], bcb[64], bcr[64];
    for (uint32_t my = 0; my < h; my += 8) {
        for (uint32_t mx = 0; mx < w; mx += 8) {
            for (int y = 0; y < 8; ++y) {
                uint32_t sy = my + (uint32_t)y;
                if (sy >= h) sy = h - 1;
                for (int x = 0; x < 8; ++x) {
                    uint32_t sx = mx + (uint32_t)x;
                    if (sx >= w) sx = w - 1;
                    const uint8_t *p = rgb + ((size_t)sy * w + sx) * 3;
                    float r = p[0], g = p[1], b = p[2];
                    by[y * 8 + x] = 0.299f * r + 0.587f * g + 0.114f * b - 128.0f;
                    bcb[y * 8 + x] = -0.168736f * r - 0.331264f * g + 0.5f * b;
                    bcr[y * 8 + x] = 0.5f * r - 0.418688f * g - 0.081312f * b;
                }
            }
            encode_block(&j, by, qy, &dc[0], dc_y, ac_y);
            encode_block(&j, bcb, qc, &dc[1], dc_c, ac_c);
            encode_block(&j, bcr, qc, &dc[2], dc_c, ac_c);
            if (j.overflow) return 0;
        }
    }
    jb_flush(&j);
    jb_byte(&j, 0xFF); jb_byte(&j, 0xD9);
    if (j.overflow) return 0;
    *out_len = j.len;
    return 1;
}

int pc_hd_linux_encode_jpeg(
    const uint8_t *png, size_t len, uint32_t sw, uint32_t sh,
    uint32_t dw, uint32_t dh, uint32_t max_bytes,
    uint8_t *out_buf, size_t out_cap, size_t *out_len
) {
    uint32_t pw = 0, ph = 0;
    uint8_t *src = NULL;
    (void)sw; (void)sh;
    if (!pl_decode_png_rgb(png, len, &pw, &ph, &src)) return 0;
    uint8_t *dst = src;
    if (pw != dw || ph != dh) {
        dst = (uint8_t *)malloc((size_t)dw * (size_t)dh * 3);
        if (!dst) { free(src); return 0; }
        for (uint32_t y = 0; y < dh; ++y) {
            uint32_t sy = (uint32_t)(((uint64_t)y * ph) / dh);
            for (uint32_t x = 0; x < dw; ++x) {
                uint32_t sx = (uint32_t)(((uint64_t)x * pw) / dw);
                memcpy(dst + ((size_t)y * dw + x) * 3, src + ((size_t)sy * pw + sx) * 3, 3);
            }
        }
        free(src);
    }
    size_t cap = out_cap < max_bytes ? out_cap : max_bytes;
    static const int qualities[4] = {65, 50, 35, 20};
    int ok = 0;
    for (int qi = 0; qi < 4; ++qi) {
        size_t got = 0;
        if (encode_jpeg_quality(dst, dw, dh, qualities[qi], out_buf, cap, &got)) {
            *out_len = got;
            ok = 1;
            break;
        }
    }
    free(dst);
    return ok;
}
#else
typedef int pc_hd_frame_encode_linux_unused;
#endif
