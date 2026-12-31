// UPSTREAM(blood/io-child-readiness): open the three pipes explicitly so
// the provider owner can wait for them alongside the host and process exit.
#define _GNU_SOURCE
#include "ready_posix.h"
#include <dirent.h>
#include <limits.h>
#include <paths.h>
#include <pthread.h>
#include <spawn.h>
#include <string.h>
#include <sys/stat.h>

// The owner holds Blood's WatchedSpawn lock during pipe setup and spawn.
// Parent ends are nonblocking. Only descriptors 0, 1 and 2 reach the child.
static int stream_pipe(int *parent, int *child, int parent_writes) {
    int pair[2];
#ifdef __linux__
    if (pipe2(pair, O_CLOEXEC) < 0) return errno;
#else
    if (pipe(pair) < 0) return errno;
#endif
    int error = 0;
    for (int i = 0; i < 2; ++i) {
        if (pair[i] < 3) {
            int copy = fcntl(pair[i], F_DUPFD_CLOEXEC, 3);
            if (copy < 0) { error = errno; break; }
            close(pair[i]);
            pair[i] = copy;
        }
#ifndef __linux__
        if (fcntl(pair[i], F_SETFD, FD_CLOEXEC) < 0) { error = errno; break; }
#endif
    }
    if (!error && fcntl(pair[parent_writes], F_SETFL, O_NONBLOCK) < 0) error = errno;
    if (error) {
        close(pair[0]);
        close(pair[1]);
        return error;
    }
    *parent = pair[parent_writes];
    *child = pair[1 - parent_writes];
    return 0;
}

static int attributes(posix_spawnattr_t *attrs, uint64_t defaults, uint64_t unblock) {
    sigset_t reset, mask;
    int error = pthread_sigmask(SIG_SETMASK, NULL, &mask);
    if (error) return error;
    sigemptyset(&reset);
    sigaddset(&reset, SIGPIPE);
    for (int i = 1; i <= 64; ++i) {
        uint64_t bit = UINT64_C(1) << (i - 1);
        if (defaults & bit) sigaddset(&reset, i);
        if (unblock & bit) sigdelset(&mask, i);
    }
    short flags = POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK;
#ifdef __APPLE__
    flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
    if ((error = posix_spawnattr_setflags(attrs, flags))) return error;
    if ((error = posix_spawnattr_setpgroup(attrs, 0))) return error;
    if ((error = posix_spawnattr_setsigdefault(attrs, &reset))) return error;
    return posix_spawnattr_setsigmask(attrs, &mask);
}

// Installed providers can be wrapper scripts without an interpreter line.
// Run those through sh like execvp. The candidate is one argument after --,
// so its name is never parsed as shell source or as an option.
static int spawn_file(pid_t *pid, const char *file, const posix_spawn_file_actions_t *actions,
                      const posix_spawnattr_t *attrs, char **argv, char **env) {
    int error = posix_spawn(pid, file, actions, attrs, argv, env);
    if (error != ENOEXEC) return error;
    size_t argc = 1;
    while (argv[argc]) ++argc;
    char **script = malloc((argc + 3) * sizeof(*script));
    if (!script) return ENOMEM;
    script[0] = (char *)_PATH_BSHELL;
    script[1] = "--";
    script[2] = (char *)file;
    memcpy(script + 3, argv + 1, argc * sizeof(*script));
    error = posix_spawn(pid, _PATH_BSHELL, actions, attrs, script, env);
    free(script);
    return error;
}

// Darwin's execvp skips a PATH folder it cannot search, so a missing program
// stays missing. Linux reports the refusal in either case.
static int refused_program(const char *cwd, const char *file) {
#ifdef __APPLE__
    int dir = AT_FDCWD;
    if (*cwd && *file != '/' && (dir = open(cwd, O_SEARCH | O_CLOEXEC)) < 0) return 1;
    struct stat info;
    int refused = fstatat(dir, file, &info, 0) == 0 || errno != EACCES;
    if (dir != AT_FDCWD) close(dir);
    return refused;
#else
    (void)cwd;
    (void)file;
    return 1;
#endif
}

// Both systems pass over a missing candidate. Only Darwin's execvp also passes
// over a PATH entry that loops or is too long.
static int skipped_program(int error) {
#ifdef __APPLE__
    if (error == ELOOP || error == ENAMETOOLONG) return 1;
#endif
    return error == ENOENT || error == ENOTDIR;
}

// posix_spawnp searches the parent's PATH. Resolve each candidate under
// the child's cwd and environment, without changing the owner. An empty PATH
// entry means the current directory.
static int spawn_selected(pid_t *pid, const char *cwd, const posix_spawn_file_actions_t *actions,
                          const posix_spawnattr_t *attrs, char **argv, char **env) {
    if (strchr(argv[0], '/')) return spawn_file(pid, argv[0], actions, attrs, argv, env);
    // A failed chdir would look like a missing program for every candidate.
    struct stat folder;
    if (*cwd && stat(cwd, &folder) < 0) return errno;
    if (*cwd && !S_ISDIR(folder.st_mode)) return ENOTDIR;
    if (*cwd && faccessat(AT_FDCWD, cwd, X_OK, AT_EACCESS) < 0) return errno;
    const char *path = _PATH_DEFPATH;
    for (size_t i = 0; env[i]; ++i) {
        if (!strncmp(env[i], "PATH=", 5)) path = env[i] + 5;
    }
    const size_t name_len = strlen(argv[0]);
    if (name_len > NAME_MAX) return ENAMETOOLONG;
    int denied = 0;
    for (;;) {
        const char *end = strchr(path, ':');
        size_t len = end ? (size_t)(end - path) : strlen(path);
        char candidate[PATH_MAX];
        if (len + name_len + 2 <= sizeof(candidate)) {
            memcpy(candidate, path, len);
            if (len) candidate[len++] = '/';
            memcpy(candidate + len, argv[0], name_len + 1);
            int rc = spawn_file(pid, candidate, actions, attrs, argv, env);
            if (rc == EACCES) denied |= refused_program(cwd, candidate);
            else if (!skipped_program(rc)) return rc;
        }
        if (!end) break;
        path = end + 1;
    }
    return denied ? EACCES : ENOENT;
}

#if defined(__GLIBC__) && defined(__GLIBC_PREREQ)
#if __GLIBC_PREREQ(2, 34)
#define HAVE_SPAWN_CLOSEFROM 1
#endif
#endif

#ifndef __APPLE__
static int isolate_descriptors(posix_spawn_file_actions_t *actions) {
#ifdef HAVE_SPAWN_CLOSEFROM
    return posix_spawn_file_actions_addclosefrom_np(actions, 3);
#else
    // Musl and older glibc have no closefrom spawn action. Only open
    // descriptors without close-on-exec need individual close actions.
    DIR *dir = opendir("/proc/self/fd");
    if (!dir) return errno;
    int error = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) { error = errno; break; }
        if (entry->d_name[0] == '.') continue;
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (errno || *end || fd > INT_MAX || fd < 0) { error = EINVAL; break; }
        if (fd < 3 || fd == dirfd(dir)) continue;
        int flags = fcntl((int)fd, F_GETFD);
        if (flags < 0) {
            if (errno == EBADF) continue;
            error = errno;
            break;
        }
        if (flags & FD_CLOEXEC) continue;
        error = posix_spawn_file_actions_addclose(actions, (int)fd);
        if (error) break;
    }
    closedir(dir);
    return error;
#endif
}
#endif

static int start(pc_provider *p, const char *cwd, char **argv, char **env,
                 uint64_t defaults, uint64_t unblock) {
    posix_spawnattr_t attrs;
    posix_spawn_file_actions_t actions;
    int children[3] = {-1, -1, -1};
    int error = posix_spawnattr_init(&attrs);
    if (error) return error;
    if ((error = posix_spawn_file_actions_init(&actions))) {
        posix_spawnattr_destroy(&attrs);
        return error;
    }
    if ((error = attributes(&attrs, defaults, unblock))) goto cleanup;
    if ((error = stream_pipe(&p->input, &children[0], 1))) goto cleanup;
    if ((error = stream_pipe(&p->output, &children[1], 0))) goto cleanup;
    if ((error = stream_pipe(&p->errors, &children[2], 0))) goto cleanup;
    if (*cwd && (error = posix_spawn_file_actions_addchdir_np(&actions, cwd))) goto cleanup;
    for (int i = 0; i < 3; ++i) {
        if ((error = posix_spawn_file_actions_adddup2(&actions, children[i], i))) goto cleanup;
    }
#ifndef __APPLE__
    if ((error = isolate_descriptors(&actions))) goto cleanup;
#endif
    pid_t pid;
    error = spawn_selected(&pid, cwd, &actions, &attrs, argv, env);
    if (!error) {
        p->pid = pid;
        p->exited = pc_sup_exit_fd(pid);
    }
cleanup:
    for (int i = 0; i < 3; ++i) close_fd(&children[i]);
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attrs);
    return error;
}

// Counted UTF-8 fields: cwd, argv including argv[0], then complete env entries.
// posix_spawn borrows the entire block for the duration of this call only.
int64_t pc_sup_spawn_streams(const uint8_t *data, size_t len, uint64_t argc, uint64_t envc,
                             uint64_t defaults, uint64_t unblock) {
    if (!argc || argc > len || envc > len - argc || len > SIZE_MAX / sizeof(char *) - 3)
        return -EINVAL;
    char **fields = calloc((size_t)(argc + envc + 3), sizeof(*fields));
    if (!fields) return -ENOMEM;
    size_t off = 0;
    int error = EINVAL;
    for (size_t i = 0; i <= argc + envc; ++i) {
        if (off >= len) goto done;
        const uint8_t *end = memchr(data + off, 0, len - off);
        if (!end) goto done;
        char *value = (char *)(data + off);
        if (i > argc && (!*value || *value == '=' || !strchr(value, '='))) goto done;
        fields[i + (i > argc)] = value;
        off = (size_t)(end - data) + 1;
    }
    if (off != len || !*fields[1]) goto done;
    pc_provider *p = malloc(sizeof(*p));
    if (!p) { error = ENOMEM; goto done; }
    *p = (pc_provider){0, -1, -1, -1, -1};
    error = start(p, fields[0], fields + 1, fields + argc + 2, defaults, unblock);
    if (!error) {
        free(fields);
        return (int64_t)(intptr_t)p;
    }
    pc_sup_close(p);
done:
    free(fields);
    return -(int64_t)error;
}

int32_t pc_sup_file_exists(const uint8_t *path, size_t size) {
    (void)path;
    (void)size;
    return 0;
}
