// One system call per entry. Every path operation is relative to an open
// directory, and the caller decides which names and links are allowed.
// Failures are negative errno values.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef O_PATH
#define O_PATH 0
#endif
enum { DIRECTORY, READ, WRITE, CREATE, HANDLE };

// Names arrive counted. A path longer than the kernel's own limit and one
// with an embedded NUL never reach a system call.
#define TEXT(name, bytes, size, nul) \
    char name[PATH_MAX]; \
    if (size >= sizeof(name)) return -(int64_t)ENAMETOOLONG; \
    if (memchr(bytes, 0, size)) return nul; \
    memcpy(name, bytes, size); \
    name[size] = 0
enum { INVALID_NAME = -10003 };

static int64_t result(int64_t value) { return value < 0 ? -(int64_t)errno : value; }

static int mode_flags(uint8_t kind) {
    switch (kind) {
        case DIRECTORY: return O_RDONLY | O_DIRECTORY | O_CLOEXEC;
        case READ: return O_RDONLY | O_CLOEXEC;
        case WRITE: return O_WRONLY | O_CLOEXEC;
        case CREATE: return O_WRONLY | O_CLOEXEC | O_CREAT | O_EXCL;
        default: return O_PATH | O_CLOEXEC;
    }
}

// The caller authorized this path. It may itself resolve through links.
int64_t pc_fs_root(const uint8_t *path, size_t size) {
    TEXT(text, path, size, -(int64_t)EINVAL);
    return result(open(text, mode_flags(DIRECTORY)));
}

int64_t pc_fs_path(int64_t fd, uint8_t *out, size_t cap) {
    char name[64];
    snprintf(name, sizeof(name), "/proc/self/fd/%d", (int)fd);
    ssize_t n = readlink(name, (char *)out, cap);
    return n < 0 ? -(int64_t)errno : (size_t)n == cap ? -(int64_t)ENAMETOOLONG : n;
}

// The kernel confines the complete walk to the directory. Without links the
// same call also refuses every symbolic link.
int64_t pc_fs_resolve(int64_t fd, const uint8_t *path, size_t size, uint8_t kind, uint8_t follow) {
#ifdef SYS_openat2
    // A missing system call takes precedence over an oversized path.
    if (size >= PATH_MAX && syscall(SYS_openat2, -1, "", NULL, 0) < 0 && errno == ENOSYS) return -(int64_t)ENOSYS;
    TEXT(text, path, size, INVALID_NAME);
    struct { uint64_t flags, mode, resolve; } how = {0};
    // O_DIRECTORY with O_NOFOLLOW would report a link as a non-directory.
    how.flags = (uint64_t)mode_flags(kind) | (follow || kind == DIRECTORY ? 0 : O_NOFOLLOW);
    how.resolve = 0x08 | (follow ? 0 : 0x04); // BENEATH and NO_SYMLINKS
    return result(syscall(SYS_openat2, (int)fd, text, &how, sizeof(how)));
#else
    (void)fd; (void)path; (void)size; (void)kind; (void)follow;
    return -(int64_t)ENOSYS;
#endif
}

int64_t pc_fs_open(int64_t fd, const uint8_t *name, size_t size, uint8_t kind) {
    TEXT(text, name, size, INVALID_NAME);
    return result(openat((int)fd, text, mode_flags(kind) | O_NOFOLLOW, 0666));
}

// Zero means the entry is not a link. The O_PATH handle pins what is read.
int64_t pc_fs_link(int64_t fd, const uint8_t *name, size_t size, uint8_t *out, size_t cap) {
    TEXT(text, name, size, INVALID_NAME);
    int link = openat((int)fd, text, mode_flags(HANDLE) | O_NOFOLLOW);
    if (link < 0) return -(int64_t)errno;
    struct stat meta;
    int64_t n = 0;
    if (fstat(link, &meta)) n = -(int64_t)errno;
    else if (S_ISLNK(meta.st_mode)) {
        n = readlinkat(link, "", (char *)out, cap);
        n = n < 0 ? -(int64_t)errno : (size_t)n == cap ? -(int64_t)ENAMETOOLONG : n;
    }
    close(link);
    return n;
}

typedef struct { int64_t kind, size, seconds, nanoseconds; } pc_stat;

static void describe(const struct stat *meta, pc_stat *out) {
    out->kind = S_ISDIR(meta->st_mode) ? 1 : S_ISREG(meta->st_mode) ? 0 : S_ISLNK(meta->st_mode) ? 2 : 3;
    out->size = meta->st_size;
#ifdef __APPLE__
    out->seconds = meta->st_mtimespec.tv_sec;
    out->nanoseconds = meta->st_mtimespec.tv_nsec;
#else
    out->seconds = meta->st_mtim.tv_sec;
    out->nanoseconds = meta->st_mtim.tv_nsec;
#endif
}

int64_t pc_fs_stat(int64_t fd, pc_stat *out) {
    struct stat meta;
    if (fstat((int)fd, &meta)) return -(int64_t)errno;
    describe(&meta, out);
    return 0;
}

int64_t pc_fs_statat(int64_t fd, const uint8_t *name, size_t size, pc_stat *out) {
    TEXT(text, name, size, INVALID_NAME);
    struct stat meta;
    if (fstatat((int)fd, text, &meta, AT_SYMLINK_NOFOLLOW)) return -(int64_t)errno;
    describe(&meta, out);
    return 0;
}

// 0 creates a directory, 1 unlinks an entry, 2 removes an empty directory.
int64_t pc_fs_change(int64_t fd, const uint8_t *name, size_t size, uint8_t change) {
    TEXT(text, name, size, INVALID_NAME);
    if (!change) return result(mkdirat((int)fd, text, 0777));
    return result(unlinkat((int)fd, text, change == 2 ? AT_REMOVEDIR : 0));
}

int64_t pc_fs_rename(int64_t from, const uint8_t *old, size_t old_size, int64_t to, const uint8_t *name,
                     size_t size, uint8_t exclusive) {
    TEXT(source, old, old_size, INVALID_NAME);
    TEXT(target, name, size, INVALID_NAME);
    if (!exclusive) return result(renameat((int)from, source, (int)to, target));
#ifdef SYS_renameat2
    return result(syscall(SYS_renameat2, (int)from, source, (int)to, target, 1)); // RENAME_NOREPLACE
#else
    return -(int64_t)ENOSYS;
#endif
}

// Reopening "." gives each listing its own position.
int64_t pc_fs_list(int64_t fd) {
    int copy = openat((int)fd, ".", mode_flags(DIRECTORY));
    if (copy < 0) return -(int64_t)errno;
    DIR *dir = fdopendir(copy);
    if (!dir) { int error = errno; close(copy); return -error; }
    return (int64_t)(intptr_t)dir;
}

int64_t pc_fs_next(DIR *dir, uint8_t *kind, uint8_t *out, size_t cap) {
    errno = 0;
    struct dirent *entry = readdir(dir);
    if (!entry) return -(int64_t)errno;
    size_t size = strlen(entry->d_name);
    if (size > cap) return -(int64_t)ENAMETOOLONG;
    memcpy(out, entry->d_name, size);
    *kind = entry->d_type == DT_DIR ? 1 : entry->d_type == DT_REG ? 0 : entry->d_type == DT_LNK ? 2 : 3;
    return (int64_t)size;
}

void pc_fs_unlist(DIR *dir) { closedir(dir); }

int64_t pc_fs_read(int64_t fd, uint8_t *out, size_t size) {
    ssize_t n;
    do { n = read((int)fd, out, size); } while (n < 0 && errno == EINTR);
    return result(n);
}

int64_t pc_fs_write(int64_t fd, const uint8_t *data, size_t size) {
    while (size) {
        ssize_t n = write((int)fd, data, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return n ? -(int64_t)errno : -(int64_t)EIO;
        data += n;
        size -= (size_t)n;
    }
    return 0;
}

int64_t pc_fs_truncate(int64_t fd, uint64_t size) {
    int n;
    do { n = ftruncate((int)fd, (off_t)size); } while (n && errno == EINTR);
    return result(n);
}

int64_t pc_fs_dup(int64_t fd) { return result(fcntl((int)fd, F_DUPFD_CLOEXEC, 0)); }
void pc_fs_close(int64_t fd) { if (fd >= 0) close((int)fd); }

int64_t pc_fs_error(int32_t code, uint8_t *out, size_t cap) {
    // strerror_r differs between glibc and musl. strerror is thread-safe in both.
    const char *text = strerror(code);
    size_t size = strnlen(text, cap);
    memcpy(out, text, size);
    return (int64_t)size;
}

void pc_fs_exit(int32_t status) { _exit(status); }
