// Isolated guard state shared only by the two mock dispatch lanes. No
// system events, display calls, session changes or peer sockets.
#include "fixture.h"

static atomic_bool lock_flag, initialized, stopped;
static atomic_bool relocking, checked_session, stalled;

uint32_t pc_cu_probe(void) {
    if (atomic_load(&stalled)) {
        for (int j = 0; j < 380; ++j)
            tick();
    }
    if (!atomic_exchange(&initialized, true)) {
        atomic_store(&lock_flag, mode("locked") || mode("guard") || mode("validation"));
        if (mode("validation")) {
            fputs("mock-validation-pending\n", stderr);
            fflush(stderr);
            for (int j = 0; j < 200 && !atomic_load(&stopped); ++j)
                tick();
        }
    }
    if (atomic_load(&relocking)) atomic_store(&checked_session, true);
    return (mode("denied") ? 0u : 1u) | (mode("capture-denied") ? 0u : 2u) |
           (atomic_load(&lock_flag) ? 4u : 0u) |
           (mode("guard") || mode("manual-unlock") || mode("validation") ? 8u : 0u);
}

#ifdef __APPLE__
static int event;
static int session;

int32_t pc_cu_guard_run(const uint8_t *a, size_t na, const uint8_t *b, size_t nb, const uint8_t *c,
                        size_t nc) {
    (void)a;
    (void)na;
    (void)b;
    (void)nb;
    (void)c;
    (void)nc;
    return 3;
}
static bool fault(const char *name) {
    const char *issue = getenv("CU_TEST_GUARD");
    return issue && !strcmp(issue, name);
}
int32_t pc_cu_guard_start(const uint8_t *a, size_t na, const uint8_t *b, size_t nb, int32_t dim) {
    (void)a;
    (void)b;
    (void)na;
    (void)nb;
    if (fault("missing")) return -1;
    if (fault("start") || (fault("dim") && !dim) || (fault("normal") && dim)) return 0;
    session = 0;
    event = fault("early") ? 2 : 1;
    atomic_store(&stopped, false);
    return 1;
}
int32_t pc_cu_guard_trigger(uint64_t token) {
    if (fault("wedged")) {
        atomic_store(&stalled, true);
        fputs("mock-trigger-pending\n", stderr);
        fflush(stderr);
        // Model a native call that ignores cancellation while holding the
        // guard operation. Only the test supervisor can end this fixture.
        for (;;)
            tick();
    }
    if (fault("unexpected-unlock")) {
        atomic_store(&lock_flag, false);
        return 3;
    }
    if (fault("field")) return 1;
    if (fault("occupied")) return 2;
    if (fault("takeover")) {
        event = 2;
        return 3;
    }
    if (fault("cancel") || fault("abort")) {
        fputs("mock-trigger-pending\n", stderr);
        fflush(stderr);
        for (int i = 0; i < 200 && !atomic_load(&stopped) && !pc_cu_cancelled(token); ++i)
            tick();
        return 3;
    }
    if (fault("unconsumed"))
        atomic_store(&lock_flag, false);
    else
        event = 5;
    return 0;
}
int32_t pc_cu_guard_event(int32_t ms) {
    if (session && ++session > 3) {
        if (fault("local")) return 2;
        if (fault("display")) return 3;
        if (fault("exit")) return 4;
    }
    if (ms && event == 0) tick();
    int result = event;
    event = 0;
    return result;
}
int32_t pc_cu_guard_random(uint8_t *bytes, size_t n) {
    memset(bytes, 0xab, n);
    return n == 32;
}
int32_t pc_cu_guard_reply(const uint8_t *bytes, size_t n, uint64_t token) {
    if (pc_cu_cancelled(token) || atomic_load(&stopped) || n < 80 || memcmp(bytes, "ALLOW 1 ", 8)) return 0;
    atomic_store(&lock_flag, false);
    session = 1;
    return 1;
}
int32_t pc_cu_guard_relock(void) {
    if (fault("relock")) return 0;
    if (fault("barrier")) {
        atomic_store(&relocking, true);
        fputs("mock-relock-pending\n", stderr);
        fflush(stderr);
        for (int j = 0; j < 200 && !atomic_load(&checked_session); ++j)
            tick();
        if (!atomic_load(&checked_session)) return 0;
        tick();
        atomic_store(&relocking, false);
    }
    if (!fault("unconfirmed")) atomic_store(&lock_flag, true);
    return 1;
}
int32_t pc_cu_guard_stop(int32_t clear) {
    (void)clear;
    session = 0;
    return 1;
}
void pc_cu_guard_abort(void) {
    atomic_store(&stopped, true);
    if (fault("abort")) {
        fputs("mock-trigger-aborted\n", stderr);
        fflush(stderr);
    }
}
void pc_cu_guard_close(void) {
    // Successful completion must have cleared the active session before
    // disposal. Explicit faults test failed and unconfirmed relock separately.
    if (session != 0 || (fault("eof") && !atomic_load(&lock_flag))) _Exit(85);
    if (!cu_observation_count_ok()) _Exit(84);
}
#endif
