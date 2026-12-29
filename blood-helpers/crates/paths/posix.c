// Directory-relative primitives, shared by Darwin and Linux. A component
// passed to a mutator is always a single name, even during recursive removal.
#define _GNU_SOURCE
#include "native.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/syscall.h>
#include <stdatomic.h>
#endif

#define TEXT(name, bytes, size) \
    char name[PATH_MAX]; \
    if ((size) >= sizeof(name)) return -ENAMETOOLONG; \
    if (!(size) || memchr((bytes), 0, (size))) return PC_INVALID; \
    memcpy(name, (bytes), (size)); \
    name[size] = 0

#define COMPONENT(name, bytes, size) \
    TEXT(name, bytes, size); \
    if (strchr(name, '/') || !strcmp(name, ".") || !strcmp(name, "..")) return PC_INVALID

static int64_t result(int64_t n) { return n < 0 ? -errno : n; }

static int flags(uint8_t kind) {
    // Don't wait indefinitely for a FIFO in an untrusted tree.
    switch (kind) {
        case PC_DIRECTORY: case PC_ENTER: return O_RDONLY | O_DIRECTORY | O_CLOEXEC;
        case PC_READ: return O_RDONLY | O_CLOEXEC | O_NONBLOCK;
        case PC_WRITE: return O_WRONLY | O_CLOEXEC | O_NONBLOCK;
        default: return O_WRONLY | O_CLOEXEC | O_CREAT | O_EXCL;
    }
}

static int64_t checked(int fd, uint8_t kind) {
    if (fd < 0) {
        if (kind != PC_CREATE) {
            if (errno == EXDEV) return PC_ESCAPE;
            if (errno == ELOOP) return PC_REPARSE;
            if (errno == ENOTDIR) return PC_WRONG_KIND;
        }
        return -errno;
    }
    if (kind == PC_READ || kind == PC_WRITE) {
        struct stat st;
        int64_t error = fstat(fd, &st) ? -errno : S_ISREG(st.st_mode) ? 0 : PC_WRONG_KIND;
        if (error) { close(fd); return error; }
    }
    return fd;
}

int64_t pc_path_root(const uint8_t *path, size_t size) {
    if (!size) return -ENOENT;
    TEXT(text, path, size);
    return result(open(text, flags(PC_DIRECTORY)));
}

int64_t pc_path_real(int64_t fd, uint8_t *out, size_t cap) {
#ifdef __APPLE__
    char name[PATH_MAX];
    if (fcntl((int)fd, F_GETPATH, name) < 0) return -errno;
    size_t n = strnlen(name, sizeof(name));
    if (n >= sizeof(name) || n > cap) return -ENAMETOOLONG;
    memcpy(out, name, n);
    return (int64_t)n;
#else
    char name[64];
    snprintf(name, sizeof(name), "/proc/self/fd/%d", (int)fd);
    ssize_t n = readlink(name, (char *)out, cap);
    return n < 0 ? -errno : (size_t)n == cap ? -ENAMETOOLONG : n;
#endif
}

int64_t pc_path_dup(int64_t fd) { return result(fcntl((int)fd, F_DUPFD_CLOEXEC, 0)); }
void pc_path_close(int64_t fd) { if (fd >= 0) close((int)fd); }

int64_t pc_path_resolve(int64_t fd, const uint8_t *path, size_t size, uint8_t kind, uint8_t follow) {
#ifdef SYS_openat2
    static atomic_int missing;
    if (atomic_load_explicit(&missing, memory_order_relaxed)) return PC_UNSUPPORTED;
    TEXT(text, path, size);
    struct { uint64_t flags, mode, resolve; } how = {0};
    how.flags = (uint64_t)flags(kind) | (follow || kind == PC_DIRECTORY ? 0 : O_NOFOLLOW);
    how.resolve = 0x08 | (follow ? 0 : 0x04); // RESOLVE_BENEATH and RESOLVE_NO_SYMLINKS
    int opened = (int)syscall(SYS_openat2, (int)fd, text, &how, sizeof(how));
    if (opened < 0 && errno == ENOSYS) {
        atomic_store_explicit(&missing, 1, memory_order_relaxed);
        // The first follow attempt exposes ENOSYS. Subsequent attempts
        // refuse the policy immediately. Reject walks always fall back.
        return follow ? -ENOSYS : PC_UNSUPPORTED;
    }
    return checked(opened, kind);
#else
    (void)fd; (void)path; (void)size; (void)kind; (void)follow;
    return PC_UNSUPPORTED;
#endif
}

int64_t pc_path_open(int64_t fd, const uint8_t *name, size_t size, uint8_t kind) {
    COMPONENT(text, name, size);
    int opened = openat((int)fd, text, flags(kind) | O_NOFOLLOW, 0666);
    // Recursive mkdir interprets ENOTDIR directly. Other walks inspect
    // the entry only to distinguish a rejected link from a non-directory.
    if (opened < 0 && errno == ENOTDIR && kind != PC_CREATE && kind != PC_ENTER) {
        struct stat meta;
        // Classify Darwin's O_NOFOLLOW plus O_DIRECTORY error. Do not retry.
        if (!fstatat((int)fd, text, &meta, AT_SYMLINK_NOFOLLOW) && S_ISLNK(meta.st_mode)) return PC_REPARSE;
        return PC_WRONG_KIND;
    }
    return checked(opened, kind);
}

// A regular entry returns zero. Opening it afterwards is always no-follow.
int64_t pc_path_link(int64_t fd, const uint8_t *name, size_t size, uint8_t *absolute,
                     size_t labels, uint8_t *out, size_t cap) {
    if (labels != 1) return PC_INVALID;
    COMPONENT(text, name, size);
#ifdef __APPLE__
    ssize_t n = readlinkat((int)fd, text, (char *)out, cap);
    if (n < 0) return errno == EINVAL ? 0 : -errno;
#else
    int link = openat((int)fd, text, O_PATH | O_CLOEXEC | O_NOFOLLOW);
    if (link < 0) return -errno;
    struct stat meta;
    if (fstat(link, &meta)) { int code = errno; close(link); return -code; }
    if (!S_ISLNK(meta.st_mode)) { close(link); return 0; }
    ssize_t n = readlinkat(link, "", (char *)out, cap);
    int code = errno;
    close(link);
    if (n < 0) return -code;
#endif
    if (!n || (size_t)n == cap) return -ENAMETOOLONG;
    *absolute = out[0] == '/';
    return n;
}

static void describe(const struct stat *meta, pc_path_info *out) {
    out->kind = S_ISDIR(meta->st_mode) ? 1 : S_ISREG(meta->st_mode) ? 0 : S_ISLNK(meta->st_mode) ? 2 : 3;
    out->size = (uint64_t)meta->st_size;
    out->mode = meta->st_mode;
    out->device = (uint64_t)meta->st_dev;
    out->inode = meta->st_ino;
#ifdef __APPLE__
    out->seconds = meta->st_mtimespec.tv_sec;
    out->nanoseconds = meta->st_mtimespec.tv_nsec;
#else
    out->seconds = meta->st_mtim.tv_sec;
    out->nanoseconds = meta->st_mtim.tv_nsec;
#endif
}

int64_t pc_path_stat(int64_t fd, pc_path_info *out) {
    struct stat meta;
    if (fstat((int)fd, &meta)) return -errno;
    describe(&meta, out);
    return 0;
}

int64_t pc_path_statat(int64_t fd, const uint8_t *name, size_t size, pc_path_info *out) {
    COMPONENT(text, name, size);
    struct stat meta;
    if (fstatat((int)fd, text, &meta, AT_SYMLINK_NOFOLLOW)) return -errno;
    describe(&meta, out);
    return 0;
}

int64_t pc_path_change(int64_t fd, const uint8_t *name, size_t size, uint8_t action) {
    COMPONENT(text, name, size);
    if (!action) return result(mkdirat((int)fd, text, 0777));
    return result(unlinkat((int)fd, text, action == 2 ? AT_REMOVEDIR : 0));
}

int64_t pc_path_rename(int64_t from, const uint8_t *old, size_t old_size, int64_t to,
                       const uint8_t *name, size_t size, uint8_t exclusive) {
    COMPONENT(source, old, old_size);
    COMPONENT(target, name, size);
    if (!exclusive) return result(renameat((int)from, source, (int)to, target));
#ifdef __APPLE__
    return result(renameatx_np((int)from, source, (int)to, target, RENAME_EXCL));
#elif defined(SYS_renameat2)
    return result(syscall(SYS_renameat2, (int)from, source, (int)to, target, 1)); // RENAME_NOREPLACE
#else
    return -ENOSYS;
#endif
}

int64_t pc_path_list(int64_t fd) {
    int copy = openat((int)fd, ".", flags(PC_DIRECTORY));
    if (copy < 0) return -errno;
    DIR *dir = fdopendir(copy);
    if (!dir) { int error = errno; close(copy); return -error; }
    return (int64_t)(intptr_t)dir;
}

int64_t pc_path_next(int64_t handle, uint8_t *kind, size_t labels, uint8_t *out, size_t cap) {
    if (labels != 1) return PC_INVALID;
    DIR *dir = (DIR *)(intptr_t)handle;
    errno = 0;
    struct dirent *entry = readdir(dir);
    if (!entry) return -errno;
    size_t size = strlen(entry->d_name);
    if (size > cap) return -ENAMETOOLONG;
    memcpy(out, entry->d_name, size);
    *kind = entry->d_type == DT_DIR ? 1 : entry->d_type == DT_REG ? 0 : entry->d_type == DT_LNK ? 2 : 3;
    if (entry->d_type == DT_UNKNOWN) {
        struct stat st;
        if (fstatat(dirfd(dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW)) return -errno;
        *kind = S_ISDIR(st.st_mode) ? 1 : S_ISREG(st.st_mode) ? 0 : S_ISLNK(st.st_mode) ? 2 : 3;
    }
    return (int64_t)size;
}

void pc_path_unlist(int64_t handle) { closedir((DIR *)(intptr_t)handle); }

int64_t pc_path_read(int64_t fd, uint8_t *out, size_t size) {
    ssize_t n;
    do { n = read((int)fd, out, size); } while (n < 0 && errno == EINTR);
    return result(n);
}

int64_t pc_path_write(int64_t fd, const uint8_t *data, size_t size) {
    while (size) {
        ssize_t n = write((int)fd, data, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return n ? -errno : -EIO;
        data += n;
        size -= (size_t)n;
    }
    return 0;
}

int64_t pc_path_truncate(int64_t fd, uint64_t size) {
    if (size > INT64_MAX) return -EINVAL;
    int n;
    do { n = ftruncate((int)fd, (off_t)size); } while (n && errno == EINTR);
    return result(n);
}
