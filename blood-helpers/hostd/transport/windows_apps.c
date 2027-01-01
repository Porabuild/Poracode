// UPSTREAM(blood/static-msvc-crt): use the same runtime as the host.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <wchar.h>

#ifdef _WIN32
static wchar_t *program_files(void) {
    wchar_t *path = calloc(32768, sizeof(*path));
    if (!path) return NULL;
    DWORD n = GetEnvironmentVariableW(L"ProgramFiles", path, 32768);
    if (!n || n >= 32768) {
        const wchar_t fallback[] = L"C:\\Program Files";
        n = (DWORD)(sizeof fallback / sizeof *fallback - 1);
        wmemcpy(path, fallback, n + 1);
    }
    while (n && (path[n - 1] == L'\\' || path[n - 1] == L'/')) path[--n] = 0;
    if (n < 3 || path[1] != L':' || (path[2] != L'\\' && path[2] != L'/')) {
        free(path);
        return NULL;
    }
    return path;
}
#endif

int32_t pc_hd_program_files(uint8_t *out, size_t cap) {
    if (!out || !cap || cap > INT32_MAX) return 0;
#ifdef _WIN32
    wchar_t *path = program_files();
    if (!path) return 0;
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, (int)wcslen(path),
                                (char *)out, (int)cap, NULL, NULL);
    free(path);
    return n;
#else
    return 0;
#endif
}

int32_t pc_hd_launch_tailscale(void) {
#ifdef _WIN32
    wchar_t *path = program_files();
    if (!path) return 0;
    const wchar_t suffix[] = L"\\Tailscale\\tailscale-ipn.exe";
    size_t n = wcslen(path);
    if (n + sizeof suffix / sizeof *suffix > 32768) { free(path); return 0; }
    wmemcpy(path + n, suffix, sizeof suffix / sizeof *suffix);
    STARTUPINFOW start = {0};
    PROCESS_INFORMATION process = {0};
    start.cb = sizeof start;
    BOOL launched = CreateProcessW(path, NULL, NULL, NULL, FALSE, DETACHED_PROCESS, NULL, NULL, &start, &process);
    free(path);
    if (!launched) return 0;
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return 1;
#else
    return 0;
#endif
}
