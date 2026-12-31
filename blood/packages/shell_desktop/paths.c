// Resolve the installation directory without trusting cwd, PATH or argv[0].
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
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

// Only the zone identifier crosses the platform boundary. The calendar
// calculator and validation are identical in the native and Wasm clients.
uint32_t pc_calendar_zone(uint8_t *out, size_t cap) {
    if (!cap || cap > 256) return 0;
#if defined(__APPLE__)
    CFTimeZoneRef zone = CFTimeZoneCopySystem();
    if (!zone) return 0;
    int ok = CFStringGetCString(CFTimeZoneGetName(zone), (char *)out, cap, kCFStringEncodingUTF8);
    CFRelease(zone);
    return ok ? (uint32_t)strlen((const char *)out) : 0;
#elif defined(_WIN32)
    HMODULE icu = LoadLibraryExW(L"icu.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!icu) return 0;
    typedef int32_t (__cdecl *default_zone_fn)(wchar_t *, int32_t, int32_t *);
    default_zone_fn get_zone = (default_zone_fn)GetProcAddress(icu, "ucal_getDefaultTimeZone");
    wchar_t name[128];
    int32_t error = 0;
    int32_t length = get_zone ? get_zone(name, 128, &error) : 0;
    FreeLibrary(icu);
    if (error > 0 || length < 1 || length >= 128) return 0;
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, name, length, (char *)out, (int)cap, NULL, NULL);
#else
    char path[4096];
    ssize_t n = readlink("/etc/localtime", path, sizeof(path)-1);
    if (n > 0 && n < (ssize_t)sizeof(path)-1) {
        path[n]=0;
        const char *component=strstr(path, "zoneinfo/");
        if (component) {
            component += strlen("zoneinfo/");
            size_t length=strlen(component);
            if (length && length < cap) {
                memcpy(out,component,length);
                return (uint32_t)length;
            }
        }
    }
    FILE *name = fopen("/etc/timezone","r");
    if (!name) return 0;
    int read_name = fgets((char *)out,(int)cap,name) != NULL;
    fclose(name);
    return read_name ? (uint32_t)strcspn((const char *)out,"\r\n") : 0;
#endif
}
