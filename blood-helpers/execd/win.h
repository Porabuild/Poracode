#ifndef PC_EXECUTOR_WIN_H
#define PC_EXECUTOR_WIN_H
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <wchar.h>

static inline void pc_close_handle(HANDLE *h) {
    if (*h && *h != INVALID_HANDLE_VALUE) CloseHandle(*h);
    *h = NULL;
}

static inline wchar_t *pc_wide(const char *text) {
    int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, NULL, 0);
    if (!length) return NULL;
    wchar_t *out = calloc((size_t)length, sizeof(wchar_t));
    if (out && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, out, length)) {
        free(out);
        return NULL;
    }
    return out;
}

static inline uint64_t pc_creation(HANDLE process) {
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(process, &created, &exited, &kernel, &user)) return 0;
    return (((uint64_t)created.dwHighDateTime) << 32) | created.dwLowDateTime;
}

typedef struct pc_job pc_job;
pc_job *pc_capture(HANDLE job);
void pc_capture_root(pc_job *capture, DWORD pid, HANDLE process);
void pc_capture_stop(pc_job *capture);
void pc_capture_current(pc_job *capture);
int32_t pc_all_ended(pc_job *capture);
int32_t pc_job_absent(const wchar_t *name);
#endif
