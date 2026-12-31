// Win32 calls of the service launcher. Every text argument is UTF-8 and ends
// with a NUL that its size includes. A failure is -1: the launcher never
// explains itself, because nobody reads its streams.
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static wchar_t *wide(const uint8_t *text, size_t size) {
    int count = size && size <= INT_MAX ? MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, (int)size, NULL, 0) : 0;
    wchar_t *out = count ? malloc(((size_t)count + 8) * sizeof(*out)) : NULL;
    if (out && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, (int)size, out, count)) { free(out); out = NULL; }
    return out;
}

static int64_t narrow(const wchar_t *text, size_t count, uint8_t *out, size_t cap) {
    if (!count || count > INT_MAX || cap > INT_MAX) return -1;
    int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text, (int)count, (char *)out, (int)cap, NULL, NULL);
    return size ? size : -1;
}

static wchar_t *full_path(const wchar_t *path) {
    DWORD size = GetFullPathNameW(path, 0, NULL, NULL);
    wchar_t *out = size ? malloc(((size_t)size + 8) * sizeof(*out)) : NULL;
    DWORD count = out ? GetFullPathNameW(path, size, out, NULL) : 0;
    if (out && (!count || count >= size)) { free(out); out = NULL; }
    return out;
}

// Paths beyond the old limit work only in their verbatim form.
static wchar_t *path_of(const uint8_t *text, size_t size) {
    wchar_t *path = wide(text, size);
    if (!path || wcslen(path) < 248 || !wcsncmp(path, L"\\\\?\\", 4) || !wcsncmp(path, L"\\??\\", 4)) return path;
    wchar_t *full = full_path(path);
    if (!full) return path;
    int share = !wcsncmp(full, L"\\\\", 2);
    const wchar_t *prefix = share ? L"\\\\?\\UNC\\" : L"\\\\?\\", *rest = share ? full + 2 : full;
    size_t count = wcslen(prefix) + wcslen(rest) + 1;
    wchar_t *out = malloc(count * sizeof(*out));
    if (out) { wcscpy_s(out, count, prefix); wcscat_s(out, count, rest); free(path); path = out; }
    free(full);
    return path;
}

// Programs and working directories take the ordinary form when it means the
// same. The result points into a copy that the caller frees through `whole`.
static wchar_t *user_path(const uint8_t *text, size_t size, wchar_t **whole) {
    wchar_t *path = *whole = wide(text, size);
    if (!path || wcslen(path) >= MAX_PATH || wcsncmp(path, L"\\\\?\\", 4)) return path;
    wchar_t *plain = path + 4, saved = 0;
    if (!wcsncmp(plain, L"UNC\\", 4)) { plain = path + 6; saved = *plain; *plain = L'\\'; }
    wchar_t *full = full_path(plain);
    int same = full && !wcscmp(full, plain);
    free(full);
    if (same) return plain;
    if (saved) *plain = saved;
    return path;
}

static HANDLE open_path(const uint8_t *text, size_t size, DWORD access, DWORD share, DWORD create, DWORD flags) {
    wchar_t *path = path_of(text, size);
    HANDLE file = path ? CreateFileW(path, access, share, NULL, create, flags, NULL) : INVALID_HANDLE_VALUE;
    free(path);
    return file;
}

static int64_t kept(HANDLE file, int valid) {
    if (file == INVALID_HANDLE_VALUE) return -1;
    if (valid) return (int64_t)(intptr_t)file;
    CloseHandle(file);
    return -1;
}

#define SHARE_ALL (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)

// The physical path, in its verbatim form.
int64_t pc_sl_canonical(const uint8_t *text, size_t size, uint8_t *out, size_t cap) {
    HANDLE file = open_path(text, size, 0, SHARE_ALL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS);
    if (file == INVALID_HANDLE_VALUE) return -1;
    int64_t result = -1;
    wchar_t *path = malloc(32768 * sizeof(*path));
    DWORD count = path ? GetFinalPathNameByHandleW(file, path, 32768, 0) : 0;
    if (count && count < 32768) result = narrow(path, count, out, cap);
    free(path);
    CloseHandle(file);
    return result;
}

int64_t pc_sl_program(uint8_t *out, size_t cap) {
    int64_t result = -1;
    wchar_t *path = malloc(32768 * sizeof(*path));
    DWORD count = path ? GetModuleFileNameW(NULL, path, 32768) : 0;
    if (count && count < 32768) result = narrow(path, count, out, cap);
    free(path);
    return result;
}

// A file that is neither a folder nor a link.
int32_t pc_sl_regular(const uint8_t *text, size_t size) {
    wchar_t *path = path_of(text, size);
    DWORD attributes = path ? GetFileAttributesW(path) : INVALID_FILE_ATTRIBUTES;
    free(path);
    return attributes != INVALID_FILE_ATTRIBUTES && !(attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
}

static int single_file(HANDLE file) {
    BY_HANDLE_FILE_INFORMATION info;
    return file != INVALID_HANDLE_VALUE && GetFileInformationByHandle(file, &info) && info.nNumberOfLinks == 1 &&
        !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
}

// While the handle is open the folder cannot be renamed, removed or replaced.
int64_t pc_sl_hold(const uint8_t *text, size_t size) {
    HANDLE folder = open_path(text, size, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    BY_HANDLE_FILE_INFORMATION info;
    return kept(folder, folder != INVALID_HANDLE_VALUE && GetFileInformationByHandle(folder, &info) &&
        (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT));
}

// While the handle is open the image cannot be written, renamed or removed.
int64_t pc_sl_image(const uint8_t *text, size_t size) {
    HANDLE file = open_path(text, size, GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT);
    return kept(file, single_file(file));
}

int64_t pc_sl_log(const uint8_t *text, size_t size) {
    HANDLE file = open_path(text, size, FILE_GENERIC_WRITE & ~FILE_WRITE_DATA, SHARE_ALL, OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT);
    return kept(file, single_file(file));
}

int32_t pc_sl_append(int64_t log, const uint8_t *data, size_t size) {
    while (size) {
        DWORD count = 0;
        if (!WriteFile((HANDLE)(intptr_t)log, data, (DWORD)size, &count, NULL) || !count) return 0;
        data += count;
        size -= count;
    }
    return 1;
}

static size_t name_length(const wchar_t *entry) {
    // The hidden entries for the current folder of a drive begin with "=".
    const wchar_t *end = entry[0] ? wcschr(entry + 1, L'=') : NULL;
    return end ? (size_t)(end - entry) : wcslen(entry);
}

static int by_name(const wchar_t *a, const wchar_t *b) {
    return CompareStringOrdinal(a, (int)name_length(a), b, (int)name_length(b), TRUE) - CSTR_EQUAL;
}

static int compare_entries(const void *a, const void *b) { return by_name(*(const wchar_t *const *)a, *(const wchar_t *const *)b); }

// Build a sorted block from this environment and the wanted entries. An entry
// with a value replaces the variable. One that is only a name is left out, or
// with `only` is the single way to inherit a variable. Ends with an empty text.
static wchar_t *environment(const wchar_t *wanted, uint8_t only) {
    wchar_t *own = GetEnvironmentStringsW();
    if (!own) return NULL;
    size_t limit = 1, used = 0, size = 2;
    for (const wchar_t *entry = own; *entry; entry += wcslen(entry) + 1) ++limit;
    for (const wchar_t *entry = wanted; *entry; entry += wcslen(entry) + 1) ++limit;
    wchar_t **entries = calloc(limit, sizeof(*entries)), *block = NULL;
    int valid = entries != NULL;
    for (const wchar_t *entry = own; valid && *entry; entry += wcslen(entry) + 1) {
        const wchar_t *match = NULL;
        for (const wchar_t *item = wanted; *item; item += wcslen(item) + 1) if (!by_name(entry, item)) match = item;
        if (match ? !only || match[name_length(match)] : only) continue;
        entries[used] = _wcsdup(entry);
        // An inherited variable takes the spelling it was asked for with.
        if (!entries[used]) { valid = 0; break; }
        if (match) memcpy(entries[used], match, name_length(match) * sizeof(*match));
        ++used;
    }
    for (const wchar_t *item = wanted; valid && *item; item += wcslen(item) + 1) {
        if (!item[name_length(item)]) continue;
        entries[used] = _wcsdup(item);
        if (!entries[used]) { valid = 0; break; }
        ++used;
    }
    if (valid) {
        qsort(entries, used, sizeof(*entries), compare_entries);
        for (size_t i = 0; i < used; ++i) size += wcslen(entries[i]) + 1;
        block = calloc(size, sizeof(*block));
        for (size_t i = 0, at = 0; block && i < used; ++i) {
            wcscpy_s(block + at, size - at, entries[i]);
            at += wcslen(entries[i]) + 1;
        }
    }
    for (size_t i = 0; i < used; ++i) free(entries[i]);
    free(entries);
    FreeEnvironmentStringsW(own);
    return block;
}

static HANDLE inherited(int64_t log, DWORD access) {
    HANDLE out = NULL;
    if (log >= 0) {
        if (!DuplicateHandle(GetCurrentProcess(), (HANDLE)(intptr_t)log, GetCurrentProcess(), &out, 0, TRUE, DUPLICATE_SAME_ACCESS)) return INVALID_HANDLE_VALUE;
        return out;
    }
    SECURITY_ATTRIBUTES share = { sizeof(share), NULL, TRUE };
    return CreateFileW(L"NUL", access, SHARE_ALL, &share, OPEN_EXISTING, 0, NULL);
}

// Start the host without a window. It inherits its three streams and nothing
// else. Returns the process handle.
int64_t pc_sl_start(const uint8_t *program, size_t program_size, const uint8_t *line, size_t line_size, const uint8_t *folder, size_t folder_size,
                    const uint8_t *wanted, size_t wanted_size, uint8_t only, int64_t log, uint32_t *pid) {
    wchar_t *program_text, *folder_text, *command = wide(line, line_size), *names = wide(wanted, wanted_size);
    wchar_t *image = user_path(program, program_size, &program_text), *cwd = user_path(folder, folder_size, &folder_text);
    wchar_t *block = names ? environment(names, only) : NULL;
    HANDLE streams[3] = { inherited(-1, GENERIC_READ), inherited(log, GENERIC_WRITE), inherited(log, GENERIC_WRITE) };
    int64_t result = -1;
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    LPPROC_THREAD_ATTRIBUTE_LIST list = malloc(size);
    int ready = list && InitializeProcThreadAttributeList(list, 1, 0, &size);
    if (ready && image && cwd && command && block && streams[0] != INVALID_HANDLE_VALUE && streams[1] != INVALID_HANDLE_VALUE &&
        streams[2] != INVALID_HANDLE_VALUE && UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, streams, sizeof(streams), NULL, NULL)) {
        STARTUPINFOEXW start = { .StartupInfo = { .cb = sizeof(start), .dwFlags = STARTF_USESTDHANDLES, .hStdInput = streams[0], .hStdOutput = streams[1], .hStdError = streams[2] },
            .lpAttributeList = list };
        PROCESS_INFORMATION child;
        if (CreateProcessW(image, command, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT, block, cwd, &start.StartupInfo, &child)) {
            CloseHandle(child.hThread);
            *pid = child.dwProcessId;
            result = (int64_t)(intptr_t)child.hProcess;
        }
    }
    if (ready) DeleteProcThreadAttributeList(list);
    free(list);
    for (int i = 0; i < 3; ++i) if (streams[i] && streams[i] != INVALID_HANDLE_VALUE) CloseHandle(streams[i]);
    free(program_text); free(folder_text); free(command); free(names); free(block);
    return result;
}

// The complete exit code, which can exceed a byte.
int64_t pc_sl_wait(int64_t process) {
    DWORD code = 0;
    if (WaitForSingleObject((HANDLE)(intptr_t)process, INFINITE) != WAIT_OBJECT_0 || !GetExitCodeProcess((HANDLE)(intptr_t)process, &code)) return -1;
    return code;
}

int32_t pc_sl_print(const uint8_t *data, size_t size) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    return !out || out == INVALID_HANDLE_VALUE || pc_sl_append((int64_t)(intptr_t)out, data, size);
}

void pc_sl_exit(uint32_t code) { ExitProcess(code); }
