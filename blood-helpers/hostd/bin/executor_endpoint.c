// UPSTREAM(blood/static-msvc-crt): use the static CRT declarations before any headers.
#ifdef _WIN32
#undef _DLL
#endif
// The Blood owner drives framing and deadlines. These handles provide one
// nonblocking operation at a time, with no inherited handles or SIGPIPE.
#include <stdint.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
static HANDLE open_executor_pipe(const char *name) {
    return CreateFileA(name, GENERIC_READ | GENERIC_WRITE, 0, NULL,
                       OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
}

int64_t pc_hd_executor_connect(const uint8_t *path, uint64_t len) {
    char name[256];
    if (!len || len >= sizeof(name) || memchr(path, 0, len)) return -1;
    memcpy(name, path, len);
    name[len] = 0;
    HANDLE h = open_executor_pipe(name);
    if (h == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY && WaitNamedPipeA(name, 1000)) {
        h = open_executor_pipe(name);
    }
    if (h == INVALID_HANDLE_VALUE) return -1;
    DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
    if (!SetNamedPipeHandleState(h, &mode, NULL, NULL)) {
        CloseHandle(h);
        return -1;
    }
    return (int64_t)(intptr_t)h;
}
int64_t pc_hd_executor_read(int64_t fd, uint8_t *out, uint64_t len) {
    DWORD n = 0;
    if (ReadFile((HANDLE)(intptr_t)fd, out, (DWORD)len, &n, NULL)) return n;
    return GetLastError() == ERROR_NO_DATA ? 0 : -1;
}
int64_t pc_hd_executor_write(int64_t fd, const uint8_t *data, uint64_t len) {
    DWORD n = 0;
    if (WriteFile((HANDLE)(intptr_t)fd, data, (DWORD)len, &n, NULL)) return n;
    return -1;
}
void pc_hd_executor_close(int64_t fd) {
    if (fd < 0) return;
    CloseHandle((HANDLE)(intptr_t)fd);
}
#else
#include <errno.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int64_t pc_hd_executor_connect(const uint8_t *path, uint64_t len) {
    struct sockaddr_un addr = {0};
    if (!len || len >= sizeof(addr.sun_path) || memchr(path, 0, len)) return -1;
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, path, len);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0 ||
        connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}
static int64_t result(ssize_t n) {
    if (n > 0) return n;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return 0;
    return -1;
}
int64_t pc_hd_executor_read(int64_t fd, uint8_t *out, uint64_t len) {
    return result(recv((int)fd, out, len, 0));
}
int64_t pc_hd_executor_write(int64_t fd, const uint8_t *data, uint64_t len) {
    return result(send((int)fd, data, len, MSG_NOSIGNAL));
}
void pc_hd_executor_close(int64_t fd) {
    if (fd < 0) return;
    close((int)fd);
}
#endif
