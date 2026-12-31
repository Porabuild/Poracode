// An async signal handler never touches Blood state, I/O or locks.
#include <stddef.h>
#include <stdint.h>
#ifdef _WIN32
#include <windows.h>
void pc_signals_install(void) {}
int32_t pc_signal_number(void) { return 0; }
void pc_forward_signal(uint32_t pid, int32_t number) { (void)pid; (void)number; }
uint64_t pc_cwd(uint8_t *out, size_t cap) {
    wchar_t path[32768];
    DWORD n = GetCurrentDirectoryW(32768, path);
    if (!n || n >= 32768 || cap > INT32_MAX) return 0;
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, (int)n, (char *)out, (int)cap, NULL, NULL);
}
#else
#include <signal.h>
#include <unistd.h>
#include <string.h>
static volatile sig_atomic_t caught;
static void capture(int number) { caught = number; }
void pc_signals_install(void) {
    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_handler = capture;
    sigemptyset(&action.sa_mask);
    sigaction(SIGTERM, &action, NULL);
    sigaction(SIGINT, &action, NULL);
}
int32_t pc_signal_number(void) { return caught; }
void pc_forward_signal(uint32_t pid, int32_t number) {
    if (pid > 0 && pid <= INT32_MAX && (number == SIGINT || number == SIGTERM || number == SIGKILL))
        kill((pid_t)pid, number);
}
uint64_t pc_cwd(uint8_t *out, size_t cap) {
    return getcwd((char *)out, cap) ? strlen((char *)out) : 0;
}
#endif
