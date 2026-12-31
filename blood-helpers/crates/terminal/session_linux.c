// Kernel calls for terminal.linux_session. The host retains its unreaped
// direct child as the identity anchor until the final scan or signal.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

uint32_t pc_term_owner_pid(void) { return (uint32_t)getpid(); }

int32_t pc_term_absent(uint32_t pid) {
    return pid > 0 && pid <= INT_MAX && getsid((pid_t)pid) < 0 && errno == ESRCH;
}

int32_t pc_term_signal_group(uint32_t leader, int32_t sig) {
    if (leader <= 1 || leader > INT_MAX) return -1;
    pid_t pid = (pid_t)leader;
    int leader_failed = kill(pid, sig) != 0 && errno != ESRCH;
    int group_failed = kill(-pid, sig) != 0 && errno != ESRCH;
    return leader_failed || group_failed ? -1 : 0;
}

// A vanished peer gives zero. Broken reads, short files with no content,
// and truncation must never permit a positive retirement proof.
int32_t pc_term_stat(uint32_t pid, uint8_t *bytes, size_t cap) {
    char path[64];
    snprintf(path, sizeof(path), "/proc/%u/stat", pid);
    int fd;
    do { fd = open(path, O_RDONLY | O_CLOEXEC); } while (fd < 0 && errno == EINTR);
    if (fd < 0) return errno == ENOENT || errno == ESRCH ? 0 : -1;
    size_t used = 0;
    int result = -1;
    while (used < cap) {
        ssize_t got = read(fd, bytes + used, cap - used);
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) {
            if (got == 0 && used > 0 && used <= INT_MAX) result = (int)used;
            if (got < 0 && (errno == ENOENT || errno == ESRCH)) result = 0;
            break;
        }
        used += (size_t)got;
    }
    close(fd);
    return result;
}

DIR *pc_term_open(void) { return opendir("/proc"); }

int32_t pc_term_next(DIR *dir) {
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) return errno ? -1 : 0;
        char *end;
        long pid = strtol(entry->d_name, &end, 10);
        if (!*end && pid > 0 && pid <= INT_MAX) return (int32_t)pid;
    }
}

void pc_term_close(DIR *dir) { closedir(dir); }

int32_t pc_term_pin(uint32_t pid) {
    if (pid <= 1 || pid > INT_MAX) return -1;
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    return fd < 0 && errno == ESRCH ? -2 : fd;
}

void pc_term_release(int32_t fd) { close(fd); }

int32_t pc_term_signal(int32_t fd, int32_t sig) {
    return syscall(SYS_pidfd_send_signal, fd, sig, NULL, 0) == 0 || errno == ESRCH ? 0 : -1;
}

int32_t pc_term_wait(int32_t pid) {
    if (pid <= 1) return -1;
    for (;;) {
        siginfo_t info = {0};
        if (waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT) == 0) {
            if (info.si_code == CLD_EXITED) return info.si_status;
            if (info.si_code == CLD_KILLED || info.si_code == CLD_DUMPED)
                return 128 + info.si_status;
            return -1;
        }
        if (errno != EINTR) return -1;
    }
}
