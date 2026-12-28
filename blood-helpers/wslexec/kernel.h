#ifndef PC_WSLEXEC_KERNEL_H
#define PC_WSLEXEC_KERNEL_H
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

// Each entry returns a negative errno on failure.
static inline int64_t pc_result(int64_t value) { return value < 0 ? -(int64_t)errno : value; }

typedef struct {
    int32_t pid, parent, group, session;
    uint64_t started;
} pc_process;

int pc_read_process(int32_t pid, pc_process *out);
#endif
