// UPSTREAM(blood/static-msvc-crt): use the same CRT as the other adapters.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#endif
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

int hd_thumb_png(const uint8_t *, size_t, uint8_t **, uint32_t *, uint32_t *, int *);
int hd_thumb_write(const uint8_t *, uint32_t, uint32_t, int);

static uint16_t u16(const uint8_t *p, int le) {
    return le ? (uint16_t)(p[0] | p[1] << 8) : (uint16_t)(p[0] << 8 | p[1]);
}
static uint32_t u32(const uint8_t *p, int le) {
    return (uint32_t)u16(p + (le ? 2 : 0), le) << 16 | u16(p + (le ? 0 : 2), le);
}

// Only the first IFD's inline orientation is relevant. Never follow linked
// directories, embedded image offsets, or profile data from the input.
int hd_thumb_orientation(const uint8_t *tiff, size_t n) {
    if (n < 8) return 1;
    int le = !memcmp(tiff, "II", 2);
    if ((!le && memcmp(tiff, "MM", 2)) || u16(tiff + 2, le) != 42) return 1;
    size_t off = u32(tiff + 4, le);
    if (off < 8 || off > n - 2) return 1;
    uint16_t count = u16(tiff + off, le);
    off += 2;
    for (; count && n - off >= 12; --count, off += 12) {
        const uint8_t *p = tiff + off;
        if (u16(p, le) == 0x112 && u16(p + 2, le) == 3 && u32(p + 4, le) == 1) {
            int value = u16(p + 8, le);
            return value >= 1 && value <= 8 ? value : 1;
        }
    }
    return 1;
}

// Check dimensions before giving a decoder a chance to allocate a raster.
static int jpeg_header(const uint8_t *data, size_t n, uint32_t *w, uint32_t *h, int *orientation) {
    size_t at = 2;
    while (at < n && data[at] == 0xff) {
        while (at < n && data[at] == 0xff) ++at;
        if (n - at < 3) break;
        unsigned marker = data[at++];
        size_t size = u16(data + at, 0);
        if (size < 2 || size > n - at) return 6;
        if (marker == 0xe1 && size >= 8 && !memcmp(data + at + 2, "Exif\0\0", 6)) {
            *orientation = hd_thumb_orientation(data + at + 8, size - 8);
        }
        if (marker == 0xc0 || marker == 0xc1 || marker == 0xc2) {
            if (size < 8 || *w || *h) return 6;
            *h = u16(data + at + 3, 0);
            *w = u16(data + at + 5, 0);
            if (!*w || !*h || (uint64_t)*w * *h > 67108864) return 3;
        }
        at += size;
        if (marker == 0xda) {
            if (!*w || !*h) return 6;
            for (; at + 1 < n; ++at) {
                if (data[at] == 0xff && data[at+1] == 0xd9) return 0;
            }
            break;
        }
    }
    return 6;
}

#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <ImageIO/ImageIO.h>

static int decode_jpeg(const uint8_t *data, size_t n, uint32_t w, uint32_t h, uint8_t **out) {
    CFDataRef bytes = CFDataCreateWithBytesNoCopy(NULL, data, (CFIndex)n, kCFAllocatorNull);
    if (!bytes) return 6;
    CGImageSourceRef src = CGImageSourceCreateWithData(bytes, NULL);
    CFRelease(bytes);
    if (!src) return 6;
    CFStringRef type = CGImageSourceGetType(src);
    CGImageRef image = type && CFEqual(type, CFSTR("public.jpeg")) &&
        CGImageSourceGetStatusAtIndex(src, 0) == kCGImageStatusComplete
        ? CGImageSourceCreateImageAtIndex(src, 0, NULL) : NULL;
    CFRelease(src);
    if (!image) return 6;
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    uint8_t *pixels = calloc((size_t)w * h, 4);
    CGContextRef ctx = rgb && pixels && CGImageGetWidth(image) == w && CGImageGetHeight(image) == h
        ? CGBitmapContextCreate(pixels, w, h, 8, (size_t)w * 4, rgb,
            kCGBitmapByteOrder32Big | kCGImageAlphaPremultipliedLast) : NULL;
    if (rgb) CGColorSpaceRelease(rgb);
    if (ctx) {
        CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), image);
        CGContextRelease(ctx);
        *out = pixels;
    } else free(pixels);
    CGImageRelease(image);
    return *out ? 0 : 6;
}

#elif defined(_WIN32)
#include <windows.h>
#include <objidl.h>
#include <ocidl.h>
#include <ole2.h>
#include <wincodec.h>

static int decode_jpeg(const uint8_t *data, size_t n, uint32_t w, uint32_t h, uint8_t **out) {
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) return 6;
    IWICImagingFactory *factory = NULL;
    IWICStream *stream = NULL;
    IWICBitmapDecoder *decoder = NULL;
    IWICBitmapFrameDecode *frame = NULL;
    IWICFormatConverter *convert = NULL;
    UINT width = 0, height = 0;
    if (SUCCEEDED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER,
            &IID_IWICImagingFactory, (void **)&factory)) &&
        SUCCEEDED(IWICImagingFactory_CreateStream(factory, &stream)) &&
        SUCCEEDED(IWICStream_InitializeFromMemory(stream, (WICInProcPointer)data, (DWORD)n)) &&
        SUCCEEDED(IWICImagingFactory_CreateDecoder(factory, &GUID_ContainerFormatJpeg, NULL, &decoder)) &&
        SUCCEEDED(IWICBitmapDecoder_Initialize(decoder, (IStream *)stream, WICDecodeMetadataCacheOnDemand)) &&
        SUCCEEDED(IWICBitmapDecoder_GetFrame(decoder, 0, &frame)) &&
        SUCCEEDED(IWICBitmapFrameDecode_GetSize(frame, &width, &height)) && width == w && height == h &&
        SUCCEEDED(IWICImagingFactory_CreateFormatConverter(factory, &convert)) &&
        SUCCEEDED(IWICFormatConverter_Initialize(convert, (IWICBitmapSource *)frame, &GUID_WICPixelFormat32bppRGBA,
            WICBitmapDitherTypeNone, NULL, 0.0, WICBitmapPaletteTypeCustom))) {
        UINT len = w * h * 4;
        uint8_t *pixels = malloc(len);
        if (pixels && SUCCEEDED(IWICFormatConverter_CopyPixels(convert, NULL, w * 4, len, pixels))) *out = pixels;
        else free(pixels);
    }
    if (convert) IWICFormatConverter_Release(convert);
    if (frame) IWICBitmapFrameDecode_Release(frame);
    if (decoder) IWICBitmapDecoder_Release(decoder);
    if (stream) IWICStream_Release(stream);
    if (factory) IWICImagingFactory_Release(factory);
    if (SUCCEEDED(hr)) CoUninitialize();
    return *out ? 0 : 6;
}
#else
static int decode_jpeg(const uint8_t *data, size_t n, uint32_t w, uint32_t h, uint8_t **out) {
    (void)data; (void)n; (void)w; (void)h; (void)out;
    // The standalone musl host does not link a JPEG decoder.
    return 4;
}
#endif

static uint8_t channel(double value) {
    return value < 0 ? 0 : value >= 255 ? 255 : (uint8_t)(value + 0.5);
}

// Separable Lanczos3 with premultiplied alpha. Reuse each kernel across
// all lines and transpose on each pass for contiguous source reads.
static int resize_pass(uint8_t **pixels, uint32_t src, uint32_t dst, uint32_t lines, int last) {
    const double pi = 3.14159265358979323846;
    double scale = (double)src / dst;
    uint8_t *next = malloc((size_t)dst * lines * 4);
    size_t taps = (size_t)(scale * 6) + 3;
    double *weights = malloc(taps * sizeof(double));
    if (!next || !weights) { free(next); free(weights); return 0; }
    for (uint32_t x = 0; x < dst; ++x) {
        double center = (x + 0.5) * scale - 0.5;
        int left = (int)ceil(center - scale * 3);
        int right = (int)floor(center + scale * 3);
        if (left < 0) left = 0;
        if (right >= (int)src) right = (int)src - 1;
        double total = 0;
        for (int i = left; i <= right; ++i) {
            double t = (i - center) * pi / scale;
            double weight = t == 0 ? 1 : sin(t) * sin(t / 3) * 3 / (t * t);
            weights[i - left] = weight;
            total += weight;
        }
        for (uint32_t y = 0; y < lines; ++y) {
            const uint8_t *row = *pixels + (size_t)y * src * 4;
            double sum[4] = {0};
            for (int i = left; i <= right; ++i) {
                const uint8_t *p = row + i * 4;
                double weight = weights[i - left];
                sum[3] += p[3] * weight;
                if (!last) weight *= p[3] / 255.0;
                for (int k = 0; k < 3; ++k) sum[k] += p[k] * weight;
            }
            uint8_t *d = next + ((size_t)x * lines + y) * 4;
            d[3] = channel(sum[3] / total);
            for (int k = 0; k < 3; ++k) d[k] = !last ? channel(sum[k] / total) :
                d[3] ? channel(sum[k] * 255 / sum[3]) : 0;
        }
    }
    free(weights);
    free(*pixels);
    *pixels = next;
    return 1;
}

int32_t pc_hd_thumbnail(const uint8_t *data, size_t n, uint32_t px) {
    if (!data || n < 8 || n > 67108864 || !px || px > 4096) return 1;
    uint32_t w = 0, h = 0;
    int orientation = 1;
    uint8_t *pixels = NULL;
    int rc;
    if (!memcmp(data, "\x89PNG\r\n\x1a\n", 8)) {
        rc = hd_thumb_png(data, n, &pixels, &w, &h, &orientation);
    } else if (data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff) {
        rc = jpeg_header(data, n, &w, &h, &orientation);
        if (!rc) rc = decode_jpeg(data, n, w, h, &pixels);
    } else return 1;
    if (rc) return rc;
    if (w > px && h > px) {
        uint32_t min_side = w < h ? w : h;
        uint32_t dw = (uint32_t)(((uint64_t)w * px + min_side / 2) / min_side);
        uint32_t dh = (uint32_t)(((uint64_t)h * px + min_side / 2) / min_side);
        if (!resize_pass(&pixels, w, dw, h, 0) || !resize_pass(&pixels, h, dh, dw, 1)) rc = 6;
        w = dw;
        h = dh;
    }
    if (!rc) rc = hd_thumb_write(pixels, w, h, orientation);
    free(pixels);
    return rc;
}
