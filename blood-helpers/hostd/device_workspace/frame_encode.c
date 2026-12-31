// Cross-platform PNG validation, proportional resize (max 720x1280, never upscale),
// and JPEG encoding across quality ladder [65, 50, 35, 20] capped at max_bytes (256 KiB).
// Zero third-party shared libraries: macOS uses ImageIO/CoreGraphics/CoreFoundation,
// Windows uses WIC, and Linux uses frame_encode_linux.c (static vendored zlib + baseline JPEG).
// UPSTREAM(blood/static-msvc-crt): match static CRT selected by windows_release.py.
#ifdef _WIN32
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define MAX_IMAGE_DIM 8192u
#define MAX_IMAGE_ALLOC (128u * 1024u * 1024u)

static uint32_t fe_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static int fe_png_header(const uint8_t *png, size_t len, uint32_t *w, uint32_t *h) {
    static const uint8_t sig[8] = {137, 80, 78, 71, 13, 10, 26, 10};
    if (!png || len < 24) return 0;
    if (memcmp(png, sig, 8) != 0) return 0;
    if (fe_be32(png + 8) != 13 || memcmp(png + 12, "IHDR", 4) != 0) return 0;
    uint32_t sw = fe_be32(png + 16);
    uint32_t sh = fe_be32(png + 20);
    if (sw == 0 || sh == 0 || sw > MAX_IMAGE_DIM || sh > MAX_IMAGE_DIM) return 0;
    if ((uint64_t)sw * (uint64_t)sh * 4u > (uint64_t)MAX_IMAGE_ALLOC) return 0;
    *w = sw;
    *h = sh;
    return 1;
}

static void fe_fit_dims(uint32_t sw, uint32_t sh, uint32_t max_w, uint32_t max_h, uint32_t *dw, uint32_t *dh) {
    if (sw <= max_w && sh <= max_h) {
        *dw = sw;
        *dh = sh;
        return;
    }
    double sx = (double)max_w / (double)sw;
    double sy = (double)max_h / (double)sh;
    double s = sx < sy ? sx : sy;
    uint32_t w = (uint32_t)(sw * s + 0.5);
    uint32_t h = (uint32_t)(sh * s + 0.5);
    if (w < 1u) w = 1u;
    if (h < 1u) h = 1u;
    if (w > max_w) w = max_w;
    if (h > max_h) h = max_h;
    *dw = w;
    *dh = h;
}

int32_t pc_hd_frame_png_dims(const uint8_t *png, size_t len, uint32_t *out_w, uint32_t *out_h) {
    uint32_t w = 0, h = 0;
    if (!fe_png_header(png, len, &w, &h)) return 0;
    if (out_w) *out_w = w;
    if (out_h) *out_h = h;
    return 1;
}

static int fe_png_has_complete_chunks(const uint8_t *png, size_t len) {
    if (!png || len < 33) return 0;
    size_t pos = 8;
    int saw_idat = 0;
    while (pos + 12 <= len) {
        uint32_t clen = fe_be32(png + pos);
        if (clen > len - pos - 12) return 0;
        if (memcmp(png + pos + 4, "IDAT", 4) == 0) saw_idat = 1;
        else if (memcmp(png + pos + 4, "IEND", 4) == 0) return saw_idat && clen == 0;
        pos += 12 + (size_t)clen;
    }
    return 0;
}

#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <ImageIO/ImageIO.h>

static int encode_platform_jpeg(
    const uint8_t *png, size_t len, uint32_t sw, uint32_t sh,
    uint32_t dw, uint32_t dh, uint32_t max_bytes,
    uint8_t *out_buf, size_t out_cap, size_t *out_len
) {
    CFDataRef src_data = CFDataCreateWithBytesNoCopy(NULL, png, (CFIndex)len, kCFAllocatorNull);
    if (!src_data) return 0;
    CGImageSourceRef src = CGImageSourceCreateWithData(src_data, NULL);
    CFRelease(src_data);
    if (!src) return 0;
    CFStringRef uti = CGImageSourceGetType(src);
    if (!uti || CFStringCompare(uti, CFSTR("public.png"), 0) != kCFCompareEqualTo ||
        CGImageSourceGetStatusAtIndex(src, 0) != kCGImageStatusComplete) {
        CFRelease(src);
        return 0;
    }
    CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, NULL);
    CFRelease(src);
    if (!img) return 0;
    size_t iw = CGImageGetWidth(img), ih = CGImageGetHeight(img);
    if (iw != (size_t)sw || ih != (size_t)sh || iw == 0 || ih == 0 || iw > MAX_IMAGE_DIM || ih > MAX_IMAGE_DIM ||
        (uint64_t)iw * (uint64_t)ih * 4u > (uint64_t)MAX_IMAGE_ALLOC) {
        CGImageRelease(img);
        return 0;
    }
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    size_t stride = (size_t)dw * 4u;
    uint8_t *pixels = (uint8_t *)calloc((size_t)dh, stride);
    CGContextRef ctx = (rgb && pixels) ? CGBitmapContextCreate(
        pixels, dw, dh, 8, stride, rgb,
        kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst
    ) : NULL;
    if (!ctx) {
        if (rgb) CGColorSpaceRelease(rgb);
        free(pixels);
        CGImageRelease(img);
        return 0;
    }
    CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
    CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)dw, (CGFloat)dh), img);
    CGImageRelease(img);
    CGImageRef scaled = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    CGColorSpaceRelease(rgb);
    free(pixels);
    if (!scaled) return 0;

    static const int qualities[4] = {65, 50, 35, 20};
    int ok = 0;
    for (int qi = 0; qi < 4; ++qi) {
        CFMutableDataRef dest_data = CFDataCreateMutable(NULL, 0);
        CGImageDestinationRef dest = dest_data
            ? CGImageDestinationCreateWithData(dest_data, CFSTR("public.jpeg"), 1, NULL)
            : NULL;
        if (!dest) {
            if (dest_data) CFRelease(dest_data);
            break;
        }
        double ratio = (double)qualities[qi] / 100.0;
        CFNumberRef qnum = CFNumberCreate(NULL, kCFNumberDoubleType, &ratio);
        const void *keys[1] = {kCGImageDestinationLossyCompressionQuality};
        const void *vals[1] = {qnum};
        CFDictionaryRef opts = qnum ? CFDictionaryCreate(
            NULL, keys, vals, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
        ) : NULL;
        CGImageDestinationAddImage(dest, scaled, opts);
        Boolean fin = CGImageDestinationFinalize(dest);
        if (opts) CFRelease(opts);
        if (qnum) CFRelease(qnum);
        CFRelease(dest);
        if (fin) {
            size_t got = (size_t)CFDataGetLength(dest_data);
            if (got > 0 && got <= max_bytes && got <= out_cap) {
                memcpy(out_buf, CFDataGetBytePtr(dest_data), got);
                *out_len = got;
                ok = 1;
                CFRelease(dest_data);
                break;
            }
        }
        CFRelease(dest_data);
    }
    CGImageRelease(scaled);
    return ok;
}

#elif defined(_WIN32)
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objidl.h>
#include <ocidl.h>
#include <ole2.h>
#include <wincodec.h>

static int encode_platform_jpeg(
    const uint8_t *png, size_t len, uint32_t sw, uint32_t sh,
    uint32_t dw, uint32_t dh, uint32_t max_bytes,
    uint8_t *out_buf, size_t out_cap, size_t *out_len
) {
    (void)sw;
    (void)sh;
    if (len > UINT32_MAX) return 0;
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    int did_init = SUCCEEDED(hr);
    if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) return 0;
    IWICImagingFactory *factory = NULL;
    IWICStream *in_stream = NULL;
    IWICBitmapDecoder *dec = NULL;
    IWICBitmapFrameDecode *src_frame = NULL;
    IWICBitmapScaler *scaler = NULL;
    IWICFormatConverter *conv = NULL;
    int ok = 0;
    if (FAILED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, &IID_IWICImagingFactory, (void **)&factory)) ||
        FAILED(IWICImagingFactory_CreateStream(factory, &in_stream)) ||
        FAILED(IWICStream_InitializeFromMemory(in_stream, (WICInProcPointer)png, (DWORD)len)) ||
        FAILED(IWICImagingFactory_CreateDecoderFromStream(factory, (IStream *)in_stream, NULL, WICDecodeMetadataCacheOnLoad, &dec)) ||
        FAILED(IWICBitmapDecoder_GetFrame(dec, 0, &src_frame))) {
        goto cleanup;
    }
    GUID container = {0};
    UINT wic_w = 0, wic_h = 0;
    if (FAILED(IWICBitmapDecoder_GetContainerFormat(dec, &container)) ||
        !IsEqualGUID(&container, &GUID_ContainerFormatPng) ||
        FAILED(IWICBitmapFrameDecode_GetSize(src_frame, &wic_w, &wic_h)) ||
        wic_w != sw || wic_h != sh) {
        goto cleanup;
    }
    if (FAILED(IWICImagingFactory_CreateBitmapScaler(factory, &scaler)) ||
        FAILED(IWICBitmapScaler_Initialize(scaler, (IWICBitmapSource *)src_frame, dw, dh, WICBitmapInterpolationModeFant)) ||
        FAILED(IWICImagingFactory_CreateFormatConverter(factory, &conv)) ||
        FAILED(IWICFormatConverter_Initialize(conv, (IWICBitmapSource *)scaler, &GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone, NULL, 0.0, WICBitmapPaletteTypeCustom))) {
        goto cleanup;
    }
    static const int qualities[4] = {65, 50, 35, 20};
    for (int qi = 0; qi < 4; ++qi) {
        IStream *out_stream = NULL;
        IWICBitmapEncoder *enc = NULL;
        IWICBitmapFrameEncode *dst_frame = NULL;
        IPropertyBag2 *props = NULL;
        if (FAILED(CreateStreamOnHGlobal(NULL, TRUE, &out_stream)) ||
            FAILED(IWICImagingFactory_CreateEncoder(factory, &GUID_ContainerFormatJpeg, NULL, &enc)) ||
            FAILED(IWICBitmapEncoder_Initialize(enc, out_stream, WICBitmapEncoderNoCache)) ||
            FAILED(IWICBitmapEncoder_CreateNewFrame(enc, &dst_frame, &props))) {
            goto iter_clean;
        }
        if (props) {
            PROPBAG2 name = {0};
            name.pstrName = L"ImageQuality";
            VARIANT v;
            VariantInit(&v);
            V_VT(&v) = VT_R4;
            V_R4(&v) = (float)qualities[qi] / 100.f;
            if (FAILED(IPropertyBag2_Write(props, 1, &name, &v))) goto iter_clean;
        }
        if (FAILED(IWICBitmapFrameEncode_Initialize(dst_frame, props)) ||
            FAILED(IWICBitmapFrameEncode_SetSize(dst_frame, dw, dh)) ||
            FAILED(IWICBitmapFrameEncode_WriteSource(dst_frame, (IWICBitmapSource *)conv, NULL)) ||
            FAILED(IWICBitmapFrameEncode_Commit(dst_frame)) ||
            FAILED(IWICBitmapEncoder_Commit(enc))) {
            goto iter_clean;
        }
        STATSTG st = {0};
        HGLOBAL hmem = NULL;
        if (SUCCEEDED(IStream_Stat(out_stream, &st, STATFLAG_NONAME)) &&
            st.cbSize.HighPart == 0 && st.cbSize.LowPart > 0 &&
            st.cbSize.LowPart <= max_bytes && st.cbSize.LowPart <= out_cap &&
            SUCCEEDED(GetHGlobalFromStream(out_stream, &hmem))) {
            void *p = GlobalLock(hmem);
            if (p) {
                memcpy(out_buf, p, (size_t)st.cbSize.LowPart);
                GlobalUnlock(hmem);
                *out_len = (size_t)st.cbSize.LowPart;
                ok = 1;
            }
        }
iter_clean:
        if (props) IPropertyBag2_Release(props);
        if (dst_frame) IWICBitmapFrameEncode_Release(dst_frame);
        if (enc) IWICBitmapEncoder_Release(enc);
        if (out_stream) IStream_Release(out_stream);
        if (ok) break;
    }
cleanup:
    if (conv) IWICFormatConverter_Release(conv);
    if (scaler) IWICBitmapScaler_Release(scaler);
    if (src_frame) IWICBitmapFrameDecode_Release(src_frame);
    if (dec) IWICBitmapDecoder_Release(dec);
    if (in_stream) IWICStream_Release(in_stream);
    if (factory) IWICImagingFactory_Release(factory);
    if (did_init) CoUninitialize();
    return ok;
}

#else
extern int pc_hd_linux_encode_jpeg(
    const uint8_t *png, size_t len, uint32_t sw, uint32_t sh,
    uint32_t dw, uint32_t dh, uint32_t max_bytes,
    uint8_t *out_buf, size_t out_cap, size_t *out_len
);

static int encode_platform_jpeg(
    const uint8_t *png, size_t len, uint32_t sw, uint32_t sh,
    uint32_t dw, uint32_t dh, uint32_t max_bytes,
    uint8_t *out_buf, size_t out_cap, size_t *out_len
) {
    return pc_hd_linux_encode_jpeg(png, len, sw, sh, dw, dh, max_bytes, out_buf, out_cap, out_len);
}
#endif

int32_t pc_hd_frame_encode_jpeg(
    const uint8_t *png, size_t len,
    uint32_t max_w, uint32_t max_h, uint32_t max_bytes,
    uint8_t *out_buf, size_t out_cap,
    size_t *out_len, uint32_t *out_w, uint32_t *out_h
) {
    uint32_t sw = 0, sh = 0, dw = 0, dh = 0;
    if (!out_buf || out_cap == 0 || max_w == 0 || max_h == 0 || max_bytes == 0) return 0;
    if (!fe_png_header(png, len, &sw, &sh)) return 0;
    if (!fe_png_has_complete_chunks(png, len)) return 0;
    fe_fit_dims(sw, sh, max_w, max_h, &dw, &dh);
    size_t got = 0;
    if (!encode_platform_jpeg(png, len, sw, sh, dw, dh, max_bytes, out_buf, out_cap, &got)) {
        return 0;
    }
    if (out_len) *out_len = got;
    if (out_w) *out_w = dw;
    if (out_h) *out_h = dh;
    return 1;
}
