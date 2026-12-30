// Cross-platform argv-only child execution with isolated process tree and timeout.
// Never invokes a shell. Returns exit code, -1 on spawn error, -2 on timeout, -3 on overflow.
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static int append_quoted_win_arg(char *dst, size_t cap, size_t *pos, const char *arg, size_t len) {
    if (*pos > 0) {
        if (*pos + 1 >= cap) return -1;
        dst[(*pos)++] = ' ';
    }
    int need_quote = (len == 0);
    for (size_t i = 0; i < len; ++i) {
        if (arg[i] == ' ' || arg[i] == '\t' || arg[i] == '"') { need_quote = 1; break; }
    }
    if (!need_quote) {
        if (*pos + len >= cap) return -1;
        memcpy(dst + *pos, arg, len);
        *pos += len;
        return 0;
    }
    if (*pos + 1 >= cap) return -1;
    dst[(*pos)++] = '"';
    size_t bs = 0;
    for (size_t i = 0; i < len; ++i) {
        if (arg[i] == '\\') { bs++; continue; }
        if (arg[i] == '"') {
            for (size_t j = 0; j < bs * 2 + 1; ++j) {
                if (*pos + 1 >= cap) return -1;
                dst[(*pos)++] = '\\';
            }
            if (*pos + 1 >= cap) return -1;
            dst[(*pos)++] = '"';
            bs = 0;
            continue;
        }
        for (size_t j = 0; j < bs; ++j) {
            if (*pos + 1 >= cap) return -1;
            dst[(*pos)++] = '\\';
        }
        bs = 0;
        if (*pos + 1 >= cap) return -1;
        dst[(*pos)++] = arg[i];
    }
    for (size_t j = 0; j < bs * 2; ++j) {
        if (*pos + 1 >= cap) return -1;
        dst[(*pos)++] = '\\';
    }
    if (*pos + 1 >= cap) return -1;
    dst[(*pos)++] = '"';
    return 0;
}

static void drain_pipe_win(HANDLE h, uint8_t *buf, size_t cap, size_t *len, int keep_tail, int *overflow) {
    DWORD avail = 0;
    while (PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL) && avail > 0) {
        uint8_t tmp[4096];
        DWORD want = avail < sizeof(tmp) ? avail : (DWORD)sizeof(tmp);
        DWORD got = 0;
        if (!ReadFile(h, tmp, want, &got, NULL) || got == 0) break;
        if (keep_tail && cap > 0) {
            if (*len + got > cap) *overflow = 1;
            if (got >= cap) {
                memcpy(buf, tmp + (got - cap), cap);
                *len = cap;
            } else {
                if (*len + got > cap) {
                    size_t drop = (*len + got) - cap;
                    memmove(buf, buf + drop, *len - drop);
                    *len -= drop;
                }
                memcpy(buf + *len, tmp, got);
                *len += got;
            }
        } else {
            size_t rem = cap > *len ? cap - *len : 0;
            size_t take = got < rem ? got : rem;
            if (take > 0) { memcpy(buf + *len, tmp, take); *len += take; }
            if (got > rem) *overflow = 1;
        }
        avail = 0;
    }
}

int32_t pc_hd_proc_run(
    const uint8_t *cmd_and_args, size_t cmd_args_len,
    const uint8_t *stdin_data, size_t stdin_len,
    int32_t timeout_ms, uint8_t keep_tail,
    uint8_t *out_buf, size_t out_cap, int64_t *out_len,
    uint8_t *err_buf, size_t err_cap, int64_t *err_len
) {
    if (!cmd_and_args || cmd_args_len == 0 || !out_len || !err_len) return -1;
    *out_len = 0; *err_len = 0;
    char cmdline[32768];
    size_t pos = 0, cpos = 0;
    while (pos < cmd_args_len) {
        size_t end = pos;
        while (end < cmd_args_len && cmd_and_args[end] != 0) end++;
        if (append_quoted_win_arg(cmdline, sizeof(cmdline), &cpos, (const char *)(cmd_and_args + pos), end - pos) != 0) {
            return -1;
        }
        pos = end + 1;
    }
    cmdline[cpos] = '\0';

    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE in_r = NULL, in_w = NULL, out_r = NULL, out_w = NULL, err_r = NULL, err_w = NULL;
    if (!CreatePipe(&in_r, &in_w, &sa, 0) || !CreatePipe(&out_r, &out_w, &sa, 0) || !CreatePipe(&err_r, &err_w, &sa, 0)) {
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
    STARTUPINFOA si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r; si.hStdOutput = out_w; si.hStdError = err_w;
    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    BOOL ok = CreateProcessA(NULL, cmdline, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, NULL, &si, &pi);
    CloseHandle(in_r); CloseHandle(out_w); CloseHandle(err_w);
    if (!ok) {
        if (job) CloseHandle(job);
        CloseHandle(in_w); CloseHandle(out_r); CloseHandle(err_r);
        return -1;
    }
    if (job) AssignProcessToJobObject(job, pi.hProcess);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    if (stdin_data && stdin_len > 0) {
        DWORD put = 0;
        WriteFile(in_w, stdin_data, (DWORD)stdin_len, &put, NULL);
    }
    CloseHandle(in_w);

    ULONGLONG start = GetTickCount64();
    ULONGLONG limit = timeout_ms > 0 ? (ULONGLONG)timeout_ms : 15000ULL;
    size_t ol = 0, el = 0; int oo = 0, eo = 0, timed_out = 0;
    for (;;) {
        drain_pipe_win(out_r, out_buf, out_cap, &ol, keep_tail, &oo);
        drain_pipe_win(err_r, err_buf, err_cap, &el, keep_tail, &eo);
        DWORD wr = WaitForSingleObject(pi.hProcess, 10);
        if (wr == WAIT_OBJECT_0) break;
        if (GetTickCount64() - start >= limit) {
            timed_out = 1;
            if (job) TerminateJobObject(job, 1);
            else TerminateProcess(pi.hProcess, 1);
            WaitForSingleObject(pi.hProcess, 2000);
            break;
        }
    }
    drain_pipe_win(out_r, out_buf, out_cap, &ol, keep_tail, &oo);
    drain_pipe_win(err_r, err_buf, err_cap, &el, keep_tail, &eo);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(out_r); CloseHandle(err_r);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job);
    *out_len = (int64_t)ol; *err_len = (int64_t)el;
    if (timed_out) return -2;
    if (!keep_tail && (oo || eo)) return -3;
    return (int32_t)code;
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

int32_t pc_hd_proc_run(
    const uint8_t *cmd_and_args, size_t cmd_args_len,
    const uint8_t *stdin_data, size_t stdin_len,
    int32_t timeout_ms, uint8_t keep_tail,
    uint8_t *out_buf, size_t out_cap, int64_t *out_len,
    uint8_t *err_buf, size_t err_cap, int64_t *err_len
) {
    if (!cmd_and_args || cmd_args_len == 0 || !out_len || !err_len) return -1;
    *out_len = 0; *err_len = 0;

    // Count and materialize NUL-separated argv array (never invokes a shell).
    size_t argc = 0;
    for (size_t i = 0; i < cmd_args_len; ++i) {
        if (cmd_and_args[i] == 0) argc++;
    }
    if (cmd_and_args[cmd_args_len - 1] != 0) argc++;
    if (argc == 0 || argc > 512) return -1;

    char *copy = malloc(cmd_args_len + 1);
    char **argv = calloc(argc + 1, sizeof(char *));
    if (!copy || !argv) { free(copy); free(argv); return -1; }
    memcpy(copy, cmd_and_args, cmd_args_len);
    copy[cmd_args_len] = '\0';
    size_t ai = 0, pos = 0;
    while (pos < cmd_args_len && ai < argc) {
        argv[ai++] = copy + pos;
        while (pos < cmd_args_len && copy[pos] != '\0') pos++;
        pos++;
    }
    argv[ai] = NULL;

    int in_p[2] = {-1, -1}, out_p[2] = {-1, -1}, err_p[2] = {-1, -1};
    if (pipe(in_p) != 0 || pipe(out_p) != 0 || pipe(err_p) != 0) {
        if (in_p[0] >= 0) { close(in_p[0]); close(in_p[1]); }
        if (out_p[0] >= 0) { close(out_p[0]); close(out_p[1]); }
        if (err_p[0] >= 0) { close(err_p[0]); close(err_p[1]); }
        free(copy); free(argv);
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
        free(copy); free(argv);
        return -1;
    }
    if (pid == 0) {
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
    free(copy); free(argv);
    setpgid(pid, pid);
    close(in_p[0]); close(out_p[1]); close(err_p[1]);
    set_nb(in_p[1]); set_nb(out_p[0]); set_nb(err_p[0]);

    size_t sent = 0, ol = 0, el = 0;
    int in_open = (stdin_data && stdin_len > 0) ? 1 : 0;
    if (!in_open) close(in_p[1]);
    int out_open = 1, err_open = 1, oo = 0, eo = 0, reaped = 0, timed_out = 0;
    int status = 0;
    int64_t deadline = mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 15000LL);
    uint8_t tmp[8192];

    while (in_open || out_open || err_open || !reaped) {
        int64_t now = mono_ms();
        if (!timed_out && now >= deadline) {
            timed_out = 1;
            kill_pg_graceful(pid);
            if (!reaped && waitpid(pid, &status, 0) == pid) reaped = 1;
            break;
        }
        struct pollfd pfds[3];
        nfds_t n = 0;
        int idx_in = -1, idx_out = -1, idx_err = -1;
        if (in_open) { idx_in = (int)n; pfds[n].fd = in_p[1]; pfds[n].events = POLLOUT; pfds[n].revents = 0; n++; }
        if (out_open) { idx_out = (int)n; pfds[n].fd = out_p[0]; pfds[n].events = POLLIN; pfds[n].revents = 0; n++; }
        if (err_open) { idx_err = (int)n; pfds[n].fd = err_p[0]; pfds[n].events = POLLIN; pfds[n].revents = 0; n++; }
        int rem = (int)(deadline - now);
        if (rem < 1) rem = 1;
        if (rem > 25) rem = 25;
        if (n > 0) {
            int pr = poll(pfds, n, rem);
            (void)pr;
            if (idx_in >= 0 && (pfds[idx_in].revents & (POLLOUT | POLLERR | POLLHUP))) {
                ssize_t w = write(in_p[1], stdin_data + sent, stdin_len - sent);
                if (w > 0) { sent += (size_t)w; if (sent >= stdin_len) { close(in_p[1]); in_open = 0; } }
                else if (w < 0 && errno != EAGAIN && errno != EINTR) { close(in_p[1]); in_open = 0; }
            }
            if (idx_out >= 0 && (pfds[idx_out].revents & (POLLIN | POLLHUP | POLLERR))) {
                for (;;) {
                    ssize_t r = read(out_p[0], tmp, sizeof(tmp));
                    if (r > 0) append_cap(out_buf, out_cap, &ol, tmp, (size_t)r, keep_tail, &oo);
                    else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EINTR)) { close(out_p[0]); out_open = 0; break; }
                    else break;
                }
            }
            if (idx_err >= 0 && (pfds[idx_err].revents & (POLLIN | POLLHUP | POLLERR))) {
                for (;;) {
                    ssize_t r = read(err_p[0], tmp, sizeof(tmp));
                    if (r > 0) append_cap(err_buf, err_cap, &el, tmp, (size_t)r, keep_tail, &eo);
                    else if (r == 0 || (r < 0 && errno != EAGAIN && errno != EINTR)) { close(err_p[0]); err_open = 0; break; }
                    else break;
                }
            }
        }
        if (!reaped) {
            pid_t wr = waitpid(pid, &status, WNOHANG);
            if (wr == pid) {
                reaped = 1;
                if (kill(-pid, 0) == 0 || errno == EPERM) kill_pg_graceful(pid);
            }
        }
    }
    if (in_open) close(in_p[1]);
    if (out_open) close(out_p[0]);
    if (err_open) close(err_p[0]);
    if (!reaped && waitpid(pid, &status, 0) == pid) reaped = 1;
    *out_len = (int64_t)ol; *err_len = (int64_t)el;
    if (timed_out) return -2;
    if (!keep_tail && (oo || eo)) return -3;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
}
#endif
