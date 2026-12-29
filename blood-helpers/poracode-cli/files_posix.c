// Files, folders and links on macOS and Linux. See system.h.
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include "system.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#define FAILED(call) ((call) < 0 ? -(int64_t)errno : 0)

static char *text(const uint8_t *data, size_t len) {
    if (len && memchr(data, 0, len)) { errno = EINVAL; return NULL; }
    char *copy = malloc(len + 1);
    if (!copy) { errno = ENOMEM; return NULL; }
    if (len) memcpy(copy, data, len);
    copy[len] = 0;
    return copy;
}

static int64_t give(const char *found, uint8_t *out, size_t size) {
    size_t len = strlen(found);
    if (len > size) return -ENAMETOOLONG;
    memcpy(out, found, len);
    return (int64_t)len;
}

// A closed pipe is an error of the write, as in the reference.
int64_t pc_cli_start(void) { return signal(SIGPIPE, SIG_IGN) == SIG_ERR ? -errno : 0; }

int64_t pc_cli_error_text(int64_t code, uint8_t *out, size_t size) { return give(strerror((int)code), out, size); }

static void describe(const struct stat *from, int64_t *facts) {
    facts[FACT_KIND] = S_ISREG(from->st_mode) ? KIND_FILE : S_ISDIR(from->st_mode) ? KIND_FOLDER
        : S_ISLNK(from->st_mode) ? KIND_LINK : KIND_OTHER;
    facts[FACT_SIZE] = from->st_size;
    facts[FACT_MODE] = from->st_mode & 07777;
    facts[FACT_OWNER] = from->st_uid;
    facts[FACT_LINKS] = (int64_t)from->st_nlink;
    facts[FACT_DEVICE] = (int64_t)from->st_dev;
    facts[FACT_INODE] = (int64_t)from->st_ino;
    facts[FACT_ATTRIBUTES] = 0;
}

int64_t pc_cli_stat(const uint8_t *path, size_t len, uint8_t follow, int64_t *facts, size_t count) {
    struct stat info;
    char *name = text(path, len);
    if (!name || count < FACT_COUNT) { int64_t code = name ? -EINVAL : -errno; free(name); return code; }
    int64_t code = FAILED(follow ? stat(name, &info) : lstat(name, &info));
    free(name);
    if (!code) describe(&info, facts);
    return code;
}

int64_t pc_cli_file_stat(int64_t file, int64_t *facts, size_t count) {
    struct stat info;
    if (count < FACT_COUNT) return -EINVAL;
    int64_t code = FAILED(fstat((int)file, &info));
    if (!code) describe(&info, facts);
    return code;
}

int64_t pc_cli_open(const uint8_t *path, size_t len, uint32_t how, uint32_t mode) {
    int flags = how == OPEN_NEW || how == OPEN_NEW_PINNED ? O_WRONLY | O_CREAT | O_EXCL
        : how == OPEN_READ_OWN ? O_RDONLY | O_NOFOLLOW | O_NONBLOCK : O_RDONLY;
    char *name = text(path, len);
    if (!name) return -errno;
    int file;
    do file = open(name, flags | O_CLOEXEC, (mode_t)mode); while (file < 0 && errno == EINTR);
    int64_t code = file < 0 ? -(int64_t)errno : file;
    free(name);
    return code;
}

int64_t pc_cli_read(int64_t file, uint8_t *out, size_t size) {
    ssize_t count;
    do count = read((int)file, out, size); while (count < 0 && errno == EINTR);
    return count < 0 ? -(int64_t)errno : count;
}

int64_t pc_cli_write(int64_t file, const uint8_t *data, size_t size) {
    while (size) {
        ssize_t count = write((int)file, data, size > INT_MAX ? INT_MAX : size);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return count ? -(int64_t)errno : -EIO;
        data += count;
        size -= (size_t)count;
    }
    return 0;
}

int64_t pc_cli_seek(int64_t file, uint64_t at) { return FAILED(lseek((int)file, (off_t)at, SEEK_SET)); }

int64_t pc_cli_sync(int64_t file) {
#ifdef __APPLE__
    // fsync alone leaves the data in the cache of the disk.
    if (fcntl((int)file, F_FULLFSYNC) == 0) return 0;
    return -(int64_t)errno;
#else
    return FAILED(fsync((int)file));
#endif
}

int64_t pc_cli_close(int64_t file) { return FAILED(close((int)file)); }

int64_t pc_cli_canonical(const uint8_t *path, size_t len, uint8_t *out, size_t size) {
    char *name = text(path, len);
    if (!name) return -errno;
    char *found = realpath(name, NULL);
    int64_t code = found ? give(found, out, size) : -(int64_t)errno;
    free(found);
    free(name);
    return code;
}

int64_t pc_cli_link_target(const uint8_t *path, size_t len, uint8_t *out, size_t size) {
    char *name = text(path, len);
    if (!name) return -errno;
    ssize_t count = readlink(name, (char *)out, size);
    int64_t code = count < 0 ? -(int64_t)errno : count;
    free(name);
    return code;
}

int64_t pc_cli_current_folder(uint8_t *out, size_t size) {
    return getcwd((char *)out, size) ? (int64_t)strlen((char *)out) : -(int64_t)errno;
}

int64_t pc_cli_program(uint8_t *out, size_t size) {
#ifdef __APPLE__
    uint32_t room = size > UINT32_MAX ? UINT32_MAX : (uint32_t)size;
    return _NSGetExecutablePath((char *)out, &room) == 0 ? (int64_t)strlen((char *)out) : -ENAMETOOLONG;
#else
    return pc_cli_link_target((const uint8_t *)"/proc/self/exe", 14, out, size);
#endif
}

int64_t pc_cli_make_folder(const uint8_t *path, size_t len, uint32_t mode) {
    char *name = text(path, len);
    if (!name) return -errno;
    int64_t code = FAILED(mkdir(name, (mode_t)mode));
    free(name);
    return code;
}

int64_t pc_cli_remove(const uint8_t *path, size_t len, uint8_t folder) {
    char *name = text(path, len);
    if (!name) return -errno;
    int64_t code = FAILED(folder ? rmdir(name) : unlink(name));
    free(name);
    return code;
}

// Walks by descriptor, so an exchanged folder cannot redirect the removal.
static int remove_below(int parent, const char *name) {
    int folder = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (folder < 0) {
        if (errno == ENOTDIR || errno == ELOOP) return unlinkat(parent, name, 0);
        return -1;
    }
    DIR *list = fdopendir(folder);
    if (!list) { int code = errno; close(folder); errno = code; return -1; }
    int failed = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(list);
        if (!entry) { failed = errno; break; }
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        if (remove_below(dirfd(list), entry->d_name) < 0 && errno != ENOENT) { failed = errno; break; }
    }
    closedir(list);
    if (failed) { errno = failed; return -1; }
    return unlinkat(parent, name, AT_REMOVEDIR);
}

int64_t pc_cli_remove_tree(const uint8_t *path, size_t len) {
    char *name = text(path, len);
    if (!name) return -errno;
    int64_t code = FAILED(remove_below(AT_FDCWD, name));
    free(name);
    return code;
}

typedef int two_names(const char *, const char *);

static int64_t with_two(two_names *call, const uint8_t *a, size_t a_len, const uint8_t *b, size_t b_len) {
    char *from = text(a, a_len), *to = text(b, b_len);
    int64_t code = from && to ? FAILED(call(from, to)) : -EINVAL;
    free(from);
    free(to);
    return code;
}

int64_t pc_cli_rename(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint8_t replace) {
    return replace ? with_two(rename, from, from_len, to, to_len) : -ENOTSUP;
}

int64_t pc_cli_hard_link(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len) {
    return with_two(link, from, from_len, to, to_len);
}

int64_t pc_cli_release_link(const uint8_t *target, size_t target_len, const uint8_t *link, size_t link_len) {
    return with_two(symlink, target, target_len, link, link_len);
}

int64_t pc_cli_set_mode(const uint8_t *path, size_t len, uint32_t mode) {
    char *name = text(path, len);
    if (!name) return -errno;
    int64_t code = FAILED(chmod(name, (mode_t)mode));
    free(name);
    return code;
}

int64_t pc_cli_list_open(const uint8_t *path, size_t len) {
    char *name = text(path, len);
    if (!name) return -errno;
    DIR *list = opendir(name);
    int64_t code = list ? (int64_t)(intptr_t)list : -(int64_t)errno;
    free(name);
    return code;
}

// The next name, or zero at the end.
int64_t pc_cli_list_next(int64_t list, uint8_t *out, size_t size) {
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir((DIR *)(intptr_t)list);
        if (!entry) return -(int64_t)errno;
        if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) return give(entry->d_name, out, size);
    }
}

int64_t pc_cli_list_close(int64_t list) { return FAILED(closedir((DIR *)(intptr_t)list)); }

int64_t pc_cli_terminal(uint32_t stream) { return stream < 3 && isatty((int)stream); }

int64_t pc_cli_print(uint32_t stream, const uint8_t *data, size_t size) { return pc_cli_write(stream, data, size); }

// One line of the standard input with its ending. The rest of the input stays
// where it is, for the next question or for a program that takes it over.
int64_t pc_cli_read_line(uint8_t *out, size_t size) {
    size_t at = 0;
    while (at < size) {
        int64_t count = pc_cli_read(0, out + at, 1);
        if (count < 0) return count;
        if (!count || out[at++] == '\n') break;
    }
    return (int64_t)at;
}

int64_t pc_cli_host_name(uint8_t *out, size_t size) {
    char name[256];
    if (gethostname(name, sizeof name)) return -(int64_t)errno;
    return memchr(name, 0, sizeof name) ? give(name, out, size) : -ENAMETOOLONG;
}

// Only before a second thread exists.
int64_t pc_cli_set_variable(const uint8_t *name, size_t name_len, const uint8_t *value, size_t len) {
    char *left = text(name, name_len), *right = left ? text(value, len) : NULL;
    int64_t code = left && right && !setenv(left, right, 1) ? 0 : -(int64_t)errno;
    free(left);
    free(right);
    return code;
}

int64_t pc_cli_user(void) { return geteuid(); }

void pc_cli_exit(uint32_t code) { _exit((int)code); }

int64_t pc_cli_system_folder(uint8_t *out, size_t size) { (void)out; (void)size; return -ENOTSUP; }
