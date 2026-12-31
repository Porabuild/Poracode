// Deterministic /proc races, injected only into this test translation unit.
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <unistd.h>

static int transient;

static ssize_t test_read(int fd, void *data, size_t n) {
    if (!transient) return read(fd, data, n);
    errno = transient;
    transient = 0;
    return -1;
}

#define read test_read
#include "../../execd/custody_posix.c"
#undef read

int main(void) {
    pid_t sid = 0;
    transient = EINTR;
    if (session_of(getpid(), &sid) != PROC_LIVE || sid != getsid(0)) return 1;
    transient = ESRCH;
    if (session_of(getpid(), &sid) != PROC_GONE) return 2;
    transient = ENOENT;
    if (session_of(getpid(), &sid) != PROC_GONE) return 3;
    transient = EACCES;
    if (session_of(getpid(), &sid) != PROC_UNKNOWN) return 4;
    if (!visible_namespace() || session_of(INT_MAX, &sid) != PROC_GONE) return 5;
    if (pc_session(INT_MAX, 0) != -1) return 6;
    return 0;
}
