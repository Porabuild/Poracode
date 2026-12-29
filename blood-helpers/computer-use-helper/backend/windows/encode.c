#define COBJMACROS
#include <windows.h>
#include <objidl.h>
#include <ocidl.h>
#include <ole2.h>
#include <wincodec.h>
#include "../../capture/resize.h"

// Keep the COM stream alive only for the lifetime of the encoded slice.
typedef struct {
    HGLOBAL block;
    IStream *stream;
    bool initialized;
} Encoded;

static void release(void *data) {
    Encoded *out = data;
    if (out->block) GlobalUnlock(out->block);
    if (out->stream) IStream_Release(out->stream);
    if (out->initialized) CoUninitialize();
    free(out);
}

bool cu_encode(CuFrame *f, int32_t width, int32_t height, bool png, int32_t quality) {
    uint8_t *pixels = f->pixels;
    if (width != f->width || height != f->height) {
        if (!cu_resize(pixels, f->width, f->height, (size_t)f->width * 4, f->scratch, width, height))
            return false;
        pixels = f->scratch;
    }
    Encoded *out = calloc(1, sizeof(*out));
    if (!out) return false;
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    out->initialized = SUCCEEDED(hr);
    IWICImagingFactory *factory = NULL;
    IWICBitmapEncoder *encoder = NULL;
    IWICBitmapFrameEncode *frame = NULL;
    IPropertyBag2 *props = NULL;
    bool ok = false;
    if ((FAILED(hr) && hr != RPC_E_CHANGED_MODE) ||
        FAILED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, &IID_IWICImagingFactory,
                                (void **)&factory)) ||
        FAILED(CreateStreamOnHGlobal(NULL, TRUE, &out->stream)) ||
        FAILED(IWICImagingFactory_CreateEncoder(
            factory, png ? &GUID_ContainerFormatPng : &GUID_ContainerFormatJpeg, NULL, &encoder)) ||
        FAILED(IWICBitmapEncoder_Initialize(encoder, out->stream, WICBitmapEncoderNoCache)) ||
        FAILED(IWICBitmapEncoder_CreateNewFrame(encoder, &frame, &props)))
        goto done;
    if (!png && props) {
        PROPBAG2 name = {0};
        name.pstrName = L"ImageQuality";
        VARIANT option;
        VariantInit(&option);
        V_VT(&option) = VT_R4;
        V_R4(&option) = (float)quality / 100.f;
        if (FAILED(IPropertyBag2_Write(props, 1, &name, &option))) goto done;
    }
    WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
    UINT w = (UINT)width, h = (UINT)height;
    if (FAILED(IWICBitmapFrameEncode_Initialize(frame, props)) ||
        FAILED(IWICBitmapFrameEncode_SetSize(frame, w, h)) ||
        FAILED(IWICBitmapFrameEncode_SetPixelFormat(frame, &format)))
        goto done;
    // Convert by row, never through an intermediate full-frame RGB bitmap.
    if (!IsEqualGUID(&format, &GUID_WICPixelFormat24bppBGR)) goto done;
    uint8_t *line = malloc((size_t)w * 3);
    if (!line) goto done;
    for (UINT y = 0; y < h; ++y) {
        const uint8_t *source = pixels + (size_t)y * w * 4;
        for (UINT x = 0; x < w; ++x) memcpy(line + 3 * x, source + 4 * x, 3);
        hr = IWICBitmapFrameEncode_WritePixels(frame, 1, w * 3, w * 3, line);
        if (FAILED(hr)) break;
    }
    free(line);
    if (FAILED(hr) || FAILED(IWICBitmapFrameEncode_Commit(frame)) ||
        FAILED(IWICBitmapEncoder_Commit(encoder)))
        goto done;
    STATSTG stat;
    if (FAILED(IStream_Stat(out->stream, &stat, STATFLAG_NONAME)) || stat.cbSize.HighPart ||
        !stat.cbSize.LowPart || FAILED(GetHGlobalFromStream(out->stream, &out->block)))
        goto done;
    f->encoded = GlobalLock(out->block);
    if (!f->encoded) {
        out->block = NULL;
        goto done;
    }
    f->encoded_bytes = stat.cbSize.LowPart;
    f->owner = out;
    f->release_encoded = release;
    ok = true;
done:
    if (props) IPropertyBag2_Release(props);
    if (frame) IWICBitmapFrameEncode_Release(frame);
    if (encoder) IWICBitmapEncoder_Release(encoder);
    if (factory) IWICImagingFactory_Release(factory);
    if (!ok) release(out);
    return ok;
}
