// Cross-platform shutdown signal self-pipe and process ID helper.
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static HANDLE g_shutdown_event = NULL;
static int g_noop_ctrl = 0;

static BOOL WINAPI ctrl_handler(DWORD type) {
    if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT) {
        if (!g_noop_ctrl && g_shutdown_event) SetEvent(g_shutdown_event);
        return TRUE;
    }
    return FALSE;
}

int32_t pc_hd_os_install_noop_ctrl(void) {
    g_noop_ctrl = 1;
    return SetConsoleCtrlHandler(ctrl_handler, TRUE) ? 1 : -1;
}

int64_t pc_hd_os_env_keys(uint8_t *out, size_t cap) {
    LPWCH block = GetEnvironmentStringsW();
    if (!block) return -1;
    size_t pos = 0;
    int overflow = 0;
    for (const wchar_t *p = block; *p != 0; p += wcslen(p) + 1) {
        const wchar_t *start = p;
        if (*start == L'=') continue;
        const wchar_t *eq = wcschr(start, L'=');
        if (!eq || eq == start) continue;
        int wlen = (int)(eq - start);
        int n = WideCharToMultiByte(CP_UTF8, 0, start, wlen, NULL, 0, NULL, NULL);
        if (n <= 0) continue;
        if (pos + (size_t)n + 1 > cap) { overflow = 1; break; }
        WideCharToMultiByte(CP_UTF8, 0, start, wlen, (char *)(out + pos), n, NULL, NULL);
        pos += (size_t)n;
        out[pos++] = 0;
    }
    FreeEnvironmentStringsW(block);
    return overflow ? -2 : (int64_t)pos;
}

int32_t pc_hd_os_unset_env(const uint8_t *name, size_t name_len) {
    if (!name || name_len == 0 || name_len > 4095 || memchr(name, 0, name_len) != NULL) return -1;
    wchar_t wname[4096];
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)name, (int)name_len, wname, 4095);
    if (n <= 0) return -1;
    wname[n] = 0;
    return SetEnvironmentVariableW(wname, NULL) ? 1 : -1;
}

int64_t pc_hd_os_stdin_read(uint8_t *buf, size_t cap) {
    if (!buf || cap == 0) return 0;
    HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
    if (h == NULL || h == INVALID_HANDLE_VALUE) return 0;
    DWORD want = cap > 0x7fffffffu ? 0x7fffffffu : (DWORD)cap;
    DWORD got = 0;
    if (!ReadFile(h, buf, want, &got, NULL)) {
        DWORD err = GetLastError();
        if (err == ERROR_BROKEN_PIPE || err == ERROR_HANDLE_EOF) return 0;
        return -1;
    }
    return (int64_t)got;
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

int64_t pc_hd_os_signal_fd(void) {
    return -1;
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

int64_t pc_hd_os_signal_fd(void) {
    return g_pipe[0] >= 0 ? (int64_t)g_pipe[0] : -1;
}

uint32_t pc_hd_os_pid(void) {
    return (uint32_t)getpid();
}

extern char **environ;

int32_t pc_hd_os_install_noop_ctrl(void) {
    return 1;
}

int64_t pc_hd_os_env_keys(uint8_t *out, size_t cap) {
    if (!environ) return 0;
    size_t pos = 0;
    for (char **e = environ; *e != NULL; ++e) {
        const char *eq = strchr(*e, '=');
        if (!eq || eq == *e) continue;
        size_t n = (size_t)(eq - *e);
        if (pos + n + 1 > cap) return -2;
        memcpy(out + pos, *e, n);
        pos += n;
        out[pos++] = 0;
    }
    return (int64_t)pos;
}

int32_t pc_hd_os_unset_env(const uint8_t *name, size_t name_len) {
    if (!name || name_len == 0 || name_len > 4095 || memchr(name, 0, name_len) != NULL) return -1;
    char cname[4096];
    memcpy(cname, name, name_len);
    cname[name_len] = '\0';
    return unsetenv(cname) == 0 ? 1 : -1;
}

int64_t pc_hd_os_stdin_read(uint8_t *buf, size_t cap) {
    if (!buf || cap == 0) return 0;
    for (;;) {
        ssize_t n = read(STDIN_FILENO, buf, cap);
        if (n >= 0) return (int64_t)n;
        if (errno == EINTR) continue;
        return -1;
    }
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
#endif
