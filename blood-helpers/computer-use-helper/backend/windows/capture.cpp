#include "win.h"
#include <cstdio>
#include <cstring>

static void release_surface(void *bitmap) {
    DeleteObject(static_cast<HBITMAP>(bitmap));
}

// Render directly into a top-down DIB. GetDIBits would require a second
// full image allocation and a driver round trip for every capture.
static bool print(HWND hwnd, CuFrame *f, int width, int height) {
    if (width <= 0 || height <= 0 || width > 32768 || height > 32768 ||
        static_cast<uint64_t>(width) * height > 67108864)
        return false;
    HDC dc = CreateCompatibleDC(nullptr);
    if (!dc) return false;
    BITMAPINFO b = {};
    b.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    b.bmiHeader.biWidth = width;
    b.bmiHeader.biHeight = -height;
    b.bmiHeader.biPlanes = 1;
    b.bmiHeader.biBitCount = 32;
    b.bmiHeader.biCompression = BI_RGB;
    if (!f->surface || f->surface_width != width || f->surface_height != height) {
        void *pixels = nullptr;
        HBITMAP bitmap = CreateDIBSection(dc, &b, DIB_RGB_COLORS, &pixels, nullptr, 0);
        if (!bitmap || !pixels) {
            if (bitmap) DeleteObject(bitmap);
            DeleteDC(dc);
            return false;
        }
        cu_adopt(f, width, height, bitmap, static_cast<uint8_t *>(pixels), release_surface, true);
    }
    f->width = width;
    f->height = height;
    HBITMAP image = static_cast<HBITMAP>(f->surface);
    bool ok = false;
    {
        // PrintWindow can report success without painting every pixel.
        memset(f->pixels, 0, f->pixel_bytes);
        HGDIOBJ old = SelectObject(dc, image);
        if (old && old != HGDI_ERROR) {
            if (PrintWindow(hwnd, dc, PW_RENDERFULLCONTENT)) {
                GdiFlush();
                ok = !cu_black(f);
            }
            SelectObject(dc, old);
        }
    }
    DeleteDC(dc);
    return ok;
}

extern "C" int32_t cu_grab(CuFrame *f, const CuWindow *w, int32_t, uint64_t token) {
    if (!cu_win_owner(w)) return CU_STALE_WINDOW;
    HWND hwnd = cu_hwnd(w);
    if (print(hwnd, f, w->frame.width, w->frame.height)) return CU_PRINT;
    if (!cu_pixels(f, w->frame.width, w->frame.height)) return CU_CAPTURE_FAILED;
    if (!pc_cu_cancelled(token) && cu_win_owner(w) && cu_wgc(hwnd, w, f, token) && !cu_black(f))
        return CU_WGC;
    snprintf(f->error, sizeof(f->error),
             "PrintWindow and Windows Graphics Capture could not capture this window in the background.");
    return CU_CAPTURE_FAILED;
}
