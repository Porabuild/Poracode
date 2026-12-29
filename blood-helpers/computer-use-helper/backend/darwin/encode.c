#include "../../capture/frame.h"
#include <Accelerate/Accelerate.h>
#include <CoreGraphics/CoreGraphics.h>
#include <ImageIO/ImageIO.h>

static void release_data(void *data) {
    CFRelease(data);
}

bool cu_encode(CuFrame *f, int32_t w, int32_t h, bool png, int32_t quality) {
    uint8_t *pixels = f->pixels;
    if (w != f->width || h != f->height) {
        vImage_Buffer source = {f->pixels, f->height, f->width, (size_t)f->width * 4};
        vImage_Buffer dest = {f->scratch, h, w, (size_t)w * 4};
        if (vImageScale_ARGB8888(&source, &dest, NULL, kvImageNoFlags) != kvImageNoError) return false;
        pixels = f->scratch;
    }
    // A non-owning provider is valid through synchronous finalization. Skip
    // the fourth byte, including for PrintWindow-like input with zero alpha.
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    CGDataProviderRef data = CGDataProviderCreateWithData(NULL, pixels, (size_t)w * h * 4, NULL);
    CGImageRef image = data && rgb ? CGImageCreate(w, h, 8, 32, (size_t)w * 4, rgb,
                                                   kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst,
                                                   data, NULL, false, kCGRenderingIntentDefault)
                                   : NULL;
    if (rgb) CGColorSpaceRelease(rgb);
    if (data) CGDataProviderRelease(data);
    if (!image) return false;
    CFMutableDataRef bytes = CFDataCreateMutable(NULL, 0);
    CGImageDestinationRef dest = bytes ? CGImageDestinationCreateWithData(
                                             bytes, png ? CFSTR("public.png") : CFSTR("public.jpeg"), 1, NULL)
                                       : NULL;
    bool ok = false;
    if (dest) {
        double ratio = quality / 100.0;
        // Adjacent screen rows usually share long spans of pixels. Use the
        // previous row as the predictor without a per-row filter search.
        int filters = IMAGEIO_PNG_FILTER_UP;
        CFNumberRef value = png ? CFNumberCreate(NULL, kCFNumberIntType, &filters)
                                : CFNumberCreate(NULL, kCFNumberDoubleType, &ratio);
        const void *keys[] = {png ? kCGImagePropertyPNGCompressionFilter
                                  : kCGImageDestinationLossyCompressionQuality};
        const void *values[] = {value};
        CFDictionaryRef options =
            value ? CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks,
                                       &kCFTypeDictionaryValueCallBacks)
                  : NULL;
        if (png && options) {
            keys[0] = kCGImagePropertyPNGDictionary;
            values[0] = options;
            CFDictionaryRef nested = CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks,
                                                        &kCFTypeDictionaryValueCallBacks);
            CFRelease(options);
            options = nested;
        }
        CGImageDestinationAddImage(dest, image, options);
        ok = CGImageDestinationFinalize(dest);
        if (options) CFRelease(options);
        if (value) CFRelease(value);
        CFRelease(dest);
    }
    CGImageRelease(image);
    if (!ok) {
        if (bytes) CFRelease(bytes);
        return false;
    }
    f->owner = bytes;
    f->release_encoded = release_data;
    f->encoded = CFDataGetBytePtr(bytes);
    f->encoded_bytes = (size_t)CFDataGetLength(bytes);
    return true;
}
