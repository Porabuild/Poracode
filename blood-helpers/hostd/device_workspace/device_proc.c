// Binary-safe argv child execution (raw bytes, never UTF-8), Unix +x check,
// detached process spawn/poll, cancel flags, private tempdir helpers, and
// POSIX idb_companion lifecycle (1-line JSON handshake + background stdout drain).
// Handles from pc_hd_dev_run MUST be released via pc_hd_dev_free.
// Handles from pc_hd_dev_cancel_new MUST be released via pc_hd_dev_cancel_free.
// Handles from pc_hd_idb_start MUST be released via pc_hd_idb_stop.
// UPSTREAM(blood/static-msvc-crt): match static CRT selected by windows_release.py.
#ifdef _WIN32
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    int32_t status;    // 0=exited, -1=spawn/invalid, -2=timeout, -3=overflow, -4=cancelled
    int32_t exit_code;
    uint8_t *stdout_buf;
    size_t stdout_len;
    uint8_t *stderr_buf;
    size_t stderr_len;
} DevProcResult;

static uint32_t dp_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int dp_validate_argv(const uint8_t *buf, size_t len, uint32_t *out_argc) {
    if (!buf || len < 4) return -1;
    uint32_t argc = dp_u32_le(buf);
    if (argc == 0 || argc > 512) return -1;
    size_t pos = 4;
    for (uint32_t i = 0; i < argc; ++i) {
        if (len - pos < 4) return -1;
        uint32_t alen = dp_u32_le(buf + pos);
        pos += 4;
        if (len - pos < alen) return -1;
        if (alen > 0 && memchr(buf + pos, 0, alen) != NULL) return -1;
        pos += alen;
    }
    if (pos != len) return -1;
    *out_argc = argc;
    return 0;
}

static int dp_append_dyn(uint8_t **buf, size_t *len, size_t *cap, size_t limit, const uint8_t *src, size_t n) {
    if (n == 0) return 0;
    if (*len > limit || n > limit - *len) return -3;
    if (*len + n > *cap) {
        size_t next = *cap ? *cap * 2 : 4096;
        while (next < *len + n) {
            if (next > limit / 2) { next = limit; break; }
            next *= 2;
        }
        if (next > limit) next = limit;
        uint8_t *grown = (uint8_t *)realloc(*buf, next);
        if (!grown) return -1;
        *buf = grown;
        *cap = next;
    }
    memcpy(*buf + *len, src, n);
    *len += n;
    return 0;
}

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

typedef struct {
    volatile LONG flag;
} DevCancel;

int64_t pc_hd_dev_cancel_new(void) {
    DevCancel *c = (DevCancel *)calloc(1, sizeof(DevCancel));
    return (int64_t)(intptr_t)c;
}

void pc_hd_dev_cancel_trip(int64_t h) {
    DevCancel *c = (DevCancel *)(intptr_t)h;
    if (c) InterlockedExchange(&c->flag, 1);
}

void pc_hd_dev_cancel_free(int64_t h) {
    free((void *)(intptr_t)h);
}

static int dp_is_cancelled(int64_t cancel_ptr) {
    DevCancel *c = (DevCancel *)(intptr_t)cancel_ptr;
    return c && InterlockedCompareExchange(&c->flag, 0, 0) != 0;
}

static int dp_win_append_arg(wchar_t *dst, size_t cap, size_t *pos, const wchar_t *arg, size_t len) {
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

static wchar_t *dp_win_build_cmdline(const uint8_t *argv_frame, size_t argv_len) {
    uint32_t argc = 0;
    if (dp_validate_argv(argv_frame, argv_len, &argc) != 0) return NULL;
    wchar_t *cmdline = (wchar_t *)malloc(32768 * sizeof(wchar_t));
    if (!cmdline) return NULL;
    size_t pos = 4, cpos = 0;
    for (uint32_t i = 0; i < argc; ++i) {
        uint32_t alen = dp_u32_le(argv_frame + pos);
        pos += 4;
        int wlen = 0;
        wchar_t *warg = NULL;
        if (alen > 0) {
            wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)(argv_frame + pos), (int)alen, NULL, 0);
            if (wlen <= 0) { free(cmdline); return NULL; }
            warg = (wchar_t *)malloc((size_t)wlen * sizeof(wchar_t));
            if (!warg) { free(cmdline); return NULL; }
            if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)(argv_frame + pos), (int)alen, warg, wlen) != wlen) {
                free(warg); free(cmdline); return NULL;
            }
        }
        int qr = dp_win_append_arg(cmdline, 32768, &cpos, warg ? warg : L"", (size_t)wlen);
        free(warg);
        if (qr != 0) { free(cmdline); return NULL; }
        pos += alen;
    }
    cmdline[cpos] = L'\0';
    return cmdline;
}

typedef struct {
    HANDLE handle;
    uint8_t *data;
    size_t len;
} DevStdinWriter;

static DWORD WINAPI dp_win_stdin_writer(LPVOID param) {
    DevStdinWriter *a = (DevStdinWriter *)param;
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

static int dp_win_drain_dyn(HANDLE h, uint8_t **buf, size_t *len, size_t *cap, size_t limit) {
    DWORD avail = 0;
    while (PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL) && avail > 0) {
        uint8_t tmp[16384];
        DWORD want = avail < sizeof(tmp) ? avail : (DWORD)sizeof(tmp);
        DWORD got = 0;
        if (!ReadFile(h, tmp, want, &got, NULL) || got == 0) break;
        int rc = dp_append_dyn(buf, len, cap, limit, tmp, (size_t)got);
        if (rc != 0) return rc;
        avail = 0;
    }
    return 0;
}

int32_t pc_hd_dev_is_exec(const uint8_t *path, size_t len) {
    if (!path || len == 0 || len > 32767) return 0;
    char *utf8 = (char *)malloc(len + 1);
    if (!utf8) return 0;
    memcpy(utf8, path, len);
    utf8[len] = '\0';
    int wn = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, NULL, 0);
    if (wn <= 0) { free(utf8); return 0; }
    wchar_t *wpath = (wchar_t *)malloc((size_t)wn * sizeof(wchar_t));
    if (!wpath) { free(utf8); return 0; }
    MultiByteToWideChar(CP_UTF8, 0, utf8, -1, wpath, wn);
    free(utf8);
    DWORD attr = GetFileAttributesW(wpath);
    free(wpath);
    return (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY)) ? 1 : 0;
}

int64_t pc_hd_dev_run(
    const uint8_t *argv_frame, size_t argv_len,
    const uint8_t *stdin_data, size_t stdin_len,
    int32_t timeout_ms, uint64_t max_stdout, uint64_t max_stderr,
    int64_t cancel_ptr
) {
    DevProcResult *res = (DevProcResult *)calloc(1, sizeof(DevProcResult));
    if (!res) return 0;
    res->status = -1;
    if (dp_is_cancelled(cancel_ptr)) { res->status = -4; return (int64_t)(intptr_t)res; }
    wchar_t *cmdline = dp_win_build_cmdline(argv_frame, argv_len);
    if (!cmdline) return (int64_t)(intptr_t)res;

    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE in_r = NULL, in_w = NULL, out_r = NULL, out_w = NULL, err_r = NULL, err_w = NULL;
    if (!CreatePipe(&in_r, &in_w, &sa, 0) || !CreatePipe(&out_r, &out_w, &sa, 0) || !CreatePipe(&err_r, &err_w, &sa, 0)) {
        free(cmdline);
        if (in_r) CloseHandle(in_r); if (in_w) CloseHandle(in_w);
        if (out_r) CloseHandle(out_r); if (out_w) CloseHandle(out_w);
        if (err_r) CloseHandle(err_r); if (err_w) CloseHandle(err_w);
        return (int64_t)(intptr_t)res;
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
        return (int64_t)(intptr_t)res;
    }
    if (job && !AssignProcessToJobObject(job, pi.hProcess)) {
        CloseHandle(job);
        job = NULL;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    HANDLE writer = NULL;
    if (stdin_data && stdin_len > 0) {
        DevStdinWriter *wa = (DevStdinWriter *)malloc(sizeof(DevStdinWriter));
        uint8_t *copy = (uint8_t *)malloc(stdin_len);
        if (wa && copy) {
            memcpy(copy, stdin_data, stdin_len);
            wa->handle = in_w; wa->data = copy; wa->len = stdin_len;
            writer = CreateThread(NULL, 0, dp_win_stdin_writer, wa, 0, NULL);
        }
        if (!writer) {
            free(copy); free(wa);
            CloseHandle(in_w); CloseHandle(out_r); CloseHandle(err_r);
            if (job) { TerminateJobObject(job, 1); CloseHandle(job); }
            else TerminateProcess(pi.hProcess, 1);
            WaitForSingleObject(pi.hProcess, 2000);
            CloseHandle(pi.hProcess);
            return (int64_t)(intptr_t)res;
        }
    } else {
        CloseHandle(in_w);
    }

    ULONGLONG start = GetTickCount64();
    ULONGLONG limit = timeout_ms > 0 ? (ULONGLONG)timeout_ms : 15000ULL;
    size_t out_cap = 0, err_cap = 0;
    int fail_code = 0;
    for (;;) {
        int rc = dp_win_drain_dyn(out_r, &res->stdout_buf, &res->stdout_len, &out_cap, (size_t)max_stdout);
        if (rc != 0) { fail_code = rc; break; }
        rc = dp_win_drain_dyn(err_r, &res->stderr_buf, &res->stderr_len, &err_cap, (size_t)max_stderr);
        if (rc != 0) { fail_code = rc; break; }
        if (dp_is_cancelled(cancel_ptr)) { fail_code = -4; break; }
        DWORD wr = WaitForSingleObject(pi.hProcess, 10);
        if (wr == WAIT_OBJECT_0) break;
        if (GetTickCount64() - start >= limit) { fail_code = -2; break; }
    }
    if (fail_code != 0) {
        if (job) TerminateJobObject(job, 1);
        else TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 2000);
    } else {
        int rc = dp_win_drain_dyn(out_r, &res->stdout_buf, &res->stdout_len, &out_cap, (size_t)max_stdout);
        if (rc == 0) rc = dp_win_drain_dyn(err_r, &res->stderr_buf, &res->stderr_len, &err_cap, (size_t)max_stderr);
        if (rc != 0) fail_code = rc;
    }
    if (writer) {
        if (WaitForSingleObject(writer, 2000) == WAIT_TIMEOUT) {
            CancelSynchronousIo(writer);
            WaitForSingleObject(writer, 1000);
        }
        CloseHandle(writer);
    }
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(out_r); CloseHandle(err_r);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job);
    res->status = fail_code;
    res->exit_code = fail_code == 0 ? (int32_t)code : -1;
    return (int64_t)(intptr_t)res;
}

int64_t pc_hd_dev_spawn_detached(const uint8_t *argv_frame, size_t argv_len) {
    wchar_t *cmdline = dp_win_build_cmdline(argv_frame, argv_len);
    if (!cmdline) return 0;
    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE nul_r = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    HANDLE nul_w = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (nul_r == INVALID_HANDLE_VALUE || nul_w == INVALID_HANDLE_VALUE) {
        if (nul_r != INVALID_HANDLE_VALUE) CloseHandle(nul_r);
        if (nul_w != INVALID_HANDLE_VALUE) CloseHandle(nul_w);
        free(cmdline);
        return 0;
    }
    STARTUPINFOW si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nul_r; si.hStdOutput = nul_w; si.hStdError = nul_w;
    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    BOOL ok = CreateProcessW(NULL, cmdline, NULL, NULL, TRUE, CREATE_NO_WINDOW | DETACHED_PROCESS, NULL, NULL, &si, &pi);
    free(cmdline);
    CloseHandle(nul_r);
    CloseHandle(nul_w);
    if (!ok) return 0;
    CloseHandle(pi.hThread);
    return (int64_t)(intptr_t)pi.hProcess;
}

int32_t pc_hd_dev_poll_exit(int64_t h) {
    HANDLE proc = (HANDLE)(intptr_t)h;
    if (!proc) return 1;
    DWORD wr = WaitForSingleObject(proc, 0);
    if (wr == WAIT_TIMEOUT) return -1;
    DWORD code = 1;
    GetExitCodeProcess(proc, &code);
    CloseHandle(proc);
    return (int32_t)code;
}

int32_t pc_hd_dev_mkdtemp(const uint8_t *prefix, size_t prefix_len, uint8_t *out_buf, size_t out_cap) {
    (void)prefix; (void)prefix_len; (void)out_buf; (void)out_cap;
    return 0;
}

void pc_hd_dev_cleanup_tmp(const uint8_t *dir, size_t dir_len, const uint8_t *file, size_t file_len) {
    (void)dir; (void)dir_len; (void)file; (void)file_len;
}

int64_t pc_hd_idb_start(const uint8_t *argv_frame, size_t argv_len, int32_t timeout_ms, int64_t cancel_ptr) {
    (void)argv_frame; (void)argv_len; (void)timeout_ms; (void)cancel_ptr;
    return 0;
}
int32_t pc_hd_idb_status(int64_t h) { (void)h; return -1; }
uint64_t pc_hd_idb_handshake_len(int64_t h) { (void)h; return 0; }
uint64_t pc_hd_idb_copy_handshake(int64_t h, uint8_t *dst, size_t cap) { (void)h; (void)dst; (void)cap; return 0; }
int32_t pc_hd_idb_alive(int64_t h) { (void)h; return 0; }
void pc_hd_idb_stop(int64_t h) { (void)h; }

#else
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    volatile int flag;
} DevCancel;

typedef struct {
    pid_t pid;
    int reaped;
    int32_t status;
    int control_fd;
    uint8_t *handshake_buf;
    size_t handshake_len;
} IdbCompanion;

int64_t pc_hd_dev_cancel_new(void) {
    DevCancel *c = (DevCancel *)calloc(1, sizeof(DevCancel));
    return (int64_t)(intptr_t)c;
}

void pc_hd_dev_cancel_trip(int64_t h) {
    DevCancel *c = (DevCancel *)(intptr_t)h;
    if (c) __atomic_store_n(&c->flag, 1, __ATOMIC_RELEASE);
}

void pc_hd_dev_cancel_free(int64_t h) {
    free((void *)(intptr_t)h);
}

static int dp_is_cancelled(int64_t cancel_ptr) {
    DevCancel *c = (DevCancel *)(intptr_t)cancel_ptr;
    return c && __atomic_load_n(&c->flag, __ATOMIC_ACQUIRE) != 0;
}

static uint64_t dp_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)ts.tv_nsec / 1000000ull;
}

static void dp_set_nonblock(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

static void dp_set_cloexec(int fd) {
    int fl = fcntl(fd, F_GETFD, 0);
    if (fl >= 0) fcntl(fd, F_SETFD, fl | FD_CLOEXEC);
}

static pid_t dp_waitpid_retry(pid_t pid, int *status, int opts) {
    for (;;) {
        pid_t w = waitpid(pid, status, opts);
        if (w < 0 && errno == EINTR) continue;
        return w;
    }
}

static char **dp_unpack_argv(const uint8_t *argv_frame, size_t argv_len, uint32_t *out_argc) {
    uint32_t argc = 0;
    if (dp_validate_argv(argv_frame, argv_len, &argc) != 0) return NULL;
    char **argv = (char **)calloc((size_t)argc + 1, sizeof(char *));
    if (!argv) return NULL;
    size_t pos = 4;
    for (uint32_t i = 0; i < argc; ++i) {
        uint32_t alen = dp_u32_le(argv_frame + pos);
        pos += 4;
        argv[i] = (char *)malloc((size_t)alen + 1);
        if (!argv[i]) {
            for (uint32_t j = 0; j < i; ++j) free(argv[j]);
            free(argv);
            return NULL;
        }
        if (alen > 0) memcpy(argv[i], argv_frame + pos, alen);
        argv[i][alen] = '\0';
        pos += alen;
    }
    *out_argc = argc;
    return argv;
}

static void dp_free_argv(char **argv, uint32_t argc) {
    if (!argv) return;
    for (uint32_t i = 0; i < argc; ++i) free(argv[i]);
    free(argv);
}

int32_t pc_hd_dev_is_exec(const uint8_t *path, size_t len) {
    if (!path || len == 0 || len > 4096 || memchr(path, 0, len) != NULL) return 0;
    char *cpath = (char *)malloc(len + 1);
    if (!cpath) return 0;
    memcpy(cpath, path, len);
    cpath[len] = '\0';
    struct stat st;
    int ok = (stat(cpath, &st) == 0 && S_ISREG(st.st_mode) && access(cpath, X_OK) == 0) ? 1 : 0;
    free(cpath);
    return ok;
}

static void dp_kill_group(pid_t pid) {
    if (pid <= 0) return;
    kill(-pid, SIGTERM);
    int status = 0;
    for (int i = 0; i < 10; ++i) {
        pid_t w = dp_waitpid_retry(pid, &status, WNOHANG);
        if (w == pid || w < 0) return;
        struct timespec sl = {0, 5000000};
        nanosleep(&sl, NULL);
    }
    kill(-pid, SIGKILL);
    for (int i = 0; i < 40; ++i) {
        pid_t w = dp_waitpid_retry(pid, &status, WNOHANG);
        if (w == pid || w < 0) return;
        struct timespec sl = {0, 5000000};
        nanosleep(&sl, NULL);
    }
}

int64_t pc_hd_dev_run(
    const uint8_t *argv_frame, size_t argv_len,
    const uint8_t *stdin_data, size_t stdin_len,
    int32_t timeout_ms, uint64_t max_stdout, uint64_t max_stderr,
    int64_t cancel_ptr
) {
    DevProcResult *res = (DevProcResult *)calloc(1, sizeof(DevProcResult));
    if (!res) return 0;
    res->status = -1;
    if (dp_is_cancelled(cancel_ptr)) { res->status = -4; return (int64_t)(intptr_t)res; }
    uint32_t argc = 0;
    char **argv = dp_unpack_argv(argv_frame, argv_len, &argc);
    if (!argv) return (int64_t)(intptr_t)res;

    int in_p[2] = {-1, -1}, out_p[2] = {-1, -1}, err_p[2] = {-1, -1};
    if (pipe(in_p) != 0 || pipe(out_p) != 0 || pipe(err_p) != 0) {
        if (in_p[0] >= 0) { close(in_p[0]); close(in_p[1]); }
        if (out_p[0] >= 0) { close(out_p[0]); close(out_p[1]); }
        if (err_p[0] >= 0) { close(err_p[0]); close(err_p[1]); }
        dp_free_argv(argv, argc);
        return (int64_t)(intptr_t)res;
    }
    dp_set_cloexec(in_p[0]); dp_set_cloexec(in_p[1]);
    dp_set_cloexec(out_p[0]); dp_set_cloexec(out_p[1]);
    dp_set_cloexec(err_p[0]); dp_set_cloexec(err_p[1]);

    pid_t pid = fork();
    if (pid < 0) {
        close(in_p[0]); close(in_p[1]); close(out_p[0]); close(out_p[1]); close(err_p[0]); close(err_p[1]);
        dp_free_argv(argv, argc);
        return (int64_t)(intptr_t)res;
    }
    if (pid == 0) {
        setpgid(0, 0);
        dup2(in_p[0], STDIN_FILENO);
        dup2(out_p[1], STDOUT_FILENO);
        dup2(err_p[1], STDERR_FILENO);
        close(in_p[0]); close(in_p[1]); close(out_p[0]); close(out_p[1]); close(err_p[0]); close(err_p[1]);
        execvp(argv[0], argv);
        _exit(127);
    }
    setpgid(pid, pid);
    dp_free_argv(argv, argc);
    close(in_p[0]); close(out_p[1]); close(err_p[1]);
    dp_set_nonblock(in_p[1]);
    dp_set_nonblock(out_p[0]);
    dp_set_nonblock(err_p[0]);
    if (stdin_len == 0) { close(in_p[1]); in_p[1] = -1; }

    uint64_t deadline = dp_now_ms() + (timeout_ms > 0 ? (uint64_t)timeout_ms : 15000ull);
    size_t sent = 0, out_cap = 0, err_cap = 0;
    int reaped = 0, raw_status = 0, fail_code = 0;
    uint8_t scratch[16384];

    while (out_p[0] >= 0 || err_p[0] >= 0 || in_p[1] >= 0 || !reaped) {
        if (dp_is_cancelled(cancel_ptr)) { fail_code = -4; break; }
        uint64_t now = dp_now_ms();
        if (now >= deadline) { fail_code = -2; break; }
        int wait_ms = (int)(deadline - now);
        if (wait_ms > 50) wait_ms = 50;
        struct pollfd fds[3];
        nfds_t nf = 0;
        int i_in = -1, i_out = -1, i_err = -1;
        if (in_p[1] >= 0) { i_in = (int)nf; fds[nf].fd = in_p[1]; fds[nf].events = POLLOUT; fds[nf].revents = 0; nf++; }
        if (out_p[0] >= 0) { i_out = (int)nf; fds[nf].fd = out_p[0]; fds[nf].events = POLLIN; fds[nf].revents = 0; nf++; }
        if (err_p[0] >= 0) { i_err = (int)nf; fds[nf].fd = err_p[0]; fds[nf].events = POLLIN; fds[nf].revents = 0; nf++; }
        if (nf > 0) (void)poll(fds, nf, wait_ms);
        else { struct timespec sl = {0, 5000000}; nanosleep(&sl, NULL); }

        if (i_in >= 0 && (fds[i_in].revents & (POLLOUT | POLLERR | POLLHUP))) {
            ssize_t w = write(in_p[1], stdin_data + sent, stdin_len - sent);
            if (w > 0) {
                sent += (size_t)w;
                if (sent >= stdin_len) { close(in_p[1]); in_p[1] = -1; }
            } else if (w < 0 && errno != EAGAIN && errno != EINTR) {
                close(in_p[1]); in_p[1] = -1;
            }
        }
        if (i_out >= 0 && (fds[i_out].revents & (POLLIN | POLLHUP | POLLERR))) {
            for (;;) {
                ssize_t n = read(out_p[0], scratch, sizeof(scratch));
                if (n > 0) {
                    int rc = dp_append_dyn(&res->stdout_buf, &res->stdout_len, &out_cap, (size_t)max_stdout, scratch, (size_t)n);
                    if (rc != 0) { fail_code = rc; break; }
                } else if (n == 0) {
                    close(out_p[0]); out_p[0] = -1; break;
                } else if (errno == EINTR) { continue; }
                else if (errno == EAGAIN) { break; }
                else { close(out_p[0]); out_p[0] = -1; break; }
            }
            if (fail_code != 0) break;
        }
        if (i_err >= 0 && (fds[i_err].revents & (POLLIN | POLLHUP | POLLERR))) {
            for (;;) {
                ssize_t n = read(err_p[0], scratch, sizeof(scratch));
                if (n > 0) {
                    int rc = dp_append_dyn(&res->stderr_buf, &res->stderr_len, &err_cap, (size_t)max_stderr, scratch, (size_t)n);
                    if (rc != 0) { fail_code = rc; break; }
                } else if (n == 0) {
                    close(err_p[0]); err_p[0] = -1; break;
                } else if (errno == EINTR) { continue; }
                else if (errno == EAGAIN) { break; }
                else { close(err_p[0]); err_p[0] = -1; break; }
            }
            if (fail_code != 0) break;
        }
        if (!reaped) {
            pid_t w = dp_waitpid_retry(pid, &raw_status, WNOHANG);
            if (w == pid) reaped = 1;
        }
    }
    if (in_p[1] >= 0) close(in_p[1]);
    if (out_p[0] >= 0) close(out_p[0]);
    if (err_p[0] >= 0) close(err_p[0]);
    if (fail_code != 0) {
        if (!reaped) dp_kill_group(pid);
        res->status = fail_code;
        return (int64_t)(intptr_t)res;
    }
    res->status = 0;
    res->exit_code = WIFEXITED(raw_status) ? WEXITSTATUS(raw_status) : (128 + WTERMSIG(raw_status));
    return (int64_t)(intptr_t)res;
}

int64_t pc_hd_dev_spawn_detached(const uint8_t *argv_frame, size_t argv_len) {
    uint32_t argc = 0;
    char **argv = dp_unpack_argv(argv_frame, argv_len, &argc);
    if (!argv) return 0;
    pid_t pid = fork();
    if (pid < 0) {
        dp_free_argv(argv, argc);
        return 0;
    }
    if (pid == 0) {
        setsid();
        int dn = open("/dev/null", O_RDWR);
        if (dn >= 0) {
            dup2(dn, STDIN_FILENO);
            dup2(dn, STDOUT_FILENO);
            dup2(dn, STDERR_FILENO);
            if (dn > STDERR_FILENO) close(dn);
        }
        long max_fd = sysconf(_SC_OPEN_MAX);
        if (max_fd < 0 || max_fd > 4096) max_fd = 4096;
        for (int fd = STDERR_FILENO + 1; fd < (int)max_fd; ++fd) close(fd);
        execvp(argv[0], argv);
        _exit(127);
    }
    dp_free_argv(argv, argc);
    return (int64_t)pid;
}

int32_t pc_hd_dev_poll_exit(int64_t h) {
    if (h <= 0) return 1;
    int status = 0;
    pid_t w = dp_waitpid_retry((pid_t)h, &status, WNOHANG);
    if (w == 0) return -1;
    if (w < 0) return 1;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
}

int32_t pc_hd_dev_mkdtemp(const uint8_t *prefix, size_t prefix_len, uint8_t *out_buf, size_t out_cap) {
    if (!prefix || prefix_len == 0 || prefix_len > 48 || !out_buf) return 0;
    if (memchr(prefix, 0, prefix_len) || memchr(prefix, '/', prefix_len)) return 0;
    const char *base = getenv("TMPDIR");
    size_t base_len = (base && base[0] == '/') ? strlen(base) : 0;
    while (base_len > 1 && base[base_len - 1] == '/') base_len--;
    if (base_len == 0 || base_len > 180) {
        base = "/tmp";
        base_len = 4;
    }
    char tmpl[256];
    size_t need = base_len + 1 + prefix_len + 6;
    if (need + 1 > sizeof(tmpl) || need >= out_cap) return 0;
    memcpy(tmpl, base, base_len);
    tmpl[base_len] = '/';
    memcpy(tmpl + base_len + 1, prefix, prefix_len);
    memcpy(tmpl + base_len + 1 + prefix_len, "XXXXXX", 7);
    if (!mkdtemp(tmpl)) return 0;
    if (chmod(tmpl, 0700) != 0) {
        rmdir(tmpl);
        return 0;
    }
    size_t n = strlen(tmpl);
    memcpy(out_buf, tmpl, n);
    return (int32_t)n;
}

void pc_hd_dev_cleanup_tmp(const uint8_t *dir, size_t dir_len, const uint8_t *file, size_t file_len) {
    if (!dir || dir_len == 0 || dir_len > 1024 || memchr(dir, 0, dir_len)) return;
    char dpath[1025];
    memcpy(dpath, dir, dir_len);
    dpath[dir_len] = '\0';
    int bad_dot = (file_len == 1 && file[0] == '.') || (file_len == 2 && file[0] == '.' && file[1] == '.');
    if (file && file_len > 0 && file_len < 256 && !bad_dot && !memchr(file, 0, file_len) && !memchr(file, '/', file_len)) {
        char fpath[1282];
        memcpy(fpath, dpath, dir_len);
        fpath[dir_len] = '/';
        memcpy(fpath + dir_len + 1, file, file_len);
        fpath[dir_len + 1 + file_len] = '\0';
        unlink(fpath);
    }
    rmdir(dpath);
}

static void *dp_idb_drain(void *arg) {
    int fd = *(int *)arg;
    free(arg);
    uint8_t sink[8192];
    for (;;) {
        ssize_t n = read(fd, sink, sizeof(sink));
        if (n > 0) continue;
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && errno == EAGAIN) {
            struct pollfd p = {fd, POLLIN, 0};
            (void)poll(&p, 1, 250);
            continue;
        }
        break;
    }
    close(fd);
    return NULL;
}

int64_t pc_hd_idb_start(const uint8_t *argv_frame, size_t argv_len, int32_t timeout_ms, int64_t cancel_ptr) {
    IdbCompanion *c = (IdbCompanion *)calloc(1, sizeof(IdbCompanion));
    if (!c) return 0;
    c->status = -1;
    c->control_fd = -1;
    c->reaped = 1;
    if (dp_is_cancelled(cancel_ptr)) { c->status = -4; return (int64_t)(intptr_t)c; }
    uint32_t argc = 0;
    char **argv = dp_unpack_argv(argv_frame, argv_len, &argc);
    if (!argv) return (int64_t)(intptr_t)c;

    // A hub prints a banner before its readiness line. Only the fixed,
    // environment-cleared device hub launcher uses this mode.
    int hub = argc > 5 && !strcmp(argv[0], "/usr/bin/env") && !strcmp(argv[1], "-i")
              && !strcmp(argv[2], "--") && !strcmp(argv[3], "ELECTRON_RUN_AS_NODE=1")
              && !strncmp(argv[4], "PWD=/", 5);
    int input[2] = {-1, -1};
    int out_p[2] = {-1, -1};
    if (pipe(out_p) != 0) { dp_free_argv(argv, argc); return (int64_t)(intptr_t)c; }
    dp_set_cloexec(out_p[0]); dp_set_cloexec(out_p[1]);
    // A private stdin channel keeps bootstrap alive. A socket pair lets
    // us suppress SIGPIPE locally when the hub exits before its parent.
    if (hub) {
        if (socketpair(AF_UNIX, SOCK_STREAM, 0, input)) {
            close(out_p[0]); close(out_p[1]); dp_free_argv(argv, argc);
            return (int64_t)(intptr_t)c;
        }
        dp_set_cloexec(input[0]); dp_set_cloexec(input[1]);
#ifdef SO_NOSIGPIPE
        int yes = 1;
        if (setsockopt(input[1], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes)) {
            close(input[0]); close(input[1]); close(out_p[0]); close(out_p[1]);
            dp_free_argv(argv, argc);
            return (int64_t)(intptr_t)c;
        }
#endif
    }
    pid_t pid = fork();
    if (pid < 0) {
        if (hub) { close(input[0]); close(input[1]); }
        close(out_p[0]); close(out_p[1]);
        dp_free_argv(argv, argc);
        return (int64_t)(intptr_t)c;
    }
    if (pid == 0) {
        setpgid(0, 0);
        int dn = open("/dev/null", O_RDWR);
        if (dn < 0 || dup2(hub ? input[0] : dn, STDIN_FILENO) < 0 ||
            dup2(dn, STDERR_FILENO) < 0 || dup2(out_p[1], STDOUT_FILENO) < 0) _exit(127);
        if (dn > STDERR_FILENO) close(dn);
        if (hub) {
            close(input[0]); close(input[1]);
            if (chdir(argv[4] + 4) != 0) _exit(127);
        }
        close(out_p[0]); close(out_p[1]);
        execvp(argv[0], argv);
        _exit(127);
    }
    if (hub) { close(input[0]); c->control_fd = input[1]; }
    setpgid(pid, pid);
    dp_free_argv(argv, argc);
    close(out_p[1]);
    dp_set_nonblock(out_p[0]);
    c->pid = pid;
    c->reaped = 0;

    uint64_t deadline = dp_now_ms() + (timeout_ms > 0 ? (uint64_t)timeout_ms : 15000ull);
    size_t cap = 0, banner_bytes = 0;
    int fail = 0;
    for (;;) {
        if (dp_is_cancelled(cancel_ptr)) { fail = -4; break; }
        uint64_t now = dp_now_ms();
        if (now >= deadline) { fail = -2; break; }
        int wait_ms = (int)(deadline - now);
        if (wait_ms > 50) wait_ms = 50;
        struct pollfd p = {out_p[0], POLLIN, 0};
        (void)poll(&p, 1, wait_ms);
        if (p.revents & (POLLIN | POLLHUP | POLLERR)) {
            int done_line = 0;
            for (;;) {
                uint8_t b = 0;
                ssize_t n = read(out_p[0], &b, 1);
                if (n == 1) {
                    if (hub && ++banner_bytes > 16384u) { fail = -3; break; }
                    if (b == '\n') {
                        if (hub) {
                            int ready = 0;
                            for (size_t j = 0; j + 6 <= c->handshake_len; ++j) {
                                if (!memcmp(c->handshake_buf + j, "Local:", 6)) { ready = 1; break; }
                            }
                            if (!ready) { c->handshake_len = 0; continue; }
                        }
                        done_line = 1;
                        break;
                    }
                    if (c->handshake_len >= 64000u) { fail = -3; break; }
                    int rc = dp_append_dyn(&c->handshake_buf, &c->handshake_len, &cap, 64000u, &b, 1);
                    if (rc != 0) { fail = rc; break; }
                } else if (n == 0) {
                    fail = !hub && c->handshake_len > 0 ? 0 : -1;
                    done_line = 1;
                    break;
                } else if (errno == EINTR) {
                    continue;
                } else if (errno == EAGAIN) {
                    break;
                } else {
                    fail = -1;
                    break;
                }
            }
            if (fail != 0 || done_line) break;
        }
    }
    if (fail != 0) {
        close(out_p[0]);
        dp_kill_group(pid);
        c->reaped = 1;
        c->status = fail;
        return (int64_t)(intptr_t)c;
    }
    int *fd_box = (int *)malloc(sizeof(int));
    if (fd_box) {
        *fd_box = out_p[0];
        pthread_t th;
        if (pthread_create(&th, NULL, dp_idb_drain, fd_box) == 0) {
            pthread_detach(th);
        } else {
            free(fd_box);
            close(out_p[0]);
        }
    } else {
        close(out_p[0]);
    }
    c->status = 0;
    return (int64_t)(intptr_t)c;
}

int32_t pc_hd_idb_status(int64_t h) {
    IdbCompanion *c = (IdbCompanion *)(intptr_t)h;
    return c ? c->status : -1;
}

uint64_t pc_hd_idb_handshake_len(int64_t h) {
    IdbCompanion *c = (IdbCompanion *)(intptr_t)h;
    return c ? (uint64_t)c->handshake_len : 0;
}

uint64_t pc_hd_idb_copy_handshake(int64_t h, uint8_t *dst, size_t cap) {
    IdbCompanion *c = (IdbCompanion *)(intptr_t)h;
    if (!c || !c->handshake_buf || !dst || cap == 0) return 0;
    size_t n = c->handshake_len < cap ? c->handshake_len : cap;
    memcpy(dst, c->handshake_buf, n);
    return (uint64_t)n;
}

int32_t pc_hd_idb_alive(int64_t h) {
    IdbCompanion *c = (IdbCompanion *)(intptr_t)h;
    if (!c || c->reaped || c->pid <= 0) return 0;
    int st = 0;
    pid_t w = dp_waitpid_retry(c->pid, &st, WNOHANG);
    if (w == 0) return 1;
    c->reaped = 1;
    return 0;
}

void pc_hd_idb_stop(int64_t h) {
    IdbCompanion *c = (IdbCompanion *)(intptr_t)h;
    if (!c) return;
    if (c->control_fd >= 0) {
        static const char stop[] = "{\"type\":\"device-hub-stop\",\"version\":1}\n";
        size_t pos = 0;
        int flags = 0;
#ifdef MSG_NOSIGNAL
        flags = MSG_NOSIGNAL;
#endif
        while (!c->reaped && pos < sizeof stop - 1) {
            ssize_t n = send(c->control_fd, stop + pos, sizeof stop - 1 - pos, flags);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            pos += (size_t)n;
        }
        close(c->control_fd);
        uint64_t deadline = dp_now_ms() + 1000;
        while (pc_hd_idb_alive(h) && dp_now_ms() < deadline) (void)poll(NULL, 0, 10);
    }
    if (!c->reaped && c->pid > 0) {
        dp_kill_group(c->pid);
        c->reaped = 1;
    }
    free(c->handshake_buf);
    free(c);
}
#endif

int32_t pc_hd_dev_status(int64_t h) {
    DevProcResult *r = (DevProcResult *)(intptr_t)h;
    return r ? r->status : -1;
}

int32_t pc_hd_dev_exit_code(int64_t h) {
    DevProcResult *r = (DevProcResult *)(intptr_t)h;
    return r ? r->exit_code : -1;
}

uint64_t pc_hd_dev_stdout_len(int64_t h) {
    DevProcResult *r = (DevProcResult *)(intptr_t)h;
    return r ? (uint64_t)r->stdout_len : 0;
}

uint64_t pc_hd_dev_stderr_len(int64_t h) {
    DevProcResult *r = (DevProcResult *)(intptr_t)h;
    return r ? (uint64_t)r->stderr_len : 0;
}

uint64_t pc_hd_dev_copy_stdout(int64_t h, uint8_t *dst, size_t cap) {
    DevProcResult *r = (DevProcResult *)(intptr_t)h;
    if (!r || !r->stdout_buf || !dst || cap == 0) return 0;
    size_t n = r->stdout_len < cap ? r->stdout_len : cap;
    memcpy(dst, r->stdout_buf, n);
    return (uint64_t)n;
}

uint64_t pc_hd_dev_copy_stderr(int64_t h, uint8_t *dst, size_t cap) {
    DevProcResult *r = (DevProcResult *)(intptr_t)h;
    if (!r || !r->stderr_buf || !dst || cap == 0) return 0;
    size_t n = r->stderr_len < cap ? r->stderr_len : cap;
    memcpy(dst, r->stderr_buf, n);
    return (uint64_t)n;
}

void pc_hd_dev_free(int64_t h) {
    DevProcResult *r = (DevProcResult *)(intptr_t)h;
    if (!r) return;
    free(r->stdout_buf);
    free(r->stderr_buf);
    free(r);
}
