#define _GNU_SOURCE
#include "child.h"
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#ifdef __APPLE__
#include <util.h>
#else
#include <pty.h>
#include <sys/syscall.h>
#endif

typedef struct {
    pid_t pid;
    int input, output, errors, gate, reaped;
    uint64_t ticks;
} pc_child;

static void close_fd(int *fd) {
    if (*fd >= 0) { close(*fd); *fd = -1; }
}

static int nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && !fcntl(fd, F_SETFL, flags | O_NONBLOCK) && !fcntl(fd, F_SETFD, FD_CLOEXEC);
}

static int make_pipe(int pair[2]) {
    if (pipe(pair)) return 0;
    if (!fcntl(pair[0], F_SETFD, FD_CLOEXEC) && !fcntl(pair[1], F_SETFD, FD_CLOEXEC)) return 1;
    close_fd(pair);
    close_fd(pair + 1);
    return 0;
}

void pc_ex_init(void) { signal(SIGPIPE, SIG_IGN); }
void pc_ex_close_bootstrap(void) {}

// The single-owner event loop holds the descriptor set stable until fork.
// Snapshot it in the parent, including sparse descriptors beyond the current
// soft limit. Never allocate or open a directory in the forked child.
typedef struct {
    int *fds;
    size_t count;
} fd_snapshot;

static int snapshot_fds(fd_snapshot *list) {
#ifdef __APPLE__
    DIR *dir = opendir("/dev/fd");
#else
    DIR *dir = opendir("/proc/self/fd");
#endif
    if (!dir) return 0;
    int success = 0;
    size_t capacity = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { success = !errno; break; }
        if (entry->d_name[0] == '.') continue;
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (errno || *end || fd < 0 || fd > INT_MAX) break;
        if (fd < 3 || fd == dirfd(dir)) continue;
        if (list->count == capacity) {
            if (capacity > SIZE_MAX / 2 / sizeof(int)) break;
            capacity = capacity ? capacity * 2 : 16;
            int *grown = realloc(list->fds, capacity * sizeof(int));
            if (!grown) break;
            list->fds = grown;
        }
        list->fds[list->count++] = (int)fd;
    }
    return closedir(dir) == 0 && success;
}

static void close_extra(const fd_snapshot *list) {
#if defined(__linux__) && defined(SYS_close_range)
    if (!syscall(SYS_close_range, 3U, UINT32_MAX, 0U)) return;
#endif
    if (!list) _exit(127);
    for (size_t i = 0; i < list->count; ++i) {
        int result;
        do { result = close(list->fds[i]); } while (result < 0 && errno == EINTR);
        if (result < 0 && errno != EBADF) _exit(127);
    }
}

static void launch_child(pc_launch *a, int gate[2], int in, int out, int err, int pty,
                         const fd_snapshot *extra) {
    if (gate[0] >= 0) {
        close(gate[1]);
        uint8_t token = 0;
        ssize_t got;
        do { got = read(gate[0], &token, 1); } while (got < 0 && errno == EINTR);
        if (got != 1 || token != 1) _exit(127);
        close(gate[0]);
    }
    if (setsid() < 0 || (pty && ioctl(in, TIOCSCTTY, 0) < 0)) _exit(127);
    if (dup2(in, 0) < 0 || dup2(out, 1) < 0 || dup2(err, 2) < 0) _exit(127);
    sigset_t empty;
    sigemptyset(&empty);
    sigprocmask(SIG_SETMASK, &empty, NULL);
    int reset[] = {SIGHUP, SIGINT, SIGQUIT, SIGPIPE, SIGTERM, SIGTSTP, SIGTTIN, SIGTTOU};
    for (size_t i = 0; i < sizeof(reset) / sizeof(*reset); ++i) signal(reset[i], SIG_DFL);
    close_extra(extra);
    if (chdir(a->cwd)) _exit(127);
    for (size_t i = 0; i < a->envc; ++i) {
        if (setenv(a->env[2*i], a->env[2*i+1], 1)) _exit(127);
    }
    execvp(a->argv[0], a->argv);
    _exit(127);
}

int64_t pc_ex_spawn(const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc,
                    uint8_t mode, uint16_t cols, uint16_t rows, uint8_t gated) {
    pc_launch a;
    if (!pc_arguments(&a, bytes, size, argc, envc)) return 0;
    pc_child *p = calloc(1, sizeof(*p));
    int gate[] = {-1,-1}, input[] = {-1,-1}, output[] = {-1,-1}, errors[] = {-1,-1};
    int in = -1, out = -1, err = -1;
    struct winsize ws = { .ws_row = rows, .ws_col = cols };
    if (!p || (gated && !make_pipe(gate))) goto fail;
    if (!mode) {
        if (openpty(&output[0], &output[1], NULL, NULL, &ws)) goto fail;
        if (ioctl(output[1], TIOCSWINSZ, &ws) < 0) goto fail;
        input[1] = dup(output[0]);
        in = out = err = output[1];
    } else {
        if (!make_pipe(input) || !make_pipe(output)) goto fail;
        in = input[0];
        out = output[1];
        if (mode == 3) {
            if (!make_pipe(errors)) goto fail;
            err = errors[1];
        } else if (mode == 2) err = out;
        else {
            errors[1] = open("/dev/null", O_WRONLY | O_CLOEXEC);
            if (errors[1] < 0) goto fail;
            err = errors[1];
        }
    }
    if (!nonblocking(output[0]) || !nonblocking(input[1]) || (mode == 3 && !nonblocking(errors[0]))) goto fail;
    fd_snapshot extra = {0};
    int complete = snapshot_fds(&extra);
#if !defined(__linux__) || !defined(SYS_close_range)
    if (!complete) { free(extra.fds); goto fail; }
#endif
    pid_t pid = fork();
    if (!pid) launch_child(&a, gate, in, out, err, !mode, complete ? &extra : NULL);
    free(extra.fds);
    if (pid < 0) goto fail;
    free(a.argv);
    struct timeval tv;
    gettimeofday(&tv, NULL);
    p->ticks = (uint64_t)tv.tv_sec * 1000 + (uint64_t)tv.tv_usec / 1000;
    close_fd(&gate[0]);
    close_fd(&input[0]);
    close_fd(&output[1]);
    close_fd(&errors[1]);
    p->pid = pid;
    p->input = input[1];
    p->output = output[0];
    p->errors = errors[0];
    p->gate = gate[1];
    return (int64_t)(intptr_t)p;
fail:
    free(a.argv);
    free(p);
    for (int i = 0; i < 2; ++i) {
        close_fd(&gate[i]); close_fd(&input[i]); close_fd(&output[i]); close_fd(&errors[i]);
    }
    return 0;
}

int32_t pc_ex_start(pc_child *p) {
    if (p->gate < 0) return 0;
    const uint8_t token = 1;
    ssize_t n;
    do { n = write(p->gate, &token, 1); } while (n < 0 && errno == EINTR);
    close_fd(&p->gate);
    return n == 1;
}

uint32_t pc_ex_pid(const pc_child *p) { return p->pid; }
uint64_t pc_ex_ticks(const pc_child *p) { return p->ticks; }

int64_t pc_ex_read(pc_child *p, uint8_t errors, uint8_t *out, size_t size) {
    int fd = errors ? p->errors : p->output;
    if (fd < 0) return 0;
    // A closing stream may have no remaining retention budget. A zero-byte
    // read would always return zero even when data remains in the pipe.
    if (!size) {
        struct pollfd state = {fd, POLLIN, 0};
        int pending;
        if (poll(&state, 1, 0) <= 0 || !(state.revents & POLLHUP)) return -2;
        return !ioctl(fd, FIONREAD, &pending) && !pending ? 0 : -2;
    }
    ssize_t n = read(fd, out, size);
    if (n >= 0) return n;
    if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return -2;
    return errno == EIO ? 0 : -1;
}

int64_t pc_ex_write(pc_child *p, const uint8_t *data, size_t n) {
    ssize_t count = write(p->input, data, n);
    if (count >= 0) return count;
    return errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK ? 0 : -1;
}

int32_t pc_ex_resize(pc_child *p, uint16_t cols, uint16_t rows) {
    struct winsize ws = { .ws_row = rows, .ws_col = cols };
    return ioctl(p->input, TIOCSWINSZ, &ws) == 0;
}

void pc_ex_signal(pc_child *p, int32_t number) {
    if (!p || p->pid <= 1 || p->reaped || number <= 0) return;
    kill(p->pid, number);
    kill(-p->pid, number);
}

// Keep the leader unreaped through descendant checks. A pid is never used
// as signalling authority after waitpid has given ownership back to the OS.
int64_t pc_ex_exited(pc_child *p) {
    if (p->reaped) return -2;
    siginfo_t info;
    memset(&info, 0, sizeof(info));
    if (waitid(P_PID, (id_t)p->pid, &info, WEXITED | WNOWAIT | WNOHANG) < 0)
        return errno == EINTR ? -1 : -2;
    if (info.si_pid != p->pid) return -1;
    if (info.si_code == CLD_EXITED) return info.si_status;
    if (info.si_code != CLD_KILLED && info.si_code != CLD_DUMPED) return -2;
    return ((int64_t)info.si_status << 32) | (128 + info.si_status);
}

int32_t pc_ex_reap(pc_child *p) {
    if (p->reaped) return 1;
    int status;
    pid_t got;
    do { got = waitpid(p->pid, &status, 0); } while (got < 0 && errno == EINTR);
    if (got != p->pid) return 0;
    p->reaped = 1;
    return 1;
}

void pc_ex_wait(pc_child *p, int32_t input, int32_t writing, int32_t timeout) {
    struct pollfd waits[3] = { {p->output, POLLIN, 0}, {input ? 0 : -1, POLLIN, 0},
                               {writing ? p->input : -1, POLLOUT, 0} };
    poll(waits, 3, timeout);
}

void pc_ex_close(pc_child *p) {
    if (!p) return;
    close_fd(&p->gate);
    if (!p->reaped) {
        pc_ex_signal(p, SIGKILL);
        pc_ex_reap(p);
    }
    close_fd(&p->input);
    close_fd(&p->output);
    close_fd(&p->errors);
    free(p);
}

extern int pc_session(pid_t leader, int sig);

int32_t pc_ex_stop(pc_child *p, int32_t number) {
    if (p->reaped || (number != SIGTERM && number != SIGKILL)) return 0;
    if (pc_session(p->pid, number) >= 0) return 1;
    pc_ex_signal(p, number);
    return 0;
}

int32_t pc_ex_empty(pc_child *p) {
    if (p->reaped) return -1;
    int status = pc_session(p->pid, 0);
    return status < 0 ? -1 : !status;
}
