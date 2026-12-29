// Filesystem operations for application discovery and matching. No shell is
// involved and a TryExec field is only checked, never executed.
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

#ifndef _WIN32
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static bool path_text(const uint8_t *raw, size_t n, char *out) {
    if (!n || n >= PATH_MAX || memchr(raw, 0, n)) return false;
    memcpy(out, raw, n);
    out[n] = 0;
    return true;
}

static bool executable(const char *file) {
    struct stat s;
    return stat(file, &s) == 0 && S_ISREG(s.st_mode) && (s.st_mode & 0111);
}

int32_t pc_cu_executable(const uint8_t *raw, size_t n) {
    char name[PATH_MAX];
    if (!path_text(raw, n, name)) return 0;
    if (*name == '/') return executable(name);
    if (strchr(name, '/')) return 0;
    const char *path = getenv("PATH");
    if (!path) return 0;
    for (;;) {
        const char *end = strchr(path, ':');
        size_t length = end ? (size_t)(end - path) : strlen(path);
        if (!length && executable(name)) return 1;
        if (length && length + n + 2 <= PATH_MAX) {
            char item[PATH_MAX];
            snprintf(item, sizeof(item), "%.*s/%s", (int)length, path, name);
            if (executable(item)) return 1;
        }
        if (!end) break;
        path = end + 1;
    }
    return 0;
}

int64_t pc_cu_app_file(const uint8_t *name, size_t length, uint8_t *buffer, size_t capacity) {
    char path[PATH_MAX];
    if (!path_text(name, length, path)) return -1;
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return -1;
    struct stat file;
    if (fstat(fd, &file) || !S_ISREG(file.st_mode) || file.st_size < 0 || (uint64_t)file.st_size > capacity) {
        close(fd);
        return -1;
    }
    size_t read_count = 0;
    while (read_count < (size_t)file.st_size) {
        ssize_t n = read(fd, buffer + read_count, file.st_size - read_count);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { close(fd); return -1; }
        read_count += (size_t)n;
    }
    close(fd);
    return (int64_t)read_count;
}
#else
int32_t pc_cu_executable(const uint8_t *raw, size_t n) {
    (void)raw; (void)n;
    return 0;
}
int64_t pc_cu_app_file(const uint8_t *name, size_t length, uint8_t *buffer, size_t capacity) {
    (void)name; (void)length; (void)buffer; (void)capacity;
    return -1;
}
#endif

uint64_t pc_cu_bundle_path(const uint8_t *app, size_t length, uint8_t *out, size_t capacity) {
#ifdef __APPLE__
    char name[PATH_MAX], resolved[PATH_MAX];
    if (!path_text(app, length, name) || name[0] != '/' || !realpath(name, resolved)) return 0;
    size_t n = strlen(resolved);
    if (n > capacity) return 0;
    memcpy(out, resolved, n);
    return n;
#else
    (void)app;
    (void)length;
    (void)out;
    (void)capacity;
    return 0;
#endif
}
