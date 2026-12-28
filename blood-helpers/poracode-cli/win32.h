// Shared by the Windows half of the system boundary.
#ifndef PORACODE_CLI_WINDOWS_H
#define PORACODE_CLI_WINDOWS_H
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include "system.h"

#define SHARE_ALL (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
#define LONGEST 32768

static inline int64_t failed(void) {
    DWORD code = GetLastError();
    return -(int64_t)(code ? code : ERROR_GEN_FAILURE);
}

static inline wchar_t *wide(const uint8_t *text, size_t len) {
    if (len > INT_MAX || (len && memchr(text, 0, len))) { SetLastError(ERROR_INVALID_PARAMETER); return NULL; }
    int count = len ? MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, (int)len, NULL, 0) : 0;
    if (len && !count) return NULL;
    wchar_t *out = calloc((size_t)count + 1, sizeof *out);
    if (!out) { SetLastError(ERROR_NOT_ENOUGH_MEMORY); return NULL; }
    if (len) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, (int)len, out, count);
    return out;
}

// Paths beyond the old limit work only in their verbatim form.
static inline wchar_t *path_of(const uint8_t *text, size_t len) {
    wchar_t *path = wide(text, len);
    if (!path || wcslen(path) < 248 || !wcsncmp(path, L"\\\\?\\", 4) || !wcsncmp(path, L"\\??\\", 4)) return path;
    DWORD size = GetFullPathNameW(path, 0, NULL, NULL);
    wchar_t *out = size ? calloc((size_t)size + 8, sizeof *out) : NULL;
    if (!out) return path;
    wchar_t *full = out + 8;
    DWORD count = GetFullPathNameW(path, size, full, NULL);
    if (!count || count >= size) { free(out); return path; }
    int share = !wcsncmp(full, L"\\\\", 2);
    const wchar_t *prefix = share ? L"\\\\?\\UNC\\" : L"\\\\?\\", *rest = share ? full + 2 : full;
    memmove(out + wcslen(prefix), rest, (wcslen(rest) + 1) * sizeof *out);
    memcpy(out, prefix, wcslen(prefix) * sizeof *out);
    free(path);
    return out;
}

static inline int64_t give(const wchar_t *found, size_t count, uint8_t *out, size_t size) {
    if (!count) return 0;
    int len = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, found, (int)count, (char *)out, size > INT_MAX ? INT_MAX : (int)size, NULL, NULL);
    return len ? len : failed();
}

static inline int64_t handle(HANDLE item) { return item == INVALID_HANDLE_VALUE || !item ? failed() : (int64_t)(intptr_t)item; }
static inline HANDLE item_of(int64_t item) { return (HANDLE)(intptr_t)item; }
#endif
