// Hand a validated link from a user gesture to the OS URL handler. Never
// build a shell command, open a local file or interpret an arbitrary scheme.
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#elif defined(__APPLE__)
#include <objc/message.h>
#include <objc/runtime.h>
#else
#include <dlfcn.h>
#endif

uint32_t pc_open_https(const uint8_t *input, size_t count) {
    if (!input || count <= 8 || count > 2048 || memcmp(input, "https://", 8)) return 0;
    for (size_t i = 8; i < count; ++i) {
        uint8_t c = input[i];
        if (c <= 32 || c == 127 || c == '\\' || c == '"' || c == '<' || c == '>') return 0;
    }
    char link[2049];
    memcpy(link, input, count);
    link[count] = 0;
#if defined(_WIN32)
    wchar_t uri[2049];
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, link, -1, uri, 2049)) return 0;
    return (INT_PTR)ShellExecuteW(GetActiveWindow(), L"open", uri, NULL, NULL, SW_SHOWNORMAL) > 32;
#elif defined(__APPLE__)
    id string = ((id (*)(id, SEL, const char *))objc_msgSend)(
        (id)objc_getClass("NSString"), sel_registerName("stringWithUTF8String:"), link);
    if (!string) return 0;
    id url = ((id (*)(id, SEL, id))objc_msgSend)(
        (id)objc_getClass("NSURL"), sel_registerName("URLWithString:"), string);
    if (!url) return 0;
    id workspace = ((id (*)(id, SEL))objc_msgSend)(
        (id)objc_getClass("NSWorkspace"), sel_registerName("sharedWorkspace"));
    return ((BOOL (*)(id, SEL, id))objc_msgSend)(workspace, sel_registerName("openURL:"), url) != 0;
#else
    void *lib = dlopen("libgio-2.0.so.0", RTLD_LOCAL | RTLD_LAZY);
    if (!lib) return 0;
    int (*launch)(const char *, void *, void **) =
        (int (*)(const char *, void *, void **))dlsym(lib, "g_app_info_launch_default_for_uri");
    int opened = launch && launch(link, NULL, NULL);
    dlclose(lib);
    return opened != 0;
#endif
}
