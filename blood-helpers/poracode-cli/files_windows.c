// Files, folders and junctions on Windows. See system.h.
#include "win32.h"
#include <winioctl.h>

int64_t pc_cli_start(void) { return 0; }

int64_t pc_cli_error_text(int64_t code, uint8_t *out, size_t size) {
    wchar_t text[2048];
    DWORD count = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, NULL, (DWORD)code, LANG_SYSTEM_DEFAULT, text, 2048, NULL);
    while (count && (text[count - 1] <= L' ')) --count;
    return give(text, count, out, size);
}

static int64_t describe(HANDLE file, int64_t *facts) {
    BY_HANDLE_FILE_INFORMATION info;
    FILE_ATTRIBUTE_TAG_INFO tag = {0};
    if (!GetFileInformationByHandle(file, &info)) return failed();
    int link = 0;
    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
        if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &tag, sizeof tag)) return failed();
        link = IsReparseTagNameSurrogate(tag.ReparseTag) != 0;
    }
    facts[FACT_KIND] = link ? KIND_LINK : info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY ? KIND_FOLDER : KIND_FILE;
    facts[FACT_SIZE] = (int64_t)((uint64_t)info.nFileSizeHigh << 32 | info.nFileSizeLow);
    facts[FACT_MODE] = 0;
    facts[FACT_OWNER] = 0;
    facts[FACT_LINKS] = info.nNumberOfLinks;
    facts[FACT_DEVICE] = info.dwVolumeSerialNumber;
    facts[FACT_INODE] = (int64_t)((uint64_t)info.nFileIndexHigh << 32 | info.nFileIndexLow);
    facts[FACT_ATTRIBUTES] = info.dwFileAttributes;
    return 0;
}

static HANDLE open_path(const uint8_t *path, size_t len, DWORD access, DWORD share, DWORD create, DWORD flags) {
    wchar_t *name = path_of(path, len);
    if (!name) return INVALID_HANDLE_VALUE;
    HANDLE file = CreateFileW(name, access, share, NULL, create, flags, NULL);
    DWORD code = GetLastError();
    free(name);
    SetLastError(code);
    return file;
}

int64_t pc_cli_stat(const uint8_t *path, size_t len, uint8_t follow, int64_t *facts, size_t count) {
    if (count < FACT_COUNT) return -ERROR_INVALID_PARAMETER;
    HANDLE file = open_path(path, len, 0, SHARE_ALL, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | (follow ? 0 : FILE_FLAG_OPEN_REPARSE_POINT));
    if (file == INVALID_HANDLE_VALUE) return failed();
    int64_t code = describe(file, facts);
    CloseHandle(file);
    return code;
}

int64_t pc_cli_file_stat(int64_t file, int64_t *facts, size_t count) {
    return count < FACT_COUNT ? -ERROR_INVALID_PARAMETER : describe(item_of(file), facts);
}

int64_t pc_cli_open(const uint8_t *path, size_t len, uint32_t how, uint32_t mode) {
    (void)mode;
    switch (how) {
    case OPEN_NEW: return handle(open_path(path, len, GENERIC_WRITE, SHARE_ALL, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT));
    case OPEN_NEW_PINNED: return handle(open_path(path, len, GENERIC_WRITE, FILE_SHARE_READ, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT));
    case OPEN_PINNED: return handle(open_path(path, len, GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT));
    case OPEN_PINNED_FOLDER: return handle(open_path(path, len, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT));
    default: return handle(open_path(path, len, GENERIC_READ, SHARE_ALL, OPEN_EXISTING, 0));
    }
}

int64_t pc_cli_read(int64_t file, uint8_t *out, size_t size) {
    DWORD count = 0;
    if (ReadFile(item_of(file), out, size > INT_MAX ? INT_MAX : (DWORD)size, &count, NULL)) return count;
    DWORD code = GetLastError();
    return code == ERROR_BROKEN_PIPE || code == ERROR_HANDLE_EOF ? 0 : -(int64_t)code;
}

int64_t pc_cli_write(int64_t file, const uint8_t *data, size_t size) {
    while (size) {
        DWORD count = 0;
        if (!WriteFile(item_of(file), data, size > INT_MAX ? INT_MAX : (DWORD)size, &count, NULL)) return failed();
        data += count;
        size -= count;
    }
    return 0;
}

int64_t pc_cli_seek(int64_t file, uint64_t at) {
    LARGE_INTEGER to = {.QuadPart = (LONGLONG)at};
    return SetFilePointerEx(item_of(file), to, NULL, FILE_BEGIN) ? 0 : failed();
}

int64_t pc_cli_sync(int64_t file) { return FlushFileBuffers(item_of(file)) ? 0 : failed(); }
int64_t pc_cli_close(int64_t file) { return CloseHandle(item_of(file)) ? 0 : failed(); }

// The physical path in its verbatim form.
int64_t pc_cli_canonical(const uint8_t *path, size_t len, uint8_t *out, size_t size) {
    HANDLE file = open_path(path, len, 0, SHARE_ALL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS);
    if (file == INVALID_HANDLE_VALUE) return failed();
    wchar_t *found = malloc(LONGEST * sizeof *found);
    DWORD count = found ? GetFinalPathNameByHandleW(file, found, LONGEST, 0) : 0;
    int64_t code = count && count < LONGEST ? give(found, count, out, size) : failed();
    free(found);
    CloseHandle(file);
    return code;
}

typedef struct { DWORD tag; WORD size, reserved, name_at, name_size, print_at, print_size; } LinkHead;

int64_t pc_cli_link_target(const uint8_t *path, size_t len, uint8_t *out, size_t size) {
    HANDLE file = open_path(path, len, 0, SHARE_ALL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    if (file == INVALID_HANDLE_VALUE) return failed();
    uint8_t *data = malloc(MAXIMUM_REPARSE_DATA_BUFFER_SIZE);
    DWORD count = 0;
    int64_t code = -ERROR_INVALID_PARAMETER;
    if (!data || !DeviceIoControl(file, FSCTL_GET_REPARSE_POINT, NULL, 0, data, MAXIMUM_REPARSE_DATA_BUFFER_SIZE, &count, NULL)) code = failed();
    else {
        LinkHead head;
        memcpy(&head, data, sizeof head);
        size_t names = sizeof head + (head.tag == IO_REPARSE_TAG_SYMLINK ? 4 : 0);
        if ((head.tag == IO_REPARSE_TAG_SYMLINK || head.tag == IO_REPARSE_TAG_MOUNT_POINT) &&
            names + head.name_at + head.name_size <= count) {
            wchar_t *name = (wchar_t *)(data + names + head.name_at);
            size_t chars = head.name_size / sizeof *name;
            // An absolute target is stored in the form of the object manager.
            if (chars >= 4 && !wcsncmp(name, L"\\??\\", 4)) name[1] = L'\\';
            code = give(name, chars, out, size);
        }
    }
    free(data);
    CloseHandle(file);
    return code;
}

int64_t pc_cli_current_folder(uint8_t *out, size_t size) {
    wchar_t *path = malloc(LONGEST * sizeof *path);
    DWORD count = path ? GetCurrentDirectoryW(LONGEST, path) : 0;
    int64_t code = count && count < LONGEST ? give(path, count, out, size) : failed();
    free(path);
    return code;
}

int64_t pc_cli_program(uint8_t *out, size_t size) {
    wchar_t *path = malloc(LONGEST * sizeof *path);
    DWORD count = path ? GetModuleFileNameW(NULL, path, LONGEST) : 0;
    int64_t code = count && count < LONGEST ? give(path, count, out, size) : failed();
    free(path);
    return code;
}

int64_t pc_cli_make_folder(const uint8_t *path, size_t len, uint32_t mode) {
    (void)mode;
    wchar_t *name = path_of(path, len);
    int64_t code = name && CreateDirectoryW(name, NULL) ? 0 : failed();
    free(name);
    return code;
}

// Removes the name at once, also while another program still reads the file.
// `folders` lets it open a folder as well.
static int remove_open(const wchar_t *name, int folders) {
    HANDLE file = CreateFileW(name, DELETE, SHARE_ALL, NULL, OPEN_EXISTING, (folders ? FILE_FLAG_BACKUP_SEMANTICS : 0) | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (file == INVALID_HANDLE_VALUE) return 0;
    FILE_DISPOSITION_INFO_EX how = {FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS |
        FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE};
    BOOL done = SetFileInformationByHandle(file, FileDispositionInfoEx, &how, sizeof how);
    DWORD code = GetLastError();
    CloseHandle(file);
    SetLastError(code);
    return done;
}

static int remove_name(const wchar_t *name, int folder) {
    if (folder ? RemoveDirectoryW(name) : DeleteFileW(name)) return 1;
    DWORD code = GetLastError();
    if (code != ERROR_ACCESS_DENIED || folder) return 0;
    if (remove_open(name, 0)) return 1;
    SetLastError(code);
    return 0;
}

int64_t pc_cli_remove(const uint8_t *path, size_t len, uint8_t folder) {
    wchar_t *name = path_of(path, len);
    int64_t code = name && remove_name(name, folder) ? 0 : failed();
    free(name);
    return code;
}

static int remove_below(const wchar_t *folder) {
    size_t room = wcslen(folder) + MAX_PATH + 3;
    wchar_t *name = malloc(room * sizeof *name);
    if (!name) { SetLastError(ERROR_NOT_ENOUGH_MEMORY); return 0; }
    WIN32_FIND_DATAW entry;
    swprintf_s(name, room, L"%ls\\*", folder);
    HANDLE list = FindFirstFileW(name, &entry);
    DWORD code = list == INVALID_HANDLE_VALUE ? GetLastError() : 0;
    while (!code) {
        if (wcscmp(entry.cFileName, L".") && wcscmp(entry.cFileName, L"..")) {
            swprintf_s(name, room, L"%ls\\%ls", folder, entry.cFileName);
            int nested = entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY;
            int linked = entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT;
            // A junction is removed itself and never followed.
            if (!(nested && !linked ? remove_below(name) : nested ? RemoveDirectoryW(name) : remove_open(name, 0) || remove_name(name, 0))) {
                code = GetLastError();
                break;
            }
        }
        if (!FindNextFileW(list, &entry)) { code = GetLastError(); break; }
    }
    if (list != INVALID_HANDLE_VALUE) FindClose(list);
    free(name);
    if (code != ERROR_NO_MORE_FILES) { SetLastError(code); return 0; }
    return remove_open(folder, 1) || RemoveDirectoryW(folder);
}

int64_t pc_cli_remove_tree(const uint8_t *path, size_t len) {
    wchar_t *name = path_of(path, len);
    if (!name) return failed();
    DWORD attributes = GetFileAttributesW(name);
    int64_t code = 0;
    if (attributes == INVALID_FILE_ATTRIBUTES) code = failed();
    else if (attributes & FILE_ATTRIBUTE_REPARSE_POINT) code = remove_name(name, (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0) ? 0 : failed();
    else if (!(attributes & FILE_ATTRIBUTE_DIRECTORY)) code = -ERROR_DIRECTORY;
    else if (!remove_below(name)) code = failed();
    free(name);
    return code;
}

static int replace_open(const wchar_t *from, const wchar_t *to) {
    size_t len = wcslen(to) * sizeof *to, size = sizeof(FILE_RENAME_INFO) + len;
    FILE_RENAME_INFO *how = calloc(1, size);
    HANDLE file = how ? CreateFileW(from, DELETE, SHARE_ALL, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL)
                      : INVALID_HANDLE_VALUE;
    BOOL done = FALSE;
    if (file != INVALID_HANDLE_VALUE) {
        how->Flags = FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
        how->FileNameLength = (DWORD)len;
        memcpy(how->FileName, to, len);
        done = SetFileInformationByHandle(file, FileRenameInfoEx, how, (DWORD)size);
        CloseHandle(file);
    }
    free(how);
    return done;
}

int64_t pc_cli_rename(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint8_t replace) {
    wchar_t *a = path_of(from, from_len), *b = path_of(to, to_len);
    int64_t code = -ERROR_INVALID_PARAMETER;
    if (a && b) {
        code = (replace ? MoveFileExW(a, b, MOVEFILE_REPLACE_EXISTING) : MoveFileW(a, b)) ? 0 : failed();
        if (replace && code == -ERROR_ACCESS_DENIED && replace_open(a, b)) code = 0;
    }
    free(a);
    free(b);
    return code;
}

int64_t pc_cli_hard_link(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len) {
    wchar_t *a = path_of(from, from_len), *b = path_of(to, to_len);
    int64_t code = a && b ? CreateHardLinkW(b, a, NULL) ? 0 : failed() : -ERROR_INVALID_PARAMETER;
    free(a);
    free(b);
    return code;
}

// A junction to a physical folder on a local drive. It needs no privilege.
int64_t pc_cli_release_link(const uint8_t *target, size_t target_len, const uint8_t *link, size_t link_len) {
    static uint8_t data[MAXIMUM_REPARSE_DATA_BUFFER_SIZE];
    wchar_t *print = wide(target, target_len);
    if (!print) return failed();
    size_t chars = wcslen(print), room = (sizeof data - 28) / 4;
    if (chars < 2 || print[1] != L':' || chars > room) { free(print); return -(INT64_C(1) << 30); }
    // The offsets count bytes from the first name, and a length excludes its NUL.
    LinkHead head = {.tag = IO_REPARSE_TAG_MOUNT_POINT, .name_size = (WORD)((chars + 4) * 2), .print_size = (WORD)(chars * 2)};
    head.print_at = head.name_size + 2;
    head.size = 12 + head.name_size + head.print_size;
    memset(data, 0, sizeof data);
    memcpy(data, &head, sizeof head);
    memcpy(data + sizeof head, L"\\??\\", 8);
    memcpy(data + sizeof head + 8, print, chars * 2);
    memcpy(data + sizeof head + head.print_at, print, chars * 2);
    free(print);
    wchar_t *name = path_of(link, link_len);
    if (!name || !CreateDirectoryW(name, NULL)) { int64_t code = failed(); free(name); return code; }
    HANDLE folder = CreateFileW(name, GENERIC_WRITE, SHARE_ALL, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    DWORD count = 0;
    int64_t code = folder != INVALID_HANDLE_VALUE &&
        DeviceIoControl(folder, FSCTL_SET_REPARSE_POINT, data, (DWORD)head.size + 8, NULL, 0, &count, NULL) ? 0 : failed();
    if (folder != INVALID_HANDLE_VALUE) CloseHandle(folder);
    if (code) RemoveDirectoryW(name);
    free(name);
    return code;
}

int64_t pc_cli_set_mode(const uint8_t *path, size_t len, uint32_t mode) { (void)path; (void)len; (void)mode; return 0; }

typedef struct { HANDLE search; WIN32_FIND_DATAW entry; int ready; } List;

int64_t pc_cli_list_open(const uint8_t *path, size_t len) {
    wchar_t *folder = path_of(path, len);
    List *list = calloc(1, sizeof *list);
    size_t room = folder ? wcslen(folder) + 3 : 0;
    wchar_t *all = folder ? malloc(room * sizeof *all) : NULL;
    int64_t code = -ERROR_NOT_ENOUGH_MEMORY;
    if (all && list) {
        swprintf_s(all, room, L"%ls\\*", folder);
        list->search = FindFirstFileW(all, &list->entry);
        list->ready = 1;
        code = list->search == INVALID_HANDLE_VALUE ? failed() : (int64_t)(intptr_t)list;
    }
    if (code < 0) free(list);
    free(all);
    free(folder);
    return code;
}

int64_t pc_cli_list_next(int64_t item, uint8_t *out, size_t size) {
    List *list = (List *)(intptr_t)item;
    for (;;) {
        if (!list->ready && !FindNextFileW(list->search, &list->entry))
            return GetLastError() == ERROR_NO_MORE_FILES ? 0 : failed();
        list->ready = 0;
        const wchar_t *name = list->entry.cFileName;
        if (wcscmp(name, L".") && wcscmp(name, L"..")) return give(name, wcslen(name), out, size);
    }
}

int64_t pc_cli_list_close(int64_t item) {
    List *list = (List *)(intptr_t)item;
    FindClose(list->search);
    free(list);
    return 0;
}

static HANDLE stream_of(uint32_t stream) {
    return GetStdHandle(stream == 0 ? STD_INPUT_HANDLE : stream == 1 ? STD_OUTPUT_HANDLE : STD_ERROR_HANDLE);
}

// A console, or the pipe with which a terminal of MSYS or Cygwin stands in for one.
int64_t pc_cli_terminal(uint32_t stream) {
    HANDLE item = stream_of(stream);
    DWORD mode;
    if (!item || item == INVALID_HANDLE_VALUE) return 0;
    if (GetConsoleMode(item, &mode)) return 1;
    if (GetFileType(item) != FILE_TYPE_PIPE) return 0;
    struct { DWORD len; wchar_t text[MAX_PATH + 1]; } name = {0};
    if (!GetFileInformationByHandleEx(item, FileNameInfo, &name, sizeof name - sizeof(wchar_t))) return 0;
    return (!wcsncmp(name.text, L"\\msys-", 6) || !wcsncmp(name.text, L"\\cygwin-", 8)) && wcsstr(name.text, L"-pty");
}

int64_t pc_cli_print(uint32_t stream, const uint8_t *data, size_t size) {
    HANDLE item = stream_of(stream);
    DWORD mode;
    // A program without this stream loses the text, as in the reference.
    if (!item || item == INVALID_HANDLE_VALUE || !size) return 0;
    if (!GetConsoleMode(item, &mode)) {
        int64_t code = pc_cli_write((int64_t)(intptr_t)item, data, size);
        return code == -ERROR_INVALID_HANDLE ? 0 : code;
    }
    wchar_t *text = wide(data, size);
    if (!text) return failed();
    int64_t code = 0;
    for (size_t at = 0, left = wcslen(text); left && !code;) {
        DWORD count = 0;
        if (!WriteConsoleW(item, text + at, left > 8192 ? 8192 : (DWORD)left, &count, NULL) || !count) code = failed();
        at += count;
        left -= count;
    }
    free(text);
    return code;
}

int64_t pc_cli_read_line(uint8_t *out, size_t size) {
    HANDLE item = stream_of(0);
    DWORD mode, count = 0;
    if (!item || item == INVALID_HANDLE_VALUE) return 0;
    if (GetConsoleMode(item, &mode)) {
        wchar_t line[2048];
        return ReadConsoleW(item, line, 2048, &count, NULL) ? give(line, count, out, size) : failed();
    }
    size_t at = 0;
    while (at < size) {
        int64_t got = pc_cli_read((int64_t)(intptr_t)item, out + at, 1);
        if (got < 0) return got;
        if (!got || out[at++] == '\n') break;
    }
    return (int64_t)at;
}

// The runtime library keeps its own copy, which this changes as well.
int64_t pc_cli_set_variable(const uint8_t *name, size_t name_len, const uint8_t *value, size_t len) {
    wchar_t *left = wide(name, name_len), *right = left ? wide(value, len) : NULL;
    int64_t code = !left || !right ? failed() : _wputenv_s(left, right) ? -ERROR_INVALID_PARAMETER : 0;
    free(left);
    free(right);
    return code;
}

int64_t pc_cli_host_name(uint8_t *out, size_t size) { (void)out; (void)size; return -ERROR_NOT_SUPPORTED; }
int64_t pc_cli_user(void) { return 0; }
void pc_cli_exit(uint32_t code) { ExitProcess(code); }

int64_t pc_cli_system_folder(uint8_t *out, size_t size) {
    wchar_t path[MAX_PATH + 1];
    UINT count = GetSystemDirectoryW(path, MAX_PATH + 1);
    return count && count <= MAX_PATH ? give(path, count, out, size) : failed();
}
