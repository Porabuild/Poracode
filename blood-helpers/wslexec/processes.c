// Process identity and signals. A pid is only trusted together with its start
// time, or through a pidfd that stays bound to the original task.
#include "kernel.h"
#include <dirent.h>
#include <sys/prctl.h>
#include <sys/syscall.h>

// A comm can contain spaces and parentheses, so parse after the last one.
int pc_read_process(int32_t pid, pc_process *out) {
    char path[64], text[1024];
    snprintf(path, sizeof(path), "/proc/%d/stat", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t n = read(fd, text, sizeof(text) - 1);
    close(fd);
    if (n <= 0) return 0;
    text[n] = 0;
    char *rest = strrchr(text, ')');
    unsigned long long started;
    int parent, group, session;
    if (!rest || sscanf(rest + 1, " %*c %d %d %d %*d %*d %*u %*u %*u %*u %*u %*u %*u %*d %*d %*d %*d %*d %*d %llu",
                        &parent, &group, &session, &started) != 4) return 0;
    *out = (pc_process){ pid, parent, group, session, started };
    return 1;
}

int32_t pc_wx_process(int32_t pid, pc_process *out) { return pc_read_process(pid, out); }

// Fill as many entries as fit and return the number of processes seen.
int64_t pc_wx_table(pc_process *out, size_t cap) {
    DIR *dir = opendir("/proc");
    if (!dir) return 0;
    size_t count = 0;
    for (struct dirent *entry; (entry = readdir(dir));) {
        char *end;
        long pid = strtol(entry->d_name, &end, 10);
        if (*end || pid <= 1 || pid > INT32_MAX) continue;
        pc_process item;
        if (!pc_read_process((int32_t)pid, &item)) continue;
        if (count < cap) out[count] = item;
        ++count;
    }
    closedir(dir);
    return (int64_t)count;
}

// The kernel lists only the main thread's children. Orphans arrive there too.
int64_t pc_wx_children(int32_t *out, size_t cap) {
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/task/%d/children", (int)getpid());
    FILE *file = fopen(path, "re");
    size_t count = 0;
    if (file) {
        int pid;
        while (fscanf(file, "%d", &pid) == 1) if (count < cap) out[count++] = pid;
        fclose(file);
        return (int64_t)count;
    }
    DIR *dir = opendir("/proc");
    if (!dir) return 0;
    for (struct dirent *entry; count < cap && (entry = readdir(dir));) {
        char *end;
        long pid = strtol(entry->d_name, &end, 10);
        pc_process item;
        if (!*end && pid > 1 && pid <= INT32_MAX && pc_read_process((int32_t)pid, &item) && item.parent == getpid())
            out[count++] = (int32_t)pid;
    }
    closedir(dir);
    return (int64_t)count;
}

int32_t pc_wx_holds(int32_t pid, uint32_t terminal) {
    char path[64], wanted[64], link[PATH_MAX];
    snprintf(path, sizeof(path), "/proc/%d/fd", pid);
    int size = snprintf(wanted, sizeof(wanted), "/dev/pts/%u", terminal);
    DIR *dir = opendir(path);
    if (!dir) return 0;
    int found = 0;
    for (struct dirent *entry; !found && (entry = readdir(dir));) {
        ssize_t n = readlinkat(dirfd(dir), entry->d_name, link, sizeof(link));
        found = n == size && !memcmp(link, wanted, (size_t)size);
    }
    closedir(dir);
    return found;
}

int64_t pc_wx_pidfd(int32_t pid) { return pc_result(syscall(SYS_pidfd_open, pid, 0)); }

// Without a pidfd the start time is checked right before the signal.
int64_t pc_wx_signal(int64_t pidfd, int32_t pid, uint64_t started, int32_t number) {
    if (pidfd >= 0) return pc_result(syscall(SYS_pidfd_send_signal, (int)pidfd, number, NULL, 0));
    pc_process now;
    if (!pc_read_process(pid, &now) || now.started != started) return -ESRCH;
    return pc_result(kill(pid, number));
}

// A numeric group can be reused once its leader is gone.
int64_t pc_wx_group(int32_t group, uint64_t started, int32_t number) {
    pc_process now;
    if (group <= 1 || group == getpgrp()) return -EPERM;
    if (!pc_read_process(group, &now) || now.started != started) return -ESRCH;
    return pc_result(kill(-group, number));
}

// The command leads its own session, and stays unreaped until this returns.
void pc_wx_end_group(int32_t pid) { if (pid > 1 && pid != getpgrp()) kill(-pid, SIGKILL); }

// 1 when the child has exited but is still waitable.
int64_t pc_wx_exited(int32_t pid) {
    siginfo_t info;
    memset(&info, 0, sizeof(info));
    int result;
    do { result = waitid(P_PID, (id_t)pid, &info, WEXITED | WNOHANG | WNOWAIT); } while (result && errno == EINTR);
    return result ? -(int64_t)errno : info.si_pid != 0;
}

static int32_t decoded(int status) {
    return WIFEXITED(status) ? WEXITSTATUS(status) : WIFSIGNALED(status) ? 256 + WTERMSIG(status) : -1;
}

// Statuses are 0-255 for an exit code and 256 plus the number for a signal.
int32_t pc_wx_wait(int32_t pid) {
    int status;
    pid_t got;
    do { got = waitpid(pid, &status, 0); } while (got < 0 && errno == EINTR);
    return got == pid ? decoded(status) : 1;
}

int32_t pc_wx_reap(int32_t *status) {
    int raw;
    for (;;) {
        pid_t pid = waitpid(-1, &raw, WNOHANG);
        if (pid <= 0) return 0;
        *status = decoded(raw);
        if (*status >= 0) return pid;
    }
}

// Kill and collect one adopted orphan. The caller proved it is not a command.
int32_t pc_wx_discard(int32_t pid) {
    pc_process item;
    if (pid <= 1 || !pc_read_process(pid, &item) || item.parent != getpid()) return 0;
    kill(pid, SIGKILL);
    waitpid(pid, NULL, WNOHANG);
    return 1;
}

int32_t pc_wx_pid(void) { return getpid(); }

// The relay can hand over a controlling terminal. Its hangup must not end the
// owner before it has seen the end of its input and retired its children.
void pc_wx_ignore_hangup(void) {
    signal(SIGHUP, SIG_IGN);
    signal(SIGPIPE, SIG_IGN);
}

int64_t pc_wx_adopt_orphans(void) { return pc_result(prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)); }

// An existing session leader is accepted only when the caller allows it.
int64_t pc_wx_session(uint8_t leader_allowed) {
    if (setsid() < 0 && !(leader_allowed && errno == EPERM)) return -(int64_t)errno;
    return pc_wx_adopt_orphans();
}

// wsl.exe binds its session to this process. Keep it as an anchor that only
// waits, and continue in a child that can lead its own session.
int64_t pc_wx_anchor(void) {
    pid_t pid = fork();
    if (pid <= 0) return pc_result(pid);
    int32_t status = pc_wx_wait(pid);
    _exit(status >= 256 ? (status - 128 > 255 ? 255 : status - 128) : status);
}

static int wake_end = -1;
static void notice(int number) {
    (void)number;
    int saved = errno;
    uint8_t byte = 1;
    if (write(wake_end, &byte, 1) < 0) { /* A full pipe already wakes the loop. */ }
    errno = saved;
}

int64_t pc_wx_notices(void) {
    int pair[2];
    if (pipe2(pair, O_CLOEXEC | O_NONBLOCK)) return -(int64_t)errno;
    wake_end = pair[1];
    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_handler = notice;
    action.sa_flags = SA_RESTART;
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGCHLD, &action, NULL)) return -(int64_t)errno;
    return pair[0];
}

void pc_wx_exit(int32_t status) { _exit(status); }
