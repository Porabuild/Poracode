// UPSTREAM(blood/static-msvc-crt): use the same runtime as the other host modules.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <errno.h>
#include <sys/types.h>
#include <sys/wait.h>
#endif
#include <stdint.h>

// DeviceNative.spawn_detached returns a process HANDLE on Windows and the
// actual pid on Unix. Never expose a process handle in the stdio protocol.
uint32_t pc_hd_device_pid(int64_t child) {
    if (child <= 0) return 0;
#ifdef _WIN32
    return GetProcessId((HANDLE)(intptr_t)child);
#else
    return child <= INT32_MAX ? (uint32_t)child : 0;
#endif
}

// -1 means running, -2 means error, -(2 + signo) means termination by
// signal. A final release drops our handle without killing the emulator.
int64_t pc_hd_device_wait(int64_t child, int32_t release) {
    // Negative or zero waitpid selectors could reap a different child.
    if (child <= 0) return -2;
#ifdef _WIN32
    HANDLE process = (HANDLE)(intptr_t)child;
    if (release) {
        CloseHandle(process);
        return 0;
    }
    DWORD state = WaitForSingleObject(process, 0), code = 0;
    if (state == WAIT_TIMEOUT) return -1;
    if (state != WAIT_OBJECT_0 || !GetExitCodeProcess(process, &code)) return -2;
    return (int64_t)code;
#else
    if (child > INT32_MAX) return -2;
    if (release) return 0;
    int status;
    pid_t pid;
    do { pid = waitpid((pid_t)child, &status, WNOHANG); } while (pid < 0 && errno == EINTR);
    if (pid == 0) return -1;
    if (pid < 0) return -2;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return -2 - WTERMSIG(status);
    return -2;
#endif
}
