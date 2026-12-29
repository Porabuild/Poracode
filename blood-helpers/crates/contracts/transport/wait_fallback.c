// Exercise optional exit-watch failures without requiring a restricted kernel.
// All pids in this program are direct children of the fixture.
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static int deny_waitid;

static int observed_waitid(idtype_t kind, id_t pid, siginfo_t *info, int flags) {
    if (!deny_waitid) return waitid(kind, pid, info, flags);
    errno = EPERM;
    return -1;
}

#define waitid observed_waitid
#include "../../supervisor/child/ready_posix.c"
#undef waitid

static pc_provider *start(int finish) {
    pc_provider *p = malloc(sizeof(*p));
    if (!p) exit(9);
    *p = (pc_provider){0, -1, -1, -1, -1};
    pid_t pid = fork();
    if (pid < 0) exit(10);
    if (!pid) {
        if (finish) _exit(17);
        alarm(5);
        for (;;) pause();
    }
    p->pid = pid;
    return p;
}

int main(void) {
    pc_provider *finished = start(1);
    siginfo_t info;
    if (waitid(P_PID, (id_t)finished->pid, &info, WEXITED | WNOWAIT) != 0) return 11;
    int first = pc_sup_wait(finished, 8, 1);
    int second = pc_sup_wait(finished, 8, 1000);
    pc_sup_close(finished);

    pc_provider *live = start(0);
    pid_t pid = live->pid;
    deny_waitid = 1;
    pc_sup_close(live);
    pid_t reaped = waitpid(pid, NULL, WNOHANG);
    int gone = reaped == -1 && errno == ECHILD;
    if (!reaped) {
        kill(pid, SIGKILL);
        waitpid(pid, NULL, 0);
    }
    return (first <= 0) + 2 * (second <= 0) + 4 * !gone;
}
