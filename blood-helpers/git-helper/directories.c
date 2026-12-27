// File-system enumeration uses live directory handles. Never validate a
// string and then reopen it by path to enumerate an attacker-swappable link.
#ifdef _WIN32
// Match the static CRT selected for packaged builds by windows_release.py.
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>

typedef struct {
    HANDLE handle;
    wchar_t *path;
    FILE_ID_BOTH_DIR_INFO *next;
    unsigned char data[65536];
} pc_directory;

static wchar_t *wide_name(const char *s) {
    int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    if (!length) return NULL;
    wchar_t *wide = calloc(length, sizeof(*wide));
    if (wide && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, wide, length)) {
        free(wide);
        return NULL;
    }
    return wide;
}

static wchar_t *physical(HANDLE fd) {
    DWORD n = GetFinalPathNameByHandleW(fd, NULL, 0, FILE_NAME_NORMALIZED);
    if (!n || n > 32768) return NULL;
    wchar_t *path = calloc(n + 1, sizeof(*path));
    if (!path) return NULL;
    DWORD length = GetFinalPathNameByHandleW(fd, path, n + 1, FILE_NAME_NORMALIZED);
    if (!length || length > n) { free(path); return NULL; }
    return path;
}

int64_t pc_dir_open(pc_directory *root, pc_directory *parent, const char *name) {
    wchar_t *input = wide_name(name);
    if (!input) return -87;
    if (parent) {
        size_t len = wcslen(parent->path) + wcslen(input) + 2;
        wchar_t *joined = calloc(len, sizeof(wchar_t));
        if (!joined) { free(input); return -8; }
        wcscpy_s(joined, len, parent->path);
        wcscat_s(joined, len, L"\\");
        wcscat_s(joined, len, input);
        free(input);
        input = joined;
    }
    HANDLE fd = CreateFileW(input, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS, NULL);
    DWORD code = GetLastError();
    free(input);
    if (fd == INVALID_HANDLE_VALUE) return -(int64_t)code;
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(fd, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
        CloseHandle(fd);
        return -267;
    }
    wchar_t *path = physical(fd);
    if (!path) { CloseHandle(fd); return -5; }
    if (root) {
        size_t n = wcslen(root->path);
        if (!n || wcsncmp(root->path, path, n) != 0 ||
            (path[n] && path[n] != L'\\' && root->path[n - 1] != L'\\')) {
            CloseHandle(fd);
            free(path);
            return -10001;
        }
    }
    pc_directory *handle = calloc(1, sizeof(*handle));
    if (!handle) { CloseHandle(fd); free(path); return -8; }
    handle->handle = fd;
    handle->path = path;
    return (int64_t)(intptr_t)handle;
}

int64_t pc_dir_next(pc_directory *handle, uint8_t *kind, uint8_t *out, size_t cap) {
    for (;;) {
        if (!handle->next) {
            if (!GetFileInformationByHandleEx(handle->handle, FileIdBothDirectoryInfo, handle->data, sizeof(handle->data))) {
                DWORD code = GetLastError();
                return code == ERROR_NO_MORE_FILES ? 0 : -(int64_t)code;
            }
            handle->next = (FILE_ID_BOTH_DIR_INFO *)handle->data;
        }
        FILE_ID_BOTH_DIR_INFO *entry = handle->next;
        handle->next = entry->NextEntryOffset ? (FILE_ID_BOTH_DIR_INFO *)((uint8_t *)entry + entry->NextEntryOffset) : NULL;
        int n = (int)(entry->FileNameLength / sizeof(wchar_t));
        if ((n == 1 && entry->FileName[0] == L'.') || (n == 2 && entry->FileName[0] == L'.' && entry->FileName[1] == L'.')) continue;
        *kind = (entry->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ? 2 :
                (entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? 1 : 0;
        int written = WideCharToMultiByte(CP_UTF8, 0, entry->FileName, n, (char *)out, (int)cap, NULL, NULL);
        return written > 0 ? written : -87;
    }
}

void pc_dir_close(pc_directory *handle) {
    CloseHandle(handle->handle);
    free(handle->path);
    free(handle);
}

uint32_t pc_drive_mask(void) { return GetLogicalDrives(); }
#else
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/stat.h>

// Check the directory actually opened, including its device, before allowing
// any entries out. A rename, a symlink loop, or an inaccessible parent fails
// closed. The root descriptor remains pinned for the entire walk.
static int under_root(DIR *root, int fd) {
    struct stat expected, here, parent;
    if (fstat(dirfd(root), &expected) || fstat(fd, &here)) return 0;
    int cursor = fd;
    int allowed = 0;
    for (unsigned depth = 0; depth < 4096; ++depth) {
        if (here.st_dev == expected.st_dev && here.st_ino == expected.st_ino) {
            allowed = 1;
            break;
        }
        int ancestor = openat(cursor, "..", O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW);
        if (ancestor < 0) break;
        if (cursor != fd) close(cursor);
        cursor = ancestor;
        if (fstat(cursor, &parent)) break;
        if (here.st_dev == parent.st_dev && here.st_ino == parent.st_ino) break;
        here = parent;
    }
    if (cursor != fd) close(cursor);
    return allowed;
}

int64_t pc_dir_open(DIR *root, DIR *parent, const char *name) {
    int flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC;
    int fd;
    if (!parent) {
        fd = open(name, flags);
    } else {
        if (!*name || strchr(name, '/') || !strcmp(name, "..") || !strcmp(name, ".")) return -EINVAL;
        fd = openat(dirfd(parent), name, flags | O_NOFOLLOW);
        if (fd < 0 && (errno == ELOOP || errno == ENOTDIR)) {
            struct stat meta;
            if (fstatat(dirfd(parent), name, &meta, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(meta.st_mode)) {
                fd = openat(dirfd(parent), name, flags);
                if (fd >= 0 && root && !under_root(root, fd)) { close(fd); return -10001; }
            }
        }
    }
    if (fd < 0) return errno == ELOOP ? -10002 : -(int64_t)errno;
    DIR *dir = fdopendir(fd);
    if (!dir) { int error = errno; close(fd); return -error; }
    return (int64_t)(intptr_t)dir;
}

int64_t pc_dir_next(DIR *dir, uint8_t *kind, uint8_t *out, size_t cap) {
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (!entry) return -(int64_t)errno;
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        size_t len = strlen(entry->d_name);
        if (len > cap) return -ENAMETOOLONG;
        memcpy(out, entry->d_name, len);
        *kind = entry->d_type == DT_LNK ? 2 : entry->d_type == DT_DIR ? 1 : 0;
        if (entry->d_type == DT_UNKNOWN) {
            struct stat meta;
            if (fstatat(dirfd(dir), entry->d_name, &meta, AT_SYMLINK_NOFOLLOW) == 0)
                *kind = S_ISLNK(meta.st_mode) ? 2 : S_ISDIR(meta.st_mode) ? 1 : 0;
        }
        return (int64_t)len;
    }
}

void pc_dir_close(DIR *dir) { closedir(dir); }
uint32_t pc_drive_mask(void) { return 0; }
#endif
