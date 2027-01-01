// Local duplex IPC only. Each worker owns its pipe. Short I/O waits allow
// cancellation without closing a descriptor while another thread uses it.
// UPSTREAM(blood/static-msvc-crt): match the static runtime used by the host.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <poll.h>
#endif
#include <stdint.h>
#include <string.h>

int64_t pc_hd_pipe_open(const uint8_t *path, size_t n) {
    if (!n || n > 1024 || memchr(path, 0, n)) return -1;
#ifdef _WIN32
    wchar_t name[1025];
    int len = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)path, (int)n, name, 1024);
    if (len <= 9 || wcsncmp(name, L"\\\\.\\pipe\\", 9)) return -1;
    name[len] = 0;
    HANDLE h = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                           FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
    return (int64_t)(intptr_t)h;
#else
    struct sockaddr_un addr = {0};
    if (path[0] != '/' || n >= sizeof addr.sun_path) return -1;
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, path, n);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
#ifdef SO_NOSIGPIPE
    int yes = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes)) { close(fd); return -1; }
#endif
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) || fcntl(fd, F_SETFL, O_NONBLOCK) ||
        connect(fd, (struct sockaddr *)&addr, sizeof addr)) { close(fd); return -1; }
    return fd;
#endif
}

void pc_hd_pipe_close(int64_t fd) {
#ifdef _WIN32
    CloseHandle((HANDLE)(intptr_t)fd);
#else
    close((int)fd);
#endif
}

#ifdef _WIN32
static int64_t pipe_io(HANDLE h, void *data, size_t n, int send_data) {
    OVERLAPPED op = {0};
    DWORD actual = 0;
    op.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!op.hEvent) return -1;
    BOOL ok = send_data ? WriteFile(h, data, (DWORD)n, &actual, &op)
                        : ReadFile(h, data, (DWORD)n, &actual, &op);
    if (!ok && GetLastError() == ERROR_IO_PENDING) {
        if (WaitForSingleObject(op.hEvent, 100) != WAIT_OBJECT_0) CancelIoEx(h, &op);
        ok = GetOverlappedResult(h, &op, &actual, TRUE);
    }
    DWORD error = ok ? 0 : GetLastError();
    CloseHandle(op.hEvent);
    return ok ? (int64_t)actual : (error == ERROR_OPERATION_ABORTED ? -2 : -1);
}
#endif

int64_t pc_hd_pipe_read(int64_t fd, uint8_t *out, size_t n) {
#ifdef _WIN32
    HANDLE h = (HANDLE)(intptr_t)fd;
    DWORD available;
    if (!PeekNamedPipe(h, NULL, 0, NULL, &available, NULL)) return -1;
    if (!available) return -2;
    return pipe_io(h, out, n, 0);
#else
    ssize_t got = recv((int)fd, out, n, 0);
    return got < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) ? -2 : got;
#endif
}

int64_t pc_hd_pipe_write(int64_t fd, const uint8_t *data, size_t n) {
#ifdef _WIN32
    return pipe_io((HANDLE)(intptr_t)fd, (void *)data, n, 1);
#else
    int flags = 0;
#ifdef MSG_NOSIGNAL
    flags = MSG_NOSIGNAL;
#endif
    ssize_t sent = send((int)fd, data, n, flags);
    return sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) ? -2 : sent;
#endif
}

int32_t pc_hd_stdin_ready(int32_t timeout) {
#ifdef _WIN32
    DWORD n;
    HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
    if (!PeekNamedPipe(h, NULL, 0, NULL, &n, NULL) || n) return 1;
    if (timeout > 0) Sleep((DWORD)timeout);
    return 0;
#else
    struct pollfd p = { STDIN_FILENO, POLLIN, 0 };
    return poll(&p, 1, timeout) > 0;
#endif
}
