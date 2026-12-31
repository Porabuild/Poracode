#include "../../desktop.h"
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>

// Reads and writes are serialized by the operation lock. Bind a future
// write to the same parent and regular file that Blood just validated.
static const char name[] = "locked-use.json";
static struct stat parent, file;
static bool missing;
static bool checked;

static bool unchanged(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

int64_t pc_cu_pause_read(uint8_t *bytes, size_t cap) {
    checked = missing = false;
    const char *path = cu_directory();
    if (!path) return -1;
    int dir = open(*path ? path : ".", O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (dir < 0) return errno == ENOENT ? -1 : -2;
    if (fstat(dir, &parent)) {
        close(dir);
        return -2;
    }
    int fd = openat(dir, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    missing = fd < 0 && errno == ENOENT;
    close(dir);
    if (fd < 0) {
        checked = missing;
        return missing ? -1 : -2;
    }
    if (fstat(fd, &file) || !S_ISREG(file.st_mode) || file.st_size < 0 || (uint64_t)file.st_size > cap) {
        close(fd);
        return -2;
    }
    size_t read_count = 0;
    while (read_count < (size_t)file.st_size) {
        ssize_t n = read(fd, bytes + read_count, (size_t)file.st_size - read_count);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            close(fd);
            return -2;
        }
        read_count += (size_t)n;
    }
    close(fd);
    checked = true;
    return (int64_t)read_count;
}

static bool current(int dir) {
    struct stat s;
    if (fstatat(dir, name, &s, AT_SYMLINK_NOFOLLOW)) return missing && errno == ENOENT;
    return !missing && unchanged(&s, &file) && S_ISREG(s.st_mode) && s.st_size == file.st_size &&
           s.st_mtimespec.tv_sec == file.st_mtimespec.tv_sec &&
           s.st_mtimespec.tv_nsec == file.st_mtimespec.tv_nsec;
}

int32_t pc_cu_pause_write(const uint8_t *bytes, size_t size) {
    if (!checked || !cu_directory()) return 0;
    checked = false;
    int dir = open(*cu_directory() ? cu_directory() : ".", O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (dir < 0) return 0;
    struct stat now;
    bool ok = false;
    if (fstat(dir, &now) || !unchanged(&parent, &now) || !current(dir)) goto done;
    if (!size) {
        ok = missing || !unlinkat(dir, name, 0);
        goto done;
    }
    char temp[80];
    snprintf(temp, sizeof(temp), ".locked-use.%d.%08x.tmp", getpid(), arc4random());
    int fd = openat(dir, temp, O_WRONLY | O_CLOEXEC | O_EXCL | O_CREAT | O_NOFOLLOW, 0600);
    if (fd < 0) goto done;
    size_t offset = 0;
    while (offset < size) {
        ssize_t n = write(fd, bytes + offset, size - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        offset += (size_t)n;
    }
    ok = offset == size && !fsync(fd);
    if (close(fd)) ok = false;
    if (ok && current(dir)) {
        ok = missing ? !renameatx_np(dir, temp, dir, name, RENAME_EXCL) : !renameat(dir, temp, dir, name);
    } else
        ok = false;
    if (!ok) unlinkat(dir, temp, 0);
done:
    if (ok) (void)fsync(dir);
    close(dir);
    return ok;
}
