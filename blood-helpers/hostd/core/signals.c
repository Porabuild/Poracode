// Cross-platform shutdown signal self-pipe and process ID helper.
#include <stddef.h>
#include <stdint.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static HANDLE g_shutdown_event = NULL;

static BOOL WINAPI ctrl_handler(DWORD type) {
    if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT) {
        if (g_shutdown_event) SetEvent(g_shutdown_event);
        return TRUE;
    }
    return FALSE;
}

int32_t pc_hd_os_signal_init(void) {
    if (!g_shutdown_event) {
        g_shutdown_event = CreateEventW(NULL, TRUE, FALSE, NULL);
        if (!g_shutdown_event) return -1;
        SetConsoleCtrlHandler(ctrl_handler, TRUE);
    }
    return 1;
}

int32_t pc_hd_os_signal_wait(int32_t timeout_ms) {
    if (!g_shutdown_event) return -1;
    DWORD wait = timeout_ms < 0 ? INFINITE : (DWORD)timeout_ms;
    DWORD r = WaitForSingleObject(g_shutdown_event, wait);
    return r == WAIT_OBJECT_0 ? 1 : (r == WAIT_TIMEOUT ? 0 : -1);
}

void pc_hd_os_signal_wake(void) {
    if (g_shutdown_event) SetEvent(g_shutdown_event);
}

uint32_t pc_hd_os_pid(void) {
    return (uint32_t)GetCurrentProcessId();
}

int32_t pc_hd_os_stdin_poll_eof(int32_t timeout_ms) {
    if (g_shutdown_event && WaitForSingleObject(g_shutdown_event, 0) == WAIT_OBJECT_0) return 2;
    HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
    if (h != NULL && h != INVALID_HANDLE_VALUE && GetFileType(h) == FILE_TYPE_PIPE) {
        DWORD avail = 0;
        if (!PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL)) {
            if (GetLastError() == ERROR_BROKEN_PIPE) return 1;
        } else if (avail > 0) {
            uint8_t sink[4096];
            DWORD want = avail < sizeof(sink) ? avail : (DWORD)sizeof(sink);
            DWORD got = 0;
            if (!ReadFile(h, sink, want, &got, NULL) || got == 0) return 1;
            return 0;
        }
    }
    DWORD wait = timeout_ms < 0 ? 100 : (DWORD)(timeout_ms > 100 ? 100 : timeout_ms);
    if (g_shutdown_event && WaitForSingleObject(g_shutdown_event, wait) == WAIT_OBJECT_0) return 2;
    return 0;
}

int32_t pc_hd_os_write_private(const uint8_t *path, size_t path_len, const uint8_t *data, size_t data_len) {
    (void)path; (void)path_len; (void)data; (void)data_len;
    return 0;
}
#else
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int g_pipe[2] = {-1, -1};

static void on_sig(int sig) {
    (void)sig;
    if (g_pipe[1] >= 0) {
        uint8_t b = 1;
        ssize_t unused = write(g_pipe[1], &b, 1);
        (void)unused;
    }
}

int32_t pc_hd_os_signal_init(void) {
    if (g_pipe[0] < 0) {
        if (pipe(g_pipe) != 0) return -1;
        for (int i = 0; i < 2; ++i) {
            fcntl(g_pipe[i], F_SETFD, FD_CLOEXEC);
            int flags = fcntl(g_pipe[i], F_GETFL, 0);
            if (flags >= 0) fcntl(g_pipe[i], F_SETFL, flags | O_NONBLOCK);
        }
        struct sigaction sa;
        sa.sa_handler = on_sig;
        sigemptyset(&sa.sa_mask);
        sa.sa_flags = SA_RESTART;
        sigaction(SIGINT, &sa, NULL);
        sigaction(SIGTERM, &sa, NULL);
        signal(SIGPIPE, SIG_IGN);
    }
    return 1;
}

int32_t pc_hd_os_signal_wait(int32_t timeout_ms) {
    if (g_pipe[0] < 0) return -1;
    struct pollfd pfd;
    pfd.fd = g_pipe[0];
    pfd.events = POLLIN;
    pfd.revents = 0;
    int r = poll(&pfd, 1, timeout_ms);
    if (r < 0) return errno == EINTR ? 0 : -1;
    return r > 0 ? 1 : 0;
}

void pc_hd_os_signal_wake(void) {
    if (g_pipe[1] >= 0) {
        uint8_t b = 1;
        ssize_t unused = write(g_pipe[1], &b, 1);
        (void)unused;
    }
}

uint32_t pc_hd_os_pid(void) {
    return (uint32_t)getpid();
}

int32_t pc_hd_os_stdin_poll_eof(int32_t timeout_ms) {
    struct pollfd pfds[2];
    nfds_t n = 1;
    pfds[0].fd = STDIN_FILENO;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    if (g_pipe[0] >= 0) {
        pfds[1].fd = g_pipe[0];
        pfds[1].events = POLLIN;
        pfds[1].revents = 0;
        n = 2;
    }
    int r = poll(pfds, n, timeout_ms);
    if (r < 0) return errno == EINTR ? 0 : 1;
    if (r == 0) return 0;
    if (n == 2 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL))) return 2;
    if (pfds[0].revents & POLLIN) {
        uint8_t sink[4096];
        ssize_t got = read(STDIN_FILENO, sink, sizeof(sink));
        if (got == 0) return 1;
        if (got < 0 && errno != EAGAIN && errno != EINTR) return 1;
        return 0;
    }
    if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) return 1;
    return 0;
}

int32_t pc_hd_os_write_private(const uint8_t *path, size_t path_len, const uint8_t *data, size_t data_len) {
    char *p = malloc(path_len + 1);
    if (!p) return -1;
    memcpy(p, path, path_len);
    p[path_len] = '\0';
    int fd = open(p, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    free(p);
    if (fd < 0) return -1;
    size_t sent = 0;
    while (sent < data_len) {
        ssize_t n = write(fd, data + sent, data_len - sent);
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return -1;
        }
        sent += (size_t)n;
    }
    int rc = close(fd);
    return rc == 0 ? 1 : -1;
}
#endif
