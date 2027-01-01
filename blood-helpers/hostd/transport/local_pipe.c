// Local duplex IPC only. Each worker owns its pipe. Short I/O waits allow
// cancellation without closing a descriptor while another thread uses it.
// UPSTREAM(blood/static-msvc-crt): match the static runtime used by the host.
#ifdef _WIN32
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdlib.h>
#include <wchar.h>
#else
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/time.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <poll.h>
#endif
#include <stdint.h>
#include <string.h>

#ifdef _WIN32
// Pending overlapped operations own their bytes. Blood can move or release
// the caller's buffers between turns of the listener loop.
typedef struct {
    OVERLAPPED op;
    uint8_t bytes[65536];
    int pending;
} PipeTransfer;

typedef struct {
    HANDLE handle;
    PipeTransfer input, output;
} LocalPipe;
#endif

int64_t pc_hd_pipe_open(const uint8_t *path, size_t n) {
    if (!n || n > 1024 || memchr(path, 0, n)) return -1;
#ifdef _WIN32
    wchar_t name[1025];
    int len = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)path, (int)n, name, 1024);
    if (len <= 9 || wcsncmp(name, L"\\\\.\\pipe\\", 9)) return -1;
    name[len] = 0;
    HANDLE h;
    for (unsigned attempt = 0; ; ++attempt) {
        h = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                        FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
        if (h != INVALID_HANDLE_VALUE) break;
        if (GetLastError() != ERROR_PIPE_BUSY || attempt >= 3) return -1;
        if (!WaitNamedPipeW(name, 1) && GetLastError() != ERROR_SEM_TIMEOUT) return -1;
    }
    LocalPipe *pipe = calloc(1, sizeof(*pipe));
    if (!pipe) { CloseHandle(h); return -1; }
    pipe->handle = h;
    pipe->input.op.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    pipe->output.op.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!pipe->input.op.hEvent || !pipe->output.op.hEvent) {
        if (pipe->input.op.hEvent) CloseHandle(pipe->input.op.hEvent);
        if (pipe->output.op.hEvent) CloseHandle(pipe->output.op.hEvent);
        CloseHandle(h);
        free(pipe);
        return -1;
    }
    return (int64_t)(intptr_t)pipe;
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
    struct timeval limit = {0, 10000};
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) ||
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit)) { close(fd); return -1; }
    int rc;
    do { rc = connect(fd, (struct sockaddr *)&addr, sizeof addr); } while (rc < 0 && errno == EINTR);
    if (rc < 0 && errno != EISCONN) { close(fd); return -1; }
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK)) { close(fd); return -1; }
    return fd;
#endif
}

void pc_hd_pipe_close(int64_t fd) {
#ifdef _WIN32
    if (fd <= 0) return;
    LocalPipe *pipe = (LocalPipe *)(intptr_t)fd;
    CancelIoEx(pipe->handle, NULL);
    PipeTransfer *ops[] = {&pipe->input, &pipe->output};
    for (size_t i = 0; i < 2; ++i) {
        DWORD ignored;
        if (ops[i]->pending) GetOverlappedResult(pipe->handle, &ops[i]->op, &ignored, TRUE);
        CloseHandle(ops[i]->op.hEvent);
    }
    CloseHandle(pipe->handle);
    free(pipe);
#else
    close((int)fd);
#endif
}

#ifdef _WIN32
static int64_t pipe_io(LocalPipe *pipe, void *data, size_t n, int send_data) {
    if ((intptr_t)pipe <= 0 || (n && !data)) return -1;
    if (!n) return 0;
    PipeTransfer *transfer = send_data ? &pipe->output : &pipe->input;
    OVERLAPPED *op = &transfer->op;
    DWORD actual = 0;
    if (!transfer->pending) {
        DWORD want = (DWORD)(n < sizeof transfer->bytes ? n : sizeof transfer->bytes);
        HANDLE event = op->hEvent;
        memset(op, 0, sizeof(*op));
        op->hEvent = event;
        ResetEvent(event);
        if (send_data) memcpy(transfer->bytes, data, want);
        BOOL ok = send_data ? WriteFile(pipe->handle, transfer->bytes, want, &actual, op)
                            : ReadFile(pipe->handle, transfer->bytes, want, &actual, op);
        if (!ok) {
            DWORD error = GetLastError();
            if (error != ERROR_IO_PENDING) return !send_data && error == ERROR_BROKEN_PIPE ? 0 : -1;
            transfer->pending = 1;
            return -2;
        }
    } else {
        if (!GetOverlappedResult(pipe->handle, op, &actual, FALSE)) {
            DWORD error = GetLastError();
            if (error == ERROR_IO_INCOMPLETE) return -2;
            transfer->pending = 0;
            return !send_data && error == ERROR_BROKEN_PIPE ? 0 : -1;
        }
        transfer->pending = 0;
    }
    if (actual > n) return -1;
    if (!send_data) memcpy(data, transfer->bytes, actual);
    return actual;
}
#endif

int64_t pc_hd_pipe_read(int64_t fd, uint8_t *out, size_t n) {
#ifdef _WIN32
    return pipe_io((LocalPipe *)(intptr_t)fd, out, n, 0);
#else
    ssize_t got = recv((int)fd, out, n, 0);
    return got < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) ? -2 : got;
#endif
}

int64_t pc_hd_pipe_write(int64_t fd, const uint8_t *data, size_t n) {
#ifdef _WIN32
    return pipe_io((LocalPipe *)(intptr_t)fd, (void *)data, n, 1);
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
