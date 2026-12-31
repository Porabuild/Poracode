// UPSTREAM(blood/static-msvc-crt): use the static CRT declarations before any headers.
#ifdef _WIN32
#undef _DLL
#endif
#include <stdint.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
#elif defined(__APPLE__)
#include <mach-o/dyld.h>
#else
#include <unistd.h>
#endif

// Resolve siblings of this installed image, never of the launch directory.
int64_t pc_hd_image_path(uint8_t *out, uint64_t size) {
#ifdef _WIN32
    wchar_t image[32768];
    DWORD n = GetModuleFileNameW(NULL, image, 32768);
    if (!n || n >= 32768) return 0;
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, image, n,
                               (char *)out, (int)size, NULL, NULL);
#elif defined(__APPLE__)
    uint32_t cap = (uint32_t)size;
    return _NSGetExecutablePath((char *)out, &cap) == 0 ? (int64_t)strlen((char *)out) : 0;
#else
    ssize_t n = readlink("/proc/self/exe", (char *)out, size);
    return n > 0 && (uint64_t)n < size ? n : 0;
#endif
}
