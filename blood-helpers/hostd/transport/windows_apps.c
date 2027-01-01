// UPSTREAM(blood/static-msvc-crt): use the same runtime as the host.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif
#include <stdint.h>
#include <stddef.h>

int32_t pc_hd_program_files(uint8_t *out, size_t cap) {
#ifdef _WIN32
    wchar_t path[32768];
    DWORD n = GetEnvironmentVariableW(L"ProgramFiles", path, 32768);
    if (!n || n >= 32768 || cap > INT32_MAX) return 0;
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, (int)n,
                               (char *)out, (int)cap, NULL, NULL);
#else
    (void)out;
    (void)cap;
    return 0;
#endif
}

int32_t pc_hd_launch_tailscale(void) {
#ifdef _WIN32
    wchar_t path[32768];
    DWORD n = GetEnvironmentVariableW(L"ProgramFiles", path, 32768);
    if (!n || n >= 32768 || wcscat_s(path, 32768, L"\\Tailscale\\tailscale-ipn.exe")) return 0;
    STARTUPINFOW start = {0};
    PROCESS_INFORMATION process = {0};
    start.cb = sizeof start;
    if (!CreateProcessW(path, NULL, NULL, NULL, FALSE, DETACHED_PROCESS, NULL, NULL, &start, &process))
        return 0;
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return 1;
#else
    return 0;
#endif
}
