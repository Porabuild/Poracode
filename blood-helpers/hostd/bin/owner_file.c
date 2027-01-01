// UPSTREAM(blood/static-msvc-crt): keep native declarations on the static CRT.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif
#include <stdint.h>

uint64_t pc_hd_process_ticks(uint32_t pid) {
#ifdef _WIN32
    FILETIME created, exited, kernel, user;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return 0;
    BOOL ok = GetProcessTimes(process, &created, &exited, &kernel, &user);
    CloseHandle(process);
    // FILETIME starts in 1601, .NET DateTime ticks in year 1.
    if (ok) return (((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime)
                   + 504911232000000000ULL;
#else
    (void)pid;
#endif
    return 0;
}
