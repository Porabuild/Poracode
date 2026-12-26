// Resolve the installation directory without trusting cwd, PATH or argv[0].
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#if defined(_WIN32)
#include <windows.h>
#else
#include <unistd.h>
#include <stdlib.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
#endif

uint32_t pc_executable_path(uint8_t *out, size_t n) {
#if defined(_WIN32)
    wchar_t path[32768];
    DWORD size = GetModuleFileNameW(NULL, path, 32768);
    if (!size || size >= 32768) return 0;
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, (int)size,
                               (char *)out, (int)n, NULL, NULL);
#elif defined(__APPLE__)
    uint32_t cap = (uint32_t)n;
    if (_NSGetExecutablePath((char *)out, &cap)) return 0;
    char *canonical = realpath((char *)out, NULL);
    if (!canonical) return 0;
    size_t len = strlen(canonical);
    if (len <= n) memcpy(out, canonical, len);
    free(canonical);
    return len <= n ? (uint32_t)len : 0;
#else
    ssize_t size = readlink("/proc/self/exe", (char *)out, n);
    return size > 0 && (size_t)size < n ? (uint32_t)size : 0;
#endif
}

#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#endif

uint32_t pc_preferred_locale(uint8_t *out, size_t n) {
#ifdef __APPLE__
    CFArrayRef tags = CFLocaleCopyPreferredLanguages();
    if (!tags) return 0;
    int ok = CFArrayGetCount(tags) > 0 &&
             CFStringGetCString(CFArrayGetValueAtIndex(tags, 0), (char *)out, n, kCFStringEncodingUTF8);
    CFRelease(tags);
    return ok ? (uint32_t)strlen((const char *)out) : 0;
#elif defined(_WIN32)
    wchar_t tag[LOCALE_NAME_MAX_LENGTH];
    int length = GetUserDefaultLocaleName(tag, LOCALE_NAME_MAX_LENGTH);
    if (length <= 1) return 0;
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, tag, length-1, (char *)out, (int)n, NULL, NULL);
#else
    (void)out;
    (void)n;
    return 0;
#endif
}
