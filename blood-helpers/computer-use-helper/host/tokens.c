// An OS call can keep running after its lane has timed out. Native code
// borrows the worker's token. The registry owns a second reference until
// completion, so cancellation and request-id reuse cannot race a free.
#include <stdint.h>
#include <stdlib.h>
#include <stdatomic.h>
#include <string.h>

struct token {
    atomic_uint refs;
    atomic_bool cancelled;
    char *diagnostic;
};

uint64_t pc_cu_token(void) {
    struct token *t = calloc(1, sizeof(*t));
    if (!t) return 0;
    atomic_init(&t->refs, 2);
    atomic_init(&t->cancelled, 0);
    return (uintptr_t)t;
}

void pc_cu_release(uint64_t handle) {
    struct token *t = (void *)(uintptr_t)handle;
    if (t && atomic_fetch_sub(&t->refs, 1) == 1) {
        free(t->diagnostic);
        free(t);
    }
}

// Only the request's worker reads or writes its own native failure detail.
// The cancelling lane never needs to inspect it. Successful calls allocate nothing.
int32_t cu_diagnostic(uint64_t handle, int32_t status, const char *detail) {
    struct token *t = (void *)(uintptr_t)handle;
    if (!t || !detail) return status;
    free(t->diagnostic);
    size_t n = strnlen(detail, 4096);
    t->diagnostic = malloc(n + 1);
    if (t->diagnostic) {
        memcpy(t->diagnostic, detail, n);
        t->diagnostic[n] = 0;
    }
    return status;
}

uint64_t pc_cu_diagnostic(uint64_t handle, uint8_t *buffer, size_t capacity) {
    struct token *t = (void *)(uintptr_t)handle;
    if (!t || !t->diagnostic) return 0;
    size_t n = strlen(t->diagnostic);
    if (n > capacity) return 0;
    memcpy(buffer, t->diagnostic, n);
    return n;
}

void pc_cu_cancel(uint64_t handle) {
    struct token *t = (void *)(uintptr_t)handle;
    if (t) atomic_store(&t->cancelled, 1);
}

int32_t pc_cu_cancelled(uint64_t handle) {
    struct token *t = (void *)(uintptr_t)handle;
    return t && atomic_load(&t->cancelled);
}

void pc_cu_exit(int32_t status) {
    _Exit(status);
}
