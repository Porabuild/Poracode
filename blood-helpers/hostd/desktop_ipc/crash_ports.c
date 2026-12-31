// Electron's Crashpad uses macOS task exception ports whose send rights survive exec.
// Drop inherited rights on macOS desktop backend startup only; no-op elsewhere.
#include <stdint.h>

#ifdef __APPLE__
#include <mach/mach.h>
#include <mach/exception_types.h>
#include <mach/task.h>

#ifndef EXC_MASK_CRASH
#define EXC_MASK_CRASH (1u << 10)
#endif
#ifndef EXC_MASK_RESOURCE
#define EXC_MASK_RESOURCE (1u << 11)
#endif

#if defined(__aarch64__) || defined(__arm64__)
#define PC_THREAD_STATE_NONE 5
#elif defined(__x86_64__)
#define PC_THREAD_STATE_NONE 13
#else
#define PC_THREAD_STATE_NONE 0
#endif

int32_t pc_hd_detach_crash_ports(void) {
    kern_return_t status = task_set_exception_ports(
        mach_task_self(),
        EXC_MASK_CRASH | EXC_MASK_RESOURCE,
        MACH_PORT_NULL,
        EXCEPTION_DEFAULT,
        PC_THREAD_STATE_NONE
    );
    return (int32_t)status;
}
#else
int32_t pc_hd_detach_crash_ports(void) {
    return 0;
}
#endif
