// UPSTREAM(blood/io-child-readiness): these descriptors stay private to
// the owner that multiplexes both sides of a provider transport.
#ifndef PC_SUP_READY_POSIX_H
#define PC_SUP_READY_POSIX_H

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>

typedef struct {
    pid_t pid;
    int input, output, errors, exited;
} pc_provider;

static inline void close_fd(int *fd) {
    if (*fd >= 0) close(*fd);
    *fd = -1;
}

int pc_sup_exit_fd(pid_t pid);
void pc_sup_close(pc_provider *p);

#endif
