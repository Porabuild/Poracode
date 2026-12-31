// Chrome can leave stdin open forever, and a bridge directory can stall. One
// process-wide deadline covers both, without a task runtime.
#include <stdint.h>
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static DWORD WINAPI expire(LPVOID seconds) {
    Sleep((DWORD)(uintptr_t)seconds * 1000);
    ExitProcess(1);
}
int32_t pc_chrome_deadline(uint32_t seconds) {
    HANDLE thread = CreateThread(NULL, 0, expire, (LPVOID)(uintptr_t)seconds, 0, NULL);
    if (!thread) return 0;
    CloseHandle(thread);
    return 1;
}
int32_t pc_chrome_alive(uint32_t pid) {
    HANDLE process = pid ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) : NULL;
    if (!process) return 0;
    CloseHandle(process);
    return 1;
}
#else
#include <signal.h>
#include <string.h>
#include <unistd.h>
static void expire(int number) { (void)number; _exit(1); }
int32_t pc_chrome_deadline(uint32_t seconds) {
    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_handler = expire;
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGALRM, &action, NULL)) return 0;
    // The browser's own mask must not disable the bound.
    sigset_t alarm_set;
    sigemptyset(&alarm_set);
    sigaddset(&alarm_set, SIGALRM);
    sigprocmask(SIG_UNBLOCK, &alarm_set, NULL);
    alarm(seconds);
    return 1;
}
// EPERM means another user owns the pid now, never a bridge of this user.
int32_t pc_chrome_alive(uint32_t pid) {
    return pid && pid <= INT32_MAX && kill((pid_t)pid, 0) == 0;
}
#endif
