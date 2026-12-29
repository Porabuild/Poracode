// Shared by the POSIX half of the system boundary.
#ifndef PORACODE_CLI_POSIX_H
#define PORACODE_CLI_POSIX_H
#include <time.h>
#include "system.h"

static inline int64_t now_ms(void) {
    struct timespec at;
    clock_gettime(CLOCK_MONOTONIC, &at);
    return (int64_t)at.tv_sec * 1000 + at.tv_nsec / 1000000;
}
#endif
