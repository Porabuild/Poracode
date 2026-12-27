// Called only by the UI thread following an explicit desktop Copy image
// action. No screen read, temporary file, child process or clipboard read.
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static HGLOBAL dib(const uint8_t *rgba, size_t size, int width, int height) {
    HGLOBAL data = GlobalAlloc(GMEM_MOVEABLE, sizeof(BITMAPINFOHEADER) + size);
    if (!data) return NULL;
    BITMAPINFOHEADER *header = GlobalLock(data);
    if (!header) {
        GlobalFree(data);
        return NULL;
    }
    memset(header, 0, sizeof(*header));
    header->biSize = sizeof(*header);
    header->biWidth = width;
    header->biHeight = -height;
    header->biPlanes = 1;
    header->biBitCount = 32;
    header->biCompression = BI_RGB;
    header->biSizeImage = (DWORD)size;
    uint8_t *dst = (uint8_t *)(header + 1);
    for (size_t i = 0; i < size; i += 4) {
        dst[i] = rgba[i+2];
        dst[i+1] = rgba[i+1];
        dst[i+2] = rgba[i];
        dst[i+3] = 255;
    }
    GlobalUnlock(data);
    return data;
}
#elif defined(__APPLE__)
#include <objc/runtime.h>
#include <objc/message.h>
static id get(id obj, const char *name) {
    return ((id (*)(id, SEL))objc_msgSend)(obj, sel_registerName(name));
}
static uint32_t write_png(id clipboard, const uint8_t *png, size_t size) {
    id data = ((id (*)(id, SEL, const void *, size_t))objc_msgSend)(
        (id)objc_getClass("NSData"), sel_registerName("dataWithBytes:length:"), png, size);
    id type = ((id (*)(id, SEL, const char *))objc_msgSend)(
        (id)objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), "public.png");
    id item = get((id)objc_getClass("NSPasteboardItem"), "new");
    BOOL prepared = clipboard && data && type && ((BOOL (*)(id, SEL, id, id))objc_msgSend)(
        item, sel_registerName("setData:forType:"), data, type);
    BOOL written = NO;
    if (prepared) {
        id items = ((id (*)(id, SEL, id))objc_msgSend)(
            (id)objc_getClass("NSArray"), sel_registerName("arrayWithObject:"), item);
        if (items) {
            ((intptr_t (*)(id, SEL))objc_msgSend)(clipboard, sel_registerName("clearContents"));
            written = ((BOOL (*)(id, SEL, id))objc_msgSend)(clipboard, sel_registerName("writeObjects:"), items);
        }
    }
    ((void (*)(id, SEL))objc_msgSend)(item, sel_registerName("release"));
    return written ? 1 : 0;
}
#else
#include <dlfcn.h>
#endif

uint32_t pc_share_image(const uint8_t *png, size_t png_size,
                        const uint8_t *rgba, size_t size, uint32_t width, uint32_t height) {
    if (!png || png_size < 8 || memcmp(png,"\x89PNG\r\n\x1a\n",8) ||
        !rgba || width == 0 || width > 2048 || height == 0 || height > 2048 ||
        size != (size_t)width * height * 4) return 0;
#if defined(_WIN32)
    HWND window = GetActiveWindow();
    if (!window) return 0;
    HGLOBAL data = dib(rgba, size, (int)width, (int)height);
    if (!data) return 0;
    int ok = 0;
    if (OpenClipboard(window)) {
        ok = EmptyClipboard() && SetClipboardData(CF_DIB, data);
        CloseClipboard();
    }
    if (!ok) GlobalFree(data);
    return ok ? 1 : 0;
#elif defined(__APPLE__)
    id pool = get((id)objc_getClass("NSAutoreleasePool"), "new");
    id board = get((id)objc_getClass("NSPasteboard"), "generalPasteboard");
    uint32_t ok = write_png(board, png, png_size);
    ((void (*)(id, SEL))objc_msgSend)(pool, sel_registerName("drain"));
    return ok;
#else
    // Same optional GTK runtime as the native file chooser. Copy the
    // bytes before handing them to the window system for deferred pastes.
    static void *gtk = NULL;
    if (!gtk) gtk = dlopen("libgtk-3.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!gtk) return 0;
    int (*init)(int *, char ***) = dlsym(gtk, "gtk_init_check");
    void *(*atom)(const char *, int) = dlsym(gtk, "gdk_atom_intern");
    void *(*get_board)(void *) = dlsym(gtk, "gtk_clipboard_get");
    void *(*copy)(const void *, size_t) = dlsym(gtk, "g_bytes_new");
    void *(*load)(void *, int, int, int, int, int, int) = dlsym(gtk, "gdk_pixbuf_new_from_bytes");
    void (*set_image)(void *, void *) = dlsym(gtk, "gtk_clipboard_set_image");
    void (*store)(void *) = dlsym(gtk, "gtk_clipboard_store");
    void (*unref)(void *) = dlsym(gtk, "g_bytes_unref");
    void (*release)(void *) = dlsym(gtk, "g_object_unref");
    if (!init || !atom || !get_board || !copy || !load || !set_image || !store || !unref ||
        !release || !init(NULL, NULL)) return 0;
    void *board = get_board(atom("CLIPBOARD", 0));
    if (!board) return 0;
    void *bytes = copy(rgba, size);
    if (!bytes) return 0;
    void *pixbuf = load(bytes, 0, 1, 8, (int)width, (int)height, (int)width * 4);
    unref(bytes);
    if (!pixbuf) return 0;
    set_image(board, pixbuf);
    store(board);
    release(pixbuf);
    return 1;
#endif
}
