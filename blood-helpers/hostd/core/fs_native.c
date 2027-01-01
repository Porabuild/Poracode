// Cross-platform safe filesystem primitives for Wave 4 poracode-hostd.
// All functions are stateless OS syscalls safe to call from concurrent workers.
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <stdlib.h>

static void write_u64_le(uint8_t *p, uint64_t v) {
    for (int i = 0; i < 8; ++i) p[i] = (uint8_t)((v >> (i * 8)) & 0xffu);
}

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <accctrl.h>
#include <aclapi.h>

static int utf8_to_wide(const uint8_t *s, size_t len, wchar_t *out, int cap) {
    if (len == 0) { if (cap > 0) out[0] = 0; return 0; }
    if (!s || memchr(s, 0, len) != NULL) return -1;
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)s, (int)len, out, cap - 1);
    if (n <= 0) return -1;
    out[n] = 0;
    return n;
}

static int64_t wide_to_utf8(const wchar_t *w, int wlen, uint8_t *out, size_t cap) {
    int n = WideCharToMultiByte(CP_UTF8, 0, w, wlen, NULL, 0, NULL, NULL);
    if (n <= 0 || (size_t)n > cap) return -1;
    WideCharToMultiByte(CP_UTF8, 0, w, wlen, (char *)out, (int)cap, NULL, NULL);
    return (int64_t)n;
}

static uint64_t filetime_to_unix_ns(FILETIME ft) {
    uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
    const uint64_t EPOCH_DIFF = 116444736000000000ULL;
    if (t <= EPOCH_DIFF) return 0;
    return (t - EPOCH_DIFF) * 100ULL;
}

static int fill_stat_from_handle(HANDLE h, uint8_t *out56) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(h, &info)) return -1;
    uint64_t kind = 4;
    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) kind = 3;
    else if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) kind = 2;
    else kind = 1;
    uint64_t size = ((uint64_t)info.nFileSizeHigh << 32) | (uint64_t)info.nFileSizeLow;
    uint64_t dev = (uint64_t)info.dwVolumeSerialNumber;
    uint64_t ino = ((uint64_t)info.nFileIndexHigh << 32) | (uint64_t)info.nFileIndexLow;
    uint64_t nlink = (uint64_t)info.nNumberOfLinks;
    uint64_t mtime_ns = filetime_to_unix_ns(info.ftLastWriteTime);
    write_u64_le(out56 + 0, kind);
    write_u64_le(out56 + 8, size);
    write_u64_le(out56 + 16, dev);
    write_u64_le(out56 + 24, ino);
    write_u64_le(out56 + 32, nlink);
    write_u64_le(out56 + 40, mtime_ns);
    write_u64_le(out56 + 48, 0);
    return 1;
}

static wchar_t *normalized_final_path(HANDLE h, const wchar_t *requested, wchar_t *buf) {
    DWORD n = GetFinalPathNameByHandleW(h, buf, 4096, FILE_NAME_NORMALIZED);
    if (!n || n >= 4096) return NULL;
    if (wcsncmp(requested, L"\\\\?\\", 4) == 0) return buf;
    if (wcsncmp(buf, L"\\\\?\\UNC\\", 8) == 0) {
        buf[6] = L'\\';
        return buf + 6;
    }
    return wcsncmp(buf, L"\\\\?\\", 4) == 0 ? buf + 4 : buf;
}

int64_t pc_hd_fs_canonicalize(const uint8_t *path, size_t path_len, uint8_t *out, size_t out_cap) {
    if (!path || path_len == 0 || path_len > 4095) return -1;
    wchar_t wpath[4096];
    if (utf8_to_wide(path, path_len, wpath, 4096) < 0) return -1;
    HANDLE h = CreateFileW(wpath, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (h == INVALID_HANDLE_VALUE) return -1;
    wchar_t buf[4096];
    wchar_t *actual = normalized_final_path(h, wpath, buf);
    CloseHandle(h);
    return actual ? wide_to_utf8(actual, (int)wcslen(actual), out, out_cap) : -1;
}

int32_t pc_hd_fs_stat(const uint8_t *path, size_t path_len, uint8_t follow, uint8_t *out56, size_t out_cap) {
    if (!path || path_len == 0 || path_len > 4095 || !out56 || out_cap < 56) return -1;
    wchar_t wpath[4096];
    if (utf8_to_wide(path, path_len, wpath, 4096) < 0) return -1;
    DWORD flags = FILE_FLAG_BACKUP_SEMANTICS;
    if (!follow) flags |= FILE_FLAG_OPEN_REPARSE_POINT;
    HANDLE h = CreateFileW(wpath, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, flags, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return 0;
        return -1;
    }
    int rc = fill_stat_from_handle(h, out56);
    CloseHandle(h);
    return rc;
}

static int build_owner_only_dacl(ACL **out_dacl, uint8_t is_dir);

static HANDLE win_create_private_handle(const wchar_t *wpath, DWORD access, DWORD share, DWORD disp, DWORD flags) {
    if (!wpath) return INVALID_HANDLE_VALUE;
    ACL *dacl = NULL;
    if (build_owner_only_dacl(&dacl, 0) != 1) return INVALID_HANDLE_VALUE;
    SECURITY_DESCRIPTOR sd;
    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    HANDLE h = INVALID_HANDLE_VALUE;
    if (InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION) &&
        SetSecurityDescriptorDacl(&sd, TRUE, dacl, FALSE) &&
        SetSecurityDescriptorControl(&sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED)) {
        sa.nLength = sizeof(sa);
        sa.lpSecurityDescriptor = &sd;
        sa.bInheritHandle = FALSE;
        h = CreateFileW(wpath, access, share, &sa, disp, flags, NULL);
    }
    LocalFree(dacl);
    return h;
}

int64_t pc_hd_fs_open_nofollow(const uint8_t *path, size_t path_len, uint32_t flags) {
    if (!path || path_len == 0 || path_len > 4095) return -1;
    wchar_t wpath[4096];
    if (utf8_to_wide(path, path_len, wpath, 4096) < 0) return -1;
    DWORD access = 0;
    if (flags & 4u) access |= GENERIC_READ;
    if (flags & 1u) access |= GENERIC_WRITE;
    if (access == 0) access = GENERIC_READ;
    if ((flags & 10u) == 10u) access |= DELETE;
    DWORD disp = (flags & 2u) ? CREATE_NEW : OPEN_EXISTING;
    DWORD cflags = FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT;
    DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    HANDLE h = (flags & 2u)
        ? win_create_private_handle(wpath, access, share, disp, cflags)
        : CreateFileW(wpath, access, share, NULL, disp, cflags, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        if (err == ERROR_FILE_EXISTS || err == ERROR_ALREADY_EXISTS) return -2;
        return -1;
    }
    BY_HANDLE_FILE_INFORMATION info;
    wchar_t buf[4096];
    wchar_t *actual = (flags & 8u) ? normalized_final_path(h, wpath, buf) : wpath;
    if (!actual || wcscmp(actual, wpath) != 0 || !GetFileInformationByHandle(h, &info) ||
        (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
        // Remove only the new object referenced by this handle, even if
        // another process retargeted a junction after CreateFileW.
        if ((flags & 10u) == 10u) {
            FILE_DISPOSITION_INFO disposition = { TRUE };
            SetFileInformationByHandle(h, FileDispositionInfo, &disposition, sizeof(disposition));
        }
        CloseHandle(h);
        return -1;
    }
    return (int64_t)(intptr_t)h;
}

int32_t pc_hd_fs_fstat(int64_t fd, uint8_t *out56, size_t out_cap) {
    if (fd <= 0 || !out56 || out_cap < 56) return -1;
    return fill_stat_from_handle((HANDLE)(intptr_t)fd, out56);
}

int64_t pc_hd_fs_pread(int64_t fd, uint64_t offset, uint8_t *buf, size_t len) {
    if (fd <= 0) return -1;
    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    ov.Offset = (DWORD)(offset & 0xffffffffu);
    ov.OffsetHigh = (DWORD)(offset >> 32);
    DWORD got = 0;
    DWORD want = len > 0x7fffffffu ? 0x7fffffffu : (DWORD)len;
    if (!ReadFile((HANDLE)(intptr_t)fd, buf, want, &got, &ov)) {
        if (GetLastError() == ERROR_HANDLE_EOF) return 0;
        return -1;
    }
    return (int64_t)got;
}

int64_t pc_hd_fs_pwrite(int64_t fd, uint64_t offset, const uint8_t *buf, size_t len) {
    if (fd <= 0) return -1;
    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    ov.Offset = (DWORD)(offset & 0xffffffffu);
    ov.OffsetHigh = (DWORD)(offset >> 32);
    DWORD put = 0;
    DWORD want = len > 0x7fffffffu ? 0x7fffffffu : (DWORD)len;
    if (!WriteFile((HANDLE)(intptr_t)fd, buf, want, &put, &ov)) return -1;
    return (int64_t)put;
}

int32_t pc_hd_fs_ftruncate(int64_t fd, uint64_t size) {
    if (fd <= 0) return -1;
    LARGE_INTEGER pos;
    pos.QuadPart = (LONGLONG)size;
    if (!SetFilePointerEx((HANDLE)(intptr_t)fd, pos, NULL, FILE_BEGIN)) return -1;
    return SetEndOfFile((HANDLE)(intptr_t)fd) ? 1 : -1;
}

int32_t pc_hd_fs_fsync(int64_t fd) {
    if (fd <= 0) return -1;
    return FlushFileBuffers((HANDLE)(intptr_t)fd) ? 1 : -1;
}

int32_t pc_hd_fs_close(int64_t fd) {
    if (fd <= 0) return -1;
    return CloseHandle((HANDLE)(intptr_t)fd) ? 1 : -1;
}

int32_t pc_hd_fs_hardlink(const uint8_t *src, size_t src_len, const uint8_t *dst, size_t dst_len) {
    if (!src || !dst || src_len == 0 || dst_len == 0 || src_len > 4095 || dst_len > 4095) return -1;
    wchar_t ws[4096], wd[4096];
    if (utf8_to_wide(src, src_len, ws, 4096) < 0 || utf8_to_wide(dst, dst_len, wd, 4096) < 0) return -1;
    if (CreateHardLinkW(wd, ws, NULL)) return 1;
    DWORD err = GetLastError();
    if (err == ERROR_ALREADY_EXISTS || err == ERROR_FILE_EXISTS) return 0;
    return -1;
}

static int build_owner_only_dacl(ACL **out_dacl, uint8_t is_dir) {
    *out_dacl = NULL;
    HANDLE token = NULL;
    union { TOKEN_USER user; uint8_t room[256]; } owner;
    DWORD count = 0;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) ||
        !GetTokenInformation(token, TokenUser, &owner, sizeof(owner), &count)) {
        if (token) CloseHandle(token);
        return -1;
    }
    EXPLICIT_ACCESSW entry;
    memset(&entry, 0, sizeof(entry));
    entry.grfAccessPermissions = FILE_ALL_ACCESS;
    entry.grfAccessMode = SET_ACCESS;
    entry.grfInheritance = is_dir ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
    entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    entry.Trustee.TrusteeType = TRUSTEE_IS_USER;
    entry.Trustee.ptstrName = (LPWSTR)owner.user.User.Sid;
    DWORD code = SetEntriesInAclW(1, &entry, NULL, out_dacl);
    CloseHandle(token);
    if (code != ERROR_SUCCESS || !*out_dacl) {
        if (*out_dacl) { LocalFree(*out_dacl); *out_dacl = NULL; }
        return -1;
    }
    return 1;
}

int32_t pc_hd_os_write_private(const uint8_t *path, size_t path_len, const uint8_t *data, size_t data_len) {
    if (!path || path_len == 0 || path_len > 4095 || (data_len > 0 && !data)) return -1;
    wchar_t wpath[4096];
    if (utf8_to_wide(path, path_len, wpath, 4096) < 0) return -1;
    HANDLE h = win_create_private_handle(
        wpath, GENERIC_WRITE, 0, CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT
    );
    if (h == INVALID_HANDLE_VALUE) return -1;
    size_t sent = 0;
    int ok = 1;
    while (sent < data_len) {
        DWORD want = (data_len - sent) > 0x7fffffffu ? 0x7fffffffu : (DWORD)(data_len - sent);
        DWORD put = 0;
        if (!WriteFile(h, data + sent, want, &put, NULL) || put == 0) { ok = 0; break; }
        sent += (size_t)put;
    }
    if (ok && !FlushFileBuffers(h)) ok = 0;
    if (!CloseHandle(h)) ok = 0;
    if (!ok) {
        DeleteFileW(wpath);
        return -1;
    }
    return 1;
}

int32_t pc_hd_fs_chmod_private(const uint8_t *path, size_t path_len, uint8_t is_dir) {
    if (!path || path_len == 0 || path_len > 4095) return -1;
    wchar_t wpath[4096];
    if (utf8_to_wide(path, path_len, wpath, 4096) < 0) return -1;
    DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | (is_dir ? FILE_FLAG_BACKUP_SEMANTICS : 0);
    HANDLE h = CreateFileW(
        wpath, WRITE_DAC | READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL, OPEN_EXISTING, flags, NULL
    );
    if (h == INVALID_HANDLE_VALUE) return -1;
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(h, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
        CloseHandle(h);
        return -1;
    }
    ACL *dacl = NULL;
    if (build_owner_only_dacl(&dacl, is_dir) != 1) {
        CloseHandle(h);
        return -1;
    }
    DWORD code = SetSecurityInfo(
        h, SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        NULL, NULL, dacl, NULL
    );
    LocalFree(dacl);
    CloseHandle(h);
    return code == ERROR_SUCCESS ? 1 : -1;
}

#else
#ifndef __APPLE__
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <sys/stat.h>
#include <unistd.h>

static char *dup_cstr(const uint8_t *s, size_t len) {
    if (!s || len == 0 || len > 65536 || memchr(s, 0, len) != NULL) return NULL;
    char *p = malloc(len + 1);
    if (!p) return NULL;
    memcpy(p, s, len);
    p[len] = '\0';
    return p;
}

static void fill_stat_buf(const struct stat *st, uint8_t *out56) {
    uint64_t kind = 4;
    if (S_ISLNK(st->st_mode)) kind = 3;
    else if (S_ISDIR(st->st_mode)) kind = 2;
    else if (S_ISREG(st->st_mode)) kind = 1;
    uint64_t size = st->st_size > 0 ? (uint64_t)st->st_size : 0;
    uint64_t dev = (uint64_t)st->st_dev;
    uint64_t ino = (uint64_t)st->st_ino;
    uint64_t nlink = (uint64_t)st->st_nlink;
    uint64_t mtime_ns = 0;
#ifdef __APPLE__
    if (st->st_mtimespec.tv_sec >= 0) {
        mtime_ns = (uint64_t)st->st_mtimespec.tv_sec * 1000000000ULL + (uint64_t)st->st_mtimespec.tv_nsec;
    }
#else
    if (st->st_mtim.tv_sec >= 0) {
        mtime_ns = (uint64_t)st->st_mtim.tv_sec * 1000000000ULL + (uint64_t)st->st_mtim.tv_nsec;
    }
#endif
    write_u64_le(out56 + 0, kind);
    write_u64_le(out56 + 8, size);
    write_u64_le(out56 + 16, dev);
    write_u64_le(out56 + 24, ino);
    write_u64_le(out56 + 32, nlink);
    write_u64_le(out56 + 40, mtime_ns);
    write_u64_le(out56 + 48, st->st_mode & 0111);
}

int64_t pc_hd_fs_canonicalize(const uint8_t *path, size_t path_len, uint8_t *out, size_t out_cap) {
    char *p = dup_cstr(path, path_len);
    if (!p) return -1;
    char *resolved = realpath(p, NULL);
    free(p);
    if (!resolved) return -1;
    size_t n = strlen(resolved);
    if (n > out_cap) { free(resolved); return -1; }
    memcpy(out, resolved, n);
    free(resolved);
    return (int64_t)n;
}

int32_t pc_hd_fs_stat(const uint8_t *path, size_t path_len, uint8_t follow, uint8_t *out56, size_t out_cap) {
    if (!out56 || out_cap < 56) return -1;
    char *p = dup_cstr(path, path_len);
    if (!p) return -1;
    struct stat st;
    int rc = follow ? stat(p, &st) : lstat(p, &st);
    int saved = errno;
    free(p);
    if (rc != 0) {
        if (saved == ENOENT || saved == ENOTDIR) return 0;
        return -1;
    }
    fill_stat_buf(&st, out56);
    return 1;
}

int64_t pc_hd_fs_open_nofollow(const uint8_t *path, size_t path_len, uint32_t flags) {
    char *p = dup_cstr(path, path_len);
    if (!p) return -1;
    int oflags = O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK;
    int rd = (flags & 4u) != 0;
    int wr = (flags & 1u) != 0;
    if (rd && wr) oflags |= O_RDWR;
    else if (wr) oflags |= O_WRONLY;
    else oflags |= O_RDONLY;
    if (flags & 2u) oflags |= O_CREAT | O_EXCL;
    int fd, dir = AT_FDCWD;
    char *part = p;
    if (flags & 8u) {
        // Walk from / with pinned directory descriptors. A rename to a
        // symlink between canonicalization and opening must fail closed.
        if (*p != '/') { free(p); return -1; }
        dir = open("/", O_DIRECTORY | O_CLOEXEC | O_RDONLY);
        part = p + 1;
        char *sep;
        while (dir >= 0 && (sep = strchr(part, '/')) != NULL) {
            *sep = 0;
            if (!*part || !strcmp(part, ".") || !strcmp(part, "..")) {
                close(dir); free(p); return -1;
            }
            int next = openat(dir, part, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_RDONLY);
            close(dir);
            dir = next;
            part = sep + 1;
        }
        if (dir < 0) { free(p); return -1; }
        if (!*part || !strcmp(part, ".") || !strcmp(part, "..")) {
            close(dir); free(p); return -1;
        }
    }
    fd = openat(dir, part, oflags, 0600);
    int saved = errno;
    if (fd >= 0 && (flags & 2u) && (flags & 16u) && fchmod(fd, 0700) != 0) {
        saved = errno;
        unlinkat(dir, part, 0);
        close(fd);
        fd = -1;
    }
    if (dir != AT_FDCWD) close(dir);
    free(p);
    if (fd < 0) return saved == EEXIST ? -2 : -1;
    return (int64_t)fd;
}

int32_t pc_hd_fs_fstat(int64_t fd, uint8_t *out56, size_t out_cap) {
    if (fd < 0 || !out56 || out_cap < 56) return -1;
    struct stat st;
    if (fstat((int)fd, &st) != 0) return -1;
    fill_stat_buf(&st, out56);
    return 1;
}

int64_t pc_hd_fs_pread(int64_t fd, uint64_t offset, uint8_t *buf, size_t len) {
    if (fd < 0) return -1;
    for (;;) {
        ssize_t n = pread((int)fd, buf, len, (off_t)offset);
        if (n >= 0) return (int64_t)n;
        if (errno == EINTR) continue;
        return -1;
    }
}

int64_t pc_hd_fs_pwrite(int64_t fd, uint64_t offset, const uint8_t *buf, size_t len) {
    if (fd < 0) return -1;
    for (;;) {
        ssize_t n = pwrite((int)fd, buf, len, (off_t)offset);
        if (n >= 0) return (int64_t)n;
        if (errno == EINTR) continue;
        return -1;
    }
}

int32_t pc_hd_fs_ftruncate(int64_t fd, uint64_t size) {
    if (fd < 0) return -1;
    for (;;) {
        if (ftruncate((int)fd, (off_t)size) == 0) return 1;
        if (errno == EINTR) continue;
        return -1;
    }
}

int32_t pc_hd_fs_fsync(int64_t fd) {
    if (fd < 0) return -1;
    return fsync((int)fd) == 0 ? 1 : -1;
}

int32_t pc_hd_fs_close(int64_t fd) {
    if (fd < 0) return -1;
    return close((int)fd) == 0 ? 1 : -1;
}

int32_t pc_hd_fs_hardlink(const uint8_t *src, size_t src_len, const uint8_t *dst, size_t dst_len) {
    char *s = dup_cstr(src, src_len);
    char *d = dup_cstr(dst, dst_len);
    if (!s || !d) { free(s); free(d); return -1; }
    int rc = link(s, d);
    int saved = errno;
    free(s);
    free(d);
    if (rc == 0) return 1;
    if (saved == EEXIST) return 0;
    return -1;
}

int32_t pc_hd_fs_chmod_private(const uint8_t *path, size_t path_len, uint8_t is_dir) {
    char *p = dup_cstr(path, path_len);
    if (!p) return -1;
    int oflags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | (is_dir ? O_DIRECTORY : O_NONBLOCK);
    int fd = open(p, oflags);
    free(p);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) != 0 || (is_dir ? !S_ISDIR(st.st_mode) : !S_ISREG(st.st_mode))) {
        close(fd);
        return -1;
    }
    int rc = fchmod(fd, is_dir ? 0700 : 0600);
    close(fd);
    return rc == 0 ? 1 : -1;
}

int32_t pc_hd_os_write_private(const uint8_t *path, size_t path_len, const uint8_t *data, size_t data_len) {
    if (data_len > 0 && !data) return -1;
    char *p = dup_cstr(path, path_len);
    if (!p) return -1;
    int fd = open(p, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) { free(p); return -1; }
    int ok = 1;
    size_t sent = 0;
    while (sent < data_len) {
        ssize_t n = write(fd, data + sent, data_len - sent);
        if (n < 0) {
            if (errno == EINTR) continue;
            ok = 0;
            break;
        }
        sent += (size_t)n;
    }
    if (ok && fsync(fd) != 0) ok = 0;
    if (close(fd) != 0) ok = 0;
    if (!ok) unlink(p);
    free(p);
    return ok ? 1 : -1;
}
#endif

// The shared Git helper rejects ':' in all directory components. For POSIX
// names outside that portable subset, list the already pinned directory.
// Each record is a kind byte followed by a NUL-terminated filename.
#ifndef _WIN32
#include <dirent.h>
static struct dirent *next_project_entry(DIR *dir) {
    struct dirent *entry;
    while ((entry = readdir(dir))) {
        if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..") &&
            strcmp(entry->d_name, ".git")) return entry;
    }
    return NULL;
}
#endif

int64_t pc_hd_fs_list_dir(int64_t fd, uint8_t *out, size_t cap) {
#ifdef _WIN32
    (void)fd; (void)out; (void)cap;
    return -1;
#else
    if (fd < 0 || !out) return -1;
    int copy = openat((int)fd, ".", O_DIRECTORY | O_RDONLY | O_CLOEXEC);
    if (copy < 0) return -1;
    DIR *dir = fdopendir(copy);
    if (!dir) { close(copy); return -1; }
    size_t used = 0, count = 0;
    for (;;) {
        errno = 0;
        struct dirent *entry = next_project_entry(dir);
        if (!entry) {
            int error = errno;
            closedir(dir);
            return error ? -1 : (int64_t)used;
        }
        size_t len = strlen(entry->d_name) + 1;
        if (++count > 10000 || len >= cap - used) { closedir(dir); return -1; }
        uint8_t kind = 1;
        int child = openat(copy, entry->d_name, O_NOFOLLOW | O_DIRECTORY | O_RDONLY | O_CLOEXEC);
        if (child >= 0) {
            DIR *sub = fdopendir(child);
            if (sub) {
                kind = next_project_entry(sub) ? 3 : 2;
                closedir(sub);
            } else close(child);
        }
        out[used++] = kind;
        memcpy(out + used, entry->d_name, len);
        used += len;
    }
#endif
}

#ifndef _WIN32
#include <sys/file.h>
#endif

int32_t pc_hd_fs_flock(int64_t fd, int32_t acquire) {
#ifdef _WIN32
    OVERLAPPED pos = {0};
    HANDLE file = (HANDLE)(intptr_t)fd;
    if (acquire)
        return LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                          0, MAXDWORD, MAXDWORD, &pos) != 0;
    return UnlockFileEx(file, 0, MAXDWORD, MAXDWORD, &pos) != 0;
#else
    return flock((int)fd, acquire ? LOCK_EX | LOCK_NB : LOCK_UN) == 0;
#endif
}
