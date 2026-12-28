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

enum { AUTH_LINK_MAX = 16384 };

static int ascii_prefix(const uint8_t *input, size_t count, const char *prefix) {
    for (size_t i = 0; prefix[i]; ++i) {
        if (i >= count) return 0;
        uint8_t c = input[i];
        if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
        if (c != (uint8_t)prefix[i]) return 0;
    }
    return 1;
}

// OAuth permits cleartext only at the three literal loopback hosts.
// Check the boundary again before crossing into the platform URL handler.
static int authorization_allowed(const uint8_t *input, size_t count) {
    if (!input || count <= 8 || count > AUTH_LINK_MAX) return 0;
    int tls = ascii_prefix(input, count, "https://");
    if (!tls && !ascii_prefix(input, count, "http://")) return 0;
    const size_t start = tls ? 8 : 7;
    size_t end = start;
    for (; end < count && input[end] != '/' && input[end] != '?'; ++end) {
        if (input[end] == '@' || input[end] == '#' || input[end] == '%') return 0;
    }
    if (start == end) return 0;
    if (tls) return 1;
    const char *allowed[] = { "localhost", "127.0.0.1", "[::1]" };
    for (size_t i = 0; i < sizeof(allowed) / sizeof(*allowed); ++i) {
        if (!ascii_prefix(input + start, end - start, allowed[i])) continue;
        size_t at = start + strlen(allowed[i]);
        if (at == end) return 1;
        if (input[at++] != ':' || at == end || end - at > 5) return 0;
        unsigned port = 0;
        for (; at < end; ++at) {
            if (input[at] < '0' || input[at] > '9') return 0;
            port = 10 * port + (input[at] - '0');
        }
        return port <= 65535;
    }
    return 0;
}

static uint32_t open_link(const uint8_t *input, size_t count) {
    for (size_t i = 0; i < count; ++i) {
        uint8_t c = input[i];
        if (c <= 32 || c == 127 || c == '\\' || c == '"' || c == '<' || c == '>') return 0;
    }
    char link[AUTH_LINK_MAX + 1];
    memcpy(link, input, count);
    link[count] = 0;
#if defined(_WIN32)
    wchar_t uri[AUTH_LINK_MAX + 1];
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, link, -1, uri, AUTH_LINK_MAX + 1)) return 0;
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

// Listener addresses come from the local kernel. Accept only the
// numeric HTTP origin produced by the device worker, without a path.
uint32_t pc_open_listener(const uint8_t *input, size_t count) {
    if (!input || count < 10 || count > 96 || !ascii_prefix(input,count,"http://")) return 0;
    size_t i = 7;
    int bracket = input[i] == '[';
    if (bracket) ++i;
    size_t start = i;
    for (; i < count; ++i) {
        uint8_t c = input[i];
        if (bracket ? c == ']' : c == ':') break;
        if ((c >= '0' && c <= '9') || c == '.') continue;
        if (bracket && ((c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') || c == ':')) continue;
        return 0;
    }
    if (i == start || i >= count) return 0;
    if (bracket) ++i;
    if (i >= count || input[i++]!=':' || count-i > 5) return 0;
    unsigned port = 0;
    for (; i < count; ++i) {
        if (input[i] < '0' || input[i] > '9') return 0;
        port = port*10 + input[i]-'0';
    }
    return port > 0 && port <= 65535 ? open_link(input,count) : 0;
}

uint32_t pc_open_https(const uint8_t *input, size_t count) {
    if (!input || count <= 8 || count > 2048 || memcmp(input, "https://", 8)) return 0;
    return open_link(input, count);
}

uint32_t pc_open_authorization(const uint8_t *input, size_t count) {
    return authorization_allowed(input, count) ? open_link(input, count) : 0;
}

// Fixed platform intents only. Never accept a URI or settings category
// from a host reply, transcript, or other application data.
uint32_t pc_open_mic_settings(void) {
#if defined(__APPLE__)
    static const char uri[] = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
    return open_link((const uint8_t *)uri, sizeof(uri) - 1);
#elif defined(_WIN32)
    static const char uri[] = "ms-settings:privacy-microphone";
    return open_link((const uint8_t *)uri, sizeof(uri) - 1);
#else
    return 0;
#endif
}
