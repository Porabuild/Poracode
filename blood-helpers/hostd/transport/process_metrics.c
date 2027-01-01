// UPSTREAM(blood/static-msvc-crt): match the static runtime used by the host.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <psapi.h>
#elif defined(__APPLE__)
#include <mach/mach.h>
#else
#include <stdio.h>
#include <unistd.h>
#endif
#include <stdint.h>

uint64_t pc_hd_process_rss(void) {
#ifdef _WIN32
    PROCESS_MEMORY_COUNTERS counters = {0};
    counters.cb = sizeof counters;
    if (GetProcessMemoryInfo(GetCurrentProcess(), &counters, counters.cb))
        return (uint64_t)counters.WorkingSetSize;
#elif defined(__APPLE__)
    mach_task_basic_info_data_t info;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) == KERN_SUCCESS)
        return info.resident_size;
#else
    FILE *statm = fopen("/proc/self/statm", "r");
    if (statm) {
        unsigned long long pages;
        int ok = fscanf(statm, "%*s %llu", &pages);
        fclose(statm);
        long size = sysconf(_SC_PAGESIZE);
        if (ok == 1 && size > 0 && pages <= UINT64_MAX / (uint64_t)size)
            return pages * (uint64_t)size;
    }
#endif
    return 0;
}
