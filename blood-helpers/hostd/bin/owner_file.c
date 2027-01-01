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

#ifdef _WIN32
#include <psapi.h>
#elif defined(__APPLE__)
#include <mach/mach.h>
#else
#include <stdio.h>
#include <unistd.h>
#endif

uint64_t pc_hd_rss(void) {
#ifdef _WIN32
    PROCESS_MEMORY_COUNTERS counters = {0};
    counters.cb = sizeof(counters);
    if (K32GetProcessMemoryInfo(GetCurrentProcess(), &counters, counters.cb))
        return (uint64_t)counters.WorkingSetSize;
#elif defined(__APPLE__)
    mach_task_basic_info_data_t info;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO,
                  (task_info_t)&info, &count) == KERN_SUCCESS)
        return (uint64_t)info.resident_size;
#else
    FILE *f = fopen("/proc/self/statm", "r");
    if (f) {
        unsigned long long pages;
        int n = fscanf(f, "%*s %llu", &pages);
        fclose(f);
        long page_size = sysconf(_SC_PAGESIZE);
        if (n == 1 && page_size > 0 && pages <= UINT64_MAX / (uint64_t)page_size)
            return pages * (uint64_t)page_size;
    }
#endif
    return 0;
}
