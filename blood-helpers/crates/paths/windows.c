// UPSTREAM(blood/static-msvc-crt): match the static runtime selected for Windows helpers.
#undef _DLL
#define WIN32_LEAN_AND_MEAN
#include "native.h"
#include <windows.h>
#include <winternl.h>
#include <winioctl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

// Directory handles exclude FILE_SHARE_DELETE. NtCreateFile sees exactly one
// name and opens a reparse point as itself. The caller retains every ancestor
// until it has opened and classified the child.
typedef NTSTATUS (NTAPI *nt_create_file)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES,
    PIO_STATUS_BLOCK, PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);

static HANDLE handle(int64_t fd) { return (HANDLE)(intptr_t)fd; }
static int64_t error(void) { return -(int64_t)GetLastError(); }

static wchar_t *wide(const uint8_t *text, size_t n) {
    if (!n || n > INT_MAX || memchr(text, 0, n)) return NULL;
    int units = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, (int)n, NULL, 0);
    if (!units || units > 32767) return NULL;
    wchar_t *buf = calloc((size_t)units + 1, sizeof(*buf));
    if (buf && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, (int)n, buf, units)) {
        free(buf);
        return NULL;
    }
    return buf;
}

static int64_t utf8(const wchar_t *text, size_t count, uint8_t *out, size_t cap) {
    if (!count || count > INT_MAX || !cap || cap > INT_MAX || wmemchr(text, 0, count)) return PC_INVALID;
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text, (int)count,
        (char *)out, (int)cap, NULL, NULL);
    return n > 0 ? n : PC_INVALID;
}

static int64_t component(HANDLE parent, wchar_t *part, int directory, HANDLE *out,
                         int *link) {
    size_t units = wcslen(part);
    if (units > 32767 || wcspbrk(part, L"/\\:") || !wcscmp(part, L"..") || !wcscmp(part, L".")) return PC_INVALID;
    nt_create_file open_file = (nt_create_file)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile");
    if (!open_file) return PC_UNSUPPORTED;
    UNICODE_STRING name = { (USHORT)(units * 2), (USHORT)(units * 2), part };
    // SDK layouts can name the 64-bit padding fields explicitly.
    OBJECT_ATTRIBUTES attr = {0};
    attr.Length = sizeof(attr);
    attr.RootDirectory = parent;
    attr.ObjectName = &name;
    attr.Attributes = OBJ_CASE_INSENSITIVE;
    IO_STATUS_BLOCK result = {0};
    ULONG flags = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT |
        (directory ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE);
    ACCESS_MASK access = FILE_READ_ATTRIBUTES | SYNCHRONIZE |
        (directory ? FILE_LIST_DIRECTORY | FILE_TRAVERSE : FILE_READ_DATA);
    NTSTATUS status = open_file(out, access, &attr, &result, NULL, 0,
        FILE_SHARE_READ | FILE_SHARE_WRITE, FILE_OPEN, flags, NULL, 0);
    if ((ULONG)status == 0xc000050bu) return PC_REPARSE;
    if (status < 0) return -(int64_t)(ULONG)status;
    FILE_ATTRIBUTE_TAG_INFO tag;
    if (!GetFileInformationByHandleEx(*out, FileAttributeTagInfo, &tag, sizeof(tag))) {
        int64_t e = error();
        CloseHandle(*out);
        return e;
    }
    *link = !!(tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT);
    return 0;
}

int64_t pc_path_root(const uint8_t *path, size_t size) {
    wchar_t *input = wide(path, size);
    if (!input) return PC_INVALID;
    for (wchar_t *p = input; *p; ++p) if (*p == L'/') *p = L'\\';
    HANDLE fd = CreateFileW(input, FILE_GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    int64_t result = fd == INVALID_HANDLE_VALUE ? error() : (int64_t)(intptr_t)fd;
    free(input);
    if (result < 0) return result;
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(fd, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
        CloseHandle(fd);
        return PC_WRONG_KIND;
    }
    return result;
}

int64_t pc_path_real(int64_t fd, uint8_t *out, size_t cap) {
    DWORD count = GetFinalPathNameByHandleW(handle(fd), NULL, 0, FILE_NAME_NORMALIZED);
    if (!count || count > 32768) return PC_INVALID;
    wchar_t *text = calloc(count, sizeof(*text));
    if (!text) return -ERROR_NOT_ENOUGH_MEMORY;
    DWORD n = GetFinalPathNameByHandleW(handle(fd), text, count, FILE_NAME_NORMALIZED);
    int64_t result = n && n < count ? utf8(text, n, out, cap) : PC_INVALID;
    free(text);
    return result;
}

int64_t pc_path_dup(int64_t fd) {
    HANDLE other;
    if (!DuplicateHandle(GetCurrentProcess(), handle(fd), GetCurrentProcess(), &other,
                         0, FALSE, DUPLICATE_SAME_ACCESS)) return error();
    return (int64_t)(intptr_t)other;
}
void pc_path_close(int64_t fd) { if (fd >= 0) CloseHandle(handle(fd)); }

int64_t pc_path_open(int64_t fd, const uint8_t *name, size_t size, uint8_t kind) {
    if (kind != PC_DIRECTORY && kind != PC_READ) return PC_UNSUPPORTED;
    wchar_t *part = wide(name, size);
    if (!part) return PC_INVALID;
    HANDLE child;
    int link = 0;
    int64_t rc = component(handle(fd), part, kind == PC_DIRECTORY, &child, &link);
    free(part);
    if (rc) return rc;
    if (link) { CloseHandle(child); return PC_REPARSE; }
    return (int64_t)(intptr_t)child;
}

// The print or substitute path lives at a byte offset within PathBuffer.
// Reject unknown tags, incomplete offsets and malformed UTF-16.
static int64_t target(HANDLE fd, uint8_t *absolute, uint8_t *out, size_t cap) {
    union { DWORD alignment; BYTE bytes[16384]; } data;
    DWORD size = 0;
    BYTE *b = data.bytes;
    if (!DeviceIoControl(fd, FSCTL_GET_REPARSE_POINT, NULL, 0, b, sizeof(data.bytes), &size, NULL) ||
        size < 16 || size > sizeof(data.bytes)) return PC_REPARSE;
    DWORD tag, flags = 0;
    WORD payload, fields[4];
    memcpy(&tag, b, 4);
    memcpy(&payload, b + 4, 2);
    memcpy(fields, b + 8, 8);
    if ((DWORD)payload + 8 != size) return PC_REPARSE;
    DWORD start = 16;
    if (tag == IO_REPARSE_TAG_SYMLINK) {
        if (size < 20) return PC_REPARSE;
        memcpy(&flags, b + 16, 4);
        start = 20;
    } else if (tag != IO_REPARSE_TAG_MOUNT_POINT) return PC_REPARSE;
    unsigned field = fields[3] ? 2 : 0;
    size_t offset = fields[field], length = fields[field + 1];
    if (!length || ((offset | length) & 1) || start + offset + length > size) return PC_REPARSE;
    const wchar_t *text = (const wchar_t *)(b + start + offset);
    size_t units = length / sizeof(wchar_t);
    if (!field && units >= 4 && !wmemcmp(text, L"\\??\\", 4)) { text += 4; units -= 4; }
    *absolute = !(flags & 1);
    return utf8(text, units, out, cap);
}

int64_t pc_path_link(int64_t fd, const uint8_t *name, size_t size, uint8_t *absolute,
                     size_t labels, uint8_t *out, size_t cap) {
    if (labels != 1) return PC_INVALID;
    wchar_t *part = wide(name, size);
    if (!part) return PC_INVALID;
    HANDLE child;
    int link = 0;
    int64_t rc = component(handle(fd), part, 1, &child, &link);
    free(part);
    if (rc) return rc;
    if (link) rc = target(child, absolute, out, cap);
    CloseHandle(child);
    return rc;
}

int64_t pc_path_stat(int64_t fd, pc_path_info *out) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle(fd), &info)) return error();
    out->kind = info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT ? 2 :
        info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY ? 1 : 0;
    out->size = (uint64_t)info.nFileSizeHigh << 32 | info.nFileSizeLow;
    out->device = info.dwVolumeSerialNumber;
    out->inode = (uint64_t)info.nFileIndexHigh << 32 | info.nFileIndexLow;
    out->mode = info.dwFileAttributes;
    uint64_t ticks = (uint64_t)info.ftLastWriteTime.dwHighDateTime << 32 | info.ftLastWriteTime.dwLowDateTime;
    out->seconds = (int64_t)(ticks / 10000000) - 11644473600LL;
    out->nanoseconds = (int64_t)(ticks % 10000000) * 100;
    return 0;
}

typedef struct {
    HANDLE directory;
    size_t offset;
    uint8_t data[65536];
} pc_path_listing;

int64_t pc_path_list(int64_t fd) {
    HANDLE separate;
    int link = 0;
    // The empty object name reopens the directory with its own scan cursor.
    int64_t rc = component(handle(fd), L"", 1, &separate, &link);
    if (rc) return rc;
    if (link) { CloseHandle(separate); return PC_REPARSE; }
    pc_path_listing *listing = calloc(1, sizeof(*listing));
    if (!listing) { CloseHandle(separate); return -ERROR_NOT_ENOUGH_MEMORY; }
    listing->directory = separate;
    return (int64_t)(intptr_t)listing;
}

int64_t pc_path_next(int64_t id, uint8_t *kind, size_t labels, uint8_t *out, size_t cap) {
    if (labels != 1) return PC_INVALID;
    pc_path_listing *listing = (pc_path_listing *)(intptr_t)id;
    for (;;) {
        if (!listing->offset && !GetFileInformationByHandleEx(listing->directory, FileIdBothDirectoryInfo,
                listing->data, sizeof(listing->data))) {
            DWORD code = GetLastError();
            return code == ERROR_NO_MORE_FILES ? 0 : -(int64_t)code;
        }
        size_t remain = sizeof(listing->data) - listing->offset;
        size_t head = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
        if (remain < head) return PC_INVALID;
        FILE_ID_BOTH_DIR_INFO *entry = (FILE_ID_BOTH_DIR_INFO *)(listing->data + listing->offset);
        if (entry->FileNameLength > remain - head || (entry->FileNameLength & 1)) return PC_INVALID;
        ULONG next = entry->NextEntryOffset;
        if (next && (next < head + entry->FileNameLength || next > remain || (next & 7))) return PC_INVALID;
        listing->offset = next ? listing->offset + next : 0;
        *kind = entry->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT ? 2 :
                entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY ? 1 : 0;
        int64_t n = utf8(entry->FileName, entry->FileNameLength / 2, out, cap);
        if (n > 0) return n;
    }
}

void pc_path_unlist(int64_t id) {
    pc_path_listing *listing = (pc_path_listing *)(intptr_t)id;
    CloseHandle(listing->directory);
    free(listing);
}

int64_t pc_path_read(int64_t fd, uint8_t *out, size_t size) {
    DWORD n = 0;
    if (!ReadFile(handle(fd), out, size > MAXDWORD ? MAXDWORD : (DWORD)size, &n, NULL)) return error();
    return n;
}

// Windows only implements read-only contained walks in the reference.
int64_t pc_path_resolve(int64_t fd, const uint8_t *path, size_t size, uint8_t kind, uint8_t follow) {
    (void)fd; (void)path; (void)size; (void)kind; (void)follow;
    return PC_UNSUPPORTED;
}
int64_t pc_path_statat(int64_t fd, const uint8_t *name, size_t size, pc_path_info *out) {
    (void)fd; (void)name; (void)size; (void)out;
    return PC_UNSUPPORTED;
}
int64_t pc_path_change(int64_t fd, const uint8_t *name, size_t size, uint8_t action) {
    (void)fd; (void)name; (void)size; (void)action;
    return PC_UNSUPPORTED;
}
int64_t pc_path_rename(int64_t from, const uint8_t *old, size_t old_size, int64_t to,
                       const uint8_t *name, size_t size, uint8_t exclusive) {
    (void)from; (void)old; (void)old_size; (void)to; (void)name; (void)size; (void)exclusive;
    return PC_UNSUPPORTED;
}
int64_t pc_path_write(int64_t fd, const uint8_t *data, size_t size) {
    (void)fd; (void)data; (void)size;
    return PC_UNSUPPORTED;
}
int64_t pc_path_truncate(int64_t fd, uint64_t size) {
    (void)fd; (void)size;
    return PC_UNSUPPORTED;
}
