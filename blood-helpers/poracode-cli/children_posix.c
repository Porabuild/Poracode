// Programs on macOS and Linux. See system.h.
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include "system.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static int64_t now_ms(void) {
    struct timespec at;
    clock_gettime(CLOCK_MONOTONIC, &at);
    return (int64_t)at.tv_sec * 1000 + at.tv_nsec / 1000000;
}

static char *block(const uint8_t *data, size_t len) {
    char *copy = malloc(len + 1);
    if (!copy) return NULL;
    if (len) memcpy(copy, data, len);
    copy[len] = 0;
    return copy;
}

static size_t entries(const char *data, size_t len) {
    size_t count = 0;
    for (size_t i = 0; i < len; ++i) count += !data[i];
    return count;
}

// The program name and then every entry of the block.
static char **arguments(char *program, char *data, size_t len) {
    char **list = calloc(entries(data, len) + 2, sizeof *list);
    if (!list) return NULL;
    size_t at = 0;
    list[at++] = program;
    for (size_t i = 0; i < len; i += strlen(data + i) + 1) list[at++] = data + i;
    return list;
}

static int names(const char *entry, const char *change) {
    size_t len = strcspn(change, "=");
    return !strncmp(entry, change, len) && entry[len] == '=';
}

// This environment with changes. An entry without a value removes the variable.
static char **surroundings(char *changes, size_t len, int clear) {
    size_t own = 0;
    if (!clear) while (environ[own]) ++own;
    char **list = calloc(own + entries(changes, len) + 1, sizeof *list);
    if (!list) return NULL;
    size_t at = 0;
    for (size_t i = 0; i < own; ++i) {
        int changed = 0;
        for (size_t j = 0; j < len && !changed; j += strlen(changes + j) + 1) changed = names(environ[i], changes + j);
        if (!changed) list[at++] = environ[i];
    }
    for (size_t j = 0; j < len; j += strlen(changes + j) + 1) if (strchr(changes + j, '=')) list[at++] = changes + j;
    return list;
}

struct program {
    char *name, *args, *env, *folder, **argv, **envp;
};

static void drop(struct program *p) {
    free(p->name); free(p->args); free(p->env); free(p->folder); free(p->argv); free(p->envp);
}

static int fill(struct program *p, const uint8_t *name, size_t name_len, const uint8_t *args, size_t args_len,
                const uint8_t *env, size_t env_len, int clear, const uint8_t *folder, size_t folder_len) {
    p->name = block(name, name_len);
    p->args = block(args, args_len);
    p->env = block(env, env_len);
    p->folder = block(folder, folder_len);
    if (!p->name || !p->args || !p->env || !p->folder) return ENOMEM;
    if (strlen(p->name) != name_len || strlen(p->folder) != folder_len) return EINVAL;
    p->argv = arguments(p->name, p->args, args_len);
    p->envp = surroundings(p->env, env_len, clear);
    return p->argv && p->envp ? 0 : ENOMEM;
}

static int pipe_pair(int pair[2]) {
#ifdef __APPLE__
    if (pipe(pair)) return errno;
    if (fcntl(pair[0], F_SETFD, FD_CLOEXEC) || fcntl(pair[1], F_SETFD, FD_CLOEXEC)) return errno;
    return 0;
#else
    return pipe2(pair, O_CLOEXEC) ? errno : 0;
#endif
}

int64_t pc_cli_spawn(const uint8_t *program, size_t program_len, const uint8_t *args, size_t args_len,
                     const uint8_t *env, size_t env_len, uint8_t clear, const uint8_t *folder, size_t folder_len,
                     const uint8_t *streams, size_t stream_count, uint8_t group, uint32_t creation,
                     int64_t *handles, size_t handle_count) {
    (void)creation;
    if (stream_count != 3 || handle_count < 4) return -EINVAL;
    struct program p = {0};
    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attributes;
    int pairs[3][2] = {{-1, -1}, {-1, -1}, {-1, -1}};
    pid_t pid = 0;
    int code = fill(&p, program, program_len, args, args_len, env, env_len, clear, folder, folder_len);
    if (code) { drop(&p); return -code; }
    posix_spawn_file_actions_init(&actions);
    posix_spawnattr_init(&attributes);
    for (int i = 0; i < 3 && !code; ++i) {
        handles[i] = -1;
        if (streams[i] == STREAM_NULL)
            code = posix_spawn_file_actions_addopen(&actions, i, "/dev/null", i ? O_WRONLY : O_RDONLY, 0);
        else if (streams[i] == STREAM_PIPE) {
            code = pipe_pair(pairs[i]);
            if (!code) code = posix_spawn_file_actions_adddup2(&actions, pairs[i][i ? 1 : 0], i);
        }
    }
#ifdef __APPLE__
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations" // The new name needs macOS 26.
#endif
    if (!code && folder_len) code = posix_spawn_file_actions_addchdir_np(&actions, p.folder);
#ifdef __APPLE__
#pragma clang diagnostic pop
#endif
    if (!code) {
        // The child starts with the default handling of a closed pipe and without blocked signals.
        sigset_t set;
        short flags = POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK;
        sigemptyset(&set);
        posix_spawnattr_setsigmask(&attributes, &set);
        sigaddset(&set, SIGPIPE);
        posix_spawnattr_setsigdefault(&attributes, &set);
        if (group) { posix_spawnattr_setpgroup(&attributes, 0); flags |= POSIX_SPAWN_SETPGROUP; }
        posix_spawnattr_setflags(&attributes, flags);
        code = posix_spawnp(&pid, p.name, &actions, &attributes, p.argv, p.envp);
    }
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attributes);
    for (int i = 0; i < 3; ++i) {
        int theirs = pairs[i][i ? 1 : 0], ours = pairs[i][i ? 0 : 1];
        if (theirs >= 0) close(theirs);
        if (ours >= 0 && code) close(ours);
        else if (ours >= 0) handles[i] = ours;
    }
    drop(&p);
    if (code) return -code;
    handles[3] = pid;
    return pid;
}

int64_t pc_cli_replace(const uint8_t *program, size_t program_len, const uint8_t *args, size_t args_len,
                       const uint8_t *env, size_t env_len) {
    struct program p = {0};
    int code = fill(&p, program, program_len, args, args_len, env, env_len, 0, NULL, 0);
    if (!code) {
        char **before = environ;
        sigset_t none;
        sigemptyset(&none);
        sigprocmask(SIG_SETMASK, &none, NULL);
        signal(SIGPIPE, SIG_DFL);
        environ = p.envp;
        execvp(p.name, p.argv);
        code = errno;
        environ = before;
        signal(SIGPIPE, SIG_IGN);
    }
    drop(&p);
    return -code;
}

// One bit for each stream with data or an end.
int64_t pc_cli_ready(const int64_t *files, size_t count, uint32_t wait_ms) {
    struct pollfd list[62];
    if (count > 62) return -EINVAL;
    for (size_t i = 0; i < count; ++i) list[i] = (struct pollfd){.fd = (int)files[i], .events = POLLIN};
    if (poll(list, (nfds_t)count, (int)wait_ms) < 0) return errno == EINTR ? 0 : -(int64_t)errno;
    int64_t found = 0;
    for (size_t i = 0; i < count; ++i) if (list[i].revents) found |= (int64_t)1 << i;
    return found;
}

// 1 when the program has ended. A negative wait has no limit.
int64_t pc_cli_wait(int64_t child, int64_t wait_ms, int64_t *status, size_t count) {
    int64_t deadline = now_ms() + wait_ms;
    long pause = 200000;
    int state;
    if (count < 3) return -EINVAL;
    for (;;) {
        pid_t ended = waitpid((pid_t)child, &state, wait_ms < 0 ? 0 : WNOHANG);
        if (ended > 0) break;
        if (ended < 0 && errno != EINTR) return -(int64_t)errno;
        if (ended < 0) continue;
        if (now_ms() >= deadline) return 0;
        nanosleep(&(struct timespec){.tv_nsec = pause}, NULL);
        if (pause < 10000000) pause *= 2;
    }
    status[0] = WIFEXITED(state) ? WEXITSTATUS(state) : -1;
    status[1] = WIFSIGNALED(state) ? WTERMSIG(state) : 0;
    status[2] = WIFSIGNALED(state) && WCOREDUMP(state);
    return 1;
}

int64_t pc_cli_kill(int64_t child) { return kill((pid_t)child, SIGKILL) ? -(int64_t)errno : 0; }

static volatile sig_atomic_t forwarded;

static void forward(int number) {
    int before = errno;
    pid_t pid = (pid_t)forwarded;
    if (pid > 0) kill(pid, number);
    errno = before;
}

int64_t pc_cli_forward_start(void) {
    return signal(SIGINT, forward) == SIG_ERR || signal(SIGTERM, forward) == SIG_ERR ? -(int64_t)errno : 0;
}

void pc_cli_forward_to(uint32_t pid) { forwarded = (sig_atomic_t)pid; }
