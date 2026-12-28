// Kernel-backed identity and capacity queries. No process may be addressed
// solely by a persisted PID for the purpose of terminating it.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#ifdef _WIN32
#include "win.h"
#include <wtsapi32.h>

uint64_t pc_ex_service_time(void) { return pc_creation(GetCurrentProcess()); }

int32_t pc_ex_identity(uint8_t *out, size_t cap) {
    typedef LONG (WINAPI *query_info)(ULONG, PVOID, ULONG, PULONG);
    query_info query = (query_info)(void *)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQuerySystemInformation");
    struct { unsigned char guid[16]; uint32_t firmware; uint64_t flags; } info = {0};
    ULONG written;
    if (!query || query(90, &info, sizeof(info), &written) < 0 || written < 16 || cap < 80) return 0;
    DWORD id = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &id)) return 0;
    long long logon = 0;
    if (id) {
        LPWSTR data = NULL;
        DWORD len = 0;
        if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSSessionInfo, &data, &len)) return 0;
        if (data && len >= sizeof(WTSINFOW)) {
            const WTSINFOW *status = (const WTSINFOW *)data;
            if (status->SessionId == id) logon = status->LogonTime.QuadPart;
        }
        WTSFreeMemory(data);
        if (logon <= 0) return 0;
    }
    for (int i = 0; i < 16; ++i) snprintf((char *)out + i * 2, 3, "%02x", info.guid[i]);
    return 32 + snprintf((char *)out + 32, cap-32, ":%lu:%lld", id, logon);
}

int32_t pc_ex_alive(uint32_t pid, uint64_t expected, uint8_t leader) {
    (void)leader;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (!h) return GetLastError() == ERROR_INVALID_PARAMETER ? 0 : -1;
    uint64_t actual = pc_creation(h);
    DWORD code = WaitForSingleObject(h, 0);
    CloseHandle(h);
    if (!actual || code == WAIT_FAILED) return -1;
    return actual == expected && code == WAIT_TIMEOUT;
}

int32_t pc_ex_room(const char *path) {
    wchar_t *dir = pc_wide(path);
    ULARGE_INTEGER available;
    int ok = dir && GetDiskFreeSpaceExW(dir, &available, NULL, NULL) && available.QuadPart >= 16777216;
    free(dir);
    return ok;
}

#else
#include <errno.h>
#include <signal.h>
#include <sys/statvfs.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/sysctl.h>
#endif

uint64_t pc_ex_service_time(void) { return 0; }
int32_t pc_ex_identity(uint8_t *out, size_t cap) {
    char boot[37] = {0};
#ifdef __APPLE__
    size_t n = sizeof(boot);
    if (sysctlbyname("kern.bootsessionuuid", boot, &n, NULL, 0) || n != sizeof(boot) || boot[36]) return 0;
#else
    FILE *f = fopen("/proc/sys/kernel/random/boot_id", "r");
    if (!f) return 0;
    size_t n = fread(boot, 1, 36, f);
    fclose(f);
    if (n != 36) return 0;
#endif
    for (size_t i = 0; i < 36; ++i) if (boot[i] >= 'A' && boot[i] <= 'F') boot[i] += 'a' - 'A';
    return snprintf((char *)out, cap, "posix:%s:%u", boot, (unsigned)getuid());
}
int32_t pc_ex_alive(uint32_t pid, uint64_t expected, uint8_t leader) {
    (void)expected;
    if (!pid || pid > INT32_MAX) return 0;
    if (kill((pid_t)pid, 0) && errno == ESRCH) return 0;
    return !leader || getpgid((pid_t)pid) == (pid_t)pid;
}
int32_t pc_ex_room(const char *path) {
    struct statvfs stat;
    return !statvfs(path, &stat) && stat.f_frsize && (uint64_t)stat.f_bavail * stat.f_frsize >= 16777216;
}
#endif
