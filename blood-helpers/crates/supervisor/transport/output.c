// Narrow adapter for nonblocking, short writes on the dedicated framed
// endpoint. The in-process owner never changes its own standard handles.
#include <stdint.h>
#include <stddef.h>

#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): link the same runtime as the other adapters.
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

int32_t pc_output_begin(void) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!out || out == INVALID_HANDLE_VALUE) return -1;
    if (GetFileType(out) != FILE_TYPE_PIPE) return 0;
    DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
    return SetNamedPipeHandleState(out, &mode, NULL, NULL) ? 1 : -1;
}

void pc_output_end(int32_t pipe) {
    if (pipe) {
        DWORD mode = PIPE_READMODE_BYTE | PIPE_WAIT;
        SetNamedPipeHandleState(GetStdHandle(STD_OUTPUT_HANDLE), &mode, NULL, NULL);
    }
}

int64_t pc_output_some(const uint8_t *bytes, size_t count) {
    DWORD written = 0;
    DWORD length = count > 65536 ? 65536 : (DWORD)count;
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), bytes, length, &written, NULL)) return -1;
    return written;
}
#else
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>

int32_t pc_output_begin(void) {
    int flags = fcntl(STDOUT_FILENO, F_GETFL);
    if (flags < 0 || fcntl(STDOUT_FILENO, F_SETFL, flags | O_NONBLOCK) < 0) return -1;
    return flags;
}

void pc_output_end(int32_t flags) {
    (void)fcntl(STDOUT_FILENO, F_SETFL, flags);
}

// The endpoint holds a scoped SIGPIPE guard throughout this loop, including
// after the last stdin writer has been closed.
int64_t pc_output_some(const uint8_t *bytes, size_t count) {
    ssize_t n = write(STDOUT_FILENO, bytes, count > 65536 ? 65536 : count);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return 0;
    return n;
}
#endif
