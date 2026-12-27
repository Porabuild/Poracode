#ifndef PC_EXECUTOR_CHILD_H
#define PC_EXECUTOR_CHILD_H
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

// The FFI buffer contains a job name, cwd, argc arguments, then envc pairs.
// Borrow its bytes only until spawn returns. Treat even internal lengths as
// untrusted before crossing into a process API.
typedef struct {
    const char *job, *cwd;
    char **argv;
    char **env;
    size_t argc, envc;
} pc_launch;

static int pc_arguments(pc_launch *out, const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc) {
    if (!argc || argc > size || envc > size / 2 || size > (SIZE_MAX / sizeof(char *) - 4) / 2) return 0;
    size_t count = (size_t)argc + 2 * (size_t)envc;
    if (count > size || size - count < 2) return 0;
    char **items = calloc(count + 2, sizeof(*items));
    if (!items) return 0;
    size_t at = 0;
    for (size_t i = 0; i < count + 2; ++i) {
        const uint8_t *end = memchr(bytes + at, 0, size - at);
        if (!end) { free(items); return 0; }
        const char *value = (const char *)bytes + at;
        if (!i) out->job = value;
        else if (i == 1) out->cwd = value;
        else items[i - 2 + (i >= argc + 2)] = (char *)value;
        at = (size_t)(end - bytes) + 1;
    }
    if (at != size) { free(items); return 0; }
    out->argv = items;
    out->env = items + argc + 1;
    out->argc = (size_t)argc;
    out->envc = (size_t)envc;
    return 1;
}
#endif
