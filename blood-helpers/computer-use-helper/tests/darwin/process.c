// No guard is started. Pipes simulate the private child protocol and the
// delayed brightness driver. The cleanup worker reaps only /usr/bin/true.
#include "../../backend/darwin/locked/process.c"
#include "expect.h"

static atomic_bool allow_restore, restoring;
static int polls, bound;
bool cu_screen_locked(void) {
    return true;
}
bool cu_signed(void) {
    return true;
}
int32_t pc_cu_cancelled(uint64_t token) {
    return token != 0;
}
int cu_listen(void) {
    ++polls;
    bound = 1;
    return 256; // identity only. No live socket in this translation unit.
}
void cu_close_listener(void) {
    bound = 0;
}
int cu_accept(void) {
    abort();
}
int cu_write_reply(const uint8_t *bytes, size_t count) {
    (void)bytes;
    (void)count;
    abort();
}
void cu_clear_trigger(bool clear) {
    EXPECT(!clear);
}
char *cu_brightness_snapshot(bool enabled) {
    (void)enabled;
    return NULL; // prevent launch, exercise cleanup after failed preparation
}
void cu_brightness(const char *json, bool dim) {
    EXPECT(!dim && !strcmp(json, "[]"));
    atomic_store(&restoring, true);
    while (!atomic_load(&allow_restore)) usleep(1000);
}

static void pair(int fds[2]) {
    EXPECT(pipe(fds) == 0);
    events = fds[0];
    EXPECT(fcntl(events, F_SETFL, O_NONBLOCK) == 0);
    interrupted = 0;
    used = 0;
}

int main(void) {
    const uint8_t label[] = "fixture";
    EXPECT(!pc_cu_guard_start(label, 7, label, 7, 0));
    EXPECT(polls == 1 && !bound && server == -1 && child == -1 && !atomic_load(&cleanup));
    int pair_fd[2];
    pair(pair_fd);
    int fd = pair_fd[1];
    static const char messages[] = "other\nrea";
    EXPECT(write(fd, messages, sizeof(messages) - 1) == (ssize_t)sizeof(messages) - 1);
    EXPECT(pc_cu_guard_event(0) == 0);
    EXPECT(write(fd, "dy\r\n", 4) == 4 && pc_cu_guard_event(0) == GUARD_READY);
    EXPECT(!cu_interrupted(0) && cu_interrupted(1));
    EXPECT(write(fd, "local_input\n", 12) == 12 && pc_cu_guard_event(0) == GUARD_LOCAL);
    EXPECT(cu_interrupted(0));
    close_pair(pair_fd);
    pair(pair_fd);
    EXPECT(write(pair_fd[1], "display_changed\n", 16) == 16 && pc_cu_guard_event(0) == GUARD_DISPLAY);
    close(pair_fd[1]);
    EXPECT(!cu_guard_alive());
    close(events);
    events = -1;
    pid_t pid;
    char *args[] = {"/usr/bin/true", NULL};
    extern char **environ;
    EXPECT(!posix_spawn(&pid, args[0], NULL, NULL, args, environ));
    Cleanup *work = malloc(sizeof(*work));
    EXPECT(work);
    *work = (Cleanup){pid, strdup("[]")};
    atomic_store(&cleanup, true);
    dispatch_async_f(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), work, reap);
    for (int i = 0; i < 2000 && !atomic_load(&restoring); i++) usleep(1000);
    EXPECT(atomic_load(&restoring) && atomic_load(&cleanup));
    EXPECT(!pc_cu_guard_start(label, 7, label, 7, 0));
    EXPECT(polls == 1 && !bound && server == -1 && child == -1 && atomic_load(&cleanup));
    atomic_store(&allow_restore, true);
    for (int i = 0; i < 2000 && atomic_load(&cleanup); i++) usleep(1000);
    EXPECT(!atomic_load(&cleanup));
    puts("guard pipe interruption, early exit and delayed restoration passed");
    return 0;
}
