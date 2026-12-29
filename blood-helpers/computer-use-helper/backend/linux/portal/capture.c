#include "coordinates.h"
#include "request.h"
#include "../../../capture/resize.h"
#include "image.h"
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

static int problem(CuFrame *f, const char *message) {
    g_strlcpy(f->error, message, sizeof(f->error));
    return CU_CAPTURE_FAILED;
}

static bool crop(CuFrame *f, CuPhoto *image, const CuWindow *w, uint64_t token) {
    int width = image->width, height = image->height;
    CuRect desktop = {0, 0, width, height};
    (void)cu_desktop_bounds(&desktop);
    if (desktop.width <= 0 || desktop.height <= 0) return false;
    double sx = (double)width / desktop.width, sy = (double)height / desktop.height;
    double x = round(((double)w->frame.x - desktop.x) * sx), y = round(((double)w->frame.y - desktop.y) * sy);
    if (x < 0 || y < 0 || x >= width || y >= height || pc_cu_cancelled(token)) return false;
    int cw = (int)CLAMP(round(w->frame.width * sx), 1, width - x);
    int ch = (int)CLAMP(round(w->frame.height * sy), 1, height - y);
    if (!cu_pixels(f, w->frame.width, w->frame.height)) return false;
    size_t stride = (size_t)width * 4;
    const uint8_t *source = image->pixels + (size_t)y * stride + (size_t)x * 4;
    if (cw != f->width || ch != f->height)
        return cu_resize(source, cw, ch, stride, f->pixels, f->width, f->height);
    for (int j = 0; j < ch; ++j)
        memcpy(f->pixels + (size_t)j * cw * 4, source + j * stride, (size_t)cw * 4);
    return true;
}

int cu_portal_capture(CuFrame *f, const CuWindow *w, uint64_t token) {
    GDBusConnection *bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
    if (!bus) return problem(f, "Wayland portal could not request screenshot: no session bus");
    GVariantBuilder options;
    g_variant_builder_init(&options, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&options, "{sv}", "interactive", g_variant_new_boolean(FALSE));
    g_variant_builder_add(&options, "{sv}", "modal", g_variant_new_boolean(FALSE));
    GVariant *reply =
        cu_request(bus, "org.freedesktop.portal.Screenshot", "Screenshot", NULL, &options, token);
    g_object_unref(bus);
    const char *uri;
    CuPhoto image = {0};
    if (reply && !pc_cu_cancelled(token) && g_variant_lookup(reply, "uri", "&s", &uri))
        cu_load_photo(&image, uri, token);
    if (reply) g_variant_unref(reply);
    if (!image.pixels) return problem(f, "Wayland portal could not capture screenshot: no usable local image");
    bool ok = crop(f, &image, w, token);
    free(image.pixels);
    return ok ? CU_PORTAL
              : problem(f, "The target window is outside the monitors shared through the Wayland portal.");
}
