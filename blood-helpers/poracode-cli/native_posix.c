// Processes, accounts and notifications of macOS and Linux. See system.h.
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include "system.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <pwd.h>
#include <sys/event.h>
#include <sys/utsname.h>
#else
#include <sys/inotify.h>
#include <sys/syscall.h>
#endif

int64_t pc_cli_own_pid(void) { return getpid(); }

int64_t pc_cli_alive(uint32_t pid) {
    if (!pid || pid > INT32_MAX) return 0;
    return kill((pid_t)pid, 0) == 0 || errno != ESRCH;
}

int64_t pc_cli_process(uint32_t pid, int64_t *facts, size_t count) {
#ifdef __APPLE__
    struct proc_bsdinfo info;
    if (pid > INT32_MAX || count < 4) return -EINVAL;
    if (proc_pidinfo((int)pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info) return -ESRCH;
    if (info.pbi_pid != pid) return -ESRCH;
    facts[0] = info.pbi_ppid;
    facts[1] = info.pbi_uid;
    facts[2] = (int64_t)info.pbi_start_tvsec;
    facts[3] = (int64_t)info.pbi_start_tvusec;
    return 0;
#else
    (void)pid; (void)facts; (void)count;
    return -ENOTSUP;
#endif
}

// The process that started this one, or an error.
int64_t pc_cli_parent(uint32_t pid) {
#ifdef __APPLE__
    int64_t facts[4];
    int64_t code = pc_cli_process(pid, facts, 4);
    return code < 0 ? code : facts[0];
#else
    char path[32], line[1024];
    snprintf(path, sizeof path, "/proc/%u/stat", pid);
    int file = open(path, O_RDONLY | O_CLOEXEC);
    if (file < 0) return -(int64_t)errno;
    ssize_t count = read(file, line, sizeof line - 1);
    close(file);
    if (count <= 0) return -ESRCH;
    line[count] = 0;
    // The command name in brackets can hold spaces and brackets itself.
    char *end = strrchr(line, ')');
    char state;
    unsigned parent;
    return end && sscanf(end + 1, " %c %u", &state, &parent) == 2 ? (int64_t)parent : -ESRCH;
#endif
}

int64_t pc_cli_image(uint32_t pid, uint8_t *out, size_t size) {
#ifdef __APPLE__
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (pid > INT32_MAX) return -EINVAL;
    int count = proc_pidpath((int)pid, path, sizeof path);
    if (count <= 0 || (size_t)count > size) return -ESRCH;
    memcpy(out, path, (size_t)count);
    return count;
#else
    char path[32];
    snprintf(path, sizeof path, "/proc/%u/exe", pid);
    char *found = realpath(path, NULL);
    if (!found) return -(int64_t)errno;
    size_t len = strlen(found);
    if (len <= size) memcpy(out, found, len);
    free(found);
    return len <= size ? (int64_t)len : -ENAMETOOLONG;
#endif
}

static int64_t now_ms(void) {
    struct timespec at;
    clock_gettime(CLOCK_MONOTONIC, &at);
    return (int64_t)at.tv_sec * 1000 + at.tv_nsec / 1000000;
}

// 0 after the process ended, 1 when the time was up, 2 when it cannot be observed.
int64_t pc_cli_retired(uint32_t pid, uint64_t wait_ms) {
    int64_t deadline = now_ms() + (int64_t)wait_ms;
#ifdef __APPLE__
    int queue = kqueue();
    if (queue < 0) return 2;
    fcntl(queue, F_SETFD, FD_CLOEXEC);
    struct kevent change, event;
    EV_SET(&change, pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(queue, &change, 1, NULL, 0, NULL) < 0) {
        int code = errno;
        close(queue);
        return code == ESRCH ? 0 : 2;
    }
    int64_t result = 1;
    for (;;) {
        int64_t left = deadline - now_ms();
        if (left < 0) left = 0;
        struct timespec limit = {.tv_sec = left / 1000, .tv_nsec = left % 1000 * 1000000};
        int count = kevent(queue, NULL, 0, &event, 1, &limit);
        if (count < 0 && errno == EINTR && now_ms() < deadline) continue;
        if (count == 1 && event.ident == pid && event.filter == EVFILT_PROC && !(event.flags & EV_ERROR) &&
            (event.fflags & NOTE_EXIT)) result = 0;
        break;
    }
    close(queue);
    return result;
#else
    int process = (int)syscall(SYS_pidfd_open, pid, 0);
    if (process < 0 && errno == ESRCH) return 0;
    if (process >= 0) {
        int64_t result = 1;
        for (;;) {
            int64_t left = deadline - now_ms();
            struct pollfd item = {.fd = process, .events = POLLIN};
            int count = poll(&item, 1, left < 0 ? 0 : left > INT_MAX ? INT_MAX : (int)left);
            if (count < 0 && errno == EINTR && now_ms() < deadline) continue;
            if (count > 0 && (item.revents & POLLIN)) result = 0;
            break;
        }
        close(process);
        return result;
    }
    // Older kernels have no descriptor for a process.
    while (pc_cli_alive(pid)) {
        int64_t left = deadline - now_ms();
        if (left < 0) return 1;
        nanosleep(&(struct timespec){.tv_nsec = (left < 100 ? left : 100) * 1000000}, NULL);
    }
    return 0;
#endif
}

// The home folder of the user who owns the active graphical session, as
// written in the account. -1 without such a session, -2 without a home.
int64_t pc_cli_account(uint8_t *out, size_t size) {
#ifdef __APPLE__
    struct stat console;
    uid_t user = getuid();
    if (lstat("/dev/console", &console)) return -3;
    if (!user || user != geteuid() || console.st_uid != user) return -1;
    char buffer[65536];
    struct passwd record, *found = NULL;
    if (getpwuid_r(user, &record, buffer, sizeof buffer, &found) || !found || !found->pw_dir) return -2;
    size_t len = strlen(found->pw_dir);
    if (len > size) return -2;
    memcpy(out, found->pw_dir, len);
    return (int64_t)len;
#else
    (void)out; (void)size;
    return -1;
#endif
}

// The own address on the way to this one. Nothing is sent.
int64_t pc_cli_route(uint32_t address, uint16_t port, uint8_t *out, size_t size) {
    struct sockaddr_in own = {.sin_family = AF_INET}, far = {.sin_family = AF_INET};
    socklen_t len = sizeof own;
    char shown[INET_ADDRSTRLEN];
    far.sin_addr.s_addr = htonl(address);
    far.sin_port = htons(port);
    int item = socket(AF_INET, SOCK_DGRAM, 0);
    if (item < 0) return -(int64_t)errno;
    int64_t code = 0;
    if (bind(item, (struct sockaddr *)&own, sizeof own) || connect(item, (struct sockaddr *)&far, sizeof far) ||
        getsockname(item, (struct sockaddr *)&own, &len) || !inet_ntop(AF_INET, &own.sin_addr, shown, sizeof shown))
        code = -(int64_t)errno;
    close(item);
    if (code) return code;
    size_t count = strlen(shown);
    if (count > size) return -ENAMETOOLONG;
    memcpy(out, shown, count);
    return (int64_t)count;
}

// Reports that an entry of a folder was added, replaced or removed.
int64_t pc_cli_watch_open(const uint8_t *path, size_t len) {
    char name[PATH_MAX];
    if (!len || len >= sizeof name) return -EINVAL;
    memcpy(name, path, len);
    name[len] = 0;
#ifdef __APPLE__
    int folder = open(name, O_EVTONLY | O_CLOEXEC);
    if (folder < 0) return -(int64_t)errno;
    int queue = kqueue();
    struct kevent change;
    EV_SET(&change, folder, EVFILT_VNODE, EV_ADD | EV_CLEAR, NOTE_WRITE | NOTE_DELETE | NOTE_RENAME, 0, NULL);
    if (queue < 0 || kevent(queue, &change, 1, NULL, 0, NULL) < 0) {
        int code = errno;
        close(folder);
        if (queue >= 0) close(queue);
        return -code;
    }
    return (int64_t)folder << 32 | queue;
#else
    int queue = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
    if (queue < 0) return -(int64_t)errno;
    if (inotify_add_watch(queue, name, IN_CREATE | IN_DELETE | IN_MOVE | IN_CLOSE_WRITE | IN_MODIFY | IN_DELETE_SELF) < 0) {
        int code = errno;
        close(queue);
        return -code;
    }
    return queue;
#endif
}

int64_t pc_cli_watch_wait(int64_t watch, uint32_t wait_ms) {
    int queue = (int)(watch & INT32_MAX);
#ifdef __APPLE__
    struct kevent event;
    struct timespec limit = {.tv_sec = wait_ms / 1000, .tv_nsec = (long)(wait_ms % 1000) * 1000000};
    return kevent(queue, NULL, 0, &event, 1, &limit) > 0;
#else
    char events[4096];
    struct pollfd item = {.fd = queue, .events = POLLIN};
    if (poll(&item, 1, (int)wait_ms) <= 0) return 0;
    while (read(queue, events, sizeof events) > 0) continue;
    return 1;
#endif
}

int64_t pc_cli_watch_close(int64_t watch) {
#ifdef __APPLE__
    close((int)(watch >> 32));
#endif
    return close((int)(watch & INT32_MAX)) ? -(int64_t)errno : 0;
}

// Whether the Blood programs of a package can run on this system.
int64_t pc_cli_supported(void) {
#ifdef __APPLE__
    // UPSTREAM(blood/macos-deployment-floor): 0.0.25 always emits minos 15.0 (Darwin 24).
    struct utsname name;
    return !uname(&name) && atoi(name.release) >= 24;
#else
    return 1;
#endif
}
