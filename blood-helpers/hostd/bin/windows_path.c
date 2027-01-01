// UPSTREAM(blood/static-msvc-crt): use the static CRT declarations before any headers.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#endif
#include <stdint.h>
#ifdef _WIN32
#include <windows.h>
#include <stdlib.h>
#endif

// The launcher owns expansion and merging. Only return the raw PATH strings.
int64_t pc_hd_registry_path(uint8_t machine, uint8_t *out, uint64_t cap) {
#ifdef _WIN32
    if (!out || !cap || cap > INT32_MAX) return -1;
    HKEY hive = machine ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
    const wchar_t *key = machine ?
        L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" : L"Environment";
    DWORD flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
    DWORD size = 0;
    if (RegGetValueW(hive, key, L"Path", flags, NULL, NULL, &size) != ERROR_SUCCESS ||
        size < 2 || size > 1048576 || size % 2) return -1;
    wchar_t *value = malloc(size);
    if (!value) return -1;
    DWORD used = size;
    int64_t result = -1;
    if (RegGetValueW(hive, key, L"Path", flags, NULL, value, &used) == ERROR_SUCCESS &&
        used <= size && used % 2 == 0) {
        int count = 0;
        while ((DWORD)count < used / 2 && value[count]) ++count;
        if (count == 0) result = 0;
        else {
            // Match Rust's lossy UTF-16 conversion. An unpaired surrogate
            // becomes U+FFFD without dropping the other PATH entries.
            int n = WideCharToMultiByte(CP_UTF8, 0, value, count,
                                        (char *)out, (int)cap, NULL, NULL);
            if (n > 0) result = n;
        }
    }
    free(value);
    return result;
#else
    (void)machine; (void)out; (void)cap;
    return -1;
#endif
}
