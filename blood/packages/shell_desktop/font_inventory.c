// Device-local discovery only. No path, font bytes, account name or
// network handle is returned. Bound a NUL-delimited list of family names.
#include <stddef.h>
#include <stdint.h>
#include <string.h>

typedef struct {
    uint8_t *bytes;
    size_t size;
    size_t written;
    int overflow;
} FamilyBuffer;

static int append_family(FamilyBuffer *b, const char *name, size_t n) {
    if (!n || n > 1024 || memchr(name, 0, n)) return 1;
    if (n >= b->size - b->written) {
        b->overflow = 1;
        return 0;
    }
    memcpy(b->bytes + b->written, name, n);
    b->written += n;
    b->bytes[b->written++] = 0;
    return 1;
}

#if defined(__APPLE__)
#include <CoreFoundation/CoreFoundation.h>
#include <CoreText/CoreText.h>

static int load_families(FamilyBuffer *b) {
    CFArrayRef names = CTFontManagerCopyAvailableFontFamilyNames();
    if (!names) return 0;
    const CFIndex count = CFArrayGetCount(names);
    for (CFIndex i = 0; i < count; ++i) {
        CFStringRef s = (CFStringRef)CFArrayGetValueAtIndex(names, i);
        char name[1024];
        CFIndex used = 0;
        const CFIndex length = CFStringGetLength(s);
        if (CFStringGetBytes(s, CFRangeMake(0, length), kCFStringEncodingUTF8,
                             0, false, (UInt8 *)name, sizeof(name), &used) != length) continue;
        if (!append_family(b, name, (size_t)used)) break;
    }
    CFRelease(names);
    return 1;
}
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static int CALLBACK receive_family(const LOGFONTW *f, const TEXTMETRICW *metrics, DWORD type, LPARAM data) {
    (void)metrics;
    (void)type;
    if (f->lfFaceName[0] == L'@') return 1;
    char name[4 * LF_FACESIZE + 1];
    const int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
        f->lfFaceName, -1, name, sizeof(name), NULL, NULL);
    return n <= 1 || append_family((FamilyBuffer *)data, name, (size_t)n - 1);
}
static int load_families(FamilyBuffer *b) {
    HDC dc = GetDC(NULL);
    if (!dc) return 0;
    LOGFONTW spec = {0};
    spec.lfCharSet = DEFAULT_CHARSET;
    const int ok = EnumFontFamiliesExW(dc, &spec, receive_family, (LPARAM)b, 0);
    ReleaseDC(NULL, dc);
    return ok != 0;
}
#else
#include <dlfcn.h>
// Use the same optional fontconfig runtime as ui on Linux. Only request
// family names. Keep the public FcFontSet layout local to this ABI shim.
typedef struct _FcPattern FcPattern;
typedef struct _FcConfig FcConfig;
typedef struct _FcObjectSet FcObjectSet;
typedef struct { int nfont, sfont; FcPattern **fonts; } FcFontSet;
static int load_families(FamilyBuffer *b) {
    void *lib = dlopen("libfontconfig.so.1", RTLD_LOCAL | RTLD_NOW);
    if (!lib) return 0;
    FcPattern *(*create)(void) = dlsym(lib, "FcPatternCreate");
    void (*drop)(FcPattern *) = dlsym(lib, "FcPatternDestroy");
    FcObjectSet *(*fields)(const char *, ...) = dlsym(lib, "FcObjectSetBuild");
    void (*release)(FcObjectSet *) = dlsym(lib, "FcObjectSetDestroy");
    FcFontSet *(*list)(FcConfig *, FcPattern *, FcObjectSet *) = dlsym(lib, "FcFontList");
    void (*finish)(FcFontSet *) = dlsym(lib, "FcFontSetDestroy");
    int (*get)(const FcPattern *, const char *, int, unsigned char **) = dlsym(lib, "FcPatternGetString");
    int ok = 0;
    if (create && drop && fields && release && list && finish && get) {
        FcPattern *match = create();
        FcObjectSet *set = fields("family", (const char *)NULL);
        FcFontSet *result = match && set ? list(NULL, match, set) : NULL;
        if (result) {
            for (int i = 0; i < result->nfont; ++i) {
                unsigned char *family = NULL;
                if (get(result->fonts[i], "family", 0, &family) == 0 && family &&
                    !append_family(b, (const char *)family, strlen((const char *)family))) break;
            }
            finish(result);
            ok = 1;
        }
        if (set) release(set);
        if (match) drop(match);
    }
    dlclose(lib);
    return ok;
}
#endif

uint32_t pc_font_families(uint8_t *bytes, size_t cap) {
    FamilyBuffer b = { bytes, cap, 0, 0 };
    if (!bytes || !cap || cap > UINT32_MAX || !load_families(&b) || b.overflow) return UINT32_MAX;
    return (uint32_t)b.written;
}
