// Persistent cross-platform SSH tunnel child process handle with isolated tree kill.
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define TUNNEL_ERR_CAP 262144

static uint32_t tp_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int tp_parse_argv(const uint8_t *buf, size_t len, uint32_t *out_argc) {
    if (!buf || len < 4) return -1;
    uint32_t argc = tp_u32_le(buf);
    if (argc == 0 || argc > 512) return -1;
    size_t pos = 4;
    for (uint32_t i = 0; i < argc; ++i) {
        if (len - pos < 4) return -1;
        uint32_t alen = tp_u32_le(buf + pos);
        pos += 4;
        if (len - pos < alen) return -1;
        if (alen > 0 && memchr(buf + pos, 0, alen) != NULL) return -1;
        pos += alen;
    }
    if (pos != len) return -1;
    *out_argc = argc;
    return 0;
}

static void tp_append_tail(uint8_t *dst, size_t *len, const uint8_t *src, size_t n) {
    if (n == 0) return;
    if (n >= TUNNEL_ERR_CAP) {
        memcpy(dst, src + (n - TUNNEL_ERR_CAP), TUNNEL_ERR_CAP);
        *len = TUNNEL_ERR_CAP;
        return;
    }
    if (*len + n > TUNNEL_ERR_CAP) {
        size_t drop = (*len + n) - TUNNEL_ERR_CAP;
        memmove(dst, dst + drop, *len - drop);
        *len -= drop;
    }
    memcpy(dst + *len, src, n);
    *len += n;
}

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

typedef struct {
    HANDLE process;
    HANDLE job;
    HANDLE err_read;
    uint8_t err_buf[TUNNEL_ERR_CAP];
    size_t err_len;
    int exited;
    int32_t exit_code;
} TpProc;

static pid_t tp_waitpid_retry(pid_t pid, int *st, int opts) {
    pid_t r;
    do {
        r = waitpid(pid, st, opts);
    } while (r < 0 && errno == EINTR);
    return r;
}

static void tp_drain_err(TpProc *p) {
    if (!p->err_read) return;
    uint8_t tmp[4096];
    for (;;) {
        DWORD avail = 0;
        if (!PeekNamedPipe(p->err_read, NULL, 0, NULL, &avail, NULL)) {
            CloseHandle(p->err_read);
            p->err_read = NULL;
            break;
        }
        if (avail == 0) break;
        DWORD want = avail < sizeof(tmp) ? avail : (DWORD)sizeof(tmp);
        DWORD got = 0;
        if (!ReadFile(p->err_read, tmp, want, &got, NULL) || got == 0) {
            CloseHandle(p->err_read);
            p->err_read = NULL;
            break;
        }
        tp_append_tail(p->err_buf, &p->err_len, tmp, (size_t)got);
    }
}

static int tp_append_win_arg(wchar_t **out, size_t *len, size_t *cap, const wchar_t *arg, size_t alen) {
    int need_q = (alen == 0);
    for (size_t i = 0; i < alen; ++i) {
        if (arg[i] == L' ' || arg[i] == L'\t' || arg[i] == L'"') { need_q = 1; break; }
    }
    size_t extra = (*len > 0 ? 1 : 0) + alen * 2 + 4;
    if (*len + extra >= *cap) {
        size_t ncap = (*cap + extra) * 2;
        wchar_t *nb = (wchar_t *)realloc(*out, ncap * sizeof(wchar_t));
        if (!nb) return -1;
        *out = nb;
        *cap = ncap;
    }
    if (*len > 0) (*out)[(*len)++] = L' ';
    if (!need_q) {
        memcpy(*out + *len, arg, alen * sizeof(wchar_t));
        *len += alen;
    } else {
        (*out)[(*len)++] = L'"';
        size_t bs = 0;
        for (size_t i = 0; i < alen; ++i) {
            if (arg[i] == L'\\') { bs++; continue; }
            if (arg[i] == L'"') {
                for (size_t j = 0; j < bs * 2 + 1; ++j) (*out)[(*len)++] = L'\\';
                (*out)[(*len)++] = L'"';
                bs = 0;
            } else {
                for (size_t j = 0; j < bs; ++j) (*out)[(*len)++] = L'\\';
                bs = 0;
                (*out)[(*len)++] = arg[i];
            }
        }
        for (size_t j = 0; j < bs * 2; ++j) (*out)[(*len)++] = L'\\';
        (*out)[(*len)++] = L'"';
    }
    (*out)[*len] = 0;
    return 0;
}

int64_t pc_hd_tunnel_spawn(const uint8_t *buf, size_t len) {
    uint32_t argc = 0;
    if (tp_parse_argv(buf, len, &argc) != 0) return -1;
    wchar_t *cmdline = NULL;
    size_t clen = 0, ccap = 0;
    size_t pos = 4;
    for (uint32_t i = 0; i < argc; ++i) {
        uint32_t alen = tp_u32_le(buf + pos);
        pos += 4;
        int wlen = alen == 0 ? 0 : MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)(buf + pos), (int)alen, NULL, 0);
        if (alen > 0 && wlen <= 0) { free(cmdline); return -1; }
        wchar_t *warg = (wchar_t *)calloc((size_t)wlen + 1, sizeof(wchar_t));
        if (!warg) { free(cmdline); return -1; }
        if (wlen > 0) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)(buf + pos), (int)alen, warg, wlen);
        int rc = tp_append_win_arg(&cmdline, &clen, &ccap, warg, (size_t)wlen);
        free(warg);
        if (rc != 0) { free(cmdline); return -1; }
        pos += alen;
    }
    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE nul_in = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    HANDLE nul_out = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    HANDLE err_r = NULL, err_w = NULL;
    if (nul_in == INVALID_HANDLE_VALUE || nul_out == INVALID_HANDLE_VALUE || !CreatePipe(&err_r, &err_w, &sa, 0)) {
        if (nul_in != INVALID_HANDLE_VALUE) CloseHandle(nul_in);
        if (nul_out != INVALID_HANDLE_VALUE) CloseHandle(nul_out);
        free(cmdline);
        return -1;
    }
    SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jli;
        memset(&jli, 0, sizeof(jli));
        jli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jli, sizeof(jli));
    }
    STARTUPINFOW si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nul_in;
    si.hStdOutput = nul_out;
    si.hStdError = err_w;
    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    BOOL ok = CreateProcessW(NULL, cmdline, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, NULL, &si, &pi);
    free(cmdline);
    CloseHandle(nul_in);
    CloseHandle(nul_out);
    CloseHandle(err_w);
    if (!ok) {
        CloseHandle(err_r);
        if (job) CloseHandle(job);
        return -1;
    }
    if (job && !AssignProcessToJobObject(job, pi.hProcess)) {
        CloseHandle(job);
        job = NULL;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    TpProc *p = (TpProc *)calloc(1, sizeof(TpProc));
    if (!p) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        CloseHandle(err_r);
        if (job) CloseHandle(job);
        return -1;
    }
    p->process = pi.hProcess;
    p->job = job;
    p->err_read = err_r;
    return (int64_t)(intptr_t)p;
}

int32_t pc_hd_tunnel_try_wait(int64_t handle, int32_t *exit_code) {
    if (handle == 0 || !exit_code) return -1;
    TpProc *p = (TpProc *)(intptr_t)handle;
    tp_drain_err(p);
    if (p->exited) { *exit_code = p->exit_code; return 1; }
    DWORD w = WaitForSingleObject(p->process, 0);
    if (w == WAIT_TIMEOUT) return 0;
    if (w != WAIT_OBJECT_0) return -1;
    DWORD code = 1;
    GetExitCodeProcess(p->process, &code);
    p->exited = 1;
    p->exit_code = (int32_t)code;
    tp_drain_err(p);
    *exit_code = p->exit_code;
    return 1;
}

int64_t pc_hd_tunnel_stderr_tail(int64_t handle, uint8_t *out, size_t cap) {
    if (handle == 0 || !out) return -1;
    TpProc *p = (TpProc *)(intptr_t)handle;
    tp_drain_err(p);
    size_t n = p->err_len < cap ? p->err_len : cap;
    if (n > 0) memcpy(out, p->err_buf + (p->err_len - n), n);
    return (int64_t)n;
}

void pc_hd_tunnel_kill(int64_t handle) {
    if (handle == 0) return;
    TpProc *p = (TpProc *)(intptr_t)handle;
    if (p->job) TerminateJobObject(p->job, 1);
    else if (p->process) TerminateProcess(p->process, 1);
    if (p->process) WaitForSingleObject(p->process, 1000);
    p->exited = 1;
    p->exit_code = -1;
    tp_drain_err(p);
}

void pc_hd_tunnel_close(int64_t handle) {
    if (handle == 0) return;
    TpProc *p = (TpProc *)(intptr_t)handle;
    if (!p->exited) pc_hd_tunnel_kill(handle);
    if (p->err_read) CloseHandle(p->err_read);
    if (p->job) CloseHandle(p->job);
    if (p->process) CloseHandle(p->process);
    free(p);
}
#else
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    pid_t pid;
    int err_fd;
    uint8_t err_buf[TUNNEL_ERR_CAP];
    size_t err_len;
    int exited;
    int32_t exit_code;
} TpProc;

static pid_t tp_waitpid_retry(pid_t pid, int *st, int opts) {
    pid_t r;
    do {
        r = waitpid(pid, st, opts);
    } while (r < 0 && errno == EINTR);
    return r;
}

static void tp_drain_err(TpProc *p) {
    if (p->err_fd < 0) return;
    uint8_t tmp[4096];
    for (;;) {
        ssize_t n = read(p->err_fd, tmp, sizeof(tmp));
        if (n > 0) { tp_append_tail(p->err_buf, &p->err_len, tmp, (size_t)n); continue; }
        if (n == 0) { close(p->err_fd); p->err_fd = -1; break; }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
        close(p->err_fd);
        p->err_fd = -1;
        break;
    }
}

int64_t pc_hd_tunnel_spawn(const uint8_t *buf, size_t len) {
    uint32_t argc = 0;
    if (tp_parse_argv(buf, len, &argc) != 0) return -1;
    char **argv = (char **)calloc((size_t)argc + 1, sizeof(char *));
    if (!argv) return -1;
    size_t pos = 4;
    for (uint32_t i = 0; i < argc; ++i) {
        uint32_t alen = tp_u32_le(buf + pos);
        pos += 4;
        argv[i] = (char *)malloc((size_t)alen + 1);
        if (!argv[i]) {
            for (uint32_t j = 0; j < i; ++j) free(argv[j]);
            free(argv);
            return -1;
        }
        if (alen > 0) memcpy(argv[i], buf + pos, alen);
        argv[i][alen] = '\0';
        pos += alen;
    }
    int ep[2] = {-1, -1};
    int sp[2] = {-1, -1};
    if (pipe(ep) != 0 || pipe(sp) != 0) {
        if (ep[0] >= 0) { close(ep[0]); close(ep[1]); }
        for (uint32_t i = 0; i < argc; ++i) free(argv[i]);
        free(argv);
        return -1;
    }
    fcntl(sp[0], F_SETFD, FD_CLOEXEC);
    fcntl(sp[1], F_SETFD, FD_CLOEXEC);
    fcntl(ep[0], F_SETFD, FD_CLOEXEC);
    int eflags = fcntl(ep[0], F_GETFL, 0);
    if (eflags >= 0) fcntl(ep[0], F_SETFL, eflags | O_NONBLOCK);
    pid_t pid = fork();
    if (pid < 0) {
        close(ep[0]); close(ep[1]); close(sp[0]); close(sp[1]);
        for (uint32_t i = 0; i < argc; ++i) free(argv[i]);
        free(argv);
        return -1;
    }
    if (pid == 0) {
        setpgid(0, 0);
        close(ep[0]); close(sp[0]);
        int dn = open("/dev/null", O_RDWR);
        if (dn >= 0) { dup2(dn, STDIN_FILENO); dup2(dn, STDOUT_FILENO); if (dn > 2) close(dn); }
        dup2(ep[1], STDERR_FILENO);
        if (ep[1] > 2) close(ep[1]);
        execvp(argv[0], argv);
        int e = errno;
        ssize_t unused = write(sp[1], &e, sizeof(e));
        (void)unused;
        _exit(127);
    }
    close(ep[1]); close(sp[1]);
    for (uint32_t i = 0; i < argc; ++i) free(argv[i]);
    free(argv);
    int exec_err = 0;
    ssize_t sn = 0;
    do {
        sn = read(sp[0], &exec_err, sizeof(exec_err));
    } while (sn < 0 && errno == EINTR);
    close(sp[0]);
    if (sn == (ssize_t)sizeof(exec_err) && exec_err != 0) {
        int st = 0;
        tp_waitpid_retry(pid, &st, 0);
        close(ep[0]);
        return -1;
    }
    TpProc *p = (TpProc *)calloc(1, sizeof(TpProc));
    if (!p) {
        kill(-pid, SIGKILL);
        int st = 0;
        tp_waitpid_retry(pid, &st, 0);
        close(ep[0]);
        return -1;
    }
    p->pid = pid;
    p->err_fd = ep[0];
    return (int64_t)(intptr_t)p;
}

int32_t pc_hd_tunnel_try_wait(int64_t handle, int32_t *exit_code) {
    if (handle == 0 || !exit_code) return -1;
    TpProc *p = (TpProc *)(intptr_t)handle;
    tp_drain_err(p);
    if (p->exited) { *exit_code = p->exit_code; return 1; }
    int st = 0;
    pid_t r = tp_waitpid_retry(p->pid, &st, WNOHANG);
    if (r == 0) return 0;
    if (r < 0) return -1;
    p->exited = 1;
    p->exit_code = WIFEXITED(st) ? WEXITSTATUS(st) : (WIFSIGNALED(st) ? (128 + WTERMSIG(st)) : -1);
    tp_drain_err(p);
    *exit_code = p->exit_code;
    return 1;
}

int64_t pc_hd_tunnel_stderr_tail(int64_t handle, uint8_t *out, size_t cap) {
    if (handle == 0 || !out) return -1;
    TpProc *p = (TpProc *)(intptr_t)handle;
    tp_drain_err(p);
    size_t n = p->err_len < cap ? p->err_len : cap;
    if (n > 0) memcpy(out, p->err_buf + (p->err_len - n), n);
    return (int64_t)n;
}

void pc_hd_tunnel_kill(int64_t handle) {
    if (handle == 0) return;
    TpProc *p = (TpProc *)(intptr_t)handle;
    if (p->exited) return;
    kill(-p->pid, SIGTERM);
    struct timespec ts = { 0, 10000000 };
    int st = 0;
    for (int i = 0; i < 25; ++i) {
        pid_t r = tp_waitpid_retry(p->pid, &st, WNOHANG);
        if (r == p->pid || r < 0) {
            p->exited = 1;
            p->exit_code = WIFEXITED(st) ? WEXITSTATUS(st) : (WIFSIGNALED(st) ? (128 + WTERMSIG(st)) : -1);
            tp_drain_err(p);
            return;
        }
        nanosleep(&ts, NULL);
    }
    kill(-p->pid, SIGKILL);
    tp_waitpid_retry(p->pid, &st, 0);
    p->exited = 1;
    p->exit_code = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
    tp_drain_err(p);
}

void pc_hd_tunnel_close(int64_t handle) {
    if (handle == 0) return;
    TpProc *p = (TpProc *)(intptr_t)handle;
    if (!p->exited) pc_hd_tunnel_kill(handle);
    if (p->err_fd >= 0) close(p->err_fd);
    free(p);
}
#endif
