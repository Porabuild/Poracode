#include "../linux.h"
#include <X11/extensions/Xcomposite.h>
#include <X11/Xutil.h>
#include <stdio.h>
#include <string.h>

static uint8_t component(unsigned long pixel, unsigned long mask) {
    if (!mask) return 0;
    pixel &= mask;
    while (!(mask & 1)) {
        mask >>= 1;
        pixel >>= 1;
    }
    return (uint8_t)((pixel * 255 + mask / 2) / mask);
}

static void release_image(void *object) {
    XImage *image = object;
    XDestroyImage(image);
}

static bool pixels(CuFrame *f, Display *d, Pixmap pixmap, Window window, uint64_t token) {
    Window root;
    int x, y;
    unsigned width, height, border, depth;
    XWindowAttributes attrs;
    if (!XGetWindowAttributes(d, window, &attrs) || !attrs.visual ||
        !XGetGeometry(d, pixmap, &root, &x, &y, &width, &height, &border, &depth) ||
        !width || !height || width > 32768 || height > 32768 || (uint64_t)width * height > 67108864)
        return false;
    XImage *image = XGetImage(d, pixmap, 0, 0, width, height, AllPlanes, ZPixmap);
    if (!image) return false;
    bool ok = true;
    Visual *v = attrs.visual;
    bool native = image->byte_order == LSBFirst && image->bits_per_pixel == 32 && v->blue_mask == 255 &&
                  v->green_mask == 0xff00 && v->red_mask == 0xff0000;
    if (native && image->data && image->bytes_per_line == (int)width * 4) {
        cu_adopt(f, (int32_t)width, (int32_t)height, image, (uint8_t *)image->data, release_image, false);
        return true;
    }
    if (!cu_pixels(f, (int32_t)width, (int32_t)height)) {
        XDestroyImage(image);
        return false;
    }
    for (unsigned j = 0; j < height; j++) {
        if (pc_cu_cancelled(token)) {
            ok = false;
            break;
        }
        uint8_t *dest = f->pixels + 4 * (size_t)j * width;
        if (native) {
            memcpy(dest, image->data + (size_t)j * image->bytes_per_line, 4 * (size_t)width);
            continue;
        }
        for (unsigned i = 0; i < width; ++i) {
            unsigned long pixel = XGetPixel(image, i, j);
            dest[4 * i] = component(pixel, v->blue_mask);
            dest[4 * i + 1] = component(pixel, v->green_mask);
            dest[4 * i + 2] = component(pixel, v->red_mask);
            dest[4 * i + 3] = 255;
        }
    }
    XDestroyImage(image);
    return ok;
}

int32_t cu_grab(CuFrame *f, const CuWindow *w, int32_t method, uint64_t token) {
    (void)method;
    if (w->flags & CU_ATSPI) return cu_portal_capture(f, w, token);
    Display *d = cu_xopen();
    if (!d) return CU_CAPTURE_FAILED;
    int event, err, major, minor;
    XTarget target;
    int result = CU_CAPTURE_FAILED;
    if (!cu_xowner(d, w, &target))
        result = CU_STALE_WINDOW;
    else if (XCompositeQueryExtension(d, &event, &err) && XCompositeQueryVersion(d, &major, &minor)) {
        // Only use a pixmap redirected by the compositor. Never fall back
        // to reading the desktop behind a hidden or unredirected window.
        Pixmap pixmap = XCompositeNameWindowPixmap(d, target.frame);
        if (cu_xsync(d) && pixmap) {
            if (pixels(f, d, pixmap, target.frame, token) && !cu_black(f)) result = CU_XCOMPOSITE;
            XFreePixmap(d, pixmap);
        }
    }
    XCloseDisplay(d);
    if (result == CU_CAPTURE_FAILED)
        snprintf(f->error, sizeof(f->error), "XComposite could not capture this window in the background.");
    return result;
}
