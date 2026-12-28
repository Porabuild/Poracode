// File-system enumeration uses live directory handles. Never validate a
// string and then reopen it by path to enumerate an attacker-swappable link.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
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
#include <winternl.h>
#include <winioctl.h>

typedef struct {
    HANDLE handle;
    FILE_ID_BOTH_DIR_INFO *next;
    unsigned char *data;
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

// GetFullPathNameW leaves 8.3 segments intact. Use the same handle-derived
// names as libgit2 and Rust for checkpoints, watch roots and link prefixes.
int64_t pc_win_path(const char *path, uint8_t *out, size_t cap) {
    wchar_t *input = wide_name(path);
    if (!input) return -1;
    for (wchar_t *p = input; *p; ++p) if (*p == L'/') *p = L'\\';
    HANDLE fd = CreateFileW(input, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    free(input);
    if (fd == INVALID_HANDLE_VALUE) return -1;
    DWORD size = GetFinalPathNameByHandleW(fd, NULL, 0, FILE_NAME_NORMALIZED);
    wchar_t *wide = size && size <= 32768 ? calloc(size, sizeof(*wide)) : NULL;
    DWORD n = wide ? GetFinalPathNameByHandleW(fd, wide, size, FILE_NAME_NORMALIZED) : 0;
    CloseHandle(fd);
    int len = n && n < size ? WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide,
        (int)n, NULL, 0, NULL, NULL) : 0;
    if (len > 0 && (size_t)len <= cap && !WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
        wide, (int)n, (char *)out, len, NULL, NULL)) len = 0;
    free(wide);
    return len > 0 ? len : -1;
}

// Neither a check on the final path nor following the kernel's entire link
// chain can catch a link that leaves the root and then points back inside.
// Open exactly one name at the supplied directory. The empty name reopens
// that handle with a private enumeration cursor.
typedef NTSTATUS (NTAPI *nt_create_file)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES,
    PIO_STATUS_BLOCK, PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);

static int64_t component(HANDLE parent, wchar_t *part, int contained, HANDLE *out) {
    nt_create_file open_file = (nt_create_file)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile");
    size_t units = wcslen(part);
    if (!open_file || units > 32767 || wcspbrk(part, L"/\\:") || !wcscmp(part, L"..") ||
        !wcscmp(part, L".")) return -10003;
    UNICODE_STRING name = { (USHORT)(units * 2), (USHORT)(units * 2), part };
    OBJECT_ATTRIBUTES attr = { sizeof(attr), parent, &name, OBJ_CASE_INSENSITIVE, NULL, NULL };
    IO_STATUS_BLOCK result = {0};
    ULONG flags = FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT;
    if (contained) flags |= FILE_OPEN_REPARSE_POINT;
    NTSTATUS status = open_file(out, FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        &attr, &result, NULL, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, FILE_OPEN, flags, NULL, 0);
    if ((ULONG)status == 0xc000050bu) return -10005;
    return status < 0 ? -(int64_t)(ULONG)status : 0;
}

// FSCTL_GET_REPARSE_POINT returns offsets relative to the PathBuffer, in
// bytes. Return a counted, strict UTF-8 target tagged relative or absolute.
static int64_t read_target(HANDLE fd, uint8_t *out, size_t cap) {
    if (!cap) return -10004;
    union { DWORD alignment; BYTE bytes[16384]; } data;
    DWORD size = 0;
    BYTE *b = data.bytes;
    if (!DeviceIoControl(fd, FSCTL_GET_REPARSE_POINT, NULL, 0, b, sizeof(data.bytes), &size, NULL) ||
        size < 16 || size > sizeof(data.bytes)) return -10005;
    DWORD tag, flags = 0;
    WORD payload, fields[4];
    memcpy(&tag, b, 4);
    memcpy(&payload, b + 4, 2);
    memcpy(fields, b + 8, 8);
    if ((DWORD)payload + 8 != size) return -10005;
    DWORD start = 16;
    if (tag == IO_REPARSE_TAG_SYMLINK) {
        if (size < 20) return -10005;
        memcpy(&flags, b + 16, 4);
        start = 20;
    } else if (tag != IO_REPARSE_TAG_MOUNT_POINT) return -10005;
    unsigned field = fields[3] ? 2 : 0;
    size_t offset = fields[field], length = fields[field + 1];
    if (!length || ((offset | length) & 1) || start + offset + length > size) return -10005;
    const wchar_t *text = (const wchar_t *)(b + start + offset);
    size_t units = length / sizeof(wchar_t);
    if (wmemchr(text, 0, units)) return -10003;
    if (!field && units >= 4 && !wmemcmp(text, L"\\??\\", 4)) { text += 4; units -= 4; }
    if (!units || cap < 3) return -10005;
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text, (int)units,
        (char *)out + 1, (int)cap - 2, NULL, NULL);
    if (n <= 0) return -10003;
    out[0] = (flags & 1) ? 1 : 2;
    out[1 + n] = 0;
    return 0;
}

int64_t pc_dir_open(pc_directory *root, pc_directory *parent, const char *name, uint8_t *link, size_t cap) {
    wchar_t *input = wide_name(name);
    if (!input) return -87;
    HANDLE fd = INVALID_HANDLE_VALUE;
    int64_t error = 0;
    if (parent) {
        error = component(parent->handle, input, root != NULL, &fd);
    } else {
        fd = CreateFileW(input, FILE_GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
            NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
        if (fd == INVALID_HANDLE_VALUE) error = -(int64_t)GetLastError();
    }
    free(input);
    if (error) return error;
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(fd, &info)) { CloseHandle(fd); return -5; }
    if (root && (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
        int64_t result = read_target(fd, link, cap);
        CloseHandle(fd);
        return result;
    }
    if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) { CloseHandle(fd); return -267; }
    pc_directory *handle = calloc(1, sizeof(*handle));
    if (!handle) { CloseHandle(fd); return -8; }
    handle->handle = fd;
    return (int64_t)(intptr_t)handle;
}

int64_t pc_dir_next(pc_directory *handle, uint8_t *kind, uint8_t *out, size_t cap) {
    if (!handle->data) {
        handle->data = malloc(65536);
        if (!handle->data) return -8;
    }
    for (;;) {
        if (!handle->next) {
            if (!GetFileInformationByHandleEx(handle->handle, FileIdBothDirectoryInfo, handle->data, 65536)) {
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
    free(handle->data);
    free(handle);
}

uint32_t pc_drive_mask(void) { return GetLogicalDrives(); }
#else
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/stat.h>

// Except for unrestricted host browsing, a symlink is read as data. The
// caller expands it one component at a time against the pinned handles.
int64_t pc_dir_open(DIR *root, DIR *parent, const char *name, uint8_t *link, size_t cap) {
    int flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC;
    int fd;
    if (!parent) {
        fd = open(name, flags);
    } else {
        if (strchr(name, '/') || !strcmp(name, "..") || !strcmp(name, ".")) return -EINVAL;
        fd = openat(dirfd(parent), *name ? name : ".", flags | (root ? O_NOFOLLOW : 0));
        if (root && fd < 0 && (errno == ELOOP || errno == ENOTDIR)) {
            int error = errno;
            struct stat meta;
            if (fstatat(dirfd(parent), name, &meta, AT_SYMLINK_NOFOLLOW)) return -(int64_t)errno;
            if (!S_ISLNK(meta.st_mode)) return -error;
            if (!cap) return -10004;
            if (cap < 3) return -10003;
            ssize_t n = readlinkat(dirfd(parent), name, (char *)link + 1, cap - 1);
            if (n < 0) return -(int64_t)errno;
            if (n == 0 || (size_t)n >= cap - 1) return -10003;
            link[0] = link[1] == '/' ? 2 : 1;
            link[1 + n] = 0;
            return 0;
        }
    }
    if (fd < 0) return errno == ELOOP ? -10005 : -(int64_t)errno;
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
