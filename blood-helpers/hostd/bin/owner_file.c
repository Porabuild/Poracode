#include <stdint.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <sys/file.h>
#endif

int32_t pc_hd_audit_lock(int64_t fd, int32_t acquire) {
#ifdef _WIN32
    OVERLAPPED pos = {0};
    HANDLE file = (HANDLE)(intptr_t)fd;
    if (acquire)
        return LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                          0, MAXDWORD, MAXDWORD, &pos) != 0;
    return UnlockFileEx(file, 0, MAXDWORD, MAXDWORD, &pos) != 0;
#else
    return flock((int)fd, acquire ? LOCK_EX | LOCK_NB : LOCK_UN) == 0;
#endif
}

uint64_t pc_hd_process_ticks(uint32_t pid) {
#ifdef _WIN32
    FILETIME created, exited, kernel, user;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return 0;
    BOOL ok = GetProcessTimes(process, &created, &exited, &kernel, &user);
    CloseHandle(process);
    if (ok) return ((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime;
#else
    (void)pid;
#endif
    return 0;
}
