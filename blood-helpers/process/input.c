// Readiness for stdin of long-running NDJSON helpers. The caller chooses
// the deadline. -2 means no bytes yet, 0 is an actual EOF.
#include <stdint.h>
#include <stddef.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <unistd.h>
#endif

int64_t pc_input(int32_t wait_ms, uint8_t *out, size_t size) {
    if (!size || size > INT32_MAX) return -1;
#ifdef _WIN32
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    if (!in || in == INVALID_HANDLE_VALUE) return 0;
    if (wait_ms >= 0 && GetFileType(in) == FILE_TYPE_PIPE) {
        ULONGLONG start = GetTickCount64();
        for (;;) {
            DWORD available = 0;
            if (!PeekNamedPipe(in, NULL, 0, NULL, &available, NULL))
                return GetLastError() == ERROR_BROKEN_PIPE ? 0 : -1;
            if (available) {
                if (size > available) size = available;
                break;
            }
            ULONGLONG elapsed = GetTickCount64() - start;
            if (elapsed >= (DWORD)wait_ms) return -2;
            DWORD remaining = (DWORD)(wait_ms - elapsed);
            Sleep(remaining > 8 ? 8 : remaining);
        }
    }
    DWORD read_count = 0;
    if (ReadFile(in, out, (DWORD)size, &read_count, NULL)) return (int64_t)read_count;
    return GetLastError() == ERROR_BROKEN_PIPE ? 0 : -1;
#else
    struct pollfd item = { STDIN_FILENO, POLLIN, 0 };
    int ready = poll(&item, 1, wait_ms);
    if (ready == 0 || (ready < 0 && errno == EINTR)) return -2;
    if (ready < 0) return -1;
    ssize_t n = read(STDIN_FILENO, out, size);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return -2;
    return n;
#endif
}

int32_t pc_end_group(uint32_t pid, int32_t signal_number) {
#if defined(_WIN32)
    return 0; // A Windows IoChild owns its Job Object.
#else
    if (pid <= 1 || pid > INT32_MAX || (signal_number != SIGTERM && signal_number != SIGKILL)) return 0;
    return kill(-(pid_t)pid, signal_number) == 0;
#endif
}
