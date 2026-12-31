// Start one program on a terminal or on three pipes. The child reports a
// failed setup through a close-on-exec pipe before it can run anything.
#include "kernel.h"
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <termios.h>

extern char **environ;

typedef struct { const char *cwd; char **argv, **env; } launch;

// The buffer holds the directory, the arguments, then name=value entries,
// each terminated. An entry replaces an inherited one with the same name.
static int decode(launch *out, const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc, int inherit) {
    size_t inherited = 0;
    if (inherit) while (environ[inherited]) ++inherited;
    if (!argc || argc > size || envc > size) return 0;
    char **items = calloc(argc + envc + inherited + 2, sizeof(*items));
    if (!items) return 0;
    out->argv = items;
    out->env = items + argc + 1;
    size_t at = 0, kept = 0;
    for (uint64_t i = 0; i < 1 + argc + envc; ++i) {
        const uint8_t *end = at < size ? memchr(bytes + at, 0, size - at) : NULL;
        if (!end) { free(items); return 0; }
        char *text = (char *)bytes + at;
        if (!i) out->cwd = text;
        else if (i <= argc) items[i - 1] = text;
        else out->env[kept++] = text;
        at = (size_t)(end - bytes) + 1;
    }
    for (size_t i = 0; i < inherited; ++i) {
        size_t name = strcspn(environ[i], "=") + 1;
        int replaced = 0;
        for (size_t j = 0; j < envc && !replaced; ++j) replaced = !strncmp(environ[i], out->env[j], name);
        if (!replaced) out->env[kept++] = environ[i];
    }
    if (at == size) return 1;
    free(items);
    return 0;
}

static void child(const launch *a, int in, int out, int err, int terminal, int report) {
    sigset_t none;
    sigemptyset(&none);
    int ready = dup2(in, 0) >= 0 && dup2(out, 1) >= 0 && dup2(err, 2) >= 0 && !chdir(a->cwd) &&
                !sigprocmask(SIG_SETMASK, &none, NULL);
    if (ready) {
        signal(SIGPIPE, SIG_DFL);
        // Only a terminal session gets its hangup back. Piped commands keep
        // ignoring it, as they always have.
        if (terminal) signal(SIGHUP, SIG_DFL);
        ready = setsid() >= 0 && (!terminal || !ioctl(0, TIOCSCTTY, 0));
    }
    if (ready) {
#ifdef SYS_close_range
        // Inherited descriptors are never part of the command's contract.
        if (report != 3) { dup3(report, 3, O_CLOEXEC); report = 3; }
        syscall(SYS_close_range, 4U, ~0U, 0U);
#endif
        environ = a->env;
        execvp(a->argv[0], a->argv);
    }
    int error = errno;
    while (write(report, &error, sizeof(error)) < 0 && errno == EINTR) {}
    _exit(127);
}

static int64_t start(const launch *a, int in, int out, int err, int terminal) {
    int report[2];
    if (pipe2(report, O_CLOEXEC)) return -(int64_t)errno;
    pid_t pid = fork();
    if (!pid) { close(report[0]); child(a, in, out, err, terminal, report[1]); }
    int64_t result = pc_result(pid);
    close(report[1]);
    if (pid > 0) {
        int error = 0;
        ssize_t n;
        do { n = read(report[0], &error, sizeof(error)); } while (n < 0 && errno == EINTR);
        if (n == sizeof(error)) {
            while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
            result = -(int64_t)error;
        }
    }
    close(report[0]);
    return result;
}

// Open the multiplexer without libutil, which a static image may lack.
int64_t pc_wx_terminal(uint32_t *number) {
    int fd = open("/dev/ptmx", O_RDWR | O_NOCTTY | O_CLOEXEC | O_NONBLOCK), unlock = 0;
    if (fd < 0) return -(int64_t)errno;
    if (!ioctl(fd, TIOCGPTN, number) && !ioctl(fd, TIOCSPTLCK, &unlock)) return fd;
    int error = errno;
    close(fd);
    return -(int64_t)error;
}

int64_t pc_wx_resize(int64_t fd, uint16_t cols, uint16_t rows) {
    struct winsize size = { .ws_row = rows, .ws_col = cols };
    return pc_result(ioctl((int)fd, TIOCSWINSZ, &size));
}

int64_t pc_wx_start_terminal(const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc, uint32_t number) {
    launch a;
    if (!decode(&a, bytes, size, argc, envc, 1)) return -(int64_t)ENOMEM;
    char path[64];
    snprintf(path, sizeof(path), "/dev/pts/%u", number);
    int slave = open(path, O_RDWR | O_NOCTTY | O_CLOEXEC);
    int64_t result = slave < 0 ? -(int64_t)errno : start(&a, slave, slave, slave, 1);
    if (slave >= 0) close(slave);
    free(a.argv);
    return result;
}

static int nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && !fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

// Pipes come back as standard input, output and error of the command.
int64_t pc_wx_start_piped(const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc, int64_t *pipes) {
    launch a;
    if (!decode(&a, bytes, size, argc, envc, 0)) return -(int64_t)ENOMEM;
    int in[2] = {-1, -1}, out[2] = {-1, -1}, err[2] = {-1, -1};
    int64_t result;
    if (pipe2(in, O_CLOEXEC) || pipe2(out, O_CLOEXEC) || pipe2(err, O_CLOEXEC) ||
        !nonblocking(in[1]) || !nonblocking(out[0]) || !nonblocking(err[0])) result = -(int64_t)errno;
    else result = start(&a, in[0], out[1], err[1], 0);
    free(a.argv);
    if (in[0] >= 0) close(in[0]);
    if (out[1] >= 0) close(out[1]);
    if (err[1] >= 0) close(err[1]);
    pipes[0] = in[1];
    pipes[1] = out[0];
    pipes[2] = err[0];
    if (result < 0) for (int i = 0; i < 3; ++i) if (pipes[i] >= 0) close((int)pipes[i]);
    return result;
}
