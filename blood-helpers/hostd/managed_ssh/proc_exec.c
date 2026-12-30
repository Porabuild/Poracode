// Cross-platform argv-only child execution with isolated process tree and timeout.
// Never invokes a shell. Returns 0=exited (exit_code set), -1=spawn/invalid, -2=timeout, -3=overflow, -4=cancelled.
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static uint32_t read_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int validate_argv_frame(const uint8_t *buf, size_t len, uint32_t *out_argc) {
    if (!buf || len < 4) return -1;
    uint32_t argc = read_u32_le(buf);
    if (argc == 0 || argc > 512) return -1;
    size_t pos = 4;
    for (uint32_t i = 0; i < argc; ++i) {
        if (len - pos < 4) return -1;
        uint32_t alen = read_u32_le(buf + pos);
        pos += 4;
        if (len - pos < alen) return -1;
        if (alen > 0 && memchr(buf + pos, 0, alen) != NULL) return -1;
        pos += alen;
    }
    if (pos != len) return -1;
    *out_argc = argc;
    return 0;
}

static void append_cap(uint8_t *buf, size_t cap, size_t *len, const uint8_t *src, size_t n, int keep_tail, int *overflow) {
    if (keep_tail && cap > 0) {
        if (*len + n > cap) *overflow = 1;
        if (n >= cap) {
            memcpy(buf, src + (n - cap), cap);
            *len = cap;
        } else {
            if (*len + n > cap) {
                size_t drop = (*len + n) - cap;
                memmove(buf, buf + drop, *len - drop);
                *len -= drop;
            }
            memcpy(buf + *len, src, n);
            *len += n;
        }
    } else {
        size_t rem = cap > *len ? cap - *len : 0;
        size_t take = n < rem ? n : rem;
        if (take > 0) { memcpy(buf + *len, src, take); *len += take; }
        if (n > rem) *overflow = 1;
    }
}

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static int append_quoted_win_arg_w(wchar_t *dst, size_t cap, size_t *pos, const wchar_t *arg, size_t len) {
    if (*pos > 0) {
        if (*pos + 1 >= cap) return -1;
        dst[(*pos)++] = L' ';
    }
    int need_quote = (len == 0);
    for (size_t i = 0; i < len; ++i) {
        if (arg[i] == L' ' || arg[i] == L'\t' || arg[i] == L'"') { need_quote = 1; break; }
    }
    if (!need_quote) {
        if (*pos + len >= cap) return -1;
        memcpy(dst + *pos, arg, len * sizeof(wchar_t));
        *pos += len;
        return 0;
    }
    if (*pos + 1 >= cap) return -1;
    dst[(*pos)++] = L'"';
    size_t bs = 0;
    for (size_t i = 0; i < len; ++i) {
        if (arg[i] == L'\\') { bs++; continue; }
        if (arg[i] == L'"') {
            for (size_t j = 0; j < bs * 2 + 1; ++j) {
                if (*pos + 1 >= cap) return -1;
                dst[(*pos)++] = L'\\';
            }
            if (*pos + 1 >= cap) return -1;
            dst[(*pos)++] = L'"';
            bs = 0;
            continue;
        }
        for (size_t j = 0; j < bs; ++j) {
            if (*pos + 1 >= cap) return -1;
            dst[(*pos)++] = L'\\';
        }
        bs = 0;
        if (*pos + 1 >= cap) return -1;
        dst[(*pos)++] = arg[i];
    }
    for (size_t j = 0; j < bs * 2; ++j) {
        if (*pos + 1 >= cap) return -1;
        dst[(*pos)++] = L'\\';
    }
    if (*pos + 1 >= cap) return -1;
    dst[(*pos)++] = L'"';
    return 0;
}

typedef struct {
    HANDLE handle;
    uint8_t *data;
    size_t len;
} StdinWriterArgs;

static DWORD WINAPI win_stdin_writer(LPVOID param) {
    StdinWriterArgs *a = (StdinWriterArgs *)param;
    size_t sent = 0;
    while (sent < a->len) {
        size_t rem = a->len - sent;
        DWORD want = rem > 0x10000u ? 0x10000u : (DWORD)rem;
        DWORD put = 0;
        if (!WriteFile(a->handle, a->data + sent, want, &put, NULL) || put == 0) break;
        sent += (size_t)put;
    }
    CloseHandle(a->handle);
    free(a->data);
    free(a);
    return 0;
}

static void drain_pipe_win(HANDLE h, uint8_t *buf, size_t cap, size_t *len, int keep_tail, int *overflow) {
    DWORD avail = 0;
    while (PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL) && avail > 0) {
        uint8_t tmp[4096];
        DWORD want = avail < sizeof(tmp) ? avail : (DWORD)sizeof(tmp);
        DWORD got = 0;
        if (!ReadFile(h, tmp, want, &got, NULL) || got == 0) break;
        append_cap(buf, cap, len, tmp, (size_t)got, keep_tail, overflow);
        avail = 0;
    }
}

static int win_stdin_eof_broken(void) {
    HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
    if (!h || h == INVALID_HANDLE_VALUE) return 0;
    DWORD avail = 0;
    if (!PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL)) {
        DWORD err = GetLastError();
        if (err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED) return 1;
    }
    return 0;
}

int32_t pc_hd_proc_run(
    const uint8_t *cmd_and_args, size_t cmd_args_len,
    const uint8_t *stdin_data, size_t stdin_len,
    int32_t timeout_ms, uint8_t keep_tail, uint8_t cancel_on_stdin_eof,
    uint8_t *out_buf, size_t out_cap, int64_t *out_len,
    uint8_t *err_buf, size_t err_cap, int64_t *err_len,
    int32_t *exit_code
) {
    if (!out_len || !err_len || !exit_code) return -1;
    *out_len = 0; *err_len = 0; *exit_code = -1;
    uint32_t argc = 0;
    if (validate_argv_frame(cmd_and_args, cmd_args_len, &argc) != 0) return -1;
    wchar_t *cmdline = (wchar_t *)malloc(32768 * sizeof(wchar_t));
    if (!cmdline) return -1;
    size_t pos = 4, cpos = 0;
    int bad = 0;
    for (uint32_t i = 0; i < argc; ++i) {
        uint32_t alen = read_u32_le(cmd_and_args + pos);
        pos += 4;
        int wlen = 0;
        wchar_t *warg = NULL;
        if (alen > 0) {
            wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)(cmd_and_args + pos), (int)alen, NULL, 0);
            if (wlen <= 0) { bad = 1; break; }
            warg = (wchar_t *)malloc((size_t)wlen * sizeof(wchar_t));
            if (!warg) { bad = 1; break; }
            if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)(cmd_and_args + pos), (int)alen, warg, wlen) != wlen) {
                free(warg); bad = 1; break;
            }
        }
        int qr = append_quoted_win_arg_w(cmdline, 32768, &cpos, warg ? warg : L"", (size_t)wlen);
        free(warg);
        if (qr != 0) { bad = 1; break; }
        pos += alen;
    }
    if (bad) { free(cmdline); return -1; }
    cmdline[cpos] = L'\0';

    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE in_r = NULL, in_w = NULL, out_r = NULL, out_w = NULL, err_r = NULL, err_w = NULL;
    if (!CreatePipe(&in_r, &in_w, &sa, 0) || !CreatePipe(&out_r, &out_w, &sa, 0) || !CreatePipe(&err_r, &err_w, &sa, 0)) {
        free(cmdline);
        if (in_r) CloseHandle(in_r); if (in_w) CloseHandle(in_w);
        if (out_r) CloseHandle(out_r); if (out_w) CloseHandle(out_w);
        if (err_r) CloseHandle(err_r); if (err_w) CloseHandle(err_w);
        return -1;
    }
    SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }
    STARTUPINFOW si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r; si.hStdOutput = out_w; si.hStdError = err_w;
    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    BOOL ok = CreateProcessW(NULL, cmdline, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, NULL, &si, &pi);
    free(cmdline);
    CloseHandle(in_r); CloseHandle(out_w); CloseHandle(err_w);
    if (!ok) {
        if (job) CloseHandle(job);
        CloseHandle(in_w); CloseHandle(out_r); CloseHandle(err_r);
        return -1;
    }
    if (job && !AssignProcessToJobObject(job, pi.hProcess)) {
        CloseHandle(job);
        job = NULL;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    HANDLE writer = NULL;
    if (stdin_data && stdin_len > 0) {
        StdinWriterArgs *wa = (StdinWriterArgs *)malloc(sizeof(StdinWriterArgs));
        uint8_t *copy = (uint8_t *)malloc(stdin_len);
        if (wa && copy) {
            memcpy(copy, stdin_data, stdin_len);
            wa->handle = in_w; wa->data = copy; wa->len = stdin_len;
            writer = CreateThread(NULL, 0, win_stdin_writer, wa, 0, NULL);
        }
        if (!writer) {
            free(copy); free(wa);
            CloseHandle(in_w); CloseHandle(out_r); CloseHandle(err_r);
            if (job) { TerminateJobObject(job, 1); CloseHandle(job); }
            else TerminateProcess(pi.hProcess, 1);
            WaitForSingleObject(pi.hProcess, 2000);
            CloseHandle(pi.hProcess);
            return -1;
        }
    } else {
        CloseHandle(in_w);
    }

    ULONGLONG start = GetTickCount64();
    ULONGLONG limit = timeout_ms > 0 ? (ULONGLONG)timeout_ms : 15000ULL;
    size_t ol = 0, el = 0; int oo = 0, eo = 0, timed_out = 0, cancelled = 0;
    for (;;) {
        drain_pipe_win(out_r, out_buf, out_cap, &ol, keep_tail, &oo);
        drain_pipe_win(err_r, err_buf, err_cap, &el, keep_tail, &eo);
        DWORD wr = WaitForSingleObject(pi.hProcess, 10);
        if (wr == WAIT_OBJECT_0) break;
        if (cancel_on_stdin_eof && win_stdin_eof_broken()) {
            cancelled = 1;
            if (job) TerminateJobObject(job, 1);
            else TerminateProcess(pi.hProcess, 1);
            WaitForSingleObject(pi.hProcess, 2000);
            break;
        }
        if (GetTickCount64() - start >= limit) {
            timed_out = 1;
            if (job) TerminateJobObject(job, 1);
            else TerminateProcess(pi.hProcess, 1);
            WaitForSingleObject(pi.hProcess, 2000);
            break;
        }
    }
    if (writer) {
        if (WaitForSingleObject(writer, 2000) == WAIT_TIMEOUT) {
            CancelSynchronousIo(writer);
            WaitForSingleObject(writer, 1000);
        }
        CloseHandle(writer);
    }
    drain_pipe_win(out_r, out_buf, out_cap, &ol, keep_tail, &oo);
    drain_pipe_win(err_r, err_buf, err_cap, &el, keep_tail, &eo);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(out_r); CloseHandle(err_r);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job);
    *out_len = (int64_t)ol; *err_len = (int64_t)el;
    if (cancelled) return -4;
    if (timed_out) return -2;
    if (!keep_tail && (oo || eo)) return -3;
    *exit_code = (int32_t)code;
    return 0;
}
#else
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static void set_nb(int fd) {
    int f = fcntl(fd, F_GETFL, 0);
    if (f >= 0) fcntl(fd, F_SETFL, f | O_NONBLOCK);
}

static void kill_pg_graceful(pid_t pid) {
    if (pid <= 0) return;
    kill(-pid, SIGTERM);
    struct timespec req = { 0, 50000000L };
    nanosleep(&req, NULL);
    kill(-pid, SIGKILL);
}

static pid_t wait_pid_retry(pid_t pid, int *status, int opts) {
    for (;;) {
        pid_t r = waitpid(pid, status, opts);
        if (r < 0 && errno == EINTR) continue;
        return r;
    }
}

static void drain_pipe_posix(int *fd, int *open, uint8_t *buf, size_t cap, size_t *len, int keep_tail, int *overflow) {
    uint8_t tmp[8192];
    for (;;) {
        ssize_t r = read(*fd, tmp, sizeof(tmp));
        if (r > 0) append_cap(buf, cap, len, tmp, (size_t)r, keep_tail, overflow);
        else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EINTR)) { close(*fd); *open = 0; break; }
        else break;
    }
}

int32_t pc_hd_proc_run(
    const uint8_t *cmd_and_args, size_t cmd_args_len,
    const uint8_t *stdin_data, size_t stdin_len,
    int32_t timeout_ms, uint8_t keep_tail, uint8_t cancel_on_stdin_eof,
    uint8_t *out_buf, size_t out_cap, int64_t *out_len,
    uint8_t *err_buf, size_t err_cap, int64_t *err_len,
    int32_t *exit_code
) {
    if (!out_len || !err_len || !exit_code) return -1;
    *out_len = 0; *err_len = 0; *exit_code = -1;
    uint32_t argc = 0;
    if (validate_argv_frame(cmd_and_args, cmd_args_len, &argc) != 0) return -1;

    char **argv = calloc((size_t)argc + 1, sizeof(char *));
    if (!argv) return -1;
    size_t pos = 4;
    for (uint32_t i = 0; i < argc; ++i) {
        uint32_t alen = read_u32_le(cmd_and_args + pos);
        pos += 4;
        char *s = malloc((size_t)alen + 1);
        if (!s) {
            for (uint32_t j = 0; j < i; ++j) free(argv[j]);
            free(argv);
            return -1;
        }
        if (alen > 0) memcpy(s, cmd_and_args + pos, alen);
        s[alen] = '\0';
        argv[i] = s;
        pos += alen;
    }
    argv[argc] = NULL;

    int in_p[2] = {-1, -1}, out_p[2] = {-1, -1}, err_p[2] = {-1, -1};
    if (pipe(in_p) != 0 || pipe(out_p) != 0 || pipe(err_p) != 0) {
        if (in_p[0] >= 0) { close(in_p[0]); close(in_p[1]); }
        if (out_p[0] >= 0) { close(out_p[0]); close(out_p[1]); }
        if (err_p[0] >= 0) { close(err_p[0]); close(err_p[1]); }
        for (uint32_t i = 0; i < argc; ++i) free(argv[i]);
        free(argv);
        return -1;
    }
    for (int i = 0; i < 2; ++i) {
        fcntl(in_p[i], F_SETFD, FD_CLOEXEC);
        fcntl(out_p[i], F_SETFD, FD_CLOEXEC);
        fcntl(err_p[i], F_SETFD, FD_CLOEXEC);
    }

    pid_t pid = fork();
    if (pid < 0) {
        close(in_p[0]); close(in_p[1]); close(out_p[0]); close(out_p[1]); close(err_p[0]); close(err_p[1]);
        for (uint32_t i = 0; i < argc; ++i) free(argv[i]);
        free(argv);
        return -1;
    }
    if (pid == 0) {
        signal(SIGPIPE, SIG_DFL);
        setpgid(0, 0);
        dup2(in_p[0], STDIN_FILENO);
        dup2(out_p[1], STDOUT_FILENO);
        dup2(err_p[1], STDERR_FILENO);
        close(in_p[0]); close(in_p[1]);
        close(out_p[0]); close(out_p[1]);
        close(err_p[0]); close(err_p[1]);
        execvp(argv[0], argv);
        _exit(127);
    }
    for (uint32_t i = 0; i < argc; ++i) free(argv[i]);
    free(argv);
    setpgid(pid, pid);
    close(in_p[0]); close(out_p[1]); close(err_p[1]);
    set_nb(in_p[1]); set_nb(out_p[0]); set_nb(err_p[0]);

    size_t sent = 0, ol = 0, el = 0;
    int in_open = (stdin_data && stdin_len > 0) ? 1 : 0;
    if (!in_open) close(in_p[1]);
    int out_open = 1, err_open = 1, oo = 0, eo = 0, reaped = 0, timed_out = 0, cancelled = 0;
    int status = 0;
    int64_t deadline = mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 15000LL);

    while (in_open || out_open || err_open || !reaped) {
        int64_t now = mono_ms();
        if (!timed_out && !cancelled && now >= deadline) {
            timed_out = 1;
            kill_pg_graceful(pid);
            if (!reaped && wait_pid_retry(pid, &status, 0) == pid) reaped = 1;
            break;
        }
        struct pollfd pfds[4];
        nfds_t n = 0;
        int idx_in = -1, idx_out = -1, idx_err = -1, idx_cancel = -1;
        if (in_open) { idx_in = (int)n; pfds[n].fd = in_p[1]; pfds[n].events = POLLOUT; pfds[n].revents = 0; n++; }
        if (out_open) { idx_out = (int)n; pfds[n].fd = out_p[0]; pfds[n].events = POLLIN; pfds[n].revents = 0; n++; }
        if (err_open) { idx_err = (int)n; pfds[n].fd = err_p[0]; pfds[n].events = POLLIN; pfds[n].revents = 0; n++; }
        if (cancel_on_stdin_eof) { idx_cancel = (int)n; pfds[n].fd = STDIN_FILENO; pfds[n].events = POLLHUP | POLLERR; pfds[n].revents = 0; n++; }
        int rem = (int)(deadline - now);
        if (rem < 1) rem = 1;
        if (rem > 25) rem = 25;
        if (n > 0) {
            (void)poll(pfds, n, rem);
            if (idx_cancel >= 0 && (pfds[idx_cancel].revents & (POLLHUP | POLLERR | POLLNVAL))) {
                cancelled = 1;
                kill_pg_graceful(pid);
                if (!reaped && wait_pid_retry(pid, &status, 0) == pid) reaped = 1;
                break;
            }
            if (idx_in >= 0 && (pfds[idx_in].revents & (POLLOUT | POLLERR | POLLHUP))) {
                ssize_t w = write(in_p[1], stdin_data + sent, stdin_len - sent);
                if (w > 0) { sent += (size_t)w; if (sent >= stdin_len) { close(in_p[1]); in_open = 0; } }
                else if (w < 0 && errno != EAGAIN && errno != EINTR) { close(in_p[1]); in_open = 0; }
            }
            if (idx_out >= 0 && (pfds[idx_out].revents & (POLLIN | POLLHUP | POLLERR))) {
                drain_pipe_posix(&out_p[0], &out_open, out_buf, out_cap, &ol, keep_tail, &oo);
            }
            if (idx_err >= 0 && (pfds[idx_err].revents & (POLLIN | POLLHUP | POLLERR))) {
                drain_pipe_posix(&err_p[0], &err_open, err_buf, err_cap, &el, keep_tail, &eo);
            }
        } else if (!reaped) {
            struct timespec slp = { 0, 10000000L };
            nanosleep(&slp, NULL);
        }
        if (!reaped) {
            pid_t wr = wait_pid_retry(pid, &status, WNOHANG);
            if (wr == pid) {
                reaped = 1;
                if (kill(-pid, 0) == 0 || errno == EPERM) kill_pg_graceful(pid);
            }
        }
    }
    if (in_open) close(in_p[1]);
    if (out_open) close(out_p[0]);
    if (err_open) close(err_p[0]);
    if (!reaped && wait_pid_retry(pid, &status, 0) == pid) reaped = 1;
    *out_len = (int64_t)ol; *err_len = (int64_t)el;
    if (cancelled) return -4;
    if (timed_out) return -2;
    if (!keep_tail && (oo || eo)) return -3;
    if (WIFEXITED(status)) *exit_code = WEXITSTATUS(status);
    else if (WIFSIGNALED(status)) *exit_code = 128 + WTERMSIG(status);
    else *exit_code = 1;
    return 0;
}
#endif
