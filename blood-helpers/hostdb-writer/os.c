// The system's own words for an error, as Rust's io::Error prints them.
// Every function here may run on several threads at once.
#ifdef __linux__
#define _POSIX_C_SOURCE 200809L // strerror_r that returns a status
#endif
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif
#include <stddef.h>
#include <stdint.h>
#include <string.h>

int32_t pc_os_text(int32_t code, uint8_t *out, size_t room) {
#ifdef _WIN32
    wchar_t wide[1024];
    DWORD n = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, NULL, (DWORD)code, 0, wide, 1024, NULL);
    while (n && (wide[n - 1] == L'\r' || wide[n - 1] == L'\n' || wide[n - 1] == L' ')) --n;
    if (!n) return 0;
    return WideCharToMultiByte(CP_UTF8, 0, wide, (int)n, (char *)out, (int)room, NULL, NULL);
#else
    char text[256] = "";
    if (strerror_r(code, text, sizeof text) && !*text) return 0;
    size_t n = strlen(text);
    if (n > room) n = room;
    if (n) memcpy(out, text, n);
    return (int32_t)n;
#endif
}

// Windows tells a missing folder (3) from a missing file (2). An empty path is the former.
int32_t pc_os_not_found(const uint8_t *path, size_t size) {
#ifdef _WIN32
    wchar_t wide[4096];
    if (!size) return 3;
    while (size && path[size - 1] != '\\' && path[size - 1] != '/') --size;
    if (!size) return 2;
    int n = MultiByteToWideChar(CP_UTF8, 0, (const char *)path, (int)size, wide, 4095);
    if (n <= 0) return 2;
    wide[n] = 0;
    // A folder may be longer than MAX_PATH, which only a verbatim path can name.
    wchar_t full[4100] = L"\\\\?\\";
    DWORD m = GetFullPathNameW(wide, 4096, full + 4, NULL);
    const wchar_t *folder = m && m < 4096 && full[5] == L':' ? full : wide;
    return GetFileAttributesW(folder) == INVALID_FILE_ATTRIBUTES ? 3 : 2;
#else
    (void)path;
    (void)size;
    return 2;
#endif
}

#ifdef _WIN32
int64_t pc_os_peak(void) { return 0; }
#else
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
// The largest resident size of the process in bytes, or zero when unknown.
int64_t pc_os_peak(void) {
#ifdef __linux__
    char line[256];
    long long kib = 0;
    FILE *status = fopen("/proc/self/status", "r");
    if (status) {
        while (fgets(line, sizeof line, status)) if (sscanf(line, "VmHWM: %lld kB", &kib) == 1) break;
        fclose(status);
        if (kib > 0) return kib * 1024;
    }
#endif
    struct rusage usage;
    if (getrusage(RUSAGE_SELF, &usage)) return 0;
#ifdef __APPLE__
    return usage.ru_maxrss;
#else
    return (int64_t)usage.ru_maxrss * 1024;
#endif
}
#endif
