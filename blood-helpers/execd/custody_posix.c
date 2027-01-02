// Called only for an unreaped direct child. A persisted pid is insufficient
// to authorise any of these operations.
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include <string.h>
#ifdef __APPLE__
#include <libproc.h>
int pc_session(pid_t leader, int sig) {
    if (leader <= 1) return -1;
    if (sig) {
        kill(leader, sig);
        kill(-leader, sig);
        return 1;
    }
    pid_t group[2];
    int count = proc_listpgrppids(leader, group, sizeof(group));
    if (count < 1) return -1;
    if (count != 1 || group[0] != leader) return 1;
    int estimate = proc_listallpids(NULL, 0);
    if (estimate < 1 || estimate > 65472) return -1;
    for (int cap = estimate + 64; cap <= 65536; cap *= 2) {
        pid_t *pids = calloc((size_t)cap, sizeof(pid_t));
        if (!pids) return -1;
        int n = proc_listallpids(pids, cap * (int)sizeof(pid_t));
        if (n == cap) { free(pids); continue; }
        if (n < 1 || n > cap) { free(pids); return -1; }
        int found = 0, peers = 0;
        for (int i = 0; i < n; ++i) {
            if (pids[i] == leader) { found = 1; continue; }
            if (pids[i] <= 0) continue;
            pid_t sid = getsid(pids[i]);
            if (sid == leader) { peers = 1; break; }
            if (sid < 0 && errno != ESRCH) { peers = -1; break; }
        }
        free(pids);
        return peers ? peers : (found ? 0 : -1);
    }
    return -1;
}
#else
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <time.h>

static int visible_namespace(void) {
    FILE *status = fopen("/proc/self/status", "r");
    if (!status) return 0;
    char *line = NULL;
    size_t size = 0;
    int pid = -1, nested = -1;
    while (getline(&line, &size, status) >= 0)
        if (!strncmp(line, "NSpid:", 6)) { sscanf(line + 6, "%d%d", &pid, &nested); break; }
    fclose(status);
    free(line);
    if (pid != getpid() || nested >= 0) return 0;
    FILE *mounts = fopen("/proc/self/mountinfo", "r");
    if (!mounts) return 0;
    line = NULL; size = 0;
    int valid = 1, count = 0;
    while (getline(&line, &size, mounts) >= 0) {
        char *type = strstr(line, " - ");
        if (!type) { valid = 0; break; }
        *type = 0;
        type += 3;
        char *save = NULL, *word = strtok_r(line, " ", &save);
        for (int j = 0; j < 3 && word; j++) word = strtok_r(NULL, " ", &save);
        char *root = word;
        char *point = strtok_r(NULL, " ", &save);
        if (!root || !point) { valid = 0; break; }
        if (!strcmp(point, "/proc")) {
            ++count;
            if (strcmp(root, "/") || strncmp(type, "proc ", 5)) { valid = 0; break; }
            char *hide = strstr(type, "hidepid=");
            if (hide && strncmp(hide, "hidepid=0", 9)) { valid = 0; break; }
        } else if (!strncmp(point, "/proc/", 6)) {
            char *name = point + 6;
            if ((*name >= '0' && *name <= '9') || !strncmp(name, "self/", 5) ||
                !strcmp(name, "self") || !strncmp(name, "thread-self/", 12) || !strcmp(name, "thread-self")) {
                valid = 0;
                break;
            }
        }
    }
    if (ferror(mounts)) valid = 0;
    fclose(mounts);
    free(line);
    return valid && count == 1;
}

// A vanished bystander is benign. A missing unreaped leader means that
// the kernel session cannot be inspected and must never establish proof.
enum { PROC_UNKNOWN = -1, PROC_EXITED, PROC_LIVE, PROC_GONE };

static int proc_error(int code) {
    return (code == ENOENT || code == ESRCH) ? PROC_GONE : PROC_UNKNOWN;
}

static int session_of(pid_t pid, pid_t *sid) {
    char path[80], stat[8192];
    snprintf(path, sizeof(path), "/proc/%d/stat", pid);
    int fd;
    do { fd = open(path, O_RDONLY | O_CLOEXEC); } while (fd < 0 && errno == EINTR);
    if (fd < 0) return proc_error(errno);
    ssize_t n;
    do { n = read(fd, stat, sizeof(stat) - 1); } while (n < 0 && errno == EINTR);
    int error = errno;
    close(fd);
    if (n < 0) return proc_error(error);
    if (!n) return PROC_UNKNOWN;
    stat[n] = 0;
    char *tail = strrchr(stat, ')'), state;
    if (!tail || sscanf(tail+1, " %c %*d %*d %d", &state, sid) != 2) return -1;
    return state == 'Z' || state == 'X' ? PROC_EXITED : PROC_LIVE;
}

static int send_member(pid_t pid, pid_t leader, int sig) {
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    if (fd < 0) return errno == ESRCH;
    pid_t sid = 0;
    int state = session_of(pid, &sid);
    int ok = state >= 0;
    if (state == PROC_LIVE && (sid == leader || pid == leader))
        ok = !syscall(SYS_pidfd_send_signal, fd, sig, NULL, 0) || errno == ESRCH;
    close(fd);
    return ok;
}

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int pc_session(pid_t leader, int sig) {
    pid_t sid = 0;
    if (leader <= 1 || !visible_namespace()) return -1;
    int root = session_of(leader, &sid);
    if (root == PROC_UNKNOWN || root == PROC_GONE) return -1;
    if (sid != leader) return root && sig && !send_member(leader, leader, sig) ? -1 : root;
    DIR *dir = opendir("/proc");
    if (!dir) return -1;
    long long deadline = now_ms() + 250;
    int found = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { if (errno) found = -1; break; }
        if (now_ms() >= deadline) { found = -1; break; }
        char *end;
        long pid = strtol(entry->d_name, &end, 10);
        if (*end || pid <= 0 || pid > INT_MAX) continue;
        int live = session_of((pid_t)pid, &sid);
        if (live < 0) { found = -1; break; }
        if (live == PROC_LIVE && sid == leader) {
            found = 1;
            if (sig && !send_member((pid_t)pid, leader, sig)) { found = -1; break; }
        }
    }
    closedir(dir);
    return found;
}
#endif

int32_t pc_ex_reconcile(const char *job, uint32_t pid, uint64_t ticks, uint32_t wait_ms) {
    (void)job; (void)pid; (void)ticks; (void)wait_ms;
    return 0; // A prior same-boot POSIX group is never signalling authority.
}
