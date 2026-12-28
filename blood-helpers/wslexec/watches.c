// Folder watches and the lookups that decide what to watch. Every path
// argument ends with a NUL that its size includes.
#include "kernel.h"
#include <dirent.h>
#include <sys/inotify.h>
#include <sys/stat.h>

int64_t pc_wx_watches(void) { return pc_result(inotify_init1(IN_NONBLOCK | IN_CLOEXEC)); }

// Opens and reads are not changes, so asking for them would only wake the
// process for every file a build reads.
int64_t pc_wx_watch(int64_t watches, const uint8_t *path, size_t size) {
    (void)size;
    return pc_result(inotify_add_watch((int)watches, (const char *)path, IN_ONLYDIR | IN_DONT_FOLLOW | IN_CREATE | IN_DELETE |
        IN_MODIFY | IN_ATTRIB | IN_MOVE | IN_DELETE_SELF | IN_MOVE_SELF));
}

void pc_wx_unwatch(int64_t watches, int32_t watch) { inotify_rm_watch((int)watches, watch); }

// 1 is a regular file, 2 a folder, 3 anything else.
int64_t pc_wx_kind(const uint8_t *path, size_t size, uint8_t follow) {
    (void)size;
    struct stat info;
    if (follow ? stat((const char *)path, &info) : lstat((const char *)path, &info)) return -(int64_t)errno;
    return S_ISREG(info.st_mode) ? 1 : S_ISDIR(info.st_mode) ? 2 : 3;
}

// The names of the folders directly below, each with its NUL. The result is
// the size of the whole list, which can exceed what fitted.
int64_t pc_wx_folders(const uint8_t *path, size_t size, uint8_t *out, size_t cap) {
    (void)size;
    DIR *dir = opendir((const char *)path);
    if (!dir) return -(int64_t)errno;
    size_t used = 0;
    for (struct dirent *entry; (entry = readdir(dir));) {
        const char *name = entry->d_name;
        if (name[0] == '.' && (!name[1] || (name[1] == '.' && !name[2]))) continue;
        if (entry->d_type == DT_UNKNOWN) {
            struct stat info;
            if (fstatat(dirfd(dir), name, &info, AT_SYMLINK_NOFOLLOW) || !S_ISDIR(info.st_mode)) continue;
        } else if (entry->d_type != DT_DIR) continue;
        size_t length = strlen(name) + 1;
        if (used + length <= cap) memcpy(out + used, name, length);
        used += length;
    }
    closedir(dir);
    return (int64_t)used;
}

int64_t pc_wx_resolve(const uint8_t *path, size_t size, uint8_t *out, size_t cap) {
    (void)size;
    char *found = realpath((const char *)path, NULL);
    if (!found) return -(int64_t)errno;
    size_t length = strlen(found);
    if (length <= cap) memcpy(out, found, length);
    free(found);
    return length <= cap ? (int64_t)length : -(int64_t)ENAMETOOLONG;
}

// A regular file that fits, never through a link and never waiting for a
// special file.
int64_t pc_wx_small_file(const uint8_t *path, size_t size, uint8_t *out, size_t cap) {
    (void)size;
    int fd = open((const char *)path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return -(int64_t)errno;
    struct stat info;
    size_t used = 0;
    int64_t result = -(int64_t)EINVAL;
    if (!fstat(fd, &info) && S_ISREG(info.st_mode) && info.st_size <= (off_t)cap) {
        for (;;) {
            uint8_t extra;
            ssize_t n = used < cap ? read(fd, out + used, cap - used) : read(fd, &extra, 1);
            if (n < 0 && errno == EINTR) continue;
            if (n == 0) result = (int64_t)used;
            if (n <= 0 || used == cap) break;
            used += (size_t)n;
        }
    }
    close(fd);
    return result;
}
