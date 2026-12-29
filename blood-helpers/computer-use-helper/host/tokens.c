// An OS call can keep running after its lane has timed out. Native code
// borrows the worker's token. The registry owns a second reference until
// completion, so cancellation and request-id reuse cannot race a free.
#include <stdint.h>
#include <stdlib.h>
#include <stdatomic.h>

struct token {
    atomic_uint refs;
    atomic_bool cancelled;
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
    if (t && atomic_fetch_sub(&t->refs, 1) == 1) free(t);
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
