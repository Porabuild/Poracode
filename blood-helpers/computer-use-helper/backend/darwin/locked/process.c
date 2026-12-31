#include "guard.h"
#include <Security/Security.h>
#include <mach-o/dyld.h>
#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

// One serialized operation in Blood owns all fds. Only abort is callable
// concurrently. A reaper keeps independent ownership of a slow restoration.
static int control = -1, events = -1, server = -1;
static pid_t child = -1;
static int interrupted;
static char *levels;
static char line[96];
static size_t used;
static atomic_bool aborting, cleanup;
static int (*lock_screen)(void);

static void resolve_lock(void *unused) {
    (void)unused;
    void *lib = dlopen("/System/Library/PrivateFrameworks/login.framework/login", RTLD_LAZY);
    if (lib) lock_screen = dlsym(lib, "SACLockScreenImmediate");
}

bool cu_can_relock(void) {
    static dispatch_once_t once;
    dispatch_once_f(&once, NULL, resolve_lock);
    return lock_screen != NULL;
}

int32_t pc_cu_guard_relock(void) {
    if (!cu_can_relock()) return 0;
    (void)lock_screen();
    return 1; // Blood still requires an observed lock.
}

int32_t pc_cu_guard_random(uint8_t *bytes, size_t size) {
    return size == 32 && SecRandomCopyBytes(kSecRandomDefault, size, bytes) == errSecSuccess;
}

static void close_pair(int pair[2]) {
    if (pair[0] >= 0) close(pair[0]);
    if (pair[1] >= 0) close(pair[1]);
}

static int launch(char *title, char *subtitle) {
    int in[2] = {-1, -1}, out[2] = {-1, -1};
    char self[PATH_MAX];
    uint32_t len = sizeof(self);
    bool started = false;
    if (_NSGetExecutablePath(self, &len) || pipe(in) || pipe(out)) goto done;
    if (fcntl(in[1], F_SETFD, FD_CLOEXEC) || fcntl(out[0], F_SETFD, FD_CLOEXEC) ||
        fcntl(out[0], F_SETFL, O_NONBLOCK))
        goto done;
    posix_spawn_file_actions_t files;
    if (posix_spawn_file_actions_init(&files)) goto done;
    posix_spawnattr_t attrs;
    if (posix_spawnattr_init(&attrs)) {
        posix_spawn_file_actions_destroy(&files);
        goto done;
    }
    char *args[] = {self,
                    "--locked-use-guard",
                    "--overlay-title",
                    title,
                    "--overlay-subtitle",
                    subtitle,
                    "--restore-brightness",
                    levels,
                    NULL};
    extern char **environ;
    if (!posix_spawn_file_actions_adddup2(&files, in[0], STDIN_FILENO) &&
        !posix_spawn_file_actions_adddup2(&files, out[1], STDOUT_FILENO) &&
        !posix_spawnattr_setflags(&attrs, POSIX_SPAWN_CLOEXEC_DEFAULT) &&
        !posix_spawn_file_actions_addinherit_np(&files, STDERR_FILENO) &&
        !posix_spawn(&child, self, &files, &attrs, args, environ)) {
        control = in[1];
        in[1] = -1;
        events = out[0];
        out[0] = -1;
        started = true;
    }
    posix_spawnattr_destroy(&attrs);
    posix_spawn_file_actions_destroy(&files);
done:
    close_pair(in);
    close_pair(out);
    return started;
}

int32_t pc_cu_guard_start(const uint8_t *title, size_t nt, const uint8_t *subtitle, size_t ns, int32_t dim) {
    if (!cu_signed() || !cu_screen_locked() || !cu_can_relock()) return 0;
    // Reserve ownership before publishing a socket. A previous guard may
    // still be restoring its displays on the reaper thread.
    if (atomic_exchange(&cleanup, true)) return 0;
    server = cu_listen();
    if (server < 0) {
        atomic_store(&cleanup, false);
        return -1;
    }
    atomic_store(&aborting, false);
    interrupted = 0;
    used = 0;
    levels = cu_brightness_snapshot(dim != 0);
    char *a = strndup((const char *)title, nt);
    char *b = strndup((const char *)subtitle, ns);
    bool ok = levels && a && b && launch(a, b);
    free(a);
    free(b);
    if (!ok) {
        cu_close_listener();
        server = -1;
        free(levels);
        levels = NULL;
        atomic_store(&cleanup, false);
    }
    return ok;
}

static int child_event(void) {
    if (events < 0 || interrupted == GUARD_EXITED) return GUARD_EXITED;
    char c;
    for (;;) {
        ssize_t n = read(events, &c, 1);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return interrupted;
        if (n <= 0 || used == sizeof(line) - 1) return interrupted = GUARD_EXITED;
        if (c != '\n') {
            line[used++] = c;
            continue;
        }
        while (used && (line[used - 1] == '\r' || line[used - 1] == ' ' || line[used - 1] == '\t')) used--;
        line[used] = 0;
        used = 0;
        if (!strcmp(line, "ready")) return GUARD_READY;
        if (!strcmp(line, "local_input")) return interrupted = GUARD_LOCAL;
        if (!strcmp(line, "display_changed")) return interrupted = GUARD_DISPLAY;
    }
}

bool cu_guard_alive(void) {
    return child_event() != GUARD_EXITED;
}
bool cu_interrupted(uint64_t token) {
    return atomic_load(&aborting) || pc_cu_cancelled(token) || interrupted || child_event() >= GUARD_LOCAL;
}
void pc_cu_guard_abort(void) {
    atomic_store(&aborting, true);
}

int32_t pc_cu_guard_event(int32_t ms) {
    if (interrupted) return interrupted;
    struct pollfd items[] = {{events, POLLIN, 0}, {server, POLLIN, 0}};
    if (poll(items, 2, ms) <= 0) return 0;
    if (items[0].revents) {
        int seen = child_event();
        if (seen) return seen;
    }
    if (items[1].revents & POLLIN) return cu_accept();
    return 0;
}

int32_t pc_cu_guard_reply(const uint8_t *bytes, size_t n, uint64_t token) {
    if (n >= 5 && !memcmp(bytes, "ALLOW", 5) && (cu_interrupted(token) || !cu_signed())) {
        static const uint8_t denial[] = "DENY 1 none_pending\n";
        cu_write_reply(denial, sizeof(denial) - 1);
        return 0;
    }
    return cu_write_reply(bytes, n);
}

typedef struct {
    pid_t pid;
    char *restore;
} Cleanup;

static void reap(void *data) {
    Cleanup *task = data;
    while (waitpid(task->pid, NULL, 0) < 0 && errno == EINTR) {
    }
    cu_brightness(task->restore, false);
    free(task->restore);
    free(task);
    atomic_store(&cleanup, false);
}

int32_t pc_cu_guard_stop(int32_t clear) {
    cu_close_listener();
    server = -1;
    if (child < 0) return 0;
    cu_clear_trigger(clear != 0 && cu_guard_alive() && cu_screen_locked());
    if (control >= 0) close(control);
    if (events >= 0) close(events);
    control = events = -1;
    // The guard keeps its input tap and cover if relocking failed. Never
    // terminate it to enforce a timeout. No new begin can race restoration.
    Cleanup *work = malloc(sizeof(*work));
    if (work) {
        *work = (Cleanup){child, levels};
        dispatch_async_f(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), work, reap);
    } else {
        while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {
        }
        cu_brightness(levels, false);
        free(levels);
        atomic_store(&cleanup, false);
    }
    child = -1;
    levels = NULL;
    for (int i = 0; i < 100 && atomic_load(&cleanup); i++) usleep(20000);
    return !atomic_load(&cleanup);
}

void pc_cu_guard_close(void) {
    cu_close_listener();
    server = -1;
}
